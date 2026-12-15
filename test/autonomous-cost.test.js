import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAutonomousRecorder, reportAutonomousPair } from './autonomous-cost-record.js'

const sse = value => `data: ${JSON.stringify(value)}\r\n\r\n`

test('recording keeps raw usage and independently observes provider text and CLI timing', () => {
  let now = 0
  const recorder = createAutonomousRecorder(() => now)
  const turn = recorder.beginTurn('inspect')
  now = 4
  const row = recorder.request(turn, { messages: [] })
  now = 9
  recorder.chunk(row, Buffer.from(sse({ choices: [{ delta: { reasoning_content: 'think' } }] })))
  const wire = Buffer.from(sse({ choices: [{ delta: { content: '证据' }, finish_reason: 'stop' }] }))
  const split = wire.indexOf(Buffer.from('证')) + 1
  recorder.chunk(row, wire.subarray(0, split))
  now = 15
  recorder.chunk(row, wire.subarray(split))
  const usage = { prompt_tokens: 12, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } }
  recorder.chunk(row, Buffer.from(sse({ choices: [], usage }) + 'data: [DONE]\n\n'))
  recorder.endRequest(row)
  now = 18
  recorder.cli(turn, Buffer.from(JSON.stringify({ type: 'text', text: '证据' }) + '\n'))
  recorder.cli(turn, Buffer.from(JSON.stringify({ type: 'usage', usage: { outputTokens: 5 } }) + '\n'))
  now = 30
  recorder.endTurn(turn, { code: 0, signal: null })
  assert.equal(row.firstGeneratedMs, 5)
  assert.equal(row.firstTextMs, 11)
  assert.equal(row.text, '证据')
  assert.deepEqual(row.usage, [usage])
  assert.equal(turn.finalText, '证据')
  assert.equal(turn.firstTextMs, 18)
  assert.equal(turn.elapsedMs, 30)
  assert.deepEqual(turn.cliUsage, [{ outputTokens: 5 }])
  const pair = reportAutonomousPair([{ name: 'official', turns: recorder.turns }])
  assert.deepEqual(pair.arms[0].metrics.uncachedInput, { known: 1, total: 1, peak: 12, mean: 12, sum: 12 })
  assert.deepEqual(pair.arms[0].metrics.reasoning, { known: 0, total: 1, peak: null, mean: null, sum: null })
})

test('attributes same-ID replacement, delivery and retirement and keeps uncovered evidence separate', () => {
  const call = (id, name, args) => ({ id, function: { name, arguments: JSON.stringify(args) } })
  const result = (id, content) => ({ role: 'tool', tool_call_id: id, content })
  const ask = (...tool_calls) => ({ role: 'assistant', tool_calls })
  const read = call('original', 'read', { file_path: 'log.txt' })
  const recovery = call('historical', 'context_staging_read', { id: 'cs-file-a1', part: 1 })
  const original = '90: event=089 detail=exact-fact payload=complete transmitted evidence\n'
  const staged = 'context_staging_read cs-file-a1 1/1'
  const retired = JSON.stringify({ retired: true, reopen: { id: 'cs-file-a1', part: 1 } })
  const row = (number, messages, toolCalls = []) => ({ number, body: { messages }, usage: [], toolCalls })
  const turn = (label, requests, evidence = []) => ({ label, requests, events: [], assessment: { correct: true, evidence } })
  const turns = [
    turn('inspect', [row(1, [], [read]), row(2, [ask(read), result('original', original)])]),
    turn('recover', [row(1, [ask(read), result('original', staged)], [recovery]),
      row(2, [ask(read), result('original', staged), ask(recovery), result('historical', original)])],
      [{ query: 'log.txt', fact: 'exact-fact', event: 89 }]),
    turn('handoff', [row(1, [ask(read), result('original', staged), ask(recovery), result('historical', retired)]),
      row(2, [{ role: 'user', content: 'Output only the checkpoint text' }])],
      [{ query: 'log.txt', fact: 'retired-fact', event: 90 }]),
  ]
  const [arm] = reportAutonomousPair([{ name: 'candidate', turns }]).arms
  assert.deepEqual(arm.turns[1].requests[0].transitions.map(row => [row.id, row.kind]), [['original', 'replacement']])
  assert.deepEqual(arm.turns[1].requests[1].transitions.map(row => [row.id, row.kind, row.exactRecovery]), [['historical', 'readback-delivery', true]])
  assert.deepEqual(arm.turns[2].requests[0].transitions.map(row => [row.id, row.kind]), [['historical', 'readback-retirement']])
  assert.equal(arm.turns[2].requests[1].kind, 'host-summary')
  assert.equal(arm.turns[1].evidence[0].status, 'observed')
  assert.equal(arm.turns[2].evidence[0].status, 'uncovered-correct')
})

test('partial requests preserve unknown metrics and keep query misses visible', () => {
  const recorder = createAutonomousRecorder(() => 0)
  const turn = recorder.beginTurn('recover')
  const known = recorder.request(turn, { messages: [] })
  recorder.chunk(known, Buffer.from(sse({ choices: [], model: 'fixture', usage: { prompt_tokens: 4, completion_tokens: 1, completion_tokens_details: { reasoning_tokens: 0 } } })))
  recorder.endRequest(known)
  const unknown = recorder.request(turn, { messages: [] })
  recorder.chunk(unknown, Buffer.from('data: invalid trailing JSON\n\n'))
  recorder.endRequest(unknown)
  recorder.endTurn(turn, { code: 1, signal: null })
  turn.assessment = { correct: false, evidence: [{ query: 'incident.log', fact: 'recorded-code', event: 91 }] }
  const [arm] = reportAutonomousPair([{ name: 'candidate', turns: recorder.turns, error: 'partial' }]).arms
  assert.deepEqual(arm.metrics.input, { known: 1, total: 2, peak: null, mean: null, sum: null })
  assert.equal(arm.turns[0].requests[0].tokens.reasoning, 0)
  assert.equal(arm.turns[0].requests[0].tokens.uncachedInput, null)
  assert.equal(arm.turns[0].requests[1].tokens.reasoning, null)
  assert.equal(arm.turns[0].requests[1].parseErrors, 1)
  assert.equal(arm.turns[0].evidence[0].status, 'missed-query')
})
