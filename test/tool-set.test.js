import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { hostCli, isolatedEnv, model, runCommand } from './ui-harness.js'

const names = suffixes => suffixes.map(name => 'context_staging_' + name)
const full = names(['stage', 'phase', 'merge', 'review', 'search', 'backfill', 'read'])
const minimal = names(['phase', 'search', 'read'])

function mount(config, t) {
  const tools = new Map()
  const routes = new Map()
  const listeners = new Map()
  let writes = 0
  apply({
    fiber: { entry: 'context-staging' },
    get: name => name === 'configEditor' ? { edit() { writes++ } } : undefined,
    tools: { register(tool) { tools.set(tool.name, tool) } },
    sessions: { flush: async () => true },
    tokenMeter: { estimateMessage: message => JSON.stringify(message.content).length },
    agents: {},
    webServer: { register(route) { routes.set(route.path, route) } },
    inject(names, setup) { if (names.every(name => this[name])) setup(this) },
    on(name, handler) { listeners.set(name, handler) },
    effect(setup) {
      const dispose = setup()
      if (dispose && t) t.after(dispose)
    },
  }, config)
  return { tools, listeners, registered: [...tools.keys()], writes: () => writes, async settings(method, body) {
    const route = routes.get('/api/context-staging/settings')
    assert.equal(route.auth, 'required')
    const result = {}
    await route.handler({ method, async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield JSON.stringify(body)
    } }, { writeHead(status) { result.status = status }, end(value) { result.body = JSON.parse(value) } })
    return result
  } }
}

test('the plugin mount fixes the tool list independently of workspace behavior overrides', () => {
  assert.deepEqual(mount({}).registered, full)
  assert.deepEqual(mount({ toolSet: 'full', enabled: false }).registered, full)
  assert.deepEqual(mount({ toolSet: 'minimal', workspaceOverrides: { '/fixture': { enabled: false } } }).registered, minimal)
  assert.throws(() => mount({ toolSet: 'invalid' }), /toolSet/)
  assert.throws(() => mount({ toolSet: null }), /toolSet/)
  assert.throws(() => mount({ workspaceOverrides: { '/fixture': { toolSet: 'minimal' } } }), /workspace override/)
})

test('the settings API reports the active tool set and rejects live or workspace changes', async () => {
  assert.equal((await mount({}).settings('GET')).body.toolSet, 'full')
  const app = mount({ toolSet: 'minimal' })
  assert.equal((await app.settings('GET')).body.toolSet, 'minimal')
  for (const scope of [{}, { workspace: '/fixture' }]) {
    const response = await app.settings('PUT', { ...scope, values: { toolSet: 'full' } })
    assert.deepEqual(response, { status: 400, body: { error: 'settings-invalid' } })
  }
  assert.equal(app.writes(), 0)
  assert.deepEqual(app.registered, minimal)
})

