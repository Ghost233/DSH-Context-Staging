import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'

const config = { storageMode: 'files', finalAnswerTools: ['fixture'], enabled: true, autoStage: true }
const displayed = [
  { type: 'text', text: `first block\r\n${'visible text '.repeat(80)}🌱  \r\n` },
  { type: 'text', text: '第二块   \n' },
]

async function fixture(t, { projected = false } = {}) {
  const root = await mkdtemp(join(import.meta.dirname, '.acceptance-session-files-fixture-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let databaseResolutions = 0
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (['node:sqlite', 'sqlite-vec'].includes(specifier)) {
      databaseResolutions++
      throw new Error('Plugin databases unavailable')
    }
    return next(specifier, context)
  } })
  t.after(() => { hooks.deregister(); assert.equal(databaseResolutions, 0) })
  const { apply } = await import('../index.js')
  const options = { ...config, evidenceDir: join(root, 'cards'), snapshotPath: join(root, 'old.sqlite') }
  const ranges = []
  const result = { role: 'tool', source: { callId: 'fixture-call' }, content: displayed, isError: false }
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: {
      role: 'assistant', content: [{ type: 'tool-call', id: 'fixture-call', name: 'fixture' }],
    } } },
    { seq: 3, type: 'tool/result', surfaceOp: 'append', data: { turn: 1, step: 1, message: result } },
    { seq: 4, type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 2,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Complete.' }] },
      stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }],
    } },
  ]
  function mount(previous, overrides = {}) {
    const listeners = new Map()
    const tools = new Map()
    const warnings = []
    const id = 'fixture-session'
    const session = {
      id,
      seq: previous?.seq ?? 0,
      surface: previous ? structuredClone(previous.surface) : { contentGeneration: 0, nodes: [] },
      async readEvents(start, end) {
        ranges.push([start, end])
        assert.deepEqual([start, end], [3, 4], 'History reads must address only the original result event')
        if (this.missingSource) return []
        if (!projected) return [events[2]]
        return [{ ...events[2], data: { ...events[2].data, message: { ...result,
          content: [{ type: 'text', text: 'This text was never part of the host display.' }],
        } } }]
      },
      deriveEventMessage: event => event.data.message,
      append(batch) {
        const [type, data, options] = batch[1]
        assert.equal(type, 'tool/result')
        assert.deepEqual(options, { surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 }, sourceEventSeqs: [3] })
        const published = batch.map(([type, data, options], index) => ({ type, data, ...options, seq: this.seq + index }))
        this.surface.nodes = [2, published.at(-1).seq, 4]
        this.seq += batch.length
        this.surface.contentGeneration++
        this.replacement = data.message
        return published
      },
    }
    const ctx = {
      effect(fn) { fn() },
      logger: { warn(...args) { warnings.push(args) } },
      on(name, listener) { listeners.set(name, listener) },
      tools: { register(tool) { tools.set(tool.name, tool) } },
      sessions: { get: () => session, flush: async () => true },
      tokenMeter: { estimateMessage: message => JSON.stringify(message.content).length },
    }
    apply(ctx, { ...options, ...overrides })
    listeners.get('session/created')?.(session)
    const agent = { session, inbox: { nextStep: [], nextTurn: [] } }
    const controller = new AbortController()
    const { signal } = controller
    return {
      session, tools, warnings, stop: () => controller.abort(),
      async publish() {
        for (const event of events) {
          session.seq = event.seq + 1
          if (event.surfaceOp) { session.surface.nodes.push(event.seq); session.surface.contentGeneration++ }
          listeners.get('session/event')(session, event)
        }
        await listeners.get('agent/turn-stopping')({ agent, signal, turn: 1 })
        return session.replacement?.content[0].text.match(/context_staging_read (cs-file-[a-f0-9-]+) 1\/1/)?.[1]
      },
      read(id) { return tools.get('context_staging_read').execute({ id, part: 1 }, { agent, signal }) },
    }
  }
  return { mount, ranges, root }
}

