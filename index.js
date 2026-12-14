import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const inject = ['sessions', 'tools', 'tokenMeter']

const textBlock = {
  type: 'object', required: ['type', 'text'],
  properties: { type: { const: 'text', type: 'string' }, text: { type: 'string' } },
}
const digest = text => createHash('sha256').update(text).digest('hex')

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

export function apply(ctx, { enabled = true, autoStage = true, snapshotPath, batchRatio = 0.05, batchMinTokens = 2000, batchMaxTokens = 8000, nativePressureRatio = 0.8 } = {}) {
  if (!Number.isFinite(batchRatio) || batchRatio <= 0 || batchRatio > 1 ||
    !Number.isSafeInteger(batchMinTokens) || batchMinTokens < 1 ||
    !Number.isSafeInteger(batchMaxTokens) || batchMaxTokens < batchMinTokens) {
    throw new Error('Invalid context staging batch ratio or token bounds')
  }
  if (!Number.isFinite(nativePressureRatio) || nativePressureRatio <= 0 || nativePressureRatio > 1) {
    throw new Error('Invalid context staging native pressure ratio')
  }
  const sessions = new WeakMap()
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
        CREATE TABLE IF NOT EXISTS corrections (
          session_id TEXT NOT NULL, card_id TEXT NOT NULL, correction_id TEXT NOT NULL,
          PRIMARY KEY (session_id, card_id)
        ) STRICT;
      `)
    } catch (error) {
      connection.close()
      throw error
    }
    database = connection
    return connection
  }
  ctx.effect(() => () => database?.close())

  function save(session, id, seq, saved, card) {
    db().prepare('INSERT INTO snapshots (session_id, id, source_seq, content, card) VALUES (?, ?, ?, ?, ?)')
      .run(session.id, id, seq, JSON.stringify(saved), card)
  }

  function latestCorrection(session, id) {
    return db().prepare(`
      SELECT snapshots.id, snapshots.source_seq, snapshots.card FROM corrections
      JOIN snapshots ON snapshots.session_id = corrections.session_id AND snapshots.id = corrections.correction_id
      WHERE corrections.session_id = ? AND corrections.card_id = ?
    `).get(session.id, id)
  }

  function removePhase(state, candidate) {
    state.pendingPhases.delete(candidate)
    state.pendingTokens -= candidate.estimatedSaved
    for (const { seq } of candidate.saved) state.pendingSources.delete(seq)
  }

  function revalidate(session, state, skipped) {
    const surface = session.surface.nodes
    for (const pending of state.pendingPhases) {
      const current = pending.runs.every(({ entries }) => {
        const position = surfacePosition(session, surface, entries[0].event.seq)
        return position >= 0 && entries.every(({ event, message }, index) =>
          surface[position + index] === event.seq &&
          JSON.stringify(session.deriveEventMessage(event)) === JSON.stringify(message))
      })
      if (current) continue
      removePhase(state, pending)
      for (const { startSeq, endSeq } of pending.committed) {
        skipped.push({ startSeq, endSeq, reason: 'Pending phase changed on the current request surface' })
      }
    }
  }

  function commitBatch(session, state, skipped) {
    const batch = [...state.pendingPhases]
    const estimatedSaved = state.pendingTokens
    state.pendingPhases.clear()
    state.pendingSources.clear()
    state.pendingTokens = 0
    try {
      const connection = db()
      connection.exec('BEGIN')
      try {
        let nextSeq = session.seq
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
        connection.exec('COMMIT')
      } catch (error) {
        connection.exec('ROLLBACK')
        throw error
      }
    } catch (error) {
      ctx.logger?.warn('Context staging phase snapshot save failed', error)
      return { status: 'skipped', reason: 'Could not save the snapshot. The original phase remains in context.', skipped }
    }
    try {
      session.append(batch.flatMap(pending => pending.replacements))
    } catch (error) {
      ctx.logger?.warn('Context staging phase replacement failed', error)
      return { status: 'skipped', reason: 'The Session rejected the phase replacement', skipped }
    }
    return { status: 'committed', committed: batch.flatMap(pending => pending.committed), skipped, estimatedSaved }
  }

  if (enabled) ctx.on('agent/pre-step', async ({ agent, signal, modelSelection }, next) => {
    // Basic compaction runs its pressure/pruning logic before invoking next().
    const decision = await next()
    const { session } = agent
    const state = sessions.get(session)
    if (decision.kind !== 'enter' || signal.aborted || !state || state.nativeCompaction) return decision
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
    if (!state.pendingPhases.size) return decision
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
      if (!info || signal.aborted || session.seq !== seq || state.nativeCompaction) return decision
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
        if (state.pendingPhases.size) commitBatch(session, state, skipped)
      }
    } catch (error) {
      ctx.logger?.warn('Context staging pressure check could not verify the native budget', error)
    }
    return decision
  })

  if (enabled) ctx.on('session/event', (session, event) => {
    let state = sessions.get(session)
    if (!state) {
      state = {
        candidates: new Set(), readSeq: -1, firstSeq: event.seq,
        pendingPhases: new Set(), pendingSources: new Map(), pendingTokens: 0,
      }
      sessions.set(session, state)
    }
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
    if (event.type === 'user/message' && event.surfaceOp === 'append') {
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
        const current = () => state.userSeq === userSeq && state.turn === turn
        queueMicrotask(async () => {
          for (const phase of recorded) {
            if (!current()) break
            try {
              await submitPhase(session, state, phase, { current })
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
        if (!candidate && !state.candidates.has(seq)) continue
        // Source citations may include nodes that are still on the surface.
        if (surfacePosition(session, surface, seq) >= 0) continue
        state.candidates.delete(seq)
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
      if (state?.nativeCompaction) throw new Error('Native compaction is in progress')
      const seq = sourceSeq ?? state?.latest
      if (!state?.candidates.has(seq) || seq >= state.readSeq) throw new Error('No eligible tool output has been read')
      const [event] = await session.readEvents(seq, seq + 1)
      exec.signal.throwIfAborted()
      if (state.nativeCompaction) throw new Error('Native compaction is in progress')
      if (!state.candidates.has(seq) || event?.seq !== seq || event.type !== 'tool/result' ||
        surfacePosition(session, session.surface.nodes, seq) < 0) {
        throw new Error('Tool output is no longer on the current surface')
      }
      const original = session.deriveEventMessage(event)
      if (original?.role !== 'tool' || !original.content.length || original.content.some(block => block.type !== 'text')) {
        throw new Error('Tool output cannot be restored as text')
      }
      const id = `cs-${randomUUID()}`
      const card = cardText(id, conclusion, carry)
      const content = [{ type: 'text', text: card }]
      const replacement = { ...original, content }
      const shadowedTokenCount = ctx.tokenMeter.estimateMessage(original)
      if (ctx.tokenMeter.estimateMessage(replacement) >= shadowedTokenCount) {
        throw new Error('The card must use less context than the original output')
      }
      try {
        const recovered = recoveryContent(event, original.content)
        const saved = Array.isArray(recovered) ? { output: recovered } : recovered
        // The prune receipt precedes the replacement in the same synchronous append.
        save(session, id, seq, { ...saved, positions: [session.seq + 1], task, carry }, card)
      } catch (error) {
        ctx.logger?.warn('Context staging snapshot save failed', error)
        throw new Error('Could not save the snapshot. The original output remains in context.')
      }
      session.append([
        ['compaction/prune', { shadowedRange: { start: seq, end: seq }, shadowedSeqs: [seq], shadowedTokenCount }],
        ['tool/result', { ...event.data, message: replacement }, replaceAt(seq)],
      ])
      return { id }
    },
  })

  async function submitPhase(session, state, { action, conclusion, retainSeqs, retain = [], startSeq, endSeq, ranges, task, carry = [] }, { signal, current = () => true }) {
    if (state.nativeCompaction && action === 'submit') return { status: 'skipped', reason: 'Native compaction is in progress' }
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
    const userSeq = state.userSeq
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
      signal?.throwIfAborted()
      if (state.nativeCompaction) return { status: 'skipped', reason: 'Native compaction is in progress' }
      if (!current() || state.userSeq !== userSeq) return { status: 'skipped', reason: 'A user message arrived before submission' }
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
    if (!runs.length) return { status: 'skipped', reason: 'No complete eligible PTC groups', skipped }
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
      for (const { event, message } of entries) {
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

    const { contextWindow } = session.requestContext() ?? {}
    const threshold = Number.isFinite(contextWindow) && contextWindow > 0
      ? Math.min(batchMaxTokens, Math.max(batchMinTokens, Math.ceil(contextWindow * batchRatio)))
      : undefined
    if (threshold !== undefined && state.pendingTokens >= threshold) {
      revalidate(session, state, skipped)
    }
    if (!state.pendingPhases.has(candidate)) return { status: 'skipped', reason: 'Phase changed before submission', skipped }
    if (threshold === undefined || state.pendingTokens < threshold) {
      state.nextStart = Math.max(state.nextStart ?? state.firstSeq, committed.at(-1).endSeq + 1)
      if (ordered.some(range => state.mark >= range.startSeq && state.mark <= range.endSeq)) state.mark = undefined
      return {
        status: 'registered', estimatedSaved: state.pendingTokens, skipped,
        pending: committed.map(({ startSeq, endSeq }) => ({ startSeq, endSeq })),
        ...(threshold === undefined ? { reason: 'The current route does not report its context window' } : { threshold }),
      }
    }
    const receipt = commitBatch(session, state, skipped)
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
      return submitPhase(session, state, args, { signal })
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
      const current = seqs => seqs?.length && seqs.every(seq => positions.has(seq))
      if (action === 'recommend') {
        if (!task?.trim()) throw new Error('Specify a task for recommendations')
        const rows = db().prepare(`
          SELECT id, json_extract(content, '$.positions') AS positions FROM snapshots
          WHERE session_id = ? AND json_extract(content, '$.task') = ? ORDER BY rowid DESC
        `).iterate(session.id, task)
        const candidates = []
        for (const row of rows) {
          if (current(JSON.parse(row.positions))) candidates.push({ id: row.id })
          if (candidates.length === 12) break
        }
        return { candidates }
      }
      if (sessions.get(session)?.nativeCompaction) throw new Error('Native compaction is in progress')
      if (!conclusion?.trim() || !Array.isArray(childIds) || childIds.length < 2 || new Set(childIds).size !== childIds.length) {
        throw new Error('Provide a conclusion and confirm at least two distinct card IDs')
      }
      const lookup = db().prepare('SELECT content, card FROM snapshots WHERE session_id = ? AND id = ?')
      const skipped = []
      const generation = session.surface.contentGeneration
      const state = sessions.get(session)
      const userSeq = state?.userSeq
      const selected = []
      for (const id of childIds) {
        const row = lookup.get(session.id, id)
        const saved = row && JSON.parse(row.content)
        if (!current(saved?.positions)) {
          skipped.push({ id, reason: 'Card is unavailable on the current request surface' })
          continue
        }
        const nodes = []
        for (const [index, seq] of saved.positions.entries()) {
          const [event] = await session.readEvents(seq, seq + 1)
          const message = event && session.deriveEventMessage(event)
          const expected = index === saved.positions.length - 1 ? row.card : archiveLabel(id)
          if (event?.seq !== seq || event.surfaceOp?.op !== 'replace' || message?.content.length !== 1 ||
            !isText(message.content[0]) || message.content[0].text !== expected) break
          nodes.push({ event, message })
        }
        if (nodes.length === saved.positions.length) selected.push({ id, saved, nodes })
        else skipped.push({ id, reason: 'Card changed on the current request surface' })
      }
      exec.signal.throwIfAborted()
      if (sessions.get(session)?.nativeCompaction) throw new Error('Native compaction is in progress')
      if (generation !== session.surface.contentGeneration || (state ?? sessions.get(session))?.userSeq !== userSeq) {
        throw new Error('The current request surface changed before merge submission')
      }
      if (selected.length < 2) throw new Error(`Fewer than two confirmed cards remain on the current request surface: ${JSON.stringify(skipped)}`)
      const owner = selected[0].saved.task
      if ((task !== undefined && task !== owner) || selected.some(item => item.saved.task !== owner)) {
        throw new Error('Select cards from the same task')
      }
      const id = `cs-${randomUUID()}`
      const children = selected.map(item => item.id)
      const inherited = [...new Set([...selected.flatMap(item => item.saved.carry), ...carry])]
      const card = cardText(id, conclusion, inherited, children)
      const nodes = selected.flatMap(item => item.nodes).sort((a, b) => positions.get(a.event.seq) - positions.get(b.event.seq))
      let estimatedSaved = 0
      const replacements = nodes.map(({ event, message }, index) => {
        const content = [{ type: 'text', text: index === nodes.length - 1 ? card : archiveLabel(id) }]
        const replacement = { ...message, content }
        estimatedSaved += ctx.tokenMeter.estimateMessage(message) - ctx.tokenMeter.estimateMessage(replacement)
        const data = event.type === 'tool/result' ? { ...event.data, message: replacement } : { ...replacement, id: `${id}-${event.seq}` }
        return [event.type, data, replaceAt(event.seq)]
      })
      if (estimatedSaved <= 0) throw new Error('The parent must use less context than the selected cards')
      try {
        save(session, id, nodes[0].event.seq, {
          positions: replacements.map((_replacement, index) => session.seq + index), task: owner, carry: inherited, children,
        }, card)
      } catch (error) {
        ctx.logger?.warn('Context staging parent save failed', error)
        throw new Error('Could not save the parent. The selected cards remain in context.')
      }
      session.append(replacements)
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
      const connection = db()
      connection.exec('BEGIN IMMEDIATE')
      try {
        const latest = latestCorrection(session, id)
        if (latest?.source_seq === currentSeq && latest.card === cardText(latest.id, updated, [])) {
          connection.exec('COMMIT')
          return corrected(latest.id)
        }
        const correctionId = `cs-${randomUUID()}`
        const recovered = recoveryContent(event, after)
        save(session, correctionId, currentSeq, Array.isArray(recovered) ? { output: recovered } : recovered, cardText(correctionId, updated, []))
        connection.prepare(`
          INSERT INTO corrections (session_id, card_id, correction_id) VALUES (?, ?, ?)
          ON CONFLICT(session_id, card_id) DO UPDATE SET correction_id = excluded.correction_id
        `).run(session.id, id, correctionId)
        connection.exec('COMMIT')
        return corrected(correctionId)
      } catch (error) {
        connection.exec('ROLLBACK')
        throw error
      }
    },
  })

  ctx.tools.register({
    name: 'context_staging_read',
    description: 'Read a single card or its archived evidence from this session. Parent cards list child IDs for separate reads.',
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
      const row = db().prepare('SELECT source_seq, content, card FROM snapshots WHERE session_id = ? AND id = ?').get(session.id, id)
      if (!row) throw new Error('Saved output ID not found in this session')
      const saved = JSON.parse(row.content)
      const withCorrection = blocks => {
        const correction = latestCorrection(session, id)
        return correction ? [...blocks, { type: 'text', text: `Confirmed correction: ${correction.id}. Read it separately with context_staging_read.` }] : blocks
      }
      if (view === 'card' || (saved.children && selection === undefined)) return withCorrection([{ type: 'text', text: row.card }])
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
