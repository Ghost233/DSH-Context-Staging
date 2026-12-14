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

function selectPhase(session, events, readSeq, retainSeqs, pendingSources) {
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
      if (!run) runs.push(run = { position, entries: [] })
      for (const entry of entries) run.entries.push(entry)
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

export function apply(ctx, { enabled = true, snapshotPath, batchRatio = 0.05, batchMinTokens = 2000, batchMaxTokens = 8000, nativePressureRatio = 0.8 } = {}) {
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
        for (const pending of batch) save(session, pending.id, pending.saved[0].seq, { entries: pending.saved }, pending.card)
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
    if (event.type === 'user/message' && event.surfaceOp === 'append') state.userSeq = event.seq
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
        conclusion: { type: 'string', description: 'Short conclusion that should remain in context.' },
        sourceSeq: { type: 'integer', description: 'Session event sequence of the intended result. Omit only to select the most recent observed successful text tool result.' },
      },
    },
    output: {
      schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      render: (_args, { id }) => [{ type: 'text', text: `Saved output ${id}.` }],
    },
    async execute({ conclusion, sourceSeq }, exec) {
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
      const content = [{ type: 'text', text: `Context staging card ${id}\n${conclusion}\nRead original with context_staging_read.` }]
      const replacement = { ...original, content }
      const shadowedTokenCount = ctx.tokenMeter.estimateMessage(original)
      if (ctx.tokenMeter.estimateMessage(replacement) >= shadowedTokenCount) {
        throw new Error('The card must use less context than the original output')
      }
      try {
        save(session, id, seq, recoveryContent(event, original.content), content[0].text)
      } catch (error) {
        ctx.logger?.warn('Context staging snapshot save failed', error)
        throw new Error('Could not save the snapshot. The original output remains in context.')
      }
      session.append([
        ['compaction/prune', { shadowedRange: { start: seq, end: seq }, shadowedSeqs: [seq], shadowedTokenCount }],
        ['tool/result', { ...event.data, message: replacement }, {
          surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq],
        }],
      ])
      return { id }
    },
  })

  ctx.tools.register({
    name: 'context_staging_phase',
    description: 'Mark a future phase or register selected intervals of already-read, complete run_code interactions. Pending phases are staged together once their net savings reach the batch threshold. Include effective constraints, important operations and unresolved work in the conclusion.',
    parameters: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['mark', 'submit'] },
        startSeq: { ...sequence, description: 'Inclusive start. Defaults to the marked start, then the next event after the previous submitted phase, then the first observed event.' },
        endSeq: { ...sequence, description: 'Inclusive end. Defaults to just before the latest completed assistant message.' },
        ranges: {
          type: 'array',
          description: 'Explicit disjoint inclusive intervals for submit. Use instead of startSeq and endSeq. Each call group must fit within one interval.',
          items: { type: 'object', required: ['startSeq', 'endSeq'], additionalProperties: false, properties: sequenceRange },
        },
        conclusion: { type: 'string', description: 'Required for submit. Use a settled conclusion.' },
        retainSeqs: { type: 'array', items: sequence, description: 'Required for submit. Preserve the entire group containing each listed event. Use [] to confirm no additional groups need to remain.' },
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
    async execute({ action, conclusion, retainSeqs, startSeq, endSeq, ranges }, exec) {
      const session = exec.agent?.session
      const state = session && sessions.get(session)
      if (!enabled || !state) return { status: 'skipped', reason: 'No enabled session history' }
      exec.signal.throwIfAborted()
      if (state.nativeCompaction && action === 'submit') return { status: 'skipped', reason: 'Native compaction is in progress' }
      const explicit = ranges !== undefined
      if (explicit && (action !== 'submit' || startSeq !== undefined || endSeq !== undefined)) {
        return { status: 'skipped', reason: 'ranges is for submit and cannot be combined with startSeq or endSeq' }
      }
      if (action === 'mark') {
        state.mark = session.seq
        return { status: 'registered', startSeq: state.mark }
      }
      if (typeof conclusion !== 'string' || !conclusion.trim() || !Array.isArray(retainSeqs)) {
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
      if ((!explicit && !observed(ordered[0])) || retainSeqs.some(seq => !isSequence(seq) ||
        !ordered.some(range => seq >= range.startSeq && seq <= range.endSeq))) {
        return { status: 'skipped', reason: 'Select a valid observed range and keep retention inside it' }
      }
      const selections = []
      for (const range of ordered) {
        const events = observed(range) ? await session.readEvents(range.startSeq, range.endSeq + 1) : undefined
        exec.signal.throwIfAborted()
        if (state.nativeCompaction) return { status: 'skipped', reason: 'Native compaction is in progress' }
        if (state.userSeq !== userSeq) return { status: 'skipped', reason: 'A user message arrived before submission' }
        selections.push({ range, events })
      }
      const runs = []
      const skipped = []
      const retained = new Set(retainSeqs)
      for (const seq of retained) {
        const pending = state.pendingSources.get(seq)
        if (pending && ordered.some(range => observed(range) && seq >= range.startSeq && seq <= range.endSeq)) {
          removePhase(state, pending)
        }
      }
      const surface = session.surface.nodes
      for (const { range, events } of selections) {
        if (!events) {
          skipped.push({ ...range, reason: 'Range is outside observed session history' })
          continue
        }
        if (explicit) {
          const appended = events.filter(event => event.surfaceOp === 'append')
          const position = appended.length ? surfacePosition(session, surface, appended[0].seq) : -1
          if (!appended.length || position < 0 || appended.some((event, index) => surface[position + index] !== event.seq)) {
            skipped.push({ ...range, reason: 'Range no longer matches the current request surface' })
            continue
          }
        }
        const selection = selectPhase(session, events, readSeq, retained, state.pendingSources)
        runs.push(...selection.runs)
        skipped.push(...selection.skipped)
      }
      if (!runs.length) return { status: 'skipped', reason: 'No complete eligible PTC groups', skipped }
      const id = `cs-${randomUUID()}`
      const card = [`Context staging card ${id}`, conclusion, 'Read original with context_staging_read.'].join('\n')
      const saved = []
      const committed = []
      let estimatedSaved = 0
      const replacements = runs.flatMap(({ entries }, index) => {
        const seqs = entries.map(({ event }) => event.seq)
        const startSeq = seqs[0]
        const endSeq = seqs.at(-1)
        const content = [{ type: 'text', text: index === runs.length - 1 ? card : `PTC evidence archived with ${id}.` }]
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
      const candidate = { id, saved, card, committed, replacements, estimatedSaved, runs }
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
    },
  })

  ctx.tools.register({
    name: 'context_staging_read',
    description: 'Read an archived output or phase from this session. Text blocks retain their displayed content and phase records include their original Session event sequences.',
    parameters: {
      type: 'object', required: ['id'], additionalProperties: false, properties: { id: { type: 'string' } },
    },
    output: { schema: { type: 'array', items: textBlock }, render: (_args, content) => content },
    async execute({ id }, exec) {
      const session = exec.agent?.session
      if (!session) throw new Error('A session is required')
      const row = db().prepare('SELECT source_seq, content FROM snapshots WHERE session_id = ? AND id = ?').get(session.id, id)
      if (!row) throw new Error('Saved output ID not found in this session')
      const saved = JSON.parse(row.content)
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
      return restoreContent(session, row.source_seq, 'tool/result', saved)
    },
  })
}
