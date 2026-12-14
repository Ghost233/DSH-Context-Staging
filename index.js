import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate as yieldToHost } from 'node:timers/promises'

export const inject = ['sessions', 'tools', 'tokenMeter']

const STORAGE_STAGE_KINDS = ['archived-evidence', 'archived-cards', 'inactive-evidence']
const DEFAULT_STORAGE_POLICY = {
  quotaBytes: 2 * 1024 ** 3,
  warningLowRatio: 0.8,
  warningHighRatio: 0.9,
  reclaimRatio: 0.95,
  reclaimTargetRatio: 0.8,
  stages: STORAGE_STAGE_KINDS.map(kind => ({ kind, enabled: true })),
}
const POLICY_KEYS = ['quotaBytes', 'warningLowRatio', 'warningHighRatio', 'reclaimRatio', 'reclaimTargetRatio', 'stages']

function clonePolicy(policy) {
  return { ...policy, stages: policy.stages.map(stage => ({ ...stage })) }
}

function invalidStoragePolicy(message) {
  const error = new Error(message)
  error.code = 'INVALID_STORAGE_POLICY'
  return error
}

function normalizeStages(stages) {
  if (!Array.isArray(stages) || stages.length !== STORAGE_STAGE_KINDS.length) {
    throw invalidStoragePolicy('Context staging reclaim stages must list each stage exactly once')
  }
  const seen = new Set()
  return stages.map(stage => {
    const kind = typeof stage === 'string' ? stage : stage?.kind
    if (!STORAGE_STAGE_KINDS.includes(kind) || seen.has(kind)) {
      throw invalidStoragePolicy('Context staging reclaim stages must list each stage exactly once')
    }
    seen.add(kind)
    const enabled = typeof stage === 'string' ? true : stage.enabled
    if (typeof enabled !== 'boolean') throw invalidStoragePolicy('Context staging reclaim stage enabled must be boolean')
    return { kind, enabled }
  })
}

function validateStoragePolicy(input) {
  if (!input || typeof input !== 'object') throw invalidStoragePolicy('Invalid context staging storage policy')
  if (!Number.isSafeInteger(input.quotaBytes) || input.quotaBytes < 1) {
    throw invalidStoragePolicy('Invalid context staging storage quota')
  }
  for (const key of ['warningLowRatio', 'warningHighRatio', 'reclaimRatio', 'reclaimTargetRatio']) {
    if (!Number.isFinite(input[key]) || input[key] <= 0 || input[key] > 1) {
      throw invalidStoragePolicy('Invalid context staging storage watermark')
    }
  }
  if (input.warningLowRatio >= input.warningHighRatio) throw invalidStoragePolicy('Invalid context staging storage warning watermarks')
  if (input.reclaimTargetRatio >= input.reclaimRatio) throw invalidStoragePolicy('Invalid context staging storage reclaim watermarks')
  return {
    quotaBytes: input.quotaBytes,
    warningLowRatio: input.warningLowRatio,
    warningHighRatio: input.warningHighRatio,
    reclaimRatio: input.reclaimRatio,
    reclaimTargetRatio: input.reclaimTargetRatio,
    stages: normalizeStages(input.stages),
  }
}

function configuredStoragePolicy(options) {
  const nested = options.storagePolicy && typeof options.storagePolicy === 'object' ? options.storagePolicy : {}
  const flat = {}
  for (const key of ['quotaBytes', 'warningLowRatio', 'warningHighRatio', 'reclaimRatio', 'reclaimTargetRatio']) {
    if (options[key] !== undefined) flat[key] = options[key]
  }
  if (options.reclaimStages !== undefined) flat.stages = options.reclaimStages
  return validateStoragePolicy({ ...clonePolicy(DEFAULT_STORAGE_POLICY), ...nested, ...flat })
}

const textBlock = {
  type: 'object', required: ['type', 'text'],
  properties: { type: { const: 'text', type: 'string' }, text: { type: 'string' } },
}
const digest = text => createHash('sha256').update(text).digest('hex')
const messageDigest = message => digest(JSON.stringify(message ?? null))

const sequence = { type: 'integer' }
const sequenceRange = { startSeq: sequence, endSeq: sequence }
const isSequence = seq => Number.isSafeInteger(seq) && seq >= 0
const isText = block => block.type === 'text'
const selectionProperties = {
  sourceSeq: { ...sequence, description: 'Original Session tool result event sequence.' },
  block: { ...sequence, description: 'One-based displayed text block number. Line numbers restart in each block.' },
  startLine: { ...sequence, description: 'One-based inclusive displayed line. Supply both line bounds or omit both to select the whole block.' },
  endLine: { ...sequence, description: 'One-based inclusive displayed line.' },
}
const selectionSchema = {
  type: 'object', required: ['sourceSeq', 'block'], additionalProperties: false, properties: selectionProperties,
}
const displayedLines = text => text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? ['']

function extractDisplay(sourceSeq, content, selections) {
  const blocks = new Map()
  function blockAt(index) {
    if (!blocks.has(index)) {
      const lines = displayedLines(content[index].text)
      blocks.set(index, { lines, ranges: [] })
    }
    return blocks.get(index)
  }
  for (const { block, startLine, endLine } of selections) {
    if (!isSequence(block) || !isText(content[block - 1] ?? {})) return
    const { lines, ranges } = blockAt(block - 1)
    if (startLine === undefined && endLine === undefined) ranges.push([1, lines.length])
    else if (isSequence(startLine) && startLine >= 1 && isSequence(endLine) && endLine >= startLine && endLine <= lines.length) {
      ranges.push([startLine, endLine])
    } else return
  }

  // Preserve notices as displayed text. A locator in a notice is never read.
  for (const [index, block] of content.entries()) {
    if (!isText(block) || !/Output was truncated|Full formatted result stored at:|tool result middle pruned/.test(block.text)) continue
    const { lines, ranges } = blockAt(index)
    const spillNotice = lines.findLastIndex(line =>
      /^\((?:(?:Omitted \d+ bytes\.|More bytes were omitted\.).*)? Full formatted result stored at: /.test(line))
    if (spillNotice >= 0) ranges.push([spillNotice + 1, lines.length])
    for (const [offset, line] of lines.entries()) {
      if (/^(?:Program completed\. )?Output was truncated\b|^\[\.\.\. tool result middle pruned \.\.\.\]/.test(line) ||
        (offset < spillNotice && /^\[\.\.\.\][\r\n]*$/.test(line))) {
        ranges.push([offset + 1, offset + 1])
      }
    }
  }

  const version = digest(JSON.stringify(content))
  const excerpts = []
  for (const [index, { lines, ranges }] of [...blocks].sort(([a], [b]) => a - b)) {
    const merged = []
    for (const range of ranges.sort(([a], [b]) => a - b)) {
      const previous = merged.at(-1)
      if (previous && range[0] <= previous[1] + 1) previous[1] = Math.max(previous[1], range[1])
      else merged.push(range)
    }
    for (const [start, end] of merged) {
      excerpts.push({ type: 'text', text: `Session event ${sourceSeq}, displayed block ${index + 1}, lines ${start}–${end} of ${lines.length}; SHA-256 ${version}` })
      excerpts.push({ type: 'text', text: lines.slice(start - 1, end).join('') })
    }
  }
  return excerpts
}

const cardFields = {
  task: { type: 'string', description: 'Shared task name for cards that may be combined.' },
  carry: { type: 'array', items: { type: 'string' }, description: 'Effective constraints, failures, applicability, unfinished work and verification gaps to keep verbatim in parent cards.' },
}
const archiveLabel = id => `PTC evidence archived with ${id}.`

function cardText(id, conclusion, carry, childIds) {
  return [
    `Context staging card ${id}`, conclusion,
    ...(carry.length ? ['Keep:', ...carry.map(fact => `- ${fact}`)] : []),
    ...(childIds ? [`Child cards: ${childIds.join(', ')}. Read individually with context_staging_read.`]
      : ['Read original with context_staging_read.']),
  ].join('\n')
}

function replaceAt(seq) {
  return { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] }
}

function surfacePosition(session, surface, seq) {
  // A node can have at most one later surface node per later log event.
  return surface.indexOf(seq, Math.max(0, surface.length - (session.seq - seq)))
}

function matchesSurface(session, entries) {
  const surface = session.surface.nodes
  const start = surfacePosition(session, surface, entries[0].event.seq)
  return start >= 0 && entries.every(({ event, displayDigest }, index) =>
    surface[start + index] === event.seq && messageDigest(session.deriveEventMessage(event)) === displayDigest)
}

function matchesCard(event, message, seq, expected) {
  return event?.seq === seq && event.surfaceOp?.op === 'replace' && message?.content?.length === 1 &&
    isText(message.content[0]) && message.content[0].text === expected
}

async function readCardNodes(session, id, positions, card) {
  const nodes = []
  for (const [index, seq] of positions.entries()) {
    const [event] = await session.readEvents(seq, seq + 1)
    const message = event && session.deriveEventMessage(event)
    const expected = index === positions.length - 1 ? card : archiveLabel(id)
    if (!matchesCard(event, message, seq, expected)) return
    nodes.push({ event, message, displayDigest: messageDigest(message) })
  }
  return nodes
}

function recoveryContent(event, content) {
  const displayed = JSON.stringify(content)
  return displayed === JSON.stringify(event.data.message.content) ? { sha256: digest(displayed) } : content
}

function mapStoredEvidence(saved, map) {
  if (Array.isArray(saved)) return map(saved)
  return {
    ...saved,
    ...(saved.output && { output: map(saved.output) }),
    ...(saved.entries && { entries: saved.entries.map(entry => ({ ...entry, content: map(entry.content) })) }),
  }
}

function archivedResult(row, saved, sourceSeq) {
  if (Array.isArray(saved.entries)) return saved.entries.find(entry => entry.seq === sourceSeq && entry.type === 'tool/result')
  if (!saved.children && (sourceSeq ?? row.source_seq) === row.source_seq) {
    return { seq: row.source_seq, type: 'tool/result', content: saved.output ?? saved }
  }
}

function comparisonText({ text }) {
  // Compare the preview and its omission notice without interpreting the temporary locator.
  return text.replace(/^(\((?:(?:Omitted \d+ bytes\.|More bytes were omitted\.).*)? Full formatted result stored at: ).+?(\. Use read[^\r\n]*\))(?=\r?$)/gm, '$1<temporary locator>$2')
}

