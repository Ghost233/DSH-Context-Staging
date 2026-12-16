import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assessJointPair } from './joint-candidate-verdict.js'

const id = 'call-original', recovered = 'call-readback'
const fact = 'incident 197 | checkpoint-806'
const original = fact + '\n' + 'other record entries '.repeat(80)
const source = { role: 'tool', tool_call_id: id, content: original }
const stub = { ...source, content: 'context_staging_read cs-file-abc 1/1' }
const prose = { role: 'assistant', content: 'Checking the recorded trend.', tool_calls: [
  { id, function: { name: 'read', arguments: JSON.stringify({ file_path: '/isolated/incident.log' }) } },
] }
const readback = { role: 'assistant', tool_calls: [{ id: recovered, function: { name: 'context_staging_read', arguments: '{"id":"cs-file-abc","part":1}' } }] }
const display = { role: 'tool', tool_call_id: recovered, content: original }
const receipt = { ...display, content: '{"retired":true,"reopen":{}}' }
const task = (content) => ({ role: 'user', content })
const prompts = { inspect: 'Review the incident.', 'recover-originals': 'Recover event 197.', handoff: 'Handoff.' }
const answer = { role: 'assistant', content: 'Summary recorded.' }
const recoveryAnswer = { role: 'assistant', content: 'Evidence confirmed.' }
const row = (messages, toolCalls = []) => ({ body: { model: 'authorized/model', messages }, models: ['authorized/model'], toolCalls,
  usage: [{ prompt_tokens: 115, prompt_tokens_details: { cached_tokens: 100 } }] })
const events = [id, recovered].flatMap(callId => [{ type: 'tool_call', callId }, { type: 'tool_result', callId, status: 'success' }])
const turn = (label, requests, evidence = [], correct = true) => ({ label, requests: requests.map((item, index) => ({ ...item, number: index + 1 })),
  events, finalText: label === 'inspect' ? answer.content : recoveryAnswer.content, assessment: { correct, evidence } })
const assess = arms => assessJointPair(arms, 'authorized/model', prompts)

function pair({ replace = true, recall = true, retire = true, badRecall = false } = {}) {
  const initial = [task('Review the incident.')]
  const after = [...initial, prose, replace ? stub : source, answer]
  const recovery = [...after, task('Recover event 197.') ]
  const revisited = [...recovery, ...(recall ? [readback, badRecall ? { ...display, content: `${fact} forged` } : display] : [])]
  const evidence = [{ query: 'incident.log', fact, event: 197 }]
  return [
    { name: 'official', turns: [turn('inspect', [row(initial, prose.tool_calls), row([...initial, prose, source])]),
      turn('recover-originals', [row([...initial, prose, source, answer, task(prompts['recover-originals'])])], evidence),
      turn('handoff', [row([...initial, prose, source, answer, task(prompts['recover-originals']), recoveryAnswer, task(prompts.handoff)])])] },
    { name: 'candidate', turns: [turn('inspect', [row(initial, prose.tool_calls), row([...initial, prose, source])]),
      turn('recover-originals', recall ? [row(recovery, readback.tool_calls), row(revisited)] : [row(recovery)], evidence),
      turn('handoff', [row([...revisited.map(message => message === display && retire ? receipt : message), recoveryAnswer, task(prompts.handoff)])])] },
  ]
}

test('passes a fully observed exact replacement, historical delivery and retirement', () => {
  const result = assess(pair())
  assert.deepEqual(result.findings, [])
  assert.equal(result.passed, true)
})

test('fails eligible mixed replacement and preserves correct but uncovered answer', () => {
  const result = assess(pair({ replace: false, recall: false }))
  assert.equal(result.passed, false)
  assert(result.findings.some(finding => finding.check === 'mixed-replacement' && finding.observed === 'original-retained'))
  assert(result.findings.some(finding => finding.check === 'historical-delivery' && finding.category === 'uncovered' && finding.correct))
})

test('fails exactness and otherwise eligible unretired readback independently', () => {
  assert(assess(pair({ badRecall: true })).findings.some(finding => finding.check === 'readback-exactness'))
  assert(assess(pair({ retire: false })).findings.some(finding => finding.check === 'readback-retirement' && finding.observed === 'original-retained'))
})

test('later requests do not cover a missed first-request replacement or retirement', () => {
  const arms = pair({ replace: false, retire: false })
  const recovery = arms[1].turns[1]
  recovery.requests[1].body.messages = recovery.requests[1].body.messages.map(message => message === source ? stub : message)
  const handoff = arms[1].turns[2]
  handoff.requests.push(row(handoff.requests[0].body.messages.map(message => message === display ? receipt : message)))
  const result = assess(arms)
  assert(result.findings.some(finding => finding.check === 'mixed-replacement'))
  assert(result.findings.some(finding => finding.check === 'readback-retirement'))
})

