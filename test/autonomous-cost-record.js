import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { StringDecoder } from 'node:string_decoder'

const textOf = content => typeof content === 'string' ? content : Array.isArray(content)
  ? content.filter(block => block.type === 'text').map(block => block.text).join('\n') : ''
const sha256 = text => createHash('sha256').update(text).digest('hex')

function frames(boundary, consume) {
  const decoder = new StringDecoder('utf8')
  let pending = ''
  function drain() {
    const parts = pending.split(boundary)
    pending = parts.pop()
    for (const frame of parts) consume(frame)
  }
  return {
    push(bytes) { pending += decoder.write(bytes); drain() },
    end() { pending += decoder.end(); drain(); if (pending.trim()) consume(pending) },
  }
}

export function createAutonomousRecorder(now = () => performance.now()) {
  const parsers = new WeakMap()
  const turns = []
  return {
    turns,
    beginTurn(label) {
      const turn = { label, startedMs: now(), elapsedMs: null, firstTextMs: null, firstThinkingMs: null, finalText: '', events: [], cliUsage: [], cliParseErrors: [], requests: [] }
      parsers.set(turn, frames(/\r?\n/, frame => {
        if (!frame.trim()) return
        let event
        try { event = JSON.parse(frame) } catch { turn.cliParseErrors.push(frame); return }
        turn.events.push(event)
        if (event.usage != null) turn.cliUsage.push(event.usage)
        if (event.type === 'thinking' && event.text) turn.firstThinkingMs ??= now() - turn.startedMs
        if (event.type === 'text' && event.text) {
          turn.firstTextMs ??= now() - turn.startedMs
          turn.finalText += event.text
        }
        if (event.type === 'final' && typeof event.text === 'string') {
          if (event.text) turn.firstTextMs ??= now() - turn.startedMs
          turn.finalText = event.text
        }
      }))
      turns.push(turn)
      return turn
    },
    request(turn, body) {
      const row = { number: turn.requests.length + 1, startedMs: now(), elapsedMs: null,
        firstGeneratedMs: null, firstReasoningMs: null, firstTextMs: null, completedStream: false,
        httpStatus: null, body, models: [], usage: [], text: '', toolCalls: [], finishReason: null, parseErrors: [] }
      const calls = new Map()
      parsers.set(row, frames(/\r?\n\r?\n/, frame => {
        const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n')
        if (!data) return
        if (data === '[DONE]') { row.completedStream = true; return }
        let event
        try { event = JSON.parse(data) } catch { row.parseErrors.push(data); return }
        if (typeof event.model === 'string' && !row.models.includes(event.model)) row.models.push(event.model)
        if (event.usage != null) row.usage.push(event.usage)
        if (event.error != null) row.error = event.error
        const choice = event.choices?.find(choice => !choice.index)
        if (choice?.finish_reason != null) row.finishReason = choice.finish_reason
        const delta = choice?.delta
        const text = textOf(delta?.content)
        const reasoning = delta?.reasoning_content ?? delta?.reasoning
        const ms = now() - row.startedMs
        if (text || reasoning || delta?.tool_calls?.length) row.firstGeneratedMs ??= ms
        if (reasoning) row.firstReasoningMs ??= ms
        if (text) { row.firstTextMs ??= ms; row.text += text }
        for (const call of delta?.tool_calls ?? []) {
          if (!calls.has(call.index)) {
            const value = { id: '', function: { name: '', arguments: '' } }
            calls.set(call.index, value)
            row.toolCalls.push(value)
          }
          const value = calls.get(call.index)
          if (call.id) value.id = call.id
          if (call.function?.name) value.function.name += call.function.name
          if (call.function?.arguments) value.function.arguments += call.function.arguments
        }
      }))
      turn.requests.push(row)
      return row
    },
    chunk(row, bytes) { parsers.get(row).push(bytes) },
    cli(turn, bytes) { parsers.get(turn).push(bytes) },
    endRequest(row) { parsers.get(row).end(); row.elapsedMs = now() - row.startedMs },
    endTurn(turn, { code, signal }) {
      parsers.get(turn).end()
      Object.assign(turn, { code, signal, elapsedMs: now() - turn.startedMs })
    },
  }
}

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null
function usageOf(row) {
  const raw = row.usage.at(-1)
  const input = count(raw?.prompt_tokens)
  const cache = count(raw?.prompt_tokens_details?.cached_tokens ?? raw?.prompt_cache_hit_tokens)
  const uncached = count(raw?.prompt_cache_miss_tokens) ?? (input !== null && cache !== null ? count(input - cache) : null)
  return { input, cachedInput: cache, uncachedInput: uncached, output: count(raw?.completion_tokens), reasoning: count(raw?.completion_tokens_details?.reasoning_tokens) }
}