function selectPhase(session, events, readSeq, retainSeqs, retainBySeq, pendingSources) {
  const surface = session.surface.nodes
  const skipped = []
  const runs = []
  let run
  let group
  function skip(first, last, reason) {
    skipped.push({ startSeq: first, endSeq: last, reason })
    run = undefined
  }
  function finishGroup() {
    if (!group) return
    const { entries, pending, reason } = group
    const first = entries[0].event.seq
    const last = entries.at(-1).event.seq
    const nextPosition = run ? run.position + run.entries.length : -1
    if (surface[nextPosition] !== first) run = undefined
    const position = run ? nextPosition : surfacePosition(session, surface, first)
    const current = position >= 0 && entries.every(({ event }, index) => surface[position + index] === event.seq)
    const ineligible = reason
      || (pending.size ? 'Incomplete PTC call group' : undefined)
      || (last >= readSeq ? 'PTC results have not been read by a later assistant step' : undefined)
      || (entries.some(({ event }) => retainSeqs.has(event.seq)) ? 'Requested original retention' : undefined)
      || (entries.some(({ event }) => pendingSources.has(event.seq)) ? 'PTC group is already registered in a pending phase' : undefined)
    if (ineligible) skip(first, last, ineligible)
    else if (!current) skip(first, last, 'PTC group changed on the current request surface')
    else {
      const excerpts = []
      for (const { event, message } of entries) {
        const requested = retainBySeq.get(event.seq)
        if (!requested) continue
        const selected = event.type === 'tool/result' && extractDisplay(event.seq, message.content, requested)
        if (!selected) {
          skip(first, last, `Cannot verify displayed retention at Session event ${event.seq}`)
          group = undefined
          return
        }
        excerpts.push(...selected)
      }
      if (!run) runs.push(run = { position, entries: [] })
      for (const entry of entries) run.entries.push(entry)
      if (excerpts.length) (run.excerpts ??= []).push(...excerpts)
    }
    group = undefined
  }

  for (const event of events) {
    if (!event.surfaceOp) continue
    if (event.surfaceOp !== 'append') {
      finishGroup()
      continue
    }
    const message = session.deriveEventMessage(event)
    if (event.type === 'tool/result' && group) {
      const source = group.entries[0].event.data
      const callId = message?.source?.callId
      if (event.data.turn === source.turn && event.data.step === source.step && group.pending.delete(callId)) {
        group.entries.push({ event, message })
        if (message.role !== 'tool' || message.isError || event.data.error ||
          !message.content.length || !message.content.every(isText)) {
          group.reason ||= 'PTC group contains a failed or unsupported result'
        }
        continue
      }
      group.reason ||= 'PTC results do not match their initiating call group'
    }
    finishGroup()
    const calls = message?.role === 'assistant' ? message.content.filter(block => block.type === 'tool-call') : []
    if (calls.length) {
      const pending = new Set(calls.map(call => call.id))
      const unsupported = calls.some(call => call.name !== 'run_code' || typeof call.id !== 'string')
        || pending.size !== calls.length || event.data.interrupted
        || message.content.some(block => !['tool-call', 'reasoning'].includes(block.type) && !(isText(block) && !block.text.trim()))
      group = { entries: [{ event, message }], pending, reason: unsupported ? 'Unsupported or protected assistant call group' : undefined }
    } else {
      const reason = event.type === 'tool/result' ? 'Result without its initiating message in the selected range' : 'Message preserved outside a PTC call group'
      skip(event.seq, event.seq, reason)
    }
  }
  finishGroup()
  return { runs, skipped }
}

// dsh-compaction-basic 0.3.0-rc.1 exposes its resolved config, but has no
// public effective-threshold resolver. Prices and route metadata come from DSH.
function nativeThreshold(config, header, info) {
  const window = info.context?.contextWindow
  const reserved = header.config.maxTokens ?? info.defaultMaxTokens ?? 0
  const override = config.modelPolicies.find(policy =>
    policy.provider === header.config.provider && policy.model === header.config.model)
  const ratio = override?.thresholdRatio ?? config.thresholdRatio
  const headroom = override?.headroomTokens ?? config.headroomTokens
  const budget = window - reserved
  const threshold = Math.floor(Math.min(window * ratio, budget - headroom))
  const retained = override?.retainTokens ?? (override?.retainRatio === undefined ? config.retainTokens : undefined)
    ?? Math.floor(budget * (override?.retainRatio ?? config.retainRatio))
  if (Number.isSafeInteger(window) && window > 0 && Number.isSafeInteger(reserved) && reserved >= 0 &&
    Number.isSafeInteger(headroom) && headroom >= 0 && ratio > 0 && ratio <= 1 &&
    Number.isSafeInteger(retained) && retained >= 0 && retained < threshold) return threshold
}

function initializeStorageUsage(connection) {
  const exists = connection.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'storage_usage'")
  if (exists.get()) return
  connection.exec('BEGIN IMMEDIATE')
  try {
    // An existing database is backfilled once. Subsequent writes account for
    // their own payload inside the same transaction, including dedup conflicts.
    if (!exists.get()) {
      // Pre-dedup cards stored the display arrays inline. Keep those payload
      // bytes in the snapshot column without rewriting any historical record.
      const inlineBytes = row => `CASE
        WHEN NOT json_valid(${row}.content) THEN 0
        WHEN json_type(${row}.content) = 'array' THEN octet_length(${row}.content)
        WHEN json_type(${row}.content, '$.output') = 'array' THEN octet_length(json_extract(${row}.content, '$.output'))
        ELSE coalesce((
          SELECT sum(octet_length(json_extract(entry.value, '$.content')))
          FROM json_each(${row}.content, '$.entries') AS entry
          WHERE json_type(entry.value, '$.content') = 'array'
        ), 0)
      END`
      const sources = {
        snapshots: row => [octetCardBytes(row), inlineBytes(row)],
        snapshot_bodies: row => ['0', `octet_length(${row}.content)`],
      }
      function octetCardBytes(row) {
        return `octet_length(${row}.content) + octet_length(${row}.card) - (${inlineBytes(row)})`
      }
      connection.exec(`
        CREATE TABLE storage_usage (
          session_id TEXT PRIMARY KEY, card_bytes INTEGER NOT NULL DEFAULT 0,
          snapshot_bytes INTEGER NOT NULL DEFAULT 0
        ) STRICT, WITHOUT ROWID;
      `)
      for (const [table, bytes] of Object.entries(sources)) {
        const [sourceCard, sourceSnapshot] = bytes('source')
        const [insertCard, insertSnapshot] = bytes('NEW')
        const [deleteCard, deleteSnapshot] = bytes('OLD')
        const accumulate = `ON CONFLICT (session_id) DO UPDATE SET
          card_bytes = card_bytes + excluded.card_bytes, snapshot_bytes = snapshot_bytes + excluded.snapshot_bytes`
        connection.exec(`
          INSERT INTO storage_usage (session_id, card_bytes, snapshot_bytes)
          SELECT source.session_id, sum(${sourceCard}), sum(${sourceSnapshot}) FROM ${table} AS source GROUP BY source.session_id
          ${accumulate};
          CREATE TRIGGER ${table}_usage_insert AFTER INSERT ON ${table} BEGIN
            INSERT INTO storage_usage (session_id, card_bytes, snapshot_bytes) VALUES (NEW.session_id, ${insertCard}, ${insertSnapshot})
            ${accumulate};
          END;
          CREATE TRIGGER ${table}_usage_delete AFTER DELETE ON ${table} BEGIN
            UPDATE storage_usage SET card_bytes = card_bytes - (${deleteCard}), snapshot_bytes = snapshot_bytes - (${deleteSnapshot})
            WHERE session_id = OLD.session_id;
            DELETE FROM storage_usage WHERE session_id = OLD.session_id AND card_bytes = 0 AND snapshot_bytes = 0;
          END;
        `)
      }
    }
    connection.exec('COMMIT')
  } catch (error) {
    connection.exec('ROLLBACK')
    throw error
  }
}

const defaults = { enabled: true, autoRecall: true, autoStage: true, batchRatio: 0.05, batchMinTokens: 2000, batchMaxTokens: 8000, nativePressureRatio: 0.8 }

function validateSettings({ enabled, autoRecall, autoStage, batchRatio, batchMinTokens, batchMaxTokens, nativePressureRatio }) {
  if ([enabled, autoRecall, autoStage].some(value => typeof value !== 'boolean')) {
    throw new Error('Context staging switches must be boolean')
  }
  if (!Number.isFinite(batchRatio) || batchRatio <= 0 || batchRatio > 1 ||
    !Number.isSafeInteger(batchMinTokens) || batchMinTokens < 1 ||
    !Number.isSafeInteger(batchMaxTokens) || batchMaxTokens < batchMinTokens) {
    throw new Error('Invalid context staging batch ratio or token bounds')
  }
  if (!Number.isFinite(nativePressureRatio) || nativePressureRatio <= 0 || nativePressureRatio > 1) {
    throw new Error('Invalid context staging native pressure ratio')
  }
}

export function resolveSettings(config = {}) {
  const { snapshotPath, workspaceOverrides = {}, ...global } = config
  const inherited = { ...defaults, ...global }
  validateSettings(inherited)
  if (!workspaceOverrides || typeof workspaceOverrides !== 'object' || Array.isArray(workspaceOverrides)) {
    throw new Error('Configure context staging workspaceOverrides as a map of absolute paths')
  }
  const workspaces = new Map()
  for (const [path, override] of Object.entries(workspaceOverrides)) {
    if (!isAbsolute(path) || !override || typeof override !== 'object' || Array.isArray(override) ||
      Object.keys(override).some(key => !Object.hasOwn(defaults, key))) {
      throw new Error('Invalid context staging workspace override')
    }
    const settings = { ...inherited, ...override }
    validateSettings(settings)
    workspaces.set(path, settings)
  }
  return session => workspaces.get(session?.header?.cwd) ?? inherited
}