test('minimal tools commit a phase, find its card and restore original evidence', async t => {
  const root = await mkdtemp(join(import.meta.dirname, '.tool-set-session-'))
  const { tools, listeners } = mount({ toolSet: 'minimal', autoRecall: false,
    batchMinTokens: 1, batchMaxTokens: 1, snapshotPath: join(root, 'snapshots.sqlite') }, t)
  t.after(() => rm(root, { recursive: true, force: true }))
  const log = []
  const session = {
    id: 'synthetic-session', seq: 0, surface: { nodes: [], contentGeneration: 0 },
    requestContext: () => ({ contextWindow: 65_536 }),
    readEvents: async (start, end) => log.slice(start, end),
    deriveEventMessage: event => event.data.message ?? event.data,
    append: inputs => inputs.map(([type, data, meta]) => append(type, data, meta ?? {})),
  }
  function append(type, data, meta = { surfaceOp: 'append' }) {
    const event = { seq: session.seq++, type, data, ...meta }
    log.push(event)
    const { nodes } = session.surface
    if (meta.surfaceOp === 'append') nodes.push(event.seq)
    else if (meta.surfaceOp?.op === 'replace') {
      const first = nodes.indexOf(meta.surfaceOp.startSeq)
      const last = nodes.indexOf(meta.surfaceOp.endSeq)
      assert(first >= 0 && last >= first)
      nodes.splice(first, last - first + 1, event.seq)
      session.surface.contentGeneration++
    }
    listeners.get('session/event')(session, event)
    return event.seq
  }
  const execute = (name, args) => tools.get('context_staging_' + name).execute(args, {
    agent: { session }, signal: new AbortController().signal,
  })
  const original = 'exact synthetic tool evidence\n' + '  temperature reading 18.55\n'.repeat(110) + 'final checksum: 71b  '
  append('user/message', { role: 'user', content: [{ type: 'text', text: 'Check the sensor.' }] })
  assert.equal((await execute('phase', { action: 'mark' })).status, 'registered')
  const start = append('assistant/message', { turn: 1, step: 1, message: {
    role: 'assistant', content: [{ type: 'tool-call', id: 'source', name: 'run_code', arguments: '{}' }],
  } })
  const end = append('tool/result', { turn: 1, step: 1, message: {
    role: 'tool', source: { callId: 'source' }, content: [{ type: 'text', text: original }],
  } })
  append('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [] } })
  const conclusion = 'The synthetic temperature readings passed verification.'
  const receipt = await execute('phase', { action: 'submit', conclusion, retainSeqs: [] })
  assert.equal(receipt.status, 'committed', JSON.stringify(receipt))
  const [{ id, startSeq, endSeq }] = receipt.committed
  assert.deepEqual([startSeq, endSeq], [start, end])
  assert(!session.surface.nodes.includes(end), 'The source was replaced on the active surface')
  const search = await execute('search', { query: 'temperature readings' })
  assert.equal(search.results[0]?.id, id)
  const recovered = await execute('read', { id, view: 'evidence' })
  assert(recovered.some(block => block.text === original), 'Readback preserves the original block byte for byte')
})

test('installed DSH advertises stable native sets and a minimal PTC SDK in an isolated profile', {
  skip: !process.env.DSH_INSTALL_DIR && 'Set DSH_INSTALL_DIR to run isolated host acceptance',
}, async t => {
  const root = await mkdtemp(join(import.meta.dirname, '.tool-set-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const cwd = join(root, 'workspace')
  await Promise.all([mkdir(home), mkdir(cwd)])
  const { cli, node } = hostCli()
  const env = isolatedEnv(home)
  const bundle = resolve(import.meta.dirname, '..')
  const install = await runCommand(node, [cli, 'plugin', '--profile', 'headless', 'add', `link:${bundle}`, '--offline', '--ignore-scripts'], { cwd, env, timeout: 30_000 })
  assert.equal(install.code, 0, install.stderr || install.stdout)

  let requests, steps, failure
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.url, '/v1/chat/completions')
      const buffers = []
      for await (const buffer of request) buffers.push(buffer)
      const wire = JSON.parse(Buffer.concat(buffers).toString())
      assert.equal(wire.model, model)
      const step = requests.length
      requests.push(wire)
      assert(step <= steps.length, 'Unexpected extra model request')
      const call = steps[step]?.(wire)
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: `step-${step}`, type: 'function',
        function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { role: 'assistant', content: 'DONE' }
      const event = (content, finish_reason) => 'data: ' + JSON.stringify({ object: 'chat.completion.chunk', id: `fixture-${step}`,
        created: 0, model, choices: [{ index: 0, delta: content, finish_reason }] }) + '\n\n'
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(event(delta, null))
      response.end(event({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n')
    } catch (error) {
      failure ??= error
      response.writeHead(500).end(error.message)
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const patch = join(root, 'profile.yml')
  const baseURL = `http://127.0.0.1:${server.address().port}/v1`
  const toolResult = (wire, step) => wire.messages.find(message => message.role === 'tool' && message.tool_call_id === `step-${step}`)?.content
  async function run(toolSet, schedule, expected, ptc = false) {
    requests = []
    steps = schedule
    failure = undefined
    await writeFile(patch, JSON.stringify([
      ...['settings', 'llm-deepseek', 'llm-deepseek-account', 'session-title-llm', 'deepseek-auth', 'web-search-deepseek', 'web-deepseek-api', 'llm-retry'].map(id => ({ id, disabled: true })),
      { id: 'tool-registry-native', disabled: ptc },
      { id: 'tool-registry-ptc', disabled: !ptc },
      { id: 'agent-default-model', config: { provider: 'fixture', model } },
      { id: 'llm-pi-ai', config: { providers: { fixture: { api: 'openai-completions', baseURL,
        headers: { Authorization: 'Bearer loopback-fixture' }, models: [{ id: model, contextWindow: 65536, maxTokens: 2048 }] } } } },
      { id: 'context-staging', config: { toolSet, autoRecall: false, batchMinTokens: 1, batchMaxTokens: 1, snapshotPath: join(root, 'snapshots.sqlite') } },
    ]))
    const result = await runCommand(node, [cli, '--profile', 'headless', '--patch', patch, '--json', 'Run the synthetic tools.'], { cwd, env, timeout: 45_000 })
    if (failure) throw failure
    assert.equal(result.code, 0, result.stderr || result.stdout)
    assert.equal(requests.length, schedule.length + 1, result.stderr || result.stdout)
    const listed = requests.map(({ tools }) => tools.map(tool => tool.function.name).filter(name => ptc || name.startsWith('context_staging_')))
    assert.deepEqual(listed[0].slice().sort(), expected.slice().sort())
    for (const list of listed) assert.deepEqual(list, listed[0])
    return requests.at(-1)
  }

  try {
    const defaultRequest = await run(undefined, [() => ['context_staging_backfill', {}]], full)
    assert.equal(JSON.parse(toolResult(defaultRequest, 0)).status, 'disabled')
    const minimalRequest = await run('minimal', [() => ['context_staging_search', { query: 'empty fixture' }]], minimal)
    assert.equal(JSON.parse(toolResult(minimalRequest, 0)).total, 0)
    const ptcRequest = await run('minimal', [], ['run_code'], true)
    const prompt = JSON.stringify(ptcRequest.messages.filter(message => ['system', 'developer'].includes(message.role)))
    for (const name of full) assert.equal(prompt.includes(name), minimal.includes(name), name)
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})