function metrics(values) {
  const known = values.filter(Number.isFinite)
  if (!known.length || known.length !== values.length) return { known: known.length, total: values.length, peak: null, mean: null, sum: null }
  const sum = known.reduce((total, value) => total + value, 0)
  return { known: known.length, total: values.length, peak: Math.max(...known), mean: sum / known.length, sum }
}

function objectOf(text) {
  try { return JSON.parse(text) } catch { return null }
}

function resultShape(text) {
  const parsed = objectOf(text)
  if (parsed?.retired === true && parsed.reopen) return { kind: 'retired', ...parsed.reopen }
  const stub = text.match(/context_staging_read (cs-file-[a-f0-9-]+) (\d+)\/\d+/)
  if (stub) return { kind: 'stub', id: stub[1], part: Number(stub[2]) }
  return { kind: 'body', pieces: parsed?.pieces, origin: parsed?.origin, unread: parsed?.unread }
}

const locatorKey = ({ id, part }) => JSON.stringify([id, Number(part)])

function exactPieces(pieces, content) {
  const blocks = typeof content === 'string' ? [content]
    : Array.isArray(content) ? content.filter(block => block.type === 'text').map(block => block.text) : []
  if (!pieces.length) return false
  return pieces.every(({ block, start, end, text }) => {
    if (!blocks[block - 1] || !start || !end || typeof text !== 'string') return false
    const lines = blocks[block - 1].split(/(?<=\n)|(?<=\r)(?!\n)/)
    const offset = ({ line, column }) => lines.slice(0, line - 1).join('').length +
      Array.from(lines[line - 1] ?? '').slice(0, column - 1).join('').length
    return start.line >= 1 && end.line >= start.line && end.line <= lines.length + 1 &&
      blocks[block - 1].slice(offset(start), offset(end)) === text
  })
}

