import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'

const endpoint = '/api/context-staging/stats'

function fixture(t, enabled = false) {
  const directory = mkdtempSync(join(tmpdir(), 'cs-staging-stats-'))
  const listeners = new Map()
  const routes = new Map()
  const sessions = new Map()
  const tools = new Map()
  const disposers = []
  const ctx = {
    get: () => undefined,
    on(event, listener) { listeners.set(event, listener) },
    effect(setup) { disposers.push(setup()) },
    inject(names, run) { if (names.every(name => ctx[name])) run(ctx) },
    sessions: { get: id => sessions.get(id), flush: async () => true },
    tools: { register(tool) { tools.set(tool.name, tool) } },
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
    tokenMeter: { estimateMessage: message => JSON.stringify(message.content).length },
  }
  apply(ctx, { enabled, evidenceDir: join(directory, 'evidence') })
  t.after(() => {
    for (const dispose of disposers.reverse()) dispose?.()
    rmSync(directory, { force: true, recursive: true })
  })
  function request(query, method = 'GET') {
    const route = routes.get(endpoint)
    assert.equal(route.auth, 'required')
    const response = {
      writeHead(status, headers) { Object.assign(this, { status, headers }) },
      end(body) { this.body = JSON.parse(body) },
    }
    route.handler({ method, url: endpoint + query }, response)
    return response
  }
  const observe = (session, event) => listeners.get('session/event')(session, event)
  function session(id) {
    const value = { id, readEvents() { throw new Error('Stats must not read history') } }
    sessions.set(id, value)
    return value
  }
  return { listeners, observe, request, session, tools }
}

function message(seq, usage, stream = []) {
  return { type: 'assistant/message', seq, surfaceOp: 'append', data: { message: { content: [] }, usage, stream } }
}

test('stats use disjoint provider input, preserve unknown, and bound the trend', t => {
  const { session, observe, request } = fixture(t)
  const a = session('a')
  const other = session('b')
  assert.equal(request('?sessionId=a', 'POST').status, 405)
  assert.equal(request('?sessionId=a&sessionId=b').status, 400)
  assert.equal(request('?sessionId=a').headers['Cache-Control'], 'no-store')
  assert.equal(request('?sessionId=a').body.stats, null)
  const chunk = { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 500 } } }
  observe(a, message(10, { inputTokens: 30, outputTokens: 10, totalTokens: 110, cacheReadTokens: 60 }, [chunk]))
  observe(a, { type: 'assistant/attempt', seq: 11, data: { stream: [{ type: 'chunk', chunk: {
    type: 'usage', usage: { inputTokens: 8, outputTokens: 0, cacheReadTokens: 12, cacheWriteTokens: 0 } } }] } })
  observe(a, message(12, { inputTokens: 15, outputTokens: 5 }))
  observe(a, message(13, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }))
  observe(a, message(14))
  observe(a, message(14))
  observe(a, { ...message(15, { inputTokens: 900 }), surfaceOp: { op: 'replace' } })
  observe(other, message(7, { inputTokens: 26, cacheReadTokens: 4160, totalTokens: 4237, outputTokens: 51 }))
  const aStats = request('?sessionId=a').body.stats
  assert.equal(aStats.requests, 5)
  assert.equal(aStats.pendingTokens, 0)
  assert.equal(aStats.attempts, 1)
  assert.deepEqual(aStats.metrics.input, { count: 3, sum: 120, peak: 100 })
  assert.deepEqual(aStats.metrics.uncached, { count: 4, sum: 53, peak: 30 })
  assert.deepEqual(aStats.metrics.cached, { count: 3, sum: 82, peak: 70 })
  assert.deepEqual(aStats.metrics.cacheRead, { count: 3, sum: 72, peak: 60 })
  assert.deepEqual(aStats.metrics.cacheWrite, { count: 2, sum: 0, peak: 0 })
  assert.deepEqual(aStats.trend.map(point => point.input), [100, 20, null, 0, null])
  const bMetrics = request('?sessionId=b').body.stats.metrics
  assert.equal(bMetrics.input.sum, 4186)
  assert.equal(bMetrics.cached.sum, 4160)
  assert.equal(bMetrics.cacheRead.sum, 4160)
  assert.equal(bMetrics.cacheWrite.count, 0)
  for (let seq = 20; seq < 200; seq++) observe(a, message(seq))
  const bounded = request('?sessionId=a').body.stats
  assert.equal(bounded.requests, 185)
  assert.equal(bounded.trend.length, 12)
  assert.equal(bounded.trend.at(-1).request, 185)
  assert.equal(bounded.metrics.input.sum, 120)
})

test('stats are isolated to the live session and reclaimed on disposal, archive, or capacity', t => {
  const { session, observe, request, listeners } = fixture(t)
  const first = session('x')
  observe(first, message(1))
  listeners.get('session/disposed')(first)
  assert.equal(request('?sessionId=x').body.stats, null)
  const reopened = session('x')
  observe(reopened, message(3))
  observe(first, message(20))
  assert.equal(request('?sessionId=x').body.stats.requests, 1)
  listeners.get('workspace/session-archived')({ sessionId: 'x' })
  observe(reopened, message(4))
  assert.equal(request('?sessionId=x').body.stats, null)
  listeners.get('workspace/session-unarchiving')({ sessionId: 'x' })
  observe(reopened, message(5))
  for (let i = 0; i < 128; i++) observe(session('busy-' + i), message(1))
  assert.equal(request('?sessionId=x').body.stats, null)
  assert.equal(request('?sessionId=busy-127').body.stats.requests, 1)
})

test('stats count only successful paired native reads and ignore synthetic replacements', t => {
  const { session, observe, request } = fixture(t, true)
  const s = session('active')
  observe(s, message(1))
  const content = [{ type: 'text', text: 'Selected lines.' }]
  const result = (seq, callId, isError = false, step = 1) => observe(s, {
    seq, type: 'tool/result', surfaceOp: 'append', data: { turn: 3, step,
      message: { role: 'tool', source: { callId }, content, isError } },
  })
  const call = (seq, callId) => observe(s, { seq, type: 'tool/call',
    data: { turn: 3, step: 1, callId, name: 'context_staging_read' } })
  call(2, 'success')
  result(3, 'success')
  result(4, 'untracked')
  call(5, 'failed')
  result(6, 'failed', true)
  call(7, 'wrong-step')
  result(8, 'wrong-step', false, 2)
  observe(s, { seq: 9, type: 'compaction/prune', data: { shadowedRange: { start: 1, end: 2 }, shadowedTokenCount: 500 } })
  observe(s, { seq: 10, type: 'user/message', surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 },
    data: { id: 'cs-receipt-test', source: { kind: 'context-staging' }, content: [{ type: 'text', text: 'Staged.' }] } })
  const stats = request('?sessionId=active').body.stats
  assert.deepEqual(stats.readbackAdded, { count: 1, measured: 1, estimatedTokens: JSON.stringify(content).length })
  for (const key of ['compression', 'management', 'readback']) {
    assert.deepEqual(stats[key], { count: 0, estimatedTokens: 0, measured: 0 }, key)
  }
  assert.equal(Object.hasOwn(stats, 'recall'), false)
  assert.equal(stats.pendingTokens, 0)
})
