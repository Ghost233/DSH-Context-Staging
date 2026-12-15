import assert from 'node:assert/strict'

export function summarize(groups) {
  const [a, b, c] = groups
  assert.deepEqual(groups.map(group => group.name), ['A', 'B', 'C'])
  assert(!a.spillObserved && b.spillObserved && c.spillObserved && b.spillFiles > 0 && c.spillFiles > 0,
    'Spill evidence must distinguish official defaults from both configured groups')
  assert.deepEqual(b.requests.map(row => row.phase), c.requests.map(row => row.phase), 'Compared turns must have matching requests')
  const delta = (left, right) => Number.isInteger(left) && Number.isInteger(right) ? left - right : null
  const sum = requests => requests.every(row => Number.isInteger(row.inputTokens))
    ? requests.reduce((total, row) => total + row.inputTokens, 0) : null
  return Object.fromEntries([
    ...['first', 'after', 'warm'].map(phase => [phase, delta(
      b.requests.find(row => row.phase === phase)?.inputTokens, c.requests.find(row => row.phase === phase)?.inputTokens
    )]),
    ['turn', delta(sum(b.requests), sum(c.requests))],
  ])
}

export function quality({ requests, readRequests }) {
  const rows = [...requests, ...readRequests]
  if (!rows.length || rows.some(row => typeof row.correct !== 'boolean')) return null
  return {
    requests: rows.length,
    matches: rows.filter(row => row.correct).length,
    final: requests.at(-1)?.correct ?? null,
    reopenedFinal: readRequests.at(-1)?.correct ?? null,
    empty: rows.filter(row => row.firstTextMs === null).length,
    truncated: rows.every(row => row.finishReason != null) ? rows.filter(row => row.finishReason === 'length').length : null,
    uncached: rows.every(row => Number.isInteger(row.inputTokens) && Number.isInteger(row.cachedInputTokens))
      ? rows.reduce((sum, row) => sum + row.inputTokens - row.cachedInputTokens, 0) : null,
  }
}
