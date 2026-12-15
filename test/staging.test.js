import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import test from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { apply, resolveSettings } from '../index.js'

const installedDsh = process.env.DSH_INSTALL_DIR
const resolveHost = installedDsh && createRequire(join(installedDsh, 'package.json')).resolve

test('the installed DSH registry accepts every staging tool definition', { skip: !installedDsh && 'Set DSH_INSTALL_DIR to validate against an installed DSH' }, async t => {
  const { Context } = await import(resolveHost('@deepseek-ai/cordis'))
  const { ToolsService, assertObjectJsonSchema } = await import(resolveHost('@deepseek-ai/dsh-tools'))
  const ctx = new Context()
  const disposePrompt = ctx.provide('systemPrompt', { tools() {} })
  const fiber = ctx.plugin(ToolsService)
  t.after(() => { fiber.dispose(); disposePrompt() })
  await fiber
  const registry = ctx.get('tools')
  const registered = []
  apply({
    tools: { register(tool) {
      assertObjectJsonSchema(tool.parameters)
      t.after(registry.register(tool))
      registered.push(tool.name)
    } },
    effect() {},
    inject() {},
    on() {},
  }, { enabled: false })
  assert.deepEqual(registered, ['context_staging_stage', 'context_staging_phase', 'context_staging_merge', 'context_staging_review', 'context_staging_search', 'context_staging_backfill', 'context_staging_read'])
})

const original = [
  { type: 'text', text: `  unique-visible-marker\n${'original output '.repeat(40)}` },
  { type: 'text', text: 'Program completed. Output was truncated.  \n' },
]

function fixture(t, config = {}) {
  const tools = new Map()
  const listeners = new Map()
  const disposers = []
  const routes = new Map()
  const root = mkdtempSync(join(import.meta.dirname, '.staging-'))
  const sessionMap = new Map()
  const agentMap = new Map()
  const ctx = {
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    get: name => services[name],
    on(event, fn) { listeners.set(event, fn) },
    effect(fn) { disposers.push(fn()) },
    inject(names, fn) { if (names.every(name => this[name])) fn(this) },
    sessions: { get: id => sessionMap.get(id), flush: async () => true },
    agents: { get: id => agentMap.get(id) },
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
    tokenMeter: { estimateMessage: message => JSON.stringify(message.content).length },
  }
  const services = {}
  services.sessions = ctx.sessions
  const agent = { status: 'idle' }
  t.after(async () => {
    for (const dispose of disposers.reverse()) await dispose?.()
    await (await import('node:fs/promises')).rm(root, { recursive: true, force: true })
  })
  const options = { enabled: true, snapshotPath: join(root, 'snapshots.sqlite'), ...config }
  apply(ctx, options)
  const event = {
    seq: 17, type: 'tool/result', surfaceOp: 'append',
    data: { turn: 1, step: 1, message: { role: 'tool', source: { callId: 'source-call' }, content: original, isError: false } },
  }
  const session = {
    id: 'session-one',
    seq: 20,
    surface: { nodes: [event.seq], contentGeneration: 0 },
    async readEvents() { return [event] },
    deriveEventMessage: value => value.data.message,
    append(inputs) {
      assert.equal(inputs[1][0], 'tool/result')
      assert.deepEqual(inputs[1][2], { surfaceOp: { op: 'replace', startSeq: 17, endSeq: 17 }, sourceEventSeqs: [17] })
      this.surface.nodes = [21]
      this.surface.contentGeneration++
      listeners.get('session/event')(this, { seq: 21, type: 'tool/result', ...inputs[1][2], data: inputs[1][1] })
    },
  }
  sessionMap.set(session.id, session)
  agentMap.set(session.id, agent)
  const observe = value => listeners.get('session/event')?.(session, value)
  const stage = (args = {}, owner = session, signal = new AbortController().signal) => tools.get('context_staging_stage').execute(
    { conclusion: 'The fixture confirms the expected shape.', ...args },
    { agent: { session: owner }, signal },
  )
  const read = (id, owner = session, selection, view, callId, part) => tools.get('context_staging_read').execute(
    { id, selection, view, part }, { agent: { session: owner }, callId },
  )
  function seen() {
    observe(event)
    observe({ seq: 18, type: 'assistant/message', data: { turn: 2, step: 1 } })
  }
  function reopen(enabled = false, overrides = {}) {
    for (const dispose of disposers.splice(0).reverse()) dispose?.()
    tools.clear()
    listeners.clear()
    apply(ctx, { ...options, enabled, ...overrides })
  }
  const phase = args => tools.get('context_staging_phase').execute(args, {
    agent: { session }, signal: new AbortController().signal,
  })
  const preStep = (next = async () => ({ kind: 'enter', messages: [] }), selectionOrPayload = { provider: 'local', model: 'fixture' }, extra = {}) => {
    const isSelection = typeof selectionOrPayload?.provider === 'string' && typeof selectionOrPayload?.model === 'string'
    const modelSelection = isSelection ? selectionOrPayload : { provider: 'local', model: 'fixture' }
    const payload = isSelection ? extra : selectionOrPayload
    return (listeners.get('agent/pre-step') ?? ((_payload, proceed) => proceed()))({
      agent: { session }, signal: new AbortController().signal, modelSelection,
      messages: [], turn: 1, step: 1, ...payload,
    }, next)
  }
  const merge = args => tools.get('context_staging_merge').execute(args, {
    agent: { session }, signal: new AbortController().signal,
  })
  const review = (args, owner = session) => tools.get('context_staging_review').execute(args, {
    agent: { session: owner }, signal: new AbortController().signal,
  })
  const readCard = id => tools.get('context_staging_read').execute({ id, view: 'card' }, { agent: { session } })
  const search = (args = {}, owner = session, callId) => tools.get('context_staging_search').execute(args, {
    agent: { session: owner }, callId, signal: new AbortController().signal,
  })
  const backfill = (args = {}, owner = session) => tools.get('context_staging_backfill').execute(args, {
    agent: { session: owner }, signal: new AbortController().signal,
  })
  async function storage(method = 'GET', query = '', headers = {}) {
    const path = '/api/context-staging/storage'
    const route = routes.get(path)
    assert.ok(route, 'The Settings storage route is registered')
    assert.equal(route.auth, 'required')
    let body
    const res = { writeHead(status) { this.status = status }, end(text) { body = text && JSON.parse(text) } }
    await route.handler({ method, url: path + query, headers }, res)
    return { status: res.status, body }
  }
  async function cards(query = '') {
    const path = '/api/context-staging/cards'
    const route = routes.get(path)
    assert.ok(route, 'The Chat cards route is registered')
    assert.equal(route.auth, 'required')
    let body
    const res = { writeHead(status) { this.status = status }, end(text) { body = text && JSON.parse(text) } }
    await route.handler({ method: 'GET', url: path + query, headers: {} }, res)
    return { status: res.status, body }
  }
  async function evidence(query = '') {
    const path = '/api/context-staging/evidence'
    const route = routes.get(path)
    assert.ok(route, 'The Sidebar evidence route is registered')
    assert.equal(route.auth, 'required')
    let body
    const res = { writeHead(status) { this.status = status }, end(text) { body = text && JSON.parse(text) } }
    await route.handler({ method: 'GET', url: path + query, headers: {} }, res)
    return { status: res.status, body }
  }
  async function quota(method = 'GET', payload) {
    const path = '/api/context-staging/storage/quota'
    const route = routes.get(path)
    assert.ok(route, 'The Settings quota route is registered')
    assert.equal(route.auth, 'required')
    let body
    const res = { writeHead(status) { this.status = status }, end(text) { body = text && JSON.parse(text) } }
    const req = {
      method, url: path, headers: {},
      async *[Symbol.asyncIterator]() { if (payload !== undefined) yield Buffer.from(JSON.stringify(payload)) },
    }
    await route.handler(req, res)
    return { status: res.status, body }
  }
  function addSession(id, { status = 'idle', time, ownDisplay = false } = {}) {
    const extraAgent = { status }
    const extraEvent = {
      seq: 17, type: 'tool/result', surfaceOp: 'append', ...(time === undefined ? {} : { time }),
      data: { turn: 1, step: 1, message: { role: 'tool', source: { callId: 'source-call' }, content: original, isError: false } },
    }
    const projected = [{ type: 'text', text: `  projected ${original[0].text}` }, original[1]]
    const extra = {
      id, seq: 20, surface: { nodes: [17], contentGeneration: 0 },
      async readEvents() { return [extraEvent] },
      deriveEventMessage: value => ownDisplay ? { ...value.data.message, content: projected } : value.data.message,
      append(inputs) {
        this.surface.nodes = [21]
        this.surface.contentGeneration++
        listeners.get('session/event')(this, { seq: 21, type: 'tool/result', ...inputs[1][2], data: inputs[1][1] })
      },
    }
    sessionMap.set(id, extra)
    agentMap.set(id, extraAgent)
    const controller = {
      session: extra, agent: extraAgent, event: extraEvent,
      observe: value => listeners.get('session/event')(extra, value),
      stage(args = {}) { return stage(args, extra) },
      read(cardId, view) { return read(cardId, extra, undefined, view) },
      seen() {
        controller.observe(extraEvent)
        controller.observe({ seq: 18, type: 'assistant/message', data: { turn: 2, step: 1 } })
      },
    }
    return controller
  }
  return { session, agent, stage, read, readCard, review, search, backfill, seen, observe, event, reopen, phase, merge, preStep, services, storage, quota, cards, evidence, addSession, listeners, ctx, meter: ctx.tokenMeter, snapshotPath: options.snapshotPath,
    disposeSession: () => listeners.get('session/disposed')(session),
    openSession: () => listeners.get('session/created')?.(session),
    turnStopping: (turn, signal) => listeners.get('agent/turn-stopping')({ agent: { session }, turn, signal }),
  }
}


test('Chat card metadata reports summary fields and this card benefit without original evidence', async t => {
  const { session, call, result, stage, cards, log } = phaseFixture(t)
  const first = call('chat-card')
  const sourceSeq = result(first, 'chat-card')
  call('stage-chat-card')
  const staged = await stage({
    sourceSeq, title: '温度检查', task: 'temperature', carry: ['Unverified: production calibration.'],
    conclusion: 'Stable readings.\nNo outlier found.',
  })
  const report = await cards('?sessionId=' + encodeURIComponent(session.id))
  assert.equal(report.status, 200)
  const [card] = report.body.cards
  assert.equal(card.id, staged.id)
  assert.equal(card.kind, 'output')
  assert.equal(card.title, '温度检查')
  assert.equal(card.conclusion, 'Stable readings.\nNo outlier found.')
  assert.equal(card.task, 'temperature')
  assert.deepEqual(card.carry, ['Unverified: production calibration.'])
  assert.deepEqual(card.children, [])
  assert.equal(card.childCount, 0)
  assert.deepEqual(card.ranges, [{ startSeq: sourceSeq, endSeq: sourceSeq }])
  assert.deepEqual(card.entries, [{ seq: sourceSeq, type: 'tool/result' }])
  assert.ok(card.benefit.before > card.benefit.after && card.benefit.after > 0)
  assert.equal(card.benefit.saved, card.benefit.before - card.benefit.after)
  assert.equal(card.benefit.ratio, card.benefit.saved / card.benefit.before)
  assert.doesNotMatch(JSON.stringify(report.body), /original output|unique-visible-marker/)
  assert.equal((await cards('?sessionId=missing-session')).body.cards.length, 0)
  assert.equal((await cards('')).status, 400)
  assert.equal((await cards('?sessionId=' + encodeURIComponent('other-session'))).body.cards.length, 0)
  assert.ok(log.length > 0)
})

test('merged cards report child counts, aggregated ranges, and their own non-cumulative benefit', async t => {
  const { session, call, result, phase, merge, cards } = phaseFixture(t)
  const make = async name => {
    const startSeq = call(name)
    const endSeq = result(startSeq, name)
    call('submit-' + name)
    const receipt = await phase({
      action: 'submit', startSeq, endSeq, retainSeqs: [], task: 'shared', carry: ['Constraint: keep units.'],
      conclusion: name + ' settled. '.repeat(10),
    })
    assert.equal(receipt.status, 'committed')
    return { id: receipt.committed[0].id, startSeq, endSeq }
  }
  const a = await make('a')
  const b = await make('b')
  const parent = await merge({ action: 'submit', childIds: [a.id, b.id], title: '合并结论', conclusion: 'Parent settled. '.repeat(10) })
  const report = await cards('?sessionId=' + encodeURIComponent(session.id))
  const cardA = report.body.cards.find(card => card.id === a.id)
  const cardB = report.body.cards.find(card => card.id === b.id)
  const cardP = report.body.cards.find(card => card.id === parent.id)
  assert.equal(cardA.kind, 'phase')
  assert.deepEqual(cardA.ranges, [{ startSeq: a.startSeq, endSeq: a.endSeq }])
  assert.ok(cardA.benefit.saved > 0)
  assert.ok(cardB.benefit.saved > 0)
  assert.equal(cardP.kind, 'parent')
  assert.equal(cardP.title, '合并结论')
  assert.deepEqual(cardP.children, [a.id, b.id])
  assert.equal(cardP.childCount, 2)
  assert.ok(cardP.benefit.saved > 0)
  assert.ok(cardP.benefit.before !== cardA.benefit.before + cardB.benefit.before || cardP.benefit.after !== cardA.benefit.after + cardB.benefit.after)
  assert.deepEqual(cardP.ranges, [...cardA.ranges, ...cardB.ranges])
  assert.deepEqual(cardP.entries, [...cardA.entries, ...cardB.entries])
  assert.equal(cardP.carry.includes('Constraint: keep units.'), true)
})

test('card summaries survive a failed search index and disappear after cleanup', async t => {
  const { session, call, result, stage, cards, storage, snapshotPath } = phaseFixture(t)
  const first = call('first')
  const firstSeq = result(first, 'first')
  call('stage-first')
  const firstCard = await stage({ sourceSeq: firstSeq, title: 'First', conclusion: 'First card conclusion. '.repeat(20) })
  const database = new DatabaseSync(snapshotPath)
  try { database.exec('DROP TABLE card_index') } finally { database.close() }
  const second = call('second')
  const secondSeq = result(second, 'second')
  call('stage-second')
  const secondCard = await stage({ sourceSeq: secondSeq, title: 'Second', conclusion: 'Second card conclusion. '.repeat(20) })
  const report = await cards('?sessionId=' + encodeURIComponent(session.id))
  assert.equal(report.status, 200)
  assert.deepEqual(report.body.cards.map(card => card.id), [firstCard.id, secondCard.id])
  assert.deepEqual(report.body.cards.map(card => card.status), ['committed', 'committed'])
  const removed = await storage('DELETE', `?sessionId=${encodeURIComponent(session.id)}&scope=card&cardId=${encodeURIComponent(firstCard.id)}`, { 'x-context-staging-confirm': 'delete-card' })
  assert.equal(removed.status, 200)
  const remaining = await cards('?sessionId=' + encodeURIComponent(session.id))
  assert.deepEqual(remaining.body.cards.map(card => card.id), [secondCard.id])
  const cleared = await storage('DELETE', `?sessionId=${encodeURIComponent(session.id)}`, { 'x-context-staging-confirm': 'delete-session' })
  assert.equal(cleared.status, 200)
  assert.deepEqual((await cards('?sessionId=' + encodeURIComponent(session.id))).body.cards, [])
})

async function startToggleEmbeddingServer(t, vectorFor) {
  const requests = []
  const onlineRequests = []
  let online = false
  let delayMs = 0
  let active = 0
  let maxActive = 0
  const lifecycle = []
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'POST' || request.url !== '/v1/embeddings') { response.writeHead(404).end(); return }
      const parts = []
      for await (const part of request) parts.push(part)
      const body = JSON.parse(Buffer.concat(parts).toString())
      requests.push(body)
      if (!online) { response.writeHead(503).end('offline'); return }
      onlineRequests.push(body)
      active++
      maxActive = Math.max(maxActive, active)
      const trackedInputs = Array.isArray(body.input) ? body.input : [body.input]
      lifecycle.push({ type: 'start', inputs: trackedInputs })
      try {
        if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs))
        const inputs = trackedInputs
        const vectorForText = typeof vectorFor === 'function' ? vectorFor : vectorFor[body.model]
        const data = inputs.map((text, index) => ({ object: 'embedding', index, embedding: vectorForText(text, body.model) }))
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ object: 'list', model: body.model, data, usage: { prompt_tokens: 1, total_tokens: 1 } }))
      } finally {
        active--
        lifecycle.push({ type: 'end', inputs: trackedInputs })
      }
    } catch (error) {
      if (!response.headersSent) response.writeHead(500).end(String(error))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections?.(); server.close() })
  const inputs = source => source.flatMap(request => Array.isArray(request.input) ? request.input : [request.input])
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`, requests, onlineRequests, inputs,
    setOnline(value) { online = value }, setDelay(value) { delayMs = value },
    stats() { return { active, maxActive } },
    maxConcurrent(predicate = () => true) {
      let current = 0
      let maximum = 0
      for (const event of lifecycle) {
        if (!event.inputs.every(predicate)) continue
        if (event.type === 'start') { current++; maximum = Math.max(maximum, current) } else current--
      }
      return maximum
    },
  }
}

async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for the expected condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

const embeddingMapCount = (snapshotPath, sessionId) => {
  const raw = new DatabaseSync(snapshotPath)
  try {
    return Number(raw.prepare('SELECT COUNT(*) AS count FROM card_embedding_map WHERE session_id = ?').get(sessionId).count)
  } finally { raw.close() }
}

const vectorDatabase = snapshotPath => {
  const raw = new DatabaseSync(snapshotPath, { allowExtension: true })
  raw.loadExtension(createRequire(import.meta.url)('sqlite-vec').getLoadablePath())
  return raw
}

test('Settings protects plugin data while the host agent is running', async t => {
  const { session, agent, stage, seen, read, storage, reopen } = fixture(t)
  const confirmed = { 'x-context-staging-confirm': 'delete-session' }
  const query = `?sessionId=${session.id}`
  seen()
  const { id } = await stage()
  const surface = [...session.surface.nodes]
  const before = await storage()
  reopen()
  agent.status = 'running'
  assert.equal((await storage()).body.sessions[0].running, true)
  assert.deepEqual(await storage('DELETE', query, confirmed), { status: 409, body: { error: 'running' } })
  assert.equal((await storage('DELETE', `${query}&scope=evidence`, { 'x-context-staging-confirm': 'delete-evidence' })).status, 409)
  assert.deepEqual(await read(id), original)
  agent.status = 'idle'
  assert.deepEqual(await storage(), before)
  assert.equal((await storage('DELETE', query, confirmed)).status, 200)
  assert.deepEqual(session.surface.nodes, surface)
})

test('Settings reports plugin bytes for a Session reference without reading official storage', async t => {
  const { session, stage, seen, storage, reopen } = fixture(t)
  assert.deepEqual(await storage(), { status: 200, body: { totalBytes: 0, sessions: [] } })
  seen()
  await stage()
  session.readEvents = () => assert.fail('Settings must not read official history')
  const report = await storage()
  assert.equal(report.status, 200)
  const [row] = report.body.sessions
  assert.equal(row.sessionId, session.id)
  assert.equal(row.snapshotBytes, 0)
  assert.equal(row.vectorBytes, 0)
  assert.ok(row.indexBytes > 0 && row.indexBytes < Buffer.byteLength(JSON.stringify(original)))
  assert.ok(row.cardBytes > 0 && row.cardBytes < Buffer.byteLength(JSON.stringify(original)))
  assert.equal(report.body.totalBytes, row.cardBytes + row.indexBytes)
  reopen()
  assert.deepEqual(await storage(), report)
})

test('Settings backfills the usage of existing inline snapshots across reopen and deletion', async t => {
  const { session, storage, snapshotPath, reopen, read } = fixture(t)
  const legacy = JSON.stringify([{ type: 'text', text: '旧快照' }])
  const previous = new DatabaseSync(snapshotPath)
  previous.exec(`
    CREATE TABLE snapshots (
      session_id TEXT NOT NULL, id TEXT NOT NULL, source_seq INTEGER NOT NULL,
      content TEXT NOT NULL, card TEXT NOT NULL, PRIMARY KEY (session_id, id)
    ) STRICT;
  `)
  previous.prepare('INSERT INTO snapshots VALUES (?, ?, ?, ?, ?)').run(session.id, 'legacy', 17, legacy, '旧卡片')
  previous.prepare('INSERT INTO snapshots VALUES (?, ?, ?, ?, ?)').run('other-old-session', 'legacy', 17, legacy, '旧卡片')
  previous.close()
  const expected = { sessionId: session.id, cardBytes: 9, snapshotBytes: Buffer.byteLength(legacy), indexBytes: 0, vectorBytes: 0 }
  const single = await storage('DELETE', '?sessionId=other-old-session&scope=card&cardId=legacy', { 'x-context-staging-confirm': 'delete-card' })
  assert.equal(single.status, 200)
  assert.deepEqual((await storage()).body, { totalBytes: expected.cardBytes + expected.snapshotBytes, sessions: [expected] })
  reopen()
  assert.deepEqual((await storage()).body.sessions, [expected])
  assert.deepEqual(await read('legacy'), JSON.parse(legacy))
  const released = await storage('DELETE', `?sessionId=${session.id}&scope=evidence`, { 'x-context-staging-confirm': 'delete-evidence' })
  assert.equal(released.status, 200)
  assert.equal(released.body.sessions[0].snapshotBytes, 0)
  assert.deepEqual(await read('legacy', session, undefined, 'card'), [{ type: 'text', text: '旧卡片' }])
  await assert.rejects(read('legacy'), /original display snapshot is missing/i)
  const deleted = await storage('DELETE', `?sessionId=${session.id}`, { 'x-context-staging-confirm': 'delete-session' })
  assert.deepEqual(deleted, { status: 200, body: { totalBytes: 0, sessions: [] } })
})

test('closing or archiving a session invalidates its in-flight staging without saving the output', async t => {
  const { session, stage, seen, storage, listeners } = fixture(t)
  const read = session.readEvents
  for (const release of [
    () => listeners.get('workspace/session-archived')({ sessionId: session.id }),
    () => listeners.get('session/disposed')(session),
  ]) {
    seen()
    session.readEvents = async (...args) => {
      release()
      return read(...args)
    }
    await assert.rejects(stage(), /session state was released/)
    assert.deepEqual((await storage()).body, { totalBytes: 0, sessions: [] })
  }
})


test('a read result is replaced in position and its exact text can be read by ID', async t => {
  const { session, stage, read, seen, reopen } = fixture(t)
  let replacement
  const append = session.append.bind(session)
  session.append = inputs => { replacement = inputs[1][1].message; return append(inputs) }
  seen()
  const { id } = await stage()
  assert.equal(replacement.source.callId, 'source-call')
  assert.match(replacement.content[0].text, /The fixture confirms the expected shape/)
  assert.doesNotMatch(replacement.content[0].text, /unique-visible-marker/)
  assert.deepEqual(await read(id), original)
  await assert.rejects(read(id, { ...session, id: 'other-session' }), /not found/i)
  await assert.rejects(stage(), /current|eligible/i)
  reopen()
  assert.deepEqual(await read(id), original)
  await assert.rejects(stage(), /disabled/i)
})

test('a tool result remains live until a subsequent assistant message is committed', async t => {
  const { session, stage, observe, event } = fixture(t)
  observe(event)
  observe({ seq: 18, type: 'assistant/message', data: { interrupted: true } })
  await assert.rejects(stage(), /eligible/i)
  assert.deepEqual(session.surface.nodes, [event.seq])
})

test('queued input cancels an in-flight single output without clearing the candidate', async t => {
  const { session, stage, read, seen, observe, event } = fixture(t)
  seen()
  const pending = stage()
  observe({ seq: 20, type: 'agent/inbox/spliced', data: { inserted: [{ role: 'user' }] } })
  await assert.rejects(pending, /user message arrived/i)
  assert.deepEqual(session.surface.nodes, [event.seq])
  const { id } = await stage()
  assert.deepEqual(await read(id), original)
  await assert.rejects(stage(), /eligible/i)
})

test('stop, plugin reload and session disposal preserve the completed single snapshot', async t => {
  for (const scenario of ['stop', 'reload', 'dispose']) {
    const { session, stage, read, seen, reopen, disposeSession, meter, event } = fixture(t)
    const controller = new AbortController()
    const estimate = meter.estimateMessage
    meter.estimateMessage = message => {
      meter.estimateMessage = estimate
      queueMicrotask(scenario === 'stop' ? () => controller.abort() : scenario === 'reload' ? () => reopen(true) : disposeSession)
      return estimate(message)
    }
    seen()
    let savedId
    await assert.rejects(stage({}, session, controller.signal), error => {
      savedId = error.message.match(/Saved output (cs-[a-f0-9-]+)/)?.[1]
      return Boolean(savedId) && /stopped|no longer active/.test(error.message)
    }, scenario)
    assert.deepEqual(session.surface.nodes, [event.seq], scenario)
    assert.deepEqual(await read(savedId), original, scenario)
    if (scenario === 'stop') assert.equal((await stage()).id, savedId)
    else await assert.rejects(stage(), /eligible/i)
  }
})

test('a storage error keeps the original tool result on the request surface', async t => {
  const { session, stage, seen, event } = fixture(t, { snapshotPath: import.meta.dirname })
  seen()
  await assert.rejects(stage(), /could not save the snapshot/i)
  assert.deepEqual(session.surface.nodes, [event.seq])
})

test('a rejected replacement leaves its source live and can be retried', async t => {
  const { session, stage, read, seen, event } = fixture(t)
  seen()
  const append = session.append
  session.append = () => { throw new Error('rejected replacement') }
  await assert.rejects(stage(), /rejected replacement/i)
  assert.deepEqual(session.surface.nodes, [event.seq])
  session.append = append
  const { id } = await stage()
  assert.deepEqual(await read(id), original)
})

test('raw-equivalent output reads its exact Session event and rejects an altered reference', async t => {
  const { session, stage, read, seen, event, reopen } = fixture(t)
  seen()
  const { id } = await stage()
  reopen()
  let calls = 0
  session.readEvents = async (start, end) => {
    assert.equal(start, event.seq)
    assert.equal(end, event.seq + 1)
    calls++
    return [event]
  }
  assert.deepEqual(await read(id), original)
  assert.equal(calls, 1)
  session.readEvents = async () => [{ ...event, data: { message: { ...event.data.message, content: [{ type: 'text', text: 'different content' }] } } }]
  await assert.rejects(read(id), /original session output is unavailable/i)
})

test('a canceled retry must revalidate its saved Session reference', async t => {
  const { session, stage, readCard, seen, event, meter } = fixture(t)
  seen()
  const controller = new AbortController()
  const estimate = meter.estimateMessage
  meter.estimateMessage = message => {
    queueMicrotask(() => controller.abort())
    return estimate(message)
  }
  let id
  await assert.rejects(stage({}, session, controller.signal), error => {
    id = error.message.match(/Saved output (cs-[a-f0-9-]+)/)?.[1]
    return Boolean(id) && /stopped/.test(error.message)
  })
  meter.estimateMessage = estimate
  let reads = 0
  session.readEvents = async () => ++reads === 1 ? [event] : [{
    ...event, data: { message: { ...event.data.message, content: [{ type: 'text', text: 'different stored content' }] } },
  }]
  await assert.rejects(stage(), /no longer recoverable/)
  assert.deepEqual(session.surface.nodes, [event.seq])
  assert.match((await readCard(id))[1].text, /not submitted/)
})

test('a projection that differs from its raw event is preserved as the displayed blocks', async t => {
  const { session, stage, read, seen, event, reopen } = fixture(t)
  const displayed = [{ type: 'text', text: `  ${'projected only '.repeat(50)}\n ` }, original[1]]
  session.deriveEventMessage = () => ({ ...event.data.message, content: displayed })
  seen()
  const { id } = await stage()
  reopen()
  session.readEvents = async () => { throw new Error('A projected snapshot needs no event lookup') }
  assert.deepEqual(await read(id), displayed)
})

test('releasing display evidence keeps cards and verified Session references across reopen', async t => {
  const { session, stage, call, result, storage, read, reopen } = phaseFixture(t)
  const raw = [{ type: 'text', text: 'Official raw result '.repeat(60) }]
  const display = [{ type: 'text', text: 'Earlier displayed projection '.repeat(60) }]
  const derive = session.deriveEventMessage
  const create = (name, content) => {
    const seq = result(call(name), name, false, content)
    call('after-' + name)
    return stage({ sourceSeq: seq })
  }
  const reference = await create('reference', raw)
  session.deriveEventMessage = value => value.data.message?.source?.callId === 'reference' ? derive(value) : { ...derive(value), content: display }
  const owned = await create('owned', raw)
  const card = await read(owned.id, session, undefined, 'card')
  const before = [...session.surface.nodes]
  const query = `?sessionId=${session.id}&scope=evidence`
  const confirmed = { 'x-context-staging-confirm': 'delete-evidence' }
  assert.equal((await storage('DELETE', query, confirmed)).status, 200)
  assert.equal((await storage()).body.sessions[0].snapshotBytes, 0)
  assert.deepEqual(session.surface.nodes, before)
  const newCard = await create('same-projection', raw)
  reopen()
  assert.deepEqual(await read(owned.id, session, undefined, 'card'), card)
  const readEvents = session.readEvents
  session.readEvents = () => assert.fail('A released display snapshot must not fall back to a Session read')
  await assert.rejects(read(owned.id), /original display snapshot is missing/i)
  await assert.rejects(read(owned.id, session, { block: 1 }), /original display snapshot is missing/i)
  session.readEvents = readEvents
  assert.deepEqual(await read(reference.id), raw)
  assert.deepEqual(await read(newCard.id), display)
})

function phaseFixture(t, config = { batchMinTokens: 1, batchMaxTokens: 1 }, contextWindow = 40_000) {
  const base = fixture(t, config)
  const { session, observe } = base
  session.requestContext = () => ({ contextWindow })
  const log = []
  session.seq = 0
  session.surface.nodes = []
  session.surface.contentGeneration = 0
  session.readEvents = async (first, end) => log.slice(first, end)
  session.deriveEventMessage = event => event.data.message ?? event.data
  function append(type, data, meta = { surfaceOp: 'append' }) {
    const event = { seq: session.seq++, time: Date.now(), type, data, ...meta }
    log.push(event)
    if (meta.surfaceOp === 'append') session.surface.nodes.push(event.seq)
    else if (meta.surfaceOp?.op === 'replace') {
      const { startSeq, endSeq } = meta.surfaceOp
      const start = session.surface.nodes.indexOf(startSeq)
      const end = session.surface.nodes.indexOf(endSeq)
      assert(start >= 0 && end >= start)
      session.surface.nodes.splice(start, end - start + 1, event.seq)
      session.surface.contentGeneration++
    }
    observe(event)
    return event.seq
  }
  session.append = inputs => inputs.map(([type, data, meta]) => append(type, data, meta ?? {}))
  function call(...ids) {
    return append('assistant/message', { turn: 1, step: session.seq, message: {
      role: 'assistant', content: ids.map(id => ({ type: 'tool-call', id, name: 'run_code', arguments: `CODE-${id}` })),
    } })
  }
  function result(startSeq, callId, isError = false, content = original) {
    return append('tool/result', { turn: 1, step: startSeq, message: {
      role: 'tool', source: { callId }, toolCallId: callId, isError, content,
    } })
  }
  return { ...base, append, call, result, log }
}

test('reopen distinguishes a saved but untouched output from a durable replacement and an unknown outcome', async t => {
  for (const outcome of ['unsubmitted', 'committed', 'unknown']) {
    const { session, stage, read, readCard, cards, call, result, append, log, reopen, openSession, observe, preStep, services } = phaseFixture(t)
    const source = result(call('crash-source'), 'crash-source')
    const displayed = [{ type: 'text', text: 'Visible preview with an expired opaque Spill locator. '.repeat(40) }]
    const derive = session.deriveEventMessage
    if (outcome === 'unknown') session.deriveEventMessage = event => event.seq === source
      ? { ...derive(event), content: displayed } : derive(event)
    append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'I read the source.' }] } })
    const first = session.seq
    const appendBatch = session.append
    let id
    session.append = inputs => {
      id = inputs[1][1].message.content[0].text.split('\n')[0].split(' ').at(-1)
      if (outcome === 'unsubmitted') throw new Error('Interrupted before append')
      return appendBatch(inputs)
    }
    services.sessions.flush = async () => false
    if (outcome === 'unsubmitted') await assert.rejects(stage(), /Interrupted before append/)
    else await stage()
    reopen(true)
    const reads = []
    session.readEvents = async (start, end) => {
      reads.push([start, end])
      assert.equal(end, start + 1)
      return outcome === 'unknown' && start === first + 1 ? [] : log.slice(start, end)
    }
    session.append = () => assert.fail('Recovery must never append or replay work')
    await openSession()
    if (outcome === 'unknown') {
      observe({ seq: session.seq, type: 'turn/start', data: { turn: 7 } })
      const enter = async () => ({ kind: 'enter', messages: [] })
      const decision = await preStep(enter)
      const notices = decision.messages.filter(message => String(message.content?.[0]?.text).includes('retained evidence after reopening'))
      assert.equal(notices.length, 1)
      assert.match(notices[0].content[0].text, /outcome unknown/)
      const repeated = await preStep(enter)
      assert.equal(repeated.messages.filter(message => String(message.content?.[0]?.text).includes('retained evidence after reopening')).length, 0)
    }
    const card = await readCard(id)
    assert.deepEqual(reads, outcome === 'unsubmitted' ? [] : [[first + 1, first + 2]])
    if (outcome === 'committed') assert.equal(card.length, 1)
    else assert.match(card[1]?.text ?? '', outcome === 'unknown' ? /unknown/i : /not submitted/i)
    assert.deepEqual(await read(id), outcome === 'unknown' ? displayed : original)
    assert.deepEqual(reads.at(-1), outcome === 'unknown' ? [first + 1, first + 2] : [source, source + 1])
    assert.equal(session.surface.nodes.includes(source), outcome === 'unsubmitted')
    const summaries = await cards('?sessionId=' + encodeURIComponent(session.id))
    assert.equal(summaries.status, 200)
    assert.equal(summaries.body.cards.length, 1)
    assert.equal(summaries.body.cards[0].id, id)
    assert.equal(summaries.body.cards[0].status, outcome === 'committed' ? 'committed' : outcome)
  }
})

test('phase and merge replacements settle through the recovery journal after durable replay', async t => {
  const harness = phaseFixture(t)
  const { session, merge, readCard, reopen, openSession, services, snapshotPath } = harness
  services.sessions.flush = async () => false
  async function createPhase(name) {
    const startSeq = harness.call(name)
    const endSeq = harness.result(startSeq, name, false, [{ type: 'text', text: 'x'.repeat(2000) }])
    harness.call(`submit-${name}`)
    return harness.phase({ action: 'submit', startSeq, endSeq, conclusion: `Detailed phase finding for ${name}. `.repeat(8), retainSeqs: [] })
  }
  const first = await createPhase('alpha')
  assert.equal(first.status, 'committed')
  const second = await createPhase('bravo')
  assert.equal(second.status, 'committed')
  const [idA] = first.committed.map(item => item.id)
  const [idB] = second.committed.map(item => item.id)
  const parent = await merge({ action: 'submit', childIds: [idA, idB], conclusion: 'Both phase cards merged.' })
  let database = new DatabaseSync(snapshotPath, { readOnly: true })
  try {
    assert.deepEqual(database.prepare('SELECT status FROM submissions WHERE session_id = ? ORDER BY id').all(session.id).map(row => row.status), ['pending', 'pending', 'pending'])
  } finally { database.close() }
  reopen(true)
  session.append = () => assert.fail('Recovery must not replay phase or merge replacements')
  await openSession()
  database = new DatabaseSync(snapshotPath, { readOnly: true })
  try {
    assert.equal(database.prepare('SELECT count(*) AS count FROM submissions WHERE session_id = ?').get(session.id).count, 0)
  } finally { database.close() }
  assert.equal((await readCard(idA)).length, 1)
  assert.equal((await readCard(parent.id)).length, 1)
})

test('correction writes skip the recovery journal and explicit cleanup removes saved interrupted rows', async t => {
  {
    const corrected = phaseFixture(t)
    const earlier = corrected.result(corrected.call('before'), 'before')
    corrected.call('stage')
    const card = await corrected.stage({ sourceSeq: earlier, conclusion: 'Historical finding. '.repeat(20) })
    const currentSeq = corrected.result(corrected.call('current'), 'current', false, [{ type: 'text', text: 'Current changed evidence.' }])
    corrected.call('ready')
    const receipt = await corrected.review({ id: card.id, currentSeq, correction: { conclusion: 'Updated finding.', change: 'Measured value increased.' } })
    assert.equal(receipt.status, 'corrected')
    let database = new DatabaseSync(corrected.snapshotPath, { readOnly: true })
    try {
      assert.equal(database.prepare('SELECT count(*) AS count FROM submissions WHERE session_id = ?').get(corrected.session.id).count, 0)
    } finally { database.close() }
    corrected.reopen(true)
    await corrected.openSession()
    corrected.observe({ seq: corrected.session.seq, type: 'turn/start', data: { turn: 9 } })
    const decision = await corrected.preStep(async () => ({ kind: 'enter', messages: [] }))
    assert.doesNotMatch(JSON.stringify(decision), /retained evidence after reopening/)
  }
  async function interrupted(harness) {
    const source = harness.result(harness.call('source'), 'source')
    harness.call('after')
    let id
    harness.session.append = inputs => {
      id = inputs[1][1].message.content[0].text.split('\n')[0].split(' ').at(-1)
      throw new Error('Interrupted before append')
    }
    await assert.rejects(harness.stage({ sourceSeq: source }), /Interrupted before append/)
    return id
  }
  function journal(database, sessionId) {
    return {
      submissions: database.prepare('SELECT id, status FROM submissions WHERE session_id = ?').all(sessionId).map(row => ({ id: row.id, status: row.status })),
      snapshots: database.prepare('SELECT count(*) AS count FROM snapshots WHERE session_id = ?').get(sessionId).count,
    }
  }
  {
    const manual = phaseFixture(t)
    const id = await interrupted(manual)
    let database = new DatabaseSync(manual.snapshotPath, { readOnly: true })
    try {
      assert.deepEqual(journal(database, manual.session.id), { submissions: [{ id, status: 'unsubmitted' }], snapshots: 1 })
    } finally { database.close() }
    const removed = await manual.storage('DELETE', `?sessionId=${manual.session.id}&scope=card&cardId=${id}`, { 'x-context-staging-confirm': 'delete-card' })
    assert.equal(removed.status, 200)
    database = new DatabaseSync(manual.snapshotPath, { readOnly: true })
    try {
      assert.deepEqual(journal(database, manual.session.id), { submissions: [], snapshots: 0 })
    } finally { database.close() }
  }
  {
    const bulk = phaseFixture(t)
    const id = await interrupted(bulk)
    const removed = await bulk.storage('DELETE', `?sessionId=${bulk.session.id}`, { 'x-context-staging-confirm': 'delete-session' })
    assert.equal(removed.status, 200)
    const database = new DatabaseSync(bulk.snapshotPath, { readOnly: true })
    try {
      assert.deepEqual(journal(database, bulk.session.id), { submissions: [], snapshots: 0 })
    } finally { database.close() }
  }
  {
    const env = phaseFixture(t)
    const source = env.result(env.call('source'), 'source')
    env.call('after')
    env.services.sessions.flush = async () => false
    await env.stage({ sourceSeq: source })
    let database = new DatabaseSync(env.snapshotPath, { readOnly: true })
    try {
      assert.equal(database.prepare('SELECT count(*) AS count FROM submissions WHERE session_id = ?').get(env.session.id).count, 1)
    } finally { database.close() }
    env.listeners.get('workspace/session-archived')({ sessionId: env.session.id })
    const total = (await env.storage()).body.totalBytes
    assert.ok(total > 0)
    const reclaimed = await env.quota('PUT', {
      quotaBytes: Math.ceil(total / 0.96),
      stages: [{ kind: 'archived-evidence', enabled: false }, { kind: 'archived-cards', enabled: true }, { kind: 'inactive-evidence', enabled: false }],
    })
    assert.equal(reclaimed.status, 200)
    assert(reclaimed.body.lastReclaim.actions.some(action => action.kind === 'archived-cards'))
    database = new DatabaseSync(env.snapshotPath, { readOnly: true })
    try {
      assert.deepEqual(journal(database, env.session.id), { submissions: [], snapshots: 0 })
    } finally { database.close() }
  }
})

test('an explicit reread of identical displayed evidence reuses the historical card', async t => {
  const { stage, result, call, review, readCard, log, session } = phaseFixture(t)
  const earlier = result(call('before'), 'before')
  call('stage')
  const { id } = await stage({ sourceSeq: earlier })
  const card = await readCard(id)
  const currentSeq = result(call('same'), 'same')
  call('review')
  const readEvents = session.readEvents
  session.readEvents = (start, end) => {
    assert.equal(end, start + 1)
    assert.ok([earlier, currentSeq].includes(start))
    return readEvents(start, end)
  }
  const before = log.length
  const receipt = await review({ id, currentSeq })
  assert.equal(receipt.status, 'unchanged')
  assert.equal(receipt.id, id)
  assert.equal(log.length, before)
  assert.deepEqual(await readCard(id), card)
})

test('changed or unverified evidence leaves history intact until explicit correction', async t => {
  const { stage, result, call, review, read, readCard, reopen, merge, append, session, log } = phaseFixture(t)
  const earlier = result(call('before'), 'before')
  call('stage')
  const { id } = await stage({ sourceSeq: earlier, conclusion: 'Historical finding. '.repeat(20) })
  const second = result(call('second'), 'second')
  call('stage-again')
  const sibling = await stage({ sourceSeq: second, conclusion: 'Sibling finding. '.repeat(20) })
  const parent = await merge({ action: 'submit', childIds: [id, sibling.id], conclusion: 'Parent conclusion.' })
  const historicalCard = await readCard(id)
  const parentCard = await readCard(parent.id)
  const changed = [{ type: 'text', text: 'Current evidence.' }]
  const currentSeq = result(call('current'), 'current', false, changed)
  const correction = { conclusion: 'Updated finding.', change: 'The measured value increased.' }
  assert.equal((await review({ id, currentSeq, correction })).status, 'unverified')
  call('ready')
  assert.equal((await review({ id })).status, 'unverified')
  assert.equal((await review({ id, currentSeq })).status, 'changed')
  assert.deepEqual(await readCard(id), historicalCard)
  await assert.rejects(review({ id, currentSeq, correction }, { ...session, id: 'another-session' }), /not found/i)
  const confirmed = await review({ id, currentSeq, correction })
  assert.equal(confirmed.status, 'corrected')
  assert.equal((await review({ id, currentSeq, correction })).correctionId, confirmed.correctionId)
  const beforeReference = log.length
  append('user/message', { role: 'user', content: [{ type: 'text', text: `See card ${id}` }] })
  assert.equal(log.length, beforeReference + 1)
  reopen()
  const historical = await readCard(id)
  assert.deepEqual(historical.slice(0, 1), historicalCard)
  assert.equal(historical.length, 2)
  assert.ok(historical[1].text.includes(confirmed.correctionId))
  assert.deepEqual((await read(id)).slice(0, original.length), original)
  const correctionCard = (await readCard(confirmed.correctionId))[0].text
  assert.ok(correctionCard.includes(id))
  assert.ok(correctionCard.includes(correction.conclusion))
  assert.ok(correctionCard.includes(correction.change))
  assert.deepEqual(await read(confirmed.correctionId), changed)
  assert.deepEqual(await readCard(parent.id), parentCard)
})

test('changing only an official-style temporary locator leaves the displayed evidence unchanged', async t => {
  const { stage, result, call, review, read } = phaseFixture(t)
  const preview = locator => [{ type: 'text', text: `${original[0].text}\n\n(Omitted 400 bytes. Full formatted result stored at: ${locator}. Use read to inspect it.)` }]
  const before = preview('opaque-before')
  const first = result(call('before'), 'before', false, before)
  call('stage')
  const { id } = await stage({ sourceSeq: first })
  const currentSeq = result(call('current'), 'current', false, preview('opaque-current'))
  call('review')
  const receipt = await review({ id, currentSeq })
  assert.equal(receipt.status, 'unchanged')
  assert.match(receipt.message, /temporary content was not verified/i)
  assert.deepEqual(await read(id), before)
})

test('a confirmed correction shares deduplicated evidence, meters its card and keeps historical and parent cards intact', async t => {
  const { session, call, result, stage, merge, review, read, readCard, storage, reopen } = phaseFixture(t)
  const derive = session.deriveEventMessage
  const projections = new Map()
  session.deriveEventMessage = event => projections.has(event.seq)
    ? { ...event.data.message, content: projections.get(event.seq) }
    : derive(event)
  const beforeDisplay = [{ type: 'text', text: 'Historical displayed value: 98. '.repeat(40) }]
  const changedDisplay = [{ type: 'text', text: 'Current displayed value: 103. '.repeat(40) }]
  const aSeq = result(call('historical'), 'historical', false, [{ type: 'text', text: 'raw historical' }])
  projections.set(aSeq, beforeDisplay)
  call('stage-a')
  const a = await stage({ sourceSeq: aSeq, task: 'temperature', conclusion: 'Temperature was stable at 98. '.repeat(8) })
  const bSeq = result(call('witness'), 'witness', false, [{ type: 'text', text: 'raw witness' }])
  projections.set(bSeq, changedDisplay)
  call('stage-b')
  const b = await stage({ sourceSeq: bSeq, task: 'temperature', conclusion: 'Witness observed 103. '.repeat(8) })
  const parent = await merge({ action: 'submit', childIds: [a.id, b.id], conclusion: 'Parent conclusion stays fixed.' })
  const parentCard = await readCard(parent.id)
  const historicalCard = await readCard(a.id)
  const before = (await storage()).body.sessions[0]
  const currentSeq = result(call('current'), 'current', false, [{ type: 'text', text: 'raw current' }])
  projections.set(currentSeq, changedDisplay)
  call('ready')
  assert.equal((await review({ id: a.id, currentSeq })).status, 'changed')
  const correction = { conclusion: 'Temperature increased to 103.', change: 'Current measurement reports 103.' }
  const confirmed = await review({ id: a.id, currentSeq, correction })
  assert.equal(confirmed.status, 'corrected')
  const after = (await storage()).body.sessions[0]
  assert.equal(after.snapshotBytes, before.snapshotBytes, 'correction reused the existing display body')
  assert.ok(after.cardBytes > before.cardBytes, 'correction card is metered')
  assert.equal((await review({ id: a.id, currentSeq, correction })).correctionId, confirmed.correctionId)
  assert.deepEqual((await storage()).body.sessions[0], after, 'repeated confirmation writes nothing')
  const historical = await readCard(a.id)
  assert.deepEqual(historical.slice(0, 1), historicalCard)
  assert.equal(historical.length, 2)
  assert.ok(historical[1].text.includes(confirmed.correctionId))
  const evidence = await read(a.id)
  assert.deepEqual(evidence.slice(0, beforeDisplay.length), beforeDisplay)
  assert.ok(evidence.at(-1).text.includes(confirmed.correctionId))
  assert.deepEqual(await readCard(parent.id), parentCard)
  const correctionCard = (await readCard(confirmed.correctionId))[0].text
  assert.ok(correctionCard.includes(a.id) && correctionCard.includes(correction.conclusion) && correctionCard.includes(correction.change))
  assert.deepEqual(await read(confirmed.correctionId), changedDisplay)
  reopen()
  assert.deepEqual(await read(confirmed.correctionId), changedDisplay)
  assert.equal((await readCard(a.id)).length, 2)
})

test('a confirmed correction respects storage pause and missing evidence stays unverified', async t => {
  const { session, call, result, stage, review, read, readCard, storage, quota, reopen } = phaseFixture(t)
  const derive = session.deriveEventMessage
  const projections = new Map()
  session.deriveEventMessage = event => projections.has(event.seq)
    ? { ...event.data.message, content: projections.get(event.seq) }
    : derive(event)
  const beforeDisplay = [{ type: 'text', text: 'Historical projection: 98. '.repeat(40) }]
  const changedDisplay = [{ type: 'text', text: 'Current projection: 103. '.repeat(40) }]
  const aSeq = result(call('historical'), 'historical', false, [{ type: 'text', text: 'raw historical' }])
  projections.set(aSeq, beforeDisplay)
  call('stage')
  const a = await stage({ sourceSeq: aSeq, conclusion: 'The value was stable at 98. '.repeat(8) })
  const currentSeq = result(call('current'), 'current', false, [{ type: 'text', text: 'raw current' }])
  projections.set(currentSeq, changedDisplay)
  call('ready')
  const correction = { conclusion: 'The value increased to 103.', change: 'The current projection reports 103.' }
  const confirmed = await review({ id: a.id, currentSeq, correction })
  assert.equal(confirmed.status, 'corrected')
  const total = (await storage()).body.totalBytes
  const stagesOff = defaultReclaimStages.map(stage => ({ ...stage, enabled: false }))
  const paused = await quota('PUT', { quotaBytes: Math.ceil(total / 1.2), stages: stagesOff })
  assert.equal(paused.status, 200)
  assert.equal(paused.body.paused, true)
  const snapshot = await storage()
  const cardBefore = await readCard(a.id)
  assert.equal(cardBefore.length, 2)
  await assert.rejects(review({ id: a.id, currentSeq, correction: { conclusion: 'A later revision.', change: 'Another confirmed change.' } }), /paused/i)
  assert.deepEqual((await storage()).body, snapshot.body)
  assert.deepEqual(await readCard(a.id), cardBefore)
  assert.equal((await review({ id: a.id, currentSeq })).status, 'changed')
  const grown = await quota('PUT', { quotaBytes: total * 4 })
  assert.equal(grown.body.paused, false)
  const revised = await review({ id: a.id, currentSeq, correction: { conclusion: 'The value increased to 104.', change: 'A repeated reading confirmed the rise.' } })
  assert.equal(revised.status, 'corrected')
  assert.notEqual(revised.correctionId, confirmed.correctionId)
  const updated = await readCard(a.id)
  assert.deepEqual(updated.slice(0, 1), cardBefore.slice(0, 1))
  assert.ok(updated[1].text.includes(revised.correctionId))
  reopen()
  const release = { 'x-context-staging-confirm': 'delete-evidence' }
  assert.equal((await storage('DELETE', '?sessionId=' + session.id + '&scope=evidence', release)).status, 200)
  assert.equal((await storage()).body.sessions[0].snapshotBytes, 0)
  const retained = await readCard(a.id)
  assert.deepEqual(retained.slice(0, 1), cardBefore.slice(0, 1))
  assert.ok(retained[1].text.includes(revised.correctionId))
  await assert.rejects(read(a.id), /original display snapshot is missing/i)
  const bytes = (await storage()).body
  assert.equal((await review({ id: a.id, currentSeq })).status, 'unverified')
  await assert.rejects(review({ id: a.id, currentSeq, correction }), /Context staging is disabled/i)
  assert.deepEqual((await storage()).body, bytes)
  reopen(true)
  const freshSeq = result(call('fresh'), 'fresh', false, [{ type: 'text', text: 'raw fresh' }])
  projections.set(freshSeq, changedDisplay)
  call('fresh-ready')
  const missing = await review({ id: a.id, currentSeq: freshSeq, correction })
  assert.equal(missing.status, 'unverified')
  assert.match(missing.message, /historical conclusion is unchanged/i)
  assert.deepEqual((await storage()).body, bytes)
  assert.match((await readCard(revised.correctionId))[0].text, /The value increased to 104/)
  await assert.rejects(read(revised.correctionId), /original display snapshot is missing/i)
})

test('manual cleanup removes correction links and releases shared evidence safely', async t => {
  const { session, call, result, stage, review, read, readCard, storage, snapshotPath } = phaseFixture(t)
  const derive = session.deriveEventMessage
  const projections = new Map()
  session.deriveEventMessage = event => projections.has(event.seq)
    ? { ...event.data.message, content: projections.get(event.seq) }
    : derive(event)
  const beforeDisplay = [{ type: 'text', text: 'Historical owned projection. '.repeat(40) }]
  const changedDisplay = [{ type: 'text', text: 'Shared changed projection. '.repeat(40) }]
  const aSeq = result(call('historical'), 'historical', false, [{ type: 'text', text: 'raw historical' }])
  projections.set(aSeq, beforeDisplay)
  call('stage-a')
  const a = await stage({ sourceSeq: aSeq, conclusion: 'Historical conclusion. '.repeat(8) })
  const bSeq = result(call('witness'), 'witness', false, [{ type: 'text', text: 'raw witness' }])
  projections.set(bSeq, changedDisplay)
  call('stage-b')
  const b = await stage({ sourceSeq: bSeq, conclusion: 'Witness conclusion. '.repeat(8) })
  const currentSeq = result(call('current'), 'current', false, [{ type: 'text', text: 'raw current' }])
  projections.set(currentSeq, changedDisplay)
  call('ready')
  const confirmed = await review({ id: a.id, currentSeq, correction: { conclusion: 'Updated conclusion.', change: 'The current projection differs.' } })
  assert.equal(confirmed.status, 'corrected')
  const historicalCard = (await readCard(a.id))[0]
  const beforeDelete = (await storage()).body.sessions[0]
  const remove = id => storage('DELETE', '?sessionId=' + session.id + '&scope=card&cardId=' + id, { 'x-context-staging-confirm': 'delete-card' })
  assert.equal((await remove(b.id)).status, 200)
  assert.equal((await storage()).body.sessions[0].snapshotBytes, beforeDelete.snapshotBytes, 'shared body stays with the correction card')
  assert.deepEqual(await read(confirmed.correctionId), changedDisplay)
  assert.equal((await readCard(a.id)).length, 2)
  assert.equal((await remove(confirmed.correctionId)).status, 200)
  const afterDelete = (await storage()).body.sessions[0]
  assert.equal(afterDelete.snapshotBytes, beforeDelete.snapshotBytes - Buffer.byteLength(JSON.stringify(changedDisplay)))
  assert.deepEqual(await readCard(a.id), [historicalCard])
  assert.deepEqual(await read(a.id), beforeDisplay)
  const confirmedDelete = { 'x-context-staging-confirm': 'delete-session' }
  assert.equal((await storage('DELETE', '?sessionId=' + session.id, confirmedDelete)).status, 200)
  await assert.rejects(read(a.id), /historical card may have been deleted/i)
  const database = new DatabaseSync(snapshotPath)
  const remaining = database.prepare('SELECT count(*) AS count FROM corrections').get().count
  database.close()
  assert.equal(remaining, 0)
})

test('independent cards share only identical owned display evidence in the same session', async t => {
  const text = '原文\r\n' + 'synthetic evidence '.repeat(8192)
  const body = suffix => [{ type: 'text', text: text + suffix }, { type: 'text', text: '(Full formatted result stored at: not-a-path)' }]
  const displayed = body(' original')
  const changed = body(' revised')
  function setup(harness) {
    const { session, call, result } = harness
    const project = new Map()
    session.deriveEventMessage = event => {
      const message = event.data.message ?? event.data
      return project.has(event.seq) ? { ...message, content: project.get(event.seq) } : message
    }
    return (name, content) => {
      const first = call(name)
      const seq = result(first, name, false, content ? original : displayed)
      if (content) project.set(seq, content)
      call(`after-${name}`)
      return { first, seq }
    }
  }

  const harness = phaseFixture(t)
  const { session, stage, phase, read, reopen, snapshotPath, storage, listeners } = harness
  const source = setup(harness)
  const a = source('first', displayed)
  const first = await stage({ sourceSeq: a.seq, task: 'A', conclusion: 'First finding.' })
  const firstSize = statSync(snapshotPath).size
  const single = (await storage()).body.sessions[0]
  assert.equal(single.snapshotBytes, Buffer.byteLength(JSON.stringify(displayed)))
  const b = source('second', displayed)
  const second = await phase({ action: 'submit', startSeq: b.first, endSeq: b.seq, retainSeqs: [], task: 'B', conclusion: 'Second finding.' })
  assert.equal(second.status, 'committed')
  const secondId = second.committed[0].id
  const duplicateSize = statSync(snapshotPath).size
  assert(duplicateSize - firstSize < 16_384, `Duplicate body added ${duplicateSize - firstSize} bytes`)
  assert.equal((await storage()).body.sessions[0].snapshotBytes, single.snapshotBytes)
  assert.ok((await storage()).body.sessions[0].cardBytes > single.cardBytes)

  const c = source('changed', changed)
  const third = await stage({ sourceSeq: c.seq, task: 'C', conclusion: 'Revised finding.' })
  const changedSize = statSync(snapshotPath).size
  assert(changedSize - duplicateSize > 100_000)

  const native = source('native-reference')
  const fourth = await stage({ sourceSeq: native.seq, task: 'D', conclusion: 'Reference finding.' })
  assert(statSync(snapshotPath).size - changedSize < 16_384)
  assert.equal(new Set([first.id, secondId, third.id, fourth.id]).size, 4)
  reopen()
  assert.deepEqual(await read(first.id), displayed)
  const evidence = await read(secondId)
  assert.deepEqual(evidence.slice(-3), [{ type: 'text', text: `Session event ${b.seq} (tool/result)` }, ...displayed])
  assert.deepEqual(await read(third.id), changed)
  assert.deepEqual(await read(fourth.id), displayed)
  const readEvents = session.readEvents
  session.readEvents = (start, end) => start === native.seq ? [] : readEvents(start, end)
  await assert.rejects(read(fourth.id), /original Session output is unavailable/)
  assert.deepEqual(await read(first.id), displayed)
  for (const [id, seq, finding] of [[first.id, a.seq, 'First finding.'], [secondId, b.seq, 'Second finding.']]) {
    const blocks = await read(id, session, { sourceSeq: seq, block: 1, startLine: 1, endLine: 1 })
    assert.match(blocks[1].text, new RegExp(`Session event ${seq},`))
    assert.equal(blocks[2].text, '原文\r\n')
    assert((await read(id, session, undefined, 'card'))[0].text.includes(finding))
  }

  const other = phaseFixture(t, { snapshotPath })
  other.session.id = 'another-session'
  for (const id of [first.id, secondId, third.id, fourth.id]) await assert.rejects(other.read(id), /not found/i)
  const beforeOther = statSync(snapshotPath).size
  const another = setup(other)('other', displayed)
  const fifth = await other.stage({ sourceSeq: another.seq, task: 'E', conclusion: 'Other session finding.' })
  assert(statSync(snapshotPath).size - beforeOther > 100_000)
  assert.deepEqual(await other.read(fifth.id), displayed)
  await assert.rejects(read(fifth.id), /not found/i)
  const before = (await storage()).body
  const owner = before.sessions.find(row => row.sessionId === session.id)
  assert.equal(owner.snapshotBytes, single.snapshotBytes + Buffer.byteLength(JSON.stringify(changed)))
  listeners.get('workspace/session-archived')?.({ sessionId: session.id })
  listeners.get('session/disposed')?.(session)
  assert.deepEqual((await storage()).body, before)
  assert.deepEqual(await read(first.id), displayed)
  const query = `?sessionId=${session.id}`
  assert.equal((await storage('DELETE', query)).status, 400)
  assert.deepEqual((await storage()).body, before)
  const confirmed = { 'x-context-staging-confirm': 'delete-session' }
  assert.equal((await storage('DELETE', query, confirmed)).status, 200)
  const after = (await storage()).body
  assert.deepEqual(after.sessions, before.sessions.filter(row => row.sessionId === other.session.id))
  assert.equal(before.totalBytes - after.totalBytes, owner.cardBytes + owner.snapshotBytes + owner.indexBytes)
  assert.deepEqual(await storage('DELETE', query, confirmed), { status: 200, body: after })
  await assert.rejects(read(first.id), /not found/i)
  assert.deepEqual(await other.read(fifth.id), displayed)
  t.diagnostic(JSON.stringify({
    displayedBytes: Buffer.byteLength(JSON.stringify(displayed)),
    duplicateCardBytes: duplicateSize - firstSize,
    changedBodyAndCardBytes: changedSize - duplicateSize,
    otherSessionBodyAndCardBytes: statSync(snapshotPath).size - beforeOther,
  }))
})

async function projectHostMessages(session, log) {
  const { adoptSessionEvent, buildSessionHeader } = await import(resolveHost('@deepseek-ai/dsh-session'))
  const { Session } = await import(resolveHost('@deepseek-ai/dsh-session-store'))
  const { ArraySessionData } = await import(resolveHost('@deepseek-ai/dsh-session-data'))
  const { projectToolUpdates } = await import(resolveHost('@deepseek-ai/dsh-llm'))
  const { releasedV4SessionFormatCodec } = await import(resolveHost('@deepseek-ai/dsh-session-format-v3-to-v4'))
  for (const event of log.filter(event => event.data.source?.kind === 'context-staging')) {
    releasedV4SessionFormatCodec.encodeEvent(adoptSessionEvent(event))
  }
  const data = new ArraySessionData({ header: buildSessionHeader(session.id), inheritedEventCount: 0, events: [] })
  const hostSession = Session.fromData(data, { mode: 'create' })
  hostSession.append(log.map(({ type, data, surfaceOp, sourceEventSeqs }) => [type, data, { surfaceOp, sourceEventSeqs }]))
  return projectToolUpdates(hostSession.deriveMessages()).messages
}

test('compression and recall independently inherit the workspace settings', () => {
  const settingsFor = resolveSettings({ enabled: true, autoRecall: false, workspaceOverrides: {
    '/compression-off': { enabled: false },
    '/recall-on': { autoRecall: true },
    '/recall-only': { enabled: false, autoRecall: true },
  } })
  const switches = cwd => {
    const { enabled, autoRecall } = settingsFor({ header: { cwd } })
    return [enabled, autoRecall]
  }
  assert.deepEqual(switches(undefined), [true, false])
  assert.deepEqual(switches('/compression-off'), [false, false])
  assert.deepEqual(switches('/recall-on'), [true, true])
  assert.deepEqual(switches('/recall-only'), [false, true])
})

test('workspace compression can override disabled global compression and inherits the remaining thresholds', async t => {
  const cwd = '/workspace-selected'
  const harness = phaseFixture(t, { enabled: false, autoRecall: false, batchMinTokens: 2, batchMaxTokens: 2000,
    workspaceOverrides: { [cwd]: { enabled: true, batchMaxTokens: 500 } } })
  harness.session.header = { cwd }
  const first = batchPhase(harness, 'workspace', 400)
  const waiting = await first.submit()
  assert.equal(waiting.status, 'registered')
  assert.equal(waiting.threshold, 500)
  const second = batchPhase(harness, 'second', 100)
  assert.equal((await second.submit()).status, 'committed')
  const other = { ...harness.session, header: { cwd: '/workspace-selected-other' } }
  await assert.rejects(harness.stage({}, other), /disabled/i)
})

test('disabling workspace compression drops queued savings and reopening skips disabled history while saved cards remain readable', async t => {
  const cwd = '/workspace-selected'
  const harness = phaseFixture(t, {})
  const { call, result, phase, preStep, read, reopen, session, stage } = harness
  session.header = { cwd }
  const initial = call('archived')
  const savedSeq = result(initial, 'archived')
  call('read-archived')
  const { id } = await stage({ sourceSeq: savedSeq })
  const expected = await read(id)
  const pending = batchPhase(harness, 'pending', 1999)
  assert.equal((await pending.submit()).status, 'registered')

  reopen(true, { autoRecall: true, workspaceOverrides: { [cwd]: { enabled: false, autoRecall: false } } })
  const disabled = batchPhase(harness, 'disabled', 1999)
  assert.match((await disabled.submit()).reason, /disabled|no enabled/i)
  await preStep()
  assert.deepEqual(await read(id), expected)
  assert(session.surface.nodes.includes(pending.endSeq))
  assert(session.surface.nodes.includes(disabled.endSeq))

  reopen(true)
  const next = batchPhase(harness, 'new', 1)
  const receipt = await phase({ action: 'submit', conclusion: 'Checked new.', retainSeqs: [],
    ranges: [pending, disabled, next].map(({ startSeq, endSeq }) => ({ startSeq, endSeq })) })
  assert.equal(receipt.status, 'registered')
  assert.equal(receipt.pending.length, 1)
  assert.equal(receipt.pending[0].endSeq, next.endSeq)
  assert.equal(receipt.skipped.length, 2)
  assert.deepEqual(await read(id), expected)
})

test('auto recall does not enable compression tools while compression is disabled', async t => {
  const harness = phaseFixture(t, { enabled: false, autoRecall: true, batchMinTokens: 1, batchMaxTokens: 1 })
  const { session, preStep } = harness
  await preStep()
  const pending = batchPhase(harness, 'disabled-recall', 2000)
  const receipt = await pending.submit()
  assert.equal(receipt.status, 'skipped')
  assert.match(receipt.reason, /No enabled session history/i)
  assert(session.surface.nodes.includes(pending.endSeq))
})

test('a staging write in flight cannot commit after the plugin is disabled', async t => {
  const harness = phaseFixture(t)
  const { reopen, session } = harness
  const pending = batchPhase(harness, 'in-flight', 2000)
  const readEvents = session.readEvents
  session.readEvents = async (...range) => {
    reopen(false)
    return readEvents(...range)
  }
  const receipt = await pending.submit()
  assert.equal(receipt.status, 'skipped')
  assert.match(receipt.reason, /disabled/i)
  assert(session.surface.nodes.includes(pending.endSeq))
})

test('disabling workspace compression rejects correction writes while explicit review queries and readback remain', async t => {
  const cwd = '/workspace-review-disabled'
  const { session, call, result, stage, review, read, readCard, storage, reopen } = phaseFixture(t)
  session.header = { cwd }
  const beforeDisplay = [{ type: 'text', text: 'Historical displayed value: 98. '.repeat(40) }]
  const changedDisplay = [{ type: 'text', text: 'Current displayed value: 103. '.repeat(40) }]
  const historicalSeq = result(call('historical'), 'historical', false, beforeDisplay)
  call('stage')
  const a = await stage({ sourceSeq: historicalSeq, conclusion: 'The value was stable at 98.' })
  const currentSeq = result(call('current'), 'current', false, changedDisplay)
  call('ready')
  assert.equal((await review({ id: a.id, currentSeq })).status, 'changed')
  const baseline = (await storage()).body
  const correction = { conclusion: 'The value increased to 103.', change: 'The current reading reports 103.' }

  reopen(true, { workspaceOverrides: { [cwd]: { enabled: false } } })
  assert.deepEqual(await read(a.id), beforeDisplay)
  const query = await review({ id: a.id, currentSeq })
  assert.equal(query.status, 'unverified')
  assert.match(query.message, /historical conclusion is unchanged/i)
  await assert.rejects(review({ id: a.id, currentSeq, correction }), /Context staging is disabled/i)
  assert.deepEqual((await storage()).body, baseline)
  assert.equal((await readCard(a.id)).length, 1, 'the disabled workspace must not attach a correction hint')

  reopen(true)
  const freshSeq = result(call('fresh'), 'fresh', false, changedDisplay)
  call('fresh-ready')
  const corrected = await review({ id: a.id, currentSeq: freshSeq, correction })
  assert.equal(corrected.status, 'corrected')
  assert.equal((await readCard(a.id)).length, 2)
})

test('an in-flight correction cannot be written after workspace compression is disabled', async t => {
  const cwd = '/workspace-review-in-flight'
  const { session, call, result, stage, review, readCard, storage, reopen } = phaseFixture(t)
  session.header = { cwd }
  const beforeDisplay = [{ type: 'text', text: 'Historical displayed value: 98. '.repeat(40) }]
  const changedDisplay = [{ type: 'text', text: 'Current displayed value: 103. '.repeat(40) }]
  const historicalSeq = result(call('historical'), 'historical', false, beforeDisplay)
  call('stage')
  const a = await stage({ sourceSeq: historicalSeq, conclusion: 'The value was stable at 98.' })
  const currentSeq = result(call('current'), 'current', false, changedDisplay)
  call('ready')
  assert.equal((await review({ id: a.id, currentSeq })).status, 'changed')
  const baseline = (await storage()).body
  const correction = { conclusion: 'The value increased to 103.', change: 'The current reading reports 103.' }
  const readEvents = session.readEvents
  session.readEvents = async (...range) => {
    reopen(true, { workspaceOverrides: { [cwd]: { enabled: false } } })
    return readEvents(...range)
  }
  await assert.rejects(review({ id: a.id, currentSeq, correction }), /Context staging is disabled/i)
  assert.deepEqual((await storage()).body, baseline)
  assert.equal((await readCard(a.id)).length, 1)

  session.readEvents = readEvents
  reopen(true)
  const freshSeq = result(call('fresh'), 'fresh', false, changedDisplay)
  call('fresh-ready')
  const corrected = await review({ id: a.id, currentSeq: freshSeq, correction })
  assert.equal(corrected.status, 'corrected')
  assert.equal((await readCard(a.id)).length, 2)
})

test('a marked phase stages complete PTC groups as one recoverable card', async t => {
  const { session, append, call, result, log, phase, read, reopen } = phaseFixture(t)
  const user = append('user/message', { role: 'user', content: [{ type: 'text', text: 'Keep my requirement.' }] })
  const marker = await phase({ action: 'mark' })
  assert.deepEqual(marker, { status: 'registered', startSeq: 1 })
  const first = call('one', 'two')
  result(first, 'two')
  result(first, 'one')
  const second = call('three')
  const last = result(second, 'three')
  const active = call('submit')
  const receipt = await phase({ action: 'submit', conclusion: 'Verified the three fixture results.', retainSeqs: [] })
  assert.equal(receipt.status, 'committed')
  assert.deepEqual(receipt.committed.map(({ startSeq, endSeq }) => [startSeq, endSeq]), [[first, last]])
  const [{ id }] = receipt.committed
  const [unchangedUser, card, unchangedActive] = session.surface.nodes
  assert.equal(unchangedUser, user)
  assert.equal(unchangedActive, active)
  assert.deepEqual(log[card].sourceEventSeqs, [1, 2, 3, 4, 5])
  const cardEvent = log[card]
  const shadowPrice = log[card - 1]
  assert.equal(shadowPrice.type, 'compaction/prune')
  assert.deepEqual(shadowPrice.data.shadowedSeqs, cardEvent.sourceEventSeqs)
  assert.equal(shadowPrice.data.shadowedTokenCount, cardEvent.sourceEventSeqs.reduce((tokens, seq) =>
    tokens + JSON.stringify(log[seq].data.message.content).length, 0))
  if (resolveHost) {
    const outgoing = await projectHostMessages(session, log)
    assert.equal(outgoing.filter(message => message.source?.kind === 'context-staging').length, 1)
    assert.doesNotMatch(JSON.stringify(outgoing), /unique-visible-marker|CODE-one|CODE-two|CODE-three/)
  }
  assert.equal(cardEvent.type, 'user/message')
  assert.equal(cardEvent.data.source.kind, 'context-staging')
  assert.match(cardEvent.data.content[0].text, /Verified the three fixture results/)
  const recovered = await read(id)
  assert(recovered.some(block => block.text.includes('CODE-two')))
  assert.equal(recovered.filter(block => block.text === original[0].text).length, 3)
  reopen()
  assert.deepEqual(await read(id), recovered)
  await assert.rejects(read(id, { ...session, id: 'other-session' }), /not found/i)
})

test('retroactive submit skips a partial group, errors, user messages and retained originals', async t => {
  const { session, append, call, result, phase } = phaseFixture(t)
  const partial = call('outsideA', 'outsideB')
  const partialResult = result(partial, 'outsideA')
  const otherPartialResult = result(partial, 'outsideB')
  const failed = call('failed')
  const failure = result(failed, 'failed', true)
  const safe = call('safe')
  const safeResult = result(safe, 'safe')
  const user = append('user/message', { role: 'user', content: [{ type: 'text', text: 'Keep this correction.' }] })
  const retained = call('retained')
  const retainedResult = result(retained, 'retained')
  const active = call('open', 'submit')
  const args = { action: 'submit', startSeq: partialResult, endSeq: active, conclusion: 'Evidence confirmed.' }
  assert.equal((await phase(args)).status, 'skipped')
  const receipt = await phase({ ...args, retainSeqs: [retainedResult] })
  assert.equal(receipt.status, 'committed')
  assert.deepEqual(receipt.committed.map(({ startSeq, endSeq }) => [startSeq, endSeq]), [[safe, safeResult]])
  assert.deepEqual(receipt.skipped.map(({ startSeq }) => startSeq), [partialResult, otherPartialResult, failed, user, retained, active])
  assert.deepEqual(session.surface.nodes.filter(seq => seq <= active), [partial, partialResult, otherPartialResult, failed, failure, user, retained, retainedResult, active])
})

test('stage storage failure leaves every source event in place', async t => {
  const { session, call, result, phase } = phaseFixture(t, { snapshotPath: import.meta.dirname, batchMinTokens: 1, batchMaxTokens: 1 })
  const startSeq = call('one')
  result(startSeq, 'one')
  call('submit')
  const originalSurface = [...session.surface.nodes]
  const receipt = await phase({ action: 'submit', startSeq, conclusion: 'Evidence confirmed.', retainSeqs: [] })
  assert.equal(receipt.status, 'skipped')
  assert.match(receipt.reason, /could not save/i)
  assert.deepEqual(session.surface.nodes, originalSurface)
})

test('a stale native replacement cannot be overwritten by a phase', async t => {
  const { session, append, call, result, phase } = phaseFixture(t)
  const stale = call('native')
  const staleResult = result(stale, 'native')
  const good = call('good')
  result(good, 'good')
  call('submit')
  const pruned = append('tool/result', { message: { role: 'tool', source: { callId: 'native' }, content: [{ type: 'text', text: 'native prune' }] } }, {
    surfaceOp: { op: 'replace', startSeq: staleResult, endSeq: staleResult }, sourceEventSeqs: [staleResult],
  })
  const receipt = await phase({ action: 'submit', startSeq: stale, conclusion: 'Evidence confirmed.', retainSeqs: [] })
  assert.equal(receipt.status, 'committed')
  assert.deepEqual(receipt.committed.map(item => item.startSeq), [good])
  assert.match(receipt.skipped[0].reason, /changed/i)
  assert.deepEqual(session.surface.nodes.slice(0, 2), [stale, pruned])
})

test('model reasoning in an otherwise complete PTC group is recoverable', async t => {
  const { append, call, result, phase, read } = phaseFixture(t)
  const startSeq = append('assistant/message', { turn: 1, step: 0, message: { role: 'assistant', content: [
    { type: 'reasoning', text: 'reasoning-probe' },
    { type: 'tool-call', id: 'one', name: 'run_code', arguments: '{}' },
  ] } })
  result(startSeq, 'one')
  call('submit')
  const receipt = await phase({ action: 'submit', startSeq, conclusion: 'Evidence confirmed.', retainSeqs: [] })
  assert.equal(receipt.status, 'committed')
  assert((await read(receipt.committed[0].id)).some(block => block.text.includes('reasoning-probe')))
})

test('mixed phase preserves prose and calls while staging the result', async t => {
  const { append, call, result, phase, session, log, read } = phaseFixture(t)
  const start = append('assistant/message', { turn: 1, step: 0, message: { role: 'assistant', content: [
    { type: 'text', text: 'I will inspect this result.' },
    { type: 'tool-call', id: 'mixed', name: 'run_code', arguments: '{}' },
  ] } })
  const source = result(start, 'mixed')
  const next = call('submit')
  const receipt = await phase({ action: 'submit', startSeq: start, endSeq: source, conclusion: 'Evidence confirmed.', retainSeqs: [] })
  assert.equal(receipt.status, 'committed')
  assert(session.surface.nodes.includes(start))
  assert(session.surface.nodes.includes(next))
  assert(!session.surface.nodes.includes(source))
  const replacement = log[session.surface.nodes[1]]
  assert.equal(replacement.type, 'tool/result')
  assert.deepEqual(replacement.sourceEventSeqs, [source])
  assert(replacement.data.message.content[0].text.includes('Evidence confirmed.'))
  assert((await read(receipt.committed[0].id)).some(block => block.text === original[0].text))
})

test('mixed phase reports unsafe groups and preserves their originals', async t => {
  for (const mode of ['failure', 'interrupted', 'interrupted-result', 'ownership', 'retained']) {
    const { append, call, result, phase, session, log } = phaseFixture(t)
    const start = append('assistant/message', { turn: 1, step: 0, interrupted: mode === 'interrupted', message: { role: 'assistant', content: [
      { type: 'text', text: 'Keep this explanation.' },
      { type: 'tool-call', id: 'mixed', name: 'run_code', arguments: '{}' },
    ] } })
    const source = result(start, mode === 'ownership' ? 'other' : 'mixed', mode === 'failure')
    if (mode === 'interrupted-result') log[source].data.interrupted = true
    call('submit')
    const receipt = await phase({ action: 'submit', startSeq: start, endSeq: source, conclusion: 'Evidence confirmed.', retainSeqs: mode === 'retained' ? [source] : [] })
    assert.equal(receipt.status, 'skipped', mode)
    assert(receipt.skipped.some(item => item.reason), mode)
    assert(session.surface.nodes.includes(start) && session.surface.nodes.includes(source), mode)
  }
})

test('mixed phase part markers address all results across mixed and pure groups after reopen', async t => {
  const h = phaseFixture(t)
  const { append, call, result, phase, session, log } = h
  const mixed = id => append('assistant/message', { turn: 1, step: session.seq, message: { role: 'assistant', content: [
    { type: 'text', text: `Inspect ${id}.` }, { type: 'tool-call', id, name: 'run_code', arguments: '{}' },
  ] } })
  const a = mixed('a')
  const first = result(a, 'a', false, [{ type: 'text', text: 'first retained line\n' + 'alpha '.repeat(500) }])
  const pure = call('b')
  const second = result(pure, 'b', false, [{ type: 'text', text: 'bravo '.repeat(500) }])
  const c = mixed('c')
  const third = result(c, 'c', false, [{ type: 'text', text: 'charlie '.repeat(500) }])
  call('submit')
  const receipt = await phase({ action: 'submit', startSeq: a, endSeq: third, conclusion: 'All checked.', retainSeqs: [], retain: [{ sourceSeq: first, block: 1, startLine: 1, endLine: 1 }] })
  assert.equal(receipt.status, 'committed')
  const id = receipt.committed[0].id
  const refs = session.surface.nodes.map(seq => log[seq]).filter(event => event.type === 'tool/result' && event.surfaceOp?.op === 'replace')
  assert.equal(refs.length, 2)
  assert.match(refs[0].data.message.content[0].text, new RegExp(`context_staging_read ${id} 1/3\\]$`))
  assert.match(refs[1].data.message.content[0].text, new RegExp(`context_staging_read ${id} 3/3\\]$`))
  assert(refs[0].data.message.content[0].text.includes('first retained line'))
  h.reopen(true)
  for (const [part, seq] of [[1, first], [2, second], [3, third]]) {
    assert.deepEqual(await h.read(id, session, undefined, 'evidence', undefined, part), log[seq].data.message.content)
  }
  assert((await h.readCard(id))[0].text.includes('first retained line'))
  h.reopen(true)
  const extra = batchPhase(h, 'extra', 4500)
  const other = await phase({ action: 'submit', ...extra, conclusion: 'Extra evidence checked.', retainSeqs: [] })
  const merged = await h.merge({ action: 'submit', childIds: [id, other.committed[0].id], conclusion: 'Both checked.' })
  assert((await h.readCard(merged.id))[0].text.includes('first retained line'))
})

test('management receipt with visible prose remains on the surface', async t => {
  const h = phaseFixture(t)
  const { session, append, call, result } = h
  const source = result(call('source'), 'source')
  const a = append('assistant/message', { turn: 1, step: session.seq, message: { role: 'assistant', content: [
    { type: 'text', text: 'Saving this evidence now.' },
    { type: 'tool-call', id: 'stage', name: 'context_staging_stage', arguments: '{}' },
  ] } })
  const { id } = await h.stage({ sourceSeq: source })
  const b = result(a, 'stage', false, [{ type: 'text', text: `Saved output ${id}.` }])
  await h.preStep()
  call('next')
  await h.preStep()
  assert(session.surface.nodes.includes(a))
  assert(session.surface.nodes.includes(b))
})

test('completed management pairs leave the surface together without swallowing mixed work or changing the journal', async t => {
  for (const variant of ['pure', 'id-only', 'mixed', 'extra', 'error', 'interrupted', 'user', 'changed', 'parallel', 'stopped', 'removed', 'uncertain']) {
    const h = phaseFixture(t)
    const { session, call, result, append, log, preStep, readCard } = h
    const startSeq = call('source')
    const endSeq = result(startSeq, 'source')
    const a = call('manage', ...(variant === 'parallel' ? ['other'] : []))
    const args = { action: 'submit', startSeq, endSeq, conclusion: 'Verified the original.', retainSeqs: [] }
    if (variant === 'uncertain') h.services.sessions.flush = async () => false
    const receipt = await h.phase(args)
    const id = receipt.committed[0].id
    const data = { rootCallId: 'manage', parentCallId: 'manage', subCallId: 'nested', name: 'context_staging_phase', arguments: args, isError: false, content: [{ type: 'text', text: JSON.stringify(receipt) }] }
    if (variant === 'mixed') append('tool/ptc-dispatch', { ...data, name: 'read', subCallId: 'different' }, {})
    append('tool/ptc-dispatch', data, {})
    if (variant === 'user') append('user/message', { role: 'user', content: [{ type: 'text', text: 'Keep this' }] })
    const printed = variant === 'id-only' ? id : JSON.stringify(receipt)
    const b = result(a, 'manage', variant === 'error', [{ type: 'text', text: printed + (variant === 'extra' ? '\nimportant' : '\n') }])
    const original = JSON.stringify(log)
    await preStep()
    assert(session.surface.nodes.includes(b), 'first response keeps the receipt')
    await preStep()
    assert(session.surface.nodes.includes(b), 'a retry without a new assistant step must keep the receipt')
    if (variant === 'interrupted') h.observe({ type: 'agent/inbox/spliced', seq: 100, data: { inserted: [{}] } })
    if (variant === 'changed') {
      const derive = session.deriveEventMessage
      session.deriveEventMessage = e => e.seq === b ? { ...derive(e), content: [{ type: 'text', text: 'changed' }] } : derive(e)
    }
    if (variant === 'removed') session.surface.nodes.splice(session.surface.nodes.indexOf(b), 1)
    call('next')
    await preStep(undefined, { signal: variant === 'stopped' ? AbortSignal.abort() : new AbortController().signal })
    const kept = !['pure', 'id-only'].includes(variant)
    assert.equal(session.surface.nodes.includes(a), kept, variant)
    assert.equal(session.surface.nodes.includes(b), kept && variant !== 'removed', variant)
    assert.equal(JSON.stringify(log.slice(0, b + 1)), original)
    assert.match((await readCard(id))[0].text, /Verified the original/)
  }
})

test('mixed visible prose and designated calls preserve the explanation and final answer', async t => {
  const h = phaseFixture(t, { finalAnswerTools: ['ledger'] })
  const { append, result, session, log } = h
  append('turn/start', { turn: 1 }, {})
  const step = session.seq
  const a = append('assistant/message', { turn: 1, step, message: { role: 'assistant', content: [
    { type: 'reasoning', text: 'internal' }, { type: 'text', text: 'Checking the ledger.' },
    { type: 'tool-call', id: 'trace', name: 'ledger', arguments: '{}' },
  ] } })
  const b = result(a, 'trace')
  const final = append('assistant/message', { turn: 1, stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }], message: { role: 'assistant', content: [{ type: 'text', text: 'Ledger checked.' }] } })
  await h.turnStopping(1, new AbortController().signal)
  assert(session.surface.nodes.includes(a))
  assert(session.surface.nodes.includes(final))
  assert(!session.surface.nodes.includes(b))
  const replacement = log[session.surface.nodes[1]]
  assert.equal(replacement.type, 'tool/result')
  assert.deepEqual(replacement.sourceEventSeqs, [b])
  const id = replacement.data.message.content[0].text.match(/context_staging_read (cs-[a-f0-9-]+) 1\/1\]$/)[1]
  assert.deepEqual(await h.read(id), original)
})

test('natural mixed answer records why unsafe results are kept', async t => {
  for (const mode of ['failure', 'interrupted', 'ownership', 'role']) {
    const h = phaseFixture(t, { finalAnswerTools: ['ledger'] })
    const messages = []
    h.ctx.logger = { debug: message => messages.push(message) }
    const { append, session } = h
    append('turn/start', { turn: 1 }, {})
    const step = session.seq
    const a = append('assistant/message', { turn: 1, step, message: { role: mode === 'role' ? 'user' : 'assistant', content: [
      { type: 'text', text: 'Checking.' }, { type: 'tool-call', id: 'trace', name: 'ledger', arguments: '{}' },
    ] } })
    const b = append('tool/result', { turn: 1, step, interrupted: mode === 'interrupted', message: { role: 'tool', source: { callId: mode === 'ownership' ? 'other' : 'trace' }, isError: mode === 'failure', content: original } })
    append('assistant/message', { turn: 1, stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }], message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } })
    await h.turnStopping(1, new AbortController().signal)
    assert(session.surface.nodes.includes(a) && session.surface.nodes.includes(b), mode)
    assert(messages.some(message => /original answer evidence: .+/.test(message)), mode)
  }
})

test('a designated native result reuses the final answer once and preserves its original after reopen', async t => {
  for (const mode of ['ok', 'disabled', 'unlisted', 'error', 'mixed', 'interrupted', 'changed', 'abort', 'new-input', 'unfinished']) {
    const h = phaseFixture(t, { finalAnswerTools: mode === 'unlisted' ? [] : ['ledger'], autoStage: mode !== 'disabled' })
    const { append, result, session, log } = h
    append('turn/start', { turn: 1 }, {})
    const a = append('assistant/message', { turn: 1, step: session.seq, message: { role: 'assistant', content: [
      { type: 'reasoning', text: 'analysis' }, { type: 'tool-call', id: 'trace', name: 'ledger', arguments: '{}' },
    ] } })
    const b = result(a, 'trace', mode === 'error')
    if (mode === 'mixed') result(h.call('other'), 'other')
    const answer = 'Checked three invoices. One remains unpaid.'
    const final = append('assistant/message', { turn: 1, stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: mode === 'unfinished' ? 'max-tokens' : 'stop' } } }], interrupted: mode === 'interrupted', message: { role: 'assistant', content: [
      { type: 'reasoning', text: 'private' }, { type: 'text', text: answer },
    ] } })
    const stop = new AbortController()
    const stopping = h.turnStopping(1, stop.signal)
    if (mode === 'abort') stop.abort()
    if (mode === 'new-input') append('user/message', { role: 'user', content: [{ type: 'text', text: 'Wait' }] })
    if (mode === 'changed') session.surface.nodes.pop()
    await stopping
    append('turn/end', { turn: 1, reason: { kind: mode === 'unfinished' ? 'max-tokens' : 'completed' } }, {})
    if (mode !== 'ok') { assert(session.surface.nodes.includes(b), mode); continue }
    assert(!session.surface.nodes.includes(b))
    assert.equal(session.surface.nodes.at(-1), final)
    assert(session.surface.nodes.includes(a))
    const replacement = log[session.surface.nodes[1]]
    assert.equal(replacement.type, 'tool/result')
    assert.deepEqual(replacement.sourceEventSeqs, [b])
    const text = replacement.data.message.content[0].text
    assert(!text.includes(answer) && !text.includes('See the reply'))
    const id = text.match(/context_staging_read (cs-[a-f0-9-]+) 1\/1\]$/)[1]
    h.reopen(true)
    assert.deepEqual(await h.read(id), original)
    assert((await h.readCard(id))[0].text.includes(answer))
    assert(!(await h.readCard(id))[0].text.includes('private'))
    assert.equal((await h.search({ query: 'invoices' })).results[0].id, id)
  }
})

test('rolling answer retention keeps the newest matching tool set through restart and ignores failed turns', async t => {
  const h = phaseFixture(t, { finalAnswerTools: ['ledger', 'stock'], finalAnswerKeepLatest: true })
  const { session, append, log } = h
  async function query(turn, name, failed = false) {
    append('turn/start', { turn }, {})
    const step = session.seq
    const id = name + turn
    append('assistant/message', { turn, step, message: { role: 'assistant', content: [
      { type: 'tool-call', id, name, arguments: JSON.stringify({ turn }) },
    ] } })
    const seq = append('tool/result', { turn, step, message: { role: 'tool', source: { callId: id }, isError: failed,
      content: [{ type: 'text', text: `${name}-${turn}\n` + 'data '.repeat(500) }] } })
    append('assistant/message', { turn, step: step + 1, stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }],
      message: { role: 'assistant', content: [{ type: 'text', text: `Checked ${id}` }] } })
    await h.turnStopping(turn, new AbortController().signal)
    append('turn/end', { turn, reason: { kind: 'completed' } }, {})
    assert(session.surface.nodes.includes(seq), 'current result must remain complete')
    h.reopen(true)
    await h.openSession()
    return seq
  }
  const first = await query(1, 'ledger')
  const other = await query(2, 'stock')
  const failed = await query(3, 'ledger', true)
  assert(session.surface.nodes.includes(first))
  const second = await query(4, 'ledger')
  assert(!session.surface.nodes.includes(first))
  assert(session.surface.nodes.includes(other) && session.surface.nodes.includes(failed))
  const preview = log.find(e => e.surfaceOp?.startSeq === first)
  const id = preview.data.message.content[0].text.match(/context_staging_read (cs-[a-f0-9-]+)/)[1]
  assert.deepEqual(await h.read(id), log[first].data.message.content)
  assert((await h.readCard(id))[0].text.includes('Checked ledger1'))
  log[second].data.message.content[0].text = 'Changed source'
  await query(5, 'ledger')
  assert(session.surface.nodes.includes(second))
  await query(6, 'stock')
  assert(!session.surface.nodes.includes(other))
  const last = await query(7, 'ledger')
  const database = new DatabaseSync(h.snapshotPath, { readOnly: true })
  try {
    const pointers = () => database.prepare('SELECT pointer FROM recent_answers WHERE session_id = ?').all(session.id)
    assert.equal(pointers().length, 2)
    assert.doesNotMatch(JSON.stringify(pointers()), /Checked ledger|data data/)
    const cleared = await h.storage('DELETE', `?sessionId=${session.id}&scope=evidence`, { 'x-context-staging-confirm': 'delete-evidence' })
    assert.equal(cleared.status, 200)
    assert.deepEqual(pointers(), [])
  } finally { database.close() }
  const afterCleanup = await query(8, 'ledger')
  assert(session.surface.nodes.includes(last), 'cleared candidates are not resubmitted')
  h.reopen(true, { finalAnswerBatch: true, finalAnswerKeepFirst: true })
  await query(9, 'ledger')
  assert(session.surface.nodes.includes(afterCleanup), 'a change of eligibility rules must not reuse the earlier cursor')
})

test('keeping the first turn is opt-in and survives a restart without scanning prior tools', async t => {
  const h = phaseFixture(t, { finalAnswerTools: ['ledger'], finalAnswerKeepFirst: true })
  for (const turn of [1, 2]) {
    h.append('turn/start', { turn }, {})
    const step = h.session.seq
    h.append('assistant/message', { turn, step, message: { role: 'assistant', content: [
      { type: 'tool-call', name: 'ledger', id: 'lookup', arguments: '{}' },
    ] } })
    const source = h.append('tool/result', { turn, step, message: { role: 'tool', source: { callId: 'lookup' }, content: original } })
    h.append('assistant/message', { turn, step: step + 1, stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }],
      message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } })
    await h.turnStopping(turn, new AbortController().signal)
    h.append('turn/end', { turn, reason: { kind: 'completed' } }, {})
    assert.equal(h.session.surface.nodes.includes(source), turn === 1)
    h.reopen(true)
  }
})

test('approved multi-tool turns keep the calls, one reply and exact evidence through reopen and merge', async t => {
  for (const variant of ['serial', 'parallel', 'ptc', 'legacy', 'mixed', 'unlisted', 'unpaired', 'failed', 'interrupted', 'bad-range', 'stale', 'not-opted-in']) {
    const h = phaseFixture(t, { finalAnswerTools: ['ledger', 'stock'], finalAnswerBatch: variant !== 'not-opted-in',
      finalAnswerRetain: { ledger: [{ block: 1, startLine: variant === 'bad-range' ? 99 : 1, endLine: variant === 'bad-range' ? 99 : 1 }] } })
    const { append, result, session, log } = h
    append('turn/start', { turn: 1 }, {})
    const tool = (id, name) => ({ type: 'tool-call', name: variant === 'ptc' ? 'run_code' : name, id, arguments: '{}' })
    const ask = (...content) => append('assistant/message', { turn: 1, step: session.seq, message: { role: 'assistant', content } })
    const first = tool('first', 'ledger'), second = tool('second', variant === 'unlisted' ? 'write' : 'stock')
    const a = variant === 'parallel' ? ask(first, second) : ask(first)
    const respond = (step, id, name, text) => {
      const content = [{ type: 'text', text }]
      if (variant === 'ptc') append('tool/ptc-dispatch', { parentCallId: id, name, content, isError: false }, {})
      return result(step, id, variant === 'failed' && id === 'second', [{ type: 'text', text: text + (variant === 'ptc' ? '\n' : '') }])
    }
    const line = '  outstanding: 71.00  \r\n'
    const b = respond(a, 'first', 'ledger', line + 'old raw '.repeat(300))
    if (variant === 'interrupted') append('user/message', { role: 'user', content: [{ type: 'text', text: 'Correction.' }] })
    const c = variant === 'parallel' ? a : variant === 'mixed' ? ask({ type: 'text', text: 'Keep this note' }, second) : ask(second)
    const d = variant === 'unpaired' ? null : respond(c, 'second', 'stock', 'stock raw '.repeat(300))
    const answer = 'Verified the current stock; the invoice is outstanding.'
    const final = append('assistant/message', { turn: 1, stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }],
      message: { role: 'assistant', content: [{ type: 'text', text: answer }] } })
    const stopping = h.turnStopping(1, new AbortController().signal)
    if (variant === 'stale') session.surface.nodes.splice(session.surface.nodes.indexOf(b), 1)
    await stopping
    append('turn/end', { turn: 1, reason: { kind: 'completed' } }, {})
    if (!['serial', 'parallel', 'ptc', 'legacy', 'mixed'].includes(variant)) {
      if (variant !== 'stale') assert(session.surface.nodes.includes(b), variant)
      if (d !== null) assert(session.surface.nodes.includes(d), variant)
      continue
    }
    assert(!session.surface.nodes.includes(b) && !session.surface.nodes.includes(d), variant)
    for (const seq of [a, c, final]) assert(session.surface.nodes.includes(seq))
    const refs = session.surface.nodes.map(seq => log[seq]).filter(e => e.surfaceOp?.op === 'replace')
    assert.deepEqual(refs.map(e => e.data.message.source.callId), ['first', 'second'])
    const [ledger, stock] = refs.map(e => e.data.message.content[0].text)
    assert(ledger.startsWith(line) && !ledger.includes('stock raw'))
    assert(stock.startsWith('stock raw ') && !stock.includes(line))
    assert(!stock.includes(answer) && !stock.includes('See the reply'))
    const id = stock.match(/context_staging_read (cs-[a-f0-9-]+) 2\/2\]$/)[1]
    assert(ledger.endsWith(`context_staging_read ${id} 1/2]`))
    if (variant === 'legacy') {
      const db = new DatabaseSync(h.snapshotPath)
      try {
        const saved = JSON.parse(db.prepare('SELECT content FROM snapshots WHERE id = ?').get(id).content)
        delete saved.outputDigests
        db.prepare('UPDATE snapshots SET content = ? WHERE id = ?').run(JSON.stringify(saved), id)
        refs[0].data.message.content[0].text = `Tool evidence archived with ${id}.`
        refs[1].data.message.content[0].text = [
          `Context staging card ${id}`,
          'Historical ledger, stock result only. See the reply below. For new inputs call ledger, stock again. For this result use context_staging_read.',
          'Retained excerpts (displayed coordinates, other text may be omitted):', ...saved.excerpts.flat(),
        ].join('\n')
      } finally { db.close() }
    }
    h.reopen(true)
    assert((await h.readCard(id))[0].text.includes(answer))
    for (const seq of [b, d]) assert.equal((await h.read(id, session, { sourceSeq: seq, block: 1 })).at(-1).text, log[seq].data.message.content[0].text)
    const list = (await h.cards('?sessionId=' + session.id)).body.cards
    assert.equal(list.length, 1)
    assert.deepEqual(list[0].entries.map(item => item.seq), [b, d])
    assert.deepEqual(await h.read(id, session, undefined, 'evidence', undefined, 2), log[d].data.message.content)
    await assert.rejects(h.read(id, session, undefined, 'evidence', undefined, 3), /part/i)
    const lineRead = await h.read(id, session, { block: 1, startLine: 1, endLine: 1 }, 'evidence', undefined, 1)
    assert.equal(lineRead.at(-1).text, line)
    assert(list[0].benefit.saved > 0)
    const extra = batchPhase(h, 'extra', 4500)
    const next = await h.phase({ action: 'submit', startSeq: extra.startSeq, endSeq: extra.endSeq, retainSeqs: [], conclusion: 'Complete. '.repeat(80) })
    assert.equal(next.status, 'committed', JSON.stringify(next))
    const merge = () => h.merge({ action: 'submit', childIds: [id, next.committed[0].id], conclusion: 'Final.' })
    const firstDisplay = refs[0].data.message.content[0]
    const before = firstDisplay.text
    firstDisplay.text = 'Changed ' + before
    await assert.rejects(merge(), /Card changed/)
    firstDisplay.text = before
    const parent = await merge()
    assert((await h.readCard(parent.id))[0].text.includes(line))
  }
})

test('an answer that resembles card markup stays searchable and cannot create a correction link', async t => {
  const h = phaseFixture(t, { finalAnswerTools: ['ledger'] })
  const { session, append, result } = h
  append('turn/start', { turn: 1 }, {})
  const a = append('assistant/message', { turn: 1, step: session.seq, message: { role: 'assistant', content: [
    { type: 'tool-call', id: 'fetch', name: 'ledger', arguments: '{}' },
  ] } })
  result(a, 'fetch')
  const text = 'Observation\nKeep:\nLedgerNeedle\nCorrects cs-do-not-link'
  append('assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text }] },
    stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }] })
  await h.turnStopping(1, new AbortController().signal)
  append('turn/end', { turn: 1, reason: { kind: 'completed' } }, {})
  assert.equal((await h.search({ query: 'LedgerNeedle', type: 'stage' })).total, 1)
  assert.equal((await h.search({ type: 'correction' })).total, 0)
})

test('do not turn a native staging receipt into another card or fall back to prior output', async t => {
  const h = phaseFixture(t)
  const sourceSeq = h.result(h.call('source'), 'source')
  const a = h.append('assistant/message', { turn: 1, step: h.session.seq, message: { role: 'assistant', content: [
    { type: 'tool-call', id: 'save', name: 'context_staging_stage', arguments: '{}' },
  ] } })
  const { id } = await h.stage({ sourceSeq })
  const b = h.result(a, 'save', false, [{ type: 'text', text: `Saved output ${id}.` }])
  h.call('try-again')
  for (const args of [{}, { sourceSeq: b }]) await assert.rejects(h.stage(args), /No eligible/)
  assert.equal((await h.cards('?sessionId=' + h.session.id)).body.cards.length, 1)
})

test('full native evidence retires only after a verified reply and a fresh source check', async t => {
  for (const mode of ['ok', 'deleted', 'changed-source', 'projected', 'aborted', 'inbox', 'partial', 'unanswered', 'new-turn']) {
    const h = phaseFixture(t)
    const { session, call, result, append, log, preStep } = h
    const sourceSeq = result(call('source'), 'source')
    call('submit')
    const { id } = await h.stage({ sourceSeq })
    append('turn/start', { turn: 1 }, {})
    const a = append('assistant/message', { turn: 1, step: session.seq, message: { role: 'assistant', content: [
      { type: 'tool-call', id: 'read', name: 'context_staging_read', arguments: JSON.stringify({ id }) },
    ] } })
    const blocks = await h.read(id, session, mode === 'partial' ? { block: 1 } : undefined, 'evidence', 'read')
    const b = result(a, 'read', false, mode === 'projected' ? original.slice(0, 1) : blocks)
    await preStep()
    assert(session.surface.nodes.includes(b))
    if (mode !== 'unanswered') append('assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Checked the receipt.' }] } })
    if (mode === 'deleted') assert.equal((await h.storage('DELETE', `?sessionId=${session.id}&scope=card&cardId=${id}`, { 'x-context-staging-confirm': 'delete-card' })).status, 200)
    if (mode === 'changed-source') log[sourceSeq].data.message.content = [{ type: 'text', text: 'changed' }]
    h.turnStopping(1, new AbortController().signal)
    append('turn/end', { turn: 1, reason: { kind: mode === 'aborted' ? 'aborted' : 'completed' } }, {})
    if (mode === 'inbox') append('agent/inbox/spliced', { inserted: [{}] }, {})
    if (mode === 'new-turn') append('turn/start', { turn: 2 }, {})
    await new Promise(resolve => setImmediate(resolve))
    const retained = mode !== 'ok' && mode !== 'partial'
    assert.equal(session.surface.nodes.includes(a), retained, mode)
    assert.equal(session.surface.nodes.includes(b), retained, mode)
    if (mode === 'ok') assert.deepEqual(await h.read(id), original)
  }
})

test('native parallel readbacks retire atomically after the answer, with selected lookups and no new cards', async t => {
  for (const mode of ['ok', 'failure', 'mixed', 'missing', 'changed', 'inbox', 'projected', 'partial', 'aborted', 'retain', 'retain-line', 'unselected', 'stopped', 'prose-stopped', 'cancelled']) {
    const h = phaseFixture(t)
    const { append, call, result, session, log } = h
    const ids = [], seqs = []
    for (const key of ['alpha', 'beta']) {
      const seq = result(call(key), key, false, [{ type: 'text', text: (key + ' evidence\n').repeat(140) }])
      seqs.push(seq)
      call('save-' + key)
      ids.push((await h.stage({ sourceSeq: seq, conclusion: key + ' confirmed' })).id)
    }
    append('turn/start', { turn: 1 }, {})
    async function pair(kind) {
      const step = session.seq
      const calls = ids.map((id, i) => ({ type: 'tool-call', id: kind + i, arguments: JSON.stringify({ id }),
        name: kind === 'find' ? 'context_staging_search' : mode === 'mixed' && kind === 'read' && i ? 'other' : 'context_staging_read' }))
      if (mode === 'prose-stopped' && kind === 'read') calls.unshift({ type: 'text', text: 'Checking both evidence sources.' })
      const entries = [append('assistant/message', { turn: 1, step, message: { role: 'assistant', content: calls } })]
      for (const i of [1, 0]) {
        const key = kind + i
        if (mode === 'missing' && kind === 'read' && !i) continue
        const content = kind === 'find' ? [{ type: 'text', text: JSON.stringify(await h.search({ id: ids[i] }, session, key)) }]
          : await h.read(ids[i], session, mode === 'partial' && kind === 'read' ? { block: 1, startLine: 1, endLine: 45 } : undefined,
            kind === 'info' ? 'card' : 'evidence', key)
        if (mode === 'projected' && kind === 'read' && i) content[0] = { type: 'text', text: 'Other output' }
        entries.push(result(step, key, mode === 'failure' && kind === 'read' && !i, content))
      }
      return entries
    }
    const lookup = [...await pair('find'), ...await pair('info')]
    const reads = mode === 'unselected' ? [] : await pair('read')
    if (mode === 'retain' || mode === 'retain-line') {
      call('keep')
      await h.phase({ action: 'submit', conclusion: 'Keep for later.', startSeq: reads[0], endSeq: reads.at(-1),
        retainSeqs: mode === 'retain' ? [reads[1]] : [],
        retain: mode === 'retain-line' ? [{ sourceSeq: reads[1], block: 1, startLine: 1, endLine: 1 }] : [] })
    }
    if (mode === 'changed') log[seqs[0]].data.message.content = [{ type: 'text', text: 'Updated' }]
    if (mode === 'inbox') append('agent/inbox/spliced', { inserted: [{}] }, {})
    assert([...lookup, ...reads].every(seq => session.surface.nodes.includes(seq)))
    const stream = ['stopped', 'prose-stopped', 'cancelled'].includes(mode) ? [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }] : []
    const reply = append('assistant/message', { turn: 1, stream, message: { role: 'assistant', content: [{ type: 'text', text: 'New finding.' }] } })
    const controller = new AbortController()
    const completing = h.turnStopping(1, controller.signal)
    if (mode === 'cancelled') controller.abort()
    await completing
    append('turn/end', { turn: 1, reason: { kind: mode === 'aborted' ? 'aborted' : 'completed' } }, {})
    await new Promise(resolve => setImmediate(resolve))
    if (mode === 'stopped' || mode === 'prose-stopped') {
      assert(session.surface.nodes.includes(reads[0]))
      for (const s of reads.slice(1)) {
        const e = log.find(x => x.surfaceOp?.startSeq === s)
        assert.equal(e.type, 'tool/result')
        assert.equal(e.data.message.source.callId, log[s].data.message.source.callId)
        assert.match(e.data.message.content[0].text, /Original omitted/)
      }
      assert(lookup.every(s => !session.surface.nodes.includes(s)))
      continue
    }
    const retired = mode === 'ok' || mode === 'partial'
    for (const seq of [...lookup, ...reads]) assert.equal(session.surface.nodes.includes(seq), !retired, `${mode} #${seq}`)
    assert(session.surface.nodes.includes(reply))
    if (retired) {
      const marker = log.find(e => e.surfaceOp?.startSeq === reads[0])
      assert.deepEqual(marker.sourceEventSeqs, reads)
      assert(ids.every(id => marker.data.content[0].text.includes(id)))
      assert.match(marker.data.content[0].text, /context_staging_read/)
      h.reopen(true)
      assert.equal((await h.cards('?sessionId=' + session.id)).body.cards.length, 2)
      for (const [i, id] of ids.entries()) assert.deepEqual(await h.read(id), log[seqs[i]].data.message.content)
    }
  }
})

test('mixed native evidence readback preserves prose and retires only verified results at natural stop', async t => {
  for (const mode of ['ok', 'failure', 'interrupted', 'ownership', 'other-tool', 'unknown', 'role', 'search', 'card', 'changed', 'unfinished', 'retained', 'small']) {
    const h = phaseFixture(t)
    const { append, call, result, session, log } = h
    const source = result(call('source'), 'source', false, [{ type: 'text', text: 'Evidence line\n'.repeat(200) }])
    call('save')
    const { id } = await h.stage({ sourceSeq: source })
    append('turn/start', { turn: 1 }, {})
    const step = session.seq
    const blocks = [{ type: 'reasoning', text: 'private' }, { type: 'text', text: 'I will inspect the evidence.' },
      { type: 'tool-call', id: 'read', name: mode === 'search' ? 'context_staging_search' : 'context_staging_read', arguments: JSON.stringify({ id }) }]
    if (mode === 'other-tool') blocks.push({ type: 'tool-call', id: 'other', name: 'other', arguments: '{}' })
    if (mode === 'unknown') blocks.push({ type: 'unknown' })
    const a = append('assistant/message', { turn: 1, step, message: { role: mode === 'role' ? 'user' : 'assistant', content: blocks } })
    let content = mode === 'search' ? [{ type: 'text', text: JSON.stringify(await h.search({ id }, session, 'read')) }]
      : await h.read(id, session, undefined, mode === 'card' ? 'card' : 'evidence', 'read')
    if (mode === 'changed') content = [{ type: 'text', text: 'unverified' }]
    const b = append('tool/result', { turn: 1, step, interrupted: mode === 'interrupted', message: { role: 'tool', source: { callId: mode === 'ownership' ? 'other' : 'read' }, isError: mode === 'failure', content } })
    if (mode === 'other-tool') result(a, 'other', false, [{ type: 'text', text: 'other result' }])
    if (mode === 'retained') {
      call('retain')
      await h.phase({ action: 'submit', startSeq: a, endSeq: b, conclusion: 'Retained.', retainSeqs: [b] })
    }
    if (mode === 'small') h.meter.estimateMessage = () => 1
    const reply = append('assistant/message', { turn: 1, stream: [{ chunk: { type: 'finish', reason: { kind: mode === 'unfinished' ? 'max-tokens' : 'stop' } } }], message: { role: 'assistant', content: [{ type: 'text', text: 'Checked.' }] } })
    await h.turnStopping(1, new AbortController().signal)
    append('turn/end', { turn: 1, reason: { kind: mode === 'unfinished' ? 'aborted' : 'completed' } }, {})
    await new Promise(resolve => setImmediate(resolve))
    assert(session.surface.nodes.includes(a) && session.surface.nodes.includes(reply), mode)
    assert.equal(session.surface.nodes.includes(b), mode !== 'ok', mode)
    if (mode === 'ok') {
      const replacement = log.find(event => event.surfaceOp?.startSeq === b)
      assert.equal(replacement.type, 'tool/result')
      assert.equal(replacement.data.message.source.callId, 'read')
      assert.match(replacement.data.message.content[0].text, /Original omitted/)
      assert.deepEqual(await h.read(id), log[source].data.message.content)
    }
  }
})

test('repeated full readbacks release every verified copy at each completed turn', async t => {
  const h = phaseFixture(t)
  const { append, call, result, session } = h
  const sourceSeq = result(call('source-repeat'), 'source-repeat')
  call('save-repeat')
  const { id } = await h.stage({ sourceSeq })
  const openAndAnswer = async turn => {
    append('turn/start', { turn }, {})
    const callId = `read-${turn}`
    const start = append('assistant/message', { turn, step: session.seq, message: { role: 'assistant', content: [
      { type: 'tool-call', id: callId, name: 'context_staging_read', arguments: JSON.stringify({ id }) },
    ] } })
    const blocks = await h.read(id, session, undefined, 'evidence', callId)
    assert.deepEqual(blocks, original)
    const seq = append('tool/result', { turn, step: start, message: {
      role: 'tool', source: { callId }, toolCallId: callId, content: blocks,
    } })
    await h.preStep()
    append('assistant/message', { turn, message: { role: 'assistant', content: [{ type: 'text', text: 'Evidence checked.' }] } })
    await h.turnStopping(turn, new AbortController().signal)
    append('turn/end', { turn, reason: { kind: 'completed' } }, {})
    await new Promise(resolve => setImmediate(resolve))
    return seq
  }
  for (const turn of [1, 2, 3]) assert.equal(session.surface.nodes.includes(await openAndAnswer(turn)), false)
})

test('only a standalone PTC readback displaying the exact archived block may retire', async t => {
  for (const mode of ['exact', 'extra-tool', 'extra-output', 'wrong-id']) {
    const h = phaseFixture(t)
    const { append, session, call, result } = h
    const sourceSeq = result(call('source'), 'source', false, [original[0]])
    call('save')
    const { id } = await h.stage({ sourceSeq })
    append('turn/start', { turn: 1 }, {})
    const a = call('outer')
    const content = await h.read(id, session, undefined, 'evidence', 'inner')
    const dispatch = { parentCallId: 'outer', subCallId: mode === 'wrong-id' ? 'other' : 'inner', name: 'context_staging_read', content, isError: false }
    append('tool/ptc-dispatch', dispatch, {})
    if (mode === 'extra-tool') append('tool/ptc-dispatch', { ...dispatch, name: 'other' }, {})
    const b = result(a, 'outer', false, [{ type: 'text', text: content[0].text + (mode === 'extra-output' ? 'more' : '\n') }])
    append('assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } })
    await h.turnStopping(1, new AbortController().signal)
    append('turn/end', { turn: 1, reason: { kind: 'completed' } }, {})
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(session.surface.nodes.includes(a), mode !== 'exact', mode)
    assert.equal(session.surface.nodes.includes(b), mode !== 'exact', mode)
    assert.deepEqual(await h.read(id), content)
  }
})

test('native staging leaves a marginal result intact when the receipt would consume its savings', async t => {
  const h = phaseFixture(t)
  const seq = h.result(h.call('source'), 'source')
  const step = h.session.seq
  h.append('assistant/message', { turn: 1, step, message: { role: 'assistant', content: [
    { type: 'tool-call', id: 'save', name: 'context_staging_stage', arguments: '{}' },
  ] } })
  const before = [...h.session.surface.nodes]
  h.meter.estimateMessage = message => message.role === 'user' ? 8 : message.content === original ? 100 : 95
  await assert.rejects(h.stage({ sourceSeq: seq }), /less context/)
  assert.deepEqual(h.session.surface.nodes, before)
  assert.deepEqual((await h.cards('?sessionId=' + h.session.id)).body.cards, [])
})

test('a completed final reply retires a native save with reasoning before reopening, but never user-visible prose or interrupted work', async t => {
  for (const mode of ['normal', 'plain', 'prose', 'stopped', 'failed', 'new-input', 'native-prune', 'retry', 'unconfirmed']) {
    const h = phaseFixture(t)
    const { session, append, log, call, result } = h
    append('turn/start', { turn: 1 }, {})
    const seq = result(call('source'), 'source')
    const content = [{ type: 'tool-call', id: 'stage', name: 'context_staging_stage', arguments: '{}' }]
    if (mode !== 'plain') content.unshift({ type: 'reasoning', text: 'internal' })
    if (mode === 'prose') content.unshift({ type: 'text', text: 'Keep my explanation.' })
    const a = append('assistant/message', { turn: 1, step: session.seq, message: { role: 'assistant', content } })
    if (mode === 'unconfirmed') h.services.sessions.flush = async () => false
    const { id } = await h.stage({ sourceSeq: seq })
    const b = result(a, 'stage', false, [{ type: 'text', text: `Saved output ${id}.` }])
    await h.preStep()
    assert(session.surface.nodes.includes(b))
    const final = mode !== 'retry' && append('assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Finished.' }] } })
    const originalLog = JSON.stringify(log)
    const controller = new AbortController()
    h.turnStopping(1, controller.signal)
    append('turn/end', { turn: 1, reason: { kind: mode === 'failed' ? 'error' : 'completed' } }, {})
    if (mode === 'new-input') append('user/message', { role: 'user', content: [{ type: 'text', text: 'Change task.' }] })
    if (mode === 'stopped') controller.abort()
    if (mode === 'native-prune') append('compaction/start', { compactionId: 'host' }, {})
    await new Promise(resolve => setImmediate(resolve))
    const keep = !['normal', 'plain'].includes(mode)
    assert.equal(session.surface.nodes.includes(a), keep, mode)
    assert.equal(session.surface.nodes.includes(b), keep, mode)
    if (final) assert(session.surface.nodes.includes(final))
    assert.equal(JSON.stringify(log.slice(0, (final || b) + 1)), originalLog)
    h.reopen(true)
    assert.deepEqual(await h.read(id), original)
  }
})

test('a rejected batch preserves both sides of a user message and can be resubmitted', async t => {
  const { session, append, call, result, phase, log } = phaseFixture(t)
  const first = call('before')
  result(first, 'before')
  const user = append('user/message', { role: 'user', content: [{ type: 'text', text: 'Keep this correction.' }] })
  const second = call('after')
  result(second, 'after')
  call('submit')
  const originalSurface = [...session.surface.nodes]
  const originalAppend = session.append
  const args = { action: 'submit', startSeq: first, conclusion: 'Evidence confirmed.', retainSeqs: [] }
  session.append = () => { throw new Error('Rejected by fixture') }
  const rejected = await phase(args)
  assert.match(rejected.reason, /session rejected/i)
  assert.deepEqual(session.surface.nodes, originalSurface)
  session.append = originalAppend
  const receipt = await phase(args)
  assert.equal(receipt.status, 'committed')
  assert.deepEqual(receipt.committed.map(item => item.startSeq), [first, second])
  assert.deepEqual([...new Set(receipt.committed.map(item => item.id))], rejected.savedIds)
  assert.equal(session.surface.nodes[1], user)
  assert.equal(session.surface.nodes.filter(seq => log[seq].data.content?.[0]?.text.includes(args.conclusion)).length, 1)
})

test('explicit ranges stage A and B while preserving the intervening Git interaction and instruction', async t => {
  const { session, append, call, result, phase, read, log } = phaseFixture(t)
  const first = call('investigate-A')
  const firstResult = result(first, 'investigate-A')
  const instruction = append('user/message', { role: 'user', content: [{ type: 'text', text: 'Check Git, then investigate B.' }] })
  const git = call('git-query')
  const gitResult = result(git, 'git-query')
  const second = call('investigate-B')
  const secondResult = result(second, 'investigate-B')
  const active = call('submit')
  const rangeA = { startSeq: first, endSeq: firstResult }
  const rangeB = { startSeq: second, endSeq: secondResult }
  const conclusion = 'Investigations A and B reached a conclusion.'
  const readEvents = session.readEvents
  const reads = []
  session.readEvents = async (start, end) => {
    reads.push([start, end])
    return readEvents(start, end)
  }
  const args = { action: 'submit', ranges: [rangeB, rangeA], conclusion, retainSeqs: [] }
  assert.match((await phase({ ...args, startSeq: first })).reason, /cannot be combined/i)
  assert.match((await phase({ ...args, ranges: [rangeA, rangeA] })).reason, /overlap/i)
  assert.match((await phase({ ...args, retainSeqs: [gitResult] })).reason, /retention inside/i)
  assert.deepEqual(reads, [])
  const receipt = await phase(args)
  assert.deepEqual(reads, [[first, firstResult + 1], [second, secondResult + 1]])
  session.readEvents = readEvents
  assert.equal(receipt.status, 'committed')
  assert.deepEqual(receipt.skipped, [])
  assert.deepEqual(receipt.committed.map(({ startSeq, endSeq }) => ({ startSeq, endSeq })), [rangeA, rangeB])
  const [{ id }] = receipt.committed
  assert.equal(receipt.committed[1].id, id)
  const [reference, ...rest] = session.surface.nodes
  const card = rest.at(-2)
  assert.deepEqual(rest, [instruction, git, gitResult, card, active])
  assert.match(log[reference].data.content[0].text, new RegExp(id))
  assert.doesNotMatch(log[reference].data.content[0].text, /reached a conclusion/)
  assert.match(log[card].data.content[0].text, /reached a conclusion/)
  const recovered = (await read(id)).map(block => block.text).join('\n')
  assert.match(recovered, /CODE-investigate-A/)
  assert.match(recovered, /CODE-investigate-B/)
  assert.doesNotMatch(recovered, /CODE-git-query|Check Git/)
  if (resolveHost) {
    const messages = await projectHostMessages(session, log)
    assert.deepEqual(messages.map(message => message.role), ['user', 'user', 'assistant', 'tool', 'user', 'assistant'])
    assert.equal(messages[1].content[0].text, 'Check Git, then investigate B.')
    assert.equal(messages[2].content[0].id, 'git-query')
    assert.equal(messages[3].source.callId, 'git-query')
    assert.deepEqual(messages[3].content, original)
    assert.doesNotMatch(JSON.stringify(messages), /CODE-investigate-[AB]/)
  }
})

test('stale and split groups stay in place while an independent range commits', async t => {
  const { session, append, call, result, phase } = phaseFixture(t)
  const stale = call('stale')
  const staleResult = result(stale, 'stale')
  const neighbour = call('neighbour')
  const neighbourResult = result(neighbour, 'neighbour')
  const split = call('split1', 'split2')
  const splitFirst = result(split, 'split1')
  const splitSecond = result(split, 'split2')
  const good = call('good')
  const goodResult = result(good, 'good')
  const modified = append('tool/result', { message: { role: 'tool', source: { callId: 'stale' }, content: [{ type: 'text', text: 'native prune' }] } }, {
    surfaceOp: { op: 'replace', startSeq: staleResult, endSeq: staleResult }, sourceEventSeqs: [staleResult],
  })
  const active = call('submit')
  const staleRange = { startSeq: stale, endSeq: neighbourResult }
  const firstHalf = { startSeq: split, endSeq: splitFirst }
  const secondHalf = { startSeq: splitSecond, endSeq: splitSecond }
  const goodRange = { startSeq: good, endSeq: goodResult }
  const expired = { startSeq: active + 1, endSeq: active + 1 }
  const args = { action: 'submit', ranges: [expired, goodRange, secondHalf, staleRange, firstHalf], conclusion: 'Evidence confirmed.', retainSeqs: [] }
  const receipt = await phase(args)
  assert.equal(receipt.status, 'committed')
  assert.deepEqual(receipt.committed.map(({ startSeq, endSeq }) => ({ startSeq, endSeq })), [goodRange])
  assert.deepEqual(receipt.skipped.map(({ startSeq, endSeq }) => ({ startSeq, endSeq })), [staleRange, firstHalf, secondHalf, expired])
  assert.match(receipt.skipped[0].reason, /current request surface/i)
  assert.match(receipt.skipped[1].reason, /incomplete/i)
  assert.match(receipt.skipped[2].reason, /without its initiating message/i)
  assert.match(receipt.skipped[3].reason, /outside observed/i)
  assert.deepEqual(session.surface.nodes.slice(0, -2), [stale, modified, neighbour, neighbourResult, split, splitFirst, splitSecond])
  assert.equal(session.surface.nodes.at(-1), active)
})

test('a normal turn end reuses an explicitly recorded conclusion for only its selected range', async t => {
  const { session, append, call, result, phase, log, read } = phaseFixture(t)
  append('turn/start', { turn: 1 }, {})
  const undecided = call('undecided')
  const undecidedResult = result(undecided, 'undecided')
  const settled = call('settled')
  const settledResult = result(settled, 'settled')
  const recording = call('record')
  const conclusion = 'Settled by checking the synthetic fixture.'
  const receipt = await phase({ action: 'record', ranges: [{ startSeq: settled, endSeq: settledResult }], conclusion })
  assert.equal(receipt.status, 'registered')
  result(recording, 'record')
  const final = append('assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } })
  append('turn/end', { turn: 1, reason: { kind: 'completed' } }, {})
  assert(session.surface.nodes.includes(settledResult))
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  const [keptCall, keptResult, card, , , keptFinal] = session.surface.nodes
  assert.deepEqual([keptCall, keptResult, keptFinal], [undecided, undecidedResult, final])
  assert.equal(log[card].sourceEventSeqs.join(','), [settled, settledResult].join(','))
  assert.match(log[card].data.content[0].text, /Settled by checking the synthetic fixture/)
  const id = log[card].data.id.match(/cs-[a-f0-9-]{36}/)[0]
  assert((await read(id)).some(block => block.text === original[0].text))
  append('turn/end', { turn: 1, reason: { kind: 'completed' } }, {})
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(log.filter(event => event.data.source?.kind === 'context-staging').length, 1)
})

test('an explicit empty retention list keeps user constraints, failed operations and evidence in the conclusion', async t => {
  const { session, append, call, result, phase, log } = phaseFixture(t)
  const user = append('user/message', { role: 'user', content: [{ type: 'text', text: 'Keep the source files unchanged.' }] })
  append('turn/start', { turn: 1 }, {})
  const failure = call('failed')
  const failureResult = result(failure, 'failed', true)
  const good = call('confirmed')
  const endSeq = result(good, 'confirmed')
  call('record')
  const conclusion = 'Read fixture only. No files were changed. Checksum evidence: 7c643ea1.'
  const args = { action: 'record', startSeq: user, endSeq, conclusion }
  assert.equal((await phase(args)).status, 'skipped')
  assert.equal((await phase({ ...args, retainSeqs: [] })).status, 'registered')
  append('turn/end', { turn: 1, reason: { kind: 'completed' } }, {})
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(session.surface.nodes.slice(0, 3), [user, failure, failureResult])
  assert.match(log[session.surface.nodes[3]].data.content[0].text, /No files were changed. Checksum evidence: 7c643ea1./)
})

test('automatic staging skips ineligible turns and yields to native compaction', async t => {
  for (const scenario of ['unrecorded', 'unowned', 'disabled', 'aborted', 'error', 'blocked', 'new-user', 'native-compaction']) {
    const { session, append, call, result, phase } = phaseFixture(t, { autoStage: scenario !== 'disabled' })
    append('turn/start', { turn: 1 }, {})
    const startSeq = call('official-omission')
    const endSeq = result(startSeq, 'official-omission')
    call('record')
    const status = ['unowned', 'disabled'].includes(scenario) ? 'skipped' : 'registered'
    if (scenario !== 'unrecorded') {
      const ranges = scenario === 'unowned' ? undefined : [{ startSeq, endSeq }]
      assert.equal((await phase({ action: 'record', ranges, conclusion: 'Investigation confirmed.' })).status, status)
    }
    const kind = ['aborted', 'error', 'blocked'].includes(scenario) ? scenario : 'completed'
    let reads = 0
    session.readEvents = async () => { reads++; return [] }
    if (scenario === 'native-compaction') append('compaction/start', { compactionId: 'automatic-fixture', turn: 1 }, {})
    append('turn/end', { turn: 1, reason: { kind } }, {})
    if (scenario === 'new-user') append('user/message', { role: 'user', content: [{ type: 'text', text: 'Switch task.' }] })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(reads, 0, scenario)
    assert(session.surface.nodes.includes(endSeq), scenario)
  }
})

test('a stop after normal turn-end snapshot storage prevents automatic publication', async t => {
  const { session, append, call, result, phase, turnStopping } = phaseFixture(t)
  const controller = new AbortController()
  append('turn/start', { turn: 1 }, {})
  const startSeq = call('recorded')
  const endSeq = result(startSeq, 'recorded')
  call('record')
  assert.equal((await phase({ action: 'record', ranges: [{ startSeq, endSeq }], conclusion: 'Confirmed.' })).status, 'registered')
  const requestContext = session.requestContext
  session.requestContext = () => {
    queueMicrotask(() => controller.abort())
    return requestContext()
  }
  turnStopping(1, controller.signal)
  append('turn/end', { turn: 1, reason: { kind: 'completed' } }, {})
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert(controller.signal.aborted)
  assert(session.surface.nodes.includes(endSeq))
})

function batchPhase(harness, name, netTokens) {
  const { call, result, phase } = harness
  const startSeq = call(name)
  const conclusion = `Checked ${name}.`
  // The fixture meter counts serialized block characters. Include call and card overhead.
  const endSeq = result(startSeq, name, false, [{ type: 'text', text: 'x'.repeat(netTokens + 45 - name.length) }])
  call('submit')
  return { startSeq, endSeq, submit: (options = {}) => phase({ ...options, action: 'submit', startSeq, endSeq, conclusion, retainSeqs: [] }) }
}

test('parent surfaces omit the child directory but explicit readback preserves it across reopen', async t => {
  const h = phaseFixture(t)
  const childIds = []
  for (const label of ['one', 'two', 'three']) {
    const phase = batchPhase(h, label, 500)
    const receipt = await h.phase({ action: 'submit', startSeq: phase.startSeq, endSeq: phase.endSeq,
      conclusion: `${label} findings. `.repeat(12), retainSeqs: [] })
    childIds.push(receipt.committed[0].id)
  }
  const parent = await h.merge({ action: 'submit', childIds, conclusion: 'Combined findings.' })
  const text = h.log.at(-1).data.content[0].text
  assert.match(text, /Child cards: 3/)
  for (const id of childIds) assert(!text.includes(id))
  h.reopen(true)
  const full = (await h.readCard(parent.id))[0].text
  assert(full.includes(childIds.join(', ')))
  assert.match(full, /Combined findings/)
})

test('a recorded phase waits for batch savings and keeps its excerpts and task metadata', async t => {
  const harness = phaseFixture(t, { batchMinTokens: 2000, batchMaxTokens: 2000 })
  const { session, append, call, result, phase, merge, log } = harness
  append('turn/start', { turn: 1 }, {})
  const startSeq = call('recorded')
  const endSeq = result(startSeq, 'recorded', false, [{ type: 'text', text: `Keep this evidence.\n${'x'.repeat(1500)}` }])
  call('record')
  const task = 'Fixture investigation'
  const fact = 'Constraint: preserve the original units.'
  const receipt = await phase({
    action: 'record', conclusion: 'Fixture checked.', task, carry: [fact],
    ranges: [{ startSeq, endSeq }], retain: [{ sourceSeq: endSeq, block: 1, startLine: 1, endLine: 1 }],
  })
  assert.equal(receipt.status, 'registered')
  append('turn/end', { turn: 1, reason: { kind: 'completed' } }, {})
  await new Promise(resolve => setImmediate(resolve))
  assert(session.surface.nodes.includes(endSeq))

  const second = await batchPhase(harness, 'second', 1200).submit({ task })
  assert.equal(second.status, 'committed')
  assert.equal(second.committed.length, 2)
  assert(!session.surface.nodes.includes(endSeq))
  const [recorded] = second.committed
  const candidates = await merge({ action: 'recommend', task })
  assert(candidates.candidates.some(({ id }) => id === recorded.id))
  const card = session.surface.nodes.map(seq => log[seq].data.content?.[0]?.text)
    .find(text => text?.startsWith(`Context staging card ${recorded.id}`))
  assert(card)
  assert(card.includes('Keep this evidence.'))
  assert(card.includes(fact))
})

test('phase batching accumulates to the default minimum and gives independent tasks separate cards', async t => {
  const harness = phaseFixture(t, {}, 20_000)
  const { session, read, merge } = harness
  const first = batchPhase(harness, 'alpha', 1999)
  const waiting = await first.submit({ task: 'alpha investigation' })
  assert.equal(waiting.status, 'registered')
  assert.equal(waiting.threshold, 2000)
  assert.equal(waiting.estimatedSaved, 1999)
  assert(session.surface.nodes.includes(first.endSeq))
  const duplicate = await first.submit({ task: 'unrelated investigation' })
  assert.equal(duplicate.status, 'skipped')
  assert(session.surface.nodes.includes(first.endSeq))
  const second = batchPhase(harness, 'bravo', 1)
  const receipt = await second.submit({ task: 'bravo investigation' })
  assert.equal(receipt.status, 'committed')
  assert.equal(receipt.estimatedSaved, 2000)
  assert.equal(receipt.committed.length, 2)
  const [a, b] = receipt.committed
  assert.notEqual(a.id, b.id)
  assert.deepEqual((await merge({ action: 'recommend', task: 'alpha investigation' })).candidates, [{ id: a.id }])
  assert.deepEqual((await merge({ action: 'recommend', task: 'bravo investigation' })).candidates, [{ id: b.id }])
  assert.deepEqual((await merge({ action: 'recommend', task: 'unrelated investigation' })).candidates, [])
  assert.match(JSON.stringify(await read(a.id)), /CODE-alpha/)
  assert.doesNotMatch(JSON.stringify(await read(a.id)), /CODE-bravo/)
  assert.match(JSON.stringify(await read(b.id)), /CODE-bravo/)
})

test('a batch preserves excerpt costs and every phase position for parent merges', async t => {
  const harness = phaseFixture(t, {})
  const { call, result, phase, merge, log, session, readCard } = harness
  const task = 'fixture investigation'
  const excerpt = 'first retained line  \r\n'
  function addRange(name, size) {
    const startSeq = call(name)
    const endSeq = result(startSeq, name, false, [{ type: 'text', text: `${name === 'first' ? excerpt : name + '\n'}${'x'.repeat(size)}` }])
    call('submit')
    return { startSeq, endSeq }
  }
  const first = addRange('first', 800)
  const second = addRange('second', 800)
  const carry = ['Retain the calibration constraint.']
  const retain = { sourceSeq: first.endSeq, block: 1, startLine: 1, endLine: 1 }
  const waiting = await phase({ action: 'submit', ranges: [first, second], task, carry,
    conclusion: 'The first two investigations confirmed their findings. '.repeat(3), retainSeqs: [], retain: [retain, retain] })
  assert.equal(waiting.status, 'registered')
  const third = addRange('third', 1500)
  const receipt = await phase({ action: 'submit', ...third, task,
    conclusion: 'The third investigation confirmed its findings. '.repeat(3), retainSeqs: [] })
  assert.equal(receipt.status, 'committed')
  const [reference, mainCard, otherCard] = log.filter(event => event.data.source?.kind === 'context-staging')
  assert.match(reference.data.content[0].text, /PTC evidence archived/)
  assert.equal(mainCard.data.content[0].text.split('first retained line').length, 2)
  const estimate = content => JSON.stringify(content).length
  const savings = events => events.reduce((sum, event) => sum +
    event.sourceEventSeqs.reduce((original, seq) => original + estimate(log[seq].data.message.content), 0)
    - estimate(event.data.content), 0)
  assert.equal(waiting.estimatedSaved, savings([reference, mainCard]))
  assert.equal(receipt.estimatedSaved, savings([reference, mainCard, otherCard]))
  const childIds = [...new Set(receipt.committed.map(({ id }) => id))]
  const { candidates } = await merge({ action: 'recommend', task })
  assert.deepEqual(candidates.map(({ id }) => id), childIds.toReversed())
  const parent = await merge({ action: 'submit', childIds, conclusion: 'The investigations agree.' })
  assert.deepEqual(parent.children, childIds)
  assert(session.surface.nodes.every(seq => ![reference.seq, mainCard.seq, otherCard.seq].includes(seq)))
  assert.match(log.at(-1).data.content[0].text, /Retain the calibration constraint/)
  const exact = mainCard.data.content[0].text.split('\n').find(line => line.startsWith(`Session event ${first.endSeq}, displayed block 1, lines 1–1 of 2; SHA-256 `)) + '\n' + excerpt
  assert((await readCard(parent.id))[0].text.includes(exact))

  const next = await batchPhase(harness, 'fourth', 2100).submit({ task })
  const grandparent = await merge({ action: 'submit', childIds: [parent.id, next.committed[0].id], conclusion: 'The evidence agrees.' })
  const current = log.at(-1).data.content[0].text
  assert.equal(current.split(exact).length, 2)
  const expanded = (await readCard(grandparent.id))[0].text
  assert.equal(expanded.split(exact).length, 2)
  assert(expanded.includes(grandparent.children.join(', ')))
  assert(!current.includes(parent.id))
})

test('legacy phase excerpts can be inherited but legacy parents with uncertain retention remain live', async t => {
  const harness = phaseFixture(t)
  const { call, result, phase, merge, session, snapshotPath, readCard } = harness
  const task = 'legacy merge'
  const startSeq = call('legacy')
  const text = 'Retain this exactly.  \r\n'
  const endSeq = result(startSeq, 'legacy', false, [{ type: 'text', text: text + 'x'.repeat(850) }])
  call('submit')
  const first = await phase({ action: 'submit', startSeq, endSeq, retainSeqs: [], task,
    retain: [{ sourceSeq: endSeq, block: 1, startLine: 1, endLine: 1 }], conclusion: 'The first investigation verified a distinct prerequisite. '.repeat(2) })
  const id = first.committed[0].id
  const legacy = id => {
    const connection = new DatabaseSync(snapshotPath)
    try {
      connection.prepare("UPDATE snapshots SET content = json_remove(content, '$.excerpts') WHERE session_id = ? AND id = ?").run(session.id, id)
    } finally { connection.close() }
  }
  legacy(id)
  const second = await batchPhase(harness, 'second', 600).submit({ task })
  const childIds = [id, second.committed[0].id]
  const before = [...session.surface.nodes]
  await assert.rejects(merge({ action: 'submit', childIds, conclusion: 'The findings agree and are consistent with the investigation. '.repeat(3) }), /use less context/)
  assert.deepEqual(session.surface.nodes, before)
  const parent = await merge({ action: 'submit', childIds, conclusion: 'Agreed.' })
  assert((await readCard(parent.id))[0].text.includes(text))
  legacy(parent.id)
  const next = await batchPhase(harness, 'next', 600).submit({ task })
  const surface = [...session.surface.nodes]
  assert(!(await merge({ action: 'recommend', task })).candidates.some(item => item.id === parent.id))
  await assert.rejects(merge({ action: 'submit', childIds: [parent.id, next.committed[0].id], conclusion: 'The findings agree.' }), /retained excerpts/)
  assert.deepEqual(session.surface.nodes, surface)
})

test('the effective route window sets the ratio threshold within both configured bounds', async t => {
  for (const [window, options, threshold] of [
    [1_000_000, {}, 8000],
    [80_000, {}, 4000],
    [10, { batchRatio: 0.1, batchMinTokens: 50, batchMaxTokens: 300 }, 50],
    [2500, { batchRatio: 0.1, batchMinTokens: 50, batchMaxTokens: 300 }, 250],
    [5000, { batchRatio: 0.1, batchMinTokens: 50, batchMaxTokens: 300 }, 300],
  ]) {
    const harness = phaseFixture(t, options, window)
    const phase = batchPhase(harness, 'alpha', threshold - 1)
    const receipt = await phase.submit()
    assert.equal(receipt.status, 'registered')
    assert.equal(receipt.threshold, threshold)
    assert.equal(receipt.estimatedSaved, threshold - 1)
    assert.equal((await batchPhase(harness, 'bravo', 1).submit()).status, 'committed')
  }
})

test('partial overlap registers only the unclaimed group and rereads no queued range at commit', async t => {
  const harness = phaseFixture(t, {})
  const { session, phase } = harness
  const first = batchPhase(harness, 'alpha', 1000)
  assert.equal((await first.submit()).estimatedSaved, 1000)
  const second = batchPhase(harness, 'bravo', 1000)
  const reads = []
  const read = session.readEvents
  session.readEvents = async (start, end) => {
    reads.push([start, end])
    return read(start, end)
  }
  const receipt = await phase({
    action: 'submit', conclusion: 'Checked bravo.', retainSeqs: [],
    ranges: [first, second].map(({ startSeq, endSeq }) => ({ startSeq, endSeq })),
  })
  assert.equal(receipt.estimatedSaved, 2000)
  assert.equal(receipt.committed.length, 2)
  assert.match(receipt.skipped[0].reason, /already registered/)
  assert.deepEqual(reads, [[first.startSeq, first.endSeq + 1], [second.startSeq, second.endSeq + 1]])
})

test('a native replacement revokes queued savings before a later submission', async t => {
  const harness = phaseFixture(t, {})
  const { append, session } = harness
  const first = batchPhase(harness, 'alpha', 1999)
  assert.equal((await first.submit()).status, 'registered')
  const pruned = append('tool/result', { message: { role: 'tool', content: [{ type: 'text', text: 'Native preview' }] } }, {
    surfaceOp: { op: 'replace', startSeq: first.endSeq, endSeq: first.endSeq }, sourceEventSeqs: [first.endSeq],
  })
  const next = batchPhase(harness, 'bravo', 1)
  assert.equal((await next.submit()).estimatedSaved, 1)
  const last = batchPhase(harness, 'third', 1999)
  const receipt = await last.submit()
  assert.deepEqual(receipt.committed.map(item => item.startSeq), [next.startSeq, last.startSeq])
  assert(session.surface.nodes.includes(pruned))
  assert(session.surface.nodes.includes(first.startSeq))
})

test('a queued phase whose visible projection changes loses its savings at the commit check', async t => {
  const harness = phaseFixture(t, {})
  const { session } = harness
  const first = batchPhase(harness, 'alpha', 1999)
  assert.equal((await first.submit()).status, 'registered')
  const derive = session.deriveEventMessage
  session.deriveEventMessage = event => event.seq === first.endSeq
    ? { ...derive(event), content: [{ type: 'text', text: 'Projected preview' }] } : derive(event)
  const second = batchPhase(harness, 'bravo', 1)
  const waiting = await second.submit()
  assert.equal(waiting.status, 'registered')
  assert.equal(waiting.estimatedSaved, 1)
  assert.match(waiting.skipped[0].reason, /changed on the current request surface/)
  assert(session.surface.nodes.includes(first.endSeq))
  assert(session.surface.nodes.includes(second.endSeq))
})

test('a user message during selected reads cancels that phase without counting it', async t => {
  const harness = phaseFixture(t, {})
  const { append, session } = harness
  const first = batchPhase(harness, 'alpha', 1999)
  const read = session.readEvents
  session.readEvents = async (start, end) => {
    const events = await read(start, end)
    append('user/message', { role: 'user', content: [{ type: 'text', text: 'Wait for my correction.' }] })
    return events
  }
  assert.match((await first.submit()).reason, /user message arrived/)
  session.readEvents = read
  const second = batchPhase(harness, 'bravo', 1)
  assert.equal((await second.submit()).estimatedSaved, 1)
  assert(session.surface.nodes.includes(first.endSeq))
})

test('a message after batch snapshots are saved keeps evidence and revalidates candidates on retry', async t => {
  const harness = phaseFixture(t, {})
  const { append, log, merge, read, session } = harness
  const first = batchPhase(harness, 'alpha', 1999)
  const second = batchPhase(harness, 'bravo', 1)
  assert.equal((await first.submit({ task: 'alpha' })).status, 'registered')
  const requestContext = session.requestContext
  session.requestContext = () => {
    queueMicrotask(() => append('user/message', { role: 'user', content: [{ type: 'text', text: 'Keep this correction.' }] }))
    return requestContext()
  }
  const canceled = await second.submit({ task: 'bravo' })
  session.requestContext = requestContext
  assert.equal(canceled.status, 'skipped')
  assert.match(canceled.reason, /user message arrived/)
  assert.equal(canceled.savedIds.length, 2)
  assert(session.surface.nodes.includes(first.endSeq))
  assert(session.surface.nodes.includes(second.endSeq))
  assert.match(JSON.stringify(await read(canceled.savedIds[0])), /CODE-alpha/)
  assert.deepEqual((await merge({ action: 'recommend', task: 'alpha' })).candidates, [])
  const committed = await second.submit({ task: 'bravo' })
  assert.equal(committed.status, 'committed')
  assert.deepEqual(committed.committed.slice(0, 2).map(item => item.id), canceled.savedIds)
  append('user/message', { role: 'user', content: [{ type: 'text', text: 'Continue after commit.' }] })
  assert.equal(log.filter(event => event.data.source?.kind === 'context-staging').length, 2)
  assert.equal((await first.submit()).status, 'skipped')
  assert.deepEqual((await merge({ action: 'recommend', task: 'alpha' })).candidates, [{ id: canceled.savedIds[0] }])
})

test('pressure yields to native replacement after saving and retains independent candidates', async t => {
  const harness = pressureFixture(t)
  const { append, log, meter, preStep, pressure, read, session } = harness
  const first = batchPhase(harness, 'alpha', 1000)
  const second = batchPhase(harness, 'bravo', 500)
  assert.equal((await first.submit()).status, 'registered')
  assert.equal((await second.submit()).status, 'registered')
  pressure(560)
  const measure = meter.measure
  let nativeSeq
  meter.measure = () => {
    queueMicrotask(() => {
      nativeSeq = append('tool/result', { message: { role: 'tool', content: [{ type: 'text', text: 'Native preview' }] } }, {
        surfaceOp: { op: 'replace', startSeq: first.endSeq, endSeq: first.endSeq }, sourceEventSeqs: [first.endSeq],
      })
    })
    return measure()
  }
  await preStep()
  meter.measure = measure
  assert(session.surface.nodes.includes(nativeSeq))
  assert(session.surface.nodes.includes(second.endSeq))
  assert.equal(log.filter(event => event.data.source?.kind === 'context-staging').length, 0)
  await preStep()
  const cards = log.filter(event => event.data.source?.kind === 'context-staging')
  assert.equal(cards.length, 1)
  const id = cards[0].data.id.match(/^cs-[a-f0-9-]{36}/)[0]
  assert.match(JSON.stringify(await read(id)), /CODE-bravo/)
  assert(session.surface.nodes.includes(nativeSeq))
})

test('a later explicit retention protects an earlier queued phase source', async t => {
  const harness = phaseFixture(t, {})
  const { phase, session } = harness
  const first = batchPhase(harness, 'alpha', 1999)
  assert.equal((await first.submit()).status, 'registered')
  const second = batchPhase(harness, 'bravo', 1)
  const receipt = await phase({
    action: 'submit', conclusion: 'Checked bravo.', retainSeqs: [first.endSeq],
    ranges: [first, second].map(({ startSeq, endSeq }) => ({ startSeq, endSeq })),
  })
  assert.equal(receipt.status, 'registered')
  assert(session.surface.nodes.includes(first.endSeq))
})

function pressureFixture(t, config = {}) {
  const harness = phaseFixture(t, config)
  const { session, services, meter } = harness
  const header = { config: { provider: 'local', model: 'fixture', maxTokens: 200 } }
  session.requestHeader = () => header
  services.compaction = { config: { auto: true, thresholdRatio: 0.95, headroomTokens: 100, retainRatio: 0.25, modelPolicies: [] } }
  services.llm = { async resolveModelInfo() { return { context: { contextWindow: 1000 }, defaultMaxTokens: 50 } } }
  let totalTokens = 559
  meter.measure = () => ({ totalTokens, logRevision: session.seq })
  return { ...harness, pressure: value => { totalTokens = value } }
}

test('pressure checks the batch once when it crosses 80% of the effective native limit', async t => {
  const harness = pressureFixture(t)
  const { merge, preStep, pressure, read, log, session } = harness
  const first = batchPhase(harness, 'alpha', 1000)
  const task = 'pressure investigation'
  const carry = ['Unverified: restart behavior.']
  assert.equal((await first.submit({ task, carry })).status, 'registered')
  await preStep()
  assert(session.surface.nodes.includes(first.endSeq))
  pressure(560)
  await preStep()
  const [card] = log.filter(event => event.data.source?.kind === 'context-staging')
  assert(card, 'crossing 560 tokens should stage the confirmed phase')
  assert(!session.surface.nodes.includes(first.endSeq))
  const id = card.data.id.match(/^cs-[a-f0-9-]{36}/)[0]
  assert.match(JSON.stringify(await read(id)), /CODE-alpha/)
  assert.match(card.data.content[0].text, /Unverified: restart behavior./)
  assert.deepEqual((await merge({ action: 'recommend', task })).candidates, [{ id }])

  const second = batchPhase(harness, 'bravo', 1000)
  assert.equal((await second.submit()).status, 'registered')
  pressure(650)
  await preStep()
  assert(session.surface.nodes.includes(second.endSeq))
  pressure(559)
  await preStep()
  pressure(560)
  await preStep()
  assert(!session.surface.nodes.includes(second.endSeq))
})

test('native compaction takes priority and continues with a single history hint', async t => {
  const harness = pressureFixture(t, { nativePressureRatio: 0.5 })
  const { append, call, log, phase, preStep, pressure, read, reopen, result, session, stage } = harness
  const archived = call('archived')
  const archivedResult = result(archived, 'archived')
  call('read-archived')
  const { id } = await stage({ sourceSeq: archivedResult })
  const expected = await read(id)
  const archivedCard = session.surface.nodes[1]
  const covered = batchPhase(harness, 'covered', 1000)
  const retained = batchPhase(harness, 'retained', 500)
  assert.equal((await covered.submit()).status, 'registered')
  assert.equal((await retained.submit()).estimatedSaved, 1500)
  pressure(351)
  const lifecycle = { compactionId: 'fixture-native', turn: 1 }
  const start = append('compaction/start', lifecycle, {})
  assert.match((await retained.submit()).reason, /compaction/i)
  await assert.rejects(stage({ sourceSeq: retained.endSeq }), /compaction/i)
  assert.equal((await preStep()).messages.length, 0)
  assert(session.surface.nodes.includes(covered.startSeq))
  assert(session.surface.nodes.includes(retained.startSeq))
  const shadowedSeqs = session.surface.nodes.slice(0, session.surface.nodes.indexOf(covered.endSeq) + 1)
  const summary = append('compaction/summary', { ...lifecycle, shadowedSeqs }, {})
  const checkpoint = append('user/message', {
    role: 'user', source: { kind: 'compact-checkpoint', compactionId: lifecycle.compactionId },
    content: [{ type: 'text', text: 'Native summary' }],
  }, { surfaceOp: { op: 'replace', startSeq: archived, endSeq: covered.endSeq },
    sourceEventSeqs: [start, summary, ...shadowedSeqs, retained.endSeq] })
  append('compaction/end', lifecycle, {})
  const decision = await preStep()
  assert.match(JSON.stringify(decision.messages), /context_staging_read/)
  assert.doesNotMatch(JSON.stringify(decision.messages), /fixture confirms the expected shape/)
  assert.equal(decision.messages.length, 1)
  assert(session.surface.nodes.includes(checkpoint))
  assert(!session.surface.nodes.includes(archivedCard))
  assert(!session.surface.nodes.includes(covered.endSeq))
  assert(session.surface.nodes.includes(retained.endSeq))
  assert.deepEqual(await read(id), expected)
  assert.equal((await preStep()).messages.length, 0)
  assert(!session.surface.nodes.includes(retained.endSeq))
  assert.equal(log.filter(event => event.surfaceOp?.op === 'replace' && event.data.source?.kind === 'context-staging').length, 1)
  reopen()
  assert.deepEqual(await read(id), expected)
})

test('confirmed children leave the request and can be traced after reopening', async t => {
  const { session, append, call, result, phase, read, log, reopen, merge } = phaseFixture(t)
  async function make(name, task, carry = []) {
    const startSeq = call(name)
    const endSeq = result(startSeq, name)
    call(`confirm-${name}`)
    const conclusion = `${name} child body. `.repeat(8)
    const receipt = await phase({ action: 'submit', startSeq, endSeq, conclusion, retainSeqs: [], task, carry })
    assert.equal(receipt.status, 'committed')
    return receipt.committed[0].id
  }
  const a = await make('A', 'investigate', ['Constraint: preserve the public API.'])
  const evidence = await read(a)
  const keep = append('user/message', { role: 'user', content: [{ type: 'text', text: 'Keep this user instruction.' }] })
  const separate = await make('Separate', 'another-task')
  const b = await make('B', 'investigate', ['Failure: initial check failed.', 'Unverified: restart behavior.'])
  const c = await make('C', 'investigate')
  const before = [...session.surface.nodes]
  const recommendation = await merge({ action: 'recommend', task: 'investigate' })
  assert.deepEqual(recommendation.candidates.map(item => item.id), [c, b, a])
  assert.deepEqual(session.surface.nodes, before)
  await assert.rejects(merge({ action: 'submit', childIds: [a, separate], conclusion: 'Mixed tasks.' }), /task/i)
  const submission = { action: 'submit', childIds: [a, b], conclusion: 'Verified local change.' }
  const lifecycle = { compactionId: 'merge-fixture-native', turn: 1 }
  const readEvents = session.readEvents
  session.readEvents = async (...range) => {
    session.readEvents = readEvents
    append('compaction/start', lifecycle, {})
    return readEvents(...range)
  }
  await assert.rejects(merge(submission), /compaction is in progress/i)
  assert.deepEqual(session.surface.nodes, before)
  await assert.rejects(merge(submission), /compaction is in progress/i)
  append('compaction/end', lifecycle, {})
  const { id: parent } = await merge(submission)
  const fromSurface = () => resolveHost ? projectHostMessages(session, log) : session.surface.nodes.map(seq => log[seq].data)
  const first = JSON.stringify(await fromSurface())
  assert.doesNotMatch(first, /A child body|B child body/)
  assert.match(first, /C child body|Separate child body/)
  assert.equal((first.match(/Verified local change/g) ?? []).length, 1)
  for (const fact of ['preserve the public API', 'initial check failed', 'restart behavior']) assert(first.includes(fact))
  assert(session.surface.nodes.includes(keep))
  reopen(true)
  assert.deepEqual(await read(a), evidence)
  const recoveredParent = JSON.stringify(await read(parent))
  assert(recoveredParent.includes(a) && recoveredParent.includes(b))
  assert.doesNotMatch(recoveredParent, /unique-visible-marker|A child body|B child body/)
  await assert.rejects(merge({ action: 'submit', childIds: [a, c], conclusion: 'Stale selection.' }), /current/i)
  const { id: root } = await merge({ action: 'submit', childIds: [parent, c], conclusion: 'Final conclusion.' })
  const final = JSON.stringify(await fromSurface())
  assert.match(final, /Final conclusion/)
  assert.doesNotMatch(final, /Verified local change|C child body/)
  assert.match(final, /Separate child body/)
  assert.match(final, /preserve the public API/)
  assert(JSON.stringify(await read(root)).includes(parent))
  await assert.rejects(read(root, { ...session, id: 'different-session' }), /not found/i)
})

test('deleting one historical card keeps its parent and snapshots shared by other cards', async t => {
  const { session, agent, phase, call, result, read, storage, merge, reopen } = phaseFixture(t)
  const display = [{ type: 'text', text: 'Shared display snapshot '.repeat(100) }]
  const derive = session.deriveEventMessage
  session.deriveEventMessage = event => event.type === 'tool/result' && event.surfaceOp === 'append'
    ? { ...derive(event), content: display } : derive(event)
  const ids = []
  for (const label of ['left', 'right']) {
    const startSeq = call(label)
    const endSeq = result(startSeq, label)
    call('confirm-' + label)
    const receipt = await phase({ action: 'submit', startSeq, endSeq, retainSeqs: [], conclusion: 'Child conclusion. '.repeat(12) })
    assert.equal(receipt.status, 'committed')
    ids.push(receipt.committed[0].id)
  }
  const { id: parent } = await merge({ action: 'submit', childIds: ids, conclusion: 'Shared conclusion.' })
  const relationship = await read(parent)
  const evidence = await read(ids[1])
  const surface = [...session.surface.nodes]
  const snapshotBytes = (await storage()).body.sessions[0].snapshotBytes
  assert.ok(snapshotBytes > 0)
  const remove = id => storage('DELETE', `?sessionId=${session.id}&scope=card&cardId=${id}`, { 'x-context-staging-confirm': 'delete-card' })
  agent.status = 'running'
  assert.equal((await remove(ids[0])).status, 409)
  agent.status = 'idle'
  assert.equal((await remove(ids[0])).status, 200)
  assert.deepEqual(await remove(ids[0]), { status: 404, body: { error: 'card' } })
  assert.equal((await storage()).body.sessions[0].snapshotBytes, snapshotBytes)
  reopen()
  await assert.rejects(read(ids[0]), /historical card may have been deleted/i)
  assert.deepEqual(await read(parent), relationship)
  assert.deepEqual(await read(ids[1]), evidence)
  assert.equal((await remove(ids[1])).body.sessions[0].snapshotBytes, 0)
  assert.deepEqual(await read(parent), relationship)
  assert.deepEqual(session.surface.nodes, surface)
})

test('merge skips a host-covered child and recovered evidence can be staged again', async t => {
  const { session, append, call, result, phase, read, merge } = phaseFixture(t)
  const ids = []
  for (const label of ['covered', 'left', 'right']) {
    const startSeq = call(label)
    const endSeq = result(startSeq, label)
    call('submit')
    const receipt = await phase({ action: 'submit', startSeq, endSeq, retainSeqs: [], conclusion: `Recorded ${label}. `.repeat(14) })
    ids.push(receipt.committed[0].id)
  }
  const covered = session.surface.nodes[0]
  const native = append('user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Host replacement.' }] }, {
    surfaceOp: { op: 'replace', startSeq: covered, endSeq: covered }, sourceEventSeqs: [covered],
  })
  const receipt = await merge({ action: 'submit', childIds: ids, conclusion: 'The two remaining stages are settled.' })
  assert.deepEqual(receipt.children, ids.slice(1))
  assert.deepEqual(receipt.skipped.map(item => item.id), [ids[0]])
  assert(session.surface.nodes.includes(native))

  const seq = call('recovered-evidence')
  const endSeq = append('tool/result', { turn: 1, step: seq, message: {
    role: 'tool', source: { callId: 'recovered-evidence' }, content: await read(ids[1]),
  } })
  call('submit-readback')
  const staged = await phase({ action: 'submit', startSeq: seq, endSeq, retainSeqs: [], conclusion: 'The earlier evidence was rechecked.' })
  assert.equal(staged.status, 'committed')
  assert((await read(staged.committed[0].id)).some(block => block.text === original[0].text))
})

test('merging individual tool-result cards keeps their initiating calls paired', async t => {
  const { session, call, result, stage, merge, log } = phaseFixture(t)
  const cards = []
  for (const label of ['left-result', 'right-result']) {
    const start = call(label)
    const sourceSeq = result(start, label)
    call('stage-result')
    cards.push(await stage({ sourceSeq, conclusion: `Finding for ${label}. `.repeat(9) }))
  }
  const receipt = await merge({ action: 'submit', childIds: cards.map(card => card.id), conclusion: 'Both results agree.' })
  assert(receipt.id)
  if (resolveHost) {
    const outgoing = await projectHostMessages(session, log)
    assert.deepEqual(outgoing.filter(message => message.role === 'tool').map(message => message.source.callId), ['left-result', 'right-result'])
    assert.doesNotMatch(JSON.stringify(outgoing), /Finding for left-result|Finding for right-result/)
    assert.equal((JSON.stringify(outgoing).match(/Both results agree/g) ?? []).length, 1)
  }
})

test('a projected merge child changing after save leaves the parent recoverable and children live', async t => {
  const harness = phaseFixture(t)
  const { session, phase, merge, meter, read } = harness
  const childIds = []
  for (const name of ['alpha', 'bravo']) {
    const { startSeq, endSeq } = batchPhase(harness, name, 800)
    const receipt = await phase({ action: 'submit', startSeq, endSeq, retainSeqs: [], task: 'same',
      conclusion: `The fixture confirmed ${name} and all of the underlying checks. `.repeat(4) })
    childIds.push(receipt.committed[0].id)
  }
  const childSeq = session.surface.nodes[0]
  const before = [...session.surface.nodes]
  const derive = session.deriveEventMessage
  const estimate = meter.estimateMessage
  meter.estimateMessage = message => {
    meter.estimateMessage = estimate
    queueMicrotask(() => {
      session.deriveEventMessage = event => event.seq === childSeq
        ? { ...derive(event), content: [{ type: 'text', text: 'Native projection changed.' }] } : derive(event)
    })
    return estimate(message)
  }
  const args = { action: 'submit', childIds, conclusion: 'Both local checks passed.' }
  let savedId
  await assert.rejects(merge(args), error => {
    savedId = error.message.match(/Saved parent (cs-[a-f0-9-]+)/)?.[1]
    return Boolean(savedId) && /surface changed/.test(error.message)
  })
  assert.deepEqual(session.surface.nodes, before)
  assert.match(JSON.stringify(await read(savedId)), /Both local checks passed/)
  session.deriveEventMessage = derive
  assert.equal((await merge(args)).id, savedId)
})

test('stage retains exact displayed block lines alongside the conclusion and reads them after reopening', async t => {
  const { session, append, call, phase, read, log, reopen } = phaseFixture(t)
  const first = call('transformed')
  const output = append('tool/result', { turn: 1, step: first, message: {
    role: 'tool', source: { callId: 'transformed' }, content: original,
  } })
  const notice = 'Program completed. Output was truncated; read current state for missing information without repeating completed actions.'
  const displayed = [
    { type: 'text', text: `first block\n${'remove this padding '.repeat(90)}` },
    { type: 'text', text: 'earlier\r\n  范围 α  \r\n\r\nremove this trailing line' },
    { type: 'text', text: notice },
  ]
  session.deriveEventMessage = event => event.seq === output
    ? { ...event.data.message, content: displayed } : event.data.message
  call('submit')
  const selection = { sourceSeq: output, block: 2, startLine: 2, endLine: 3 }
  const receipt = await phase({ action: 'submit', startSeq: first, conclusion: 'Ready to edit.', retainSeqs: [], retain: [selection, selection] })
  assert.equal(receipt.status, 'committed')
  const card = log[session.surface.nodes[0]].data.content[0].text
  assert.match(card, /Ready to edit\./)
  assert.match(card, /Session event 1, displayed block 2, lines 2–3 of 4; SHA-256 [a-f0-9]{64}/)
  assert.equal(card.split('  范围 α  \r\n\r\n').length, 2)
  assert.equal(card.split(notice).length, 2)
  assert.doesNotMatch(card, /remove this|unique-visible-marker/)
  reopen()
  session.readEvents = async () => { throw new Error('Projected tool text uses the saved display snapshot') }
  const ranged = await read(receipt.committed[0].id, session, selection)
  assert.match(ranged[0].text, /Partial readback/)
  assert.equal(ranged[2].text, '  范围 α  \r\n\r\n')
  assert.equal(ranged.at(-1).text, notice)
})

test('an invalid display coordinate preserves the entire call group without injecting excerpts', async t => {
  const { session, append, call, result, phase, read, log } = phaseFixture(t)
  const first = call('protected', 'sibling')
  const protectedResult = result(first, 'protected')
  const siblingResult = result(first, 'sibling')
  const unknown = call('unknown-source')
  const logOnly = append('request/context', {}, {})
  const unknownResult = result(unknown, 'unknown-source')
  const safe = call('safe')
  const safeResult = result(safe, 'safe')
  const submit = call('submit')
  const receipt = await phase({
    action: 'submit', conclusion: 'Independent investigation complete.', retainSeqs: [],
    ranges: [
      { startSeq: first, endSeq: siblingResult },
      { startSeq: unknown, endSeq: unknownResult },
      { startSeq: safe, endSeq: safeResult },
    ],
    retain: [
      { sourceSeq: protectedResult, block: 1 },
      { sourceSeq: siblingResult, block: 1, startLine: 1, endLine: 99 },
      { sourceSeq: logOnly, block: 1 },
    ],
  })
  assert.equal(receipt.status, 'committed')
  assert.equal(receipt.committed[0].startSeq, safe)
  assert.match(receipt.skipped[0].reason, /cannot verify displayed retention/i)
  assert.match(receipt.skipped[1].reason, /cannot locate a displayed source/i)
  const [a, b, c, d, e, card, f] = session.surface.nodes
  assert.deepEqual([a, b, c, d, e, f], [first, protectedResult, siblingResult, unknown, unknownResult, submit])
  assert.doesNotMatch(log[card].data.content[0].text, /Retained excerpts|unique-visible-marker/)
  const { id } = receipt.committed[0]
  assert.equal((await read(id, session, { sourceSeq: safeResult, block: 2 }))[2].text, original[1].text)
  await assert.rejects(read(id, session, { sourceSeq: protectedResult, block: 1 }), /not an archived tool result/i)
  await assert.rejects(read(id, session, { sourceSeq: safeResult, block: 99 }), /out of bounds/i)
})

test('Sidebar search finds cards in the current session by keyword and filters without exposing evidence text', async t => {
  const { session, call, result, stage, phase, merge, cards } = phaseFixture(t)
  const first = call('search-card')
  const sourceSeq = result(first, 'search-card')
  call('stage-search-card')
  const staged = await stage({
    sourceSeq, title: '温度诊断记录', task: 'temperature', carry: ['未验证：生产环境校准。'],
    conclusion: 'Stable readings over the selected window.',
  })
  const make = async name => {
    const startSeq = call(name)
    const endSeq = result(startSeq, name)
    call('submit-' + name)
    const receipt = await phase({
      action: 'submit', startSeq, endSeq, retainSeqs: [], task: 'shared', carry: ['共享约束：保留单位。'],
      conclusion: name + ' settled conclusion. ' + 'alpha '.repeat(20),
    })
    assert.equal(receipt.status, 'committed')
    return receipt.committed[0].id
  }
  const childA = await make('a')
  const childB = await make('b')
  const parent = await merge({ action: 'submit', childIds: [childA, childB], title: '合并调查', conclusion: 'Parent settled conclusion. ' + 'beta '.repeat(20) })

  const all = (await cards('?sessionId=' + encodeURIComponent(session.id))).body.cards
  assert.equal(all.length, 4)
  const byKeyword = await cards('?sessionId=' + encodeURIComponent(session.id) + '&q=readings')
  assert.equal(byKeyword.status, 200)
  assert.deepEqual(byKeyword.body.cards.map(card => card.id), [staged.id])
  const byCarry = await cards('?sessionId=' + encodeURIComponent(session.id) + '&q=' + encodeURIComponent('生产环境校准'))
  assert.deepEqual(byCarry.body.cards.map(card => card.id), [staged.id])
  const byTask = await cards('?sessionId=' + encodeURIComponent(session.id) + '&q=shared')
  assert.deepEqual(byTask.body.cards.map(card => card.id).sort(), [childA, childB, parent.id].sort())
  const deepChild = await cards('?sessionId=' + encodeURIComponent(session.id) + '&q=' + encodeURIComponent(childA))
  assert.ok(deepChild.body.cards.some(card => card.id === childA))
  assert.ok(deepChild.body.cards.some(card => card.id === parent.id))
  const exact = await cards('?sessionId=' + encodeURIComponent(session.id) + '&q=' + encodeURIComponent(parent.id))
  assert.equal(exact.body.cards[0].id, parent.id)
  const kinds = await cards('?sessionId=' + encodeURIComponent(session.id) + '&kind=parent')
  assert.deepEqual(kinds.body.cards.map(card => card.id), [parent.id])
  const missingKeyword = await cards('?sessionId=' + encodeURIComponent(session.id) + '&q=no-such-keyword')
  assert.deepEqual(missingKeyword.body.cards, [])
  assert.equal((await cards('?sessionId=' + encodeURIComponent('other-session') + '&q=readings')).body.cards.length, 0)
  assert.equal((await cards('?sessionId=' + encodeURIComponent(session.id) + '&kind=unknown')).status, 400)
  assert.doesNotMatch(JSON.stringify(all), /original output|unique-visible-marker/)
})

test('Sidebar evidence loads a requested line range of a display snapshot without asserting an official origin for matching text', async t => {
  const harness = phaseFixture(t)
  const { session, call, result, stage, evidence, snapshotPath } = harness
  const lines = Array.from({ length: 200 }, (_, index) => `display line ${index + 1} marker ${index * 7}\n`)
  const notice = '(Omitted 123 bytes. Full formatted result stored at: /synthetic/opaque-spill.txt. Use read with offset/limit, or grep this path to search within it.)\n'
  const displayed = [{ type: 'text', text: lines.join('') + notice }, { type: 'text', text: 'second displayed block only\n' }]
  session.deriveEventMessage = event => ({ ...event.data.message, content: displayed })
  const first = call('sidebar-range')
  const seq = result(first, 'sidebar-range')
  call('after-sidebar-range')
  const { id } = await stage({ sourceSeq: seq, title: '长日志', conclusion: 'Line range retained.' })
  const logLength = harness.log.length
  const surface = [...session.surface.nodes]
  session.readEvents = async () => { throw new Error('A display snapshot needs no event lookup') }
  session.append = () => { throw new Error('Sidebar browsing must not append to the session') }

  const range = await evidence('?sessionId=' + encodeURIComponent(session.id) + '&id=' + encodeURIComponent(id) + '&sourceSeq=' + seq + '&block=1&startLine=51&lines=20')
  assert.equal(range.status, 200)
  assert.equal(range.body.origin, 'display-snapshot')
  assert.equal(range.body.cardId, id)
  assert.equal(range.body.sourceSeq, seq)
  assert.equal(range.body.sourceType, 'tool/result')
  assert.equal(range.body.block, 1)
  assert.equal(range.body.totalBlocks, 2)
  assert.equal(range.body.totalLines, 201)
  assert.equal(range.body.startLine, 51)
  assert.equal(range.body.endLine, 70)
  assert.equal(range.body.text, lines.slice(50, 70).join(''))
  assert.equal(range.body.hasUnverifiedNotice, true)
  assert.doesNotMatch(JSON.stringify(range.body), /opaque-spill|officialNotice/)
  assert.doesNotMatch(range.body.text, /display line 1 marker|second displayed block/)
  const secondBlock = await evidence('?sessionId=' + encodeURIComponent(session.id) + '&id=' + encodeURIComponent(id) + '&block=2')
  assert.equal(secondBlock.status, 200)
  assert.equal(secondBlock.body.block, 2)
  assert.equal(secondBlock.body.totalBlocks, 2)
  assert.equal(secondBlock.body.text, 'second displayed block only\n')
  assert.equal(secondBlock.body.hasUnverifiedNotice, true)
  assert.doesNotMatch(JSON.stringify(secondBlock.body), /opaque-spill|officialNotice/)
  assert.equal((await evidence('?sessionId=' + encodeURIComponent(session.id) + '&id=' + encodeURIComponent(id) + '&block=3')).status, 400)
  assert.equal((await evidence('?sessionId=' + encodeURIComponent(session.id) + '&id=' + encodeURIComponent(id) + '&startLine=0')).status, 400)
  assert.equal((await evidence('?sessionId=' + encodeURIComponent(session.id) + '&id=' + encodeURIComponent(id) + '&lines=201')).status, 400)
  assert.equal((await evidence('?sessionId=' + encodeURIComponent(session.id) + '&id=' + encodeURIComponent(id) + '&startLine=202')).status, 400)
  assert.equal((await evidence('?sessionId=' + encodeURIComponent(session.id) + '&id=' + encodeURIComponent(id) + '&sourceSeq=999')).status, 404)
  assert.equal(harness.log.length, logLength)
  assert.deepEqual(session.surface.nodes, surface)
  assert.ok(snapshotPath)
})

test('Sidebar evidence reads a verified session reference and reports unavailable references honestly', async t => {
  const { session, stage, read, seen, evidence } = fixture(t)
  seen()
  const { id } = await stage({ conclusion: 'Reference card.' })
  const readEvents = session.readEvents
  const [originalEvent] = await readEvents(0, 1)
  const ok = await evidence('?sessionId=' + encodeURIComponent(session.id) + '&id=' + encodeURIComponent(id) + '&startLine=1&lines=2')
  assert.equal(ok.status, 200)
  assert.equal(ok.body.origin, 'session-reference')
  assert.equal(ok.body.totalLines, 2)
  assert.equal(ok.body.text, original[0].text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g).slice(0, 2).join(''))
  session.readEvents = async () => []
  const missing = await evidence('?sessionId=' + encodeURIComponent(session.id) + '&id=' + encodeURIComponent(id))
  assert.equal(missing.status, 410)
  assert.equal(missing.body.error, 'reference-unavailable')
  session.readEvents = async () => [{ ...originalEvent, data: { ...originalEvent.data, message: { ...originalEvent.data.message, content: [{ type: 'text', text: 'changed content' }] } } }]
  const changed = await evidence('?sessionId=' + encodeURIComponent(session.id) + '&id=' + encodeURIComponent(id))
  assert.equal(changed.status, 410)
  assert.equal(changed.body.error, 'reference-unavailable')
  session.readEvents = readEvents
  assert.equal((await read(id))[0].text, original[0].text)
})

test('Sidebar reports reclaimed cards and missing snapshots without substituting other sources', async t => {
  const harness = phaseFixture(t)
  const { session, call, result, stage, cards, evidence, storage, snapshotPath } = harness
  const displayed = [{ type: 'text', text: 'owned snapshot only\n'.repeat(30) }]
  session.deriveEventMessage = event => ({ ...event.data.message, content: displayed })
  const first = call('reclaim')
  const seq = result(first, 'reclaim')
  call('after-reclaim')
  const { id } = await stage({ sourceSeq: seq, conclusion: 'Owned snapshot.' })
  assert.equal((await evidence('?sessionId=' + encodeURIComponent('other-session') + '&id=' + encodeURIComponent(id))).body.error, 'card-missing')
  assert.equal((await evidence('?sessionId=' + encodeURIComponent(session.id) + '&id=missing-id')).body.error, 'card-missing')
  const db = new DatabaseSync(snapshotPath)
  db.prepare('DELETE FROM snapshot_bodies WHERE session_id = ?').run(session.id)
  db.close()
  const missingSnapshot = await evidence('?sessionId=' + encodeURIComponent(session.id) + '&id=' + encodeURIComponent(id))
  assert.equal(missingSnapshot.status, 410)
  assert.equal(missingSnapshot.body.error, 'snapshot-missing')
  assert.equal((await cards('?sessionId=' + encodeURIComponent(session.id))).body.cards.length, 1)
  const deleted = await storage('DELETE', '?sessionId=' + encodeURIComponent(session.id), { 'x-context-staging-confirm': 'delete-session' })
  assert.equal(deleted.status, 200)
  const gone = await evidence('?sessionId=' + encodeURIComponent(session.id) + '&id=' + encodeURIComponent(id))
  assert.equal(gone.status, 404)
  assert.equal(gone.body.error, 'card-missing')
  assert.deepEqual((await cards('?sessionId=' + encodeURIComponent(session.id))).body.cards, [])
})

test('Sidebar parent cards direct readers to child cards and reject invalid evidence requests', async t => {
  const { session, call, result, phase, merge, evidence } = phaseFixture(t)
  const make = async name => {
    const startSeq = call(name)
    const endSeq = result(startSeq, name)
    call('submit-' + name)
    const receipt = await phase({ action: 'submit', startSeq, endSeq, retainSeqs: [], task: 'parent-task', conclusion: name + ' settled. ' + 'gamma '.repeat(20) })
    assert.equal(receipt.status, 'committed')
    return receipt.committed[0].id
  }
  const first = await make('one')
  const second = await make('two')
  const parent = await merge({ action: 'submit', childIds: [first, second], conclusion: 'Parent conclusion. ' + 'gamma '.repeat(20) })
  const parentEvidence = await evidence('?sessionId=' + encodeURIComponent(session.id) + '&id=' + encodeURIComponent(parent.id))
  assert.equal(parentEvidence.status, 404)
  assert.equal(parentEvidence.body.error, 'no-evidence')
  const childEvidence = await evidence('?sessionId=' + encodeURIComponent(session.id) + '&id=' + encodeURIComponent(first))
  assert.equal(childEvidence.status, 200)
  assert.equal(childEvidence.body.cardId, first)
  assert.equal((await evidence('')).status, 400)
  assert.equal((await evidence('?sessionId=' + encodeURIComponent(session.id))).status, 400)
  assert.equal((await evidence('?sessionId=' + encodeURIComponent(session.id) + '&id=' + encodeURIComponent(first) + '&id=other')).status, 400)
  assert.equal((await evidence('?sessionId=' + encodeURIComponent(session.id) + '&id=' + encodeURIComponent(first) + '&lines=abc')).status, 400)
})

const defaultStageKinds = ['archived-evidence', 'archived-cards', 'inactive-evidence']
const defaultReclaimStages = defaultStageKinds.map(kind => ({ kind, enabled: true }))
const defaultQuotaPolicy = {
  quotaBytes: 2 * 1024 ** 3, warningLowRatio: 0.8, warningHighRatio: 0.9,
  reclaimRatio: 0.95, reclaimTargetRatio: 0.8, stages: defaultReclaimStages,
}

test('storage quota defaults are adjustable, persist across reopen and reset', async t => {
  const { quota, reopen } = fixture(t)
  const initial = await quota()
  assert.equal(initial.status, 200)
  assert.deepEqual(initial.body.policy, defaultQuotaPolicy)
  assert.deepEqual(initial.body.defaults, defaultQuotaPolicy)
  assert.deepEqual(initial.body.usage, { totalBytes: 0, quotaBytes: defaultQuotaPolicy.quotaBytes, ratio: 0 })
  assert.equal(initial.body.level, 0)
  assert.equal(initial.body.paused, false)
  assert.deepEqual(initial.body.notices, [])
  assert.equal(initial.body.lastReclaim, null)
  assert.equal((await quota('PUT', { quotaBytes: 0 })).status, 400)
  assert.equal((await quota('PUT', { warningLowRatio: 0.91, warningHighRatio: 0.9 })).status, 400)
  assert.equal((await quota('PUT', { reclaimTargetRatio: 0.96, reclaimRatio: 0.95 })).status, 400)
  assert.equal((await quota('PUT', { stages: [{ kind: 'archived-evidence', enabled: true }] })).status, 400)
  const stages = [
    { kind: 'inactive-evidence', enabled: true },
    { kind: 'archived-cards', enabled: false },
    { kind: 'archived-evidence', enabled: true },
  ]
  const updated = await quota('PUT', {
    quotaBytes: 100_000, warningLowRatio: 0.7, warningHighRatio: 0.85,
    reclaimRatio: 0.9, reclaimTargetRatio: 0.75, stages,
  })
  assert.equal(updated.status, 200)
  const policy = {
    quotaBytes: 100_000, warningLowRatio: 0.7, warningHighRatio: 0.85,
    reclaimRatio: 0.9, reclaimTargetRatio: 0.75, stages,
  }
  assert.deepEqual(updated.body.policy, policy)
  reopen()
  assert.deepEqual((await quota()).body.policy, policy)
  const reset = await quota('PUT', { reset: true })
  assert.equal(reset.status, 200)
  assert.deepEqual(reset.body.policy, defaultQuotaPolicy)
  assert.equal((await quota('POST', { quotaBytes: 50_000 })).status, 405)
})

test('crossing warnings fire once and write-first auto reclaim reaches its target', async t => {
  const probe = fixture(t)
  const probeSession = probe.addSession('probe', { time: 10, ownDisplay: true })
  probeSession.seen()
  await probeSession.stage()
  const measured = (await probe.storage()).body.totalBytes
  assert.ok(measured > 0)
  const shared = fixture(t, { quotaBytes: Math.ceil(measured / 0.85) })
  const target = shared.addSession('target', { time: 20, ownDisplay: true })
  target.seen()
  const { id } = await target.stage()
  const report = await shared.quota()
  assert.equal(report.status, 200)
  assert.equal(report.body.level, 1)
  assert.deepEqual(report.body.notices.map(notice => notice.kind), ['warning-low'])
  assert.equal(report.body.usage.totalBytes, measured)
  const firstId = report.body.notices[0].id
  assert.deepEqual((await shared.quota()).body.notices.map(notice => notice.id), [firstId])
  const percent = Math.ceil(measured / 0.92)
  const high = await shared.quota('PUT', { quotaBytes: percent })
  assert.equal(high.status, 200)
  assert.deepEqual(high.body.notices.map(notice => notice.kind), ['warning-low', 'warning-high'])
  const highId = high.body.notices[1].id
  const same = await shared.quota('PUT', { quotaBytes: percent })
  assert.deepEqual(same.body.notices.map(notice => notice.id), [firstId, highId])
  shared.reopen()
  const reopened = await shared.quota('PUT', { quotaBytes: percent })
  assert.deepEqual(reopened.body.notices.map(notice => notice.id), [firstId, highId])
  const reclaim = await shared.quota('PUT', { quotaBytes: Math.ceil(measured / 0.96) })
  assert.equal(reclaim.status, 200)
  const reclaimNotice = reclaim.body.notices.filter(notice => notice.kind === 'reclaim')
  assert.equal(reclaimNotice.length, 1)
  assert.ok(reclaimNotice[0].freedBytes > 0)
  assert.equal(reclaimNotice[0].reachedTarget, true)
  assert.ok(reclaim.body.usage.totalBytes <= reclaim.body.policy.quotaBytes * reclaim.body.policy.reclaimTargetRatio)
  assert.equal(reclaim.body.lastReclaim.reachedTarget, true)
  assert.equal(reclaim.body.lastReclaim.freedBytes, reclaimNotice[0].freedBytes)
  assert.equal(reclaim.body.usage.ratio <= 0.8, true)
  const card = await target.read(id, 'card')
  assert.match(card[0].text, new RegExp(`Context staging card ${id}`))
  await assert.rejects(target.read(id, 'evidence'), /original display snapshot is missing/i)
  const repeat = await shared.quota('PUT', { quotaBytes: Math.ceil(measured / 0.96) })
  assert.equal(repeat.body.notices.filter(notice => notice.kind === 'reclaim').length, 1)
  assert.equal(repeat.body.notices.length, reclaim.body.notices.length)
})

test('a write that crosses the reclaim watermark is saved first and then reclaimed', async t => {
  const probe = fixture(t)
  const probeSession = probe.addSession('probe', { time: 10, ownDisplay: true })
  probeSession.seen()
  await probeSession.stage()
  const measured = (await probe.storage()).body.totalBytes
  const env = fixture(t, { quotaBytes: Math.ceil(measured / 0.96) })
  const controller = env.addSession('writer', { time: 100, ownDisplay: true })
  controller.seen()
  const { id } = await controller.stage()
  const report = await env.quota()
  assert.equal(report.body.lastReclaim.freedBytes > 0, true)
  assert.equal(report.body.lastReclaim.reachedTarget, true)
  assert.ok(report.body.usage.totalBytes <= report.body.policy.quotaBytes * report.body.policy.reclaimTargetRatio)
  assert.deepEqual(report.body.notices.map(notice => notice.kind), ['warning-low', 'warning-high', 'reclaim'])
  assert.match((await controller.read(id, 'card'))[0].text, new RegExp(`Context staging card ${id}`))
  await assert.rejects(controller.read(id, 'evidence'), /original display snapshot is missing/i)
})

test('automatic reclaim follows archive order, LRU inactive sessions and protects running sessions', async t => {
  const env = fixture(t)
  env.services.workspaceRegistry = { archivedSessionIds: ['arch-oldest', 'arch-newer', 'archived-running'] }
  const make = async (id, time, status = 'idle') => {
    const controller = env.addSession(id, { time, status, ownDisplay: true })
    controller.seen()
    const { id: cardId } = await controller.stage()
    return { ...controller, cardId }
  }
  const archOldest = await make('arch-oldest', 100)
  const archNewer = await make('arch-newer', 150)
  const archivedRunning = await make('archived-running', 120, 'running')
  const activeOld = await make('active-old', 200)
  const activeNew = await make('active-new', 400)
  const running = await make('running-oldest', 50, 'running')
  const before = (await env.storage()).body
  assert.equal(before.sessions.length, 6)
  const total = before.totalBytes
  const reclaim = await env.quota('PUT', { quotaBytes: Math.ceil((total * 0.5) / 0.8) })
  assert.equal(reclaim.status, 200)
  const actions = reclaim.body.lastReclaim.actions
  assert.deepEqual(actions.map(action => [action.kind, action.sessionId]), [
    ['archived-evidence', 'arch-oldest'],
    ['archived-evidence', 'arch-newer'],
    ['archived-cards', 'arch-oldest'],
    ['archived-cards', 'arch-newer'],
    ['inactive-evidence', 'active-old'],
    ['inactive-evidence', 'active-new'],
  ])
  assert.ok(reclaim.body.lastReclaim.reachedTarget)
  assert.ok(reclaim.body.usage.totalBytes <= reclaim.body.policy.quotaBytes * 0.8)
  await assert.rejects(env.read(archOldest.cardId, archOldest.session, undefined, 'card'), /historical card may have been deleted/i)
  assert.match((await env.read(activeOld.cardId, activeOld.session, undefined, 'card'))[0].text, new RegExp(`Context staging card ${activeOld.cardId}`))
  await assert.rejects(env.read(activeOld.cardId, activeOld.session, undefined, 'evidence'), /original display snapshot is missing/i)
  await assert.rejects(env.read(activeNew.cardId, activeNew.session, undefined, 'evidence'), /original display snapshot is missing/i)
  assert.equal((await running.read(running.cardId))[0].text, `  projected ${original[0].text}`)
  assert.equal((await archivedRunning.read(archivedRunning.cardId))[0].text, `  projected ${original[0].text}`)
  assert.ok(actions.every(action => action.sessionId !== 'archived-running' && action.sessionId !== 'running-oldest'))
})

test('reclaim stages can be disabled and reordered and restored to defaults', async t => {
  const env = fixture(t)
  env.services.workspaceRegistry = { archivedSessionIds: ['arch-a'] }
  const seed = async (id, time, status = 'idle') => {
    const controller = env.addSession(id, { time, status, ownDisplay: true })
    controller.seen()
    const { id: cardId } = await controller.stage()
    return { ...controller, cardId }
  }
  const archived = await seed('arch-a', 100)
  const inactiveOld = await seed('inactive-old', 200)
  const running = await seed('inactive-running', 50, 'running')
  const total = (await env.storage()).body.totalBytes
  const customStages = [
    { kind: 'inactive-evidence', enabled: true },
    { kind: 'archived-evidence', enabled: false },
    { kind: 'archived-cards', enabled: true },
  ]
  const configured = await env.quota('PUT', {
    quotaBytes: Math.ceil(total / 0.6), reclaimRatio: 0.9, reclaimTargetRatio: 0.8, stages: customStages,
  })
  assert.equal(configured.status, 200)
  assert.deepEqual(configured.body.policy.stages, customStages)
  const trigger = await env.quota('PUT', { quotaBytes: Math.ceil((total - 1) / 0.95) })
  assert.equal(trigger.status, 200)
  const actions = trigger.body.lastReclaim.actions
  assert.deepEqual(actions.map(action => [action.kind, action.sessionId]), [['inactive-evidence', 'inactive-old']])
  assert.equal(trigger.body.lastReclaim.reachedTarget, true)
  assert.match((await env.read(archived.cardId, archived.session, undefined, 'card'))[0].text, new RegExp(`Context staging card ${archived.cardId}`))
  assert.match((await env.read(archived.cardId, archived.session, undefined, 'evidence'))[0].text, /projected\s+unique-visible-marker/)
  assert.equal((await running.read(running.cardId))[0].text, `  projected ${original[0].text}`)
  const reset = await env.quota('PUT', { reset: true })
  assert.equal(reset.status, 200)
  assert.deepEqual(reset.body.policy, defaultQuotaPolicy)
  assert.match((await env.read(inactiveOld.cardId, inactiveOld.session, undefined, 'card'))[0].text, new RegExp(`Context staging card ${inactiveOld.cardId}`))
  await assert.rejects(env.read(inactiveOld.cardId, inactiveOld.session, undefined, 'evidence'), /original display snapshot is missing/i)
})

test('an over-quota write is retained and later compression pauses until the quota is increased', async t => {
  const env = fixture(t)
  const stagesOff = defaultReclaimStages.map(stage => ({ ...stage, enabled: false }))
  const writer = env.addSession('writer', { time: 100, status: 'running', ownDisplay: true })
  writer.seen()
  await writer.stage()
  const firstBytes = (await env.storage()).body.totalBytes
  assert.ok(firstBytes > 0)
  const configured = await env.quota('PUT', { quotaBytes: Math.ceil(firstBytes / 0.6), stages: stagesOff })
  assert.equal(configured.status, 200)
  assert.equal(configured.body.paused, false)
  const secondWriter = env.addSession('second-writer', { time: 200, status: 'running', ownDisplay: true })
  secondWriter.seen()
  const second = await secondWriter.stage({ conclusion: 'The second fixture confirmed the records.' })
  const afterSecond = (await env.quota()).body
  assert.equal(afterSecond.paused, true)
  assert.ok(afterSecond.usage.totalBytes > afterSecond.policy.quotaBytes)
  assert.deepEqual(afterSecond.lastReclaim.actions, [])
  assert.equal(afterSecond.lastReclaim.freedBytes, 0)
  assert.equal(afterSecond.lastReclaim.reachedTarget, false)
  assert.equal(afterSecond.policy.stages.every(stage => !stage.enabled), true)
  assert.equal(afterSecond.notices.filter(notice => notice.kind === 'paused').length, 1)
  assert.match((await secondWriter.read(second.id))[0].text, /projected.*unique-visible-marker/)
  const blocked = env.addSession('blocked', { time: 300, status: 'running', ownDisplay: true })
  blocked.seen()
  const beforeBlocked = [...blocked.session.surface.nodes]
  const bytesBefore = (await env.storage()).body.totalBytes
  assert.equal(afterSecond.usage.totalBytes, bytesBefore)
  await assert.rejects(blocked.stage(), /paused/i)
  assert.deepEqual(blocked.session.surface.nodes, beforeBlocked)
  assert.equal((await env.storage()).body.totalBytes, bytesBefore)
  assert(!(await env.storage()).body.sessions.some(row => row.sessionId === 'blocked'))
  assert.match((await secondWriter.read(second.id, 'card'))[0].text, /Context staging card/)
  assert.equal((await env.quota()).body.paused, true)
  const repeated = (await env.quota('PUT', { quotaBytes: afterSecond.policy.quotaBytes })).body
  assert.equal(repeated.notices.filter(notice => notice.kind === 'paused').length, 1)
  env.reopen(true)
  assert.equal((await env.quota()).body.paused, true)
  await assert.rejects(blocked.stage(), /paused/i)
  assert.deepEqual(blocked.session.surface.nodes, beforeBlocked)
  const recovered = await env.quota('PUT', { quotaBytes: Math.ceil(bytesBefore / 0.5) })
  assert.equal(recovered.status, 200)
  assert.equal(recovered.body.paused, false)
  assert.equal(recovered.body.notices.filter(notice => notice.kind === 'resumed').length, 1)
  blocked.seen()
  const resumed = await blocked.stage()
  assert.match((await blocked.read(resumed.id, 'card'))[0].text, /Context staging card/)
  assert.notDeepEqual(blocked.session.surface.nodes, beforeBlocked)
  assert.equal((await env.quota()).body.notices.filter(notice => notice.kind === 'resumed').length, 1)
})

test('protected running data keeps a write paused until releasing plugin data restores the quota', async t => {
  const env = fixture(t)
  const first = env.addSession('running-a', { time: 100, status: 'running', ownDisplay: true })
  first.seen()
  await first.stage()
  const firstBytes = (await env.storage()).body.totalBytes
  const configured = await env.quota('PUT', { quotaBytes: Math.ceil(firstBytes / 0.6), stages: defaultReclaimStages })
  assert.equal(configured.body.paused, false)
  const second = env.addSession('running-b', { time: 200, status: 'running', ownDisplay: true })
  second.seen()
  await second.stage()
  const paused = (await env.quota()).body
  assert.equal(paused.paused, true)
  assert.deepEqual(paused.lastReclaim.actions, [])
  assert.equal(paused.lastReclaim.freedBytes, 0)
  assert.equal(paused.notices.filter(notice => notice.kind === 'paused').length, 1)
  const blocked = env.addSession('blocked', { time: 300, status: 'running', ownDisplay: true })
  blocked.seen()
  const surface = [...blocked.session.surface.nodes]
  await assert.rejects(blocked.stage(), /paused/i)
  assert.deepEqual(blocked.session.surface.nodes, surface)
  const query = '?sessionId=running-a'
  const confirmed = { 'x-context-staging-confirm': 'delete-session' }
  assert.equal((await env.storage('DELETE', query, confirmed)).status, 409)
  assert.equal((await env.quota()).body.paused, true)
  first.agent.status = 'idle'
  const freed = await env.storage('DELETE', query, confirmed)
  assert.equal(freed.status, 200)
  const recovered = (await env.quota()).body
  assert.equal(recovered.paused, false)
  assert.ok(recovered.usage.totalBytes <= recovered.policy.quotaBytes)
  assert.equal(recovered.notices.filter(notice => notice.kind === 'resumed').length, 1)
  const id = (await blocked.stage()).id
  assert.match((await blocked.read(id, 'card'))[0].text, /Context staging card/)
})

test('storage pause skips new phase and merge compression without removing source materials', async t => {
  const { session, append, call, result, phase, merge, read, storage, quota } = phaseFixture(t)
  const ids = []
  for (const label of ['left', 'right']) {
    const start = call(label)
    const end = result(start, label)
    call('confirm-' + label)
    const receipt = await phase({ action: 'submit', startSeq: start, endSeq: end, retainSeqs: [], task: 'investigate', conclusion: `Finding for ${label}. `.repeat(10) })
    assert.equal(receipt.status, 'committed')
    ids.push(receipt.committed[0].id)
  }
  const total = (await storage()).body.totalBytes
  const stagesOff = defaultReclaimStages.map(stage => ({ ...stage, enabled: false }))
  const paused = await quota('PUT', { quotaBytes: Math.ceil(total / 1.2), stages: stagesOff })
  assert.equal(paused.status, 200)
  assert.equal(paused.body.paused, true)
  assert.equal(paused.body.notices.filter(notice => notice.kind === 'paused').length, 1)
  assert.match((await read(ids[0], session, undefined, 'card'))[0].text, /Finding for left/)
  assert.equal((await merge({ action: 'recommend', task: 'investigate' })).candidates.length, 2)
  const expectedMark = session.seq
  assert.deepEqual(await phase({ action: 'mark' }), { status: 'registered', startSeq: expectedMark })
  const start = call('new-work')
  const end = result(start, 'new-work')
  call('submit-new')
  append('turn/start', { turn: 1 })
  const surfaceBefore = [...session.surface.nodes]
  const recorded = await phase({ action: 'record', ranges: [{ startSeq: start, endSeq: end }], retainSeqs: [], conclusion: 'This should wait for space.' })
  assert.equal(recorded.status, 'skipped')
  assert.match(recorded.reason, /paused/i)
  const receipt = await phase({ action: 'submit', startSeq: start, endSeq: end, retainSeqs: [], conclusion: 'This should wait for space.' })
  assert.equal(receipt.status, 'skipped')
  assert.match(receipt.reason, /paused/i)
  assert.deepEqual(session.surface.nodes, surfaceBefore)
  await assert.rejects(merge({ action: 'submit', childIds: ids, conclusion: 'Parent conclusion should wait.' }), /paused/i)
  assert.deepEqual(session.surface.nodes, surfaceBefore)
  assert.equal((await storage()).body.totalBytes, total)
  const grown = await quota('PUT', { quotaBytes: Math.ceil(total / 0.5) })
  assert.equal(grown.body.paused, false)
  assert.equal(grown.body.notices.filter(notice => notice.kind === 'resumed').length, 1)
  const retried = await phase({ action: 'submit', startSeq: start, endSeq: end, retainSeqs: [], conclusion: 'This should wait for space.' })
  assert.equal(retried.status, 'committed')
  const recovered = await read(retried.committed[0].id)
  assert.ok(recovered.some(block => block.text === original[0].text))
  const merged = await merge({ action: 'submit', childIds: ids, conclusion: 'Both earlier findings are settled.' })
  assert.match((await read(merged.id, session, undefined, 'card'))[0].text, /Both earlier findings/)
})

test('pressure-triggered commits do not replace sources while storage is paused', async t => {
  const harness = pressureFixture(t)
  const { session, preStep, pressure, storage, quota } = harness
  const seeded = harness.addSession('seed', { time: 1, ownDisplay: true })
  seeded.seen()
  await seeded.stage()
  const total = (await storage()).body.totalBytes
  const first = batchPhase(harness, 'alpha', 1000)
  assert.equal((await first.submit()).status, 'registered')
  const stagesOff = defaultReclaimStages.map(stage => ({ ...stage, enabled: false }))
  const paused = await quota('PUT', { quotaBytes: Math.ceil(total / 1.2), stages: stagesOff })
  assert.equal(paused.body.paused, true)
  const before = [...session.surface.nodes]
  pressure(560)
  await preStep()
  assert.deepEqual(session.surface.nodes, before)
  assert.equal((await quota()).body.paused, true)
  const grown = await quota('PUT', { quotaBytes: Math.ceil(total / 0.5) })
  assert.equal(grown.body.paused, false)
  const second = batchPhase(harness, 'bravo', 1000)
  assert.equal((await second.submit()).status, 'registered')
  pressure(559)
  await preStep()
  pressure(560)
  await preStep()
  assert(session.surface.nodes.includes(first.endSeq))
  assert(!session.surface.nodes.includes(second.endSeq))
})

test('late retry after evidence cleanup cannot recreate released display evidence', async t => {
  const harness = phaseFixture(t)
  const { session, stage, result, call, read, readCard, storage, meter, snapshotPath } = harness
  const sourceSeq = result(call('before'), 'before', false, [{ type: 'text', text: 'raw historical result' }])
  const derive = session.deriveEventMessage
  const owned = [{ type: 'text', text: `  owned display ${'detailed evidence '.repeat(80)}` }]
  session.deriveEventMessage = event => event.seq === sourceSeq && event.surfaceOp === 'append'
    ? { ...derive(event), content: owned } : derive(event)
  call('stage')
  const controller = new AbortController()
  const estimate = meter.estimateMessage
  let scheduled = false
  meter.estimateMessage = message => {
    if (!scheduled) {
      scheduled = true
      queueMicrotask(async () => {
        const released = await storage('DELETE', `?sessionId=${session.id}&scope=evidence`, { 'x-context-staging-confirm': 'delete-evidence' })
        assert.equal(released.status, 200)
        controller.abort()
      })
    }
    return estimate(message)
  }
  let savedId
  await assert.rejects(stage({ sourceSeq, conclusion: 'The owned display was summarized.' }, session, controller.signal), error => {
    savedId = error.message.match(/Saved output (cs-[a-f0-9-]+)/)?.[1]
    return Boolean(savedId) && /stopped/i.test(error.message)
  })
  meter.estimateMessage = estimate
  assert.equal((await storage()).body.sessions[0].snapshotBytes, 0)
  assert(session.surface.nodes.includes(sourceSeq))
  await assert.rejects(read(savedId), /original display snapshot is missing/i)
  assert.match((await readCard(savedId))[0].text, /The owned display was summarized/)
  await assert.rejects(stage({ sourceSeq, conclusion: 'The owned display was summarized.' }), /original output remains|recoverable/i)
  assert(session.surface.nodes.includes(sourceSeq))
  await assert.rejects(read(savedId), /original display snapshot is missing/i)
  const bodies = new DatabaseSync(snapshotPath)
  try {
    assert.equal(bodies.prepare('SELECT count(*) AS count FROM snapshot_bodies WHERE session_id = ?').get(session.id).count, 0)
  } finally { bodies.close() }
  assert.equal((await storage()).body.sessions[0].snapshotBytes, 0)
})

test('late retry after deleting a saved card cannot recreate its evidence', async t => {
  const harness = phaseFixture(t)
  const { session, stage, result, call, read, storage, meter, snapshotPath } = harness
  const sourceSeq = result(call('before'), 'before', false, [{ type: 'text', text: 'raw historical result' }])
  const derive = session.deriveEventMessage
  const owned = [{ type: 'text', text: `  owned display ${'deleted evidence '.repeat(80)}` }]
  session.deriveEventMessage = event => event.seq === sourceSeq && event.surfaceOp === 'append'
    ? { ...derive(event), content: owned } : derive(event)
  call('stage')
  const controller = new AbortController()
  const estimate = meter.estimateMessage
  let scheduled = false
  meter.estimateMessage = message => {
    if (!scheduled) {
      scheduled = true
      queueMicrotask(async () => {
        const probe = new DatabaseSync(snapshotPath, { readOnly: true })
        let cardId
        try {
          cardId = probe.prepare('SELECT id FROM snapshots WHERE session_id = ?').get(session.id).id
        } finally { probe.close() }
        const deleted = await storage('DELETE', `?sessionId=${session.id}&scope=card&cardId=${cardId}`, { 'x-context-staging-confirm': 'delete-card' })
        assert.equal(deleted.status, 200)
        controller.abort()
      })
    }
    return estimate(message)
  }
  let savedId
  await assert.rejects(stage({ sourceSeq, conclusion: 'The deleted display was summarized.' }, session, controller.signal), error => {
    savedId = error.message.match(/Saved output (cs-[a-f0-9-]+)/)?.[1]
    return Boolean(savedId) && /stopped|released/i.test(error.message)
  })
  meter.estimateMessage = estimate
  assert.deepEqual((await storage()).body, { totalBytes: 0, sessions: [] })
  await assert.rejects(read(savedId), /historical card may have been deleted/i)
  await assert.rejects(stage({ sourceSeq, conclusion: 'The deleted display was summarized.' }), /eligible/i)
  assert.deepEqual((await storage()).body, { totalBytes: 0, sessions: [] })
  const bodies = new DatabaseSync(snapshotPath, { readOnly: true })
  try {
    assert.equal(bodies.prepare('SELECT count(*) AS count FROM snapshots WHERE session_id = ?').get(session.id).count, 0)
    assert.equal(bodies.prepare('SELECT count(*) AS count FROM snapshot_bodies WHERE session_id = ?').get(session.id).count, 0)
  } finally { bodies.close() }
})

test('a released pending phase cannot block unrelated stages or restore removed evidence', async t => {
  const h = phaseFixture(t)
  const { session, storage } = h
  const first = batchPhase(h, 'archived', 200)
  const derive = session.deriveEventMessage
  session.deriveEventMessage = event => event.seq === first.endSeq && event.surfaceOp === 'append'
    ? { ...derive(event), content: [{ type: 'text', text: 'owned '.repeat(90) }] } : derive(event)
  const append = session.append
  session.append = () => { throw new Error('Host rejected publication') }
  const rejected = await first.submit()
  session.append = append
  assert.equal(rejected.status, 'skipped')
  assert.equal((await storage('DELETE', `?sessionId=${session.id}&scope=evidence`, { 'x-context-staging-confirm': 'delete-evidence' })).status, 200)
  assert.equal((await first.submit()).status, 'skipped')
  const next = await batchPhase(h, 'independent', 400).submit()
  assert.equal(next.status, 'committed', JSON.stringify(next))
  assert.equal(next.committed.length, 1)
  assert(session.surface.nodes.includes(first.endSeq))
  await assert.rejects(h.read(rejected.savedIds[0]), /missing/i)
  assert.equal((await storage()).body.sessions[0].snapshotBytes, 0)
})

test('canceled batch retry reuses snapshot body and keeps storage accounting stable', async t => {
  const harness = phaseFixture(t)
  const { session, append, storage, snapshotPath, read } = harness
  const first = batchPhase(harness, 'alpha', 1)
  const derive = session.deriveEventMessage
  const owned = [{ type: 'text', text: `  owned display ${'evidence '.repeat(100)}` }]
  session.deriveEventMessage = event => event.seq === first.endSeq && event.surfaceOp === 'append'
    ? { ...derive(event), content: owned } : derive(event)
  const requestContext = session.requestContext
  let fired = false
  session.requestContext = () => {
    if (!fired) {
      fired = true
      queueMicrotask(() => append('user/message', { role: 'user', content: [{ type: 'text', text: 'Keep this correction.' }] }))
    }
    return requestContext()
  }
  const canceled = await first.submit({ task: 'alpha' })
  session.requestContext = requestContext
  assert.equal(canceled.status, 'skipped')
  assert.match(canceled.reason, /user message arrived/)
  assert.equal(canceled.savedIds.length, 1)
  assert(session.surface.nodes.includes(first.endSeq))
  const before = (await storage()).body
  const bodiesBefore = new DatabaseSync(snapshotPath)
  assert.equal(bodiesBefore.prepare('SELECT count(*) AS count FROM snapshot_bodies WHERE session_id = ?').get(session.id).count, 1)
  bodiesBefore.close()
  const committed = await first.submit({ task: 'alpha' })
  assert.equal(committed.status, 'committed')
  assert.deepEqual(committed.committed.map(item => item.id), canceled.savedIds)
  assert(!session.surface.nodes.includes(first.endSeq))
  const after = (await storage()).body
  assert.equal(after.sessions[0].snapshotBytes, before.sessions[0].snapshotBytes)
  assert.equal(after.totalBytes, before.totalBytes)
  const bodiesAfter = new DatabaseSync(snapshotPath)
  try {
    assert.equal(bodiesAfter.prepare('SELECT count(*) AS count FROM snapshot_bodies WHERE session_id = ?').get(session.id).count, 1)
  } finally { bodiesAfter.close() }
  assert((await read(committed.committed[0].id)).some(block => block.text.includes('owned display')))
})

test('archiving a saved batch cancels publication and quota reclaim is not undone', async t => {
  const harness = phaseFixture(t)
  const { session, storage, quota, listeners, read, snapshotPath } = harness
  const first = batchPhase(harness, 'archived', 1)
  const derive = session.deriveEventMessage
  session.deriveEventMessage = event => event.seq === first.endSeq && event.surfaceOp === 'append'
    ? { ...derive(event), content: [{ type: 'text', text: `  owned display ${'archived evidence '.repeat(80)}` }] } : derive(event)
  const requestContext = session.requestContext
  let fired = false
  session.requestContext = () => {
    if (!fired) {
      fired = true
      queueMicrotask(() => listeners.get('workspace/session-archived')({ sessionId: session.id }))
    }
    return requestContext()
  }
  const canceled = await first.submit()
  session.requestContext = requestContext
  assert.equal(canceled.status, 'skipped')
  assert.match(canceled.reason, /released|no longer active/)
  assert.equal(canceled.savedIds.length, 1)
  assert(session.surface.nodes.includes(first.endSeq))
  const saved = (await storage()).body
  assert.ok(saved.sessions[0].snapshotBytes > 0)
  const reclaimed = await quota('PUT', { quotaBytes: Math.ceil(saved.totalBytes / 2), stages: defaultReclaimStages })
  assert.equal(reclaimed.status, 200)
  assert.ok(reclaimed.body.lastReclaim.freedBytes > 0)
  assert.equal((await storage()).body.sessions[0].snapshotBytes, 0)
  const after = (await storage()).body
  const retried = await first.submit()
  assert.equal(retried.status, 'skipped')
  assert.equal((await storage()).body.totalBytes, after.totalBytes)
  assert(session.surface.nodes.includes(first.endSeq))
  await assert.rejects(read(canceled.savedIds[0]), /original display snapshot is missing/i)
  const bodies = new DatabaseSync(snapshotPath)
  try {
    assert.equal(bodies.prepare('SELECT count(*) AS count FROM snapshot_bodies WHERE session_id = ?').get(session.id).count, 0)
  } finally { bodies.close() }
})

test('canceling a saved single card after yield updates storage watermarks and preserves evidence', async t => {
  const probe = fixture(t)
  const probeWriter = probe.addSession('writer', { time: 100, ownDisplay: true })
  probeWriter.seen()
  await probeWriter.stage()
  const measured = (await probe.storage()).body.totalBytes
  const env = fixture(t, { quotaBytes: Math.ceil(measured / 0.92) })
  const writer = env.addSession('writer', { time: 100, ownDisplay: true })
  writer.seen()
  const estimate = env.meter.estimateMessage
  let fired = false
  env.meter.estimateMessage = message => {
    if (!fired) {
      fired = true
      queueMicrotask(() => writer.observe({ seq: 999, type: 'agent/inbox/spliced', data: { inserted: [{ role: 'user' }] } }))
    }
    return estimate(message)
  }
  let savedId
  await assert.rejects(writer.stage(), error => {
    savedId = error.message.match(/Saved output (cs-[a-f0-9-]+)/)?.[1]
    return Boolean(savedId) && /user message arrived/i.test(error.message)
  })
  env.meter.estimateMessage = estimate
  assert.deepEqual(writer.session.surface.nodes, [writer.event.seq])
  const report = await env.quota()
  assert.equal(report.status, 200)
  assert.equal(report.body.usage.totalBytes, measured)
  assert.equal(report.body.level, 2)
  assert.deepEqual(report.body.notices.map(notice => notice.kind), ['warning-low', 'warning-high'])
  assert.equal(report.body.lastReclaim, null)
  assert.match((await writer.read(savedId, 'card'))[0].text, new RegExp(`Context staging card ${savedId}`))
  assert.equal((await writer.read(savedId))[0].text, `  projected ${original[0].text}`)
})

test('canceling a saved batch after yield reconciles watermarks and reclaim while protecting running evidence', async t => {
  const makeBatch = async quotaBytes => {
    const harness = phaseFixture(t, { batchMinTokens: 1, batchMaxTokens: 1, ...(quotaBytes === undefined ? {} : { quotaBytes }) })
    const { session } = harness
    const derive = session.deriveEventMessage
    const projected = [{ type: 'text', text: `  projected ${'batch evidence '.repeat(12)}` }]
    session.deriveEventMessage = event => event.type === 'tool/result' && event.surfaceOp === 'append'
      ? { ...derive(event), content: projected } : derive(event)
    return { harness, first: batchPhase(harness, 'alpha', 1) }
  }
  const { harness: probe, first: probeFirst } = await makeBatch()
  assert.equal((await probeFirst.submit({ task: 'alpha' })).status, 'committed')
  const measured = (await probe.storage()).body.totalBytes
  const { harness: env, first } = await makeBatch(Math.ceil(measured / 0.96))
  env.agent.status = 'running'
  const { session } = env
  const surface = [...session.surface.nodes]
  const requestContext = session.requestContext
  let fired = false
  session.requestContext = () => {
    if (!fired) {
      fired = true
      queueMicrotask(() => env.observe({ seq: session.seq + 1000, type: 'agent/inbox/spliced', data: { inserted: [{ role: 'user' }] } }))
    }
    return requestContext()
  }
  const canceled = await first.submit({ task: 'alpha' })
  session.requestContext = requestContext
  assert.equal(canceled.status, 'skipped')
  assert.match(canceled.reason, /user message arrived/i)
  assert.equal(canceled.savedIds.length, 1)
  assert.deepEqual(session.surface.nodes, surface)
  const report = await env.quota()
  assert.equal(report.status, 200)
  assert.equal(report.body.usage.totalBytes, measured)
  assert.deepEqual(report.body.notices.map(notice => notice.kind), ['warning-low', 'warning-high', 'reclaim'])
  assert.equal(report.body.lastReclaim.reachedTarget, false)
  assert.deepEqual(report.body.lastReclaim.actions, [])
  assert.equal(report.body.paused, false)
  const id = canceled.savedIds[0]
  assert.match((await env.readCard(id))[0].text, /Checked alpha/)
  assert((await env.read(id)).some(block => block.text.includes('projected batch evidence')))
})

test('canceling a saved merge parent after yield updates storage watermarks and preserves child evidence', async t => {
  const makeMerge = async () => {
    const harness = phaseFixture(t, { batchMinTokens: 1, batchMaxTokens: 1 })
    const { session } = harness
    const derive = session.deriveEventMessage
    session.deriveEventMessage = event => event.type === 'tool/result' && event.surfaceOp === 'append'
      ? { ...derive(event), content: [{ type: 'text', text: `  projected ${'merge evidence '.repeat(12)}` }] } : derive(event)
    const ids = []
    for (const name of ['alpha', 'bravo']) {
      const startSeq = harness.call(name)
      const endSeq = harness.result(startSeq, name)
      harness.call('submit-' + name)
      const receipt = await harness.phase({ action: 'submit', startSeq, endSeq, retainSeqs: [], task: 'merge-task', conclusion: `Finding for ${name}. `.repeat(8) })
      assert.equal(receipt.status, 'committed')
      ids.push(receipt.committed[0].id)
    }
    return { harness, session, ids }
  }
  const probe = await makeMerge()
  assert((await probe.harness.merge({ action: 'submit', childIds: probe.ids, conclusion: 'Both children settled.' })).id)
  const measured = (await probe.harness.storage()).body.totalBytes
  const { harness: env, session, ids } = await makeMerge()
  const before = (await env.storage()).body.totalBytes
  const configured = await env.quota('PUT', { quotaBytes: Math.ceil(measured / 0.92) })
  assert.equal(configured.status, 200)
  assert.equal(configured.body.notices.length, 0, `before=${before} measured=${measured}`)
  const surface = [...session.surface.nodes]
  const estimate = env.meter.estimateMessage
  let fired = false
  env.meter.estimateMessage = message => {
    if (!fired) {
      fired = true
      queueMicrotask(() => env.observe({ seq: session.seq + 1000, type: 'agent/inbox/spliced', data: { inserted: [{ role: 'user' }] } }))
    }
    return estimate(message)
  }
  let savedParent
  await assert.rejects(env.merge({ action: 'submit', childIds: ids, conclusion: 'Both children settled.' }), error => {
    savedParent = error.message.match(/Saved parent (cs-[a-f0-9-]+)/)?.[1]
    return Boolean(savedParent) && /user message arrived/i.test(error.message)
  })
  env.meter.estimateMessage = estimate
  assert.deepEqual(session.surface.nodes, surface)
  const report = await env.quota()
  assert.equal(report.status, 200)
  assert.equal(report.body.usage.totalBytes, measured)
  assert.deepEqual(report.body.notices.map(notice => notice.kind), ['warning-low', 'warning-high'])
  assert.equal(report.body.lastReclaim, null)
  assert.match((await env.readCard(savedParent))[0].text, /Both children settled/)
  assert((await env.read(ids[0])).some(block => block.text.includes('projected merge evidence')))
})

test('search finds Chinese keywords and exact IDs only within the current session', async t => {
  const { session, stage, search, seen } = fixture(t)
  seen()
  const { id } = await stage({ conclusion: '温度记录确认传感器稳定。', task: '温度排查' })
  const keyword = await search({ query: '温度' })
  assert.equal(keyword.total, 1)
  assert.equal(keyword.results[0].id, id)
  assert.equal(keyword.results[0].type, 'stage')
  assert.equal(keyword.results[0].task, '温度排查')
  assert.equal(keyword.results[0].title, '温度排查')
  assert.deepEqual(keyword.results[0].path, [id])
  assert(!JSON.stringify(keyword).includes('unique-visible-marker'))
  assert.equal((await search({ query: 'unique-visible-marker' })).total, 0)
  assert.deepEqual((await search({ id })).results.map(item => item.id), [id])
  assert.deepEqual((await search({ query: id })).results.map(item => item.id), [id])
  const foreign = { ...session, id: 'session-two' }
  assert.deepEqual((await search({ query: '温度' }, foreign)).results, [])
  assert.deepEqual((await search({ id }, foreign)).results, [])
})

test('search filters by type, source, task, time, references and confirmed corrections', async t => {
  const { stage, result, call, review, phase, search } = phaseFixture(t)
  const firstSeq = result(call('first'), 'first')
  call('stage-first')
  const first = await stage({ sourceSeq: firstSeq, conclusion: 'Alpha 温度校准 记录', task: 'task-alpha' })
  const firstRecordedAt = Date.now()
  await new Promise(resolve => setTimeout(resolve, 8))
  const secondSeq = result(call('second'), 'second')
  call('stage-second')
  const second = await stage({ sourceSeq: secondSeq, conclusion: 'Beta 压力检查 记录', task: 'task-beta' })
  const phaseStart = call('phase-work')
  const phaseEnd = result(phaseStart, 'phase-work')
  call('submit-phase')
  const stagedPhase = await phase({ action: 'submit', startSeq: phaseStart, endSeq: phaseEnd, conclusion: 'Delta 阶段结论 温度复核', retainSeqs: [], task: 'task-gamma' })
  assert.equal(stagedPhase.status, 'committed')
  const phaseId = stagedPhase.committed[0].id
  const currentSeq = result(call('current'), 'current', false, [{ type: 'text', text: 'Current alpha evidence.' }])
  call('ready')
  const corrected = await review({ id: first.id, currentSeq, correction: { conclusion: '纠正后的温度结论 已更新', change: '读数增加。' } })
  assert.equal(corrected.status, 'corrected')
  const searchIds = async args => (await search({ maxTokens: 10000, ...args })).results.map(item => item.id).sort()
  assert.deepEqual(await searchIds({ task: 'task-alpha' }), [first.id])
  assert.deepEqual(await searchIds({ type: 'phase' }), [phaseId])
  assert.deepEqual(await searchIds({ type: 'correction' }), [corrected.correctionId])
  assert.deepEqual(await searchIds({ source: 'review' }), [corrected.correctionId])
  assert.deepEqual(await searchIds({ source: 'phase' }), [phaseId])
  assert.deepEqual(await searchIds({ updated: true }), [first.id])
  assert(!(await searchIds({ updated: false })).includes(first.id))
  assert.deepEqual(await searchIds({ corrects: first.id }), [corrected.correctionId])
  assert.deepEqual(await searchIds({ reference: first.id, referenceDirection: 'referencing' }), [corrected.correctionId])
  assert.deepEqual(await searchIds({ reference: corrected.correctionId, referenceDirection: 'referenced' }), [first.id])
  assert.deepEqual(await searchIds({ query: '温度', type: 'stage', task: 'task-alpha' }), [first.id])
  assert.deepEqual(await searchIds({ query: 'alpha 温度' }), [first.id])
  assert.deepEqual(await searchIds({ sourceSeq: firstSeq }), [first.id])
  assert(!(await searchIds({ from: new Date(firstRecordedAt + 1).toISOString() })).includes(first.id))
  assert((await searchIds({ from: new Date(firstRecordedAt + 1).toISOString() })).includes(second.id))
  assert.deepEqual(await searchIds({ to: new Date(firstRecordedAt).toISOString() }), [first.id])
  await assert.rejects(search({ type: 'unknown' }), /type/i)
})

test('search deduplicates inherited text across layers and keeps unique evidence with paths', async t => {
  const { phase, merge, search, append, call, result } = phaseFixture(t)
  async function make(name, task, carry, conclusion) {
    const startSeq = call(name)
    const endSeq = result(startSeq, name)
    call(`confirm-${name}`)
    const receipt = await phase({ action: 'submit', startSeq, endSeq, conclusion, retainSeqs: [], task, carry })
    assert.equal(receipt.status, 'committed')
    return receipt.committed[0].id
  }
  const a = await make('A', 'merge-task', ['Unverified: restart behavior.'], 'Alpha 独有证据。'.repeat(18))
  const b = await make('B', 'merge-task', ['Failure: calibration failed.'], 'Beta 独有证据。'.repeat(18))
  const c = await make('C', 'merge-task', [], 'Gamma 独有证据。'.repeat(18))
  const parent = await merge({ action: 'submit', childIds: [a, b], conclusion: 'Parent 汇总结论。'.repeat(12) })
  const root = await merge({ action: 'submit', childIds: [parent.id, c], conclusion: 'Root 最高层 综合。'.repeat(12) })
  const unique = await search({ query: '独有证据', maxTokens: 10000 })
  assert.deepEqual(unique.results.map(item => item.id).sort(), [a, b, c].sort())
  assert.deepEqual(unique.results.find(item => item.id === a).path, [root.id, parent.id, a])
  assert.deepEqual(unique.results.find(item => item.id === b).path, [root.id, parent.id, b])
  assert.deepEqual(unique.results.find(item => item.id === c).path, [root.id, c])
  const shared = await search({ query: 'restart', maxTokens: 10000 })
  assert.equal(shared.total, 1)
  assert.equal(shared.results[0].id, root.id)
  assert.deepEqual(shared.results[0].path, [root.id])
  assert.deepEqual([...shared.results[0].related].sort(), [a, parent.id].sort())
  assert.equal((JSON.stringify(shared).match(/restart behavior/g) ?? []).length, 1)
  const childOnly = await search({ query: 'Alpha', maxTokens: 10000 })
  assert.equal(childOnly.total, 1)
  assert.equal(childOnly.results[0].id, a)
  assert.deepEqual(childOnly.results[0].path, [root.id, parent.id, a])
  const parentView = await search({ id: parent.id, maxTokens: 10000 })
  assert.deepEqual(parentView.results[0].children, [a, b])
  assert.deepEqual(parentView.results[0].path, [root.id, parent.id])
})

test('search paginates with default page size and continues through smaller token budgets', async t => {
  const { stage, call, result, search } = phaseFixture(t, { batchMinTokens: 1, batchMaxTokens: 1, searchTokenBudget: 10000 })
  const ids = []
  for (let index = 0; index < 7; index++) {
    const sourceSeq = result(call(`item-${index}`), `item-${index}`)
    call(`stage-${index}`)
    const { id } = await stage({ sourceSeq, conclusion: `分页检索条目${index}`, task: 'paging' })
    ids.push(id)
  }
  const first = await search({ query: '分页检索' })
  assert.equal(first.pageSize, 5)
  assert.equal(first.tokenBudget, 10000)
  assert.equal(first.total, 7)
  assert.equal(first.returned, 5)
  assert.equal(first.results.length, 5)
  assert.equal(first.hasMore, true)
  assert.equal(first.nextOffset, 5)
  const second = await search({ query: '分页检索', page: 2 })
  assert.equal(second.returned, 2)
  assert.equal(second.hasMore, false)
  assert.deepEqual([...first.results, ...second.results].map(item => item.id).sort(), [...ids].sort())
  const small = await search({ query: '分页检索', pageSize: 2 })
  assert.equal(small.results.length, 2)
  assert.equal(small.hasMore, true)
  assert.equal(small.nextOffset, 2)
  const viaOffset = await search({ query: '分页检索', offset: small.nextOffset, pageSize: 2 })
  assert.equal(viaOffset.results.length, 2)
  assert(!small.results.some(left => viaOffset.results.some(right => left.id === right.id)))
  const limited = await search({ query: '分页检索', pageSize: 5, maxTokens: 800 })
  assert(limited.usedTokens <= 800, `used ${limited.usedTokens} exceeds 800`)
  assert.equal(limited.truncatedByTokens, true)
  assert.equal(limited.hasMore, true)
  assert(limited.results.length >= 1 && limited.results.length < 5)
  const seen = []
  let cursor = { query: '分页检索', pageSize: 5, maxTokens: 800 }
  for (let attempt = 0; attempt < 10; attempt++) {
    const page = await search(cursor)
    seen.push(...page.results.map(item => item.id))
    if (!page.hasMore) break
    cursor = { ...cursor, offset: page.nextOffset }
  }
  assert.deepEqual(seen.sort(), [...ids].sort())
  const defaults = phaseFixture(t)
  const sourceSeq = defaults.result(defaults.call('default-budget'), 'default-budget')
  defaults.call('stage-default')
  const { id } = await defaults.stage({ sourceSeq, conclusion: '默认预算检索', task: 'budget' })
  const receipt = await defaults.search({ query: '默认预算检索' })
  assert.equal(receipt.tokenBudget, 1000)
  assert(receipt.usedTokens <= 1000)
  assert.equal(receipt.results[0].id, id)
})

test('index failure keeps ID readback and browsing, then rebuilds from the session cards', async t => {
  const { stage, read, readCard, search, seen, reopen, snapshotPath, storage } = fixture(t)
  seen()
  const { id } = await stage({ conclusion: '索引故障时的中文卡片', task: 'resilience' })
  const originalCard = (await readCard(id))[0].text
  const raw = new DatabaseSync(snapshotPath)
  raw.exec('DROP TABLE card_fts; CREATE TABLE card_fts (broken TEXT);')
  raw.close()
  assert.deepEqual(await read(id), original)
  assert.equal((await readCard(id))[0].text, originalCard)
  const scanned = await search({ query: '故障' })
  assert.equal(scanned.searchMode, 'scan')
  assert.equal(scanned.results[0].id, id)
  const byId = await search({ id })
  assert.equal(byId.results[0].id, id)
  assert.deepEqual(await read(id), original)
  reopen(false)
  const disabled = await search({ query: '中文卡片' })
  assert.equal(disabled.results[0].id, id)
  assert.equal(disabled.searchMode, 'scan')
  assert.deepEqual(await read(id), original)
  const repair = new DatabaseSync(snapshotPath)
  repair.exec('DROP TABLE card_fts')
  repair.close()
  reopen(true)
  const rebuilt = await search({ query: '中文卡片' })
  assert.equal(rebuilt.searchMode, 'fts')
  assert.equal(rebuilt.results[0].id, id)
  const beforeDrop = (await storage()).body
  const missingIndex = new DatabaseSync(snapshotPath)
  missingIndex.exec('DROP TABLE card_index')
  missingIndex.close()
  assert.deepEqual(await read(id), original)
  const afterDrop = await search({ query: '中文卡片' })
  assert.equal(afterDrop.results[0].id, id)
  assert.equal(afterDrop.searchMode, 'fts')
  assert.deepEqual((await storage()).body, beforeDrop)
})

test('search index synchronizes confirmed corrections and card deletion without recalling deleted text', async t => {
  const harness = phaseFixture(t)
  const { session, stage, review, merge, search, storage, readCard, snapshotPath, call, result } = harness
  const firstSeq = result(call('first-source'), 'first-source')
  call('stage-first')
  const first = await stage({ sourceSeq: firstSeq, task: 'sync-task', conclusion: 'AlphaDeletedToken 独有证据 温度。'.repeat(12), carry: ['Persistent fact one'] })
  call('stage-second')
  const secondSeq = result(call('second-source'), 'second-source')
  call('stage-second-card')
  const second = await stage({ sourceSeq: secondSeq, task: 'sync-task', conclusion: 'BetaSurvivesToken 独有证据 压力。'.repeat(12), carry: ['Persistent fact one'] })
  const parent = await merge({ action: 'submit', childIds: [first.id, second.id], conclusion: 'Parent summary of both cards. '.repeat(8) })
  assert.deepEqual((await search({ id: parent.id })).results[0].children, [first.id, second.id])
  const currentSeq = result(call('current'), 'current', false, [{ type: 'text', text: 'Current revised evidence.' }])
  call('ready')
  const corrected = await review({ id: first.id, currentSeq, correction: { conclusion: '更正后的温度结论 CorrectedToken', change: '读数增加。' } })
  assert.equal(corrected.status, 'corrected')
  const correctionSearch = await search({ query: 'CorrectedToken', maxTokens: 10000 })
  assert.deepEqual(correctionSearch.results.map(item => item.id), [corrected.correctionId])
  assert.equal(correctionSearch.results[0].type, 'correction')
  assert.equal(correctionSearch.results[0].corrects, first.id)
  const targetSearch = await search({ query: 'AlphaDeletedToken', maxTokens: 10000 })
  assert(targetSearch.results.some(item => item.id === first.id && item.correctionId === corrected.correctionId))
  assert.deepEqual((await search({ updated: true })).results.map(item => item.id), [first.id])
  assert.deepEqual((await search({ reference: first.id, referenceDirection: 'referencing' })).results.map(item => item.id), [corrected.correctionId])
  const removed = await storage('DELETE', `?sessionId=${session.id}&scope=card&cardId=${first.id}`, { 'x-context-staging-confirm': 'delete-card' })
  assert.equal(removed.status, 200)
  assert.equal((await search({ query: 'AlphaDeletedToken', maxTokens: 10000 })).total, 0)
  assert.equal((await search({ id: first.id })).total, 0)
  assert.equal((await search({ query: '温度', maxTokens: 10000 })).total, 1)
  assert.equal((await search({ corrects: first.id })).total, 0)
  assert.equal((await search({ reference: first.id })).total, 0)
  assert.deepEqual((await search({ id: parent.id })).results[0].children, [second.id])
  const correctedAfterDelete = (await search({ query: 'CorrectedToken', maxTokens: 10000 })).results[0]
  assert.equal(correctedAfterDelete.corrects, undefined)
  assert.deepEqual(correctedAfterDelete.path, [corrected.correctionId])
  await assert.rejects(readCard(first.id), /historical card may have been deleted/i)
  assert.match((await readCard(second.id))[0].text, /BetaSurvivesToken/)
  const removeCorrection = await storage('DELETE', `?sessionId=${session.id}&scope=card&cardId=${corrected.correctionId}`, { 'x-context-staging-confirm': 'delete-card' })
  assert.equal(removeCorrection.status, 200)
  assert.equal((await search({ query: 'CorrectedToken', maxTokens: 10000 })).total, 0)
  const raw = new DatabaseSync(snapshotPath)
  try {
    assert.equal(raw.prepare('SELECT count(*) AS count FROM card_index WHERE session_id = ?').get(session.id).count, 2)
    assert.equal(raw.prepare('SELECT count(*) AS count FROM card_index WHERE session_id = ? AND id IN (?, ?)').get(session.id, first.id, corrected.correctionId).count, 0)
    const parentRefs = JSON.parse(raw.prepare('SELECT refs FROM card_index WHERE session_id = ? AND id = ?').get(session.id, parent.id).refs)
    assert.deepEqual(parentRefs, [second.id])
    const usage = raw.prepare('SELECT card_bytes AS cardBytes, snapshot_bytes AS snapshotBytes, index_bytes AS indexBytes FROM storage_usage WHERE session_id = ?').get(session.id)
    const indexed = raw.prepare('SELECT count(*) AS count FROM card_index WHERE session_id = ?').get(session.id).count
    assert.ok(indexed > 0 && usage.indexBytes > 0)
  } finally { raw.close() }
})

test('automatic reclaim removes archived card index rows and evidence-only release keeps cards searchable', async t => {
  const env = fixture(t)
  env.services.workspaceRegistry = { archivedSessionIds: ['archived-search'] }
  const archived = env.addSession('archived-search', { time: 100, ownDisplay: true })
  archived.seen()
  const { id: archivedId } = await archived.stage({ conclusion: 'ArchivedUniqueToken 归档关键词', task: 'archive-task' })
  const active = env.addSession('active-search', { time: 200, ownDisplay: false })
  active.seen()
  const { id: activeId } = await active.stage({ conclusion: 'ActiveUniqueToken 活跃关键词', task: 'active-task' })
  const before = (await env.storage()).body
  const archivedRow = before.sessions.find(row => row.sessionId === 'archived-search')
  assert.ok(archivedRow.snapshotBytes > 0 && archivedRow.indexBytes > 0)
  const evidenceOnly = await env.quota('PUT', {
    quotaBytes: Math.ceil(before.totalBytes / 0.96), reclaimRatio: 0.95, reclaimTargetRatio: 0.8,
    stages: [{ kind: 'archived-evidence', enabled: true }, { kind: 'archived-cards', enabled: false }, { kind: 'inactive-evidence', enabled: false }],
  })
  assert.equal(evidenceOnly.status, 200)
  assert(evidenceOnly.body.lastReclaim.actions.some(action => action.kind === 'archived-evidence' && action.sessionId === 'archived-search'))
  const afterEvidence = (await env.storage()).body
  const released = afterEvidence.sessions.find(row => row.sessionId === 'archived-search')
  assert.equal(released.snapshotBytes, 0)
  assert.ok(released.indexBytes > 0 && released.cardBytes > 0)
  assert.equal((await env.search({ query: 'ArchivedUniqueToken' }, archived.session)).results[0].id, archivedId)
  assert.equal((await env.search({ query: 'ArchivedUniqueToken' }, active.session)).total, 0)
  await assert.rejects(env.read(archivedId, archived.session, undefined, 'evidence'), /original display snapshot is missing/i)
  assert.match((await env.read(archivedId, archived.session, undefined, 'card'))[0].text, /ArchivedUniqueToken/)
  const totalAfterEvidence = afterEvidence.totalBytes
  const cardsOnly = await env.quota('PUT', {
    quotaBytes: Math.ceil(totalAfterEvidence / 0.96), reclaimRatio: 0.95, reclaimTargetRatio: 0.8,
    stages: [{ kind: 'archived-evidence', enabled: false }, { kind: 'archived-cards', enabled: true }, { kind: 'inactive-evidence', enabled: false }],
  })
  assert.equal(cardsOnly.status, 200)
  const cardAction = cardsOnly.body.lastReclaim.actions.find(action => action.kind === 'archived-cards')
  assert(cardAction && cardAction.sessionId === 'archived-search' && cardAction.freedBytes > 0)
  const afterCards = (await env.storage()).body
  assert.equal(afterCards.sessions.some(row => row.sessionId === 'archived-search'), false)
  assert.equal(afterCards.sessions.find(row => row.sessionId === 'active-search').indexBytes > 0, true)
  assert.equal((await env.search({ query: 'ArchivedUniqueToken' }, archived.session)).total, 0)
  assert.equal((await env.search({ query: 'ArchivedUniqueToken' }, active.session)).total, 0)
  assert.equal((await env.search({ query: 'ActiveUniqueToken' }, active.session)).results[0].id, activeId)
  await assert.rejects(env.read(archivedId, archived.session, undefined, 'card'), /historical card may have been deleted/i)
  const raw = new DatabaseSync(env.snapshotPath)
  try {
    assert.equal(raw.prepare('SELECT count(*) AS count FROM card_index WHERE session_id = ?').get('archived-search').count, 0)
    assert.equal(raw.prepare('SELECT count(*) AS count FROM card_fts WHERE rowid IN (SELECT rowid FROM card_index WHERE session_id = ?)').get('archived-search').count, 0)
    assert.equal(raw.prepare('SELECT count(*) AS count FROM snapshots WHERE session_id = ?').get('archived-search').count, 0)
    assert.ok(raw.prepare('SELECT count(*) AS count FROM card_index WHERE session_id = ?').get('active-search').count > 0)
  } finally { raw.close() }
})

test('search metering counts index bytes incrementally without counting original Session references', async t => {
  const env = fixture(t)
  env.seen()
  const { id } = await env.stage({ conclusion: 'MeteredUniqueToken 中文结论', task: 'meter-task' })
  const before = (await env.storage()).body
  assert.equal(before.sessions.length, 1)
  const row = before.sessions[0]
  assert.equal(row.snapshotBytes, 0)
  assert.ok(row.cardBytes > 0 && row.indexBytes > 0)
  assert.equal(before.totalBytes, row.cardBytes + row.snapshotBytes + row.indexBytes)
  assert.ok(row.cardBytes + row.indexBytes < Buffer.byteLength(JSON.stringify(original)))
  const found = await env.search({ query: 'MeteredUniqueToken' })
  assert.equal(found.results[0].id, id)
  assert.equal((await env.storage()).body.totalBytes, before.totalBytes)
  const database = new DatabaseSync(env.snapshotPath)
  try {
    const usage = database.prepare('SELECT card_bytes AS cardBytes, snapshot_bytes AS snapshotBytes, index_bytes AS indexBytes FROM storage_usage WHERE session_id = ?').get(env.session.id)
    assert.deepEqual({ ...usage }, { cardBytes: row.cardBytes, snapshotBytes: 0, indexBytes: row.indexBytes })
    const indexRow = database.prepare('SELECT search_text, tokens FROM card_index WHERE session_id = ? AND id = ?').get(env.session.id, id)
    assert(indexRow.tokens.length > 0)
    assert(!indexRow.search_text.includes('unique-visible-marker') && !indexRow.search_text.includes('original output'))
    assert(!indexRow.tokens.split(' ').includes('original') && !indexRow.tokens.split(' ').includes('visible'))
  } finally { database.close() }
  const other = env.addSession('session-two', { time: 300 })
  other.seen()
  const { id: otherId } = await other.stage({ conclusion: 'MeteredUniqueToken other session only', task: 'other-task' })
  assert.equal((await env.search({ query: 'MeteredUniqueToken' })).total, 1)
  const foreign = await env.search({ query: 'MeteredUniqueToken' }, other.session)
  assert.equal(foreign.total, 1)
  assert.equal(foreign.results[0].id, otherId)
  assert.equal((await env.storage('DELETE', `?sessionId=${env.session.id}&scope=card&cardId=${id}`, { 'x-context-staging-confirm': 'delete-card' })).status, 200)
  const afterDelete = (await env.storage()).body
  assert.equal(afterDelete.sessions.length, 1)
  assert.equal(afterDelete.sessions[0].sessionId, 'session-two')
  assert.equal(afterDelete.totalBytes, afterDelete.sessions[0].cardBytes + afterDelete.sessions[0].indexBytes)
})

test('legacy cards without a known creation time stay unset after search index rebuild and old fake times are discarded', async t => {
  for (const mode of ['legacy-snapshots', 'old-search-index']) {
    const env = fixture(t)
    const legacy = JSON.stringify([{ type: 'text', text: 'legacy output' }])
    const raw = new DatabaseSync(env.snapshotPath)
    raw.exec(`CREATE TABLE snapshots (
      session_id TEXT NOT NULL, id TEXT NOT NULL, source_seq INTEGER NOT NULL,
      content TEXT NOT NULL, card TEXT NOT NULL, PRIMARY KEY (session_id, id)
    ) STRICT;`)
    raw.prepare('INSERT INTO snapshots VALUES (?, ?, ?, ?, ?)').run('session-one', 'legacy-card', 17, legacy, 'Context staging card legacy-card\n旧卡未知时间关键词 LegacyTimeToken\nRead original with context_staging_read.')
    if (mode === 'old-search-index') {
      raw.exec(`CREATE TABLE card_index (
        session_id TEXT NOT NULL, id TEXT NOT NULL, created_at INTEGER NOT NULL,
        kind TEXT NOT NULL, source TEXT NOT NULL, source_seq INTEGER NOT NULL,
        task TEXT, title TEXT NOT NULL, conclusion TEXT NOT NULL, carry TEXT NOT NULL,
        search_text TEXT NOT NULL, refs TEXT NOT NULL, corrects TEXT,
        PRIMARY KEY (session_id, id)
      ) STRICT;`)
      raw.prepare('INSERT INTO card_index VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'session-one', 'legacy-card', Date.now(), 'stage', 'tool', 17, null, '旧卡未知时间关键词',
        '旧卡未知时间关键词 LegacyTimeToken', '[]', '旧卡未知时间关键词 legacytimetoken', '[]', null)
      raw.exec("CREATE VIRTUAL TABLE card_fts USING fts5(tokens, tokenize = 'unicode61')")
    }
    raw.close()
    const found = await env.search({ query: 'LegacyTimeToken' })
    assert.equal(found.total, 1, mode)
    assert.equal(found.results[0].id, 'legacy-card', mode)
    assert.equal(Object.hasOwn(found.results[0], 'createdAt'), false, mode)
    assert.equal((await env.search({ query: 'LegacyTimeToken', from: new Date(0).toISOString() })).total, 0, mode)
    assert.equal((await env.search({ query: 'LegacyTimeToken', to: new Date(Date.now() + 1000).toISOString() })).total, 0, mode)
    assert.match((await env.readCard('legacy-card'))[0].text, /旧卡未知时间关键词/)
    const stored = (await env.storage()).body
    assert.ok(stored.sessions[0].indexBytes > 0, mode)
    env.reopen(true)
    const reopened = await env.search({ id: 'legacy-card' })
    assert.equal(Object.hasOwn(reopened.results[0], 'createdAt'), false, mode)
    assert.equal((await env.storage()).body.totalBytes, stored.totalBytes, mode)
  }
})

test('interrupted saved card retry keeps one searchable index entry and createdAt across search and reopen', async t => {
  const env = fixture(t)
  env.seen()
  let savedId
  const estimate = env.meter.estimateMessage
  let fired = false
  env.meter.estimateMessage = message => {
    if (!fired) {
      fired = true
      queueMicrotask(() => env.observe({ seq: 999, type: 'agent/inbox/spliced', data: { inserted: [{ role: 'user' }] } }))
    }
    return estimate(message)
  }
  await assert.rejects(env.stage({ conclusion: 'RetryUniqueToken 中文结论', task: 'retry-task' }), error => {
    savedId = error.message.match(/Saved output (cs-[a-f0-9-]+)/)?.[1]
    return Boolean(savedId) && /user message arrived/i.test(error.message)
  })
  env.meter.estimateMessage = estimate
  const indexed = await env.search({ query: 'RetryUniqueToken' })
  assert.equal(indexed.total, 1)
  assert.equal(indexed.results[0].id, savedId)
  const createdAt = indexed.results[0].createdAt
  assert(createdAt && !Number.isNaN(Date.parse(createdAt)))
  const beforeRetry = (await env.storage()).body
  const retried = await env.stage({ conclusion: 'RetryUniqueToken 中文结论', task: 'retry-task' })
  assert.equal(retried.id, savedId)
  const afterRetry = await env.search({ query: 'RetryUniqueToken' })
  assert.equal(afterRetry.total, 1)
  assert.equal(afterRetry.results[0].id, savedId)
  assert.equal(afterRetry.results[0].createdAt, createdAt)
  assert.equal((await env.storage()).body.totalBytes, beforeRetry.totalBytes)
  env.reopen(true)
  const reopened = await env.search({ query: 'RetryUniqueToken' })
  assert.equal(reopened.total, 1)
  assert.equal(reopened.results[0].id, savedId)
  assert.equal(reopened.results[0].createdAt, createdAt)
  assert.deepEqual(await env.read(savedId), original)
  const raw = new DatabaseSync(env.snapshotPath)
  try {
    assert.equal(raw.prepare('SELECT count(*) AS count FROM card_index WHERE session_id = ? AND id = ?').get(env.session.id, savedId).count, 1)
    assert.equal(raw.prepare('SELECT count(*) AS count FROM card_fts').get().count, 1)
  } finally { raw.close() }
})

test('search and card readback remain available while storage pause blocks new staging writes', async t => {
  const disabledStages = defaultReclaimStages.map(stage => ({ ...stage, enabled: false }))
  const env = fixture(t, { quotaBytes: 1, reclaimStages: disabledStages })
  env.seen()
  const { id } = await env.stage({ conclusion: 'PausedSearchToken 暂停时仍可检索', task: 'pause-task' })
  const paused = await env.quota()
  assert.equal(paused.body.paused, true)
  const found = await env.search({ query: 'PausedSearchToken' })
  assert.equal(found.results[0].id, id)
  assert.match((await env.readCard(id))[0].text, /PausedSearchToken/)
  assert.deepEqual(await env.read(id), original)
  const blocked = env.addSession('blocked-paused', { time: 500 })
  blocked.seen()
  await assert.rejects(blocked.stage({ conclusion: 'Blocked' }), /paused/i)
  assert.equal((await env.storage()).body.sessions.some(row => row.sessionId === 'blocked-paused'), false)
})

test('existing storage usage migrates once and receives incremental index bytes when legacy cards are indexed', async t => {
  const env = fixture(t)
  const legacyContent = JSON.stringify([{ type: 'text', text: 'legacy inline output' }])
  const legacyCard = 'Context staging card legacy-storage\n迁移旧卡关键词 MigratedIndexToken\nRead original with context_staging_read.'
  const cardBytes = Buffer.byteLength(legacyCard)
  const snapshotBytes = Buffer.byteLength(legacyContent)
  const raw = new DatabaseSync(env.snapshotPath)
  raw.exec(`
    CREATE TABLE snapshots (
      session_id TEXT NOT NULL, id TEXT NOT NULL, source_seq INTEGER NOT NULL,
      content TEXT NOT NULL, card TEXT NOT NULL, PRIMARY KEY (session_id, id)
    ) STRICT;
    CREATE TABLE storage_usage (
      session_id TEXT PRIMARY KEY, card_bytes INTEGER NOT NULL DEFAULT 0,
      snapshot_bytes INTEGER NOT NULL DEFAULT 0
    ) STRICT, WITHOUT ROWID;
  `)
  raw.prepare('INSERT INTO snapshots VALUES (?, ?, ?, ?, ?)').run('session-one', 'legacy-storage', 17, legacyContent, legacyCard)
  raw.prepare('INSERT INTO storage_usage VALUES (?, ?, ?)').run('session-one', cardBytes, snapshotBytes)
  raw.close()
  const before = (await env.storage()).body
  assert.deepEqual({ ...before.sessions[0] }, { sessionId: 'session-one', cardBytes, snapshotBytes, indexBytes: 0, vectorBytes: 0 })
  assert.equal(before.totalBytes, cardBytes + snapshotBytes)
  const found = await env.search({ query: 'MigratedIndexToken' })
  assert.equal(found.total, 1)
  assert.equal(found.results[0].id, 'legacy-storage')
  assert.equal(Object.hasOwn(found.results[0], 'createdAt'), false)
  const after = (await env.storage()).body
  const row = after.sessions[0]
  assert.ok(row.indexBytes > 0)
  assert.equal(row.cardBytes, cardBytes)
  assert.equal(row.snapshotBytes, snapshotBytes)
  assert.equal(after.totalBytes, row.cardBytes + row.snapshotBytes + row.indexBytes)
  const check = new DatabaseSync(env.snapshotPath)
  try {
    const columns = check.prepare('PRAGMA table_info(storage_usage)').all().map(column => column.name)
    assert(columns.includes('index_bytes'))
    const indexed = check.prepare('SELECT count(*) AS count FROM card_index WHERE session_id = ?').get('session-one').count
    assert.equal(indexed, 1)
  } finally { check.close() }
  env.reopen(true)
  assert.equal((await env.storage()).body.totalBytes, after.totalBytes)
  assert.equal((await env.search({ id: 'legacy-storage' })).total, 1)
})

test('Sidebar filters before loading snapshots and keeps title, substring and legacy matches', async t => {
  const { session, call, result, stage, cards, snapshotPath } = phaseFixture(t)
  const ids = []
  for (let i = 0; i < 12; i++) {
    const name = `scope-${i}`
    const sourceSeq = result(call(name), name)
    call(`stage-${name}`)
    ids.push((await stage({ sourceSeq, task: name, title: `Ä计量样本${i}`, conclusion: `CoolingSensor-${i}.` })).id)
  }
  const query = q => cards(`?sessionId=${session.id}&${q}`)
  for (const q of ['q=ä计量样本8', 'q=计量样本8', 'q=lingsensor-8', 'task=scope-8', `q=${ids[8]}`]) {
    const { value, queries } = await withSqlTrace(() => query(q))
    assert.deepEqual(value.body.cards.map(card => card.id), [ids[8]])
    const reads = queries.filter(({ sql }) => /FROM snapshots/i.test(sql))
    assert.ok(reads.every(row => row.rows <= 1), JSON.stringify(reads))
  }
  const db = new DatabaseSync(snapshotPath)
  try { db.prepare('DELETE FROM card_index WHERE id = ?').run(ids[8]) } finally { db.close() }
  assert.deepEqual((await query('q=计量样本8')).body.cards.map(card => card.id), [ids[8]])
})

async function withSqlTrace(run) {
  const originalPrepare = DatabaseSync.prototype.prepare
  const queries = []
  DatabaseSync.prototype.prepare = function (sql) {
    const statement = originalPrepare.call(this, sql)
    return new Proxy(statement, {
      get(target, property) {
        if ((property === 'all' || property === 'get') && !/^PRAGMA\b/i.test(sql.trim())) {
          return (...args) => {
            const result = target[property](...args)
            queries.push({
              sql: sql.replace(/\s+/g, ' ').trim(),
              rows: property === 'all' ? result.length : result === undefined ? 0 : 1,
            })
            return result
          }
        }
        const value = target[property]
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }
  try {
    return { value: await run(queries), queries }
  } finally {
    DatabaseSync.prototype.prepare = originalPrepare
  }
}

test('healthy reopen exact ID and keyword searches read hits and required relations instead of every session card', async t => {
  const harness = phaseFixture(t)
  const { call, result, stage, merge, review, search, reopen, snapshotPath } = harness
  async function make(name, token, task, carry = [], keyword = '') {
    const first = call(`trace-${name}`)
    const seq = result(first, `trace-${name}`)
    call(`trace-${name}-read`)
    const { id } = await stage({ sourceSeq: seq, conclusion: `${token} ${keyword} ${'独有证据说明。'.repeat(16)}`, task, carry })
    return { id, first, seq }
  }
  const a = await make('a', 'AlphaTraceToken', 'trace-task', ['SharedTraceFact'], 'TraceToken')
  const b = await make('b', 'BetaTraceToken', 'trace-task', ['SharedTraceFact'], 'TraceToken')
  const parent = await merge({ action: 'submit', childIds: [a.id, b.id], conclusion: `ParentTraceToken TraceToken ${'汇总结论说明。'.repeat(24)}` })
  const currentSeq = result(call('trace-current'), 'trace-current', false, [{ type: 'text', text: 'Current revised evidence.' }])
  call('trace-review-ready')
  const corrected = await review({ id: a.id, currentSeq, correction: { conclusion: `CorrectedTraceToken TraceToken ${'更正后结论。'.repeat(16)}`, change: '读数增加。' } })
  assert.equal(corrected.status, 'corrected')
  for (let index = 0; index < 10; index++) await make(`other-${index}`, `UnrelatedToken${index}`, 'other-task')
  const totalCards = (() => {
    const raw = new DatabaseSync(snapshotPath)
    try { return raw.prepare('SELECT count(*) AS count FROM snapshots WHERE session_id = ?').get(harness.session.id).count } finally { raw.close() }
  })()
  assert.equal(totalCards, 14)
  reopen(true)
  const exact = await withSqlTrace(() => search({ id: a.id }))
  assert.equal(exact.value.total, 1)
  assert.equal(exact.value.results[0].id, a.id)
  assert.deepEqual(exact.value.results[0].path, [parent.id, a.id])
  assert.equal(exact.value.results[0].correctionId, corrected.correctionId)
  const exactMaxRows = Math.max(0, ...exact.queries.map(query => query.rows))
  assert.ok(exactMaxRows <= 4, `exact ID read ${exactMaxRows} rows in one query from a ${totalCards}-card session`)
  assert.equal(exact.queries.filter(query => /^SELECT tokens FROM card_fts WHERE rowid = \?$/.test(query.sql)).length, 0, 'healthy reopen must not check full-text rows one by one')
  assert.equal(exact.queries.filter(query => /FROM snapshots WHERE session_id = \? ORDER BY rowid$/.test(query.sql)).length, 0, 'healthy reopen must not fetch every snapshot')
  reopen(true)
  const keyword = await withSqlTrace(() => search({ query: 'TraceToken', maxTokens: 10000 }))
  assert.equal(keyword.value.total, 4)
  assert.deepEqual(keyword.value.results.map(item => item.id).sort(), [a.id, b.id, parent.id, corrected.correctionId].sort())
  assert(keyword.value.results.some(item => item.id === a.id && item.correctionId === corrected.correctionId))
  const keywordMaxRows = Math.max(0, ...keyword.queries.map(query => query.rows))
  assert.ok(keywordMaxRows <= 4, `keyword search read ${keywordMaxRows} rows in one query from a ${totalCards}-card session`)
  assert.equal(keyword.queries.filter(query => /^SELECT tokens FROM card_fts WHERE rowid = \?$/.test(query.sql)).length, 0, 'healthy reopen must not check full-text rows one by one')
  assert.equal(keyword.queries.filter(query => /FROM snapshots WHERE session_id = \? ORDER BY rowid$/.test(query.sql)).length, 0, 'healthy reopen must not fetch every snapshot')
})

test('index repair fetches only missing card bodies and checks full-text state set-wise', async t => {
  const harness = phaseFixture(t)
  const { call, result, stage, search, reopen, snapshotPath } = harness
  const ids = []
  for (let index = 0; index < 8; index++) {
    const sourceSeq = result(call(`repair-${index}`), `repair-${index}`)
    call(`repair-read-${index}`)
    const { id } = await stage({ sourceSeq, conclusion: `BackfillUnique${index} 索引修复结论`, task: 'repair-task' })
    ids.push(id)
  }
  const missingId = ids[4]
  const raw = new DatabaseSync(snapshotPath)
  raw.prepare('DELETE FROM card_fts WHERE rowid IN (SELECT rowid FROM card_index WHERE session_id = ? AND id = ?)').run(harness.session.id, missingId)
  raw.prepare('DELETE FROM card_index WHERE session_id = ? AND id = ?').run(harness.session.id, missingId)
  raw.close()
  reopen(true)
  const traced = await withSqlTrace(() => search({ id: missingId }))
  assert.equal(traced.value.total, 1)
  assert.equal(traced.value.results[0].id, missingId)
  const snapshotContentRows = traced.queries
    .filter(query => /FROM snapshots/i.test(query.sql) && /content/i.test(query.sql))
    .reduce((sum, query) => sum + query.rows, 0)
  assert.equal(snapshotContentRows, 1, `repair read ${snapshotContentRows} snapshot bodies for one missing index row`)
  const maxRows = Math.max(0, ...traced.queries.map(query => query.rows))
  assert.ok(maxRows <= 4, `repair read ${maxRows} rows in one query from an ${ids.length}-card session`)
  assert.equal(traced.queries.filter(query => /^SELECT tokens FROM card_fts WHERE rowid = \?$/.test(query.sql)).length, 0)
})

test('token budget too small for the first result fails explicitly without an unchanged cursor or skipping results', async t => {
  const harness = phaseFixture(t)
  const { call, result, stage, search } = harness
  const ids = []
  for (let index = 0; index < 3; index++) {
    const sourceSeq = result(call(`budget-${index}`), `budget-${index}`)
    call(`budget-read-${index}`)
    const { id } = await stage({ sourceSeq, conclusion: `BudgetTokenSearch ${'结论内容说明。'.repeat(30)} ${index}`, task: 'budget-trace' })
    ids.push(id)
  }
  let observation
  for (let budget = 1; budget < 4000 && !observation; budget++) {
    try {
      const receipt = await search({ query: 'BudgetTokenSearch', pageSize: 5, maxTokens: budget })
      observation = { receipt, budget }
    } catch (error) {
      if (/too small to return the first result/i.test(error.message)) observation = { error, budget }
      else if (!/too small for the response envelope/i.test(error.message)) throw error
    }
  }
  assert.ok(observation?.error, observation?.receipt ? `Expected explicit budget error; got ${JSON.stringify({ budget: observation.budget, returned: observation.receipt.returned, hasMore: observation.receipt.hasMore, nextOffset: observation.receipt.nextOffset, truncated: observation.receipt.truncatedByTokens })}` : 'no budget observation')
  assert.match(observation.error.message, /token budget \d+ is too small to return the first result/i)
  await assert.rejects(search({ query: 'BudgetTokenSearch', pageSize: 5, maxTokens: observation.budget }), /too small to return the first result/i)
  const full = await search({ query: 'BudgetTokenSearch', pageSize: 5, maxTokens: 10000 })
  assert.equal(full.total, 3)
  assert.deepEqual(full.results.map(item => item.id).sort(), [...ids].sort())
  assert.equal(full.hasMore, false)
  const recovered = await search({ query: 'BudgetTokenSearch', pageSize: 5, maxTokens: observation.budget + 5000 })
  assert.deepEqual(recovered.results.map(item => item.id), full.results.map(item => item.id))
  assert.equal(recovered.hasMore, false)
})


async function startEmbeddingServer(t, vectorFor) {
  const requests = []
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'POST' || request.url !== '/v1/embeddings') { response.writeHead(404).end(); return }
      const parts = []
      for await (const part of request) parts.push(part)
      const body = JSON.parse(Buffer.concat(parts).toString())
      requests.push(body)
      const inputs = Array.isArray(body.input) ? body.input : [body.input]
      const vectorForText = typeof vectorFor === 'function' ? vectorFor : vectorFor[body.model]
      const data = inputs.map((text, index) => ({ object: 'embedding', index, embedding: vectorForText(text, body.model) }))
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ object: 'list', model: body.model, data, usage: { prompt_tokens: 1, total_tokens: 1 } }))
    } catch (error) {
      response.writeHead(500).end(String(error))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections?.(); server.close() })
  return { url: `http://127.0.0.1:${server.address().port}/v1`, requests, server }
}

async function unusedLocalUrl(t) {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return `http://127.0.0.1:${port}/v1`
}

test('hybrid search loads sqlite-vec, fuses keyword and semantic ranks, and stays session-scoped', async t => {
  const vectorFor = text => {
    if (text === '压力') return [1, 0, 0]
    if (text.includes('压力')) return [0, 1, 0]
    if (/温度|发热|热度|冷却|热管理/.test(text)) return [1, 0, 0]
    return [0, 0, 1]
  }
  const embedding = await startEmbeddingServer(t, vectorFor)
  const { stage, call, result, search, snapshotPath, session } = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1, searchTokenBudget: 10000,
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 1000,
  })
  async function makeCard(name, fields) {
    const sourceSeq = result(call(name + '-source'), name + '-source')
    call(name + '-stage')
    const receipt = await stage({ sourceSeq, ...fields })
    return receipt.id
  }
  const hot = await makeCard('hot', { conclusion: '温度记录确认传感器稳定。', task: '传感器温度排查', carry: ['Unverified: calibration drift.'] })
  const pressure = await makeCard('pressure', { conclusion: '压力检查确认管道正常。', task: '管道压力排查' })

  const synonym = await search({ query: '发热' })
  assert.equal(synonym.searchMode, 'hybrid')
  assert.equal(synonym.vector.status, 'used')
  assert.equal(synonym.vector.backend, 'sqlite-vec')
  assert.equal(synonym.vector.model, 'test-embed')
  assert.equal(synonym.vector.dimensions, 3)
  assert.equal(synonym.results[0].id, hot)
  assert(synonym.results.some(item => item.id === pressure))
  assert(synonym.usedTokens <= synonym.tokenBudget)

  // Keyword hits only pressure; semantic ranks hot first and pressure second.
  // RRF puts pressure (present in both lists) ahead of the semantic-only hit.
  const fused = await search({ query: '压力' })
  assert.equal(fused.searchMode, 'hybrid')
  assert.equal(fused.vector.status, 'used')
  assert.deepEqual(fused.results.map(item => item.id), [pressure, hot])

  const foreign = await search({ query: '发热' }, { ...session, id: 'session-two' })
  assert.deepEqual(foreign.results, [])

  const raw = new DatabaseSync(snapshotPath, { allowExtension: true })
  raw.loadExtension(createRequire(import.meta.url)('sqlite-vec').getLoadablePath())
  assert.match(raw.prepare('SELECT vec_version() AS version').get().version, /^v0\./)
  assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM card_embedding_map').get().count, 2)
  assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM card_vectors').get().count, 2)
  raw.close()
})

test('missing configuration and extension failures fall back to full-text without embedding requests', async t => {
  const plain = phaseFixture(t)
  const plainSeq = plain.result(plain.call('plain-source'), 'plain-source')
  plain.call('plain-stage')
  const plainReceipt = await plain.stage({ sourceSeq: plainSeq, conclusion: '缺少配置时的温度记录。', task: '温度排查' })
  const plainSearch = await plain.search({ query: '温度' })
  assert.equal(plainSearch.searchMode, 'fts')
  assert.equal(plainSearch.vector.status, 'disabled')
  assert.match(plainSearch.vector.reason, /not configured/i)
  assert.equal(plainSearch.results[0].id, plainReceipt.id)

  const embedding = await startEmbeddingServer(t, () => [1, 0, 0])
  const broken = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1,
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 1000,
    sqliteVecPath: join(import.meta.dirname, 'missing-sqlite-vec-extension.dylib'),
  })
  const brokenSeq = broken.result(broken.call('broken-source'), 'broken-source')
  broken.call('broken-stage')
  const brokenReceipt = await broken.stage({ sourceSeq: brokenSeq, conclusion: '扩展失败时的压力记录。', task: '压力排查' })
  const brokenSearch = await broken.search({ query: '压力' })
  assert.equal(brokenSearch.searchMode, 'fts')
  assert.equal(brokenSearch.vector.status, 'unavailable')
  assert.match(brokenSearch.vector.reason, /sqlite-vec|extension/i)
  assert.equal(brokenSearch.results[0].id, brokenReceipt.id)
  assert.equal(embedding.requests.length, 0)
})

test('non-local embedding services are rejected and never used', async t => {
  const { stage, call, result, search } = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1, embeddingTimeoutMs: 1000,
    embeddingBaseUrl: 'https://api.example.invalid/v1', embeddingModel: 'online-model',
  })
  const sourceSeq = result(call('offline-source'), 'offline-source')
  call('offline-stage')
  const { id } = await stage({ sourceSeq, conclusion: '仅保留本地全文的温度记录。', task: '本地检索' })
  const started = performance.now()
  const receipt = await search({ query: '温度' })
  assert(performance.now() - started < 1000)
  assert.equal(receipt.searchMode, 'fts')
  assert.equal(receipt.vector.status, 'disabled')
  assert.match(receipt.vector.reason, /local|loopback/i)
  assert.equal(receipt.results[0].id, id)
})

test('offline or failing local embedding service keeps full-text search working', async t => {
  const offlineUrl = await unusedLocalUrl(t)
  const offline = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1, embeddingTimeoutMs: 1000,
    embeddingBaseUrl: offlineUrl, embeddingModel: 'test-embed',
  })
  const offlineSeq = offline.result(offline.call('offline-source'), 'offline-source')
  offline.call('offline-stage')
  const offlineCard = await offline.stage({ sourceSeq: offlineSeq, conclusion: '离线时的管道压力记录。', task: '离线压力' })
  const offlineSearch = await offline.search({ query: '压力' })
  assert.equal(offlineSearch.searchMode, 'fts')
  assert.equal(offlineSearch.vector.status, 'unavailable')
  assert.match(offlineSearch.vector.reason, /embedding service/i)
  assert.equal(offlineSearch.results[0].id, offlineCard.id)

  const failingServer = createServer((request, response) => { response.writeHead(503).end('busy') })
  failingServer.listen(0, '127.0.0.1')
  await once(failingServer, 'listening')
  t.after(() => { failingServer.closeAllConnections?.(); failingServer.close() })
  const failing = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1, embeddingTimeoutMs: 1000,
    embeddingBaseUrl: `http://127.0.0.1:${failingServer.address().port}/v1`, embeddingModel: 'test-embed',
  })
  const failingSeq = failing.result(failing.call('failing-source'), 'failing-source')
  failing.call('failing-stage')
  const failingCard = await failing.stage({ sourceSeq: failingSeq, conclusion: '模型返回错误时的温度记录。', task: '模型故障' })
  const failingSearch = await failing.search({ query: '温度' })
  assert.equal(failingSearch.searchMode, 'fts')
  assert.equal(failingSearch.vector.status, 'unavailable')
  assert.match(failingSearch.vector.reason, /embedding service/i)
  assert.equal(failingSearch.results[0].id, failingCard.id)
})

test('slow embedding never blocks staging and times out search to full-text', async t => {
  const pendingResponses = []
  const slowServer = createServer((request, response) => { pendingResponses.push(response) })
  slowServer.listen(0, '127.0.0.1')
  await once(slowServer, 'listening')
  t.after(() => { slowServer.closeAllConnections?.(); slowServer.close() })
  const { stage, call, result, search, read } = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1, embeddingTimeoutMs: 300,
    embeddingBaseUrl: `http://127.0.0.1:${slowServer.address().port}/v1`, embeddingModel: 'test-embed',
  })
  const sourceSeq = result(call('slow-source'), 'slow-source')
  call('slow-stage')
  const stagingStarted = performance.now()
  const { id } = await stage({ sourceSeq, conclusion: '慢请求时的压力记录。', task: '慢请求' })
  const stagingMs = performance.now() - stagingStarted
  assert(stagingMs < 150, `staging waited ${stagingMs}ms for embedding`)
  assert((await read(id)).length > 0)
  const searchStarted = performance.now()
  const receipt = await search({ query: '压力' })
  const searchMs = performance.now() - searchStarted
  assert(searchMs < 1500, `search took ${searchMs}ms`)
  assert.equal(receipt.searchMode, 'fts')
  assert.equal(receipt.vector.status, 'unavailable')
  assert.match(receipt.vector.reason, /timeout/i)
  assert.equal(receipt.results[0].id, id)
})

test('local embedding recovery backfills missing cards in bounded natural batches without idle polling', async t => {
  const vectorFor = text => {
    if (text === '发热' || text.includes('目标旧卡')) return [1, 0, 0]
    return [0, 1, 0]
  }
  const embedding = await startToggleEmbeddingServer(t, vectorFor)
  const { stage, call, result, search, reopen, snapshotPath, session } = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1, searchTokenBudget: 10000,
    backfillBatchSize: 2, backfillConcurrency: 1,
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 1000,
  })
  async function makeCard(name, conclusion) {
    const sourceSeq = result(call(name + '-source'), name + '-source')
    call(name + '-stage')
    const started = performance.now()
    const card = await stage({ sourceSeq, conclusion, task: '任务-' + name })
    return { id: card.id, sourceSeq, elapsed: performance.now() - started }
  }
  const names = ['一', '二', '三', '四', '五']
  const cards = []
  for (const [index, name] of names.entries()) {
    const created = await makeCard(name, index === 3 ? '目标旧卡温度稳定。' : `离线卡片${name}温度记录。`)
    assert(created.elapsed < 200, `offline card ${name} waited ${created.elapsed}ms`)
    cards.push(created.id)
  }
  const offlineStarted = performance.now()
  const offlineSearch = await search({ query: '离线卡片' })
  assert(performance.now() - offlineStarted < 300, 'offline keyword search waited for the local embedding service')
  assert.equal(offlineSearch.searchMode, 'fts')
  assert.equal(offlineSearch.vector.status, 'unavailable')
  assert.equal(embeddingMapCount(snapshotPath, 'session-one'), 0)
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(embeddingMapCount(snapshotPath, 'session-one'), 0)

  // Backfill must read only plugin card metadata, never raw sessions or snapshot text.
  const raw = new DatabaseSync(snapshotPath)
  raw.exec("UPDATE snapshots SET content = '{broken', card = 'should-not-embed'")
  raw.close()

  embedding.setOnline(true)
  embedding.setDelay(25)
  const acceptedBefore = embedding.onlineRequests.length
  reopen(true, { embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 1000 })
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(embedding.onlineRequests.length, acceptedBefore, 'opening the plugin started embedding work without a natural event')
  assert.equal(embeddingMapCount(snapshotPath, 'session-one'), 0)

  const cardTexts = new Set([
    ...names.map((name, index) => `任务-${name}\n${index === 3 ? '目标旧卡温度稳定。' : `离线卡片${name}温度记录。`}`),
    '任务-六\n恢复后的冷却记录。',
  ])
  const rawReads = []
  const originalReadEvents = session.readEvents
  session.readEvents = async (first, end) => {
    rawReads.push([first, end])
    return originalReadEvents(first, end)
  }
  const fresh = await makeCard('六', '恢复后的冷却记录。')
  assert.deepEqual(rawReads, [[fresh.sourceSeq, fresh.sourceSeq + 1]], 'backfill must not scan raw session events')
  session.readEvents = async () => { throw new Error('raw session must not be read during backfill') }
  await waitFor(() => embeddingMapCount(snapshotPath, 'session-one') === 3)
  assert.equal(embedding.stats().maxActive, 1)
  const afterCreation = embedding.inputs(embedding.onlineRequests).filter(text => cardTexts.has(text))
  assert.equal(afterCreation.length, 3, 'new card creation should embed only the new card plus one limited backfill batch')
  assert.equal(new Set(afterCreation).size, 3)

  await search({ query: '发热' })
  await waitFor(() => embeddingMapCount(snapshotPath, 'session-one') === 5)
  await search({ query: '发热' })
  await waitFor(() => embeddingMapCount(snapshotPath, 'session-one') === 6)
  assert.equal(embedding.maxConcurrent(text => text !== '发热'), 1)
  const acceptedCardTexts = embedding.inputs(embedding.onlineRequests).filter(text => cardTexts.has(text))
  assert.equal(acceptedCardTexts.length, 6)
  for (const text of cardTexts) assert.equal(acceptedCardTexts.filter(item => item === text).length, 1, `card text embedded more than once: ${text}`)
  assert(!acceptedCardTexts.some(text => text.includes('should-not-embed') || text.includes('unique-visible-marker') || text.includes('secret raw output')))

  const semantic = await search({ query: '发热' })
  assert.equal(semantic.searchMode, 'hybrid')
  assert.equal(semantic.vector.status, 'used')
  assert.equal(semantic.results[0].id, cards[3])
  assert(embedding.requests.every(request => request.model === 'test-embed'))
  await new Promise(resolve => setTimeout(resolve, 120))
  const settled = embedding.requests.length
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(embedding.requests.length, settled, 'embedding requests continued without a natural event')
  assert.equal(embedding.stats().active, 0)
})

test('manual backfill fills every missing card in the current session with bounded concurrency', async t => {
  const vectorFor = text => text.includes('温度') || text === '发热' ? [1, 0, 0] : [0, 1, 0]
  const embedding = await startToggleEmbeddingServer(t, vectorFor)
  const { stage, call, result, backfill, search, snapshotPath, session } = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1, searchTokenBudget: 10000,
    backfillBatchSize: 1, backfillConcurrency: 3,
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 1000,
  })
  async function makeCard(name, conclusion, carry) {
    const sourceSeq = result(call(name + '-source'), name + '-source')
    call(name + '-stage')
    return (await stage({ sourceSeq, conclusion, task: '任务-' + name, ...(carry ? { carry } : {}) })).id
  }
  const firstIds = []
  for (let index = 0; index < 5; index++) firstIds.push(await makeCard('一-' + index, `会话一温度记录${index}。`, ['会话一约束' + index]))
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(embeddingMapCount(snapshotPath, 'session-one'), 0)
  // Another session has a plugin-owned card in the same database. Backfill must stay session-scoped.
  const raw = new DatabaseSync(snapshotPath)
  raw.prepare(`INSERT INTO card_index (session_id, id, created_at, kind, source, source_seq, task, title, conclusion, carry, search_text, tokens, refs, corrects)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'session-two', 'cs-other-session', Date.now(), 'stage', 'tool', 999, '会话二任务', '会话二压力记录。',
    '会话二压力记录。', '[]', '会话二任务 会话二压力记录。', '会话二任务 会话二压力记录。', '[]', null,
  )
  raw.close()
  const second = { id: 'session-two' }
  embedding.setOnline(true)
  embedding.setDelay(40)
  const before = embedding.onlineRequests.length
  const receipt = await backfill({}, session)
  assert.equal(receipt.status, 'completed')
  assert.equal(receipt.model, 'test-embed')
  assert.equal(receipt.requested, 5)
  assert.equal(receipt.embedded, 5)
  assert.equal(receipt.failed, 0)
  assert.equal(receipt.remaining, 0)
  assert.equal(embedding.stats().maxActive, 3)
  const accepted = embedding.inputs(embedding.onlineRequests.slice(before))
  assert.equal(accepted.length, 5)
  assert(accepted.some(text => text.includes('会话一温度记录0') && text.includes('会话一约束0')))
  assert(!accepted.some(text => text.includes('会话二') || text.includes('unique-visible-marker')))
  assert.equal(embeddingMapCount(snapshotPath, 'session-one'), 5)
  assert.equal(embeddingMapCount(snapshotPath, 'session-two'), 0)

  const repeated = await backfill({}, session)
  assert.deepEqual(
    [repeated.status, repeated.requested, repeated.embedded, repeated.failed, repeated.remaining],
    ['completed', 0, 0, 0, 0],
  )
  assert.equal(embedding.onlineRequests.length - before, 5, 'manual backfill repeated already embedded cards')

  const other = await backfill({}, second)
  assert.equal(other.status, 'completed')
  assert.equal(other.requested, 1)
  assert.equal(other.embedded, 1)
  assert.equal(other.failed, 0)
  assert.equal(other.remaining, 0)
  assert.equal(embeddingMapCount(snapshotPath, 'session-two'), 1)
  assert.equal(embedding.inputs(embedding.onlineRequests.slice(before)).length, 6)

  const queryStart = embedding.onlineRequests.length
  const semantic = await search({ query: '发热' }, session)
  assert.equal(semantic.searchMode, 'hybrid')
  assert.equal(semantic.results.length, 5)
  assert(semantic.results.every(item => firstIds.includes(item.id)))
  const queryInputs = embedding.onlineRequests.slice(queryStart)
  assert.equal(embedding.inputs(queryInputs).length, 1)
  assert.equal(embedding.inputs(queryInputs)[0], '发热')
})

test('manual backfill reports disabled configuration and unavailable sqlite-vec without requests', async t => {
  const plain = phaseFixture(t, { batchMinTokens: 1, batchMaxTokens: 1 })
  const plainSeq = plain.result(plain.call('plain-source'), 'plain-source')
  plain.call('plain-stage')
  await plain.stage({ sourceSeq: plainSeq, conclusion: '缺少配置时的温度记录。', task: '温度排查' })
  const disabled = await plain.backfill()
  assert.equal(disabled.status, 'disabled')
  assert.match(disabled.reason, /not configured/i)
  assert.equal(disabled.embedded, 0)
  assert.equal(disabled.remaining, 1)
  assert(!('model' in disabled))

  const embedding = await startToggleEmbeddingServer(t, () => [1, 0, 0])
  embedding.setOnline(true)
  const broken = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1,
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 1000,
    sqliteVecPath: join(import.meta.dirname, 'missing-sqlite-vec-extension.dylib'),
  })
  const brokenSeq = broken.result(broken.call('broken-source'), 'broken-source')
  broken.call('broken-stage')
  await broken.stage({ sourceSeq: brokenSeq, conclusion: '扩展失败时的压力记录。', task: '压力排查' })
  const unavailable = await broken.backfill()
  assert.equal(unavailable.status, 'unavailable')
  assert.match(unavailable.reason, /sqlite-vec|extension/i)
  assert.equal(unavailable.embedded, 0)
  assert.equal(unavailable.remaining, 1)
  assert.equal(unavailable.model, 'test-embed')
  assert.equal(embedding.requests.length, 0)
})

test('backfill batch size and concurrency options are validated', t => {
  assert.throws(() => fixture(t, { backfillBatchSize: 0 }), /backfill/i)
  assert.throws(() => fixture(t, { backfillBatchSize: 1.5 }), /backfill/i)
  assert.throws(() => fixture(t, { backfillConcurrency: 0 }), /backfill/i)
  assert.throws(() => fixture(t, { backfillConcurrency: 2.5 }), /backfill/i)
})



test('manual backfill never reschedules cards already embedded by in-flight jobs', async t => {
  const vectorFor = text => text.includes('温度') ? [1, 0, 0] : [0, 1, 0]
  const embedding = await startToggleEmbeddingServer(t, vectorFor)
  embedding.setOnline(true)
  embedding.setDelay(40)
  const { stage, call, result, backfill, snapshotPath } = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1,
    backfillBatchSize: 1, backfillConcurrency: 1,
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 1000,
  })
  const cardTexts = []
  for (let index = 0; index < 4; index++) {
    const sourceSeq = result(call('race-' + index), 'race-' + index)
    call('race-stage-' + index)
    const task = '任务-' + index
    const conclusion = `温度记录${index}。`
    await stage({ sourceSeq, conclusion, task, carry: ['约束-' + index] })
    cardTexts.push(`${task}\n${conclusion}\n约束-${index}`)
  }
  const receipt = await backfill()
  assert.equal(receipt.status, 'completed')
  assert.equal(receipt.failed, 0)
  assert.equal(receipt.remaining, 0)
  await waitFor(() => embeddingMapCount(snapshotPath, 'session-one') === 4)
  const accepted = embedding.inputs(embedding.onlineRequests)
  for (const text of cardTexts) {
    assert.equal(accepted.filter(input => input === text).length, 1, `card embedded more than once: ${text}`)
  }
  assert.equal(embedding.stats().maxActive, 1)
})

test('staging a new card after an incompatible model switch resets vectors in-transaction and keeps the card', async t => {
  const embedding = await startToggleEmbeddingServer(t, {
    'old-embed': text => text.includes('温度') ? [1, 0, 0] : [0, 1, 0],
    'new-embed': text => text.includes('温度') ? [0, 0, 1] : [0, 1, 0],
  })
  embedding.setOnline(true)
  const { stage, call, result, readCard, backfill, reopen, snapshotPath } = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1,
    backfillBatchSize: 1, backfillConcurrency: 1,
    embeddingBaseUrl: embedding.url, embeddingModel: 'old-embed', embeddingTimeoutMs: 1000,
  })
  const firstSeq = result(call('first-source'), 'first-source')
  call('first-stage')
  const first = await stage({ sourceSeq: firstSeq, conclusion: '温度旧卡一。', task: '任务一' })
  const secondSeq = result(call('second-source'), 'second-source')
  call('second-stage')
  const second = await stage({ sourceSeq: secondSeq, conclusion: '压力旧卡二。', task: '任务二' })
  assert.equal((await backfill()).status, 'completed')
  await waitFor(() => embeddingMapCount(snapshotPath, 'session-one') === 2)
  reopen(true, { embeddingBaseUrl: embedding.url, embeddingModel: 'new-embed', embeddingTimeoutMs: 1000 })
  const thirdSeq = result(call('third-source'), 'third-source')
  call('third-stage')
  const third = await stage({ sourceSeq: thirdSeq, conclusion: '温度新卡三。', task: '任务三' })
  assert((await readCard(third.id)).some(block => block.text.includes('温度新卡三。')))
  await waitFor(() => embeddingMapCount(snapshotPath, 'session-one') >= 1)
  await waitFor(() => embedding.stats().active === 0)
  const raw = new DatabaseSync(snapshotPath)
  assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM card_embedding_map WHERE model = ?').get('old-embed').count, 0)
  assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM snapshots').get().count, 3)
  assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM card_index').get().count, 3)
  raw.close()
  assert.equal((await backfill()).status, 'completed')
  await waitFor(() => embeddingMapCount(snapshotPath, 'session-one') === 3)
  assert((await readCard(first.id)).some(block => block.text.includes('温度旧卡一。')))
  assert((await readCard(second.id)).some(block => block.text.includes('压力旧卡二。')))
})

test('an incompatible same-dimension embedding model clears old vectors and rebuilds only current session cards in batches', async t => {
  const vectorFor = {
    'old-embed': text => /温度|发热|冷却/.test(text) ? [1, 0, 0] : [0, 1, 0],
    'new-embed': text => /温度|发热|冷却/.test(text) ? [0, 0, 1] : [0, 1, 0],
  }
  const embedding = await startToggleEmbeddingServer(t, vectorFor)
  embedding.setOnline(true)
  const { stage, call, result, read, readCard, backfill, search, reopen, snapshotPath, session } = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1, searchTokenBudget: 10000,
    backfillBatchSize: 1, backfillConcurrency: 1,
    embeddingBaseUrl: embedding.url, embeddingModel: 'old-embed', embeddingTimeoutMs: 1000,
  })
  async function makeCard(name, conclusion, carry) {
    const sourceSeq = result(call(name + '-source'), name + '-source')
    call(name + '-stage')
    return (await stage({ sourceSeq, conclusion, task: '任务-' + name, ...(carry ? { carry } : {}) })).id
  }
  const cardTexts = []
  const ids = []
  for (let index = 0; index < 4; index++) {
    const conclusion = `温度记录${index}稳定。`
    const task = `任务-${index}`
    cardTexts.push(`${task}\n${conclusion}\n约束-${index}`)
    ids.push(await makeCard(index, conclusion, [`约束-${index}`]))
  }
  await waitFor(() => embedding.stats().active === 0)
  const settledOld = await backfill({}, session)
  assert.equal(settledOld.status, 'completed', JSON.stringify(settledOld))
  await waitFor(() => embeddingMapCount(snapshotPath, 'session-one') === 4)
  assert.equal(embeddingMapCount(snapshotPath, 'session-one'), 4)
  // Another session owns a card embedded in the old space. It must leave with the old space
  // but must not be rebuilt by this session's events.
  const second = { id: 'session-two' }
  const rawSeed = new DatabaseSync(snapshotPath)
  rawSeed.prepare(`INSERT INTO card_index (session_id, id, created_at, kind, source, source_seq, task, title, conclusion, carry, search_text, tokens, refs, corrects)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'session-two', 'cs-other-session', Date.now(), 'stage', 'tool', 999, '会话二任务', '会话二专属压力。',
    '会话二专属压力。', '[]', '会话二任务 会话二专属压力。', '会 话 二 任 务 会 话 二 专 属 压 力', '[]', null,
  )
  rawSeed.close()
  const otherBackfill = await backfill({}, second)
  assert.equal(otherBackfill.status, 'completed')
  assert.equal(embeddingMapCount(snapshotPath, 'session-two'), 1)
  await waitFor(() => embedding.stats().active === 0)
  const rawBefore = new DatabaseSync(snapshotPath)
  const snapshotsBefore = JSON.stringify(rawBefore.prepare('SELECT session_id, id, source_seq, content, card FROM snapshots ORDER BY session_id, id').all())
  const cardsBefore = JSON.stringify(rawBefore.prepare('SELECT * FROM card_index ORDER BY rowid').all())
  rawBefore.close()
  const cardsTextBefore = JSON.stringify(await Promise.all(ids.map(id => readCard(id))))
  const evidenceBefore = JSON.stringify(await Promise.all(ids.map(id => read(id))))

  embedding.setDelay(25)
  const beforeNew = embedding.onlineRequests.length
  let rawReads = 0
  const originalReadEvents = session.readEvents
  session.readEvents = async () => { rawReads++; throw new Error('rebuild must not reread raw session events') }
  reopen(true, { embeddingBaseUrl: embedding.url, embeddingModel: 'new-embed', embeddingTimeoutMs: 1000 })
  const during = await search({ query: '温度' })
  await waitFor(() => embeddingMapCount(snapshotPath, 'session-one') === 1)
  assert.deepEqual(new Set(during.results.map(item => item.id)), new Set(ids), 'full-text results remain available mid-rebuild')
  const rawDuring = vectorDatabase(snapshotPath)
  assert.equal(rawDuring.prepare('SELECT COUNT(*) AS count FROM card_embedding_map WHERE model <> ?').get('new-embed').count, 0, 'old embedding model vectors must exit')
  assert.equal(rawDuring.prepare("SELECT COUNT(*) AS count FROM card_embedding_map WHERE session_id = ?").get('session-two').count, 0, 'other session is cleared but not rebuilt')
  assert.equal(rawDuring.prepare('SELECT COUNT(*) AS count FROM card_vectors').get().count, 1)
  assert.equal(rawDuring.prepare('SELECT COUNT(*) AS count FROM card_vectors WHERE rowid NOT IN (SELECT card_rowid FROM card_embedding_map)').get().count, 0)
  assert.equal(rawDuring.prepare('SELECT COUNT(*) AS count FROM card_index').get().count, 5, 'card index is preserved')
  assert.equal(JSON.stringify(rawDuring.prepare('SELECT session_id, id, source_seq, content, card FROM snapshots ORDER BY session_id, id').all()), snapshotsBefore, 'snapshots are preserved')
  assert.equal(JSON.stringify(rawDuring.prepare('SELECT * FROM card_index ORDER BY rowid').all()), cardsBefore, 'card conclusions and carry are preserved')
  rawDuring.close()
  assert.equal(rawReads, 0, 'rebuild must not reread raw session events')

  let rebuilt = 1
  while (rebuilt < ids.length) {
    const next = await search({ query: '温度' })
    assert.deepEqual(new Set(next.results.map(item => item.id)), new Set(ids))
    rebuilt++
    await waitFor(() => embeddingMapCount(snapshotPath, 'session-one') === rebuilt)
    assert.equal(embeddingMapCount(snapshotPath, 'session-two'), 0)
  }
  await waitFor(() => embedding.stats().active === 0)
  const rawAfter = vectorDatabase(snapshotPath)
  assert.equal(rawAfter.prepare('SELECT COUNT(*) AS count FROM card_embedding_map WHERE model <> ?').get('new-embed').count, 0)
  assert.equal(rawAfter.prepare('SELECT COUNT(*) AS count FROM card_embedding_map WHERE session_id = ?').get('session-two').count, 0)
  assert.equal(rawAfter.prepare('SELECT COUNT(*) AS count FROM card_vectors').get().count, 4)
  assert.equal(rawAfter.prepare('SELECT COUNT(*) AS count FROM card_vectors WHERE rowid NOT IN (SELECT card_rowid FROM card_embedding_map)').get().count, 0)
  assert.equal(JSON.stringify(rawAfter.prepare('SELECT session_id, id, source_seq, content, card FROM snapshots ORDER BY session_id, id').all()), snapshotsBefore)
  assert.equal(JSON.stringify(rawAfter.prepare('SELECT * FROM card_index ORDER BY rowid').all()), cardsBefore)
  rawAfter.close()
  const accepted = embedding.inputs(embedding.onlineRequests.slice(beforeNew))
  const acceptedCards = accepted.filter(text => cardTexts.includes(text))
  assert.equal(acceptedCards.length, 4, 'each current-session card is rebuilt once')
  assert(new Set(acceptedCards).size === 4)
  assert(!accepted.some(text => text.includes('会话二') || text.includes('unique-visible-marker') || text.includes('会话二专属压力')), 'rebuild only embeds current session card text, never raw output or other sessions')
  assert(embedding.onlineRequests.slice(beforeNew).every(request => request.model === 'new-embed'))
  const finalSearch = await search({ query: '发热' })
  assert.equal(finalSearch.searchMode, 'hybrid')
  assert.equal(finalSearch.vector.status, 'used')
  assert.equal(finalSearch.vector.model, 'new-embed')
  assert.equal(finalSearch.vector.dimensions, 3)
  assert.deepEqual(new Set(finalSearch.results.map(item => item.id)), new Set(ids))
  session.readEvents = originalReadEvents
  assert.equal(JSON.stringify(await Promise.all(ids.map(id => readCard(id)))), cardsTextBefore)
  assert.equal(JSON.stringify(await Promise.all(ids.map(id => read(id)))), evidenceBefore)
})

test('restart, primary model switch and compatible address change keep existing vectors without rebuilding', async t => {
  const vectorFor = text => {
    if (/温度|发热/.test(text)) return [1, 0, 0]
    if (/压力/.test(text)) return [0, 1, 0]
    return [0, 0, 1]
  }
  const firstServer = await startEmbeddingServer(t, vectorFor)
  const secondServer = await startEmbeddingServer(t, vectorFor)
  const { stage, call, result, backfill, search, preStep, reopen, snapshotPath } = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1, searchTokenBudget: 10000,
    embeddingBaseUrl: firstServer.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 1000,
  })
  async function makeCard(name, conclusion) {
    const sourceSeq = result(call(name + '-source'), name + '-source')
    call(name + '-stage')
    return (await stage({ sourceSeq, conclusion, task: '任务-' + name })).id
  }
  const hot = await makeCard('hot', '温度记录确认稳定。')
  const pressure = await makeCard('pressure', '压力记录确认正常。')
  const completed = await backfill()
  assert.equal(completed.status, 'completed', JSON.stringify(completed))
  await waitFor(() => embeddingMapCount(snapshotPath, 'session-one') === 2)
  const snapshotMaps = () => {
    const raw = vectorDatabase(snapshotPath)
    try {
      return JSON.stringify({
        maps: raw.prepare('SELECT card_rowid, session_id, card_id, model, dims, digest FROM card_embedding_map ORDER BY card_rowid').all(),
        vectors: raw.prepare('SELECT COUNT(*) AS count FROM card_vectors').get().count,
      })
    } finally { raw.close() }
  }
  const cardTexts = new Set(['任务-hot\n温度记录确认稳定。', '任务-pressure\n压力记录确认正常。'])
  const baseline = snapshotMaps()
  const cardRequests = (server, from) => server.requests.slice(from)
    .flatMap(request => Array.isArray(request.input) ? request.input : [request.input])
    .filter(text => cardTexts.has(text))

  // Restart with the same embedding configuration.
  reopen(true, { embeddingBaseUrl: firstServer.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 1000 })
  let from = firstServer.requests.length
  const restarted = await search({ query: '发热' })
  assert.equal(restarted.searchMode, 'hybrid')
  assert.equal(restarted.vector.status, 'used')
  assert.equal(restarted.results[0].id, hot)
  assert.equal(cardRequests(firstServer, from).length, 0, 'restart must not re-embed cards')
  assert.equal(snapshotMaps(), baseline)

  // Switching only the primary chat model must leave the embedding space untouched.
  from = firstServer.requests.length
  await preStep(undefined, { provider: 'local', model: 'another-primary-model' })
  const switched = await search({ query: '压力' })
  assert.equal(switched.searchMode, 'hybrid')
  assert.equal(cardRequests(firstServer, from).length, 0, 'primary model switch must not re-embed cards')
  assert.equal(snapshotMaps(), baseline)
  assert.deepEqual(switched.results.map(item => item.id), [pressure, hot])

  // A different compatible address for the same model keeps existing vectors.
  reopen(true, { embeddingBaseUrl: secondServer.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 1000 })
  from = secondServer.requests.length
  const moved = await search({ query: '发热' })
  assert.equal(moved.searchMode, 'hybrid')
  assert.equal(moved.vector.status, 'used')
  assert.equal(moved.vector.model, 'test-embed')
  assert.equal(moved.results[0].id, hot)
  assert.equal(cardRequests(secondServer, from).length, 0, 'compatible address change must not re-embed cards')
  assert.deepEqual(secondServer.requests.slice(from).flatMap(request => Array.isArray(request.input) ? request.input : [request.input]), ['发热'])
  assert.equal(snapshotMaps(), baseline)
})

test('a dimension change in the same embedding model replaces the vector space and gradually rebuilds', async t => {
  const three = text => /温度|发热/.test(text) ? [1, 0, 0] : [0, 0, 1]
  const four = text => /温度|发热/.test(text) ? [0, 0, 0, 1] : [0, 0, 1, 0]
  const oldServer = await startEmbeddingServer(t, three)
  const newServer = await startEmbeddingServer(t, four)
  const { stage, call, result, backfill, search, reopen, snapshotPath } = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1, searchTokenBudget: 10000,
    backfillBatchSize: 1, backfillConcurrency: 1,
    embeddingBaseUrl: oldServer.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 1000,
  })
  const sourceSeq = result(call('source'), 'source')
  call('stage')
  const { id } = await stage({ sourceSeq, conclusion: '温度记录确认稳定。', task: '温度任务' })
  await backfill()
  await waitFor(() => embeddingMapCount(snapshotPath, 'session-one') === 1)
  reopen(true, { embeddingBaseUrl: newServer.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 1000 })
  const fallback = await search({ query: '温度' })
  assert.equal(fallback.results[0].id, id)
  assert.equal(fallback.vector.status, 'unavailable')
  await waitFor(() => embeddingMapCount(snapshotPath, 'session-one') === 1)
  const raw = vectorDatabase(snapshotPath)
  assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM card_embedding_map WHERE dims = 3').get().count, 0)
  assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM card_embedding_map WHERE dims = 4').get().count, 1)
  assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM card_vectors').get().count, 1)
  assert.equal(raw.prepare("SELECT value FROM vector_meta WHERE key = 'dims'").get().value, '4')
  raw.close()
  const rebuilt = await search({ query: '发热' })
  assert.equal(rebuilt.searchMode, 'hybrid')
  assert.equal(rebuilt.vector.status, 'used')
  assert.equal(rebuilt.vector.dimensions, 4)
  assert.equal(rebuilt.results[0].id, id)
  const cardInputs = newServer.requests.flatMap(request => Array.isArray(request.input) ? request.input : [request.input])
    .filter(text => text.includes('温度记录确认稳定'))
  assert.equal(cardInputs.length, 1, 'dimension change rebuilds each card once')
})

test('a late old-dimension embedding task cannot clobber the rebuilt vector space', async t => {
  let dimensions = 3
  const vectorFor = text => dimensions === 3
    ? (/温度|发热/.test(text) ? [1, 0, 0] : [0, 1, 0])
    : (/温度|发热/.test(text) ? [0, 0, 0, 1] : [0, 0, 1, 0])
  let holdLateTask = true
  const embedding = await startGatedEmbeddingServer(t, vectorFor, inputs => {
    if (!holdLateTask || !inputs.some(text => text.includes('迟到旧向量任务'))) return false
    holdLateTask = false
    return true
  })
  const { stage, call, result, search, backfill, snapshotPath, storage } = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1, searchTokenBudget: 10000,
    backfillBatchSize: 8, backfillConcurrency: 2,
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 5000,
  })
  async function makeCard(name, conclusion, task) {
    const sourceSeq = result(call(name + '-source'), name + '-source')
    call(name + '-stage')
    return (await stage({ sourceSeq, conclusion, task })).id
  }
  const seedId = await makeCard('seed', '温度种子记录稳定。', '种子任务')
  await waitFor(() => embeddingMapCount(snapshotPath, 'session-one') === 1)
  const heldId = await makeCard('held', '温度迟到旧向量任务记录稳定。', '迟到旧向量任务')
  await waitForCondition(() => embedding.held.length === 1)
  dimensions = 4
  // A fresh card establishes the new 4-dimension space while the old-dimension task is still in flight.
  const freshId = await makeCard('fresh', '温度新向量记录稳定。', '新维任务')
  await waitFor(() => {
    if (!existsSync(snapshotPath)) return false
    try {
      const probe = vectorDatabase(snapshotPath)
      try { return probe.prepare('SELECT COUNT(*) AS count FROM card_embedding_map WHERE dims = 4').get().count === 1 } finally { probe.close() }
    } catch { return false }
  })
  // The held task was scheduled in the previous space and returns an old-dimension vector late.
  embedding.held[0].respond()
  await new Promise(resolve => setTimeout(resolve, 150))
  const mid = vectorDatabase(snapshotPath)
  try {
    assert.equal(mid.prepare('SELECT COUNT(*) AS count FROM card_embedding_map WHERE dims = 3').get().count, 0)
    assert.equal(mid.prepare('SELECT COUNT(*) AS count FROM card_embedding_map WHERE dims = 4').get().count, 1)
    assert.equal(mid.prepare('SELECT COUNT(*) AS count FROM card_embedding_map WHERE card_id = ?').get(heldId).count, 0)
    assert.equal(mid.prepare('SELECT COUNT(*) AS count FROM card_embedding_map WHERE card_id = ?').get(freshId).count, 1)
    assert.equal(mid.prepare('SELECT COUNT(*) AS count FROM card_vectors').get().count, 1)
    assert.equal(mid.prepare("SELECT value FROM vector_meta WHERE key = 'dims'").get().value, '4')
  } finally { mid.close() }
  const rebuilt = await backfill()
  assert.equal(rebuilt.status, 'completed', JSON.stringify(rebuilt))
  await waitFor(() => embeddingMapCount(snapshotPath, 'session-one') === 3)
  const raw = vectorDatabase(snapshotPath)
  try {
    assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM card_embedding_map WHERE dims = 3').get().count, 0)
    assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM card_embedding_map WHERE dims = 4').get().count, 3)
    assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM card_vectors').get().count, 3)
  } finally { raw.close() }
  const hybrid = await search({ query: '发热', maxTokens: 10000 })
  assert.equal(hybrid.searchMode, 'hybrid')
  assert.equal(hybrid.vector.dimensions, 4)
  assert.deepEqual(new Set(hybrid.results.map(item => item.id)), new Set([seedId, heldId, freshId]))
  const report = (await storage()).body
  const row = report.sessions.find(item => item.sessionId === 'session-one')
  assert.ok(row.vectorBytes > 0)
  assert.equal(report.totalBytes, row.cardBytes + row.snapshotBytes + row.indexBytes + row.vectorBytes)
})

test('model switch with queued old tasks keeps the new space clean, meters rebuilt vectors and isolates sessions', async t => {
  const vectorFor = {
    'old-embed': text => /温度|发热/.test(text) ? [1, 0, 0] : [0, 1, 0],
    'new-embed': text => /温度|发热/.test(text) ? [0, 0, 1] : [0, 1, 0],
  }
  const embedding = await startGatedEmbeddingServer(t, vectorFor,
    (inputs, model) => model === 'old-embed' && inputs.some(text => text.includes('迟到旧模型任务')))
  const env = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1, searchTokenBudget: 10000,
    backfillBatchSize: 1, backfillConcurrency: 1,
    embeddingBaseUrl: embedding.url, embeddingModel: 'old-embed', embeddingTimeoutMs: 5000,
  })
  const { stage, call, result, backfill, search, reopen, snapshotPath } = env
  async function makeCard(name, conclusion, task) {
    const sourceSeq = result(call(name + '-source'), name + '-source')
    call(name + '-stage')
    return (await stage({ sourceSeq, conclusion, task })).id
  }
  const baseId = await makeCard('base', '温度基线记录稳定。', '基线任务')
  await waitFor(() => embeddingMapCount(snapshotPath, 'session-one') === 1)
  const other = env.addSession('session-two', { time: 500 })
  other.seen()
  const { id: otherId } = await other.stage({ conclusion: '会话二专属旧模型温度记录。', task: '会话二旧任务' })
  await waitFor(() => embeddingMapCount(snapshotPath, 'session-two') === 1)
  const heldId = await makeCard('held', '温度迟到旧模型任务记录稳定。', '迟到旧模型任务')
  await waitForCondition(() => embedding.held.length === 1)
  const queuedId = await makeCard('queued', '压力排队旧模型任务记录稳定。', '排队旧模型任务')
  const requestsBeforeSwitch = embedding.requests.length
  assert.equal(requestsBeforeSwitch, 3, 'only the held old task is in flight while other old tasks remain queued')
  const before = (await env.storage()).body
  const beforeOne = before.sessions.find(row => row.sessionId === 'session-one')
  const beforeTwo = before.sessions.find(row => row.sessionId === 'session-two')
  assert.ok(beforeOne.vectorBytes > 0 && beforeTwo.vectorBytes > 0)
  reopen(true, { embeddingBaseUrl: embedding.url, embeddingModel: 'new-embed', embeddingTimeoutMs: 1000 })
  const rebuilt = await backfill({}, env.session)
  assert.equal(rebuilt.status, 'completed', JSON.stringify(rebuilt))
  assert.equal(rebuilt.requested, 3)
  assert.equal(rebuilt.embedded, 3)
  assert.equal(rebuilt.failed, 0)
  assert.equal(rebuilt.remaining, 0)
  const raw = vectorDatabase(snapshotPath)
  let expectedVectorBytes
  try {
    const mapped = raw.prepare('SELECT session_id, card_id, model, dims FROM card_embedding_map ORDER BY card_rowid').all()
    assert(mapped.every(row => row.session_id === 'session-one' && row.model === 'new-embed' && row.dims === 3))
    assert.deepEqual(new Set(mapped.map(row => row.card_id)), new Set([baseId, heldId, queuedId]))
    assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM card_embedding_map WHERE session_id = ?').get('session-two').count, 0)
    assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM card_vectors').get().count, 3)
    assert.equal(raw.prepare("SELECT value FROM vector_meta WHERE key = 'model'").get().value, 'new-embed')
    assert.equal(raw.prepare("SELECT value FROM vector_meta WHERE key = 'dims'").get().value, '3')
    const details = raw.prepare('SELECT session_id, card_id, model, dims, digest FROM card_embedding_map').all()
    expectedVectorBytes = details.reduce((sum, row) =>
      sum + row.dims * 4 + Buffer.byteLength(row.card_id) + Buffer.byteLength(row.model) + Buffer.byteLength(row.digest) + 16, 0)
    const usage = raw.prepare('SELECT vector_bytes AS vectorBytes FROM storage_usage WHERE session_id = ?').get('session-one')
    assert.equal(usage.vectorBytes, expectedVectorBytes)
  } finally { raw.close() }
  const report = (await env.storage()).body
  const row = report.sessions.find(item => item.sessionId === 'session-one')
  assert.equal(row.vectorBytes, expectedVectorBytes)
  const remainingOther = report.sessions.find(item => item.sessionId === 'session-two')
  assert(remainingOther && remainingOther.vectorBytes === 0)
  assert.equal(report.totalBytes, report.sessions.reduce((sum, item) =>
    sum + item.cardBytes + item.snapshotBytes + item.indexBytes + item.vectorBytes, 0))
  const newRequests = embedding.requests.filter(request => request.model === 'new-embed')
  const newInputs = newRequests.flatMap(request => Array.isArray(request.input) ? request.input : [request.input])
  const cardTexts = [
    '基线任务\n温度基线记录稳定。',
    '迟到旧模型任务\n温度迟到旧模型任务记录稳定。',
    '排队旧模型任务\n压力排队旧模型任务记录稳定。',
  ]
  for (const text of cardTexts) assert.equal(newInputs.filter(input => input === text).length, 1)
  assert.equal(newInputs.length, 3, 'backfill embeds each current-session card once and never the other session')
  assert(!newInputs.some(text => text.includes('会话二')))
  const bytesAfterBackfill = report.totalBytes
  const requestsAfterBackfill = embedding.requests.length
  embedding.held[0].respond()
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(embedding.requests.length, requestsAfterBackfill, 'queued old tasks are never sent after the switch')
  assert.equal((await env.storage()).body.totalBytes, bytesAfterBackfill)
  const late = vectorDatabase(snapshotPath)
  try {
    assert.equal(late.prepare('SELECT COUNT(*) AS count FROM card_embedding_map WHERE model <> ?').get('new-embed').count, 0)
    assert.equal(late.prepare('SELECT COUNT(*) AS count FROM card_embedding_map').get().count, 3)
    assert.equal(late.prepare('SELECT COUNT(*) AS count FROM card_vectors').get().count, 3)
    assert.equal(late.prepare("SELECT value FROM vector_meta WHERE key = 'dims'").get().value, '3')
  } finally { late.close() }
  const hybrid = await search({ query: '发热', maxTokens: 10000 })
  assert.equal(hybrid.searchMode, 'hybrid')
  assert.equal(hybrid.vector.status, 'used')
  assert.equal(hybrid.vector.model, 'new-embed')
  assert.equal(hybrid.vector.dimensions, 3)
  assert.deepEqual(new Set(hybrid.results.map(item => item.id)), new Set([baseId, heldId, queuedId]))
  assert(!hybrid.results.some(item => item.id === otherId))
  assert.equal(embeddingMapCount(snapshotPath, 'session-two'), 0, 'other sessions are not auto-backfilled')
  const removed = await env.storage('DELETE', `?sessionId=${env.session.id}`, { 'x-context-staging-confirm': 'delete-session' })
  assert.equal(removed.status, 200)
  const afterDelete = (await env.storage()).body
  assert.equal(afterDelete.sessions.some(item => item.sessionId === 'session-one'), false)
  const cleaned = vectorDatabase(snapshotPath)
  try {
    assert.equal(cleaned.prepare('SELECT COUNT(*) AS count FROM card_embedding_map').get().count, 0)
    assert.equal(cleaned.prepare('SELECT COUNT(*) AS count FROM card_vectors').get().count, 0)
  } finally { cleaned.close() }
  const leftover = afterDelete.sessions.find(item => item.sessionId === 'session-two')
  assert(leftover && leftover.vectorBytes === 0)
})


test('a query started in the previous space cannot reset the new vector space when it returns late', async t => {
  let dimensions = 3
  const vectorFor = text => dimensions === 3
    ? (/温度|发热|门控旧查询/.test(text) ? [1, 0, 0] : [0, 1, 0])
    : (/温度|发热|门控旧查询/.test(text) ? [0, 0, 0, 1] : [0, 0, 1, 0])
  let holdQuery = true
  const embedding = await startGatedEmbeddingServer(t, vectorFor, inputs => {
    if (!holdQuery || !inputs.some(text => text === '门控旧查询')) return false
    holdQuery = false
    return true
  })
  const env = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1, searchTokenBudget: 10000,
    backfillBatchSize: 8, backfillConcurrency: 2,
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 5000,
  })
  const { stage, call, result, search, snapshotPath, storage } = env
  async function makeCard(name, conclusion, task) {
    const sourceSeq = result(call(name + '-source'), name + '-source')
    call(name + '-stage')
    return (await stage({ sourceSeq, conclusion, task })).id
  }
  const oldId = await makeCard('old', '门控旧查询温度记录稳定。', '旧空间任务')
  await waitFor(() => embeddingMapCount(snapshotPath, 'session-one') === 1)
  const pending = search({ query: '门控旧查询', maxTokens: 10000 })
  await waitForCondition(() => embedding.held.length === 1)
  dimensions = 4
  const freshId = await makeCard('fresh', '温度新空间记录稳定。', '新空间任务')
  await waitFor(() => {
    try {
      const probe = vectorDatabase(snapshotPath)
      try { return probe.prepare('SELECT COUNT(*) AS count FROM card_embedding_map WHERE dims = 4').get().count === 1 } finally { probe.close() }
    } catch { return false }
  })
  const before = vectorDatabase(snapshotPath)
  let beforeMaps, beforeVectors, beforeMeta
  try {
    beforeMaps = JSON.stringify(before.prepare('SELECT card_rowid, session_id, card_id, model, dims, digest FROM card_embedding_map ORDER BY card_rowid').all())
    beforeVectors = before.prepare('SELECT COUNT(*) AS count FROM card_vectors').get().count
    beforeMeta = JSON.stringify(before.prepare('SELECT key, value FROM vector_meta ORDER BY key').all())
    assert.equal(before.prepare('SELECT COUNT(*) AS count FROM card_embedding_map WHERE card_id = ?').get(freshId).count, 1)
    assert.equal(before.prepare('SELECT COUNT(*) AS count FROM card_embedding_map WHERE dims = 3').get().count, 0)
  } finally { before.close() }
  const beforeStorage = (await storage()).body
  const requestsBefore = embedding.requests.length
  embedding.held[0].respond()
  const receipt = await pending
  assert.equal(receipt.searchMode, 'fts')
  assert.equal(receipt.vector.status, 'unavailable')
  assert.match(receipt.vector.reason, /space changed/i)
  assert.deepEqual(receipt.results.map(item => item.id), [oldId])
  assert.equal(embedding.requests.length, requestsBefore, 'stale query result must not trigger a rebuild request')
  const after = vectorDatabase(snapshotPath)
  try {
    assert.equal(JSON.stringify(after.prepare('SELECT card_rowid, session_id, card_id, model, dims, digest FROM card_embedding_map ORDER BY card_rowid').all()), beforeMaps)
    assert.equal(after.prepare('SELECT COUNT(*) AS count FROM card_vectors').get().count, beforeVectors)
    assert.equal(JSON.stringify(after.prepare('SELECT key, value FROM vector_meta ORDER BY key').all()), beforeMeta)
    assert.equal(after.prepare('SELECT COUNT(*) AS count FROM card_embedding_map WHERE dims = 3').get().count, 0)
    assert.equal(after.prepare('SELECT COUNT(*) AS count FROM card_embedding_map WHERE card_id = ?').get(freshId).count, 1)
  } finally { after.close() }
  assert.deepEqual((await storage()).body, beforeStorage)
})

test('healthy embedding space sync uses metadata without scanning the vector map', async t => {
  const vectorFor = text => /温度|发热/.test(text) ? [1, 0, 0] : [0, 1, 0]
  const embedding = await startEmbeddingServer(t, vectorFor)
  const env = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1, searchTokenBudget: 10000,
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 1000,
  })
  const { stage, call, result, search, snapshotPath } = env
  async function makeCard(name, conclusion, task) {
    const sourceSeq = result(call(name + '-source'), name + '-source')
    call(name + '-stage')
    return (await stage({ sourceSeq, conclusion, task })).id
  }
  await makeCard('first', '温度基线记录稳定。', '基线任务')
  await waitFor(() => embeddingMapCount(snapshotPath, 'session-one') === 1)
  const originalPrepare = DatabaseSync.prototype.prepare
  const traced = []
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    traced.push(String(sql))
    return originalPrepare.call(this, sql, ...args)
  }
  try {
    await makeCard('second', '压力第二条记录稳定。', '第二任务')
    await waitFor(() => embeddingMapCount(snapshotPath, 'session-one') === 2)
    const found = await search({ query: '温度', maxTokens: 10000 })
    assert.equal(found.searchMode, 'hybrid')
    assert.equal(found.vector.status, 'used')
  } finally { DatabaseSync.prototype.prepare = originalPrepare }
  const scans = traced.filter(sql => /SELECT\s+DISTINCT\s+(?:model|dims)\s+FROM\s+card_embedding_map/i.test(sql))
  assert.deepEqual(scans, [], 'healthy schedules and lookups must not scan the vector map for distinct space metadata')
  assert.ok(traced.some(sql => /card_embedding_map/.test(sql)), 'vector operations still query the map for card membership')
  const raw = vectorDatabase(snapshotPath)
  try {
    assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM card_embedding_map').get().count, 2)
    assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM card_vectors').get().count, 2)
    assert.equal(raw.prepare("SELECT value FROM vector_meta WHERE key = 'model'").get().value, 'test-embed')
  } finally { raw.close() }
})

test('legacy dims-only vector metadata is adopted once when compatible and reset when incompatible', async t => {
  const vectorFor = text => /温度|发热/.test(text) ? [1, 0, 0] : [0, 1, 0]
  const embedding = await startEmbeddingServer(t, vectorFor)
  const env = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1, searchTokenBudget: 10000,
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 1000,
  })
  const { stage, call, result, backfill, search, snapshotPath } = env
  const sourceSeq = result(call('legacy-source'), 'legacy-source')
  call('legacy-stage')
  const { id } = await stage({ sourceSeq, conclusion: '温度旧库记录稳定。', task: '旧库任务' })
  await waitFor(() => embeddingMapCount(snapshotPath, 'session-one') === 1)
  let raw = new DatabaseSync(snapshotPath)
  raw.prepare("DELETE FROM vector_meta WHERE key = 'model'").run()
  raw.close()
  const requestsBefore = embedding.requests.length
  env.reopen(true, { embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 1000 })
  const adopted = await search({ query: '发热', maxTokens: 10000 })
  assert.equal(adopted.searchMode, 'hybrid')
  assert.equal(adopted.vector.status, 'used')
  assert.deepEqual(adopted.results.map(item => item.id), [id])
  assert.equal(embeddingMapCount(snapshotPath, 'session-one'), 1)
  const adoptedInputs = embedding.requests.slice(requestsBefore)
    .flatMap(request => Array.isArray(request.input) ? request.input : [request.input])
  assert.deepEqual(adoptedInputs, ['发热'], 'compatible legacy space is adopted without re-embedding cards')
  raw = new DatabaseSync(snapshotPath)
  try {
    assert.equal(raw.prepare("SELECT value FROM vector_meta WHERE key = 'model'").get().value, 'test-embed')
    assert.equal(raw.prepare("SELECT value FROM vector_meta WHERE key = 'dims'").get().value, '3')
    raw.prepare("UPDATE card_embedding_map SET model = 'old-embed'").run()
    raw.prepare("DELETE FROM vector_meta WHERE key = 'model'").run()
  } finally { raw.close() }
  env.reopen(true, { embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 1000 })
  const rebuilt = await backfill({}, env.session)
  assert.equal(rebuilt.status, 'completed', JSON.stringify(rebuilt))
  assert.equal(rebuilt.embedded, 1)
  raw = vectorDatabase(snapshotPath)
  try {
    assert.equal(raw.prepare("SELECT COUNT(*) AS count FROM card_embedding_map WHERE model = 'old-embed'").get().count, 0)
    assert.equal(raw.prepare("SELECT COUNT(*) AS count FROM card_embedding_map WHERE model = 'test-embed'").get().count, 1)
    assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM card_vectors').get().count, 1)
    assert.equal(raw.prepare("SELECT value FROM vector_meta WHERE key = 'model'").get().value, 'test-embed')
    assert.equal(raw.prepare("SELECT value FROM vector_meta WHERE key = 'dims'").get().value, '3')
  } finally { raw.close() }
})


test('manual and natural backfill share one queued embedding per card without duplicate requests', async t => {
  const vectorFor = text => text.includes('并行补齐') ? [1, 0, 0] : [0, 1, 0]
  const embedding = await startGatedEmbeddingServer(t, vectorFor, inputs => inputs.some(text => text.includes('并行补齐')))
  const { stage, call, result, backfill, snapshotPath, session } = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1, backfillBatchSize: 2, backfillConcurrency: 1,
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 5000,
  })
  async function makeCard(name) {
    const sourceSeq = result(call(name + '-source'), name + '-source')
    call(name + '-stage')
    return (await stage({ sourceSeq, conclusion: `并行补齐记录${name}温度稳定。`, task: '任务-' + name })).id
  }
  const firstId = await makeCard('一')
  await waitForCondition(() => embedding.held.length === 1)
  const secondId = await makeCard('二')
  assert.equal(embedding.requests.length, 1, 'second card must wait behind the configured concurrency')
  const manualPromise = backfill({}, session)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(embedding.requests.length, 1, 'manual backfill must join natural jobs without duplicate requests')
  assert.equal(embeddingMapCount(snapshotPath, 'session-one'), 0)
  embedding.held[0].respond()
  await waitForCondition(() => embedding.held.length === 2)
  assert.equal(embedding.requests.length, 2)
  embedding.held[1].respond()
  const receipt = await manualPromise
  assert.equal(receipt.status, 'completed')
  assert.equal(receipt.requested, 2)
  assert.equal(receipt.embedded, 2)
  assert.equal(receipt.failed, 0)
  assert.equal(receipt.remaining, 0)
  const accepted = embedding.requests.flatMap(request => Array.isArray(request.input) ? request.input : [request.input])
  assert.equal(accepted.length, 2)
  assert.equal(new Set(accepted).size, 2)
  assert.equal(embeddingMapCount(snapshotPath, 'session-one'), 2)
  const raw = new DatabaseSync(snapshotPath)
  try {
    const mapped = raw.prepare('SELECT card_id AS id FROM card_embedding_map WHERE session_id = ? ORDER BY card_id').all('session-one').map(row => row.id)
    assert.deepEqual(mapped, [firstId, secondId].sort())
  } finally { raw.close() }
})

test('deleting a card removes its queued embedding so a held response cannot revive it', async t => {
  const embedding = await startGatedEmbeddingServer(t, () => [1, 0, 0], () => true)
  const { stage, call, result, storage, read, snapshotPath, session } = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1,
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 5000, backfillConcurrency: 1,
  })
  async function makeCard(name) {
    const sourceSeq = result(call(name + '-source'), name + '-source')
    call(name + '-stage')
    return (await stage({ sourceSeq, conclusion: `队列删除记录${name}。`, task: '队列删除' + name })).id
  }
  const firstId = await makeCard('一')
  await waitForCondition(() => embedding.held.length === 1)
  const secondId = await makeCard('二')
  assert.equal(embedding.requests.length, 1)
  const removed = await storage('DELETE', `?sessionId=${session.id}&scope=card&cardId=${secondId}`, {
    'x-context-staging-confirm': 'delete-card',
  })
  assert.equal(removed.status, 200)
  embedding.held[0].respond()
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(embedding.requests.length, 1, 'removed queued card must not be sent to the embedding service')
  const raw = new DatabaseSync(snapshotPath)
  try {
    const mapped = raw.prepare('SELECT card_id AS id FROM card_embedding_map WHERE session_id = ?').all(session.id).map(row => row.id)
    assert.deepEqual(mapped, [firstId])
    assert.equal(raw.prepare('SELECT count(*) AS count FROM card_index WHERE session_id = ? AND id = ?').get(session.id, secondId).count, 0)
  } finally { raw.close() }
  assert((await read(firstId)).length > 0)
})

test('reclaiming archived cards cancels their queued embeddings without revival', async t => {
  const embedding = await startGatedEmbeddingServer(t, () => [1, 0, 0], () => true)
  const env = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1,
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 5000, backfillConcurrency: 1,
  })
  env.services.workspaceRegistry = { archivedSessionIds: ['archived-queue-a', 'archived-queue-b'] }
  const archivedA = env.addSession('archived-queue-a', { time: 100, ownDisplay: true })
  archivedA.seen()
  await archivedA.stage({ conclusion: '归档队列记录一。', task: '归档队列一' })
  await waitForCondition(() => embedding.held.length === 1)
  const archivedB = env.addSession('archived-queue-b', { time: 101, ownDisplay: true })
  archivedB.seen()
  await archivedB.stage({ conclusion: '归档队列记录二。', task: '归档队列二' })
  assert.equal(embedding.requests.length, 1)
  const configured = await env.quota('PUT', {
    quotaBytes: 1, warningLowRatio: 0.1, warningHighRatio: 0.2, reclaimRatio: 0.5, reclaimTargetRatio: 0.2,
    stages: [
      { kind: 'archived-evidence', enabled: false },
      { kind: 'archived-cards', enabled: true },
      { kind: 'inactive-evidence', enabled: false },
    ],
  })
  assert.equal(configured.status, 200)
  assert(configured.body.lastReclaim?.actions?.some(action => action.kind === 'archived-cards' && action.sessionId === 'archived-queue-a'))
  assert(configured.body.lastReclaim?.actions?.some(action => action.kind === 'archived-cards' && action.sessionId === 'archived-queue-b'))
  embedding.held[0].respond()
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(embedding.requests.length, 1, 'reclaimed queued card must not be sent to the embedding service')
  const raw = new DatabaseSync(env.snapshotPath)
  try {
    assert.equal(raw.prepare('SELECT count(*) AS count FROM card_embedding_map').get().count, 0)
    assert.equal(raw.prepare('SELECT count(*) AS count FROM card_index').get().count, 0)
  } finally { raw.close() }
  assert.deepEqual((await env.storage()).body, { totalBytes: 0, sessions: [] })
})

test('disposing the plugin drops queued embeddings and ignores late responses without writes', async t => {
  const embedding = await startGatedEmbeddingServer(t, () => [1, 0, 0], () => true)
  const env = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1,
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 5000, backfillConcurrency: 1,
  })
  async function makeCard(name) {
    const sourceSeq = env.result(env.call(name + '-source'), name + '-source')
    env.call(name + '-stage')
    await env.stage({ sourceSeq, conclusion: `卸载后不写入记录${name}。`, task: '卸载' + name })
  }
  await makeCard('一')
  await waitForCondition(() => embedding.held.length === 1)
  await makeCard('二')
  assert.equal(embedding.requests.length, 1)
  const before = (await env.storage()).body
  env.reopen(false)
  embedding.held[0].respond()
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(embedding.requests.length, 1, 'queued embedding must not start after plugin disposal')
  const after = (await env.storage()).body
  assert.equal(after.totalBytes, before.totalBytes)
  const raw = new DatabaseSync(env.snapshotPath)
  try {
    assert.equal(raw.prepare('SELECT count(*) AS count FROM card_embedding_map').get().count, 0)
    const table = raw.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = 'card_vectors'").get()
    if (table) assert.equal(raw.prepare('SELECT count(*) AS count FROM card_vectors').get().count, 0)
  } finally { raw.close() }
})

test('index rebuild after card_index loss rejoins bounded backfill without duplicate embeddings', async t => {
  const vectorFor = text => text.includes('温度') || text === '温度' ? [1, 0, 0] : [0, 1, 0]
  const embedding = await startToggleEmbeddingServer(t, vectorFor)
  const { stage, call, result, backfill, search, snapshotPath, session } = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1, searchTokenBudget: 10000,
    backfillBatchSize: 1, backfillConcurrency: 1,
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 1000,
  })
  async function makeCard(name) {
    const sourceSeq = result(call(name + '-source'), name + '-source')
    call(name + '-stage')
    return (await stage({ sourceSeq, conclusion: `旧卡${name}温度记录。`, task: '旧卡' + name })).id
  }
  const firstId = await makeCard('一')
  const secondId = await makeCard('二')
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(embeddingMapCount(snapshotPath, 'session-one'), 0)
  embedding.setOnline(true)
  const raw = new DatabaseSync(snapshotPath)
  raw.exec('DROP TABLE card_index')
  raw.close()
  await search({ query: '温度' })
  await waitFor(() => embeddingMapCount(snapshotPath, 'session-one') === 1)
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(embeddingMapCount(snapshotPath, 'session-one'), 1, 'one natural search event must embed at most one missing card')
  await search({ query: '温度' })
  await waitFor(() => embeddingMapCount(snapshotPath, 'session-one') === 2)
  await new Promise(resolve => setTimeout(resolve, 60))
  const cardInputs = embedding.inputs(embedding.onlineRequests).filter(text => text !== '温度')
  assert.equal(cardInputs.length, 2)
  assert.equal(new Set(cardInputs).size, 2)
  assert(!cardInputs.some(text => text.includes('unique-visible-marker') || text.includes('secret raw output')))
  const semantic = await search({ query: '温度' })
  assert.equal(semantic.searchMode, 'hybrid')
  assert.equal(semantic.vector.status, 'used')
  assert.deepEqual(new Set(semantic.results.map(item => item.id)), new Set([firstId, secondId]))
  const repeated = await backfill({}, session)
  assert.deepEqual([repeated.requested, repeated.embedded, repeated.remaining], [0, 0, 0])
})

test('phase cards embed only reduced card text inside their transaction', async t => {
  const vectorFor = text => text.includes('压力') ? [0, 1, 0] : [1, 0, 0]
  const embedding = await startEmbeddingServer(t, vectorFor)
  const { phase, call, result, search } = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1, searchTokenBudget: 10000,
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 1000,
  })
  const startSeq = call('phase-work')
  const endSeq = result(startSeq, 'phase-work')
  call('submit-phase')
  const receipt = await phase({
    action: 'submit', startSeq, endSeq, conclusion: '压力阶段结论。', retainSeqs: [], task: '阶段任务', carry: ['阶段约束。'],
  })
  assert.equal(receipt.status, 'committed')
  const id = receipt.committed[0].id
  const found = await search({ query: '压力' })
  assert.equal(found.searchMode, 'hybrid')
  assert.equal(found.vector.status, 'used')
  assert.equal(found.results[0].id, id)
  const inputs = embedding.requests.flatMap(request => Array.isArray(request.input) ? request.input : [request.input])
  assert(inputs.includes('阶段任务\n压力阶段结论。\n阶段约束。'))
  assert(!inputs.some(text => text.includes('CODE-phase-work') || text.includes('unique-visible-marker')))
})

async function waitForCondition(predicate, timeoutMs = 2000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for fixture condition')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

async function startGatedEmbeddingServer(t, vectorFor, shouldHold) {
  const requests = []
  const held = []
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'POST' || request.url !== '/v1/embeddings') { response.writeHead(404).end(); return }
      const parts = []
      for await (const part of request) parts.push(part)
      const body = JSON.parse(Buffer.concat(parts).toString())
      requests.push(body)
      const inputs = Array.isArray(body.input) ? body.input : [body.input]
      const vectorForText = typeof vectorFor === 'function' ? vectorFor : vectorFor[body.model]
      const data = inputs.map((text, index) => ({ object: 'embedding', index, embedding: vectorForText(text, body.model) }))
      const respond = () => {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ object: 'list', model: body.model, data, usage: { prompt_tokens: 1, total_tokens: 1 } }))
      }
      if (shouldHold(inputs, body.model)) held.push({ body, inputs, respond })
      else respond()
    } catch (error) {
      try { response.writeHead(500).end(String(error)) } catch {}
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections?.(); server.close() })
  return { url: `http://127.0.0.1:${server.address().port}/v1`, requests, held, server }
}

test('vector bytes are metered incrementally, released by card deletion and isolated per session', async t => {
  const vectorFor = text => text.includes('温度') ? [1, 0, 0, 0] : [0, 1, 0, 0]
  const embedding = await startEmbeddingServer(t, vectorFor)
  const env = fixture(t, {
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 1000,
  })
  env.seen()
  const { id } = await env.stage({ conclusion: '温度记录确认传感器稳定。', task: '温度排查', carry: ['Unverified: drift.'] })
  const found = await env.search({ query: '温度', maxTokens: 10000 })
  assert.equal(found.searchMode, 'hybrid')
  assert.equal(found.vector.status, 'used')
  const report = (await env.storage()).body
  const row = report.sessions.find(item => item.sessionId === env.session.id)
  assert.ok(row.cardBytes > 0 && row.indexBytes > 0 && row.vectorBytes > 0)
  assert.equal(report.totalBytes, row.cardBytes + row.snapshotBytes + row.indexBytes + row.vectorBytes)
  const raw = new DatabaseSync(env.snapshotPath, { allowExtension: true })
  raw.loadExtension(createRequire(import.meta.url)('sqlite-vec').getLoadablePath())
  try {
    const usage = raw.prepare('SELECT vector_bytes AS vectorBytes FROM storage_usage WHERE session_id = ?').get(env.session.id)
    assert.equal(usage.vectorBytes, row.vectorBytes)
    const mapped = raw.prepare('SELECT card_id AS cardId, dims FROM card_embedding_map WHERE session_id = ?').all(env.session.id)
      .map(item => ({ ...item }))
    assert.deepEqual(mapped, [{ cardId: id, dims: 4 }])
    assert.equal(raw.prepare('SELECT count(*) AS count FROM card_vectors').get().count, 1)
  } finally { raw.close() }

  const other = env.addSession('session-two', { time: 300 })
  other.seen()
  const { id: otherId } = await other.stage({ conclusion: '另一会话的温度记录。', task: '温度排查' })
  const otherFound = await env.search({ query: '温度', maxTokens: 10000 }, other.session)
  assert.equal(otherFound.searchMode, 'hybrid')
  assert.deepEqual(otherFound.results.map(item => item.id), [otherId])
  assert.deepEqual((await env.search({ query: '温度', maxTokens: 10000 })).results.map(item => item.id), [id])

  const removed = await env.storage('DELETE', `?sessionId=${env.session.id}&scope=card&cardId=${id}`, {
    'x-context-staging-confirm': 'delete-card',
  })
  assert.equal(removed.status, 200)
  const afterDelete = (await env.storage()).body
  assert.equal(afterDelete.sessions.length, 1)
  assert.equal(afterDelete.sessions[0].sessionId, 'session-two')
  assert.equal(afterDelete.totalBytes, afterDelete.sessions[0].cardBytes + afterDelete.sessions[0].snapshotBytes +
    afterDelete.sessions[0].indexBytes + afterDelete.sessions[0].vectorBytes)
  const afterRaw = new DatabaseSync(env.snapshotPath, { allowExtension: true })
  afterRaw.loadExtension(createRequire(import.meta.url)('sqlite-vec').getLoadablePath())
  try {
    assert.equal(afterRaw.prepare('SELECT count(*) AS count FROM card_embedding_map WHERE session_id = ?').get(env.session.id).count, 0)
    assert.equal(afterRaw.prepare('SELECT count(*) AS count FROM card_embedding_map WHERE session_id = ?').get('session-two').count, 1)
    assert.equal(afterRaw.prepare('SELECT count(*) AS count FROM card_vectors').get().count, 1)
  } finally { afterRaw.close() }
  assert.equal((await env.search({ query: '温度', maxTokens: 10000 })).total, 0)
  const stillOther = await env.search({ query: '温度', maxTokens: 10000 }, other.session)
  assert.equal(stillOther.searchMode, 'hybrid')
  assert.deepEqual(stillOther.results.map(item => item.id), [otherId])
})

test('archived evidence release keeps vectors searchable and archived-card reclaim frees them', async t => {
  const vectorFor = text => text.includes('温度') ? [1, 0, 0, 0] : [0, 1, 0, 0]
  const embedding = await startEmbeddingServer(t, vectorFor)
  const env = fixture(t, {
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 1000,
  })
  env.services.workspaceRegistry = { archivedSessionIds: ['archived-vector'] }
  const archived = env.addSession('archived-vector', { time: 100, ownDisplay: true })
  archived.seen()
  const { id: archivedId } = await archived.stage({ conclusion: 'ArchivedVectorToken 归档温度记录。', task: '归档温度任务' })
  const active = env.addSession('active-vector', { time: 200, ownDisplay: false })
  active.seen()
  const { id: activeId } = await active.stage({ conclusion: 'ActiveVectorToken 活跃温度记录。', task: '活跃温度任务' })
  const archivedFound = await env.search({ query: '归档温度', maxTokens: 10000 }, archived.session)
  assert.equal(archivedFound.searchMode, 'hybrid')
  assert.equal(archivedFound.results[0].id, archivedId)
  const activeFound = await env.search({ query: '活跃温度', maxTokens: 10000 }, active.session)
  assert.equal(activeFound.searchMode, 'hybrid')
  assert.equal(activeFound.results[0].id, activeId)

  const before = (await env.storage()).body
  const archivedRow = before.sessions.find(row => row.sessionId === 'archived-vector')
  assert.ok(archivedRow.vectorBytes > 0 && archivedRow.indexBytes > 0 && archivedRow.snapshotBytes > 0)
  const evidenceOnly = await env.quota('PUT', {
    quotaBytes: Math.ceil(before.totalBytes / 0.96), reclaimRatio: 0.95, reclaimTargetRatio: 0.8,
    stages: [{ kind: 'archived-evidence', enabled: true }, { kind: 'archived-cards', enabled: false }, { kind: 'inactive-evidence', enabled: false }],
  })
  assert.equal(evidenceOnly.status, 200)
  assert(evidenceOnly.body.lastReclaim.actions.some(action => action.kind === 'archived-evidence' && action.sessionId === 'archived-vector'))
  const afterEvidence = (await env.storage()).body
  const released = afterEvidence.sessions.find(row => row.sessionId === 'archived-vector')
  assert.equal(released.snapshotBytes, 0)
  assert.ok(released.vectorBytes > 0 && released.indexBytes > 0 && released.cardBytes > 0)
  const archivedAfterEvidence = await env.search({ query: '归档温度', maxTokens: 10000 }, archived.session)
  assert.equal(archivedAfterEvidence.searchMode, 'hybrid')
  assert.equal(archivedAfterEvidence.results[0].id, archivedId)

  const cardsOnly = await env.quota('PUT', {
    quotaBytes: Math.ceil(afterEvidence.totalBytes / 0.96), reclaimRatio: 0.95, reclaimTargetRatio: 0.8,
    stages: [{ kind: 'archived-evidence', enabled: false }, { kind: 'archived-cards', enabled: true }, { kind: 'inactive-evidence', enabled: false }],
  })
  assert.equal(cardsOnly.status, 200)
  const cardAction = cardsOnly.body.lastReclaim.actions.find(action => action.kind === 'archived-cards')
  assert(cardAction && cardAction.sessionId === 'archived-vector' && cardAction.freedBytes > 0)
  const afterCards = (await env.storage()).body
  assert.equal(afterCards.sessions.some(row => row.sessionId === 'archived-vector'), false)
  const activeRow = afterCards.sessions.find(row => row.sessionId === 'active-vector')
  assert.ok(activeRow.vectorBytes > 0)
  assert.equal(afterCards.totalBytes, activeRow.cardBytes + activeRow.snapshotBytes + activeRow.indexBytes + activeRow.vectorBytes)
  const raw = new DatabaseSync(env.snapshotPath, { allowExtension: true })
  raw.loadExtension(createRequire(import.meta.url)('sqlite-vec').getLoadablePath())
  try {
    assert.equal(raw.prepare('SELECT count(*) AS count FROM card_embedding_map WHERE session_id = ?').get('archived-vector').count, 0)
    assert.equal(raw.prepare('SELECT count(*) AS count FROM card_embedding_map WHERE session_id = ?').get('active-vector').count, 1)
    assert.equal(raw.prepare('SELECT count(*) AS count FROM card_vectors').get().count, 1)
  } finally { raw.close() }
  assert.equal((await env.search({ query: '归档温度', maxTokens: 10000 }, archived.session)).total, 0)
  const stillActive = await env.search({ query: '活跃温度', maxTokens: 10000 }, active.session)
  assert.equal(stillActive.searchMode, 'hybrid')
  assert.equal(stillActive.results[0].id, activeId)
})

test('a delayed embedding response cannot resurrect a deleted card or its vector', async t => {
  const vectorFor = text => text.includes('删除前') ? [1, 0, 0] : [0, 0, 1]
  const embedding = await startGatedEmbeddingServer(t, vectorFor, inputs => inputs.some(text => text.includes('删除前延迟向量温度记录')))
  const env = fixture(t, {
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 5000,
  })
  env.seen()
  const { id } = await env.stage({ conclusion: '删除前延迟向量温度记录。', task: '延迟删除任务' })
  await waitForCondition(() => embedding.held.length === 1)
  assert.equal((await env.storage()).body.sessions[0].vectorBytes, 0)
  const removed = await env.storage('DELETE', `?sessionId=${env.session.id}&scope=card&cardId=${id}`, {
    'x-context-staging-confirm': 'delete-card',
  })
  assert.equal(removed.status, 200)
  assert.deepEqual((await env.storage()).body, { totalBytes: 0, sessions: [] })
  const originalPrepare = DatabaseSync.prototype.prepare
  const lateQueries = []
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    lateQueries.push(String(sql))
    return originalPrepare.call(this, sql, ...args)
  }
  try {
    embedding.held[0].respond()
    await new Promise(resolve => setTimeout(resolve, 60))
  } finally { DatabaseSync.prototype.prepare = originalPrepare }
  assert.equal(lateQueries.some(sql => /FROM storage_(?:policy|usage|notices)|storage_policy|storage_usage/i.test(sql)), false)
  assert.deepEqual((await env.storage()).body, { totalBytes: 0, sessions: [] })
  const raw = new DatabaseSync(env.snapshotPath, { allowExtension: true })
  raw.loadExtension(createRequire(import.meta.url)('sqlite-vec').getLoadablePath())
  try {
    for (const table of ['snapshots', 'card_index', 'card_embedding_map']) {
      assert.equal(raw.prepare(`SELECT count(*) AS count FROM ${table}`).get().count, 0, table)
    }
    const vectorTable = raw.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = 'card_vectors'").get()
    if (vectorTable) assert.equal(raw.prepare('SELECT count(*) AS count FROM card_vectors').get().count, 0)
  } finally { raw.close() }
  const after = await env.search({ query: '删除前延迟', maxTokens: 10000 })
  assert.equal(after.total, 0)
  assert.deepEqual(after.results, [])
})

test('a canceled retry of a saved card does not embed the same reduced text twice', async t => {
  const vectorFor = text => text.includes('取消重试') ? [1, 0, 0] : [0, 0, 1]
  const embedding = await startGatedEmbeddingServer(t, vectorFor, inputs => inputs.some(text => text.includes('取消重试温度记录')))
  const env = fixture(t, {
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 5000,
  })
  env.seen()
  let savedId
  const estimate = env.meter.estimateMessage
  let fired = false
  env.meter.estimateMessage = message => {
    if (!fired) {
      fired = true
      queueMicrotask(() => env.observe({ seq: 999, type: 'agent/inbox/spliced', data: { inserted: [{ role: 'user' }] } }))
    }
    return estimate(message)
  }
  await assert.rejects(env.stage({ conclusion: '取消重试温度记录。', task: '重试任务' }), error => {
    savedId = error.message.match(/Saved output (cs-[a-f0-9-]+)/)?.[1]
    return Boolean(savedId) && /user message arrived/i.test(error.message)
  })
  env.meter.estimateMessage = estimate
  await waitForCondition(() => embedding.held.length === 1)
  const retried = await env.stage({ conclusion: '取消重试温度记录。', task: '重试任务' })
  assert.equal(retried.id, savedId)
  const inputsBeforeRelease = embedding.requests.flatMap(request => Array.isArray(request.input) ? request.input : [request.input])
  const cardText = '重试任务\n取消重试温度记录。'
  assert.equal(inputsBeforeRelease.filter(text => text === cardText).length, 1)
  embedding.held[0].respond()
  const found = await env.search({ query: '取消重试', maxTokens: 10000 })
  assert.equal(found.searchMode, 'hybrid')
  assert.equal(found.vector.status, 'used')
  assert.equal(found.results[0].id, savedId)
  const afterInputs = embedding.requests.flatMap(request => Array.isArray(request.input) ? request.input : [request.input])
  assert.equal(afterInputs.filter(text => text === cardText).length, 1)
  const raw = new DatabaseSync(env.snapshotPath, { allowExtension: true })
  raw.loadExtension(createRequire(import.meta.url)('sqlite-vec').getLoadablePath())
  try {
    assert.equal(raw.prepare('SELECT count(*) AS count FROM card_embedding_map').get().count, 1)
    assert.equal(raw.prepare('SELECT count(*) AS count FROM card_vectors').get().count, 1)
    assert.equal(raw.prepare('SELECT count(*) AS count FROM card_index').get().count, 1)
  } finally { raw.close() }
})

function expectedVectorBytes(id, model, dims, text) {
  const digestHex = createHash('sha256').update(text).digest('hex')
  return dims * 4 + Buffer.byteLength(id) + Buffer.byteLength(model) + Buffer.byteLength(digestHex) + 16
}

async function waitForState(read, predicate, timeoutMs = 3000) {
  const started = Date.now()
  for (;;) {
    const value = await read()
    if (predicate(value)) return value
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for storage state')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

test('hybrid search prefilters session vectors against near neighbors and other-session volume above k limit', async t => {
  const vectorFor = text => {
    if (text === '发热') return [1, 0, 0]
    if (text.includes('当前会话')) return [0.6, 0.8, 0]
    return [0, 0, 1]
  }
  const embedding = await startEmbeddingServer(t, vectorFor)
  const env = fixture(t, {
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 2000,
  })
  env.seen()
  const { id } = await env.stage({ conclusion: '当前会话冷却记录。', task: '本会话任务' })
  const warm = await env.search({ query: '当前会话', maxTokens: 10000 })
  assert.equal(warm.searchMode, 'hybrid')
  const raw = new DatabaseSync(env.snapshotPath, { allowExtension: true })
  raw.loadExtension(createRequire(import.meta.url)('sqlite-vec').getLoadablePath())
  try {
    raw.exec('BEGIN')
    const insertVector = raw.prepare('INSERT INTO card_vectors (rowid, embedding) VALUES (?, ?)')
    const insertMap = raw.prepare('INSERT INTO card_embedding_map (card_rowid, session_id, card_id, model, dims, digest) VALUES (?, ?, ?, ?, ?, ?)')
    const nearVector = new Uint8Array(Float32Array.from([1, 0, 0]).buffer)
    for (let index = 0; index < 4096; index++) {
      const rowid = 100000 + index
      insertVector.run(BigInt(rowid), nearVector)
      insertMap.run(rowid, 'noisy-session', `noise-${index}`, 'test-embed', 3, 'noise')
    }
    raw.exec('COMMIT')
  } finally { raw.close() }

  const traced = await withSqlTrace(() => env.search({ query: '发热', maxTokens: 10000 }))
  const receipt = traced.value
  assert.equal(receipt.searchMode, 'hybrid')
  assert.equal(receipt.vector.status, 'used')
  assert.equal(receipt.vector.matches, 1)
  assert.deepEqual(receipt.results.map(item => item.id), [id])
  const vectorQueries = traced.queries.filter(query => /FROM card_vectors/i.test(query.sql))
  assert.equal(vectorQueries.length, 1)
  assert.match(vectorQueries[0].sql, /rowid IN \(SELECT card_rowid FROM card_embedding_map\s+WHERE session_id = \? AND model = \?\s*\)/i)
  assert.equal(traced.queries.some(query => /COUNT\s*\(\s*\*\s*\)/i.test(query.sql) && /card_embedding_map/i.test(query.sql)), false)
  assert.equal(traced.queries.filter(query => /WHERE card_index\.session_id = \? AND card_index\.id = \?$/i.test(query.sql)).length, 0)
})

test('hybrid search preserves semantic ranking across pages and filters', async t => {
  const vectorFor = text => {
    if (text === '同义检索') return [1, 0, 0]
    const match = text.match(/同义记录 (\d+)/)
    if (match) return [1, 0.04 * Number(match[1]), 0]
    return [0, 1, 0]
  }
  const embedding = await startEmbeddingServer(t, vectorFor)
  const harness = phaseFixture(t, {
    batchMinTokens: 1, batchMaxTokens: 1, searchTokenBudget: 10000,
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 2000,
  })
  const { stage, call, result, search } = harness
  const ids = []
  for (let index = 0; index < 7; index++) {
    const sourceSeq = result(call(`page-${index}`), `page-${index}`)
    call(`page-${index}-stage`)
    const receipt = await stage({
      sourceSeq, conclusion: `同义记录 ${index}。`, task: index % 2 === 0 ? '偶数组' : '奇数组',
    })
    ids.push(receipt.id)
  }
  const page1 = await search({ query: '同义检索', page: 1, pageSize: 3, maxTokens: 10000 })
  assert.equal(page1.searchMode, 'hybrid')
  assert.equal(page1.total, 7)
  assert.equal(page1.returned, 3)
  assert.equal(page1.hasMore, true)
  const page2 = await search({ query: '同义检索', page: 2, pageSize: 3, maxTokens: 10000 })
  const page3 = await search({ query: '同义检索', page: 3, pageSize: 3, maxTokens: 10000 })
  assert.deepEqual([...page1.results, ...page2.results, ...page3.results].map(item => item.id), ids)
  assert.equal(page2.hasMore, true)
  assert.equal(page3.hasMore, false)
  const even = await search({ query: '同义检索', task: '偶数组', pageSize: 10, maxTokens: 10000 })
  assert.equal(even.searchMode, 'hybrid')
  assert.deepEqual(even.results.map(item => item.id), [ids[0], ids[2], ids[4], ids[6]])
  const evenPage2 = await search({ query: '同义检索', task: '偶数组', page: 2, pageSize: 2, maxTokens: 10000 })
  assert.equal(evenPage2.total, 4)
  assert.deepEqual(evenPage2.results.map(item => item.id), [ids[4], ids[6]])
  const stageOnly = await search({ query: '同义检索', type: 'stage', pageSize: 20, maxTokens: 10000 })
  assert.equal(stageOnly.total, 7)
  const wrongType = await search({ query: '同义检索', type: 'parent', pageSize: 20, maxTokens: 10000 })
  assert.equal(wrongType.total, 0)
})

test('a vector-only write crossing quota thresholds triggers warnings, reclaim and pause', async t => {
  const vectorFor = () => [1, 0, 0]
  const embedding = await startGatedEmbeddingServer(t, vectorFor, inputs => inputs.some(text => text.includes('向量写入预警记录')))
  const env = fixture(t, {
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 5000,
  })
  env.seen()
  const { id } = await env.stage({ conclusion: '向量写入预警记录。', task: '预警任务' })
  await waitForCondition(() => embedding.held.length === 1)
  const before = (await env.storage()).body
  const beforeRow = before.sessions.find(row => row.sessionId === env.session.id)
  assert.equal(beforeRow.vectorBytes, 0)
  const vectorBytes = expectedVectorBytes(id, 'test-embed', 3, '预警任务\n向量写入预警记录。')
  const quotaBytes = Math.ceil(before.totalBytes + vectorBytes / 2)
  const beforeRatio = before.totalBytes / quotaBytes
  const warningLowRatio = beforeRatio + (1 - beforeRatio) * 0.2
  const warningHighRatio = beforeRatio + (1 - beforeRatio) * 0.4
  const reclaimRatio = beforeRatio + (1 - beforeRatio) * 0.6
  const reclaimTargetRatio = beforeRatio + (1 - beforeRatio) * 0.1
  const disabledStages = [
    { kind: 'archived-evidence', enabled: false },
    { kind: 'archived-cards', enabled: false },
    { kind: 'inactive-evidence', enabled: false },
  ]
  const configured = await env.quota('PUT', {
    quotaBytes, warningLowRatio, warningHighRatio, reclaimRatio, reclaimTargetRatio, stages: disabledStages,
  })
  assert.equal(configured.status, 200)
  assert.equal(configured.body.paused, false)
  assert.equal(configured.body.notices.length, 0)
  embedding.held[0].respond()
  const status = await waitForState(() => env.quota(), value => value.body.paused === true)
  const kinds = status.body.notices.map(notice => notice.kind)
  for (const kind of ['warning-low', 'warning-high', 'reclaim', 'paused']) assert(kinds.includes(kind), kind)
  const after = (await env.storage()).body
  const afterRow = after.sessions.find(row => row.sessionId === env.session.id)
  assert.equal(afterRow.vectorBytes, vectorBytes)
  assert.equal(after.totalBytes, before.totalBytes + vectorBytes)
  const blocked = env.addSession('blocked-after-vector-quota', { time: 400 })
  blocked.seen()
  await assert.rejects(blocked.stage({ conclusion: '暂停后应拒绝新卡。' }), /paused/i)
})

test('a vector-only write crossing the reclaim watermark releases archived cards without another card write', async t => {
  const vectorFor = () => [1, 0, 0]
  const embedding = await startGatedEmbeddingServer(t, vectorFor, inputs => inputs.some(text => text.includes('触发回收记录')))
  const env = fixture(t, {
    embeddingBaseUrl: embedding.url, embeddingModel: 'test-embed', embeddingTimeoutMs: 5000,
  })
  env.services.workspaceRegistry = { archivedSessionIds: ['archived-reclaim'] }
  const archived = env.addSession('archived-reclaim', { time: 100, ownDisplay: true })
  archived.seen()
  await archived.stage({ conclusion: '归档回收目标记录。', task: '归档任务' })
  const archivedFound = await env.search({ query: '归档回收', maxTokens: 10000 }, archived.session)
  assert.equal(archivedFound.searchMode, 'hybrid')
  env.seen()
  const { id } = await env.stage({ conclusion: '触发回收记录。', task: '回收任务' })
  await waitForCondition(() => embedding.held.length === 1)
  const before = (await env.storage()).body
  const vectorBytes = expectedVectorBytes(id, 'test-embed', 3, '回收任务\n触发回收记录。')
  const quotaBytes = Math.ceil(before.totalBytes + vectorBytes / 2)
  const beforeRatio = before.totalBytes / quotaBytes
  const warningLowRatio = beforeRatio + (1 - beforeRatio) * 0.2
  const warningHighRatio = beforeRatio + (1 - beforeRatio) * 0.4
  const reclaimRatio = beforeRatio + (1 - beforeRatio) * 0.6
  const reclaimTargetRatio = 0.5
  const configured = await env.quota('PUT', {
    quotaBytes, warningLowRatio, warningHighRatio, reclaimRatio, reclaimTargetRatio,
    stages: [
      { kind: 'archived-evidence', enabled: false },
      { kind: 'archived-cards', enabled: true },
      { kind: 'inactive-evidence', enabled: false },
    ],
  })
  assert.equal(configured.status, 200)
  assert.equal(configured.body.lastReclaim, null)
  embedding.held[0].respond()
  const status = await waitForState(() => env.quota(), value => value.body.lastReclaim?.actions?.some(action => action.kind === 'archived-cards'))
  const action = status.body.lastReclaim.actions.find(item => item.kind === 'archived-cards')
  assert.equal(action.sessionId, 'archived-reclaim')
  assert(action.freedBytes > 0)
  assert(status.body.notices.some(notice => notice.kind === 'reclaim'))
  const after = (await env.storage()).body
  assert.equal(after.sessions.some(row => row.sessionId === 'archived-reclaim'), false)
  const activeRow = after.sessions.find(row => row.sessionId === env.session.id)
  assert.equal(activeRow.vectorBytes, vectorBytes)
  assert.equal(after.totalBytes, activeRow.cardBytes + activeRow.snapshotBytes + activeRow.indexBytes + activeRow.vectorBytes)
  assert.equal((await env.search({ query: '归档回收', maxTokens: 10000 }, archived.session)).total, 0)
  const activeFound = await env.search({ query: '触发回收', maxTokens: 10000 })
  assert.equal(activeFound.searchMode, 'hybrid')
  assert.equal(activeFound.results[0].id, id)
})

// ---- Auto recall (#23) ----

function recallHarness(t, config = {}) {
  const harness = phaseFixture(t, { batchMinTokens: 1, batchMaxTokens: 1, ...config })
  async function card(name, conclusion, task) {
    const sourceSeq = harness.result(harness.call(name), name)
    harness.call('read-' + name)
    const { id } = await harness.stage({ sourceSeq, conclusion, task })
    return id
  }
  const message = (text, id = 'recall-user', source = { kind: 'user' }) => ({
    id, role: 'user', source, content: [{ type: 'text', text }],
  })
  let sequence = 0
  const step = (textOrMessages, payload = {}) => {
    const messages = Array.isArray(textOrMessages) ? textOrMessages : [message(textOrMessages, payload.id ?? 'recall-user-' + (++sequence), payload.source)]
    return harness.preStep(async () => ({ kind: 'enter', messages }), {
      messages, turn: payload.turn ?? 1, step: payload.step ?? 1, ...(payload.signal ? { signal: payload.signal } : {}),
    })
  }
  return { ...harness, card, message, step }
}

test('auto recall injects only compact high-relevance clues for meaningful current-session messages', async t => {
  const h = recallHarness(t, { recallTimeoutMs: 100, recallMaxResults: 3, recallTokenBudget: 200 })
  const sensor = await h.card('sensor', '温度传感器校准记录确认基线稳定可靠。', '温度传感器校准')
  const drift = await h.card('drift', '温度记录显示传感器读数漂移已经修复。', '温度排查')
  const deploy = await h.card('deploy', '部署流水线使用紫色大象配置。', '部署')
  assert(sensor && drift && deploy)
  const readsBefore = h.log.length
  const result = await h.step('再次帮我排查温度传感器校准的问题', { turn: 1 })
  assert.equal(result.kind, 'enter')
  assert.equal(result.messages.length, 2)
  const hint = result.messages[1]
  assert.equal(hint.role, 'user')
  assert.equal(hint.source.kind, 'context-staging')
  assert.equal(hint.source.recall.collapsed, true)
  assert.equal(hint.source.recall.silent, false)
  assert(hint.source.recall.count >= 1 && hint.source.recall.count <= 3)
  assert.equal(hint.source.recall.count, hint.source.recall.clues.length)
  assert.equal(hint.source.recall.usedTokens, h.meter.estimateMessage(hint))
  const text = hint.content[0].text
  assert.match(text, /Context Staging recall \(\d+ clues?, \d+ tokens; cards only, not opened\):/)
  assert(text.includes(sensor))
  assert(!text.includes('unique-visible-marker'))
  assert(!text.includes('fixture-display'))
  assert(hint.source.recall.usedTokens <= 200)
  assert.equal(h.log.length, readsBefore, 'recall must not read original evidence')

  for (const [index, ack] of ['继续', '好的，谢谢！', 'ok', '同意，继续', '嗯嗯', 'thanks!'].entries()) {
    const skipped = await h.step([h.message(ack, 'ack-' + index)], { turn: 10 + index })
    assert.equal(skipped.messages.length, 1, ack + ' should be skipped')
  }
  const injected = await h.step([h.message('温度传感器校准', 'injected', { kind: 'context-staging' })], { turn: 20 })
  assert.equal(injected.messages.length, 1)
  const empty = await h.preStep()
  assert.equal(empty.messages.length, 0)
  const irrelevant = await h.step('今天天气不错我们去公园散步喝咖啡', { turn: 21 })
  assert.equal(irrelevant.messages.length, 1)
  const weak = await h.step('请帮我检查咖啡机的清洗步骤和温度', { turn: 22 })
  assert.equal(weak.messages.length, 1)
  const foreign = { ...h.session, id: 'other-session' }
  const foreignResult = await h.preStep(async () => ({ kind: 'enter', messages: [h.message('温度传感器校准', 'foreign-user')] }), {
    agent: { session: foreign }, messages: [h.message('温度传感器校准', 'foreign-user')], turn: 23, step: 1,
  })
  assert.equal(foreignResult.messages.length, 1)
})

test('recall and keyword search rank a matching task ahead of an incidental mention', async t => {
  const h = recallHarness(t, { recallTokenBudget: 400 })
  const taskCard = await h.card('task-anchored', 'Use the verified reference procedure.', 'Atlas Calibration')
  const incidental = await h.card('incidental', 'Atlas Calibration appears in this unrelated report.', 'Quarterly inventory')
  const recalled = (await h.step('Atlas Calibration')).messages[1]
  assert.deepEqual(recalled.source.recall.clues.map(clue => clue.id), [taskCard, incidental])
  assert.match(recalled.content[0].text, /same task/i)
  const searched = await h.search({ query: 'Atlas Calibration', maxTokens: 10000 })
  assert.deepEqual(searched.results.map(item => item.id), [taskCard, incidental])
})

test('auto recall emits one inherited clue across a nested parent chain', async t => {
  const h = recallHarness(t, { recallMaxResults: 5, recallTokenBudget: 1000 })
  const carry = ['Restart marker persists after a warm reload.']
  const source = async (name, notes = []) => {
    const startSeq = h.call(name)
    const endSeq = h.result(startSeq, name)
    h.call('submit-' + name)
    const receipt = await h.phase({ action: 'submit', startSeq, endSeq, conclusion: `${name} findings.`, retainSeqs: [], carry: notes })
    assert.equal(receipt.status, 'committed')
    return receipt.committed[0].id
  }
  const child = await source('Child', carry)
  const sibling = await source('Sibling')
  const other = await source('Other')
  const parent = await h.merge({ action: 'submit', childIds: [child, sibling], conclusion: 'Parent findings.' })
  await h.merge({ action: 'submit', childIds: [parent.id, other], conclusion: 'Root findings.' })
  const hint = (await h.step('restart marker')).messages[1]
  assert.deepEqual(hint.source.recall.clues.length, 1)
  assert.match(hint.content[0].text, /persists after a warm reload/)
})

test('a historical keyword recalls the latest confirmed correction before stale evidence', async t => {
  const h = recallHarness(t, { recallTokenBudget: 600 })
  const historical = await h.card('historical', 'Atlas valve threshold was 80.', 'Atlas valve')
  assert.equal((await h.step('threshold', { turn: 1 })).messages[1].source.recall.clues[0].id, historical)
  const currentSeq = h.result(h.call('current'), 'current', false, [{ type: 'text', text: 'New verified measurement 96.' }])
  h.call('confirm-current')
  const corrected = await h.review({ id: historical, currentSeq, correction: { conclusion: 'Use the verified value 96.', change: 'Atlas valve was measured again.' } })
  const hint = (await h.step('threshold', { turn: 2 })).messages[1]
  assert.deepEqual(hint.source.recall.clues.map(clue => clue.id), [corrected.correctionId])
  assert.match(hint.content[0].text, /confirmed correction/i)
  assert.match(hint.content[0].text, /Use the verified value 96/)
  assert.doesNotMatch(hint.content[0].text, /threshold was 80/)
  const searched = await h.search({ query: 'Atlas valve', maxTokens: 10000 })
  assert.deepEqual(searched.results.map(item => item.id), [corrected.correctionId, historical])
  assert.equal(searched.results[1].correctionId, corrected.correctionId)
})

test('auto recall skips a recently injected clue across turns and can recall it again after a gap', async t => {
  const h = recallHarness(t, { recallTokenBudget: 400 })
  const id = await h.card('prior', 'Atlas Calibration succeeded.', 'Atlas Calibration')
  const ask = turn => h.step('Atlas Calibration', { turn })
  assert.equal((await ask(1)).messages[1].source.recall.clues[0].id, id)
  assert.equal((await ask(2)).messages.length, 1)
  assert.equal((await ask(3)).messages.length, 1)
  assert.equal((await ask(4)).messages[1].source.recall.clues[0].id, id)
})

test('auto recall skips duplicate clues within one turn and applies count and token budgets', async t => {
  const h = recallHarness(t, { recallTimeoutMs: 100, recallMaxResults: 2, recallTokenBudget: 320 })
  for (let index = 0; index < 5; index++) {
    await h.card('item-' + index, '温度传感器校准记录第' + index + '份，确认基线稳定且可重复。', '温度传感器校准')
  }
  const first = await h.step('温度传感器校准', { turn: 7, id: 'u-a' })
  assert.equal(first.messages.length, 2)
  const firstClues = first.messages[1].source.recall.clues
  assert(firstClues.length >= 1 && firstClues.length <= 2)
  assert(first.messages[1].source.recall.usedTokens <= 320)
  const repeatedMessage = await h.step('温度传感器校准', { turn: 7, id: 'u-a' })
  assert.equal(repeatedMessage.messages.length, 1)
  const repeatedTurn = await h.step('温度传感器校准', { turn: 7, id: 'u-b' })
  if (repeatedTurn.messages.length === 2) {
    const repeatedIds = repeatedTurn.messages[1].source.recall.clues.map(clue => clue.id)
    assert(repeatedIds.every(id => !firstClues.some(clue => clue.id === id)))
  }
  const nextTurn = await h.step('温度传感器校准', { turn: 8, id: 'u-c' })
  assert.equal(nextTurn.messages.length, 2)
  const tiny = recallHarness(t, { recallTokenBudget: 5 })
  await tiny.card('tiny', '温度传感器校准记录确认基线稳定。', '温度传感器校准')
  const skipped = await tiny.step('温度传感器校准', { turn: 1 })
  assert.equal(skipped.messages.length, 1)
})

test('auto recall silent mode still supplies clues while marked silent for the folded UI', async t => {
  const h = recallHarness(t, { recallSilent: true })
  const id = await h.card('silent', '温度传感器校准记录确认基线稳定。', '温度传感器校准')
  const out = await h.step('温度传感器校准', { turn: 1 })
  assert.equal(out.messages.length, 2)
  assert.equal(out.messages[1].source.recall.silent, true)
  assert.equal(out.messages[1].source.recall.collapsed, true)
  assert(out.messages[1].content[0].text.includes(id))
  const gate = await h.step('继续', { turn: 2, id: 'ack-gate' })
  assert.equal(gate.messages.length, 1)
  const afterAck = await h.step('温度传感器校准', { turn: 2, id: 'after-ack' })
  assert.equal(afterAck.messages.length, 1, 'acknowledgements do not reset the recent clue window')
})

test('auto recall follows global and workspace switches independently from compression', async t => {
  const cwd = '/recall-workspace'
  const h = recallHarness(t, { autoRecall: false })
  const id = await h.card('workspace-card', '温度传感器校准记录确认基线稳定。', '温度传感器校准')
  assert.equal((await h.step('温度传感器校准', { turn: 1 })).messages.length, 1)
  h.reopen(true, { autoRecall: false, workspaceOverrides: { [cwd]: { autoRecall: true } } })
  h.session.header = { cwd }
  const enabled = await h.step('温度传感器校准', { turn: 2 })
  assert.equal(enabled.messages.length, 2)
  assert(enabled.messages[1].content[0].text.includes(id))
  h.session.header = { cwd: '/other-workspace' }
  assert.equal((await h.step('温度传感器校准', { turn: 3 })).messages.length, 1)
  h.reopen(true, { autoRecall: false, workspaceOverrides: { [cwd]: { enabled: false, autoRecall: true } } })
  h.session.header = { cwd }
  assert.equal((await h.step('温度传感器校准', { turn: 4 })).messages.length, 2)
  h.reopen(false, { enabled: false, autoRecall: true })
  delete h.session.header
  assert.equal((await h.step('温度传感器校准', { turn: 5 })).messages.length, 2)
  h.reopen(true, { autoRecall: true, workspaceOverrides: { [cwd]: { autoRecall: false } } })
  h.session.header = { cwd }
  assert.equal((await h.step('温度传感器校准', { turn: 6 })).messages.length, 1)
  const settingsFor = resolveSettings({ autoRecall: false, workspaceOverrides: { [cwd]: { autoRecall: true, recallSilent: true } } })
  assert.equal(settingsFor({ header: { cwd: '/elsewhere' } }).autoRecall, false)
  assert.equal(settingsFor({ header: { cwd } }).autoRecall, true)
  assert.equal(settingsFor({ header: { cwd } }).recallSilent, true)
  assert.equal(settingsFor({ header: { cwd } }).recallTimeoutMs, 300)
  assert.equal(settingsFor({ header: { cwd } }).recallMaxResults, 3)
  assert.equal(settingsFor({ header: { cwd } }).recallTokenBudget, 200)
  assert.throws(() => resolveSettings({ autoRecall: 'yes' }), /boolean/i)
  assert.throws(() => resolveSettings({ recallTimeoutMs: 0 }), /recall/i)
  assert.throws(() => resolveSettings({ workspaceOverrides: { relative: { autoRecall: true } } }), /workspace/i)
})

test('auto recall shares one timeout budget across parallel providers and ignores late results', async t => {
  const h = recallHarness(t, {
    recallTimeoutMs: 60, recallMaxResults: 3, recallTokenBudget: 200,
    embeddingBaseUrl: 'http://127.0.0.1:59991/v1', embeddingModel: 'embeddinggemma-2-f16',
    recallCooldownMs: 5000, recallFailureThreshold: 2,
  })
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  const id = await h.card('parallel', '温度传感器校准记录确认基线稳定。', '温度传感器校准')
  await waitFor(() => embeddingMapCount(h.snapshotPath, h.session.id) === 1)
  const calls = []
  globalThis.fetch = (url, options = {}) => {
    calls.push({ url: String(url), options, time: Date.now() })
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })), 350)
      options.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })) }, { once: true })
    })
  }
  const started = Date.now()
  const partial = await h.step('温度传感器校准', { turn: 1 })
  const elapsed = Date.now() - started
  assert.equal(partial.messages.length, 2)
  assert(calls.length === 1 && calls[0].url.endsWith('/embeddings'))
  assert.equal(JSON.parse(calls[0].options.body).model, 'embeddinggemma-2-f16')
  assert(JSON.parse(calls[0].options.body).input[0].includes('温度传感器校准'))
  assert(elapsed >= 45 && elapsed < 300, 'used the shared budget: ' + elapsed)
  assert(partial.messages[1].content[0].text.includes(id))
  const logLength = h.log.length
  await new Promise(resolve => setTimeout(resolve, 400))
  assert.equal(h.log.length, logLength, 'late provider result must not append or inject anything')
  assert.equal(calls.length, 1)

  globalThis.fetch = (url, options = {}) => new Promise((resolve, reject) => {
    calls.push({ url: String(url), options, time: Date.now() })
    const timer = setTimeout(() => resolve(new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }), { status: 200 })), 300)
    options.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })) }, { once: true })
  })
  const before = calls.length
  const startedAll = Date.now()
  const none = await h.step('今天天气不错我们去公园散步', { turn: 2 })
  const noneElapsed = Date.now() - startedAll
  assert.equal(none.messages.length, 1)
  assert.equal(calls.length, before + 1)
  assert(noneElapsed >= 45 && noneElapsed < 300, 'all-timeout skips within budget: ' + noneElapsed)
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.equal(h.log.length, logLength)
})

test('auto recall cools down a repeatedly failing provider and recovers after the short cooldown', async t => {
  const h = recallHarness(t, {
    recallTimeoutMs: 40, recallCooldownMs: 90, recallFailureThreshold: 2,
    embeddingBaseUrl: 'http://127.0.0.1:59992/v1', embeddingModel: 'embeddinggemma-2-f16',
  })
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  const id = await h.card('cooldown', '温度传感器校准记录确认基线稳定。', '温度传感器校准')
  await waitFor(() => embeddingMapCount(h.snapshotPath, h.session.id) === 1)
  let calls = 0
  globalThis.fetch = async () => { calls++; throw new Error('local embedding offline') }
  const first = await h.step('温度传感器校准', { turn: 1 })
  assert.equal(calls, 1)
  assert.equal(first.messages.length, 2)
  assert(first.messages[1].content[0].text.includes(id))
  const second = await h.step('温度传感器校准', { turn: 2 })
  assert.equal(calls, 2)
  assert.equal(second.messages.length, 1)
  const cooling = await h.step('温度传感器校准', { turn: 4 })
  assert.equal(calls, 2, 'provider in cooldown is skipped')
  assert.equal(cooling.messages.length, 2, 'keyword recall still works while embedding cools down')
  await new Promise(resolve => setTimeout(resolve, 120))
  const retry = await h.step('温度传感器校准', { turn: 7 })
  assert.equal(calls, 3, 'provider retries after cooldown')
  assert.equal(retry.messages.length, 2)
  await new Promise(resolve => setTimeout(resolve, 120))
  const ack = await h.step('继续', { turn: 8 })
  assert.equal(ack.messages.length, 1)
  assert.equal(calls, 3)
})

test('automatic keyword and semantic recall exclude every unsettled submission', async t => {
  const server = await startToggleEmbeddingServer(t, () => [1, 0, 0, 0])
  server.setOnline(true)
  const h = recallHarness(t, {
    recallTimeoutMs: 250, recallTokenBudget: 1000,
    embeddingBaseUrl: server.url, embeddingModel: 'embed-test',
  })
  const committed = await h.card('committed', 'Reticulated calibration verified.')
  const statuses = new Map()
  for (const status of ['pending', 'unsubmitted', 'unknown']) {
    statuses.set(await h.card(status, `Reticulated calibration ${status}.`), status)
  }
  await waitFor(() => embeddingMapCount(h.snapshotPath, h.session.id) === 4)
  const connection = new DatabaseSync(h.snapshotPath)
  try {
    const statement = connection.prepare('INSERT INTO submissions (session_id, id, status) VALUES (?, ?, ?)')
    for (const [id, status] of statuses) statement.run(h.session.id, id, status)
  } finally { connection.close() }

  const keyword = await h.step('Reticulated calibration', { turn: 1 })
  assert.deepEqual(keyword.messages[1]?.source.recall.clues.map(clue => clue.id), [committed])
  const semantic = await h.step('thermal instrument readings', { turn: 4 })
  assert.deepEqual(semantic.messages[1]?.source.recall.clues.map(clue => clue.id), [committed])
  for (const id of statuses.keys()) {
    assert.match((await h.readCard(id))[0].text, /Reticulated calibration/)
    assert.deepEqual(await h.read(id), original)
  }
})

test('auto recall ignores aborted pre-step calls and never calls remote embedding services', async t => {
  const h = recallHarness(t, {
    recallTimeoutMs: 60, embeddingBaseUrl: 'https://example.com/v1', embeddingModel: 'embeddinggemma-2-f16',
  })
  await h.card('abort', '温度传感器校准记录确认基线稳定。', '温度传感器校准')
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  let calls = 0
  globalThis.fetch = async () => { calls++; return new Response('{}', { status: 200 }) }
  const controller = new AbortController()
  const pending = h.step('温度传感器校准', { turn: 1, signal: controller.signal })
  controller.abort()
  const aborted = await pending
  assert.equal(aborted.messages.length, 1)
  assert.equal(calls, 0)
  const normal = await h.step('温度传感器校准', { turn: 2 })
  assert.equal(normal.messages.length, 2)
  assert.equal(calls, 0, 'non-loopback embedding endpoints are never contacted')
})

test('auto recall uses real sqlite-vec semantic clues and follows combined switches', async t => {
  const server = await startToggleEmbeddingServer(t, text =>
    /温度|发热|传感器|读数/.test(text) ? [1, 0, 0, 0] : /部署|紫色/.test(text) ? [0, 1, 0, 0] : [0, 0, 1, 0])
  server.setOnline(true)
  const cwd = '/recall-vector-workspace'
  const h = recallHarness(t, {
    recallTimeoutMs: 250, recallMaxResults: 3, recallTokenBudget: 200,
    embeddingBaseUrl: server.url, embeddingModel: 'embed-test',
  })
  const sensor = await h.card('sensor', '温度传感器校准记录确认基线稳定可靠。', '温度传感器校准')
  const deploy = await h.card('deploy', '部署流水线使用紫色大象配置。', '部署')
  await waitFor(() => embeddingMapCount(h.snapshotPath, h.session.id) === 2)
  const seededRequests = server.requests.length
  const logBefore = h.log.length
  const result = await h.step('上次那个发热设备读数异常怎么处理', { turn: 1, id: 'semantic-user' })
  assert.equal(result.messages.length, 2)
  const hint = result.messages[1]
  const clues = hint.source.recall.clues
  assert(clues.some(clue => clue.id === sensor), 'semantic clue references the matching card')
  assert(!clues.some(clue => clue.id === deploy), 'unrelated card is not recalled')
  assert(hint.content[0].text.includes(sensor))
  assert(!hint.content[0].text.includes('unique-visible-marker'))
  assert(!hint.content[0].text.includes('fixture-display'))
  assert.equal(h.log.length, logBefore, 'recall does not read original evidence')
  const queryRequests = server.requests.slice(seededRequests)
  assert.equal(queryRequests.length, 1, 'one local query embedding request')
  assert(queryRequests[0].input[0].includes('发热设备'))
  assert(server.requests.every(request => !JSON.stringify(request.input).includes('unique-visible-marker')))
  h.session.header = { cwd }

  // Global off: no keyword or semantic recall and no embedding request.
  h.reopen(true, { autoRecall: false })
  const beforeOff = server.requests.length
  assert.equal((await h.step('上次那个发热设备读数异常怎么处理', { turn: 2, id: 'semantic-off' })).messages.length, 1)
  assert.equal(server.requests.length, beforeOff, 'autoRecall off does not start embedding')

  // Global off with workspace override on and silent: semantic recall works and marks silence.
  h.reopen(true, { autoRecall: false, workspaceOverrides: { [cwd]: { autoRecall: true, recallSilent: true } } })
  const silent = await h.step('上次那个发热设备读数异常怎么处理', { turn: 3, id: 'semantic-workspace-silent' })
  assert.equal(silent.messages.length, 2)
  assert.equal(silent.messages[1].source.recall.silent, true)
  assert.equal(silent.messages[1].source.recall.collapsed, true)
  assert(silent.messages[1].source.recall.clues.some(clue => clue.id === sensor))
  assert.equal(server.requests.length, beforeOff + 1)

  // Global on with workspace override off: no injection or embedding request for that workspace.
  h.reopen(true, { autoRecall: true, workspaceOverrides: { [cwd]: { autoRecall: false } } })
  const beforeWorkspaceOff = server.requests.length
  assert.equal((await h.step('上次那个发热设备读数异常怎么处理', { turn: 4, id: 'semantic-workspace-off' })).messages.length, 1)
  assert.equal(server.requests.length, beforeWorkspaceOff, 'workspace autoRecall off skips embedding')

  // Compression disabled while recall stays on: semantic clues still arrive.
  h.reopen(true, { enabled: false, autoRecall: true, workspaceOverrides: { [cwd]: { enabled: false, autoRecall: true } } })
  const recallOnly = await h.step('上次那个发热设备读数异常怎么处理', { turn: 5, id: 'semantic-compression-off' })
  assert.equal(recallOnly.messages.length, 2)
  assert(recallOnly.messages[1].source.recall.clues.some(clue => clue.id === sensor))
  assert.equal(server.requests.length, beforeWorkspaceOff + 1)
})

test('disposing the plugin during recall aborts semantic work without late injection', async t => {
  const server = await startToggleEmbeddingServer(t, text => /温度|发热|传感器|读数/.test(text) ? [1, 0, 0, 0] : [0, 0, 0, 1])
  server.setOnline(true)
  const h = recallHarness(t, {
    recallTimeoutMs: 500, embeddingBaseUrl: server.url, embeddingModel: 'embed-test',
  })
  await h.card('sensor', '温度传感器校准记录确认基线稳定可靠。', '温度传感器校准')
  await waitFor(() => embeddingMapCount(h.snapshotPath, h.session.id) === 1)
  server.setDelay(200)
  const before = server.requests.length
  const pending = h.step('上次那个发热设备读数异常怎么处理', { turn: 1, id: 'semantic-dispose' })
  await waitFor(() => server.requests.length === before + 1)
  h.reopen(true)
  const result = await pending
  assert.equal(result.messages.length, 1, 'disposed recall injects nothing')
  await new Promise(resolve => setTimeout(resolve, 280))
  assert.equal(result.messages.length, 1)
  assert.equal(server.requests.length, before + 1, 'no retry after dispose')
})

function recallHealthRows(snapshotPath, sessionId) {
  const raw = new DatabaseSync(snapshotPath)
  try {
    return raw.prepare('SELECT provider, failures, cooldown_until FROM recall_health WHERE session_id = ? ORDER BY provider').all(sessionId)
  } finally { raw.close() }
}

test('auto recall discards a synchronous provider return after its monotonic deadline', async t => {
  const h = recallHarness(t, {
    recallTimeoutMs: 25, recallMaxResults: 3, recallTokenBudget: 200,
    embeddingBaseUrl: 'http://127.0.0.1:59993/v1', embeddingModel: 'embed-test',
    recallCooldownMs: 5000, recallFailureThreshold: 2,
  })
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  const vectorFor = text => /温度|发热|传感器|读数/.test(text) ? [1, 0, 0, 0] : [0, 0, 1, 0]
  let blockQuery = false
  let blockedMs = 0
  globalThis.fetch = async (_url, options = {}) => {
    const body = JSON.parse(options.body)
    if (blockQuery && body.input[0].includes('发热设备')) {
      const started = performance.now()
      while (performance.now() - started < 70) { /* synchronously block past the recall deadline */ }
      blockedMs = performance.now() - started
    }
    return new Response(JSON.stringify({ data: [{ embedding: vectorFor(body.input[0]) }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  await h.card('sync-sensor', '温度传感器校准记录确认基线稳定可靠。', '温度传感器校准')
  await waitFor(() => embeddingMapCount(h.snapshotPath, h.session.id) === 1)
  blockQuery = true
  const started = performance.now()
  const result = await h.step('上次那个发热设备读数异常怎么处理', { turn: 1, id: 'sync-timeout' })
  const elapsedMs = performance.now() - started
  assert.equal(result.messages.length, 1, 'expired synchronous semantic result is not injected')
  assert(blockedMs >= 60, 'provider synchronously crossed the 25ms budget: ' + blockedMs)
  assert(elapsedMs >= blockedMs, 'end-to-end step time includes synchronous provider work: ' + elapsedMs)
  const rows = recallHealthRows(h.snapshotPath, h.session.id)
  const semantic = rows.find(row => row.provider.startsWith('semantic:'))
  assert(semantic, 'semantic source health is recorded')
  assert.equal(Number(semantic.failures), 1)
  assert.equal(Number(semantic.cooldown_until), 0)
  const keyword = rows.find(row => row.provider === 'keyword')
  assert.equal(Number(keyword.failures), 0, 'keyword provider completed before the deadline')
})

test('auto recall keeps a pre-deadline result while discarding a later synchronous return', async t => {
  const h = recallHarness(t, {
    recallTimeoutMs: 35, recallMaxResults: 3, recallTokenBudget: 320,
    embeddingBaseUrl: 'http://127.0.0.1:59994/v1', embeddingModel: 'embed-test',
    recallCooldownMs: 5000, recallFailureThreshold: 2,
  })
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  let blockQuery = false
  let blockedMs = 0
  globalThis.fetch = async (_url, options = {}) => {
    const body = JSON.parse(options.body)
    const text = body.input[0]
    if (blockQuery && text.includes('发热')) {
      const started = performance.now()
      while (performance.now() - started < 85) { /* synchronously block past the recall deadline */ }
      blockedMs = performance.now() - started
    }
    const embedding = /heat|发热/.test(text) ? [1, 0, 0, 0] : [0, 0, 1, 0]
    return new Response(JSON.stringify({ data: [{ embedding }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  const keywordCard = await h.card('sync-keyword', '温度传感器校准记录确认基线稳定可靠。', '温度传感器校准')
  const heatCard = await h.card('sync-heat', 'heat incident review complete.', 'heat incident')
  await waitFor(() => embeddingMapCount(h.snapshotPath, h.session.id) === 2)
  blockQuery = true
  const started = performance.now()
  const result = await h.step('温度传感器校准发热', { turn: 1, id: 'sync-partial' })
  const elapsedMs = performance.now() - started
  assert(blockedMs >= 75, 'semantic provider synchronously crossed the 35ms budget: ' + blockedMs)
  assert(elapsedMs >= blockedMs, 'end-to-end step includes the synchronous block: ' + elapsedMs)
  assert.equal(result.messages.length, 2)
  const clues = result.messages[1].source.recall.clues
  assert(clues.some(clue => clue.id === keywordCard), 'pre-deadline keyword clue is preserved')
  assert(!clues.some(clue => clue.id === heatCard), 'post-deadline semantic clue is discarded')
  assert(!result.messages[1].content[0].text.includes(heatCard))
  const rows = recallHealthRows(h.snapshotPath, h.session.id)
  assert.equal(Number(rows.find(row => row.provider === 'keyword').failures), 0)
  assert.equal(Number(rows.find(row => row.provider.startsWith('semantic:')).failures), 1)
})

test('auto recall bounds keyword and vector candidates without repairing or rebuilding indexes', async t => {
  const h = recallHarness(t, {
    recallTimeoutMs: 250, recallMaxResults: 3, recallTokenBudget: 320,
    embeddingBaseUrl: 'http://127.0.0.1:59995/v1', embeddingModel: 'embed-test',
  })
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  globalThis.fetch = async (_url, options = {}) => {
    const body = JSON.parse(options.body)
    const embedding = /温度|发热/.test(body.input[0]) ? [1, 0, 0] : [0, 1, 0]
    return new Response(JSON.stringify({ data: [{ embedding }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  const sensor = await h.card('limit-sensor', '温度传感器校准记录确认基线稳定可靠。', '温度传感器校准')
  const heat = await h.card('limit-heat', '发热设备维护记录确认流程可靠。', '发热设备维护')
  await waitFor(() => embeddingMapCount(h.snapshotPath, h.session.id) === 2)
  const originalPrepare = DatabaseSync.prototype.prepare
  const traced = []
  DatabaseSync.prototype.prepare = function (sql) {
    const statement = originalPrepare.call(this, sql)
    return new Proxy(statement, {
      get(target, property) {
        if ((property === 'all' || property === 'get') && !/^PRAGMA\b/i.test(String(sql).trim())) {
          return (...args) => {
            const result = target[property](...args)
            traced.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), args, rows: Array.isArray(result) ? result.length : (result === undefined ? 0 : 1) })
            return result
          }
        }
        const value = target[property]
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }
  let result
  try { result = await h.step('温度传感器校准发热设备', { turn: 1, id: 'bounded' }) } finally { DatabaseSync.prototype.prepare = originalPrepare }
  assert.equal(result.messages.length, 2)
  assert(result.messages[1].source.recall.clues.some(clue => clue.id === sensor))
  const fts = traced.find(query => /FROM card_fts/.test(query.sql) && query.sql.includes('LIMIT ?'))
  assert(fts, 'automatic FTS query uses a bound candidate limit')
  assert.equal(fts.args[2], 24)
  assert(fts.rows <= 24)
  const vector = traced.find(query => /FROM card_vectors/.test(query.sql) && query.sql.includes('k = ?'))
  assert(vector, 'automatic vector query uses bounded k')
  assert.equal(vector.args[1], 16, 'automatic k is bounded instead of using the 4096 full-search cap')
  assert(vector.rows <= 16)
  assert.equal(traced.some(query => /DROP TABLE|CREATE VIRTUAL TABLE|DELETE FROM card_vectors/i.test(query.sql)), false,
    'automatic recall does not repair, reset or rebuild indexes')
  const raw = new DatabaseSync(h.snapshotPath)
  try {
    assert.equal(Number(raw.prepare("SELECT COUNT(*) AS count FROM card_index WHERE session_id = ? AND id = ?").get(h.session.id, sensor).count), 1)
    assert.equal(Number(raw.prepare("SELECT COUNT(*) AS count FROM card_index WHERE session_id = ? AND id = ?").get(h.session.id, heat).count), 1)
  } finally { raw.close() }
})

test('auto recall cools down a failing keyword source without repairing its index', async t => {
  const h = recallHarness(t, {
    recallTimeoutMs: 160, recallCooldownMs: 5000, recallFailureThreshold: 2,
    embeddingBaseUrl: 'http://127.0.0.1:59996/v1', embeddingModel: 'embed-test',
  })
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  globalThis.fetch = async (_url, options = {}) => {
    const body = JSON.parse(options.body)
    const embedding = /温度|发热/.test(body.input[0]) ? [1, 0, 0, 0] : [0, 0, 1, 0]
    return new Response(JSON.stringify({ data: [{ embedding }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  const id = await h.card('broken-fts', '温度传感器校准记录确认基线稳定可靠。', '温度传感器校准')
  await waitFor(() => embeddingMapCount(h.snapshotPath, h.session.id) === 1)
  const raw = new DatabaseSync(h.snapshotPath)
  try { raw.exec('DROP TABLE card_fts') } finally { raw.close() }
  const first = await h.step('温度传感器校准', { turn: 1, id: 'keyword-fail-1' })
  assert.equal(first.messages.length, 2)
  assert(first.messages[1].source.recall.clues.some(clue => clue.id === id))
  let rows = recallHealthRows(h.snapshotPath, h.session.id)
  let keyword = rows.find(row => row.provider === 'keyword')
  assert.equal(Number(keyword.failures), 1)
  assert.equal(Number(keyword.cooldown_until), 0)
  const second = await h.step('温度传感器校准', { turn: 2, id: 'keyword-fail-2' })
  assert.equal(second.messages.length, 1)
  rows = recallHealthRows(h.snapshotPath, h.session.id)
  keyword = rows.find(row => row.provider === 'keyword')
  assert.equal(Number(keyword.failures), 2)
  assert(Number(keyword.cooldown_until) > Date.now())
  const originalPrepare = DatabaseSync.prototype.prepare
  const traced = []
  DatabaseSync.prototype.prepare = function (sql) {
    traced.push(String(sql))
    return originalPrepare.call(this, sql)
  }
  let third
  try { third = await h.step('温度传感器校准', { turn: 4, id: 'keyword-fail-3' }) } finally { DatabaseSync.prototype.prepare = originalPrepare }
  assert.equal(third.messages.length, 2, 'semantic source still works while keyword is cooling down')
  assert.equal(traced.some(sql => /card_fts/i.test(sql)), false, 'cooling keyword source is not queried')
  const rawAfter = new DatabaseSync(h.snapshotPath)
  try {
    assert.equal(rawAfter.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'card_fts'").get(), undefined,
      'automatic recall does not rebuild the missing FTS table')
    assert.equal(Number(rawAfter.prepare('SELECT COUNT(*) AS count FROM card_index').get().count), 1)
  } finally { rawAfter.close() }
})

test('auto recall records a semantic space mismatch as a source fault without resetting or rebuilding vectors', async t => {
  const h = recallHarness(t, {
    recallTimeoutMs: 160, recallCooldownMs: 5000, recallFailureThreshold: 2,
    embeddingBaseUrl: 'http://127.0.0.1:59997/v1', embeddingModel: 'embed-test',
  })
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  let dims = 3
  const requests = []
  globalThis.fetch = async (_url, options = {}) => {
    const body = JSON.parse(options.body)
    requests.push(body)
    const zero = Array.from({ length: dims }, () => 0)
    const vector = /温度|发热/.test(body.input[0]) ? [1, ...zero.slice(1)] : [0, 1, ...zero.slice(2)]
    return new Response(JSON.stringify({ data: [{ embedding: vector }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  const id = await h.card('dim-card', '温度传感器校准记录确认基线稳定可靠。', '温度传感器校准')
  await waitFor(() => embeddingMapCount(h.snapshotPath, h.session.id) === 1)
  const embeddedRequests = requests.length
  dims = 2
  const result = await h.step('温度传感器校准', { turn: 1, id: 'dim-mismatch' })
  assert.equal(result.messages.length, 2, 'keyword clue is still delivered')
  assert(result.messages[1].source.recall.clues.some(clue => clue.id === id))
  assert.equal(requests.length, embeddedRequests + 1, 'only the query was embedded; no card rebuild was scheduled')
  const raw = vectorDatabase(h.snapshotPath)
  try {
    assert.equal(raw.prepare("SELECT value FROM vector_meta WHERE key = 'model'").get().value, 'embed-test')
    assert.equal(raw.prepare("SELECT value FROM vector_meta WHERE key = 'dims'").get().value, '3')
    const mapped = raw.prepare('SELECT model, dims FROM card_embedding_map WHERE session_id = ?').all(h.session.id)
    assert.equal(mapped.length, 1)
    assert.equal(mapped[0].model, 'embed-test')
    assert.equal(Number(mapped[0].dims), 3)
    assert.equal(Number(raw.prepare('SELECT COUNT(*) AS count FROM card_vectors').get().count), 1)
  } finally { raw.close() }
  const rows = recallHealthRows(h.snapshotPath, h.session.id)
  assert.equal(Number(rows.find(row => row.provider === 'keyword').failures), 0)
  const semantic = rows.find(row => row.provider.startsWith('semantic:'))
  assert.equal(Number(semantic.failures), 1)
  assert.equal(Number(semantic.cooldown_until), 0)
})

test('Sidebar reflects evidence cleanup, card deletion and released snapshots without substituting sources', async t => {
  const { session, stage, seen, evidence, cards, storage, snapshotPath } = fixture(t)
  session.deriveEventMessage = event => ({ ...event.data.message, content: [{ type: 'text', text: 'saved display snapshot for cleanup\n' + 'original output '.repeat(40) }] })
  seen()
  const { id } = await stage({ title: '可清理卡片', conclusion: 'Cleanup reflects immediately.' })
  const before = await evidence('?sessionId=' + encodeURIComponent(session.id) + '&id=' + encodeURIComponent(id))
  assert.equal(before.status, 200)
  assert.equal(before.body.origin, 'display-snapshot')
  const surface = [...session.surface.nodes]
  const released = await storage('DELETE', '?sessionId=' + encodeURIComponent(session.id) + '&scope=evidence', { 'x-context-staging-confirm': 'delete-evidence' })
  assert.equal(released.status, 200)
  const missing = await evidence('?sessionId=' + encodeURIComponent(session.id) + '&id=' + encodeURIComponent(id))
  assert.equal(missing.status, 410)
  assert.equal(missing.body.error, 'snapshot-missing')
  assert.equal((await cards('?sessionId=' + encodeURIComponent(session.id))).body.cards.length, 1)
  const deleted = await storage('DELETE', '?sessionId=' + encodeURIComponent(session.id) + '&scope=card&cardId=' + encodeURIComponent(id), { 'x-context-staging-confirm': 'delete-card' })
  assert.equal(deleted.status, 200)
  const gone = await evidence('?sessionId=' + encodeURIComponent(session.id) + '&id=' + encodeURIComponent(id))
  assert.equal(gone.status, 404)
  assert.equal(gone.body.error, 'card-missing')
  assert.deepEqual((await cards('?sessionId=' + encodeURIComponent(session.id))).body.cards, [])
  assert.deepEqual(session.surface.nodes, surface)
  assert.ok(snapshotPath)
})

test('Sidebar evidence and search isolate identical card IDs across sessions', async t => {
  const { session, stage, seen, evidence, cards, snapshotPath } = fixture(t)
  session.deriveEventMessage = event => ({ ...event.data.message, content: [{ type: 'text', text: 'session-one private display snapshot\n' + 'original output '.repeat(40) }] })
  seen()
  const { id } = await stage({ title: '本次会话卡片', task: 'isolated', conclusion: 'Session one private conclusion.' })
  const own = await evidence('?sessionId=' + encodeURIComponent(session.id) + '&id=' + encodeURIComponent(id))
  assert.equal(own.status, 200)
  assert.equal(own.body.origin, 'display-snapshot')
  const db = new DatabaseSync(snapshotPath)
  try {
    db.prepare('INSERT INTO snapshots (session_id, id, source_seq, content, card, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('session-two', id, 17, JSON.stringify({ output: [{ type: 'text', text: 'session-two-private-output' }], title: 'Second session card', conclusion: 'Session two private conclusion.' }), 'Context staging card ' + id + '\nSession two private conclusion.', Date.now())
  } finally { db.close() }
  const other = await evidence('?sessionId=session-two&id=' + encodeURIComponent(id))
  assert.equal(other.status, 200)
  assert.equal(other.body.origin, 'display-snapshot')
  assert.match(other.body.text, /session-two-private-output/)
  assert.doesNotMatch(other.body.text, /original output|unique-visible-marker/)
  const mine = await evidence('?sessionId=' + encodeURIComponent(session.id) + '&id=' + encodeURIComponent(id))
  assert.equal(mine.status, 200)
  assert.doesNotMatch(mine.body.text, /session-two-private-output/)
  const foreign = await evidence('?sessionId=session-three&id=' + encodeURIComponent(id))
  assert.equal(foreign.status, 404)
  assert.equal(foreign.body.error, 'card-missing')
  const searchOther = await cards('?sessionId=session-two')
  assert.equal(searchOther.status, 200)
  assert.equal(searchOther.body.cards.length, 1)
  assert.equal(searchOther.body.cards[0].conclusion, 'Session two private conclusion.')
  assert.doesNotMatch(JSON.stringify(searchOther.body), /Session one private conclusion/)
  const searchMine = await cards('?sessionId=' + encodeURIComponent(session.id))
  assert.equal(searchMine.body.cards.length, 1)
  assert.doesNotMatch(JSON.stringify(searchMine.body), /Session two private conclusion/)
})
