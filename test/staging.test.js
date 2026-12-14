import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { createRequire } from 'node:module'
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
  }, { enabled: false })
  assert.deepEqual(registered, ['context_staging_stage', 'context_staging_phase', 'context_staging_read'])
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
    seq: 22,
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
  const read = (id, owner = session) => tools.get('context_staging_read').execute(
    { id }, { agent: { session: owner } },
  )
  function seen() {
    observe(event)
    observe({ seq: 18, type: 'assistant/message', data: { turn: 2, step: 1 } })
  }
  function reopen() {
    for (const dispose of disposers.splice(0).reverse()) dispose?.()
    tools.clear()
    listeners.clear()
    apply(ctx, { ...options, enabled: false })
  }
  const phase = args => tools.get('context_staging_phase').execute(args, {
    agent: { session }, signal: new AbortController().signal,
  })
  const preStep = (next = async () => ({ kind: 'enter', messages: [] })) =>
    (listeners.get('agent/pre-step') ?? ((_payload, proceed) => proceed()))({
      agent: { session }, signal: new AbortController().signal, modelSelection: { provider: 'local', model: 'fixture' },
    }, next)
  return { session, stage, read, seen, observe, event, reopen, phase, preStep, services, meter: ctx.tokenMeter }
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

function batchPhase(harness, name, netTokens) {
  const { call, result, phase } = harness
  const startSeq = call(name)
  const conclusion = `Checked ${name}.`
  // The fixture meter counts serialized block characters. Include call and card overhead.
  const endSeq = result(startSeq, name, false, [{ type: 'text', text: 'x'.repeat(netTokens + 45 - name.length) }])
  call('submit')
  return { startSeq, endSeq, submit: () => phase({ action: 'submit', startSeq, endSeq, conclusion, retainSeqs: [] }) }
}

test('phase batching accumulates to the default minimum and gives independent tasks separate cards', async t => {
  const harness = phaseFixture(t, {}, 20_000)
  const { session, read } = harness
  const first = batchPhase(harness, 'alpha', 1999)
  const waiting = await first.submit()
  assert.equal(waiting.status, 'registered')
  assert.equal(waiting.threshold, 2000)
  assert.equal(waiting.estimatedSaved, 1999)
  assert(session.surface.nodes.includes(first.endSeq))
  const duplicate = await first.submit()
  assert.equal(duplicate.status, 'skipped')
  assert(session.surface.nodes.includes(first.endSeq))
  const second = batchPhase(harness, 'bravo', 1)
  const receipt = await second.submit()
  assert.equal(receipt.status, 'committed')
  assert.equal(receipt.estimatedSaved, 2000)
  assert.equal(receipt.committed.length, 2)
  const [a, b] = receipt.committed
  assert.notEqual(a.id, b.id)
  assert.match(JSON.stringify(await read(a.id)), /CODE-alpha/)
  assert.doesNotMatch(JSON.stringify(await read(a.id)), /CODE-bravo/)
  assert.match(JSON.stringify(await read(b.id)), /CODE-bravo/)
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
  const { preStep, pressure, read, log, session } = harness
  const first = batchPhase(harness, 'alpha', 1000)
  assert.equal((await first.submit()).status, 'registered')
  await preStep()
  assert(session.surface.nodes.includes(first.endSeq))
  pressure(560)
  await preStep()
  const [card] = log.filter(event => event.data.source?.kind === 'context-staging')
  assert(card, 'crossing 560 tokens should stage the confirmed phase')
  assert(!session.surface.nodes.includes(first.endSeq))
  assert.match(JSON.stringify(await read(card.data.id.match(/^cs-[a-f0-9-]{36}/)[0])), /CODE-alpha/)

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
