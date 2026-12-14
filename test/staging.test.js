import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../index.js'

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
    on(event, fn) { listeners.set(event, fn) },
    effect(fn) { disposers.push(fn()) },
    tokenMeter: { estimateMessage: message => JSON.stringify(message.content).length },
  }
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
  return { session, stage, read, seen, observe, event, reopen }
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
