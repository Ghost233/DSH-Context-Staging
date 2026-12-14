import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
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

function selectPhase(session, events, readSeq, retainSeqs, retainBySeq) {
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
    const position = run ? nextPosition : surface.indexOf(first)
    const current = position >= 0 && entries.every(({ event }, index) => surface[position + index] === event.seq)
    const ineligible = reason
      || (pending.size ? 'Incomplete PTC call group' : undefined)
      || (last >= readSeq ? 'PTC results have not been read by a later assistant step' : undefined)
      || (entries.some(({ event }) => retainSeqs.has(event.seq)) ? 'Requested original retention' : undefined)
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

export function apply(ctx, { enabled = true, snapshotPath } = {}) {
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

  if (enabled) ctx.on('session/event', (session, event) => {
    let state = sessions.get(session)
    if (!state) {
      state = { candidates: new Set(), readSeq: -1, firstSeq: event.seq }
      sessions.set(session, state)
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
      for (const seq of event.sourceEventSeqs) state.candidates.delete(seq)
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
      const seq = sourceSeq ?? state?.latest
      if (!state?.candidates.has(seq) || seq >= state.readSeq) throw new Error('No eligible tool output has been read')
      const [event] = await session.readEvents(seq, seq + 1)
      exec.signal.throwIfAborted()
      if (!state.candidates.has(seq) || event?.seq !== seq || event.type !== 'tool/result') {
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
    description: 'Mark a future phase or submit selected intervals of already-read, complete run_code interactions. Include effective constraints, important operations and unresolved work in the conclusion.',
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
          committed: { type: 'array', items: { type: 'object', properties: { ...sequenceRange, id: { type: 'string' } } } },
          skipped: { type: 'array', items: { type: 'object', properties: { ...sequenceRange, reason: { type: 'string' } } } },
        },
      },
      render: (_args, receipt) => [{ type: 'text', text: JSON.stringify(receipt) }],
    },
    async execute({ action, conclusion, retainSeqs, retain = [], startSeq, endSeq, ranges }, exec) {
      const session = exec.agent?.session
      const state = session && sessions.get(session)
      if (!enabled || !state) return { status: 'skipped', reason: 'No enabled session history' }
      exec.signal.throwIfAborted()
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
      const inside = (seq, range) => seq >= range.startSeq && seq <= range.endSeq
      const validSource = seq => isSequence(seq) && ordered.some(range => inside(seq, range))
      if ((!explicit && !observed(ordered[0])) || retainSeqs.some(seq => !validSource(seq)) ||
        !Array.isArray(retain) || retain.some(selection => !validSource(selection?.sourceSeq))) {
        return { status: 'skipped', reason: 'Select a valid observed range and keep retention inside it' }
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
        exec.signal.throwIfAborted()
        if (state.userSeq !== userSeq) return { status: 'skipped', reason: 'A user message arrived before submission' }
        selections.push({ range, events })
      }
      const runs = []
      const skipped = []
      const retained = new Set(retainSeqs)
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
          const position = surface.indexOf(appended[0]?.seq)
          if (!appended.length || position < 0 || appended.some((event, index) => surface[position + index] !== event.seq)) {
            skipped.push({ ...range, reason: 'Range no longer matches the current request surface' })
            continue
          }
        }
        const selection = selectPhase(session, events, readSeq, retained, retainBySeq)
        runs.push(...selection.runs)
        skipped.push(...selection.skipped)
      }
      if (!runs.length) return { status: 'skipped', reason: 'No complete eligible PTC groups', skipped }
      const id = `cs-${randomUUID()}`
      const excerpts = runs.flatMap(run => run.excerpts ?? [])
      const card = [
        `Context staging card ${id}`, conclusion, 'Read original with context_staging_read.',
        ...(excerpts.length ? ['Retained excerpts (displayed coordinates, other text may be omitted):', ...excerpts.map(block => block.text)] : []),
      ].join('\n')
      const saved = []
      const committed = []
      let estimatedSaved = 0
      const replacements = runs.map(({ entries }, index) => {
        const seqs = entries.map(({ event }) => event.seq)
        const startSeq = seqs[0]
        const endSeq = seqs.at(-1)
        const content = [{ type: 'text', text: index === runs.length - 1 ? card : `PTC evidence archived with ${id}.` }]
        const cardMessage = { id: `${id}-${startSeq}`, role: 'user', source: { kind: 'context-staging' }, content }
        for (const { event, message } of entries) {
          estimatedSaved += ctx.tokenMeter.estimateMessage(message)
          saved.push({ seq: event.seq, type: event.type, content: recoveryContent(event, message.content) })
        }
        estimatedSaved -= ctx.tokenMeter.estimateMessage(cardMessage)
        committed.push({ id, startSeq, endSeq })
        return ['user/message', cardMessage, {
          surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: seqs,
        }]
      })
      if (estimatedSaved <= 0) return { status: 'skipped', reason: 'The card must use less context than the original phase', skipped }
      try {
        save(session, id, saved[0].seq, { entries: saved }, card)
      } catch (error) {
        ctx.logger?.warn('Context staging phase snapshot save failed', error)
        return { status: 'skipped', reason: 'Could not save the snapshot. The original phase remains in context.', skipped }
      }
      try {
        session.append(replacements)
      } catch (error) {
        ctx.logger?.warn('Context staging phase replacement failed', error)
        return { status: 'skipped', reason: 'The Session rejected the phase replacement', skipped }
      }
      state.nextStart = Math.max(state.nextStart ?? state.firstSeq, committed.at(-1).endSeq + 1)
      if (ordered.some(range => state.mark >= range.startSeq && state.mark <= range.endSeq)) state.mark = undefined
      return { status: 'committed', committed, skipped, estimatedSaved }
    },
  })

  ctx.tools.register({
    name: 'context_staging_read',
    description: 'Read an archived output or phase from this session. Text blocks retain their displayed content and phase records include their original Session event sequences.',
    parameters: {
      type: 'object', required: ['id'], additionalProperties: false,
      properties: {
        id: { type: 'string' },
        selection: {
          ...selectionSchema, required: ['block'],
          description: 'Read a displayed block or line range after truncation. Include sourceSeq for phase cards.',
        },
      },
    },
    output: { schema: { type: 'array', items: textBlock }, render: (_args, content) => content },
    async execute({ id, selection }, exec) {
      const session = exec.agent?.session
      if (!session) throw new Error('A session is required')
      const row = db().prepare('SELECT source_seq, content FROM snapshots WHERE session_id = ? AND id = ?').get(session.id, id)
      if (!row) throw new Error('Saved output ID not found in this session')
      const saved = JSON.parse(row.content)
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
      return restoreContent(session, row.source_seq, 'tool/result', saved)
    },
  })
}