test('an unrelated tool error does not hide an observed mixed replacement gap', () => {
  const arms = pair({ replace: false, recall: false })
  arms[1].turns[0].events = [...events, { type: 'tool_result', callId: 'unrelated', status: 'error' }]
  assert(assess(arms).findings.some(finding => finding.check === 'mixed-replacement'))
})

test('a retired result cannot cover a different result kept after a tool error', () => {
  const arms = pair()
  const candidate = arms[1]
  const error = { type: 'tool_result', callId: 'unrelated', status: 'error' }
  const second = { ...readback.tool_calls[0], id: 'call-protected' }
  const recovery = candidate.turns[1]
  recovery.events = [...events, error, { type: 'tool_result', callId: second.id, status: 'success' }]
  recovery.requests[0].toolCalls = [...recovery.requests[0].toolCalls, second]
  const secondCall = { ...readback, tool_calls: [second] }
  const secondDisplay = { ...display, tool_call_id: second.id }
  recovery.requests[1].body.messages.push(secondCall, secondDisplay)
  candidate.turns[2].requests[0].body.messages.push(secondCall, secondDisplay)
  const result = assess(arms)
  assert.equal(result.retired, 1)
  assert.equal(result.retainedAfterError, 1)
  assert.equal(result.passed, false)
  assert(result.findings.some(f => f.check === 'readback-retirement' && f.category === 'uncovered' && f.id === second.id && f.observed === 'retained-after-error'))
})

test('fails when a prior prompt or final answer disappears from a later first task request', () => {
  const arms = pair()
  const request = arms[1].turns[2].requests[0]
  const full = request.body.messages
  request.body.messages = full.filter(message => message.content !== prompts.inspect && message !== answer)
  const result = assess(arms)
  assert.equal(result.passed, false)
  assert(result.findings.some(f => f.check === 'user-prompt-preservation' && f.retainedFrom === 'inspect' && f.turn === 'handoff'))
  assert(result.findings.some(f => f.check === 'final-answer-preservation' && f.retainedFrom === 'inspect' && f.turn === 'handoff'))
})

test('fails when a later request in the same turn drops prior preserved text', () => {
  const arms = pair()
  const request = arms[1].turns[1].requests[1]
  request.body.messages = request.body.messages.filter(message => message.content !== prompts.inspect && message !== answer)
  const result = assess(arms)
  assert.equal(result.passed, false)
  assert(result.findings.some(f => f.check === 'user-prompt-preservation' && f.turn === 'recover-originals' && f.request === 2))
  assert(result.findings.some(f => f.check === 'final-answer-preservation' && f.turn === 'recover-originals' && f.request === 2))
})

test('requires a separate preserved message for repeated final answer text', () => {
  const arms = pair()
  const [, recovery, handoff] = arms[1].turns
  recovery.finalText = answer.content
  handoff.requests[0].body.messages = handoff.requests[0].body.messages.filter(message => message !== recoveryAnswer)
  const result = assess(arms)
  assert.equal(result.passed, false)
  assert(result.findings.some(f => f.check === 'final-answer-preservation' && f.retainedFrom === 'recover-originals' && f.turn === 'handoff'))
})

test('accepts wire text blocks and ignores tool-call prose as a final answer substitute', () => {
  const arms = pair()
  for (const arm of arms) for (const turn of arm.turns) for (const request of turn.requests) {
    request.body.messages = request.body.messages.map(message => message.role === 'tool' ? message
      : { ...message, content: [{ type: 'text', text: message.content }] })
  }
  assert.equal(assess(arms).passed, true)
  const next = arms[1].turns[1].requests[0].body.messages
  next.find(message => message.role === 'assistant' && !message.tool_calls?.length).tool_calls = [prose.tool_calls[0]]
  assert(assess(arms).findings.some(f => f.check === 'final-answer-preservation' && f.retainedFrom === 'inspect'))
})

test('requires both total input and uncached input usage on every arm request', () => {
  for (const usage of [[], [{ prompt_tokens: 115 }]]) {
    const arms = pair()
    arms[0].turns[0].requests[0].usage = usage
    const result = assess(arms)
    assert.equal(result.passed, false)
    assert(result.findings.some(f => f.check === 'autonomous-input-usage' && f.arm === 'official' && f.requests.includes(1)))
  }
})

test('requires observed authorized response model for every request', () => {
  const arms = pair()
  arms[0].turns[0].requests[0].models = []
  assert(assess(arms).findings.some(finding => finding.check === 'model-identity'))
})
