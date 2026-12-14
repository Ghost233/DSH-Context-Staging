import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'node:http'
import { once } from 'node:events'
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
  const root = mkdtempSync(join(import.meta.dirname, '.staging-'))
  const ctx = {
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    get: name => services[name],
    on(event, fn) { listeners.set(event, fn) },
    effect(fn) { disposers.push(fn()) },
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
  const read = (id, owner = session, selection) => tools.get('context_staging_read').execute(
    { id, selection }, { agent: { session: owner } },
  )
  function seen() {
    observe(event)
    observe({ seq: 18, type: 'assistant/message', data: { turn: 2, step: 1 } })
  }
  function reopen(enabled = false, patch = {}) {
    Object.assign(options, patch)
    for (const dispose of disposers.splice(0).reverse()) dispose?.()
    tools.clear()
    listeners.clear()
    apply(ctx, { ...options, enabled })
  }
  const phase = args => tools.get('context_staging_phase').execute(args, {
    agent: { session }, signal: new AbortController().signal,
  })
  const preStep = (next = async () => ({ kind: 'enter', messages: [] }), modelSelection = { provider: 'local', model: 'fixture' }) =>
    (listeners.get('agent/pre-step') ?? ((_payload, proceed) => proceed()))({
      agent: { session }, signal: new AbortController().signal, modelSelection,
    }, next)
  const merge = args => tools.get('context_staging_merge').execute(args, {
    agent: { session }, signal: new AbortController().signal,
  })
  const review = (args, owner = session) => tools.get('context_staging_review').execute(args, {
    agent: { session: owner }, signal: new AbortController().signal,
  })
  const readCard = id => tools.get('context_staging_read').execute({ id, view: 'card' }, { agent: { session } })
  const search = (args = {}, owner = session) => tools.get('context_staging_search').execute(args, {
    agent: { session: owner }, signal: new AbortController().signal,
  })
  const backfill = (args = {}, owner = session) => tools.get('context_staging_backfill').execute(args, {
    agent: { session: owner }, signal: new AbortController().signal,
  })
  return { session, stage, read, readCard, review, search, backfill, seen, observe, event, reopen, phase, merge, preStep, services, meter: ctx.tokenMeter, snapshotPath: options.snapshotPath }
}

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

async function unusedLocalUrl(t) {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return `http://127.0.0.1:${port}/v1`
}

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
  const { stage, read, readCard, search, seen, reopen, snapshotPath } = fixture(t)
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
  const missingIndex = new DatabaseSync(snapshotPath)
  missingIndex.exec('DROP TABLE card_index')
  missingIndex.close()
  assert.deepEqual(await read(id), original)
  const afterDrop = await search({ query: '中文卡片' })
  assert.equal(afterDrop.results[0].id, id)
})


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
  raw.prepare(`INSERT INTO card_index (session_id, id, created_at, kind, source, source_seq, task, title, conclusion, carry, search_text, refs, corrects)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'session-two', 'cs-other-session', Date.now(), 'stage', 'tool', 999, '会话二任务', '会话二压力记录。',
    '会话二压力记录。', '[]', '会话二任务 会话二压力记录。', '[]', null,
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
  rawSeed.prepare(`INSERT INTO card_index (session_id, id, created_at, kind, source, source_seq, task, title, conclusion, carry, search_text, refs, corrects)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'session-two', 'cs-other-session', Date.now(), 'stage', 'tool', 999, '会话二任务', '会话二专属压力。',
    '会话二专属压力。', '[]', '会话二任务 会话二专属压力。', '[]', null,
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
