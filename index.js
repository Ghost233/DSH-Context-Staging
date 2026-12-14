import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate as yieldToHost } from 'node:timers/promises'

export const inject = ['sessions', 'tools', 'tokenMeter']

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

function extractDisplay(sourceSeq, content, selections) {
  const blocks = new Map()
  function blockAt(index) {
    if (!blocks.has(index)) {
      const lines = content[index].text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? ['']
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

async function restoreContent(session, seq, type, saved) {
  if (Array.isArray(saved)) return saved
  const [event] = await session.readEvents(seq, seq + 1)
  if (event?.seq === seq && event.type === type && event.surfaceOp === 'append') {
    const { content } = event.data.message
    if (digest(JSON.stringify(content)) === saved.sha256) return content
  }
  throw new Error('The original Session output is unavailable for this saved ID')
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

export function apply(ctx, { enabled = true, autoStage = true, snapshotPath, batchRatio = 0.05, batchMinTokens = 2000, batchMaxTokens = 8000, nativePressureRatio = 0.8 } = {}) {
  if (!Number.isFinite(batchRatio) || batchRatio <= 0 || batchRatio > 1 ||
    !Number.isSafeInteger(batchMinTokens) || batchMinTokens < 1 ||
    !Number.isSafeInteger(batchMaxTokens) || batchMaxTokens < batchMinTokens) {
    throw new Error('Invalid context staging batch ratio or token bounds')
  }
  if (!Number.isFinite(nativePressureRatio) || nativePressureRatio <= 0 || nativePressureRatio > 1) {
    throw new Error('Invalid context staging native pressure ratio')
  }
  let sessions = new WeakMap()
  const recoveries = new WeakMap()
  let active = true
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
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS snapshots (
          session_id TEXT NOT NULL, id TEXT NOT NULL, source_seq INTEGER NOT NULL,
          content TEXT NOT NULL, card TEXT NOT NULL,
          PRIMARY KEY (session_id, id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS submissions (
          session_id TEXT NOT NULL, id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'unsubmitted', 'unknown')),
          PRIMARY KEY (session_id, id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS pending_submissions ON submissions (session_id) WHERE status = 'pending';
      `)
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
      if (!active || !state || sessions.get(session) !== state) return 'The staging session is no longer active'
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

  function save(session, id, seq, saved, card) {
    db().prepare(`
      INSERT INTO snapshots (session_id, id, source_seq, content, card) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session_id, id) DO UPDATE SET content = json_set(snapshots.content, '$.positions', json_extract(excluded.content, '$.positions'))
      WHERE json_extract(snapshots.content, '$.positions') <> json_extract(excluded.content, '$.positions')
    `)
      .run(session.id, id, seq, JSON.stringify(saved), card)
    db().prepare(`INSERT INTO submissions (session_id, id, status) VALUES (?, ?, 'pending')
      ON CONFLICT(session_id, id) DO UPDATE SET status = excluded.status`).run(session.id, id)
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
              if (matchesCard(event, event.data.message ?? event.data, seq, expected)) matched++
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
        return { status: 'skipped', reason: canceled, skipped, savedIds }
      }
      try {
        session.append(batch.flatMap(pending => pending.replacements))
      } catch (error) {
        ctx.logger?.warn('Context staging phase replacement failed', error)
        return { status: 'skipped', reason: 'The Session rejected the phase replacement', skipped }
      } finally {
        for (const pending of batch) removePhase(state, pending)
      }
      await settleAfterAppend(session, savedIds)
      return { status: 'committed', committed: batch.flatMap(pending => pending.committed), skipped, estimatedSaved }
    } finally {
      state.committing = false
    }
  }

  if (enabled) ctx.on('agent/pre-step', async ({ agent, signal, modelSelection }, next) => {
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
      const high = totalTokens >= threshold * nativePressureRatio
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

  ctx.on('session/created', session => {
    const recovery = recover(session)
    recoveries.set(session, recovery)
    return recovery
  })
  if (enabled) ctx.on('session/disposed', session => sessions.delete(session))
  if (enabled && autoStage) ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    const recordedTurn = sessions.get(agent.session)?.turn
    if (recordedTurn?.id === turn) Object.assign(recordedTurn, { agent, signal })
  })

  if (enabled) ctx.on('session/event', (session, event) => {
    if (!active) return
    const state = observeSession(session, event.seq)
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
      if (!enabled) throw new Error('Context staging is disabled')
      if (typeof conclusion !== 'string' || !conclusion.trim()) throw new Error('A conclusion is required')
      const session = exec.agent?.session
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
        throw new Error(`${canceled}. Saved output ${id} remains available.`)
      }
      session.append([
        ['compaction/prune', { shadowedRange: { start: seq, end: seq }, shadowedSeqs: [seq], shadowedTokenCount }],
        ['tool/result', { ...event.data, message: replacement }, replaceAt(seq)],
      ])
      await settleAfterAppend(session, [id])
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
      if (!enabled || !state) return { status: 'skipped', reason: 'No enabled session history' }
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
      if (!enabled || !session) throw new Error('No enabled staging session')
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
      if (generation !== session.surface.contentGeneration) {
        throw new Error('The current request surface changed before merge submission')
      }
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
        throw new Error(`${canceled}. Saved parent ${id} remains available.`)
      }
      session.append(replacements)
      await settleAfterAppend(session, [id])
      return { id, children, skipped }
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
        LEFT JOIN submissions AS p USING (session_id, id) WHERE s.session_id = ? AND s.id = ?`).get(session.id, id)
      if (!row) throw new Error('Saved output ID not found in this session')
      const saved = JSON.parse(row.content)
      if (view === 'card' || (saved.children && selection === undefined)) {
        const blocks = [{ type: 'text', text: row.card }]
        if (row.status) blocks.push({ type: 'text', text: row.status === 'unsubmitted'
          ? 'Replacement was not submitted. Saved evidence remains available.'
          : 'Replacement outcome is unknown. Saved evidence remains available.' })
        return blocks
      }
      if (selection !== undefined) {
        const source = Array.isArray(saved.entries)
          ? saved.entries.find(entry => entry.seq === selection?.sourceSeq && entry.type === 'tool/result')
          : (selection?.sourceSeq ?? row.source_seq) === row.source_seq && { seq: row.source_seq, type: 'tool/result', content: saved }
        if (!source) throw new Error('The requested source is not an archived tool result in this card')
        const displayed = await restoreContent(session, source.seq, source.type, source.content)
        const excerpts = extractDisplay(source.seq, displayed, [selection])
        if (!excerpts) throw new Error('The displayed block or line range is out of bounds')
        return [{ type: 'text', text: 'Partial readback. Other displayed blocks or lines may be omitted.' }, ...excerpts]
      }
      if (Array.isArray(saved.entries)) {
        const blocks = []
        for (const { seq, type, content } of saved.entries) {
          blocks.push({ type: 'text', text: `Session event ${seq} (${type})` })
          for (const block of await restoreContent(session, seq, type, content)) {
            blocks.push(isText(block) ? block : { type: 'text', text: JSON.stringify(block) })
          }
        }
        return blocks
      }
      return restoreContent(session, row.source_seq, 'tool/result', saved.output ?? saved)
    },
  })
}