function inspectTurn(turn, history, cards) {
  const generated = new Map()
  const delivered = []
  const seenEarlier = new Map()
  let precedingTaskResults
  const cliCalls = turn.events.filter(event => event.type === 'tool_call' && event.callId)
  const cliResults = new Map(turn.events.filter(event => event.type === 'tool_result' && event.callId).map(event => [event.callId, event]))
  const requests = turn.requests.map(row => {
    const messages = row.body.messages ?? []
    const kind = textOf(messages.at(-1)?.content).includes('Output only the checkpoint text') ? 'host-summary' : 'task'
    const nativeCheckpoint = messages.some(message => textOf(message.content).includes('automatically generated checkpoint condensing an earlier span'))
    const calls = new Map(messages.flatMap(message => message.tool_calls ?? []).map(call => [call.id, call.function]))
    const results = messages.filter(message => message.role === 'tool')
    const transitions = []
    const addressed = new Set()
    for (const message of results) {
      const id = message.tool_call_id
      const call = calls.get(id)
      if (!call || kind === 'host-summary') continue
      addressed.add(id)
      const text = textOf(message.content)
      const digest = sha256(text)
      const shape = resultShape(text)
      const previous = history.get(id)
      if (previous?.digest === digest && shape.kind === 'body' && !generated.has(id)) seenEarlier.set(id, { text, row: row.number })
      const args = objectOf(call.arguments) ?? {}
      const origin = cards.get(locatorKey(shape.origin ?? args))
      const readback = call.name === 'context_staging_read'
      const navigation = call.name === 'context_staging_browse'
      const matched = { id, tool: call.name, args, digest, bytes: Buffer.byteLength(text) }
      const transition = { ...matched, previous: previous?.digest ?? null }
      if (!previous && shape.kind === 'body') {
        if (cliResults.get(id)?.status === 'error') {
          transitions.push({ ...transition, kind: 'tool-error', error: cliResults.get(id).error ?? null })
          history.set(id, { ...matched, text, shape, content: message.content })
          continue
        }
        if (generated.has(id)) delivered.push({ ...matched, text, source: origin?.args?.file_path ?? origin?.args?.path ?? null, row: row.number })
        if (readback) {
          const pieces = Array.isArray(shape.pieces) ? shape.pieces : null
          const exactRecovery = origin
            ? (pieces ? exactPieces(pieces, origin.content) : text === origin.text)
            : null
          transitions.push({ ...transition, kind: 'readback-delivery', origin: origin?.id ?? null,
            selection: args.selection ?? null, cursor: args.cursor ?? null,
            ranges: pieces?.map(({ block, start, end }) => ({ block, start, end })) ?? null,
            next: shape.unread?.next ?? null, exactRecovery })
        } else transitions.push({ ...transition, kind: 'original-delivery' })
      } else if (previous?.shape.kind === 'body' && shape.kind === 'stub' && text.length < previous.text.length) {
        cards.set(locatorKey(shape), previous)
        transitions.push({ ...transition, kind: 'replacement', card: shape.id, part: shape.part })
      } else if (previous?.shape.kind === 'body' && shape.kind === 'retired' && (readback || navigation)) {
        transitions.push({ ...transition, kind: readback ? 'readback-retirement' : 'navigation-retirement' })
      } else if (previous && previous.digest !== digest) {
        transitions.push({ ...transition, kind: 'other-change' })
      } else if (!previous) transitions.push({ ...transition, kind: 'prior-body-unobserved' })
      history.set(id, { ...matched, text, shape, content: message.content })
    }
    for (const call of row.toolCalls ?? []) generated.set(call.id, call.function)
    const missingResults = [...calls.keys()].filter(id => !addressed.has(id))
    const missingCalls = results.map(result => result.tool_call_id).filter(id => !calls.has(id))
    const disappearedResults = kind === 'task' && precedingTaskResults ? [...precedingTaskResults].filter(id => !addressed.has(id)) : []
    if (kind === 'task') precedingTaskResults = addressed
    return { number: row.number, kind, nativeCheckpoint, disappearedResults, tokens: usageOf(row), httpStatus: row.httpStatus ?? null,
      models: row.models ?? [], completedStream: row.completedStream ?? null, finishReason: row.finishReason ?? null,
      error: row.error ?? null, parseErrors: row.parseErrors?.length ?? null,
      firstGeneratedMs: row.firstGeneratedMs ?? null, firstReasoningMs: row.firstReasoningMs ?? null,
      firstTextMs: row.firstTextMs ?? null, elapsedMs: row.elapsedMs ?? null,
      outgoingCalls: (row.toolCalls ?? []).map(call => call.id), missingCalls,
      missingResults: kind === 'task' ? missingResults : [], transitions }
  })
  const sourceMatches = (value, query) => typeof value === 'string' && value.replace(/\\/g, '/').split('/').at(-1) === query
  const evidence = (turn.assessment?.evidence ?? []).map(({ query, fact, event }) => {
    const observations = delivered.filter(item => item.text.includes(fact) &&
      (sourceMatches(item.source ?? item.args.file_path ?? item.args.path, query) || item.text.includes(query)))
    const carried = [...seenEarlier].filter(([, item]) => item.text.includes(fact))
    const values = [...generated.values()]
    const usesHistory = values.some(call => call?.name === 'context_staging_read' || call?.name === 'context_staging_browse')
    const usesNative = values.some(call => ['read', 'grep', 'glob'].includes(call?.name))
    const queryAttempt = values.some(call => {
      const args = objectOf(call?.arguments)
      return sourceMatches(args?.file_path ?? args?.path, query) || (typeof args?.pattern === 'string' && args.pattern.includes(query))
    })
    const status = observations.length ? 'observed' : turn.assessment.correct === true ? 'uncovered-correct'
      : turn.assessment.correct == null ? 'uncovered-incomplete' : queryAttempt || usesHistory ? 'queried-undelivered'
      : usesNative ? 'different-query' : 'missed-query'
    return { query, event, status, calls: observations.map(({ id, row, tool }) => ({ id, row, tool })),
      priorResultsInContext: carried.map(([id, { row }]) => ({ id, row })) }
  })
  const firstProvider = key => {
    const observations = turn.requests.filter(row => Number.isFinite(row[key])).map(row => row.startedMs - turn.startedMs + row[key])
    return observations.length ? Math.min(...observations) : null
  }
  const cliSteps = turn.events.filter(event => event.type === 'status' && event.phase === 'step_end')
    .map(({ turn, step, usage }) => ({ turn, step, usage: usage ?? null }))
  return { label: turn.label, correct: turn.assessment?.correct ?? null, evidence, requests,
    cliSteps, firstTextMs: turn.firstTextMs ?? null, firstThinkingMs: turn.firstThinkingMs ?? null, elapsedMs: turn.elapsedMs ?? null,
    firstProviderGeneratedMs: firstProvider('firstGeneratedMs'), firstProviderTextMs: firstProvider('firstTextMs'),
    firstProviderReasoningMs: firstProvider('firstReasoningMs'),
    toolCalls: Array.from(generated, ([id, call]) => ({ id, ...call, cliCall: cliCalls.some(event => event.callId === id),
      cliStatus: cliResults.get(id)?.status ?? null, delivered: delivered.some(item => item.id === id) })),
    cliCallIds: cliCalls.map(event => event.callId), cliResultIds: [...cliResults.keys()] }
}