export function apply(ctx, config = {}) {
  const { snapshotPath } = config
  const settingsFor = resolveSettings(config)
  let active = true
  let sessions = new WeakMap()
  const recoveries = new WeakMap()
  const configDefaults = configuredStoragePolicy(config)
  const activity = new Map()
  const observedArchives = new Map()
  let archiveTicks = 0
  let checkingStorage = false
  let database
  function db() {
    if (database) return database
    if (typeof snapshotPath !== 'string' || !isAbsolute(snapshotPath)) {
      throw new Error('Configure an absolute context staging snapshotPath')
    }
    mkdirSync(dirname(snapshotPath), { recursive: true, mode: 0o700 })
    const connection = new DatabaseSync(snapshotPath)
    try {
      connection.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS snapshots (
          session_id TEXT NOT NULL, id TEXT NOT NULL, source_seq INTEGER NOT NULL,
          content TEXT NOT NULL, card TEXT NOT NULL,
          PRIMARY KEY (session_id, id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS corrections (
          session_id TEXT NOT NULL, card_id TEXT NOT NULL, correction_id TEXT NOT NULL,
          PRIMARY KEY (session_id, card_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS snapshot_bodies (
          session_id TEXT NOT NULL, sha256 TEXT NOT NULL, content TEXT NOT NULL,
          PRIMARY KEY (session_id, sha256)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS storage_policy (
          id INTEGER PRIMARY KEY CHECK (id = 1), overrides TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS storage_state (
          key TEXT PRIMARY KEY, value TEXT NOT NULL
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS storage_notices (
          id INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS session_meta (
          session_id TEXT PRIMARY KEY, last_used INTEGER NOT NULL DEFAULT 0, archived_at INTEGER
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS submissions (
          session_id TEXT NOT NULL, id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'unsubmitted', 'unknown')),
          PRIMARY KEY (session_id, id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS pending_submissions ON submissions (session_id) WHERE status = 'pending';
      `)
      initializeStorageUsage(connection)
      for (const [sessionId, archivedAt] of observedArchives) {
        connection.prepare(`
          INSERT INTO session_meta (session_id, last_used, archived_at) VALUES (?, 0, ?)
          ON CONFLICT (session_id) DO UPDATE SET archived_at = excluded.archived_at
        `).run(sessionId, archivedAt)
      }
    } catch (error) {
      connection.close()
      throw error
    }
    database = connection
    return connection
  }
  ctx.effect(() => () => {
    active = false
    sessions = new WeakMap()
    database?.close()
  })

  function observeSession(session, firstSeq) {
    let state = sessions.get(session)
    if (!state) {
      state = {
        candidates: new Set(), readSeq: -1, firstSeq, archivedAttempts: new Map(),
        pendingPhases: new Set(), pendingSources: new Map(), pendingTokens: 0,
      }
      sessions.set(session, state)
    }
    return state
  }

  function archiveId(state, seq, fingerprint) {
    const previous = state.archivedAttempts.get(seq)
    return previous?.fingerprint === fingerprint ? previous.id : `cs-${randomUUID()}`
  }

  function submissionGuard(session, state, signal, agent) {
    const userSeq = state?.userSeq
    return () => {
      if (!active) return 'Context staging is disabled; the staging session is no longer active'
      if (!state || sessions.get(session) !== state) {
        return 'Context staging session state was released; the staging session is no longer active'
      }
      if (signal?.aborted) return 'The staging submission was stopped'
      if (state.userSeq !== userSeq || agent?.inbox?.nextStep.length || agent?.inbox?.nextTurn.length) {
        return 'A user message arrived before submission'
      }
      if (state.nativeCompaction) return 'Native compaction is in progress'
    }
  }

  function checkBeforeAppend(session, check, seq, generation, matches) {
    return check() || (!Number.isSafeInteger(generation) || session.seq !== seq || session.surface.contentGeneration !== generation || !matches()
      ? 'The current request surface changed before submission' : undefined)
  }

  const isRunning = (agents, sessionId) => agents?.get?.(sessionId)?.status === 'running'

  function storageUsage(agents) {
    if (!database && (!snapshotPath || !existsSync(snapshotPath))) return { totalBytes: 0, sessions: [] }
    const rows = db().prepare(`
      SELECT session_id AS sessionId, card_bytes AS cardBytes, snapshot_bytes AS snapshotBytes
      FROM storage_usage ORDER BY card_bytes + snapshot_bytes DESC, session_id
    `).all()
    const sessions = rows.map(row => ({ ...row, indexBytes: 0, vectorBytes: 0, ...(isRunning(agents, row.sessionId) && { running: true }) }))
    return { totalBytes: sessions.reduce((total, row) => total + row.cardBytes + row.snapshotBytes, 0), sessions }
  }

  function releaseSession(sessionId) {
    const session = ctx.sessions.get(sessionId)
    if (session) sessions.delete(session)
  }

  function agentsService() {
    try {
      const agents = ctx.get?.('agents')
      if (agents) return agents
    } catch {}
    try {
      return ctx.agents
    } catch {
      return undefined
    }
  }

  function readState(connection, key) {
    return connection.prepare('SELECT value FROM storage_state WHERE key = ?').get(key)?.value
  }

  function writeState(connection, key, value) {
    connection.prepare(`
      INSERT INTO storage_state (key, value) VALUES (?, ?)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value
    `).run(key, value)
  }

  function touchSessionMeta(connection, sessionId, lastUsed) {
    connection.prepare(`
      INSERT INTO session_meta (session_id, last_used) VALUES (?, ?)
      ON CONFLICT (session_id) DO UPDATE SET last_used = max(last_used, excluded.last_used)
    `).run(sessionId, lastUsed)
  }

  function storedPolicyOverrides(connection) {
    const row = connection.prepare('SELECT overrides FROM storage_policy WHERE id = 1').get()
    if (!row) return {}
    try {
      const parsed = JSON.parse(row.overrides)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch (error) {
      ctx.logger?.warn('Context staging stored storage policy could not be read', error)
    }
    return {}
  }

  function effectiveStoragePolicy(connection) {
    const overrides = storedPolicyOverrides(connection)
    return validateStoragePolicy({ ...clonePolicy(configDefaults), ...overrides })
  }

  function usageTotal(connection) {
    return connection.prepare('SELECT coalesce(sum(card_bytes + snapshot_bytes), 0) AS total FROM storage_usage').get().total
  }

  function archivedOrder(connection) {
    try {
      const registry = ctx.get?.('workspaceRegistry')
      if (Array.isArray(registry?.archivedSessionIds)) return [...registry.archivedSessionIds]
    } catch (error) {
      ctx.logger?.warn('Context staging could not read the workspace archive list', error)
    }
    return connection.prepare('SELECT session_id AS sessionId FROM session_meta WHERE archived_at IS NOT NULL ORDER BY archived_at, session_id')
      .all().map(row => row.sessionId)
  }

  function nextArchiveTick() {
    archiveTicks = Math.max(Date.now(), archiveTicks + 1)
    return archiveTicks
  }

  function markArchived(sessionId) {
    const tick = nextArchiveTick()
    observedArchives.set(sessionId, tick)
    try {
      if (database || (snapshotPath && existsSync(snapshotPath))) {
        db().prepare(`
          INSERT INTO session_meta (session_id, last_used, archived_at) VALUES (?, 0, ?)
          ON CONFLICT (session_id) DO UPDATE SET archived_at = excluded.archived_at
        `).run(sessionId, tick)
      }
    } catch (error) {
      ctx.logger?.warn('Context staging archive metadata could not be saved', error)
    }
  }

  function unmarkArchived(sessionId) {
    observedArchives.delete(sessionId)
    try {
      if (database || (snapshotPath && existsSync(snapshotPath))) {
        db().prepare('UPDATE session_meta SET archived_at = NULL WHERE session_id = ?').run(sessionId)
      }
    } catch (error) {
      ctx.logger?.warn('Context staging archive metadata could not be cleared', error)
    }
  }

  function addStorageNotice(connection, time, kind, payload) {
    const result = connection.prepare('INSERT INTO storage_notices (time, kind, data) VALUES (?, ?, ?)')
      .run(time, kind, JSON.stringify(payload))
    return { id: Number(result.lastInsertRowid), kind, time, ...payload }
  }

  function readStorageNotices(connection) {
    return connection.prepare('SELECT id, time, kind, data FROM storage_notices ORDER BY id DESC LIMIT 50').all().reverse().map(row => ({
      id: row.id, kind: row.kind, time: row.time, ...JSON.parse(row.data),
    }))
  }

  function thresholdLevel(totalBytes, policy) {
    const ratio = totalBytes / policy.quotaBytes
    if (ratio >= policy.warningHighRatio) return 2
    if (ratio >= policy.warningLowRatio) return 1
    return 0
  }

  function storageStatus() {
    let connection
    if (database) connection = database
    else if (snapshotPath && existsSync(snapshotPath)) connection = db()
    const defaults = clonePolicy(configDefaults)
    if (!connection) {
      return {
        policy: defaults, defaults,
        usage: { totalBytes: 0, quotaBytes: defaults.quotaBytes, ratio: 0 },
        level: 0, warning: null, overQuota: false, reclaimDue: false, paused: false,
        notices: [], lastReclaim: null,
      }
    }
    const policy = effectiveStoragePolicy(connection)
    const totalBytes = usageTotal(connection)
    const ratio = totalBytes / policy.quotaBytes
    const level = thresholdLevel(totalBytes, policy)
    let lastReclaim = null
    const storedReclaim = readState(connection, 'lastReclaim')
    if (storedReclaim) {
      try { lastReclaim = JSON.parse(storedReclaim) } catch {}
    }
    return {
      policy, defaults,
      usage: { totalBytes, quotaBytes: policy.quotaBytes, ratio },
      level,
      warning: level === 2 ? 'warning-high' : level === 1 ? 'warning-low' : null,
      overQuota: totalBytes > policy.quotaBytes,
      reclaimDue: totalBytes >= policy.quotaBytes * policy.reclaimRatio,
      paused: readState(connection, 'paused') === '1',
      notices: readStorageNotices(connection),
      lastReclaim,
    }
  }

  function reclaimStage(connection, kind, { archived, archivedSet, targetBytes, lastUsed, total }) {
    const agents = agentsService()
    const rows = connection.prepare(`
      SELECT session_id AS sessionId, card_bytes AS cardBytes, snapshot_bytes AS snapshotBytes
      FROM storage_usage
    `).all()
    const byId = new Map(rows.map(row => [row.sessionId, row]))
    const actions = []
    let remaining = total
    const released = (sessionId, freedBytes, beforeSession, afterSession) => {
      if (freedBytes > 0) actions.push({ kind, sessionId, freedBytes, beforeBytes: beforeSession, afterBytes: afterSession })
      remaining -= freedBytes
    }
    if (kind === 'archived-evidence' || kind === 'archived-cards') {
      for (const sessionId of archived) {
        if (remaining <= targetBytes) break
        const row = byId.get(sessionId)
        if (!row || (row.cardBytes + row.snapshotBytes) <= 0) continue
        if (isRunning(agents, sessionId)) continue
        const before = row.cardBytes + row.snapshotBytes
        if (kind === 'archived-evidence') {
          if (row.snapshotBytes <= 0) continue
          clearEvidence(connection, sessionId)
          connection.prepare('DELETE FROM snapshot_bodies WHERE session_id = ?').run(sessionId)
        } else {
          connection.prepare('DELETE FROM snapshots WHERE session_id = ?').run(sessionId)
          connection.prepare('DELETE FROM corrections WHERE session_id = ?').run(sessionId)
          connection.prepare('DELETE FROM submissions WHERE session_id = ?').run(sessionId)
          connection.prepare('DELETE FROM snapshot_bodies WHERE session_id = ?').run(sessionId)
          releaseSession(sessionId)
        }
        const afterRow = connection.prepare(`
          SELECT card_bytes AS cardBytes, snapshot_bytes AS snapshotBytes FROM storage_usage WHERE session_id = ?
        `).get(sessionId)
        const after = afterRow ? afterRow.cardBytes + afterRow.snapshotBytes : 0
        released(sessionId, before - after, before, after)
      }
    } else {
      const candidates = rows
        .filter(row => !archivedSet.has(row.sessionId) && row.snapshotBytes > 0 && !isRunning(agents, row.sessionId))
        .sort((a, b) => (lastUsed.get(a.sessionId) ?? 0) - (lastUsed.get(b.sessionId) ?? 0) || a.sessionId.localeCompare(b.sessionId))
      for (const row of candidates) {
        if (remaining <= targetBytes) break
        const current = connection.prepare(`
          SELECT card_bytes AS cardBytes, snapshot_bytes AS snapshotBytes FROM storage_usage WHERE session_id = ?
        `).get(row.sessionId)
        if (!current || current.snapshotBytes <= 0) continue
        const before = current.cardBytes + current.snapshotBytes
        clearEvidence(connection, row.sessionId)
        connection.prepare('DELETE FROM snapshot_bodies WHERE session_id = ?').run(row.sessionId)
        const afterRow = connection.prepare(`
          SELECT card_bytes AS cardBytes, snapshot_bytes AS snapshotBytes FROM storage_usage WHERE session_id = ?
        `).get(row.sessionId)
        const after = afterRow ? afterRow.cardBytes + afterRow.snapshotBytes : 0
        released(row.sessionId, before - after, before, after)
      }
    }
    return { total: remaining, actions }
  }

  function checkStorage({ reclaim = true } = {}) {
    if (!active || checkingStorage) return
    if (!database && (!snapshotPath || !existsSync(snapshotPath))) return
    const connection = db()
    checkingStorage = true
    try {
      connection.exec('BEGIN IMMEDIATE')
      try {
        const policy = effectiveStoragePolicy(connection)
        const rows = connection.prepare(`
          SELECT session_id AS sessionId, card_bytes AS cardBytes, snapshot_bytes AS snapshotBytes FROM storage_usage
        `).all()
        const usageIds = new Set(rows.map(row => row.sessionId))
        for (const sessionId of usageIds) {
          connection.prepare('INSERT OR IGNORE INTO session_meta (session_id, last_used) VALUES (?, 0)').run(sessionId)
        }
        for (const [sessionId, lastUsed] of activity) {
          if (usageIds.has(sessionId)) touchSessionMeta(connection, sessionId, lastUsed)
        }
        const lastUsed = new Map(connection.prepare('SELECT session_id AS sessionId, last_used AS lastUsed FROM session_meta')
          .all().map(row => [row.sessionId, row.lastUsed]))
        let total = rows.reduce((sum, row) => sum + row.cardBytes + row.snapshotBytes, 0)
        const now = Date.now()
        const previousLevel = Number(readState(connection, 'alertLevel') ?? 0) || 0
        let level = thresholdLevel(total, policy)
        if (level > previousLevel) {
          for (let crossed = previousLevel + 1; crossed <= level; crossed++) {
            addStorageNotice(connection, now, crossed === 1 ? 'warning-low' : 'warning-high', {
              totalBytes: total, quotaBytes: policy.quotaBytes, ratio: total / policy.quotaBytes,
            })
          }
        }
        let reclaimReport = null
        if (reclaim && total >= policy.quotaBytes * policy.reclaimRatio) {
          const beforeBytes = total
          const targetBytes = policy.quotaBytes * policy.reclaimTargetRatio
          const archived = archivedOrder(connection)
          const archivedSet = new Set(archived)
          const actions = []
          for (const stage of policy.stages) {
            if (!stage.enabled || total <= targetBytes) continue
            const result = reclaimStage(connection, stage.kind, {
              archived, archivedSet, targetBytes, lastUsed, total,
            })
            total = result.total
            actions.push(...result.actions)
          }
          reclaimReport = {
            time: now, beforeBytes, afterBytes: total, freedBytes: Math.max(0, beforeBytes - total),
            quotaBytes: policy.quotaBytes, targetBytes, reachedTarget: total <= targetBytes, actions,
          }
          const active = readState(connection, 'reclaimActive') === '1'
          if (reclaimReport.freedBytes > 0 || !active) {
            addStorageNotice(connection, now, 'reclaim', reclaimReport)
          }
          writeState(connection, 'reclaimActive', '1')
          writeState(connection, 'lastReclaim', JSON.stringify(reclaimReport))
        } else {
          writeState(connection, 'reclaimActive', '0')
        }
        const wasPaused = readState(connection, 'paused') === '1'
        const paused = total > policy.quotaBytes
        if (paused && !wasPaused) {
          addStorageNotice(connection, now, 'paused', {
            totalBytes: total, quotaBytes: policy.quotaBytes, ratio: total / policy.quotaBytes,
          })
        } else if (!paused && wasPaused) {
          addStorageNotice(connection, now, 'resumed', {
            totalBytes: total, quotaBytes: policy.quotaBytes, ratio: total / policy.quotaBytes,
          })
        }
        writeState(connection, 'paused', paused ? '1' : '0')
        const finalLevel = thresholdLevel(total, policy)
        writeState(connection, 'alertLevel', String(finalLevel))
        connection.exec('COMMIT')
        return { totalBytes: total, policy, reclaim: reclaimReport }
      } catch (error) {
        connection.exec('ROLLBACK')
        throw error
      }
    } finally {
      checkingStorage = false
    }
  }

  function runStorageCheck() {
    if (!active) return
    try {
      return checkStorage()
    } catch (error) {
      ctx.logger?.warn('Context staging quota check failed', error)
    }
  }

  const PAUSED_REASON = 'Context staging is paused: plugin storage exceeds its soft limit and no more eligible plugin data can be released. Existing cards remain readable and the host continues normally. Increase the storage limit or release plugin data to resume.'

  function isCompressionPaused() {
    if (!database && (!snapshotPath || !existsSync(snapshotPath))) return false
    try {
      let connection = db()
      const stored = readState(connection, 'paused') === '1'
      const total = usageTotal(connection)
      const policy = effectiveStoragePolicy(connection)
      const overQuota = total > policy.quotaBytes
      if (stored === overQuota) return stored
      // Reconcile a crash between the write and its check, or a changed default quota.
      runStorageCheck()
      connection = db()
      return readState(connection, 'paused') === '1' ||
        usageTotal(connection) > effectiveStoragePolicy(connection).quotaBytes
    } catch (error) {
      // Let the normal write path report storage failures.
      ctx.logger?.warn('Context staging pause check failed', error)
      return false
    }
  }

  function clearEvidence(connection, sessionId) {
    const updates = []
    for (const row of connection.prepare('SELECT rowid, id, source_seq, content, card FROM snapshots WHERE session_id = ?').iterate(sessionId)) {
      // Inline snapshots from older versions and hash references share the
      // same missing-evidence marker. A future matching hash cannot revive it.
      let released = false
      const content = mapStoredEvidence(JSON.parse(row.content), body => {
        if (!Array.isArray(body) && !body?.snapshotHash) return body
        released = true
        return { released: true }
      })
      if (released) updates.push({ ...row, content: JSON.stringify(content) })
    }
    const remove = connection.prepare('DELETE FROM snapshots WHERE rowid = ?')
    const insert = connection.prepare('INSERT INTO snapshots (rowid, session_id, id, source_seq, content, card) VALUES (?, ?, ?, ?, ?, ?)')
    for (const row of updates) {
      // Use the existing metering triggers and retain insertion order.
      remove.run(row.rowid)
      insert.run(row.rowid, sessionId, row.id, row.source_seq, row.content, row.card)
    }
  }

  function deleteCard(connection, sessionId, cardId) {
    const row = connection.prepare('DELETE FROM snapshots WHERE session_id = ? AND id = ? RETURNING content').get(sessionId, cardId)
    if (!row) return false
    connection.prepare('DELETE FROM corrections WHERE session_id = ? AND (card_id = ? OR correction_id = ?)').run(sessionId, cardId, cardId)
    connection.prepare('DELETE FROM submissions WHERE session_id = ? AND id = ?').run(sessionId, cardId)
    const saved = JSON.parse(row.content)
    const evidence = Array.isArray(saved.entries) ? saved.entries.map(entry => entry.content) : [saved.output]
    const hashes = evidence
      .map(content => content?.snapshotHash).filter(Boolean)
    if (!hashes.length) return true
    connection.prepare(`
      WITH retained(hash) AS (
        SELECT json_extract(content, '$.output.snapshotHash') FROM snapshots WHERE session_id = :sessionId
        UNION ALL
        SELECT json_extract(entry.value, '$.content.snapshotHash')
        FROM snapshots AS card, json_each(card.content, '$.entries') AS entry
        WHERE card.session_id = :sessionId
      )
      DELETE FROM snapshot_bodies WHERE session_id = :sessionId
        AND sha256 IN (SELECT value FROM json_each(:hashes))
        AND sha256 NOT IN (SELECT hash FROM retained WHERE hash IS NOT NULL)
    `).run({ sessionId, hashes: JSON.stringify(hashes) })
    return true
  }

  function deleteStorage(sessionId, scope, cardId) {
    if (!database && (!snapshotPath || !existsSync(snapshotPath))) return scope !== 'card'
    const connection = db()
    connection.exec('BEGIN IMMEDIATE')
    let deleted = true
    try {
      if (scope === 'card') deleted = deleteCard(connection, sessionId, cardId)
      else {
        if (scope === 'evidence') clearEvidence(connection, sessionId)
        else {
          connection.prepare('DELETE FROM snapshots WHERE session_id = ?').run(sessionId)
          connection.prepare('DELETE FROM corrections WHERE session_id = ?').run(sessionId)
          connection.prepare('DELETE FROM submissions WHERE session_id = ?').run(sessionId)
        }
        connection.prepare('DELETE FROM snapshot_bodies WHERE session_id = ?').run(sessionId)
      }
      connection.exec('COMMIT')
    } catch (error) {
      connection.exec('ROLLBACK')
      throw error
    }
    // Cancel in-flight staging state for deleted cards or sessions so a late
    // retry cannot recreate cleaned records. Releasing display evidence only
    // marks persisted records, which a retry must preserve as released.
    if (scope !== 'evidence') releaseSession(sessionId)
    return deleted
  }

  ctx.on('session/created', session => {
    const recovery = recover(session)
    recoveries.set(session, recovery)
    return recovery
  })
  ctx.on('session/disposed', session => { sessions.delete(session) })
  ctx.on('workspace/session-archived', ({ sessionId }) => {
    releaseSession(sessionId)
    markArchived(sessionId)
  })
  ctx.on('workspace/session-unarchiving', ({ sessionId }) => { unmarkArchived(sessionId) })

  async function readStorageSettingsBody(req) {
    let raw = ''
    for await (const chunk of req) {
      raw += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      if (raw.length > 65_536) throw new Error('Storage settings request is too large')
    }
    if (!raw) return {}
    const value = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Storage settings body must be an object')
    return value
  }

  ctx.inject(['webServer', 'agents'], child => {
    child.effect(() => child.webServer.register({
      kind: 'exact', path: '/api/context-staging/storage', auth: 'required',
      handler(req, res) {
        const reply = (status, body) => {
          res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(body))
        }
        try {
          if (req.method === 'DELETE') {
            const params = new URL(req.url, 'http://localhost').searchParams
            const ids = params.getAll('sessionId')
            const cards = params.getAll('cardId')
            const scope = params.get('scope') ?? 'session'
            if (ids.length !== 1 || !ids[0] || params.getAll('scope').length > 1 ||
              !['session', 'evidence', 'card'].includes(scope) || req.headers['x-context-staging-confirm'] !== `delete-${scope}` ||
              (scope === 'card' ? cards.length !== 1 || !cards[0] : cards.length !== 0)) {
              return reply(400, { error: 'confirmation' })
            }
            if (isRunning(child.agents, ids[0])) return reply(409, { error: 'running' })
            if (!deleteStorage(ids[0], scope, cards[0])) return reply(404, { error: 'card' })
            runStorageCheck()
          } else if (req.method !== 'GET') return reply(405, { error: 'method' })
          return reply(200, storageUsage(child.agents))
        } catch (error) {
          ctx.logger?.warn('Context staging storage request failed', error)
          return reply(500, { error: 'storage' })
        }
      },
    }))
    child.effect(() => child.webServer.register({
      kind: 'exact', path: '/api/context-staging/storage/quota', auth: 'required',
      async handler(req, res) {
        const reply = (status, body) => {
          res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(body))
        }
        try {
          if (req.method === 'GET') return reply(200, storageStatus())
          if (req.method !== 'PUT') return reply(405, { error: 'method' })
          let body
          try {
            body = await readStorageSettingsBody(req)
          } catch (error) {
            return reply(400, { error: 'policy' })
          }
          let connection
          try {
            connection = db()
            if (body.reset === true) {
              if (Object.keys(body).length !== 1) return reply(400, { error: 'policy' })
              connection.prepare('DELETE FROM storage_policy WHERE id = 1').run()
            } else {
              const keys = Object.keys(body)
              if (!keys.length || keys.some(key => !POLICY_KEYS.includes(key))) return reply(400, { error: 'policy' })
              const next = { ...storedPolicyOverrides(connection), ...body }
              validateStoragePolicy({ ...clonePolicy(configDefaults), ...next })
              connection.prepare(`
                INSERT INTO storage_policy (id, overrides) VALUES (1, ?)
                ON CONFLICT (id) DO UPDATE SET overrides = excluded.overrides
              `).run(JSON.stringify(next))
            }
          } catch (error) {
            if (error?.code === 'INVALID_STORAGE_POLICY') return reply(400, { error: 'policy' })
            throw error
          }
          try { checkStorage() } catch (error) {
            ctx.logger?.warn('Context staging quota check after settings change failed', error)
          }
          return reply(200, storageStatus())
        } catch (error) {
          ctx.logger?.warn('Context staging quota request failed', error)
          return reply(500, { error: 'quota' })
        }
      },
    }))
  })

  function saveBody(connection, sessionId, content) {
    // Only necessary copies are arrays. Verified Session references stay as-is.
    if (!Array.isArray(content)) return content
    const text = JSON.stringify(content)
    const snapshotHash = digest(text)
    const result = connection.prepare(`
      INSERT INTO snapshot_bodies (session_id, sha256, content) VALUES (?, ?, ?)
      ON CONFLICT (session_id, sha256) DO NOTHING
    `).run(sessionId, snapshotHash, text)
    if (!result.changes && !connection.prepare(`
      SELECT 1 FROM snapshot_bodies WHERE session_id = ? AND sha256 = ? AND content = ?
    `).get(sessionId, snapshotHash, text)) throw new Error('Conflicting display snapshot content')
    return { snapshotHash }
  }

  function save(session, id, seq, saved, card, trackSubmission = true) {
    const connection = db()
    // A card and its owned bodies commit together, including inside a phase batch.
    connection.exec('SAVEPOINT save_card')
    try {
      const markPending = () => {
        if (trackSubmission) connection.prepare(
          "INSERT INTO submissions (session_id, id, status) VALUES (?, ?, 'pending') ON CONFLICT(session_id, id) DO UPDATE SET status = excluded.status",
        ).run(session.id, id)
      }
      const existing = connection.prepare('SELECT rowid, content, card FROM snapshots WHERE session_id = ? AND id = ?')
        .get(session.id, id)
      if (existing) {
        const oldContent = JSON.parse(existing.content)
        // Retrying a canceled submission reuses the saved evidence and only refreshes
        // the positions of its context replacement. Delete + insert keeps the mainline
        // storage usage triggers accurate for the changed snapshot payload.
        if (!Array.isArray(oldContent) && JSON.stringify(oldContent?.positions ?? null) !== JSON.stringify(saved.positions ?? null)) {
          const nextContent = JSON.stringify({ ...oldContent, positions: saved.positions })
          connection.prepare('DELETE FROM snapshots WHERE rowid = ?').run(existing.rowid)
          connection.prepare('INSERT INTO snapshots (rowid, session_id, id, source_seq, content, card) VALUES (?, ?, ?, ?, ?, ?)')
            .run(existing.rowid, session.id, id, seq, nextContent, existing.card)
        }
        touchSessionMeta(connection, session.id, sessions.get(session)?.lastUsed ?? Date.now())
        markPending()
        connection.exec('RELEASE save_card')
        return
      }
      const record = mapStoredEvidence(saved, content => saveBody(connection, session.id, content))
      connection.prepare('INSERT INTO snapshots (session_id, id, source_seq, content, card) VALUES (?, ?, ?, ?, ?)')
        .run(session.id, id, seq, JSON.stringify(record), card)
      touchSessionMeta(connection, session.id, sessions.get(session)?.lastUsed ?? Date.now())
      markPending()
      connection.exec('RELEASE save_card')
    } catch (error) {
      connection.exec('ROLLBACK TO save_card; RELEASE save_card')
      throw error
    }
  }

  function transaction(write) {
    const connection = db()
    connection.exec('BEGIN')
    try {
      write()
      connection.exec('COMMIT')
    } catch (error) {
      connection.exec('ROLLBACK')
      throw error
    }
  }

  function settle(session, ids, status) {
    if (!active) return
    transaction(() => {
      const update = status
        ? db().prepare("UPDATE submissions SET status = ? WHERE session_id = ? AND id = ? AND status = 'pending'")
        : db().prepare("DELETE FROM submissions WHERE session_id = ? AND id = ? AND status = 'pending'")
      for (const id of ids) {
        if (status) update.run(status, session.id, id)
        else update.run(session.id, id)
      }
    })
  }

  async function settleAfterAppend(session, ids) {
    try {
      // An in-memory append can precede the host journal write. Recovery still needs the record in that gap.
      if (await ctx.sessions.flush(session)) settle(session, ids)
    } catch (error) {
      ctx.logger?.warn('Context staging could not confirm durable replacement', error)
    }
  }

  function cancelSaved(session, ids) {
    try {
      settle(session, ids, 'unsubmitted')
    } catch (error) {
      ctx.logger?.warn('Context staging could not register cancellation', error)
    }
  }

  async function recover(session) {
    const boundary = session.seq
    const retained = []
    try {
      if (!snapshotPath || !existsSync(snapshotPath)) return
      const pending = db().prepare(`
        SELECT s.id, s.card, json_extract(s.content, '$.positions') AS positions
        FROM submissions AS p JOIN snapshots AS s USING (session_id, id)
        WHERE p.session_id = ? AND p.status = 'pending'
      `).all(session.id)
      for (const { id, card, positions } of pending) {
        if (!active) return
        let status = 'unknown'
        try {
          const seqs = JSON.parse(positions)
          if (Array.isArray(seqs) && seqs.length && seqs.every(isSequence)) {
            let matched = 0
            let absent = 0
            for (const [index, seq] of seqs.entries()) {
              if (seq >= boundary) {
                absent++
                continue
              }
              const [event] = await session.readEvents(seq, seq + 1)
              if (event?.seq !== seq) continue
              const expected = index === seqs.length - 1 ? card : archiveLabel(id)
              if (matchesCard(event, session.deriveEventMessage(event), seq, expected)) matched++
              else absent++
            }
            if (matched === seqs.length) status = undefined
            else if (absent === seqs.length) status = 'unsubmitted'
          }
        } catch (error) {
          ctx.logger?.warn('Context staging could not verify an in-flight replacement', error)
        }
        settle(session, [id], status)
        if (status) retained.push({ id, status })
      }
    } catch (error) {
      ctx.logger?.warn('Context staging recovery could not access storage', error)
    }
    return retained
  }

  async function restoreContent(session, seq, type, saved) {
    if (Array.isArray(saved)) return saved
    if (saved.released) throw new Error('The original display snapshot is missing for this saved ID')
    if (saved.snapshotHash) {
      const row = db().prepare('SELECT content FROM snapshot_bodies WHERE session_id = ? AND sha256 = ?')
        .get(session.id, saved.snapshotHash)
      if (!row) throw new Error('The original display snapshot is missing for this saved ID')
      return JSON.parse(row.content)
    }
    const [event] = await session.readEvents(seq, seq + 1)
    if (event?.seq === seq && event.type === type && event.surfaceOp === 'append') {
      const { content } = event.data.message
      if (digest(JSON.stringify(content)) === saved.sha256) return content
    }
    throw new Error('The original Session output is unavailable for this saved ID')
  }

  function latestCorrection(session, id) {
    return db().prepare(`
      SELECT snapshots.id, snapshots.source_seq, snapshots.card FROM corrections
      JOIN snapshots ON snapshots.session_id = corrections.session_id AND snapshots.id = corrections.correction_id
      WHERE corrections.session_id = ? AND corrections.card_id = ?
    `).get(session.id, id)
  }

  function removePhase(state, candidate) {
    if (!state.pendingPhases.delete(candidate)) return
    state.pendingTokens -= candidate.estimatedSaved
    for (const { seq } of candidate.saved) state.pendingSources.delete(seq)
  }

  function revalidate(session, state, skipped) {
    for (const pending of state.pendingPhases) {
      if (pending.runs.every(({ entries }) => matchesSurface(session, entries))) continue
      removePhase(state, pending)
      for (const { startSeq, endSeq } of pending.committed) {
        skipped.push({ startSeq, endSeq, reason: 'Pending phase changed on the current request surface' })
      }
    }
  }

  async function commitBatch(session, state, skipped, check) {
    const batch = [...state.pendingPhases]
    const estimatedSaved = state.pendingTokens
    if (isCompressionPaused()) {
      for (const pending of batch) removePhase(state, pending)
      return { status: 'skipped', reason: PAUSED_REASON, skipped }
    }
    const seq = session.seq
    const generation = session.surface.contentGeneration
    const matches = () => batch.every(pending => state.pendingPhases.has(pending) &&
      pending.runs.every(({ entries }) => matchesSurface(session, entries)))
    const beforeSave = checkBeforeAppend(session, check, seq, generation, matches)
    if (beforeSave) return { status: 'skipped', reason: beforeSave, skipped }
    state.committing = true
    try {
      try {
        transaction(() => {
          let nextSeq = seq
          for (const pending of batch) {
            const positions = []
            for (const [type] of pending.replacements) {
              if (type === 'user/message') positions.push(nextSeq)
              nextSeq++
            }
            save(session, pending.id, pending.saved[0].seq, {
              entries: pending.saved, positions, task: pending.task, carry: pending.carry,
            }, pending.card)
          }
        })
      } catch (error) {
        for (const pending of batch) removePhase(state, pending)
        ctx.logger?.warn('Context staging phase snapshot save failed', error)
        return { status: 'skipped', reason: 'Could not save the snapshot. The original phase remains in context.', skipped }
      }
      // Acknowledge new input after storage and check again in the same turn as append.
      await yieldToHost()
      const canceled = checkBeforeAppend(session, check, seq, generation, matches)
      const savedIds = batch.map(pending => pending.id)
      if (canceled) {
        cancelSaved(session, savedIds)
        runStorageCheck()
        return { status: 'skipped', reason: canceled, skipped, savedIds }
      }
      try {
        session.append(batch.flatMap(pending => pending.replacements))
      } catch (error) {
        ctx.logger?.warn('Context staging phase replacement failed', error)
        cancelSaved(session, savedIds)
        runStorageCheck()
        return { status: 'skipped', reason: 'The Session rejected the phase replacement', skipped }
      } finally {
        for (const pending of batch) removePhase(state, pending)
      }
      await settleAfterAppend(session, savedIds)
      runStorageCheck()
      return { status: 'committed', committed: batch.flatMap(pending => pending.committed), skipped, estimatedSaved }
    } finally {
      state.committing = false
    }
  }

  ctx.on('agent/pre-step', async ({ agent, signal, modelSelection }, next) => {
    const { session } = agent
    const state = sessions.get(session)
    const check = submissionGuard(session, state, signal, agent)
    // Basic compaction runs its pressure/pruning logic before invoking next().
    let decision = await next()
    if (decision.kind !== 'enter' || check()) return decision
    const recovery = recoveries.get(session)
    if (recovery) {
      const retained = await recovery
      if (check()) return decision
      recoveries.delete(session)
      if (retained?.length) {
        const items = retained.map(({ id, status }) => `${id} (${status === 'unknown' ? 'outcome unknown' : 'not submitted'})`)
        const hint = { id: `cs-recovery-${randomUUID()}`, role: 'user', source: { kind: 'context-staging' }, content: [{
          type: 'text', text: `Context Staging retained evidence after reopening. Use context_staging_read with a saved ID: ${items.join(', ')}.`,
        }] }
        decision = { ...decision, messages: [...decision.messages, hint] }
      }
    }
    if (state.nativeCompleted) {
      state.nativeCompleted = false
      try {
        const saved = snapshotPath && existsSync(snapshotPath) &&
          db().prepare('SELECT id FROM snapshots WHERE session_id = ? LIMIT 1').get(session.id)
        if (saved) {
          const hint = { id: `cs-history-${randomUUID()}`, role: 'user', source: { kind: 'context-staging' },
            content: [{ type: 'text', text: `Context Staging history remains available. Use context_staging_read with a saved card ID, such as ${saved.id}.` }] }
          return { ...decision, messages: [...decision.messages, hint] }
        }
      } catch (error) {
        ctx.logger?.warn('Context staging history availability check failed', error)
      }
      return decision
    }
    if (!state.pendingPhases.size || state.committing) return decision
    const config = ctx.get('compaction')?.config
    const header = session.requestHeader()
    const target = header?.config
    if (config?.auto !== true || !Array.isArray(config.modelPolicies) || !target) return decision
    if (target.provider !== modelSelection.provider || target.model !== modelSelection.model) {
      state.pressureHigh = false
      return decision
    }
    const seq = session.seq
    try {
      const info = await ctx.get('llm')?.resolveModelInfo(target.provider, target.model, signal)
      if (!info || check() || session.seq !== seq || state.committing) return decision
      const threshold = nativeThreshold(config, header, info)
      if (threshold === undefined) return decision
      const { totalTokens, logRevision } = ctx.tokenMeter.measure(session, header)
      if (!Number.isFinite(totalTokens) || totalTokens < 0 || logRevision !== seq) return decision
      const high = totalTokens >= threshold * settingsFor(session).nativePressureRatio
      const crossed = high && !state.pressureHigh
      state.pressureHigh = high
      if (crossed && totalTokens < threshold && state.pendingPhases.size) {
        const skipped = []
        revalidate(session, state, skipped)
        if (state.pendingPhases.size) {
          const receipt = await commitBatch(session, state, skipped, check)
          if (receipt.savedIds) state.pressureHigh = false
        }
      }
    } catch (error) {
      ctx.logger?.warn('Context staging pressure check could not verify the native budget', error)
    }
    return decision
  })

  ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    if (!settingsFor(agent.session).autoStage) return
    const recordedTurn = sessions.get(agent.session)?.turn
    if (recordedTurn?.id === turn) Object.assign(recordedTurn, { agent, signal })
  })

  ctx.on('session/event', (session, event) => {
    const { enabled, autoStage } = settingsFor(session)
    if (!active || !enabled) return
    const state = observeSession(session, event.seq)
    if (Number.isFinite(event.time)) state.lastUsed = Math.max(state.lastUsed ?? 0, event.time)
    else state.lastUsed ??= Date.now()
    activity.set(session.id, state.lastUsed)
    if (event.type === 'compaction/start') {
      state.nativeCompaction = { id: event.data.compactionId, replaced: false }
    } else if (event.type === 'compaction/end' && state.nativeCompaction && state.nativeCompaction.id === event.data.compactionId) {
      if (!event.data.error && state.nativeCompaction.replaced) {
        state.pressureHigh = false
        state.nativeCompleted = true
      }
      state.nativeCompaction = undefined
    } else if (event.type === 'session/end-seed') {
      state.nativeCompaction = undefined
    }
    if (autoStage && event.type === 'turn/start') state.turn = { id: event.data.turn }
    if ((event.type === 'user/message' && event.surfaceOp === 'append') ||
      (event.type === 'agent/inbox/spliced' && event.data.inserted?.length)) {
      state.userSeq = event.seq
      if (state.turn) state.turn.recorded = undefined
    }
    const turn = state.turn
    if (event.type === 'turn/end' && turn?.id === event.data.turn && !turn.ended) {
      const recorded = turn.recorded
      turn.ended = true
      turn.recorded = undefined
      if (recorded?.length && event.data.reason.kind === 'completed') {
        const { userSeq } = state
        const current = () => active && sessions.get(session) === state &&
          state.userSeq === userSeq && state.turn === turn && !turn.signal?.aborted
        queueMicrotask(async () => {
          for (const phase of recorded) {
            if (!current()) break
            try {
              await submitPhase(session, state, phase, { current, signal: turn.signal, agent: turn.agent })
            } catch (error) {
              ctx.logger?.warn('Context staging automatic submission failed', error)
            }
          }
        })
      }
    }
    if (event.type === 'tool/result' && event.surfaceOp === 'append') {
      const { message } = event.data
      if (message.isError || !message.content.length || message.content.some(block => block.type !== 'text')) return
      state.candidates.add(event.seq)
      state.latest = event.seq
    } else if (event.type === 'assistant/message' && !event.data.interrupted) {
      state.readSeq = event.seq
    } else if (event.surfaceOp?.op === 'replace') {
      const source = event.data.source
      if (source?.kind === 'compact-checkpoint' && state.nativeCompaction && state.nativeCompaction.id === source.compactionId) {
        state.nativeCompaction.replaced = true
      }
      const surface = session.surface.nodes
      for (const seq of event.sourceEventSeqs) {
        const candidate = state.pendingSources.get(seq)
        const archived = state.archivedAttempts.has(seq)
        if (!candidate && !state.candidates.has(seq) && !archived) continue
        // Source citations may include nodes that are still on the surface.
        if (archived ? surface.includes(seq) : surfacePosition(session, surface, seq) >= 0) continue
        state.candidates.delete(seq)
        state.archivedAttempts.delete(seq)
        if (candidate) removePhase(state, candidate)
      }
    }
  })

  ctx.tools.register({
    name: 'context_staging_stage',
    description: 'Save and replace one successful text tool output after reaching a conclusion about it. Use only for the intended result.',
    parameters: {
      type: 'object', required: ['conclusion'], additionalProperties: false,
      properties: {
        ...cardFields,
        conclusion: { type: 'string', description: 'Short conclusion that should remain in context.' },
        sourceSeq: { type: 'integer', description: 'Session event sequence of the intended result. Omit only to select the most recent observed successful text tool result.' },
      },
    },
    output: {
      schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      render: (_args, { id }) => [{ type: 'text', text: `Saved output ${id}.` }],
    },
    async execute({ conclusion, sourceSeq, task, carry = [] }, exec) {
      const session = exec.agent?.session
      if (!active || !settingsFor(session).enabled) throw new Error('Context staging is disabled')
      if (isCompressionPaused()) throw new Error(PAUSED_REASON)
      if (typeof conclusion !== 'string' || !conclusion.trim()) throw new Error('A conclusion is required')
      const state = session && sessions.get(session)
      const check = submissionGuard(session, state, exec.signal, exec.agent)
      const initial = state && check()
      if (initial) throw new Error(initial)
      const seq = sourceSeq ?? state?.latest
      if (!state?.candidates.has(seq) || seq >= state.readSeq) throw new Error('No eligible tool output has been read')
      exec.signal.throwIfAborted()
      const generation = session.surface.contentGeneration
      const [event] = await session.readEvents(seq, seq + 1)
      const reason = check()
      if (reason) throw new Error(reason)
      if (!state.candidates.has(seq) || event?.seq !== seq || event.type !== 'tool/result' ||
        session.surface.contentGeneration !== generation ||
        surfacePosition(session, session.surface.nodes, seq) < 0) {
        throw new Error('Tool output is no longer on the current surface')
      }
      const original = session.deriveEventMessage(event)
      if (original?.role !== 'tool' || !original.content.length || original.content.some(block => block.type !== 'text')) {
        throw new Error('Tool output cannot be restored as text')
      }
      const entries = [{ event, displayDigest: messageDigest(original) }]
      const fingerprint = digest(JSON.stringify([conclusion, task, carry, entries[0].displayDigest]))
      const id = archiveId(state, seq, fingerprint)
      const card = cardText(id, conclusion, carry)
      const content = [{ type: 'text', text: card }]
      const replacement = { ...original, content }
      const shadowedTokenCount = ctx.tokenMeter.estimateMessage(original)
      if (ctx.tokenMeter.estimateMessage(replacement) >= shadowedTokenCount) {
        throw new Error('The card must use less context than the original output')
      }
      if (isCompressionPaused()) throw new Error(PAUSED_REASON)
      const nextSeq = session.seq
      const matches = () => matchesSurface(session, entries)
      const beforeSave = checkBeforeAppend(session, check, nextSeq, generation, matches)
      if (beforeSave) throw new Error(beforeSave)
      try {
        const recovered = recoveryContent(event, original.content)
        const saved = Array.isArray(recovered) ? { output: recovered } : recovered
        // The prune receipt precedes the replacement in the same synchronous append.
        transaction(() => save(session, id, seq, { ...saved, positions: [nextSeq + 1], task, carry }, card))
        state.archivedAttempts.set(seq, { id, fingerprint })
      } catch (error) {
        ctx.logger?.warn('Context staging snapshot save failed', error)
        throw new Error('Could not save the snapshot. The original output remains in context.')
      }
      await yieldToHost()
      const canceled = checkBeforeAppend(session, check, nextSeq, generation, matches)
      if (canceled) {
        cancelSaved(session, [id])
        runStorageCheck()
        throw new Error(`${canceled}. Saved output ${id} remains available.`)
      }
      try {
        session.append([
          ['compaction/prune', { shadowedRange: { start: seq, end: seq }, shadowedSeqs: [seq], shadowedTokenCount }],
          ['tool/result', { ...event.data, message: replacement }, replaceAt(seq)],
        ])
      } catch (error) {
        cancelSaved(session, [id])
        runStorageCheck()
        throw error
      }
      await settleAfterAppend(session, [id])
      runStorageCheck()
      return { id }
    },
  })

  async function submitPhase(session, state, { action, conclusion, retainSeqs, retain = [], startSeq, endSeq, ranges, task, carry = [] }, { signal, agent, current = () => true }) {
    const guard = submissionGuard(session, state, signal, agent)
    const check = () => guard() || (!current() ? 'The recorded turn changed before submission' : undefined)
    const initial = action === 'submit' && check()
    if (initial) return { status: 'skipped', reason: initial }
    const explicit = ranges !== undefined
    if (explicit && (action === 'mark' || startSeq !== undefined || endSeq !== undefined)) {
      return { status: 'skipped', reason: 'ranges cannot be combined with startSeq or endSeq' }
    }
    if (action === 'mark') {
      state.mark = session.seq
      return { status: 'registered', startSeq: state.mark }
    }
    if (isCompressionPaused()) return { status: 'skipped', reason: PAUSED_REASON, skipped: [] }
    const recording = action === 'record'
    if (recording && (!state.turn || state.turn.ended ||
      (!explicit && (retainSeqs === undefined || startSeq === undefined || endSeq === undefined)))) {
      return { status: 'skipped', reason: 'Record during an active turn with explicit ranges, or with explicit endpoints and retainSeqs' }
    }
    if (typeof conclusion !== 'string' || !conclusion.trim() ||
      (retainSeqs === undefined ? !recording : !Array.isArray(retainSeqs))) {
      return { status: 'skipped', reason: 'Submit requires a conclusion and an explicit retainSeqs list' }
    }
    const readSeq = state.readSeq
    const first = startSeq ?? state.mark ?? state.nextStart ?? state.firstSeq
    const last = endSeq ?? readSeq - 1
    const selected = explicit ? ranges : [{ startSeq: first, endSeq: last }]
    if (!Array.isArray(selected) || !selected.length || selected.some(range =>
      !isSequence(range?.startSeq) || !isSequence(range?.endSeq) || range.endSeq < range.startSeq)) {
      return { status: 'skipped', reason: 'Select at least one valid inclusive range' }
    }
    const ordered = [...selected].sort((a, b) => a.startSeq - b.startSeq)
    if (ordered.some((range, index) => index > 0 && range.startSeq <= ordered[index - 1].endSeq)) {
      return { status: 'skipped', reason: 'Selected ranges must not overlap' }
    }
    const nextSeq = session.seq
    const observed = range => range.startSeq >= state.firstSeq && range.endSeq < nextSeq
    const inside = (seq, range) => seq >= range.startSeq && seq <= range.endSeq
    const validSource = seq => isSequence(seq) && ordered.some(range => inside(seq, range))
    if ((!explicit && !observed(ordered[0])) || retainSeqs?.some(seq => !validSource(seq)) ||
      !Array.isArray(retain) || retain.some(selection => !validSource(selection?.sourceSeq))) {
      return { status: 'skipped', reason: 'Select a valid observed range and keep retention inside it' }
    }
    if (recording) {
      if (ordered.some(range => !observed(range) || range.endSeq >= readSeq)) {
        return { status: 'skipped', reason: 'Record only observed ranges read by a later assistant step' }
      }
      state.turn.recorded ??= []
      state.turn.recorded.push({ action: 'submit', conclusion, ranges: ordered, retainSeqs: retainSeqs ?? [], retain, task, carry })
      return { status: 'registered' }
    }
    const retainBySeq = new Map()
    for (const selection of retain) {
      const { sourceSeq } = selection
      if (!retainBySeq.has(sourceSeq)) retainBySeq.set(sourceSeq, [])
      retainBySeq.get(sourceSeq).push(selection)
    }
    const selections = []
    for (const range of ordered) {
      const events = observed(range) ? await session.readEvents(range.startSeq, range.endSeq + 1) : undefined
      const reason = check()
      if (reason) return { status: 'skipped', reason }
      selections.push({ range, events })
    }
    const runs = []
    const skipped = []
    const retained = new Set(retainSeqs)
    for (const seq of retained) {
      const pending = state.pendingSources.get(seq)
      if (pending && ordered.some(range => observed(range) && inside(seq, range))) {
        removePhase(state, pending)
      }
    }
    const surface = session.surface.nodes
    for (const { range, events } of selections) {
      if (!events) {
        skipped.push({ ...range, reason: 'Range is outside observed session history' })
        continue
      }
      if (retainBySeq.size) {
        const appendedSeqs = new Set(events.filter(event => event.surfaceOp === 'append').map(event => event.seq))
        if ([...retainBySeq.keys()].some(seq => inside(seq, range) && !appendedSeqs.has(seq))) {
          skipped.push({ ...range, reason: 'Cannot locate a displayed source for requested retention' })
          continue
        }
      }
      if (explicit) {
        const appended = events.filter(event => event.surfaceOp === 'append')
        const position = appended.length ? surfacePosition(session, surface, appended[0].seq) : -1
        if (!appended.length || position < 0 || appended.some((event, index) => surface[position + index] !== event.seq)) {
          skipped.push({ ...range, reason: 'Range no longer matches the current request surface' })
          continue
        }
      }
      const selection = selectPhase(session, events, readSeq, retained, retainBySeq, state.pendingSources)
      runs.push(...selection.runs)
      skipped.push(...selection.skipped)
    }
    const { contextWindow } = session.requestContext() ?? {}
    const { batchRatio, batchMinTokens, batchMaxTokens } = settingsFor(session)
    const threshold = Number.isFinite(contextWindow) && contextWindow > 0
      ? Math.min(batchMaxTokens, Math.max(batchMinTokens, Math.ceil(contextWindow * batchRatio)))
      : undefined
    if (!runs.length) {
      // A canceled batch can be retried by submitting a phase already in it.
      if (!state.committing && state.pendingTokens >= threshold && selections.some(({ events }) =>
        events?.some(event => state.pendingSources.has(event.seq)))) {
        revalidate(session, state, skipped)
        if (state.pendingTokens >= threshold) return { ...await commitBatch(session, state, skipped, check), threshold }
      }
      return { status: 'skipped', reason: 'No complete eligible PTC groups', skipped }
    }
    const id = `cs-${randomUUID()}`
    const excerpts = runs.flatMap(run => run.excerpts ?? [])
    const card = [
      ...cardText(id, conclusion, carry).split('\n'),
      ...(excerpts.length ? ['Retained excerpts (displayed coordinates, other text may be omitted):', ...excerpts.map(block => block.text)] : []),
    ].join('\n')
    const saved = []
    const committed = []
    let estimatedSaved = 0
    const replacements = runs.flatMap(({ entries }, index) => {
      const seqs = entries.map(({ event }) => event.seq)
      const startSeq = seqs[0]
      const endSeq = seqs.at(-1)
      const content = [{ type: 'text', text: index === runs.length - 1 ? card : archiveLabel(id) }]
      const cardMessage = { id: `${id}-${startSeq}`, role: 'user', source: { kind: 'context-staging' }, content }
      let shadowedTokenCount = 0
      for (const entry of entries) {
        const { event, message } = entry
        entry.displayDigest = messageDigest(message)
        shadowedTokenCount += ctx.tokenMeter.estimateMessage(message)
        saved.push({ seq: event.seq, type: event.type, content: recoveryContent(event, message.content) })
      }
      estimatedSaved += shadowedTokenCount - ctx.tokenMeter.estimateMessage(cardMessage)
      committed.push({ id, startSeq, endSeq })
      return [
        ['compaction/prune', { shadowedRange: { start: startSeq, end: endSeq }, shadowedSeqs: seqs, shadowedTokenCount }],
        ['user/message', cardMessage, { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: seqs }],
      ]
    })
    if (estimatedSaved <= 0) return { status: 'skipped', reason: 'The card must use less context than the original phase', skipped }
    const candidate = { id, saved, card, committed, replacements, estimatedSaved, runs, task, carry }
    state.pendingPhases.add(candidate)
    state.pendingTokens += estimatedSaved
    for (const { seq } of saved) state.pendingSources.set(seq, candidate)

    if (threshold !== undefined && state.pendingTokens >= threshold) {
      revalidate(session, state, skipped)
    }
    if (!state.pendingPhases.has(candidate)) return { status: 'skipped', reason: 'Phase changed before submission', skipped }
    if (threshold === undefined || state.pendingTokens < threshold || state.committing) {
      state.nextStart = Math.max(state.nextStart ?? state.firstSeq, committed.at(-1).endSeq + 1)
      if (ordered.some(range => state.mark >= range.startSeq && state.mark <= range.endSeq)) state.mark = undefined
      return {
        status: 'registered', estimatedSaved: state.pendingTokens, skipped,
        pending: committed.map(({ startSeq, endSeq }) => ({ startSeq, endSeq })),
        ...(threshold === undefined ? { reason: 'The current route does not report its context window' } : { threshold }),
      }
    }
    const receipt = await commitBatch(session, state, skipped, check)
    if (receipt.status !== 'committed') return receipt
    state.nextStart = Math.max(state.nextStart ?? state.firstSeq, committed.at(-1).endSeq + 1)
    if (ordered.some(range => state.mark >= range.startSeq && state.mark <= range.endSeq)) state.mark = undefined
    return { ...receipt, threshold }
  }

  ctx.tools.register({
    name: 'context_staging_phase',
    description: 'Mark a future phase, submit a settled phase, or record one for normal turn end. Select already-read, complete run_code interactions. Eligible phases are staged together once net savings reach the batch threshold. Keep effective constraints, important operations, necessary evidence and unresolved work in context.',
    parameters: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        ...cardFields,
        action: { type: 'string', enum: ['mark', 'submit', 'record'] },
        startSeq: { ...sequence, description: 'Inclusive start. Defaults to the marked start, then the next event after the previous submitted phase, then the first observed event.' },
        endSeq: { ...sequence, description: 'Inclusive end. Defaults to just before the latest completed assistant message.' },
        ranges: {
          type: 'array',
          description: 'Disjoint inclusive intervals. Required for record with omitted retainSeqs. For record, only select explicitly approved groups and leave unresolved work and necessary evidence outside these intervals or in retainSeqs. Use instead of startSeq and endSeq.',
          items: { type: 'object', required: ['startSeq', 'endSeq'], additionalProperties: false, properties: sequenceRange },
        },
        conclusion: { type: 'string', description: 'Required for submit and record. Include the settled conclusion and any effective constraints, operations performed and necessary evidence that would otherwise be removed.' },
        retainSeqs: { type: 'array', items: sequence, description: 'Required for submit. For record, omit to authorize only the explicitly selected safe ranges. Use [] to confirm no additional groups need retention. The listed events preserve their entire call group.' },
        retain: { type: 'array', items: selectionSchema, description: 'Keep exact excerpts from selected tool results in the phase card.' },
      },
    },
    output: {
      schema: {
        type: 'object', required: ['status'],
        properties: {
          status: { type: 'string', enum: ['registered', 'committed', 'skipped'] },
          startSeq: sequence,
          reason: { type: 'string' },
          estimatedSaved: { type: 'number' },
          threshold: { type: 'number' },
          pending: { type: 'array', items: { type: 'object', properties: sequenceRange } },
          committed: { type: 'array', items: { type: 'object', properties: { ...sequenceRange, id: { type: 'string' } } } },
          savedIds: { type: 'array', items: { type: 'string' } },
          skipped: { type: 'array', items: { type: 'object', properties: { ...sequenceRange, reason: { type: 'string' } } } },
        },
      },
      render: (_args, receipt) => [{ type: 'text', text: JSON.stringify(receipt) }],
    },
    async execute(args, { agent, signal }) {
      const session = agent?.session
      const state = session && sessions.get(session)
      if (!active || !state) return { status: 'skipped', reason: 'No enabled session history' }
      signal.throwIfAborted()
      return submitPhase(session, state, args, { signal, agent })
    },
  })

  ctx.tools.register({
    name: 'context_staging_merge',
    description: 'Recommend current cards for one task, or explicitly confirm selected IDs and replace their bodies with a parent conclusion. Read a card before confirming what should carry forward.',
    parameters: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        ...cardFields,
        action: { type: 'string', enum: ['recommend', 'submit'] },
        childIds: { type: 'array', items: { type: 'string' }, description: 'For submit, explicitly select at least two distinct card IDs.' },
        conclusion: { type: 'string', description: 'For submit, provide the new settled conclusion.' },
      },
    },
    output: {
      schema: { type: 'object', properties: {
        id: { type: 'string' },
        children: { type: 'array', items: { type: 'string' } },
        candidates: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } } } },
        skipped: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, reason: { type: 'string' } } } },
      } },
      render: (_args, receipt) => [{ type: 'text', text: JSON.stringify(receipt) }],
    },
    async execute({ action, task, childIds, conclusion, carry = [] }, exec) {
      const session = exec.agent?.session
      if (!active || !session || !settingsFor(session).enabled) throw new Error('No enabled staging session')
      exec.signal.throwIfAborted()
      const positions = new Map(session.surface.nodes.map((seq, index) => [seq, index]))
      const generation = session.surface.contentGeneration
      const current = seqs => seqs?.length && seqs.every(seq => positions.has(seq))
      if (action === 'recommend') {
        if (!task?.trim()) throw new Error('Specify a task for recommendations')
        const rows = db().prepare(`
          SELECT id, card, json_extract(content, '$.positions') AS positions FROM snapshots
          WHERE session_id = ? AND json_extract(content, '$.task') = ? ORDER BY rowid DESC
        `).iterate(session.id, task)
        const candidates = []
        for (const row of rows) {
          const seqs = JSON.parse(row.positions)
          if (!current(seqs)) continue
          const nodes = await readCardNodes(session, row.id, seqs, row.card)
          if (!active) return { candidates: [] }
          exec.signal.throwIfAborted()
          if (generation !== session.surface.contentGeneration) return { candidates: [] }
          if (nodes) candidates.push({ id: row.id })
          if (candidates.length === 12) break
        }
        return { candidates }
      }
      const state = observeSession(session, session.seq)
      const check = submissionGuard(session, state, exec.signal, exec.agent)
      const initial = check()
      if (initial) throw new Error(initial)
      if (isCompressionPaused()) throw new Error(PAUSED_REASON)
      if (!conclusion?.trim() || !Array.isArray(childIds) || childIds.length < 2 || new Set(childIds).size !== childIds.length) {
        throw new Error('Provide a conclusion and confirm at least two distinct card IDs')
      }
      const lookup = db().prepare('SELECT content, card FROM snapshots WHERE session_id = ? AND id = ?')
      const skipped = []
      const selected = []
      for (const id of childIds) {
        const row = lookup.get(session.id, id)
        const saved = row && JSON.parse(row.content)
        if (!current(saved?.positions)) {
          skipped.push({ id, reason: 'Card is unavailable on the current request surface' })
          continue
        }
        const nodes = await readCardNodes(session, id, saved.positions, row.card)
        const canceled = check()
        if (canceled) throw new Error(canceled)
        if (nodes) selected.push({ id, saved, nodes })
        else skipped.push({ id, reason: 'Card changed on the current request surface' })
      }
      const finalReason = check()
      if (finalReason) throw new Error(finalReason)
      if (ctx.sessions.get(session.id) !== session || ctx.get('workspaceRegistry')?.archivedSessionIds.includes(session.id)) {
        throw new Error('Context staging session state was released')
      }
      if (generation !== session.surface.contentGeneration) {
        throw new Error('The current request surface changed before merge submission')
      }
      if (selected.some(({ id }) => !lookup.get(session.id, id))) throw new Error('A selected card was deleted before merge submission')
      if (selected.length < 2) throw new Error(`Fewer than two confirmed cards remain on the current request surface: ${JSON.stringify(skipped)}`)
      const owner = selected[0].saved.task
      if ((task !== undefined && task !== owner) || selected.some(item => item.saved.task !== owner)) {
        throw new Error('Select cards from the same task')
      }
      const children = selected.map(item => item.id)
      const inherited = [...new Set([...selected.flatMap(item => item.saved.carry), ...carry])]
      const nodes = selected.flatMap(item => item.nodes).sort((a, b) => positions.get(a.event.seq) - positions.get(b.event.seq))
      const anchor = nodes[0].event.seq
      const fingerprint = digest(JSON.stringify([conclusion, children, inherited, nodes.map(node => node.displayDigest)]))
      const id = archiveId(state, anchor, fingerprint)
      const card = cardText(id, conclusion, inherited, children)
      let estimatedSaved = 0
      const replacements = nodes.map(({ event, message }, index) => {
        const content = [{ type: 'text', text: index === nodes.length - 1 ? card : archiveLabel(id) }]
        const replacement = { ...message, content }
        estimatedSaved += ctx.tokenMeter.estimateMessage(message) - ctx.tokenMeter.estimateMessage(replacement)
        const data = event.type === 'tool/result' ? { ...event.data, message: replacement } : { ...replacement, id: `${id}-${event.seq}` }
        return [event.type, data, replaceAt(event.seq)]
      })
      if (estimatedSaved <= 0) throw new Error('The parent must use less context than the selected cards')
      if (isCompressionPaused()) throw new Error(PAUSED_REASON)
      const seq = session.seq
      const matches = () => {
        const surface = new Set(session.surface.nodes)
        return nodes.every(({ event, displayDigest }) =>
          surface.has(event.seq) && messageDigest(session.deriveEventMessage(event)) === displayDigest)
      }
      const beforeSave = checkBeforeAppend(session, check, seq, generation, matches)
      if (beforeSave) throw new Error(beforeSave)
      try {
        transaction(() => save(session, id, anchor, {
          positions: replacements.map((_replacement, index) => seq + index), task: owner, carry: inherited, children,
        }, card))
        state.archivedAttempts.set(anchor, { id, fingerprint })
      } catch (error) {
        ctx.logger?.warn('Context staging parent save failed', error)
        throw new Error('Could not save the parent. The selected cards remain in context.')
      }
      await yieldToHost()
      const canceled = checkBeforeAppend(session, check, seq, generation, matches)
      if (canceled) {
        cancelSaved(session, [id])
        runStorageCheck()
        throw new Error(`${canceled}. Saved parent ${id} remains available.`)
      }
      try {
        session.append(replacements)
      } catch (error) {
        cancelSaved(session, [id])
        runStorageCheck()
        throw error
      }
      await settleAfterAppend(session, [id])
      runStorageCheck()
      return { id, children, skipped }
    },
  })

  ctx.tools.register({
    name: 'context_staging_review',
    description: 'Explicitly compare a saved display snapshot with an already-read result from the same source. Supply the current event only after confirming its source. Official temporary references are never opened.',
    parameters: {
      type: 'object', required: ['id'], additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Historical card ID.' },
        sourceSeq: { ...sequence, description: 'Historical result event to compare for a phase card.' },
        currentSeq: { ...sequence, description: 'Current result event from the confirmed same source. Omit if the source is unavailable or identity is uncertain.' },
        correction: {
          type: 'object', required: ['conclusion', 'change'], additionalProperties: false,
          description: 'Only supply after reviewing the evidence and confirming a correction to the historical conclusion.',
          properties: {
            conclusion: { type: 'string', description: 'Confirmed updated conclusion.' },
            change: { type: 'string', description: 'What changed and why this revises the historical conclusion.' },
          },
        },
      },
    },
    output: {
      schema: { type: 'object', required: ['id', 'status', 'message'], properties: {
        id: { type: 'string' },
        status: { type: 'string', enum: ['unchanged', 'changed', 'unverified', 'corrected'] },
        correctionId: { type: 'string' },
        message: { type: 'string' },
      } },
      render: (_args, receipt) => [{ type: 'text', text: JSON.stringify(receipt) }],
    },
    async execute({ id, sourceSeq, currentSeq, correction }, exec) {
      const session = exec.agent?.session
      if (!session) throw new Error('A session is required')
      if (correction !== undefined && (!active || !settingsFor(session).enabled)) throw new Error('Context staging is disabled')
      const row = db().prepare('SELECT source_seq, content FROM snapshots WHERE session_id = ? AND id = ?').get(session.id, id)
      if (!row) throw new Error('Saved output ID not found in this session')
      const unverified = reason => ({ id, status: 'unverified', message: `${reason} The historical conclusion is unchanged.` })
      const state = sessions.get(session)
      if (!isSequence(currentSeq) || !state?.candidates.has(currentSeq) || currentSeq >= state.readSeq) {
        return unverified('No eligible current result has been read from a confirmed source.')
      }
      const userSeq = state.userSeq
      const historical = archivedResult(row, JSON.parse(row.content), sourceSeq)
      if (!historical) return unverified('Select a historical result event or read the relevant child card.')
      let before, event
      try {
        before = await restoreContent(session, historical.seq, historical.type, historical.content)
        event = (await session.readEvents(currentSeq, currentSeq + 1))[0]
      } catch {
        return unverified('The historical display snapshot or current result could not be retrieved.')
      }
      exec.signal.throwIfAborted()
      if (state.userSeq !== userSeq || state.nativeCompaction ||
        event?.seq !== currentSeq || event.type !== 'tool/result' || event.surfaceOp !== 'append' ||
        currentSeq === historical.seq || !state.candidates.has(currentSeq) || surfacePosition(session, session.surface.nodes, currentSeq) < 0) {
        return unverified('The current result is unavailable on the request surface.')
      }
      const current = session.deriveEventMessage(event)
      const after = current?.content
      if (current?.role !== 'tool' || current.isError || !after?.length || !after.every(isText)) {
        return unverified('The current result cannot be compared as displayed text.')
      }
      const previousText = before.map(comparisonText)
      const currentText = after.map(comparisonText)
      const firstDifference = previousText.findIndex((text, index) => text !== currentText[index])
      if (firstDifference < 0 && previousText.length === currentText.length) {
        return { id, status: 'unchanged', message: 'Displayed evidence matches the historical snapshot. Reuse this card. Omitted or temporary content was not verified.' }
      }
      const block = firstDifference < 0 ? before.length + 1 : firstDifference + 1
      const oldLines = displayedLines(previousText[block - 1] ?? '')
      const newLines = displayedLines(currentText[block - 1] ?? '')
      const firstLine = oldLines.findIndex((text, index) => text !== newLines[index])
      const line = firstLine < 0 ? Math.min(oldLines.length, newLines.length) + 1 : firstLine + 1
      const position = block <= Math.min(before.length, after.length) ? `block ${block}, line ${line}` : `block ${block}`
      const difference = `Displayed text first differs at ${position} (${before.length} historical blocks, ${after.length} current blocks). Omitted or temporary content was not verified.`
      if (correction === undefined) return { id, status: 'changed', message: `${difference} The historical conclusion is unchanged.` }
      if (!correction?.conclusion?.trim() || !correction?.change?.trim()) {
        throw new Error('Provide the confirmed conclusion and explain what changed.')
      }
      const updated = `${correction.conclusion}\nCorrects ${id} (historical event ${historical.seq}, current event ${currentSeq}).\n${correction.change}\n${difference}`
      const corrected = correctionId => ({ id, status: 'corrected', correctionId, message: `Confirmed correction ${correctionId} for ${id}. ${difference}` })
      if (!active || !settingsFor(session).enabled) throw new Error('Context staging is disabled')
      if (isCompressionPaused()) throw new Error(PAUSED_REASON)
      const connection = db()
      const latest = latestCorrection(session, id)
      if (latest?.source_seq === currentSeq && latest.card === cardText(latest.id, updated, [])) {
        return corrected(latest.id)
      }
      const correctionId = `cs-${randomUUID()}`
      connection.exec('BEGIN IMMEDIATE')
      try {
        const recovered = recoveryContent(event, after)
        save(session, correctionId, currentSeq, Array.isArray(recovered) ? { output: recovered } : recovered, cardText(correctionId, updated, []), false)
        connection.prepare(`
          INSERT INTO corrections (session_id, card_id, correction_id) VALUES (?, ?, ?)
          ON CONFLICT(session_id, card_id) DO UPDATE SET correction_id = excluded.correction_id
        `).run(session.id, id, correctionId)
        connection.exec('COMMIT')
      } catch (error) {
        connection.exec('ROLLBACK')
        throw error
      }
      runStorageCheck()
      return corrected(correctionId)
    },
  })

  ctx.tools.register({
    name: 'context_staging_read',
    description: 'Read a card or its archived evidence from this session. Card view reports an interrupted replacement when applicable. Parent cards list child IDs.',
    parameters: {
      type: 'object', required: ['id'], additionalProperties: false,
      properties: {
        id: { type: 'string' },
        view: { type: 'string', enum: ['card', 'evidence'] },
        selection: {
          ...selectionSchema, required: ['block'],
          description: 'Read a displayed block or line range after truncation. Include sourceSeq for phase cards.',
        },
      },
    },
    output: { schema: { type: 'array', items: textBlock }, render: (_args, content) => content },
    async execute({ id, view, selection }, exec) {
      const session = exec.agent?.session
      if (!session) throw new Error('A session is required')
      await recoveries.get(session)
      const row = db().prepare(`SELECT s.source_seq, s.content, s.card, p.status FROM snapshots AS s
        LEFT JOIN submissions AS p ON p.session_id = s.session_id AND p.id = s.id
        WHERE s.session_id = ? AND s.id = ?`).get(session.id, id)
      if (!row) throw new Error('Saved output ID not found in this session. The historical card may have been deleted.')
      const saved = JSON.parse(row.content)
      const withCorrection = blocks => {
        const correction = latestCorrection(session, id)
        return correction ? [...blocks, { type: 'text', text: `Confirmed correction: ${correction.id}. Read it separately with context_staging_read.` }] : blocks
      }
      const withStatus = blocks => !row.status ? blocks : [...blocks, { type: 'text', text: row.status === 'unsubmitted'
        ? 'Replacement was not submitted. Saved evidence remains available.'
        : 'Replacement outcome is unknown. Saved evidence remains available.' }]
      if (view === 'card' || (saved.children && selection === undefined)) {
        return withCorrection(withStatus([{ type: 'text', text: row.card }]))
      }
      if (selection !== undefined) {
        const source = archivedResult(row, saved, selection?.sourceSeq)
        if (!source) throw new Error('The requested source is not an archived tool result in this card')
        const displayed = await restoreContent(session, source.seq, source.type, source.content)
        const excerpts = extractDisplay(source.seq, displayed, [selection])
        if (!excerpts) throw new Error('The displayed block or line range is out of bounds')
        return withCorrection([{ type: 'text', text: 'Partial readback. Other displayed blocks or lines may be omitted.' }, ...excerpts])
      }
      if (Array.isArray(saved.entries)) {
        const blocks = []
        for (const { seq, type, content } of saved.entries) {
          blocks.push({ type: 'text', text: `Session event ${seq} (${type})` })
          for (const block of await restoreContent(session, seq, type, content)) {
            blocks.push(isText(block) ? block : { type: 'text', text: JSON.stringify(block) })
          }
        }
        return withCorrection(blocks)
      }
      return withCorrection(await restoreContent(session, row.source_seq, 'tool/result', saved.output ?? saved))
    },
  })
}
