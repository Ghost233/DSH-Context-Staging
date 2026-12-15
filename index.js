import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { performance } from 'node:perf_hooks'
import { dirname, isAbsolute } from 'node:path'
import { applyFiles } from './session-files.js'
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
  sourceSeq: { ...sequence, description: 'Original tool result event seq.' },
  block: { ...sequence, description: 'Displayed block (1-based). Lines restart per block.' },
  startLine: { ...sequence, description: 'Inclusive, 1-based. Give both bounds or neither.' },
  endLine: { ...sequence, description: 'Inclusive, 1-based.' },
}
const selectionSchema = {
  type: 'object', required: ['sourceSeq', 'block'], additionalProperties: false, properties: selectionProperties,
}
const displayedLines = text => text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? ['']

function submittedOnly(alias) {
  return `NOT EXISTS (SELECT 1 FROM submissions AS s WHERE s.session_id = ${alias}.session_id AND s.id = ${alias}.id)`
}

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
  title: { type: 'string', description: 'Short card title.' },
  task: { type: 'string', description: 'Shared task for merging.' },
  carry: { type: 'array', items: { type: 'string' }, description: 'Verbatim constraints, failures, scope, open work and verification gaps.' },
}
const answerReference = (id, tool) => `Context staging card ${id}\nHistorical ${tool} result only. See the reply below. For new inputs call ${tool} again. For this result use context_staging_read.`
const surfaceCard = (id, saved, card) => saved.answerTool
  ? cardWithExcerpts(answerReference(id, saved.answerTool), saved.excerpts ?? []) : card
const archiveLabel = (id, saved) => `${saved?.answerTool ? 'Tool' : 'PTC'} evidence archived with ${id}.`

function cardBenefit(before, after) {
  const saved = before - after
  return { before, after, saved, ratio: before > 0 ? saved / before : null }
}

function legacyCardText(card, id) {
  const lines = String(card).split('\n')
  if (lines[0] === `Context staging card ${id}`) lines.shift()
  const conclusion = []
  for (const line of lines) {
    if (line === 'Keep:' || line.startsWith('Child cards: ') || line.startsWith('Read original with ') || line === 'Retained excerpts (displayed coordinates, other text may be omitted):') break
    conclusion.push(line)
  }
  return conclusion.join('\n').trim()
}

function cardText(id, conclusion, carry, childIds, directory = false) {
  return [
    `Context staging card ${id}`, conclusion,
    ...(carry.length ? ['Keep:', ...carry.map(fact => `- ${fact}`)] : []),
    ...(childIds ? [directory
      ? `Child cards: ${childIds.join(', ')}. Read individually with context_staging_read.`
      : `Child cards: ${childIds.length}. List IDs with context_staging_read (view: card).`]
      : ['Read original with context_staging_read.']),
  ].join('\n')
}

const retainedExcerptHeading = 'Retained excerpts (displayed coordinates, other text may be omitted):'

function cardWithExcerpts(card, excerpts) {
  return excerpts.length ? [card, retainedExcerptHeading, ...excerpts.flat()].join('\n') : card
}

