import assert from 'node:assert/strict'
import { test } from 'node:test'
import { summarize, quality } from './cost-report.js'

const group = (name, first, after, options = {}) => ({
  name, spillFiles: name === 'A' ? 0 : 1, spillObserved: name !== 'A',
  requests: [
    { phase: 'first', inputTokens: first, outputTokens: 4 },
    { phase: 'after', inputTokens: after, outputTokens: 4 },
    { phase: 'warm', inputTokens: after + 10, outputTokens: 4 },
  ],
  ...options,
})

test('compares only observed Spill controls and preserves missing model measurements', () => {
  const groups = [group('A', 90, 100), group('B', 60, 70), group('C', 60, 40)]
  assert.deepEqual(summarize(groups), { first: 0, after: 30, warm: 30, turn: 60 })
  groups[2].requests[2].inputTokens = null
  assert.deepEqual(summarize(groups), { first: 0, after: 30, warm: null, turn: null })
  groups[1].spillObserved = false
  assert.throws(() => summarize(groups), /Spill/)
})

test('quality separates final answers, empty replies, truncation and cache misses', () => {
  const stage = { status: 200, correct: false, firstTextMs: null, inputTokens: 10, cachedInputTokens: 7, finishReason: 'length' }
  const answer = { ...stage, correct: true, firstTextMs: 0, finishReason: 'stop' }
  const group = { requests: [stage, answer], readRequests: [stage] }
  assert.deepEqual(quality(group), { requests: 3, matches: 1, final: true, reopenedFinal: false, empty: 2, truncated: 2, uncached: 9 })
  assert.equal(quality({ requests: [{ correct: null }], readRequests: [] }), null)
  delete stage.finishReason
  delete stage.cachedInputTokens
  assert.equal(quality(group).truncated, null)
  assert.equal(quality(group).uncached, null)
})
