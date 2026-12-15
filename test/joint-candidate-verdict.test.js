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
const answer = { role: 'assistant', content: 'Summary recorded.' }
const row = (messages, toolCalls = []) => ({ body: { model: 'authorized/model', messages }, models: ['authorized/model'], toolCalls, usage: [] })
const events = [id, recovered].flatMap(callId => [{ type: 'tool_call', callId }, { type: 'tool_result', callId, status: 'success' }])
const turn = (label, requests, evidence = [], correct = true) => ({ label, requests, events, assessment: { correct, evidence } })

function pair({ replace = true, recall = true, retire = true, badRecall = false } = {}) {
  const initial = [task('Review the incident.')]
  const after = [...initial, prose, replace ? stub : source, answer]
  const recovery = [...after, task('Recover event 197.') ]
  const revisited = [...recovery, ...(recall ? [readback, badRecall ? { ...display, content: `${fact} forged` } : display] : [])]
  const evidence = [{ query: 'incident.log', fact, event: 197 }]
  return [
    { name: 'official', turns: [turn('inspect', [row(initial, prose.tool_calls), row([...initial, prose, source])]),
      turn('recover-originals', [row([...initial, prose, source, answer, task('Recover event 197.')])], evidence), turn('handoff', [row([])])] },
    { name: 'candidate', turns: [turn('inspect', [row(initial, prose.tool_calls), row([...initial, prose, source])]),
      turn('recover-originals', recall ? [row(recovery, readback.tool_calls), row(revisited)] : [row(recovery)], evidence),
      turn('handoff', [row([...revisited.map(message => message === display && retire ? receipt : message), answer, task('Handoff.')])])] },
  ]
}

test('passes a fully observed exact replacement, historical delivery and retirement', () => {
  const result = assessJointPair(pair(), 'authorized/model')
  assert.deepEqual(result.findings, [])
  assert.equal(result.passed, true)
})

test('fails eligible mixed replacement and preserves correct but uncovered answer', () => {
  const result = assessJointPair(pair({ replace: false, recall: false }), 'authorized/model')
  assert.equal(result.passed, false)
  assert(result.findings.some(finding => finding.check === 'mixed-replacement' && finding.observed === 'original-retained'))
  assert(result.findings.some(finding => finding.check === 'historical-delivery' && finding.category === 'uncovered' && finding.correct))
})

test('fails exactness and otherwise eligible unretired readback independently', () => {
  assert(assessJointPair(pair({ badRecall: true }), 'authorized/model').findings.some(finding => finding.check === 'readback-exactness'))
  assert(assessJointPair(pair({ retire: false }), 'authorized/model').findings.some(finding => finding.check === 'readback-retirement' && finding.observed === 'original-retained'))
})

test('later requests do not cover a missed first-request replacement or retirement', () => {
  const arms = pair({ replace: false, retire: false })
  const recovery = arms[1].turns[1]
  recovery.requests[1].body.messages = recovery.requests[1].body.messages.map(message => message === source ? stub : message)
  const handoff = arms[1].turns[2]
  handoff.requests.push(row(handoff.requests[0].body.messages.map(message => message === display ? receipt : message)))
  const result = assessJointPair(arms, 'authorized/model')
  assert(result.findings.some(finding => finding.check === 'mixed-replacement'))
  assert(result.findings.some(finding => finding.check === 'readback-retirement'))
})

test('an unrelated tool error does not hide an observed mixed replacement gap', () => {
  const arms = pair({ replace: false, recall: false })
  arms[1].turns[0].events = [...events, { type: 'tool_result', callId: 'unrelated', status: 'error' }]
  assert(assessJointPair(arms, 'authorized/model').findings.some(finding => finding.check === 'mixed-replacement'))
})

test('requires observed authorized response model for every request', () => {
  const arms = pair()
  arms[0].turns[0].requests[0].models = []
  assert(assessJointPair(arms, 'authorized/model').findings.some(finding => finding.check === 'model-identity'))
})
