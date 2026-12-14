import assert from 'node:assert/strict'
import { test } from 'node:test'
import { summarize } from './cost-report.js'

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
