import assert from 'node:assert/strict'
import { mkdtempSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../index.js'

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
  assert.deepEqual(registered, ['context_staging_stage', 'context_staging_phase', 'context_staging_merge', 'context_staging_read'])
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
  const ctx = {
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    get: name => services[name],
    on(event, fn) { listeners.set(event, fn) },
    effect(fn) { disposers.push(fn()) },
    inject(names, fn) { if (names.every(name => this[name])) fn(this) },
    sessions: { get: id => id === session.id ? session : undefined },
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
    tokenMeter: { estimateMessage: message => JSON.stringify(message.content).length },
  }
  const services = {}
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
    surface: { nodes: [event.seq] },
    async readEvents() { return [event] },
    deriveEventMessage: value => value.data.message,
    append(inputs) {
      assert.equal(inputs[1][0], 'tool/result')
      assert.deepEqual(inputs[1][2], { surfaceOp: { op: 'replace', startSeq: 17, endSeq: 17 }, sourceEventSeqs: [17] })
      this.surface.nodes = [21]
      listeners.get('session/event')(this, { seq: 21, type: 'tool/result', ...inputs[1][2], data: inputs[1][1] })
    },
  }
  const observe = value => listeners.get('session/event')(session, value)
  const stage = (args = {}, owner = session) => tools.get('context_staging_stage').execute(
    { conclusion: 'The fixture confirms the expected shape.', ...args },
    { agent: { session: owner }, signal: new AbortController().signal },
  )
  const read = (id, owner = session, selection, view) => tools.get('context_staging_read').execute(
    { id, selection, view }, { agent: { session: owner } },
  )
  function seen() {
    observe(event)
    observe({ seq: 18, type: 'assistant/message', data: { turn: 2, step: 1 } })
  }
  function reopen(enabled = false) {
    for (const dispose of disposers.splice(0).reverse()) dispose?.()
    tools.clear()
    listeners.clear()
    apply(ctx, { ...options, enabled })
  }
  const phase = args => tools.get('context_staging_phase').execute(args, {
    agent: { session }, signal: new AbortController().signal,
  })
  const preStep = (next = async () => ({ kind: 'enter', messages: [] })) =>
    (listeners.get('agent/pre-step') ?? ((_payload, proceed) => proceed()))({
      agent: { session }, signal: new AbortController().signal, modelSelection: { provider: 'local', model: 'fixture' },
    }, next)
  const merge = args => tools.get('context_staging_merge').execute(args, {
    agent: { session }, signal: new AbortController().signal,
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
  return { session, stage, read, seen, observe, event, reopen, phase, merge, preStep, services, storage, cards, evidence, listeners, meter: ctx.tokenMeter, snapshotPath: options.snapshotPath }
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
  assert.equal(row.indexBytes, 0)
  assert.equal(row.vectorBytes, 0)
  assert.ok(row.cardBytes > 0 && row.cardBytes < Buffer.byteLength(JSON.stringify(original)))
  assert.equal(report.body.totalBytes, row.cardBytes)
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
  previous.close()
  const expected = { sessionId: session.id, cardBytes: 9, snapshotBytes: Buffer.byteLength(legacy), indexBytes: 0, vectorBytes: 0 }
  assert.deepEqual((await storage()).body, { totalBytes: expected.cardBytes + expected.snapshotBytes, sessions: [expected] })
  reopen()
  assert.deepEqual((await storage()).body.sessions, [expected])
  assert.deepEqual(await read('legacy'), JSON.parse(legacy))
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

function phaseFixture(t, config = { batchMinTokens: 1, batchMaxTokens: 1 }, contextWindow = 40_000) {
  const base = fixture(t, config)
  const { session, observe } = base
  session.requestContext = () => ({ contextWindow })
  const log = []
  session.seq = 0
  session.surface.nodes = []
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
  assert.equal(before.totalBytes - after.totalBytes, owner.cardBytes + owner.snapshotBytes)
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
  assert.match((await phase(args)).reason, /session rejected/i)
  assert.deepEqual(session.surface.nodes, originalSurface)
  session.append = originalAppend
  const receipt = await phase(args)
  assert.equal(receipt.status, 'committed')
  assert.deepEqual(receipt.committed.map(item => item.startSeq), [first, second])
  assert.equal(new Set(receipt.committed.map(item => item.id)).size, 1)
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

function batchPhase(harness, name, netTokens) {
  const { call, result, phase } = harness
  const startSeq = call(name)
  const conclusion = `Checked ${name}.`
  // The fixture meter counts serialized block characters. Include call and card overhead.
  const endSeq = result(startSeq, name, false, [{ type: 'text', text: 'x'.repeat(netTokens + 45 - name.length) }])
  call('submit')
  return { startSeq, endSeq, submit: (options = {}) => phase({ ...options, action: 'submit', startSeq, endSeq, conclusion, retainSeqs: [] }) }
}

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
  const { call, result, phase, merge, log, session } = phaseFixture(t, {})
  const task = 'fixture investigation'
  function addRange(name, size) {
    const startSeq = call(name)
    const endSeq = result(startSeq, name, false, [{ type: 'text', text: `${name} retained line\n${'x'.repeat(size)}` }])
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

test('Sidebar evidence loads a requested line range of a display snapshot and labels official temporary full text', async t => {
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
  assert.equal(range.body.officialNotice, notice.trim())
  assert.doesNotMatch(range.body.text, /display line 1 marker|second displayed block/)
  const secondBlock = await evidence('?sessionId=' + encodeURIComponent(session.id) + '&id=' + encodeURIComponent(id) + '&block=2')
  assert.equal(secondBlock.status, 200)
  assert.equal(secondBlock.body.block, 2)
  assert.equal(secondBlock.body.totalBlocks, 2)
  assert.equal(secondBlock.body.text, 'second displayed block only\n')
  assert.equal(secondBlock.body.officialNotice, notice.trim())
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
