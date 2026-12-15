import assert from 'node:assert/strict'
import { test } from 'node:test'
import { reportEqualEvidence } from './equal-evidence-report.js'
import { createPairedManifest } from './paired-variants.js'

test('rejects usage that is not bound to an indexed request', () => {
  assert.throws(() => reportEqualEvidence({ arms: [], requests: [], manifest: {}, usage: [
    { arm: 'official', turn: 'inspect', request: 1, bodySha256: 'bad', model: 'm', input: 1, cachedInput: 0, uncachedInput: 1, output: 0, reasoning: 0 },
  ] }), /binding/i)
})

test('missing evidence and missing usage never produce savings', () => {
  const manifest = createPairedManifest()
  const arms = ['official', 'candidate'].map(name => ({ name, turns: [] }))
  const report = reportEqualEvidence({ arms, requests: [], manifest })
  assert.equal(report.comparison.complete, false)
  assert.deepEqual(report.comparison.net, { input: null, uncachedInput: null })
  assert.ok(report.comparison.reasons.some(reason => reason.includes('incomplete')))
})

test('rejects usage with a wrong model or inconsistent cache counts', () => {
  const digest = 'a'.repeat(64)
  const requests = [{ arm: 'official', turn: 'inspect-1', request: 1, path: 'request.json', bodySha256: digest }]
  const row = { number: 1, body: { model: 'expected', messages: [] }, toolCalls: [], usage: [] }
  const arms = [{ name: 'official', turns: [{ label: 'inspect-1', requests: [row], events: [] }] }]
  const usage = [{ ...requests[0], model: 'wrong', input: 10, cachedInput: 2, uncachedInput: 8, output: 1, reasoning: 0 }]
  assert.throws(() => reportEqualEvidence({ arms, requests, manifest: {}, usage }), /model binding/)
  usage[0].model = 'expected'
  usage[0].uncachedInput = 7
  assert.throws(() => reportEqualEvidence({ arms, requests, manifest: {}, usage }), /binding/)
})