export function reportAutonomousPair(arms) {
  const summaries = arms.map(arm => {
    const history = new Map(), cards = new Map()
    const turns = arm.turns.map(turn => inspectTurn(turn, history, cards))
    const rows = turns.flatMap(turn => turn.requests)
    return { name: arm.name, requests: rows.length, error: arm.error ?? null,
      summaryRequests: rows.filter(row => row.kind === 'host-summary').length,
      metrics: Object.fromEntries(['input', 'cachedInput', 'uncachedInput', 'output', 'reasoning'].map(key => [key, metrics(rows.map(row => row.tokens[key]))])),
      firstTextMs: metrics(arm.turns.map(turn => turn.firstTextMs)),
      elapsedMs: metrics(arm.turns.map(turn => turn.elapsedMs)), turns,
    }
  })
  const official = summaries.find(arm => arm.name === 'official')
  const candidate = summaries.find(arm => arm.name === 'candidate')
  const comparison = official && candidate ? {
    complete: !official.error && !candidate.error && official.turns.length === candidate.turns.length,
    extraRequests: candidate.requests - official.requests,
    extraSummaryRequests: candidate.summaryRequests - official.summaryRequests,
    turns: official.turns.flatMap(a => candidate.turns.filter(b => b.label === a.label).map(b => ({
      label: a.label, requestDelta: b.requests.length - a.requests.length,
      official: a.toolCalls.map(call => ({ name: call.name, arguments: call.arguments })),
      candidate: b.toolCalls.map(call => ({ name: call.name, arguments: call.arguments })),
    }))),
  } : null
  return { arms: summaries, comparison }
}