test('file mode opens without plugin SQLite and resolves only the addressed session event', async t => {
  const { mount, ranges } = await fixture(t)
  const first = mount()
  assert.deepEqual([...first.tools.keys()], ['context_staging_read'])
  const id = await first.publish()
  assert(id)
  assert.deepEqual(first.warnings, [], 'Successful replacement should verify against the host append receipt')
  const beforeReopen = ranges.length
  assert(beforeReopen > 0)
  const reopened = mount(first.session, { enabled: false })
  assert.equal(ranges.length, beforeReopen, 'Mount and reopen must not query history')
  assert.deepEqual(await reopened.read(id), displayed)
  assert.deepEqual(ranges.slice(beforeReopen), [[3, 4]])
  reopened.session.missingSource = true
  await assert.rejects(() => reopened.read(id), /missing|unavailable|could not|cannot/i)
})

test('when the host original cannot prove the exact display, files retain only the authorized blocks', async t => {
  const { mount, ranges } = await fixture(t, { projected: true })
  const first = mount()
  const id = await first.publish()
  assert(id)
  const reopened = mount(first.session)
  reopened.session.missingSource = true
  const checked = ranges.length
  assert.deepEqual(await reopened.read(id), displayed)
  assert.equal(ranges.length, checked)
})

test('a stop while verifying the source preserves the original result', async t => {
  const { mount } = await fixture(t)
  const first = mount()
  const readEvents = first.session.readEvents.bind(first.session)
  first.session.readEvents = async (...args) => {
    const events = await readEvents(...args)
    first.stop()
    return events
  }
  assert.equal(await first.publish(), undefined)
  assert.deepEqual(first.session.surface.nodes, [2, 3, 4])
})

test('a saved reference whose source disappears before replacement preserves the original result', async t => {
  const { mount, ranges } = await fixture(t)
  const first = mount()
  const readEvents = first.session.readEvents.bind(first.session)
  first.session.readEvents = (...args) => {
    first.session.missingSource = ranges.length > 0
    return readEvents(...args)
  }
  assert.equal(await first.publish(), undefined)
  assert.deepEqual(first.session.surface.nodes, [2, 3, 4])
})

test('a symlink in the evidence path cannot create files or directories in its target', async t => {
  const { mount, root } = await fixture(t)
  const destination = join(root, 'other-store')
  const alias = join(root, 'alias')
  await mkdir(destination)
  await symlink(destination, alias, 'dir')
  const first = mount(undefined, { evidenceDir: join(alias, 'nested') })
  assert.equal(await first.publish(), undefined)
  assert.deepEqual(await readdir(destination), [])
  assert.deepEqual(first.session.surface.nodes, [2, 3, 4])
})

test('first save keeps the original if the evidence directory cannot be made durable', async t => {
  const { mount, root } = await fixture(t)
  const options = { evidenceDir: join(root, 'level-one', 'cards') }
  const parent = fs.statSync(root)
  const sync = fs.fsyncSync
  let failedSyncs = 0
  fs.fsyncSync = fd => {
    const current = fs.fstatSync(fd)
    if (current.dev === parent.dev && current.ino === parent.ino) {
      failedSyncs++
      throw new Error('Synthetic parent directory sync failure')
    }
    return sync(fd)
  }
  syncBuiltinESMExports()
  try {
    for (const attempt of [1, 2]) {
      const mounted = mount(undefined, options)
      assert.equal(await mounted.publish(), undefined)
      assert.equal(failedSyncs, attempt, 'Each save must make ancestor directory entries durable before replacement')
      assert.deepEqual(mounted.session.surface.nodes, [2, 3, 4])
    }
  } finally {
    fs.fsyncSync = sync
    syncBuiltinESMExports()
  }
  assert(await mount(undefined, options).publish())
})
