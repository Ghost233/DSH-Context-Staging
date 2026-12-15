import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'

const endpoint = '/api/context-staging/stats'

function fixture(t, enabled = false) {
  const directory = mkdtempSync(join(import.meta.dirname, '.staging-stats-'))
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
    webServer: { register(route) { routes.set(route.path, route) } },
    tokenMeter: { estimateMessage: message => JSON.stringify(message.content).length },
  }
  apply(ctx, { enabled, snapshotPath: join(directory, 'stats.sqlite') })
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

test('stats separate validated compression, receipt cleanup, readback and recall', async t => {
  const { session, observe, request, tools } = fixture(t, true)
  const s = session('active')
  const source = { role: 'tool', source: { callId: 'read-log' }, content: [{ type: 'text', text: 'raw log '.repeat(120) }] }
  const event = { seq: 1, type: 'tool/result', surfaceOp: 'append', data: { message: source } }
  Object.assign(s, {
    seq: 4, surface: { nodes: [1], contentGeneration: 0 },
    async readEvents() { return [event] },
    deriveEventMessage: value => value.data.message,
    append(inputs) {
      const start = this.seq
      this.seq += inputs.length
      this.surface.nodes = [this.seq - 1]
      this.surface.contentGeneration++
      inputs.forEach(([type, data, meta], i) => observe(this, { type, data, ...meta, seq: start + i }))
    },
  })
  observe(s, event)
  observe(s, message(2))
  const { id } = await tools.get('context_staging_stage').execute({ conclusion: 'Short outcome.' },
    { agent: { session: s }, signal: new AbortController().signal })
  function replace(seq, text, plugin) {
    const range = { start: seq - 3, end: seq - 2 }
    observe(s, { seq: seq - 1, type: 'compaction/prune', data: { shadowedRange: range, shadowedTokenCount: 500 } })
    observe(s, { seq, type: 'user/message', sourceEventSeqs: [],
      surfaceOp: { op: 'replace', startSeq: range.start, endSeq: range.end },
      data: { id: 'cs-receipt-test', role: 'user', source: { kind: plugin ? 'context-staging' : 'compact-checkpoint' },
        content: [{ type: 'text', text }] } })
  }
  replace(9, 'Staged.', true)
  replace(12, 'Evidence read: cs-one.', true)
  replace(15, 'Staged.', false)
  observe(s, { seq: 16, type: 'user/message', surfaceOp: 'append',
    data: { id: 'cs-recall-test', source: { kind: 'context-staging', recall: { usedTokens: 24 } } } })
  const directResult = [{ type: 'text', text: 'Selected lines.' }]
  function result(seq, callId, content, isError = false) {
    observe(s, { seq, type: 'tool/result', surfaceOp: 'append', data: { turn: 3, step: 1,
      message: { role: 'tool', source: { callId }, content, isError } } })
  }
  observe(s, { seq: 17, type: 'tool/call', data: { turn: 3, step: 1, callId: 'direct', name: 'context_staging_read' } })
  result(18, 'direct', directResult)
  result(19, 'untracked', directResult)
  observe(s, { seq: 20, type: 'tool/call', data: { turn: 3, step: 1, callId: 'failed', name: 'context_staging_read' } })
  result(21, 'failed', directResult, true)
  const call = { ...message(22), data: { turn: 3, step: 1,
    message: { content: [{ type: 'tool-call', name: 'run_code', id: 'outer' }] } } }
  observe(s, call)
  const blocks = await tools.get('context_staging_read').execute({ id, view: 'evidence' },
    { agent: { session: s }, callId: 'inner' })
  observe(s, { seq: 23, type: 'tool/ptc-dispatch', data: { name: 'context_staging_read',
    parentCallId: 'outer', subCallId: 'inner', content: blocks } })
  const nestedResult = [{ type: 'text', text: blocks[0].text + '\n' }]
  result(24, 'outer', nestedResult)
  const stats = request('?sessionId=active').body.stats
  assert.equal(stats.compression.count, 1)
  assert.equal(stats.compression.measured, 1)
  assert.ok(stats.compression.estimatedTokens > 0)
  assert.equal(stats.management.count, 1)
  assert.equal(stats.readback.count, 1)
  assert.deepEqual(stats.readbackAdded, { count: 2, measured: 2,
    estimatedTokens: JSON.stringify(directResult).length + JSON.stringify(nestedResult).length })
  assert.deepEqual(stats.recall, { count: 1, measured: 1, estimatedTokens: 24 })
  assert.equal(stats.metrics.input.count, 0)
})