function retainedCardExcerpts(id, saved, card) {
  if (typeof saved.conclusion !== 'string' || !Array.isArray(saved.carry)) return
  const base = cardText(id, saved.conclusion, saved.carry, saved.children)
  const excerpts = saved.excerpts
  if (excerpts === undefined) {
    // Only a leaf can account for its retained text using its original card.
    if (saved.children) return
    if (base === card) return []
    const prefix = `${base}\n${retainedExcerptHeading}\n`
    if (saved.kind !== 'phase' || !card.startsWith(prefix)) return
    const retained = card.slice(prefix.length)
    const markerEnd = retained.indexOf('\n')
    if (markerEnd < 0) return
    const coordinates = retained.slice(0, markerEnd)
    if (/^Session event \d+, displayed block \d+, lines \d+–\d+ of \d+; SHA-256 [a-f0-9]{64}$/.test(coordinates)) {
      // Keep the original section intact because its body can contain marker-like lines.
      return [[coordinates, retained.slice(markerEnd + 1)]]
    }
    return
  }
  if (Array.isArray(excerpts) && excerpts.every(pair => Array.isArray(pair) && pair.length === 2 &&
    pair.every(part => typeof part === 'string')) && (cardWithExcerpts(base, excerpts) === card ||
      (saved.children && cardWithExcerpts(cardText(id, saved.conclusion, saved.carry, saved.children, true), excerpts) === card))) return excerpts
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

// Keep each tool's own display next to its call. The full card and exact coordinates
// stay in storage for explicit reads and later merges.
function shortenedOutput(content, keep, id, part, total) {
  const first = content[0].text
  const head = displayedLines(first.slice(0, 240)).slice(0, 4).join('').replace(/[\uD800-\uDBFF]$/, '')
  const pieces = [head]
  for (let i = 0; i < keep.length; i += 2) {
    const text = keep[i + 1].text
    if (keep[i].text.includes('displayed block 1,') && head.includes(text)) continue
    if (keep[i].text.includes('displayed block 1, lines 1–') && text.startsWith(head)) pieces[0] = text
    else pieces.push(text)
  }
  return `${pieces.join('\n[...]\n')}\n[... omitted; context_staging_read ${id} ${part}/${total}]`
}

function matchesCard(event, message, id, saved, card, index) {
  if (event?.seq !== saved.positions[index] || event.surfaceOp?.op !== 'replace' ||
    message?.content?.length !== 1 || !isText(message.content[0])) return false
  const text = message.content[0].text
  if (saved.outputDigests) return digest(text) === saved.outputDigests[index]
  // Previews were introduced after the shared reference format.
  return text === (index === saved.positions.length - 1 ? surfaceCard(id, saved, card) : archiveLabel(id, saved))
}

async function readCardNodes(session, id, saved, card) {
  const { positions } = saved
  const nodes = []
  for (const [index, seq] of positions.entries()) {
    const [event] = await session.readEvents(seq, seq + 1)
    const message = event && session.deriveEventMessage(event)
    if (!matchesCard(event, message, id, saved, card, index)) return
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
      || (entries.some(({ event }) => pendingSources.get(event.seq) === null) ? 'The display evidence was released' : undefined)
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
      if (group.mixed) {
        run = undefined
        runs.push({ position, entries, mixed: true, excerpts })
        group = undefined
        return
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
        if (message.role !== 'tool' || message.isError || event.data.error || event.data.interrupted ||
          !message.content.length || !message.content.every(isText)) {
          group.reason ||= 'PTC group contains a failed, interrupted or unsupported result'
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
        || message.content.some(block => !['tool-call', 'reasoning'].includes(block.type) && !isText(block))
      const mixed = message.content.some(block => isText(block) && block.text.trim())
      group = { entries: [{ event, message }], pending, mixed, reason: unsupported ? 'Unsupported or protected assistant call group' : undefined }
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
  const tableExists = () => connection.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'storage_usage'").get()

  const existed = Boolean(tableExists())
  connection.exec('BEGIN IMMEDIATE')
  try {
    if (!existed && !tableExists()) {
      // Initialize card and snapshot totals for databases that predate quota tracking.
      // Existing usage tables and triggers remain in place.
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
            INSERT INTO storage_usage (session_id, card_bytes, snapshot_bytes)
            VALUES (NEW.session_id, ${insertCard}, ${insertSnapshot})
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
const defaults = {
  enabled: true, autoStage: true, batchRatio: 0.05, batchMinTokens: 2000, batchMaxTokens: 8000,
  nativePressureRatio: 0.8,
}

const retiredSettings = new Set([
  'autoRecall', 'recallTimeoutMs', 'recallMaxResults', 'recallTokenBudget', 'recallMinScore',
  'recallCooldownMs', 'recallFailureThreshold', 'recallSilent',
  'toolSet', 'searchPageSize', 'searchTokenBudget', 'embeddingBaseUrl', 'embeddingModel', 'embeddingTimeoutMs',
  'sqliteVecPath', 'backfillBatchSize', 'backfillConcurrency',
]);

function compressionSettings(config) {
  return Object.fromEntries(Object.entries(config).filter(([key]) => Object.hasOwn(defaults, key)))
}

function validateSettings({ enabled, autoStage, batchRatio, batchMinTokens, batchMaxTokens,
  nativePressureRatio }) {
  if ([enabled, autoStage].some(value => typeof value !== 'boolean')) {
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
  const { workspaceOverrides = {} } = config
  const inherited = { ...defaults, ...compressionSettings(config) }
  validateSettings(inherited)
  if (!workspaceOverrides || typeof workspaceOverrides !== 'object' || Array.isArray(workspaceOverrides)) {
    throw new Error('Configure context staging workspaceOverrides as a map of absolute paths')
  }
  const workspaces = new Map()
  for (const [path, override] of Object.entries(workspaceOverrides)) {
    if (!isAbsolute(path) || !override || typeof override !== 'object' || Array.isArray(override) ||
      Object.keys(override).some(key => !Object.hasOwn(defaults, key) && !retiredSettings.has(key))) {
      throw new Error('Invalid context staging workspace override')
    }
    const settings = { ...inherited, ...compressionSettings(override) }
    validateSettings(settings)
    workspaces.set(path, settings)
  }
  return session => workspaces.get(session?.header?.cwd) ?? inherited
}

// Only explicitly designated tools. Observe the current turn in order, never scan history.
function observeAnswer(turn, event, config, finalAnswerTools, ctx) {
  if (!turn || turn.ended || turn.ineligible || !finalAnswerTools.size ||
    (config.finalAnswerKeepFirst && turn.id === 1)) return
  const files = config.storageMode === 'files'
  const { type, data, surfaceOp } = event
  const reject = reason => {
    turn.ineligible = true
    ctx.logger?.debug?.(`Context staging kept the original answer evidence: ${reason}`)
    turn.calls = turn.sources = turn.reply = turn.observed = undefined
  }
  if (type === 'compaction/start' || (type === 'agent/inbox/spliced' && turn.calls)) return reject('interrupted or native compaction')
  if (type === 'tool/ptc-dispatch' && turn.calls) {
    const call = turn.calls.get(data.parentCallId)
    if (files) {
      const root = turn.calls.get(data.rootCallId)
      if (!root?.ptc) return
      if (root !== call || root.dispatch || data.isError !== false || data.error || !finalAnswerTools.has(data.name)) root.unverified = true
      else root.dispatch = { name: data.name, subCallId: data.subCallId }
      return
    }
    if (!call?.ptc || call.dispatch || data.isError || !finalAnswerTools.has(data.name) ||
      data.content?.length !== 1 || !isText(data.content[0])) return reject('unverified PTC dispatch')
    call.dispatch = data
    return
  }
  if (!surfaceOp) return
  // A host replacement can shadow one result without invalidating its siblings.
  if (files && surfaceOp.op === 'replace') return
  if (!turn.calls && type !== 'assistant/message') return
  const { message, interrupted, step } = data
  if (surfaceOp !== 'append' || interrupted || data.error || message?.isError || data.turn !== turn.id || turn.reply) return reject('interrupted, failed or unowned event')
  if (!files) turn.observed ??= []
  if (type === 'assistant/message') {
    if (message?.role !== 'assistant' || turn.calls?.size) return reject('assistant message or call ownership cannot be verified')
    const blocks = message.content.filter(block => block.type !== 'reasoning')
    const finish = data.stream?.at(-1)?.chunk
    if (turn.sources?.length && blocks.length === 1 && isText(blocks[0]) && blocks[0].text.trim() &&
      finish?.type === 'finish' && finish.reason?.kind === 'stop') {
      turn.reply = event
    } else {
      const calls = blocks.filter(block => block.type === 'tool-call')
      if (!calls.length || blocks.some(block => block.type !== 'tool-call' && !isText(block)) ||
        (!config.finalAnswerBatch && (turn.calls || calls.length !== 1))) return reject('unsupported assistant content or call group')
      turn.calls = new Map()
      for (const block of calls) {
        const ptc = config.finalAnswerBatch && block.name === 'run_code'
        if (typeof block.id !== 'string' || turn.calls.has(block.id) ||
          (!files && !ptc && !finalAnswerTools.has(block.name))) return reject('unsupported or duplicate call')
        turn.calls.set(block.id, { name: block.name, step, ptc, ...(files ? { owner: event } : {}),
          readArguments: files && block.name === 'read' ? block.arguments : undefined })
      }
    }
  } else if (type === 'tool/result') {
    const id = message.source?.callId
    const call = turn.calls.get(id)
    if (!call || step !== call.step || message.role !== 'tool') return reject('result ownership cannot be verified')
    if (files) {
      turn.calls.delete(id)
      const bound = call.ptcDisplay && call.ptcDisplay === digest(JSON.stringify(message.content))
      const name = call.ptc && (call.unverified || !bound) ? undefined : call.dispatch?.name ?? call.name
      if (!finalAnswerTools.has(name) || !message.content.length || !message.content.every(isText)) {
        ctx.logger?.debug?.('Context staging kept an unverified or ineligible tool result')
        return
      }
      turn.sources ??= []
      turn.sources.push({ event, name, owner: call.owner, readArguments: call.readArguments, displayDigest: messageDigest(message) })
      return
    }
    if (!message.content.length || !message.content.every(isText)) return reject('result content cannot be verified')
    if (call.ptc && (!call.dispatch || message.content.length !== 1 ||
      message.content[0].text !== call.dispatch.content[0].text + '\n')) return reject('PTC result does not match dispatch')
    turn.calls.delete(id)
    turn.sources ??= []
    turn.sources.push({ event, name: call.dispatch?.name ?? call.name, readArguments: call.readArguments })
  } else return reject('unexpected surface event')
  if (!files) turn.observed.push({ event, displayDigest: messageDigest(message) })
}


function answerSettings(config) {
  const names = config.finalAnswerTools ?? []
  if (!Array.isArray(names) || names.some(name => typeof name !== 'string' || !name.trim() ||
    name !== name.trim() || /[\r\n]/.test(name) || name === 'run_code' || name.startsWith('context_staging_'))) {
    throw new Error('Specify exact native source tool names for finalAnswerTools')
  }
  const finalAnswerTools = new Set(names)
  const retention = config.finalAnswerRetain ?? {}
  if (typeof retention !== 'object' || Array.isArray(retention)) throw new Error('finalAnswerRetain must map tools to ranges')
  const retainByTool = new Map(Object.entries(retention))
  for (const key of ['finalAnswerBatch', 'finalAnswerKeepFirst', 'finalAnswerKeepLatest']) {
    if (config[key] !== undefined && typeof config[key] !== 'boolean') throw new Error(`${key} must be boolean`)
  }
  for (const [name, selections] of retainByTool) {
    if (!finalAnswerTools.has(name) || !Array.isArray(selections) || selections.some(s => !s ||
      Object.keys(s).some(k => !['block', 'startLine', 'endLine'].includes(k)) || !isSequence(s.block) || s.block < 1 ||
      ((s.startLine !== undefined || s.endLine !== undefined) &&
        (!isSequence(s.startLine) || s.startLine < 1 || !isSequence(s.endLine) || s.endLine < s.startLine)))) {
      throw new Error('finalAnswerRetain requires approved tool names and valid displayed ranges')
    }
  }
  return { finalAnswerTools, retainByTool }
}

export function apply(ctx, config = {}) {
  if (config.storageMode === 'files') return applyFiles(ctx, config, { resolveSettings, answerSettings, observeAnswer, matchesSurface, replaceAt, shortenedOutput, extractDisplay, messageDigest })
  const { snapshotPath } = config
  const settingsFor = resolveSettings(config)
  const { finalAnswerTools, retainByTool } = answerSettings(config)
  let active = true
  let sessions = new WeakMap()
  const recoveries = new WeakMap()
  const configDefaults = configuredStoragePolicy(config)
  const activity = new Map()
  const observedArchives = new Map()
  const sessionStats = new Map()
  let archiveTicks = 0
  let checkingStorage = false
 let database
  function db() {
    if (database) return database
    if (typeof snapshotPath !== 'string' || !isAbsolute(snapshotPath)) {
      throw new Error('Configure an absolute context staging snapshotPath')
    }
    mkdirSync(dirname(snapshotPath), { recursive: true, mode: 0o700 })
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
    const connection = new DatabaseSync(snapshotPath)
    try {
      connection.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS snapshots (
          session_id TEXT NOT NULL, id TEXT NOT NULL, source_seq INTEGER NOT NULL,
          content TEXT NOT NULL, card TEXT NOT NULL, created_at INTEGER,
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
        CREATE TABLE IF NOT EXISTS recent_answers (
          session_id TEXT NOT NULL, tool_group TEXT NOT NULL, pointer TEXT NOT NULL,
          PRIMARY KEY (session_id, tool_group)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS submissions (
          session_id TEXT NOT NULL, id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'unsubmitted', 'unknown')),
          preserve_evidence INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (session_id, id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS pending_submissions ON submissions (session_id) WHERE status = 'pending';
      `)
      if (!connection.prepare('PRAGMA table_info(snapshots)').all().some(column => column.name === 'created_at')) {
        // Legacy cards keep an unknown creation time instead of inheriting the upgrade time.
        connection.exec('ALTER TABLE snapshots ADD COLUMN created_at INTEGER')
      }
      if (!connection.prepare('PRAGMA table_info(submissions)').all().some(column => column.name === 'preserve_evidence')) {
        connection.exec('ALTER TABLE submissions ADD COLUMN preserve_evidence INTEGER NOT NULL DEFAULT 0')
      }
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
    sessionStats.clear()
    sessions = new WeakMap()
    database?.close()
  })

  function observeSession(session, firstSeq) {
    let state = sessions.get(session)
    if (!state) {
      state = {
        candidates: new Set(), readSeq: -1, firstSeq, archivedAttempts: new Map(),
        pendingPhases: new Set(), pendingSources: new Map(), pendingTokens: 0, receipts: [],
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
      FROM storage_usage WHERE card_bytes + snapshot_bytes > 0
      ORDER BY card_bytes + snapshot_bytes DESC, session_id
    `).all()
    const sessions = rows.map(row => ({ ...row, ...(isRunning(agents, row.sessionId) && { running: true }) }))
    return { totalBytes: sessions.reduce((total, row) => total + row.cardBytes + row.snapshotBytes, 0), sessions }
  }

  function releaseSession(sessionId) {
    const session = ctx.sessions.get(sessionId)
    if (session) sessions.delete(session)
  }

  function retireActivity(sessionId) {
    const lastUsed = activity.get(sessionId)
    activity.delete(sessionId)
    if (lastUsed === undefined || (!database && (!snapshotPath || !existsSync(snapshotPath)))) return
    try {
      db().prepare('UPDATE session_meta SET last_used = max(last_used, ?) WHERE session_id = ?').run(lastUsed, sessionId)
    } catch (error) {
      ctx.logger?.warn('Context staging activity could not be saved', error)
    }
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
    const bytesOf = row => row ? row.cardBytes + row.snapshotBytes : 0
    const released = (sessionId, freedBytes, beforeSession, afterSession) => {
      if (freedBytes > 0) actions.push({ kind, sessionId, freedBytes, beforeBytes: beforeSession, afterBytes: afterSession })
      remaining -= freedBytes
    }
    if (kind === 'archived-evidence' || kind === 'archived-cards') {
      for (const sessionId of archived) {
        if (remaining <= targetBytes) break
        const row = byId.get(sessionId)
        if (!row || bytesOf(row) <= 0) continue
        if (isRunning(agents, sessionId)) continue
        const before = bytesOf(row)
        if (kind === 'archived-evidence') {
          if (row.snapshotBytes <= 0) continue
          clearEvidence(connection, sessionId)
          connection.prepare('DELETE FROM snapshot_bodies WHERE session_id = ?').run(sessionId)
        } else {
          connection.prepare('DELETE FROM recent_answers WHERE session_id = ?').run(sessionId)
          connection.prepare('DELETE FROM snapshots WHERE session_id = ?').run(sessionId)
          connection.prepare('DELETE FROM corrections WHERE session_id = ?').run(sessionId)
          connection.prepare('DELETE FROM submissions WHERE session_id = ?').run(sessionId)
          connection.prepare('DELETE FROM snapshot_bodies WHERE session_id = ?').run(sessionId)
          releaseSession(sessionId)
          activity.delete(sessionId)
        }
        const afterRow = connection.prepare(`
          SELECT card_bytes AS cardBytes, snapshot_bytes AS snapshotBytes FROM storage_usage WHERE session_id = ?
        `).get(sessionId)
        const after = bytesOf(afterRow)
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
        const before = bytesOf(current)
        clearEvidence(connection, row.sessionId)
        connection.prepare('DELETE FROM snapshot_bodies WHERE session_id = ?').run(row.sessionId)
        const afterRow = connection.prepare(`
          SELECT card_bytes AS cardBytes, snapshot_bytes AS snapshotBytes FROM storage_usage WHERE session_id = ?
        `).get(row.sessionId)
        const after = bytesOf(afterRow)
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
        let total = usageTotal(connection)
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
          const lastUsed = new Map(connection.prepare(`
            SELECT usage.session_id AS sessionId, coalesce(meta.last_used, 0) AS lastUsed
            FROM storage_usage AS usage LEFT JOIN session_meta AS meta USING (session_id)
          `).all().map(row => [row.sessionId, Math.max(row.lastUsed, activity.get(row.sessionId) ?? 0)]))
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

  function runStorageCheck(options) {
    if (!active) return
    try {
      return checkStorage(options)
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
    connection.prepare('DELETE FROM recent_answers WHERE session_id = ?').run(sessionId)
    const updates = []
    for (const row of connection.prepare('SELECT rowid, id, source_seq, content, card, created_at FROM snapshots WHERE session_id = ?').iterate(sessionId)) {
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
    const insert = connection.prepare('INSERT INTO snapshots (rowid, session_id, id, source_seq, content, card, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    for (const row of updates) {
      // Use the existing metering triggers and retain insertion order.
      remove.run(row.rowid)
      insert.run(row.rowid, sessionId, row.id, row.source_seq, row.content, row.card, row.created_at)
    }
    // Retire released retries without retaining their payload or blocking independent phases.
    const state = sessions.get(ctx.sessions.get(sessionId))
    if (state?.pendingPhases.size && updates.length) {
      const releasedIds = new Set(updates.map(row => row.id))
      for (const phase of state.pendingPhases) {
        if (!releasedIds.has(phase.id)) continue
        removePhase(state, phase)
        for (const { seq } of phase.saved) state.pendingSources.set(seq, null)
      }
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
          connection.prepare('DELETE FROM recent_answers WHERE session_id = ?').run(sessionId)
          connection.prepare('DELETE FROM snapshots WHERE session_id = ?').run(sessionId)
          connection.prepare('DELETE FROM corrections WHERE session_id = ?').run(sessionId)
          connection.prepare('DELETE FROM submissions WHERE session_id = ?').run(sessionId)
          connection.prepare('DELETE FROM session_meta WHERE session_id = ?').run(sessionId)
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
    if (scope === 'session') {
      activity.delete(sessionId)
      observedArchives.delete(sessionId)
    }
    return deleted
  }

  ctx.on('session/created', session => {
    const recovery = recover(session)
    recoveries.set(session, recovery)
    return recovery
  })
  ctx.on('session/disposed', session => {
    sessions.delete(session)
    if (getSessionStats(session)) clearSessionStats(session.id)
    retireActivity(session.id)
  })
  ctx.on('workspace/session-archived', ({ sessionId }) => {
    releaseSession(sessionId)
    clearSessionStats(sessionId)
    retireActivity(sessionId)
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

  // The Session Store only knows live Sessions, and disposal also fires for normal closes.
  function knownSession(sessionId, agents) {
    return ctx.sessions.get(sessionId) || isRunning(agents, sessionId) ||
      ctx.get?.('workspaceRegistry')?.archivedSessionIds?.includes(sessionId) || observedArchives.has(sessionId)
  }

  async function orphanStatus(sessionId, agents) {
    try {
      if (knownSession(sessionId, agents)) return 'present'
      const persistence = ctx.get?.('sessionPersistence')
      if (typeof persistence?.stat !== 'function') return 'unknown'
      const stored = await persistence.stat(sessionId)
      if (stored !== undefined || knownSession(sessionId, agents)) return 'present'
      // JSONL stat also returns undefined for malformed headers. Check artifact existence
      // via the public backend API, without opening or migrating a host log.
      if (typeof persistence.hasStoredJsonl !== 'function') return 'unknown'
      const exists = await persistence.hasStoredJsonl(sessionId)
      if (exists === true || knownSession(sessionId, agents)) return 'present'
      if (exists !== false) return 'unknown'
      return await persistence.stat(sessionId) === undefined && !knownSession(sessionId, agents) ? 'orphan' : 'present'
    } catch (error) {
      ctx.logger?.warn('Context staging could not verify the stored session', error)
      return 'unknown'
    }
  }

  function settingsView(canSave) {
    const registry = ctx.get?.('workspaceRegistry')
    const workspaces = new Map((registry?.list?.() ?? []).map(({ path, title }) => [path, { path, title, overrides: {} }]))
    for (const [path, overrides] of Object.entries(config.workspaceOverrides ?? {})) {
      workspaces.set(path, { path, title: workspaces.get(path)?.title ?? path, overrides: compressionSettings(overrides) })
    }
    const global = Object.fromEntries(Object.entries(defaults).map(([key, value]) => [key, config[key] ?? value]))
    return { global, workspaces: [...workspaces.values()], canSave }
  }

  function updateSettings(current, { workspace, values }) {
    const next = { ...current }
    if (workspace === undefined) Object.assign(next, values)
    else {
      const overrides = { ...current.workspaceOverrides?.[workspace] }
      for (const [key, value] of Object.entries(values)) {
        if (value === null) delete overrides[key]
        else overrides[key] = value
      }
      next.workspaceOverrides = { ...current.workspaceOverrides, [workspace]: overrides }
      if (!Object.keys(overrides).length) delete next.workspaceOverrides[workspace]
    }
    resolveSettings(next)
    return next
  }

  ctx.inject(['webServer', 'agents'], child => {
    child.effect(() => child.webServer.register({
      kind: 'exact', path: '/api/context-staging/settings', auth: 'required',
      async handler(req, res) {
        const reply = (status, body) => {
          res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(body))
        }
        const editor = ctx.get?.('configEditor')
        const entry = ctx.fiber?.entry
        const canSave = Boolean(entry && typeof editor?.edit === 'function')
        if (req.method === 'GET') return reply(200, settingsView(canSave))
        if (req.method !== 'PUT') return reply(405, { error: 'method' })
        if (!canSave) return reply(503, { error: 'settings-unavailable' })
        let patch
        try {
          patch = await readStorageSettingsBody(req)
          const { workspace, values } = patch
          if (Object.keys(patch).some(key => key !== 'values' && key !== 'workspace') ||
            !values || typeof values !== 'object' || Array.isArray(values) || !Object.keys(values).length ||
            (workspace !== undefined && (typeof workspace !== 'string' || !isAbsolute(workspace)))) {
            return reply(400, { error: 'settings-invalid' })
          }
          for (const [key, value] of Object.entries(values)) {
            const defaultValue = Object.hasOwn(defaults, key) ? defaults[key] : undefined
            if (defaultValue === undefined || (typeof value !== typeof defaultValue && !(workspace !== undefined && value === null))) {
              return reply(400, { error: 'settings-invalid' })
            }
          }
          updateSettings(config, patch)
        } catch (error) {
          return reply(400, { error: 'settings-invalid' })
        }
        try {
          await editor.edit(entry, current => updateSettings(current, patch))
          return reply(200, { saved: true })
        } catch (error) {
          ctx.logger?.warn('Context staging settings could not be saved', error)
          return reply(409, { error: 'settings-rejected' })
        }
      },
    }))
    child.effect(() => child.webServer.register({
      kind: 'exact', path: '/api/context-staging/storage', auth: 'required',
      async handler(req, res) {
        const reply = (status, body) => {
          res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(body))
        }
        try {
          const params = new URL(req.url, 'http://localhost').searchParams
          if (req.method === 'DELETE') {
            const ids = params.getAll('sessionId')
            const cards = params.getAll('cardId')
            const scope = params.get('scope') ?? 'session'
            if (ids.length !== 1 || !ids[0] || params.getAll('scope').length > 1 ||
              !['session', 'evidence', 'card', 'orphan'].includes(scope) || req.headers['x-context-staging-confirm'] !== `delete-${scope}` ||
              (scope === 'card' ? cards.length !== 1 || !cards[0] : cards.length !== 0)) {
              return reply(400, { error: 'confirmation' })
            }
            if (isRunning(child.agents, ids[0])) return reply(409, { error: 'running' })
            if (scope === 'orphan' && (await orphanStatus(ids[0], child.agents) !== 'orphan' || !active || knownSession(ids[0], child.agents))) {
              return reply(409, { error: 'orphan-status-changed' })
            }
            if (!deleteStorage(ids[0], scope === 'orphan' ? 'session' : scope, cards[0])) return reply(404, { error: 'card' })
            if (scope === 'orphan') runStorageCheck({ reclaim: false })
            else runStorageCheck()
          } else if (req.method !== 'GET') return reply(405, { error: 'method' })
          else if (params.get('check') === 'orphaned') {
            const orphans = []
            let unknown = 0
            for (const { sessionId } of storageUsage(child.agents).sessions) {
              if (!active) return reply(503, { error: 'unavailable' })
              const status = await orphanStatus(sessionId, child.agents)
              if (status === 'orphan') orphans.push(sessionId)
              if (status === 'unknown') unknown++
            }
            return reply(200, { orphans, unknown })
          }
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

  function listCards(sessionId, { ids } = {}) {
    if (typeof sessionId !== 'string' || !sessionId) return []
    if (!database && (!snapshotPath || !existsSync(snapshotPath))) return []
    const connection = db()
    const select = `SELECT s.id, s.source_seq, s.content, s.card, p.status
      FROM snapshots s LEFT JOIN submissions p ON p.session_id = s.session_id AND p.id = s.id`
    const sessionWhere = `WHERE s.session_id = ?`
    const rows = ids
      ? connection.prepare(`${select} ${sessionWhere} AND s.id IN (SELECT value FROM json_each(?))`).all(sessionId, JSON.stringify(ids))
      : connection.prepare(`${select} ${sessionWhere} ORDER BY s.rowid`).all(sessionId)
    const records = new Map()
    function remember(row) {
      let saved
      try { saved = JSON.parse(row.content) } catch { return }
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return
      const record = { row, saved }
      records.set(row.id, record)
      return record
    }
    for (const row of rows) remember(row)
    const selected = [...records.keys()]
    let childLookup
    function loadChild(id) {
      childLookup ??= connection.prepare(`${select} ${sessionWhere} AND s.id = ?`)
      const row = childLookup.get(sessionId, id)
      if (row) return remember(row)
    }
    const evidenceCache = new Map()
    function evidence(id, stack = new Set()) {
      if (evidenceCache.has(id)) return evidenceCache.get(id)
      const record = records.get(id) ?? loadChild(id)
      if (!record || stack.has(id)) return { entries: [], ranges: [] }
      stack.add(id)
      const { row, saved } = record
      let entries = Array.isArray(saved.entries)
        ? saved.entries.filter(entry => entry && Number.isSafeInteger(entry.seq))
          .map(entry => ({ seq: entry.seq, type: typeof entry.type === 'string' ? entry.type : 'unknown' }))
        : null
      let ranges = Array.isArray(saved.ranges)
        ? saved.ranges.filter(range => range && Number.isSafeInteger(range.startSeq) && Number.isSafeInteger(range.endSeq) && range.endSeq >= range.startSeq)
          .map(range => ({ startSeq: range.startSeq, endSeq: range.endSeq }))
        : null
      const children = Array.isArray(saved.children) ? saved.children.filter(child => typeof child === 'string') : []
      if (children.length && (!entries || !ranges)) {
        const childEvidence = children.map(child => evidence(child, stack))
        entries ??= childEvidence.flatMap(item => item.entries)
        ranges ??= childEvidence.flatMap(item => item.ranges)
      }
      if (!entries) entries = [{ seq: row.source_seq, type: 'tool/result' }]
      if (!ranges) {
        const seqs = entries.map(entry => entry.seq)
        ranges = seqs.length
          ? [{ startSeq: Math.min(...seqs), endSeq: Math.max(...seqs) }]
          : [{ startSeq: row.source_seq, endSeq: row.source_seq }]
      }
      entries.sort((a, b) => a.seq - b.seq)
      entries = entries.filter((entry, index) => index === 0 || entry.seq !== entries[index - 1].seq)
      ranges.sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq)
      const result = { entries, ranges }
      stack.delete(id)
      evidenceCache.set(id, result)
      return result
    }
    const cards = []
    for (const id of selected) {
      const { row, saved } = records.get(id)
      const children = Array.isArray(saved.children) ? saved.children.filter(child => typeof child === 'string') : []
      const kind = saved.kind === 'parent' || saved.kind === 'phase' || saved.kind === 'output'
        ? saved.kind : children.length ? 'parent' : Array.isArray(saved.entries) ? 'phase' : 'output'
      const { entries, ranges } = evidence(id)
      const rawBenefit = saved.benefit
      const benefit = rawBenefit && [rawBenefit.before, rawBenefit.after, rawBenefit.saved].every(Number.isFinite)
        ? {
          before: rawBenefit.before, after: rawBenefit.after, saved: rawBenefit.saved,
          ratio: Number.isFinite(rawBenefit.ratio) ? rawBenefit.ratio
            : rawBenefit.before > 0 ? rawBenefit.saved / rawBenefit.before : null,
        } : null
      const carry = Array.isArray(saved.carry) ? saved.carry.filter(fact => typeof fact === 'string') : []
      cards.push({
        id, kind,
        status: row.status ?? 'committed',
        title: typeof saved.title === 'string' && saved.title.trim() ? saved.title.trim()
          : typeof saved.task === 'string' && saved.task.trim() ? saved.task.trim() : null,
        task: typeof saved.task === 'string' && saved.task ? saved.task : null,
        conclusion: typeof saved.conclusion === 'string' ? saved.conclusion : legacyCardText(row.card, id),
        carry, children, childCount: children.length,
        ranges, entries,
        positions: Array.isArray(saved.positions) ? saved.positions.filter(Number.isSafeInteger) : [],
        benefit,
      })
    }
    cards.sort((a, b) => (a.ranges[0]?.startSeq ?? 0) - (b.ranges[0]?.startSeq ?? 0) || a.id.localeCompare(b.id))
    return cards
  }

  const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null
  const statsMetric = () => ({ count: 0, sum: 0, peak: null })
  const statsEffect = () => ({ count: 0, estimatedTokens: 0, measured: 0 })

  function clearSessionStats(sessionId) {
    sessionStats.delete(sessionId)
  }

  function getSessionStats(session) {
    const stats = sessionStats.get(session.id)
    return stats?.owner.deref() === session ? stats : undefined
  }

  function modelInputUsage(data) {
    let usage = data.usage
    if (!usage && Array.isArray(data.stream)) {
      // Usage remains a raw record in the public compact stream format.
      for (let i = data.stream.length - 1; i >= 0; i--) {
        const record = data.stream[i]
        if (record?.type === 'chunk' && record.chunk?.type === 'usage') {
          usage = record.chunk.usage
          break
        }
      }
    }
    const uncached = tokenCount(usage?.inputTokens)
    const cacheRead = tokenCount(usage?.cacheReadTokens)
    const cacheWrite = tokenCount(usage?.cacheWriteTokens)
    const total = tokenCount(usage?.totalTokens)
    const output = tokenCount(usage?.outputTokens)
    const splitCache = cacheRead !== null && cacheWrite !== null ? tokenCount(cacheRead + cacheWrite) : null
    const reportedInput = total !== null && output !== null ? tokenCount(total - output) : null
    const splitInput = uncached !== null && splitCache !== null ? tokenCount(uncached + splitCache) : null
    const consistent = reportedInput === null || (splitInput === null || splitInput === reportedInput) &&
      (uncached ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) <= reportedInput
    const input = consistent ? reportedInput ?? splitInput : null
    const cached = consistent && input !== null && uncached !== null ? input - uncached : splitCache
    return { input, uncached, cached, cacheRead, cacheWrite }
  }

  function recordStatsEffect(effect, estimate) {
    effect.count++
    if (Number.isSafeInteger(estimate)) {
      effect.estimatedTokens += estimate
      effect.measured++
    }
  }

  function statsMessageTokens(message) {
    try { return tokenCount(ctx.tokenMeter.estimateMessage(message)) } catch { return null }
  }

  function recordNestedReadback(session, message) {
    const stats = getSessionStats(session)
    if (stats) recordStatsEffect(stats.readbackAdded, statsMessageTokens(message))
  }

  function observeStagingReplacement(session, event, stats, prune) {
    const { data, type, surfaceOp } = event
    const message = type === 'tool/result' ? data.message : data
    const text = message?.content?.length === 1 && isText(message.content[0]) ? message.content[0].text : ''
    const paired = prune?.seq === event.seq - 1 && prune.startSeq === surfaceOp.startSeq && prune.endSeq === surfaceOp.endSeq
    if (type === 'tool/result' && paired && message.source?.callId && /^\[Evidence read: cs-[a-f0-9-]+\. Original omitted\.\]$/.test(text)) {
      const after = statsMessageTokens(message)
      recordStatsEffect(stats.readback, prune.tokens !== null && after !== null ? prune.tokens - after : null)
      return
    }
    if (type === 'user/message' && message?.source?.kind === 'context-staging' && message.id?.startsWith('cs-receipt-')) {
      if (!paired) return
      const effect = text.startsWith('Evidence read: ') ? stats.readback : stats.management
      const after = statsMessageTokens(message)
      recordStatsEffect(effect, prune.tokens !== null && after !== null ? prune.tokens - after : null)
      return
    }
    const id = /\[\.\.\. omitted; context_staging_read (cs-[a-f0-9-]+) \d+\/\d+\]$/.exec(text)?.[1] ??
      /^Context staging card (cs-[a-f0-9-]+)\n/.exec(text)?.[1]
    if (!id || !database) return
    const row = database.prepare('SELECT card, content FROM snapshots WHERE session_id = ? AND id = ?').get(session.id, id)
    if (!row) return
    const saved = JSON.parse(row.content)
    // Position and exact payload bind this event to the plugin’s save. Parents
    // can replace existing cards without emitting a separate prune marker.
    if (!saved.positions?.length || !matchesCard(event, message, id, saved, row.card, saved.positions.length - 1)) return
    if (type === 'tool/result' && (!message.source?.callId || (!paired && saved.kind !== 'parent'))) return
    if (type === 'user/message' && message.source?.kind !== 'context-staging') return
    recordStatsEffect(stats.compression, saved.benefit?.saved)
  }

  function observeSessionStats(session, event) {
    if (!active || ctx.sessions.get?.(session.id) !== session || observedArchives.has(session.id)) return
    const { seq, type, data, surfaceOp } = event
    if (!Number.isSafeInteger(seq) || !data) return
    const request = type === 'assistant/attempt' || (type === 'assistant/message' && surfaceOp === 'append')
    const pruning = type === 'compaction/prune'
    const replacement = surfaceOp?.op === 'replace' && (type === 'user/message' || type === 'tool/result')
    const recall = type === 'user/message' && surfaceOp === 'append' && data.source?.kind === 'context-staging' &&
      data.id?.startsWith('cs-recall-') && data.source.recall
    let stats = getSessionStats(session)
    const readCall = type === 'tool/call' && data.name === 'context_staging_read' && typeof data.callId === 'string'
    const resultCallId = type === 'tool/result' && surfaceOp === 'append' && data.message?.source?.callId
    const readCallEvent = resultCallId && stats?.readCalls.get(resultCallId)
    if (!request && !pruning && !replacement && !recall && !readCall && !readCallEvent) return
    if (stats && seq <= stats.lastSeq) return
    if (!stats) {
      stats = { owner: new WeakRef(session), requests: 0, attempts: 0, metrics: {}, trend: [], readCalls: new Map(),
        compression: statsEffect(), management: statsEffect(), readback: statsEffect(),
        readbackAdded: statsEffect(), recall: statsEffect() }
    }
    sessionStats.delete(session.id)
    sessionStats.set(session.id, stats)
    if (sessionStats.size > 128) sessionStats.delete(sessionStats.keys().next().value)
    stats.lastSeq = seq
    const prune = stats.prune
    stats.prune = undefined
    if (request) {
      const values = modelInputUsage(data)
      stats.requests++
      if (type === 'assistant/attempt') stats.attempts++
      for (const [field, value] of Object.entries(values)) {
        const metric = stats.metrics[field] ??= statsMetric()
        if (value === null) continue
        metric.count++
        metric.sum += value
        metric.peak = Math.max(metric.peak ?? 0, value)
      }
      stats.trend.push({ request: stats.requests, input: values.input })
      if (stats.trend.length > 12) stats.trend.shift()
    } else if (pruning) {
      stats.prune = { seq, startSeq: data.shadowedRange?.start, endSeq: data.shadowedRange?.end,
        tokens: tokenCount(data.shadowedTokenCount) }
    } else if (recall) {
      recordStatsEffect(stats.recall, tokenCount(recall.usedTokens))
    } else if (readCall) {
      stats.readCalls.set(data.callId, { turn: data.turn, step: data.step })
      if (stats.readCalls.size > 32) stats.readCalls.delete(stats.readCalls.keys().next().value)
    } else if (readCallEvent) {
      stats.readCalls.delete(resultCallId)
      if (!data.error && !data.message.isError && data.turn === readCallEvent.turn && data.step === readCallEvent.step) {
        recordStatsEffect(stats.readbackAdded, statsMessageTokens(data.message))
      }
    } else {
      // Measurement must never interfere with a committed Session event.
      try { observeStagingReplacement(session, event, stats, prune) } catch { /* Missing or unavailable estimate. */ }
    }
  }

  ctx.inject(['webServer'], child => child.effect(() => child.webServer.register({
    kind: 'exact', path: '/api/context-staging/stats', auth: 'required',
    handler(req, res) {
      const reply = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(body))
      }
      if (req.method !== 'GET') return reply(405, { error: 'method' })
      const ids = new URL(req.url, 'http://localhost').searchParams.getAll('sessionId')
      if (ids.length !== 1 || !ids[0]) return reply(400, { error: 'session' })
      const session = ctx.sessions.get(ids[0])
      const record = session && getSessionStats(session)
      if (!record) return reply(200, { stats: null })
      const { requests, attempts, metrics, trend, compression, management, readback, readbackAdded, recall } = record
      const pendingTokens = sessions.get(session)?.pendingTokens ?? 0
      return reply(200, { stats: { requests, attempts, pendingTokens, metrics, trend, compression, management, readback, readbackAdded, recall } })
    },
  })))

  ctx.inject(['webServer'], child => child.effect(() => child.webServer.register({
    kind: 'exact', path: '/api/context-staging/cards', auth: 'required',
    handler(req, res) {
      const reply = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(body))
      }
      if (req.method !== 'GET') return reply(405, { error: 'method' })
      try {
        const params = new URL(req.url, 'http://localhost').searchParams
        const ids = params.getAll('sessionId')
        if (ids.length !== 1 || !ids[0]) return reply(400, { error: 'session' })
        if ([...params.keys()].some(key => key !== 'sessionId')) return reply(400, { error: 'parameters' })
        return reply(200, { cards: listCards(ids[0]) })
      } catch (error) {
        ctx.logger?.warn('Context staging card request failed', error)
        return reply(500, { error: 'cards' })
      }
    },
  })))

  ctx.inject(['webServer'], child => child.effect(() => child.webServer.register({
    kind: 'exact', path: '/api/context-staging/evidence', auth: 'required',
    async handler(req, res) {
      const reply = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(body))
      }
      if (req.method !== 'GET') return reply(405, { error: 'method' })
      const params = new URL(req.url, 'http://localhost').searchParams
      for (const name of ['sessionId', 'id', 'sourceSeq', 'block', 'startLine', 'lines']) {
        if (params.getAll(name).length > 1) return reply(400, { error: 'request' })
      }
      const sessionId = params.get('sessionId')
      const id = params.get('id')
      if (!sessionId || !id) return reply(400, { error: 'request' })
      function integer(name, fallback, min, max) {
        const raw = params.get(name)
        if (raw === null) return fallback
        if (!/^(?:0|[1-9]\d*)$/.test(raw)) return NaN
        const value = Number(raw)
        if (!Number.isSafeInteger(value) || value < min || (max !== undefined && value > max)) return NaN
        return value
      }
      const requestedSource = integer('sourceSeq', undefined, 0)
      const blockNumber = integer('block', 1, 1)
      const startLine = integer('startLine', 1, 1)
      const lineCount = integer('lines', 80, 1, 200)
      if ([requestedSource, blockNumber, startLine, lineCount].some(value => Number.isNaN(value))) {
        return reply(400, { error: 'request' })
      }
      try {
        if (!database && (!snapshotPath || !existsSync(snapshotPath))) return reply(404, { error: 'card-missing' })
        const row = db().prepare('SELECT source_seq, content, card FROM snapshots WHERE session_id = ? AND id = ?').get(sessionId, id)
        if (!row) return reply(404, { error: 'card-missing' })
        let parsed
        try { parsed = JSON.parse(row.content) } catch { return reply(410, { error: 'snapshot-missing' }) }
        const legacyArray = Array.isArray(parsed)
        if (!legacyArray && (!parsed || typeof parsed !== 'object')) return reply(410, { error: 'snapshot-missing' })
        const saved = legacyArray ? {} : parsed
        const children = Array.isArray(saved.children) ? saved.children.filter(child => typeof child === 'string') : []
        const entries = Array.isArray(saved.entries)
          ? saved.entries.filter(entry => entry && Number.isSafeInteger(entry.seq) && entry.content !== undefined)
          : []
        if (saved.kind === 'parent' || (children.length > 0 && entries.length === 0 && saved.output === undefined)) {
          return reply(404, { error: 'no-evidence' })
        }
        let sourceSeq, sourceType, sourceContent
        if (entries.length) {
          const source = requestedSource === undefined ? entries[0] : entries.find(entry => entry.seq === requestedSource)
          if (!source) return reply(404, { error: 'source-missing' })
          sourceSeq = source.seq
          sourceType = typeof source.type === 'string' ? source.type : 'unknown'
          sourceContent = source.content
        } else {
          if (requestedSource !== undefined && requestedSource !== row.source_seq) return reply(404, { error: 'source-missing' })
          sourceSeq = row.source_seq
          sourceType = 'tool/result'
          sourceContent = legacyArray ? parsed : (saved.output !== undefined ? saved.output : parsed)
        }
        const session = ctx.sessions.get(sessionId)
        const { content, origin } = await restoreEvidence(sessionId, session, sourceSeq, sourceType, sourceContent)
        const blocks = Array.isArray(content)
          ? content
          : [{ type: 'text', text: typeof content === 'string' ? content : JSON.stringify(content ?? '') }]
        if (!blocks.length || blockNumber > blocks.length) return reply(400, { error: 'block' })
        const block = blocks[blockNumber - 1]
        const blockType = block && typeof block === 'object' && typeof block.type === 'string' ? block.type : 'unknown'
        const rawText = block && typeof block === 'object' && typeof block.text === 'string' ? block.text : JSON.stringify(block ?? null)
        const blockLines = rawText.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? ['']
        const totalLines = blockLines.length
        if (startLine > totalLines) return reply(400, { error: 'range', totalLines })
        const endLine = Math.min(totalLines, startLine + lineCount - 1)
        return reply(200, {
          cardId: id, sourceSeq, sourceType, origin,
          block: blockNumber, totalBlocks: blocks.length, blockType,
          startLine, endLine, totalLines,
          text: blockLines.slice(startLine - 1, endLine).join(''),
          hasUnverifiedNotice: hasUnverifiedNotice(blocks),
        })
      } catch (error) {
        if (error?.code === 'snapshot-missing' || error?.code === 'reference-unavailable') {
          return reply(410, { error: error.code })
        }
        ctx.logger?.warn('Context staging sidebar evidence request failed', error)
        return reply(500, { error: 'evidence' })
      }
    },
  })))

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
        if (!trackSubmission) return
        const receipt = connection.prepare(`
          INSERT INTO submissions (session_id, id, status) VALUES (?, ?, 'pending')
          ON CONFLICT(session_id, id) DO UPDATE SET status = excluded.status, preserve_evidence = 1
          WHERE submissions.status = 'unsubmitted'
        `).run(session.id, id)
        if (!receipt.changes) throw new Error('An earlier staging submission is still unresolved')
      }
      const existing = connection.prepare('SELECT rowid, content, card, created_at FROM snapshots WHERE session_id = ? AND id = ?')
        .get(session.id, id)
      if (existing) {
        const oldContent = JSON.parse(existing.content)
        // Retrying a canceled submission reuses the saved evidence and only refreshes
        // the positions of its context replacement. Delete + insert keeps the mainline
        // storage usage triggers accurate for the changed snapshot payload.
        if (!Array.isArray(oldContent) && JSON.stringify(oldContent?.positions ?? null) !== JSON.stringify(saved.positions ?? null)) {
          const nextContent = JSON.stringify({ ...oldContent, positions: saved.positions })
          connection.prepare('DELETE FROM snapshots WHERE rowid = ?').run(existing.rowid)
          connection.prepare('INSERT INTO snapshots (rowid, session_id, id, source_seq, content, card, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(existing.rowid, session.id, id, seq, nextContent, existing.card, existing.created_at)
        }
        touchSessionMeta(connection, session.id, sessions.get(session)?.lastUsed ?? Date.now())
        markPending()
        connection.exec('RELEASE save_card')
        return true
      }
      const record = mapStoredEvidence(saved, content => saveBody(connection, session.id, content))
      const createdAt = Date.now()
      connection.prepare('INSERT INTO snapshots (session_id, id, source_seq, content, card, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(session.id, id, seq, JSON.stringify(record), card, createdAt)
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

  function cancelSaved(session, ids, status = 'unsubmitted') {
    try {
      settle(session, ids, status)
    } catch (error) {
      ctx.logger?.warn('Context staging could not register cancellation', error)
    }
  }

  async function verifySavedEvidence(session, ids, reused) {
    const connection = db()
    const lookup = connection.prepare('SELECT source_seq, content FROM snapshots WHERE session_id = ? AND id = ?')
    const body = connection.prepare('SELECT content FROM snapshot_bodies WHERE session_id = ? AND sha256 = ?')
    const records = new Map()
    const bodies = new Set()
    async function verify(id) {
      if (records.has(id)) return
      const row = lookup.get(session.id, id)
      if (!row) throw unavailableContent('snapshot-missing')
      records.set(id, row.content)
      const saved = JSON.parse(row.content)
      if (Array.isArray(saved.children) && saved.children.length) {
        for (const child of saved.children) await verify(child)
        return
      }
      const entries = Array.isArray(saved.entries) ? saved.entries
        : [{ seq: row.source_seq, type: 'tool/result', content: saved.output ?? saved }]
      if (!entries.length) throw unavailableContent('snapshot-missing')
      for (const { seq, type, content } of entries) {
        if (Array.isArray(content)) continue
        if (content?.released) throw unavailableContent('snapshot-missing')
        if (content?.snapshotHash) bodies.add(content.snapshotHash)
        else if (reused.has(id)) await restoreEvidence(session.id, session, seq, type, content)
        else if (!/^[a-f0-9]{64}$/.test(content?.sha256)) throw unavailableContent('reference-unavailable')
      }
    }
    for (const id of ids) await verify(id)
    return () => {
      for (const [id, content] of records) {
        if (lookup.get(session.id, id)?.content !== content) throw unavailableContent('snapshot-missing')
      }
      for (const hash of bodies) {
        const row = body.get(session.id, hash)
        if (!row || digest(row.content) !== hash || !Array.isArray(JSON.parse(row.content))) {
          throw unavailableContent('snapshot-missing')
        }
      }
    }
  }

  async function finishSubmission(session, ids, check, replacements, reused = new Set()) {
    try {
      await yieldToHost()
      let reason = check()
      if (!reason) {
        try {
          const confirm = await verifySavedEvidence(session, ids, reused)
          reason = check()
          if (!reason) confirm()
        } catch (error) {
          ctx.logger?.warn('Context staging evidence verification failed', error)
          reason = check() || 'Saved evidence is no longer recoverable. The original output remains in context.'
        }
      }
      if (reason) {
        cancelSaved(session, ids)
        return { reason }
      }
      const seq = session.seq
      const generation = session.surface.contentGeneration
      try {
        session.append(replacements)
      } catch (error) {
        const partial = session.seq !== seq || session.surface.contentGeneration !== generation
        cancelSaved(session, ids, partial ? 'unknown' : 'unsubmitted')
        return { error }
      }
      await settleAfterAppend(session, ids)
      return {}
    } finally {
      runStorageCheck()
    }
  }

  async function recover(session) {
    const boundary = session.seq
    const retained = []
    const confirmed = []
    try {
      if (!snapshotPath || !existsSync(snapshotPath)) return
      const pending = db().prepare(`
        SELECT s.id, s.card, s.source_seq AS sourceSeq, s.content, p.preserve_evidence AS preserveEvidence
        FROM submissions AS p JOIN snapshots AS s USING (session_id, id)
        WHERE p.session_id = ? AND p.status = 'pending'
      `).all(session.id)
      let durableBoundary
      for (const { id, card, sourceSeq, content, preserveEvidence } of pending) {
        if (!active) return
        let status = 'unknown'
        try {
          const saved = JSON.parse(content)
          const seqs = saved.positions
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
              const message = session.deriveEventMessage(event)
              if (matchesCard(event, message, id, saved, card, index)) matched++
              else if (event.surfaceOp?.op !== 'replace' || message) absent++
            }
            if (matched === seqs.length) status = undefined
            else if (absent === seqs.length) {
              status = 'unsubmitted'
              if (!preserveEvidence) {
                const persistence = ctx.get?.('sessionPersistence')
                if (typeof persistence?.stat === 'function') {
                  durableBoundary ??= persistence.stat(session.id)
                  const stored = await durableBoundary
                  if (!active) return
                  const durablePrefix = stored?.eventCount ??
                    (stored?.location?.kind === 'jsonl' && stored.formatStatus === 'current' ? session.firstLifecycleSeq : undefined)
                  if (stored?.header?.id === session.id && durablePrefix === boundary &&
                    await usesOnlyAvailableReferences(session, saved, sourceSeq)) {
                    confirmed.push({ id, content })
                  }
                }
              }
            }
          }
        } catch (error) {
          ctx.logger?.warn('Context staging could not verify an in-flight replacement', error)
        }
        settle(session, [id], status)
        if (status) retained.push({ id, status })
      }
      if (confirmed.length && active && session.seq === boundary && ctx.sessions.get(session.id) === session) {
        const removed = reclaimUnsubmitted(session.id, confirmed)
        return retained.filter(item => !removed.has(item.id))
      }
    } catch (error) {
      ctx.logger?.warn('Context staging recovery could not access storage', error)
    }
    return retained
  }

  async function usesOnlyAvailableReferences(session, saved, sourceSeq) {
    const entries = saved.entries ?? [{ seq: sourceSeq, type: 'tool/result', content: saved.output }]
    if (!Array.isArray(entries) || !entries.length || entries.some(entry =>
      !entry || !isSequence(entry.seq) || typeof entry.content?.sha256 !== 'string')) return false
    // A plugin snapshot may be the only exact display copy, even when no replacement happened.
    for (const entry of entries) {
      try {
        const { content } = await restoreEvidence(session.id, session, entry.seq, entry.type, entry.content)
        if (hasUnverifiedNotice(content)) return false
      } catch { return false }
    }
    return true
  }

  function reclaimUnsubmitted(sessionId, confirmed) {
    const connection = db()
    const removed = new Set()
    transaction(() => {
      const referenced = new Set(connection.prepare(`
        SELECT card_id AS id FROM corrections WHERE session_id = ?
        UNION SELECT correction_id FROM corrections WHERE session_id = ?
      `).all(sessionId, sessionId).map(row => row.id))
      // Protect saved parent references before reclaiming proven unsubmitted cards.
      for (const row of connection.prepare('SELECT content, card FROM snapshots WHERE session_id = ?').iterate(sessionId)) {
        let saved
        try { saved = JSON.parse(row.content) } catch { return }
        if (!saved || typeof saved !== 'object') return
        if (Array.isArray(saved.children)) for (const id of saved.children) referenced.add(id)
        const corrected = /^Corrects (cs-[A-Za-z0-9-]+)/m.exec(row.card)?.[1]
        if (corrected) referenced.add(corrected)
      }
      const current = connection.prepare(`
        SELECT s.content FROM submissions AS p JOIN snapshots AS s USING (session_id, id)
        WHERE p.session_id = ? AND p.id = ? AND p.status = 'unsubmitted' AND p.preserve_evidence = 0
      `)
      for (const { id, content } of confirmed) {
        if (!referenced.has(id) && current.get(sessionId, id)?.content === content &&
          deleteCard(connection, sessionId, id)) removed.add(id)
      }
    })
    return removed
  }

  function unavailableContent(code) {
    const error = new Error(code === 'snapshot-missing'
      ? 'The original display snapshot is missing for this saved ID'
      : 'The original Session output is unavailable for this saved ID')
    error.code = code
    return error
  }

  async function restoreEvidence(sessionId, session, seq, type, saved) {
    if (Array.isArray(saved)) return { content: saved, origin: 'display-snapshot' }
    if (saved && typeof saved === 'object' && saved.released) throw unavailableContent('snapshot-missing')
    if (saved && typeof saved === 'object' && typeof saved.snapshotHash === 'string') {
      if (!database && (!snapshotPath || !existsSync(snapshotPath))) throw unavailableContent('snapshot-missing')
      let row
      try {
        row = db().prepare('SELECT content FROM snapshot_bodies WHERE session_id = ? AND sha256 = ?')
          .get(sessionId, saved.snapshotHash)
      } catch {
        row = undefined
      }
      if (!row) throw unavailableContent('snapshot-missing')
      try {
        return { content: JSON.parse(row.content), origin: 'display-snapshot' }
      } catch {
        throw unavailableContent('snapshot-missing')
      }
    }
    if (!session || typeof session.readEvents !== 'function') throw unavailableContent('reference-unavailable')
    let event
    try {
      const events = await session.readEvents(seq, seq + 1)
      event = Array.isArray(events) ? events[0] : undefined
    } catch {
      event = undefined
    }
    if (event?.seq === seq && event.type === type && event.surfaceOp === 'append') {
      const content = event.data?.message?.content
      if (Array.isArray(content) && digest(JSON.stringify(content)) === saved?.sha256) {
        return { content, origin: 'session-reference' }
      }
    }
    throw unavailableContent('reference-unavailable')
  }

  async function restoreContent(session, seq, type, saved) {
    return (await restoreEvidence(session?.id, session, seq, type, saved)).content
  }

  // A matching line is not proof of provenance. Never copy text from outside the requested page.
  function hasUnverifiedNotice(blocks) {
    const pattern = /Full (?:formatted |sorted |grep )?result stored at: .*Use read with offset\/limit, or grep this path to search within it\./
    return blocks.some(block => isText(block) && pattern.test(block.text))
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
      const reused = new Set()
      try {
        transaction(() => {
          let nextSeq = seq
          for (const pending of batch) {
            const positions = []
            for (const [type] of pending.replacements) {
              if (type === 'user/message' || type === 'tool/result') positions.push(nextSeq)
              nextSeq++
            }
            const reusedEvidence = save(session, pending.id, pending.saved[0].seq, {
              entries: pending.saved, positions, task: pending.task, carry: pending.carry, excerpts: pending.excerpts,
              kind: 'phase', title: pending.title, conclusion: pending.conclusion,
              ranges: pending.committed.map(({ startSeq, endSeq }) => ({ startSeq, endSeq })),
              benefit: pending.benefit, outputDigests: pending.outputDigests,
            }, pending.card)
            if (reusedEvidence) reused.add(pending.id)
          }
        })
      } catch (error) {
        for (const pending of batch) removePhase(state, pending)
        ctx.logger?.warn('Context staging phase snapshot save failed', error)
        return { status: 'skipped', reason: 'Could not save the snapshot. The original phase remains in context.', skipped }
      }
      const savedIds = batch.map(pending => pending.id)
      const { reason, error } = await finishSubmission(session, savedIds,
        () => checkBeforeAppend(session, check, seq, generation, matches), batch.flatMap(pending => pending.replacements), reused)
      if (reason) return { status: 'skipped', reason, skipped, savedIds }
      if (error) {
        ctx.logger?.warn('Context staging phase replacement failed', error)
        return { status: 'skipped', reason: 'The Session rejected the phase replacement', skipped, savedIds }
      }
      for (const pending of batch) {
        if (pending.registration) state.receipts.push(pending.registration)
        removePhase(state, pending)
      }
      return { status: 'committed', committed: batch.flatMap(pending => pending.committed), skipped, estimatedSaved }
    } finally {
      state.committing = false
    }
  }

  // Match the plugin's actual return value, never card-like text from another tool.
  function trackLookup(exec, name, blocks, ids, evidence = false) {
    const group = sessions.get(exec.agent?.session)?.management
    const slot = group?.lookups?.get(exec.callId)
    if (slot?.name === name && !slot.expected) slot.expected = { ids, evidence, digest: messageDigest(blocks) }
    else if (evidence && exec.callId && group?.call?.name === 'run_code') {
      group.read = { id: ids[0], callId: exec.callId, digest: messageDigest(blocks) }
    }
  }

  function observeLookupResult(state, group, event) {
    const { message, turn, step, error, interrupted } = event.data
    const id = message.source?.callId
    const expected = group.lookups.get(id)?.expected
    if (!expected || error || interrupted || message.isError || message.role !== 'tool' ||
      turn !== group.event.data.turn || step !== group.event.data.step || (message.toolCallId && message.toolCallId !== id) ||
      messageDigest(message.content) !== expected.digest) {
      state.management = undefined
      return
    }
    group.lookups.delete(id)
    group.entries.push({ event, displayDigest: messageDigest(message), cardId: expected.ids[0] })
    for (const ref of expected.ids) (expected.evidence ? group.evidence : group.hints).add(ref)
    if (group.lookups.size) return
    state.management = undefined
    if (!state.turn || state.turn.id !== turn || state.turn.ended) return
    const ids = [...new Set([...group.evidence, ...group.hints])]
    state.turn.readbacks ??= []
    state.turn.readbacks.push({ entries: group.entries, ids, readback: true, hints: group.hints, evidence: group.evidence, preserveMessage: group.preserveMessage })
  }

  // Only collapse a complete call/result group. A nested dispatch alone is log-only,
  // and a run_code program can also print unrelated evidence or run other tools.
  function observeManagement(session, state, event) {
    const { type, data, surfaceOp } = event
    if (type === 'assistant/message' && surfaceOp === 'append') {
      state.management = undefined
      // Never discard visible assistant text. Track lookup IDs even in mixed groups.
      const blocks = data.message?.content?.filter(block => block.type !== 'reasoning')
      const lookups = new Map()
      for (const block of blocks ?? []) {
        if (block.type === 'tool-call' && typeof block.id === 'string' && block.id &&
          block.name === 'context_staging_read') {
          lookups.set(block.id, { name: block.name })
        }
      }
      state.lookupIds = lookups.size ? new Set(lookups.keys()) : undefined
      if (state.turn && state.turn.id === data.turn) {
        const finish = data.stream?.at(-1)?.chunk
        state.turn.answered = !data.interrupted && !data.error && (finish?.type !== 'finish' || finish.reason?.kind === 'stop') &&
          blocks?.some(block => isText(block) && block.text.trim()) && !blocks.some(block => block.type === 'tool-call')
        state.turn.stopped = state.turn.answered && finish?.type === 'finish' && finish.reason?.kind === 'stop'
      }
      const calls = blocks?.filter(block => block.type === 'tool-call') ?? []
      const preserveMessage = blocks?.some(isText)
      const supported = blocks?.every(block => block.type === 'tool-call' || isText(block))
      if (!data.interrupted && !data.error && !data.message?.isError && data.message?.role === 'assistant' && supported && lookups.size && lookups.size === calls.length) {
        state.management = { event, lookups, evidence: new Set(), hints: new Set(),
          preserveMessage,
          entries: [{ event, displayDigest: messageDigest(data.message) }] }
        return
      }
      const call = blocks?.length === 1 && blocks[0]
      if (!data.interrupted && call?.type === 'tool-call' && typeof call.id === 'string' &&
        ['run_code', 'context_staging_stage', 'context_staging_phase', 'context_staging_merge'].includes(call.name)) {
        state.management = { event, call, dispatches: 0 }
      }
      return
    }
    const group = state.management
    if (!group) return
    if (group.lookups) {
      if (type === 'tool/result' && surfaceOp === 'append') observeLookupResult(state, group, event)
      return
    }
    const { call, event: start } = group
    if (type === 'tool/ptc-dispatch' && data.parentCallId === call.id) {
      group.dispatches++
      if (data.name?.startsWith('context_staging_')) group.dispatch = data
      return
    }
    if (type !== 'tool/result' || surfaceOp !== 'append') return
    state.management = undefined
    const message = data.message
    if (data.error || message.role !== 'tool' || message.isError || message.source?.callId !== call.id || data.turn !== start.data.turn ||
      data.step !== start.data.step) return
    if (group.read) {
      const sub = group.dispatch
      const exact = group.dispatches === 1 && sub?.name === 'context_staging_read' && !sub.isError &&
        sub.subCallId === group.read.callId && sub.content?.length === 1 && isText(sub.content[0]) &&
        group.read.digest === messageDigest(sub.content) && message.content.length === 1 &&
        isText(message.content[0]) && message.content[0].text === sub.content[0].text + '\n'
      if (exact) recordNestedReadback(session, message)
      if (exact && state.turn) {
        const entries = [start, event].map(e => ({ event: e, displayDigest: messageDigest(e.data.message) }))
        state.turn.readbacks ??= []
        state.turn.readbacks.push({ entries, ids: [group.read.id], readback: true })
      }
      return
    }
    if (message.content.length !== 1 || !isText(message.content[0])) return
    const text = message.content[0].text.trim()
    const nested = call.name === 'run_code'
    const sub = group.dispatch
    if (nested && (group.dispatches !== 1 || !sub || sub.isError || sub.content?.length !== 1 || !isText(sub.content[0]))) return
    const name = nested ? sub.name : call.name
    if (!['context_staging_stage', 'context_staging_phase', 'context_staging_merge'].includes(name)) return
    const rendered = nested ? sub.content[0].text : text
    const entries = [start, event].map(e => ({ event: e, displayDigest: messageDigest(e.data.message) }))
    let ids, merge = false
    if (name === 'context_staging_stage') {
      const id = /^Saved output (cs-[a-f0-9-]+)\.$/.exec(rendered)?.[1]
      if (!id || (text !== rendered && text !== id && text !== JSON.stringify({ id }))) return
      ids = [id]
    } else {
      if (!rendered.startsWith('{')) return
      let receipt
      try { receipt = JSON.parse(rendered) } catch { return }
      if (receipt.skipped?.length !== 0) return
      if (name === 'context_staging_merge') {
        if (!receipt.id || !receipt.children?.length) return
        ids = [receipt.id]
        merge = true
      } else if (receipt.status === 'registered') {
        if (text !== rendered) return
        const candidate = state.pendingSources.get(receipt.pending?.[0]?.startSeq)
        if (candidate) candidate.registration = { entries, ids: [candidate.id] }
        return
      } else if (receipt.status === 'committed' && receipt.committed?.length) {
        ids = [...new Set(receipt.committed.map(item => item.id))]
      } else return
      if (text !== rendered && !(ids.length === 1 && text === ids[0])) return
    }
    // Only the parent card can immediately stand in for the merge receipt.
    state.receipts.push({ entries, ids, merge })
  }

  function managementMarker(mergeId, readId) {
    const text = readId
      ? `Evidence read: ${readId}. See context_staging_read.`
      : mergeId ? `Merged ${mergeId}.` : 'Staged.'
    return { role: 'user', id: `cs-receipt-${randomUUID()}`, source: { kind: 'context-staging' }, content: [{ type: 'text', text }] }
  }

  // While the turn is open, keep the native read calls as examples and replace
  // only their bulky results. The original call IDs still have one result each.
  function shortenNativeEvidence(session, item) {
    const updates = []
    for (const { event, cardId } of item.entries.slice(1)) {
      const { seq, data } = event
      const message = { ...data.message, content: [{ type: 'text', text: `[Evidence read: ${cardId}. Original omitted.]` }] }
      const shadowedTokenCount = ctx.tokenMeter.estimateMessage(data.message)
      if (shadowedTokenCount <= ctx.tokenMeter.estimateMessage(message)) continue
      updates.push(['compaction/prune', { shadowedRange: { start: seq, end: seq }, shadowedSeqs: [seq], shadowedTokenCount }],
        ['tool/result', { ...data, message }, replaceAt(seq)])
    }
    if (updates.length) session.append(updates)
    return updates.length > 0
  }

  async function retireReadbacks(session, state, turn, current) {
    const reads = turn.readbacks
    turn.readbacks = undefined
    const guard = submissionGuard(session, state, turn.signal, turn.agent)
    const selected = new Set()
    // Walk backwards. A lookup can retire only if all hits led to verified evidence.
    for (const item of reads.reverse()) {
      if (!current() || guard()) return
      if (item.hints && [...item.hints].some(id => !selected.has(id))) continue
      try {
        const confirm = await verifySavedEvidence(session, item.ids, new Set(item.ids))
        if (!current() || guard()) return
        confirm()
        if (state.committing || state.nativeCompleted || state.nativeCompaction ||
          !matchesSurface(session, item.entries) || item.ids.some(id => latestCorrection(session, id))) continue
        const openNative = !turn.ended && item.evidence?.size && !item.hints.size
        if (item.preserveMessage && !openNative) continue
        if (!compactManagement(session, state, [item], openNative)) continue
        for (const id of item.evidence ?? item.ids) selected.add(id)
      } catch (error) {
        ctx.logger?.warn('Context staging kept the displayed readback', error)
      }
    }
  }

  function tryCompactManagement(session, state) {
    if (state.committing || state.nativeCompleted || state.nativeCompaction) return
    try { compactManagement(session, state) } catch (error) {
      ctx.logger?.warn('Context staging could not shorten management receipts', error)
    }
  }

  function compactManagement(session, state, readbacks, openNative = false) {
    const receipts = readbacks ?? state.receipts
    if (!receipts.length) return
    if (!readbacks) state.receipts = []
    if (!database) return
    const confirmed = database.prepare(`SELECT 1 FROM snapshots AS c WHERE session_id = ? AND id = ? AND ${submittedOnly('c')}`)
    const updates = []
    for (const item of receipts) {
      const { entries, ids, merge } = item
      if (!merge && state.readSeq <= entries.at(-1).event.seq) {
        if (!item.readback) state.receipts.push(item)
        continue
      }
      if (!matchesSurface(session, entries) || !ids.every(id => confirmed.get(session.id, id))) continue
      if (openNative) {
        return shortenNativeEvidence(session, item)
      }
      const seqs = entries.map(e => e.event.seq)
      const startSeq = seqs[0], endSeq = seqs.at(-1)
      const message = managementMarker(merge ? ids[0] : undefined, item.readback ? ids.join(', ') : undefined)
      const shadowedTokenCount = entries.reduce((sum, e) => sum + ctx.tokenMeter.estimateMessage(e.event.data.message), 0)
      if (shadowedTokenCount <= ctx.tokenMeter.estimateMessage(message)) continue
      updates.push(['compaction/prune', { shadowedRange: { start: startSeq, end: endSeq }, shadowedSeqs: seqs, shadowedTokenCount }],
        ['user/message', message, { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: seqs }])
    }
    if (updates.length) session.append(updates)
    return updates.length > 0
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    const { agent, signal, modelSelection } = payload
    const { session } = agent
    const settings = settingsFor(session)
    const state = observeSession(session, session.seq ?? 0)
    const check = submissionGuard(session, state, signal, agent)
    // Basic compaction runs its pressure/pruning logic before invoking next().
    let decision = await next()
    if (decision.kind !== 'enter' || check()) return decision
    if (settings.enabled) tryCompactManagement(session, state)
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
    if (state.pendingPhases.size && !state.committing) {
      const config = ctx.get('compaction')?.config
      const header = session.requestHeader()
      const target = header?.config
      if (config?.auto === true && Array.isArray(config.modelPolicies) && target) {
        if (target.provider !== modelSelection.provider || target.model !== modelSelection.model) {
          state.pressureHigh = false
        } else {
          const seq = session.seq
          try {
            const info = await ctx.get('llm')?.resolveModelInfo(target.provider, target.model, signal)
            if (info && !check() && session.seq === seq && !state.committing) {
              const threshold = nativeThreshold(config, header, info)
              if (threshold !== undefined) {
                const { totalTokens, logRevision } = ctx.tokenMeter.measure(session, header)
                if (Number.isFinite(totalTokens) && totalTokens >= 0 && logRevision === seq) {
                  const high = totalTokens >= threshold * settings.nativePressureRatio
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
                }
              }
            }
          } catch (error) {
            ctx.logger?.warn('Context staging pressure check could not verify the native budget', error)
          }
        }
      }
    }
    return decision
  })

  // Only completed, approved turns can leave a cursor. It holds event coordinates and
  // a digest, never tool arguments, tool output or assistant text.
  function answerCursor(observed, sources) {
    const tools = sources.map(source => source.name)
    const group = [...new Set(tools)].sort()
    const key = digest(JSON.stringify(group))
    const seqs = observed.map(({ event }) => event.seq)
    const hash = digest(JSON.stringify([config.finalAnswerBatch, config.finalAnswerKeepFirst,
      group.map(name => retainByTool.get(name)), tools, observed.map(({ displayDigest }) => displayDigest)]))
    return { key, value: JSON.stringify({ seqs, tools, hash }) }
  }

  async function previousAnswer(session, cursor, turn, check) {
    const row = db().prepare('SELECT pointer FROM recent_answers WHERE session_id = ? AND tool_group = ?').get(session.id, cursor.key)
    if (!row) return
    const { seqs, tools } = JSON.parse(row.pointer)
    if (!seqs.length || !tools.length || !tools.every(name => finalAnswerTools.has(name)) ||
      seqs.at(-1) >= turn.observed[0].event.seq || !seqs.every(isSequence)) return
    const observed = [], sources = []
    for (const seq of seqs) {
      if (check() || surfacePosition(session, session.surface.nodes, seq) < 0) return
      const [event] = await session.readEvents(seq, seq + 1)
      if (check() || event?.seq !== seq || event.surfaceOp !== 'append') return
      const message = session.deriveEventMessage(event)
      if (!message) return
      const displayDigest = messageDigest(message)
      if (message !== event.data.message && displayDigest !== messageDigest(event.data.message)) return
      observed.push({ event, displayDigest })
      if (event.type === 'tool/result') sources.push({ event, name: tools[sources.length] })
    }
    const prior = answerCursor(observed, sources)
    if (prior.key !== cursor.key || prior.value !== row.pointer || !matchesSurface(session, observed)) return
    return { observed, sources, reply: observed.at(-1).event }
  }

  function rememberAnswer(session, turn) {
    const recent = turn.recent
    try {
      if (turn.signal?.aborted || !matchesSurface(session, recent.observed)) return
      db().prepare(`INSERT INTO recent_answers (session_id, tool_group, pointer) VALUES (?, ?, ?) ON CONFLICT(session_id, tool_group)
        DO UPDATE SET pointer = excluded.pointer`).run(session.id, recent.key, recent.value)
    } catch (error) { ctx.logger?.warn('Could not remember recent tool results', error) }
  }

  async function reuseAnswer(session, turn, current) {
    const { agent, signal } = turn
    const state = sessions.get(session)
    const guard = submissionGuard(session, state, signal, agent)
    const check = () => guard() || (!current() ? 'The turn changed before submission' : undefined)
    if (check() || !matchesSurface(session, turn.observed)) return
    let target = turn
    if (config.finalAnswerKeepLatest) {
      if (isCompressionPaused()) return
      const cursor = answerCursor(turn.observed, turn.sources)
      turn.recent = { ...cursor, observed: turn.observed }
      target = await previousAnswer(session, cursor, turn, check)
      if (!target || check() || !matchesSurface(session, turn.observed)) return
    }
    const { observed, sources, reply } = target
    const conclusion = reply.data.message.content.find(isText).text
    const outputs = sources.map(({ event, name }) => ({ event, name, message: event.data.message }))
    const answerTool = [...new Set(outputs.map(item => item.name))].join(', ')
    return submitOutputs(session, state, outputs, { conclusion, answerTool, prior: target !== turn }, check, observed)
  }

  ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    if (!settingsFor(agent.session).autoStage) return
    const state = sessions.get(agent.session)
    const pending = state?.turn
    if (!pending || pending.id !== turn) return
    Object.assign(pending, { agent, signal })
    // A tool/result replacement requires an open turn. Wait for an explicit stop
    // frame, and let the host await publication before writing turn/end.
    if (pending.stopped && pending.readbacks?.length && !pending.recorded?.length) {
      const current = () => state.turn === pending && !pending.ended && pending.stopped && !signal?.aborted
      return retireReadbacks(agent.session, state, pending, current)
    }
    if (pending.reply && !pending.ineligible && !pending.recorded?.length) {
      const current = () => state.turn === pending && !pending.ended && !pending.ineligible
      return reuseAnswer(agent.session, pending, current).catch(error => {
        ctx.logger?.warn('Context staging retained the original result', error)
      })
    }
  })

  ctx.on('session/event', (session, event) => {
    observeSessionStats(session, event)
    const { enabled, autoStage } = settingsFor(session)
    if (!active || !enabled) return
    const state = observeSession(session, event.seq)
    if (Number.isFinite(event.time)) state.lastUsed = Math.max(state.lastUsed ?? 0, event.time)
    else state.lastUsed ??= Date.now()
    activity.set(session.id, state.lastUsed)
    observeAnswer(state.turn, event, config, finalAnswerTools, ctx)
    const group = state.management
    observeManagement(session, state, event)
    if (event.type === 'compaction/start') {
      state.receipts.length = 0
      state.management = undefined
      if (state.turn) state.turn.readbacks = state.turn.recent = undefined
      for (const pending of state.pendingPhases) pending.registration = undefined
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
      state.management = undefined
      state.receipts.length = 0
      if (state.turn) {
        state.turn.recorded = undefined
        state.turn.recent = undefined
        state.turn.readbacks = undefined
        state.turn.answered = false
      }
    }
    const turn = state.turn
    if (event.type === 'turn/end' && turn?.id === event.data.turn && !turn.ended) {
      const recorded = turn.recorded
      turn.ended = true
      if (turn.recent && autoStage && event.data.reason.kind === 'completed') rememberAnswer(session, turn)
      turn.recent = undefined
      turn.recorded = undefined
      turn.calls = turn.sources = turn.observed = turn.reply = undefined
      const retire = autoStage && turn.answered && !recorded?.length && event.data.reason.kind === 'completed' && turn.readbacks?.length
      if (!retire) turn.readbacks = undefined
      if ((retire || recorded?.length || state.receipts.length) && event.data.reason.kind === 'completed') {
        const { userSeq } = state
        const current = () => active && sessions.get(session) === state &&
          state.userSeq === userSeq && state.turn === turn && !turn.signal?.aborted
        queueMicrotask(async () => {
          // A final answer has no following pre-step in this process. Finish the
          // receipt pair through the same surface checks before the host closes.
          if (!current() || submissionGuard(session, state, turn.signal, turn.agent)()) return
          tryCompactManagement(session, state)
          if (retire) await retireReadbacks(session, state, turn, current)
          for (const phase of recorded ?? []) {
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
      if (state.lookupIds?.has(message.source?.callId) ||
        (group?.call && group.call.id === message.source?.callId && group.call.name.startsWith('context_staging_'))) {
        state.latest = undefined
        return
      }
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
        if (candidate === null && !surface.includes(seq)) state.pendingSources.delete(seq)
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
    description: finalAnswerTools.size
      ? `${config.finalAnswerBatch ? 'Approved results' : 'A single result'} from ${[...finalAnswerTools].join(' / ')} can use your final reply automatically. Do not stage separately. Archive other settled results only if worthwhile.`
      : 'Archive a settled text result only when worthwhile. Skip small results.',
    parameters: {
      type: 'object', required: ['conclusion'], additionalProperties: false,
      properties: {
        ...cardFields,
        conclusion: { type: 'string', description: 'Brief outcomes, verified subtotals and exceptions. Avoid duplicating carry.' },
        sourceSeq: { type: 'integer', description: 'Result event seq. Omit only for latest successful text result.' },
      },
    },
    output: {
      schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      render: (_args, { id }) => [{ type: 'text', text: `Saved output ${id}.` }],
    },
    execute: (args, exec) => stageOutput(args, exec),
  })

  async function stageOutput({ conclusion, sourceSeq, task, carry = [], title }, exec) {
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
    return submitOutputs(session, state, [{ event, message: original }], { conclusion, task, carry, title }, check,
      [{ event, displayDigest: messageDigest(original) }])
  }

  async function submitOutputs(session, state, outputs, { conclusion, task, carry = [], title, answerTool, prior }, check, observed) {
    const generation = session.surface.contentGeneration
    const seq = outputs[0].event.seq
    const matches = () => matchesSurface(session, observed) && outputs.every(({ event }) =>
      (prior || state.candidates.has(event.seq)) && event.seq < state.readSeq && !state.pendingSources.has(event.seq))
    if (!matches() || check()) throw new Error('The requested evidence is no longer eligible')
    const excerpts = [], retained = []
    for (const { event, message, name } of outputs) {
      if (!answerTool) continue
      const keep = extractDisplay(event.seq, message.content, retainByTool.get(name) ?? [])
      if (!keep) return // Never drop a required line because a source format changed.
      retained.push(keep)
      for (let i = 0; i < keep.length; i += 2) excerpts.push([keep[i].text, keep[i + 1].text])
    }
    const fingerprint = digest(JSON.stringify([conclusion, task, carry, outputs.map(o => [o.event.seq, messageDigest(o.message)])]))
    const id = archiveId(state, seq, fingerprint)
    const card = cardWithExcerpts(cardText(id, conclusion, carry), excerpts)
    const metadata = answerTool ? { answerTool, excerpts, outputDigests: [] } : {}
    let before = 0
    let after = 0
    const positions = [], ranges = [], entries = [], replacements = []
    const nextSeq = session.seq
    for (const [index, { event, message }] of outputs.entries()) {
      const at = event.seq
      const text = answerTool ? shortenedOutput(message.content, retained[index], id, index + 1, outputs.length) : card
      if (answerTool) metadata.outputDigests.push(digest(text))
      const replacement = { ...message, content: [{ type: 'text', text }] }
      const shadowedTokenCount = ctx.tokenMeter.estimateMessage(message)
      before += shadowedTokenCount
      after += ctx.tokenMeter.estimateMessage(replacement)
      entries.push({ seq: at, type: event.type, content: recoveryContent(event, message.content) })
      positions.push(nextSeq + replacements.length + 1)
      ranges.push({ startSeq: at, endSeq: at })
      replacements.push(
        ['compaction/prune', { shadowedRange: { start: at, end: at }, shadowedSeqs: [at], shadowedTokenCount }],
        ['tool/result', { ...event.data, message: replacement }, replaceAt(at)],
      )
    }
    if (state.management?.call?.name === 'context_staging_stage') after += ctx.tokenMeter.estimateMessage(managementMarker())
    if (after >= before) {
      if (answerTool) return
      throw new Error('The card must use less context than the original output')
    }
    if (isCompressionPaused()) throw new Error(PAUSED_REASON)
    const verify = () => checkBeforeAppend(session, check, nextSeq, generation, matches)
    const reason = verify()
    if (reason) throw new Error(reason)
    const reused = new Set()
    try {
      const first = entries[0].content
      const saved = entries.length > 1 ? { entries } : Array.isArray(first) ? { output: first } : first
      transaction(() => {
        if (save(session, id, seq, {
          ...saved, ...metadata, positions, task, carry, kind: entries.length > 1 ? 'phase' : 'output',
          title: typeof title === 'string' && title.trim() ? title.trim() : null,
          conclusion, ranges, benefit: cardBenefit(before, after),
        }, card)) reused.add(id)
      })
      state.archivedAttempts.set(seq, { id, fingerprint })
    } catch (error) {
      ctx.logger?.warn('Context staging snapshot save failed', error)
      throw new Error('Could not save the snapshot. The original output remains in context.')
    }
    const { reason: canceled, error } = await finishSubmission(session, [id], verify, replacements, reused)
    if (canceled) throw new Error(`${canceled}. Saved output ${id} remains recorded if it was not removed.`)
    if (error) throw error
    return { id }
  }

  async function submitPhase(session, state, { action, conclusion, retainSeqs, retain = [], startSeq, endSeq, ranges, task, carry = [], title }, { signal, agent, current = () => true }) {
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
      state.turn.recorded.push({ action: 'submit', conclusion, ranges: ordered, retainSeqs: retainSeqs ?? [], retain, task, carry, title })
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
    // Explicit retention protects the entire tool group, including parallel siblings.
    if (state.turn?.readbacks?.length && (retained.size || retainBySeq.size)) {
      state.turn.readbacks = state.turn.readbacks.filter(({ entries }) =>
        !entries.some(({ event }) => retained.has(event.seq) || retainBySeq.has(event.seq)))
    }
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
        events?.some(event => state.pendingSources.get(event.seq)))) {
        revalidate(session, state, skipped)
        if (state.pendingTokens >= threshold) return { ...await commitBatch(session, state, skipped, check), threshold }
      }
      return { status: 'skipped', reason: 'No complete eligible PTC groups', skipped }
    }
    const id = `cs-${randomUUID()}`
    const excerpts = []
    for (const { excerpts: blocks = [] } of runs) {
      for (let i = 0; i < blocks.length; i += 2) excerpts.push([blocks[i].text, blocks[i + 1].text])
    }
    const card = cardWithExcerpts(cardText(id, conclusion, carry), excerpts)
    const saved = []
    const committed = []
    const outputDigests = []
    let estimatedSaved = 0
    let tokensBefore = 0
    let tokensAfter = 0
    const resultCount = runs.reduce((count, { entries }) => count + entries.filter(({ event }) => event.type === 'tool/result').length, 0)
    let part = 0
    const replacements = runs.flatMap(({ entries, mixed }, index) => {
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
      if (mixed) {
        const results = entries.filter(({ event }) => event.type === 'tool/result')
        const outputs = results.flatMap(({ event, message }, resultIndex) => {
          const keep = extractDisplay(event.seq, message.content, retainBySeq.get(event.seq) ?? [])
          const preview = shortenedOutput(message.content, keep, id, ++part, resultCount)
          const text = index === runs.length - 1 && resultIndex === results.length - 1 ? `${card}\n${preview}` : preview
          const replacement = { ...message, content: [{ type: 'text', text }] }
          const originalTokens = ctx.tokenMeter.estimateMessage(message)
          const replacementTokens = ctx.tokenMeter.estimateMessage(replacement)
          tokensBefore += originalTokens
          tokensAfter += replacementTokens
          estimatedSaved += originalTokens - replacementTokens
          outputDigests.push(digest(text))
          return [
            ['compaction/prune', { shadowedRange: { start: event.seq, end: event.seq }, shadowedSeqs: [event.seq], shadowedTokenCount: originalTokens }],
            ['tool/result', { ...event.data, message: replacement }, replaceAt(event.seq)],
          ]
        })
        committed.push({ id, startSeq, endSeq })
        return outputs
      }
      part += entries.filter(({ event }) => event.type === 'tool/result').length
      const replacementTokens = ctx.tokenMeter.estimateMessage(cardMessage)
      tokensBefore += shadowedTokenCount
      tokensAfter += replacementTokens
      estimatedSaved += shadowedTokenCount - replacementTokens
      outputDigests.push(digest(content[0].text))
      committed.push({ id, startSeq, endSeq })
      return [
        ['compaction/prune', { shadowedRange: { start: startSeq, end: endSeq }, shadowedSeqs: seqs, shadowedTokenCount }],
        ['user/message', cardMessage, { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: seqs }],
      ]
    })
    if (estimatedSaved <= 0) return { status: 'skipped', reason: 'The card must use less context than the original phase', skipped }
    const candidate = {
      id, saved, card, committed, replacements, estimatedSaved, runs, task, carry, excerpts,
      outputDigests: runs.some(run => run.mixed) ? outputDigests : undefined,
      title: typeof title === 'string' && title.trim() ? title.trim() : null,
      conclusion, benefit: cardBenefit(tokensBefore, tokensAfter),
    }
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
    description: 'Mark, submit, or record for normal turn end. Batch only complete, already-read run_code groups at net savings threshold. Preserve constraints, evidence and open work.',
    parameters: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        ...cardFields,
        action: { type: 'string', enum: ['mark', 'submit', 'record'] },
        startSeq: { ...sequence, description: 'Inclusive. Defaults to mark, next after submission, then first observed.' },
        endSeq: { ...sequence, description: 'Inclusive. Defaults to before latest completed assistant message.' },
        ranges: {
          type: 'array',
          description: 'Disjoint inclusive ranges instead of endpoints. Required for record without retainSeqs. Only explicitly approved groups. Exclude or retain unresolved work and required evidence.',
          items: { type: 'object', required: ['startSeq', 'endSeq'], additionalProperties: false, properties: sequenceRange },
        },
        conclusion: { type: 'string', description: 'Required for submit/record. Preserve settled facts, constraints, actions and evidence.' },
        retainSeqs: { type: 'array', items: sequence, description: 'Preserve whole groups by event. Required for submit ([] confirms none). Record may omit only with approved ranges.' },
        retain: { type: 'array', items: selectionSchema, description: 'Exact displayed excerpts to keep.' },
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
      if (!active || !state || !settingsFor(session).enabled) return { status: 'skipped', reason: 'No enabled session history' }
      signal.throwIfAborted()
      return submitPhase(session, state, args, { signal, agent })
    },
  })

  ctx.tools.register({
    name: 'context_staging_merge',
    description: 'Recommend by task or merge confirmed cards. Read before selecting facts to carry forward.',
    parameters: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        ...cardFields,
        action: { type: 'string', enum: ['recommend', 'submit'] },
        childIds: { type: 'array', items: { type: 'string' }, description: 'Submit at least two distinct IDs.' },
        conclusion: { type: 'string', description: 'Settled parent conclusion for submit.' },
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
    async execute({ action, task, childIds, conclusion, carry = [], title }, exec) {
      const session = exec.agent?.session
      if (!active || !session || !settingsFor(session).enabled) throw new Error('No enabled staging session')
      exec.signal.throwIfAborted()
      const positions = new Map(session.surface.nodes.map((seq, index) => [seq, index]))
      const generation = session.surface.contentGeneration
      const current = seqs => seqs?.length && seqs.every(seq => positions.has(seq))
      if (action === 'recommend') {
        if (!task?.trim()) throw new Error('Specify a task for recommendations')
        const rows = db().prepare(`
          SELECT id, card, content FROM snapshots
          WHERE session_id = ? AND json_extract(content, '$.task') = ? ORDER BY rowid DESC
        `).iterate(session.id, task)
        const candidates = []
        for (const row of rows) {
          const saved = JSON.parse(row.content)
          const seqs = saved.positions
          if (!current(seqs) || !retainedCardExcerpts(row.id, saved, row.card)) continue
          const nodes = await readCardNodes(session, row.id, saved, row.card)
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
      const lookup = db().prepare('SELECT source_seq, content, card FROM snapshots WHERE session_id = ? AND id = ?')
      const skipped = []
      const selected = []
      for (const id of childIds) {
        const row = lookup.get(session.id, id)
        const saved = row && JSON.parse(row.content)
        if (!current(saved?.positions)) {
          skipped.push({ id, reason: 'Card is unavailable on the current request surface' })
          continue
        }
        const excerpts = retainedCardExcerpts(id, saved, row.card)
        if (!excerpts) {
          skipped.push({ id, reason: 'Exact retained excerpts could not be confirmed for this card' })
          continue
        }
        const nodes = await readCardNodes(session, id, saved, row.card)
        const canceled = check()
        if (canceled) throw new Error(canceled)
        if (nodes) selected.push({ id, saved, nodes, excerpts, sourceSeq: row.source_seq })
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
      const excerpts = [...new Map(selected.flatMap(item => item.excerpts).map(pair => [JSON.stringify(pair), pair])).values()]
      const nodes = selected.flatMap(item => item.nodes).sort((a, b) => positions.get(a.event.seq) - positions.get(b.event.seq))
      const anchor = nodes[0].event.seq
      const fingerprint = digest(JSON.stringify([conclusion, children, inherited, nodes.map(node => node.displayDigest)]))
      const id = archiveId(state, anchor, fingerprint)
      const card = cardWithExcerpts(cardText(id, conclusion, inherited, children), excerpts)
      let estimatedSaved = 0
      let tokensBefore = 0
      let tokensAfter = 0
      const replacements = nodes.map(({ event, message }, index) => {
        const content = [{ type: 'text', text: index === nodes.length - 1 ? card : archiveLabel(id) }]
        const replacement = { ...message, content }
        const before = ctx.tokenMeter.estimateMessage(message)
        const after = ctx.tokenMeter.estimateMessage(replacement)
        tokensBefore += before
        tokensAfter += after
        estimatedSaved += before - after
        const data = event.type === 'tool/result' ? { ...event.data, message: replacement } : { ...replacement, id: `${id}-${event.seq}` }
        return [event.type, data, replaceAt(event.seq)]
      })
      if (estimatedSaved <= 0) throw new Error('The parent must use less context than the selected cards')
      if (isCompressionPaused()) throw new Error(PAUSED_REASON)
      const childCards = new Map(listCards(session.id, { ids: children }).map(card => [card.id, card]))
      const childRanges = selected.flatMap(({ id, saved, sourceSeq }) => childCards.get(id)?.ranges ?? (Array.isArray(saved.ranges) ? saved.ranges : [{ startSeq: sourceSeq, endSeq: sourceSeq }]))
      const childEntries = selected.flatMap(({ id, saved, sourceSeq }) => childCards.get(id)?.entries ?? (Array.isArray(saved.entries)
        ? saved.entries.filter(entry => Number.isSafeInteger(entry.seq)).map(entry => ({ seq: entry.seq, type: entry.type }))
        : [{ seq: sourceSeq, type: 'tool/result' }]))
      const ranges = [...new Map(childRanges.map(range => [`${range.startSeq}:${range.endSeq}`, range])).values()].sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq)
      const entries = [...new Map(childEntries.map(entry => [entry.seq, entry])).values()].sort((a, b) => a.seq - b.seq)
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
          positions: replacements.map((_replacement, index) => seq + index), task: owner, carry: inherited, children, excerpts,
          kind: 'parent', title: typeof title === 'string' && title.trim() ? title.trim() : null,
          conclusion, ranges, entries, benefit: cardBenefit(tokensBefore, tokensAfter),
        }, card))
        state.archivedAttempts.set(anchor, { id, fingerprint })
      } catch (error) {
        ctx.logger?.warn('Context staging parent save failed', error)
        throw new Error('Could not save the parent. The selected cards remain in context.')
      }
      const { reason: canceled, error } = await finishSubmission(session, [id],
        () => checkBeforeAppend(session, check, seq, generation, matches), replacements)
      if (canceled) throw new Error(`${canceled}. Saved parent ${id} remains recorded if it was not removed.`)
      if (error) throw error
      return { id, children, skipped }
    },
  })

  ctx.tools.register({
    name: 'context_staging_review',
    description: 'Compare saved and already-read same-source evidence. Never opens temporary files.',
    parameters: {
      type: 'object', required: ['id'], additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Historical card ID.' },
        sourceSeq: { ...sequence, description: 'Phase result event seq.' },
        currentSeq: { ...sequence, description: 'Confirmed same-source result seq. Omit if uncertain or unavailable.' },
        correction: {
          type: 'object', required: ['conclusion', 'change'], additionalProperties: false,
          description: 'Only after evidence review confirms a correction.',
          properties: {
            conclusion: { type: 'string', description: 'Confirmed conclusion.' },
            change: { type: 'string', description: 'Change and justification.' },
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
    description: 'Read omitted historical text by ID directly. For a specific tool result use {id, part} from its n/total marker. Card view only gives the summary.',
    parameters: {
      type: 'object', required: ['id'], additionalProperties: false,
      properties: {
        id: { type: 'string' },
        view: { type: 'string', enum: ['card', 'evidence'] },
        part: { type: 'integer', description: 'Result number from n/total, starting at 1. Omit for all.' },
        selection: {
          ...selectionSchema, required: ['block'],
          description: 'Displayed block or lines. For multiple results use part or sourceSeq.',
        },
      },
    },
    output: { schema: { type: 'array', items: textBlock }, render: (_args, content) => content },
    async execute({ id, view, selection, part }, exec) {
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
      const returned = (blocks, evidence = true) => {
        const result = withCorrection(blocks)
        // Correction records lack a standalone conclusion and must remain visible.
        if (!row.status && result === blocks && typeof saved.conclusion === 'string') {
          trackLookup(exec, 'context_staging_read', blocks, [id], evidence)
        }
        return result
      }
      if (part !== undefined && (view === 'card' || selection?.sourceSeq !== undefined || saved.children)) {
        throw new Error('Use part for evidence only, without selection.sourceSeq')
      }
      if (view === 'card' || (saved.children && selection === undefined)) {
        const excerpts = saved.children && retainedCardExcerpts(id, saved, row.card)
        const text = excerpts ? cardWithExcerpts(cardText(id, saved.conclusion, saved.carry, saved.children, true), excerpts) : row.card
        return returned(withStatus([{ type: 'text', text }]), false)
      }
      if (selection !== undefined || part !== undefined) {
        let seq = selection?.sourceSeq
        if (part !== undefined) {
          const results = saved.entries?.filter(entry => entry.type === 'tool/result')
          if (!Number.isSafeInteger(part) || part < 1 || part > (results?.length ?? 1)) throw new Error('Unknown evidence part')
          seq = results ? results[part - 1].seq : row.source_seq
        }
        const source = archivedResult(row, saved, seq)
        if (!source) throw new Error('The requested source is not an archived tool result in this card')
        const displayed = await restoreContent(session, source.seq, source.type, source.content)
        if (!selection) return returned(displayed)
        const excerpts = extractDisplay(source.seq, displayed, [selection])
        if (!excerpts) throw new Error('The displayed block or line range is out of bounds')
        return returned([{ type: 'text', text: 'Partial readback. Other displayed blocks or lines may be omitted.' }, ...excerpts])
      }
      if (Array.isArray(saved.entries)) {
        const blocks = []
        for (const { seq, type, content } of saved.entries) {
          blocks.push({ type: 'text', text: `Session event ${seq} (${type})` })
          for (const block of await restoreContent(session, seq, type, content)) {
            blocks.push(isText(block) ? block : { type: 'text', text: JSON.stringify(block) })
          }
        }
        return returned(blocks)
      }
      return returned(await restoreContent(session, row.source_seq, 'tool/result', saved.output ?? saved))
    },
  })
}
