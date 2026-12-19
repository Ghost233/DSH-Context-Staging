import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { apply, resolveEvidenceDir, resolveSettings } from '../index.js'
import { jevDefaults } from '../delegate-jev.js'
import { reviewDefaults } from '../delegate-review.js'
import { hostCli, isolatedEnv, model, runCommand } from './ui-harness.js'

const names = suffixes => suffixes.map(name => 'context_staging_' + name)
// Registration order is the published surface; sorting keeps the assertion stable.
const minimal = names(['browse', 'read']).sort()
const full = names(['phase', 'merge', 'retry', 'browse', 'read']).sort()
const evidenceDir = resolve(import.meta.dirname, 'fixture-evidence')

function mount(config, t, { editor = true, workspaces } = {}) {
  const tools = new Map()
  const routes = new Map()
  const listeners = new Map()
  let writes = 0
  let lastSaved
  apply({
    fiber: { entry: 'context-staging' },
    get: name => name === 'configEditor' && editor ? { edit(_entry, update) { writes++; if (update) lastSaved = update(structuredClone(config)) } }
      : name === 'workspaceRegistry' && workspaces ? { list: () => workspaces } : undefined,
    tools: { register(tool) { tools.set(tool.name, tool) } },
    sessions: { flush: async () => true },
    tokenMeter: { estimateMessage: message => JSON.stringify(message.content).length },
    agents: {},
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
    inject(names, setup) { if (names.every(name => this[name])) setup(this) },
    on(name, handler) { listeners.set(name, handler) },
    effect(setup) {
      const dispose = setup()
      if (dispose && t) t.after(dispose)
    },
  }, config)
  async function settings(method, body) {
    const route = routes.get('/api/context-staging/settings')
    assert.ok(route, 'Registered the settings route')
    assert.equal(route.auth, 'required')
    const result = {}
    await route.handler({ method, async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield JSON.stringify(body)
    } }, { writeHead(status) { result.status = status }, end(value) { result.body = JSON.parse(value) } })
    return result
  }
  return { tools, listeners, settings, routes: () => [...routes.keys()].sort(), registered: [...tools.keys()].sort(), writes: () => writes, lastSaved: () => lastSaved }
}

test('file mode defaults to browse and read regardless of obsolete toolSet and exposes advanced tools when enabled (#158)', () => {
  for (const toolSet of [undefined, 'full', 'minimal']) {
    assert.deepEqual(mount({ storageMode: 'files', evidenceDir, toolSet }).registered, minimal)
    assert.deepEqual(mount({ storageMode: 'files', evidenceDir, toolSet, advancedTools: false }).registered, minimal)
    assert.deepEqual(mount({ storageMode: 'files', evidenceDir, toolSet, advancedTools: true }).registered, full)
  }
})

test('history tools explain direct references, alternative selectors and pagination', () => {
  const { tools } = mount({ evidenceDir })
  const read = tools.get('context_staging_read')
  const browse = tools.get('context_staging_browse')
  assert.match(read.description, /saved tool display.*file changed/)
  assert.match(read.description, /context_staging_read ID P\/N.*id=ID and part=P directly/)
  assert.match(read.description, /Use shown parts, which can have gaps/)
  assert.match(read.description, /id without source, version or observation/)
  assert.match(read.description, /exact source, display digest \(version\) or observation number/)
  assert.match(read.parameters.properties.cursor.description, /unread\.next as the full arguments/)
  assert.match(read.parameters.properties.pageBytes.description, /Reopen only \(1-8192\); requires id, part, selection\./)
  assert.match(read.description, /Pass unread\.next unchanged/)
  assert.match(read.description, /Read in parallel to compare/)
  assert.match(browse.description, /when no short reference is available/)
  assert.match(browse.description, /With an ID and part, call context_staging_read directly/)
  assert.match(browse.description, /Native file search covers visible files only/)
  assert.match(browse.parameters.properties.cursor.description, /returned next unchanged as full arguments/)
})

test('context_staging_read explains pageBytes prerequisites and bounds without altering replay semantics (#160)', async t => {
  const { tools } = mount({ evidenceDir }, t)
  const read = tools.get('context_staging_read')
  const exec = { agent: { session: { id: 's-1' } } }
  const id = 'cs-file-00000000-0000-4000-8000-000000000000'
  const requiresMsg = { message: 'Invalid replay page size: pageBytes requires id, part, and selection; use selection.maxBytes for normal reads' }
  for (const args of [
    { id, part: 1, pageBytes: 8192 },
    { id, pageBytes: 8192 },
    { part: 1, selection: { block: 1 }, pageBytes: 8192 },
    { id, part: 0, selection: { block: 1 }, pageBytes: 8192 },
    { id, part: 1, pageBytes: 0 },
  ]) {
    await assert.rejects(() => read.execute(args, exec), requiresMsg, JSON.stringify(args))
  }
  await assert.rejects(() => read.execute({ id, part: 1, selection: { block: 1 }, pageBytes: 0 }, exec), { message: 'Invalid replay page size: expected integer 1-8192' })
  await assert.rejects(() => read.execute({ id, part: 1, selection: { block: 1 }, pageBytes: 8193 }, exec), { message: 'Invalid replay page size: expected integer 1-8192' })
  await assert.rejects(() => read.execute({ id, part: 1, selection: {}, pageBytes: 1.5 }, exec), { message: 'Invalid replay page size: expected integer 1-8192' })
  await assert.rejects(() => read.execute({ id, part: 1, selection: { block: 1, maxBytes: 4096 }, pageBytes: 4097 }, exec), { message: 'Invalid replay page size: expected integer 1-4096' })
  await assert.rejects(() => read.execute({ id, part: 1, selection: { startLine: 1, endLine: 5 }, pageBytes: 1024 }, exec), { message: 'Display range requires a block and ordered start and end lines' })
  await assert.rejects(
    () => read.execute({ id, part: 1, selection: { block: 1, maxBytes: 4096 }, pageBytes: 4096 }, exec),
    err => !/Invalid replay page size|Invalid display selection/.test(err.message),
  )
})

test('core history tool definitions stay compact without altering parameter schemas (#150, #158)', () => {
  const { tools: defaultTools } = mount({ evidenceDir })
  const defaultWire = minimal.map(name => {
    const { description, parameters } = defaultTools.get(name)
    return { type: 'function', function: { name, description, parameters } }
  })
  const defaultBytes = Buffer.byteLength(JSON.stringify(defaultWire))
  assert(defaultBytes <= 2400, `Expected default 2 tool definitions <= 2400 UTF-8 bytes, got ${defaultBytes}`)
  const { tools } = mount({ evidenceDir, advancedTools: true })
  const wire = full.map(name => {
    const { description, parameters } = tools.get(name)
    return { type: 'function', function: { name, description, parameters } }
  })
  const bytes = Buffer.byteLength(JSON.stringify(wire))
  assert(bytes <= 4700, `Expected full 5 tool definitions <= 4700 UTF-8 bytes, got ${bytes}`)
  const stripDescriptions = value => {
    if (Array.isArray(value)) return value.map(stripDescriptions)
    if (!value || typeof value !== 'object') return value
    return Object.fromEntries(Object.entries(value).filter(([k]) => k !== 'description').map(([k, v]) => [k, stripDescriptions(v)]))
  }
  const shape = Object.fromEntries(wire.map(t => [t.function.name, stripDescriptions(t.function.parameters)]))
  assert.deepEqual(shape, {
    context_staging_browse: {
      type: 'object', additionalProperties: false,
      properties: { snapshot: { type: 'string' }, parent: { type: 'string' }, cursor: { type: 'string' }, limit: { type: 'integer' }, retirePrevious: { type: 'boolean' } },
    },
    context_staging_merge: {
      type: 'object', additionalProperties: false, required: ['action', 'childIds', 'conclusion'],
      properties: { action: { type: 'string', enum: ['submit'] }, childIds: { type: 'array', items: { type: 'string' } }, conclusion: { type: 'string' } },
    },
    context_staging_phase: {
      type: 'object', additionalProperties: false, required: ['action', 'citations'],
      properties: {
        action: { type: 'string', enum: ['record'] },
        citations: { type: 'array', items: {
          type: 'object', additionalProperties: false, required: ['id', 'part', 'observation', 'version'],
          properties: {
            id: { type: 'string' }, part: { type: 'integer' }, observation: { type: 'integer' }, version: { type: 'string' },
            selection: { type: 'object', additionalProperties: false, properties: { block: { type: 'integer' }, startLine: { type: 'integer' }, endLine: { type: 'integer' }, startColumn: { type: 'integer' }, endColumn: { type: 'integer' } } },
          },
        } },
        openItems: { type: 'array', items: { type: 'string' } },
        correction: { type: 'object', additionalProperties: false, required: ['corrects', 'change'], properties: { corrects: { type: 'string' }, change: { type: 'string' } } },
      },
    },
    context_staging_read: {
      type: 'object', additionalProperties: false,
      properties: {
        id: { type: 'string' }, part: { type: 'integer' }, source: { type: 'string' }, version: { type: 'string' }, observation: { type: 'integer' },
        selection: { type: 'object', additionalProperties: false, properties: { block: { type: 'integer' }, startLine: { type: 'integer' }, endLine: { type: 'integer' }, startColumn: { type: 'integer' }, endColumn: { type: 'integer' }, maxBytes: { type: 'integer' } } },
        cursor: { type: 'string' }, pageBytes: { type: 'integer' }, retain: { type: 'boolean' },
      },
    },
    context_staging_retry: {
      type: 'object', additionalProperties: false, required: ['id'],
      properties: { id: { type: 'string' } },
    },
  })
})

test('the default mount exposes read and browse file tools and no legacy storage route', t => {
  const app = mount({ evidenceDir }, t)
  assert.deepEqual(app.registered, minimal)
  assert.ok(app.routes().includes('/api/context-staging/session-storage'))
  assert.ok(app.routes().includes('/api/context-staging/settings'))
  assert.ok(app.routes().includes('/api/context-staging/stats'))
  assert.equal(app.routes().includes('/api/context-staging/storage'), false)
  for (const retired of names(['stage', 'review', 'search', 'backfill'])) {
    assert.equal(app.registered.includes(retired), false, retired)
  }
})

test('workspace overrides never change the mounted tool list', t => {
  assert.deepEqual(mount({ evidenceDir, toolSet: 'full', enabled: false }, t).registered, minimal)
  assert.deepEqual(mount({ evidenceDir, workspaceOverrides: { '/fixture': { enabled: false } } }, t).registered, minimal)
  assert.deepEqual(mount({ evidenceDir, workspaceOverrides: { '/fixture': { toolSet: 'minimal' } } }, t).registered, minimal)
  assert.deepEqual(mount({ evidenceDir, advancedTools: true, workspaceOverrides: { '/fixture': { enabled: false } } }, t).registered, full)
})

test('the evidence directory defaults under the harness home and honors an explicit path', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cs-tool-set-default-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = root
  try {
    assert.equal(resolveEvidenceDir({}), join(root, 'storages', 'context-staging', 'evidence'))
    process.env.DSH_HOME = '  '
    assert.equal(resolveEvidenceDir({}), join(homedir(), '.dsh', 'storages', 'context-staging', 'evidence'))
    process.env.DSH_HOME = '~/isolated-dsh'
    assert.equal(resolveEvidenceDir({}), join(homedir(), 'isolated-dsh', 'storages', 'context-staging', 'evidence'))
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
  const explicit = join(root, 'explicit-evidence')
  assert.equal(resolveEvidenceDir({ evidenceDir: explicit }), explicit)
  assert.throws(() => resolveEvidenceDir({ evidenceDir: 'relative/evidence' }), /absolute evidenceDir is required/)
})

test('a legacy snapshotPath stays inert and is never created', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cs-tool-set-legacy-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const snapshotPath = join(root, 'storages', 'context-staging', 'snapshots.sqlite')
  const app = mount({ evidenceDir: join(root, 'evidence'), snapshotPath }, t)
  assert.deepEqual(app.registered, minimal)
  await assert.rejects(stat(snapshotPath), error => error.code === 'ENOENT')
})

test('mounting rejects invalid settings without writing configuration', async t => {
  assert.throws(() => mount({ evidenceDir, enabled: 'yes' }, t), /boolean/)
  assert.doesNotThrow(() => mount({ evidenceDir, batchMinTokens: 0 }, t))
  assert.throws(() => mount({ evidenceDir, finalAnswerKeepLatest: true }, t), /does not defer current results/)
  assert.throws(() => mount({ evidenceDir, advancedTools: 'yes' }, t), /advancedTools must be boolean/)
  assert.throws(() => mount({ evidenceDir, advancedTools: null }, t), /advancedTools must be boolean/)
  assert.throws(() => mount({ evidenceDir, workspaceOverrides: { '/fixture': { advancedTools: true } } }, t), /advancedTools applies globally/)
  assert.throws(() => mount({ evidenceDir, workspaceOverrides: { '/fixture': { advancedTools: false } } }, t), /advancedTools applies globally/)
  assert.throws(() => mount({ evidenceDir, stageTiming: 'invalid' }, t), /stageTiming must be/)
  assert.throws(() => mount({ evidenceDir, stageTiming: null }, t), /stageTiming must be/)
  assert.throws(() => mount({ evidenceDir, episode: null }, t), /plain object/)
  assert.throws(() => mount({ evidenceDir, episode: { unknownKey: 1 } }, t), /Unknown episode setting/)
  assert.throws(() => mount({ evidenceDir, episode: { verifyCommandPatterns: ['['] } }, t), /Invalid episode\.verifyCommandPatterns/)
  assert.throws(() => mount({ evidenceDir, workspaceOverrides: { '/fixture': { stageTiming: 'episode' } } }, t), /stageTiming and episode apply globally/)
  assert.throws(() => mount({ evidenceDir, workspaceOverrides: { '/fixture': { episode: { minSealTokens: 100 } } } }, t), /stageTiming and episode apply globally/)
  assert.deepEqual(Object.keys(resolveSettings({ advancedTools: true, stageTiming: 'episode' })()).sort(), ['autoStage', 'delegateRead', 'enabled'])
  assert.throws(() => mount({ evidenceDir, workspaceOverrides: { relative: { enabled: false } } }, t), /workspace override/)
  const app = mount({ evidenceDir, toolSet: 'minimal' }, t)
  assert.ok(app.routes().includes('/api/context-staging/session-storage'))
  assert.ok(app.routes().includes('/api/context-staging/settings'))
  assert.ok(app.routes().includes('/api/context-staging/stats'))
  assert.equal(app.routes().includes('/api/context-staging/storage'), false)
  assert.equal(app.writes(), 0, 'No configuration is written at mount')
})

test('the settings API stays read-only without an editor and rejects retired keys', async t => {
  const app = mount({ evidenceDir }, t, { editor: false })
  const route = app.routes().includes('/api/context-staging/settings')
  assert.equal(route, true)
  const call = (method, body) => app.settings(method, body)
  const initial = await call('GET')
  assert.equal(initial.status, 200)
  assert.equal(initial.body.canSave, false, 'No config editor in this mount')
  assert.equal(initial.body.toolSet, undefined)
  assert.equal((await call('PUT', { values: { enabled: false } })).status, 503)
  assert.equal((await call('PUT', { values: { toolSet: 'full' } })).status, 503)
  assert.equal((await call('DELETE')).status, 405)
  assert.equal(app.writes(), 0)
})

test('the settings API validates keys and scopes through the config editor', async t => {
  const app = mount({ evidenceDir, workspaceOverrides: { '/fixture': { autoStage: false } } }, t,
    { workspaces: [{ path: '/fixture', title: 'Fixture' }] })
  const call = (method, body) => app.settings(method, body)
  const initial = await call('GET')
  assert.equal(initial.body.canSave, true)
  assert.deepEqual(initial.body.global, { enabled: true, autoStage: true, delegateRead: {
    enabled: false, maxInputBytes: 131072, maxOutputTokens: 2048, timeoutMs: 900000, reasoningEffort: 'low', jev: jevDefaults, review: reviewDefaults,
  } })
  assert.deepEqual(initial.body.workspaces, [{ path: '/fixture', title: 'Fixture', overrides: { autoStage: false } }])
  assert.equal((await call('PUT', { values: { toolSet: 'full' } })).status, 400)
  assert.equal((await call('PUT', { values: { advancedTools: true } })).status, 400)
  assert.equal((await call('PUT', { workspace: '/fixture', values: { advancedTools: true } })).status, 400)
  assert.equal((await call('PUT', { workspace: '/fixture', values: { advancedTools: null } })).status, 400)
  assert.equal((await call('PUT', { values: { stageTiming: 'episode' } })).status, 400)
  assert.equal((await call('PUT', { values: { episode: { minSealTokens: 1000 } } })).status, 400)
  assert.equal((await call('PUT', { workspace: '/fixture', values: { stageTiming: 'episode' } })).status, 400)
  assert.equal((await call('PUT', { workspace: '/fixture', values: { episode: {} } })).status, 400)
  assert.equal((await call('PUT', { workspace: '/fixture', values: { episode: null } })).status, 400)
  const epApp = mount({ evidenceDir, stageTiming: 'episode', episode: { minSealTokens: 1500 } }, t)
  const epGet = await epApp.settings('GET')
  assert.equal(Object.hasOwn(epGet.body.global, 'stageTiming'), false)
  assert.equal(Object.hasOwn(epGet.body.global, 'episode'), false)
  assert.equal((await call('PUT', { values: { enabled: 'yes' } })).status, 400)
  assert.equal((await call('PUT', { values: { enabled: false }, workspace: 'relative' })).status, 400)
  assert.equal(app.writes(), 0, 'Rejected requests never reach the editor')
  for (const key of ['batchRatio', 'batchMinTokens', 'batchMaxTokens', 'nativePressureRatio']) {
    assert.equal((await call('PUT', { values: { [key]: 1 } })).status, 400, key)
    assert.equal((await call('PUT', { workspace: '/fixture', values: { [key]: 1 } })).status, 400, key)
  }
  assert.equal(app.writes(), 0)
  assert.equal((await call('PUT', { values: { enabled: false } })).status, 200)
  assert.equal(app.writes(), 1)
  assert.equal((await call('PUT', { workspace: '/fixture', values: { autoStage: null } })).status, 200)
  assert.equal(app.writes(), 2)
  // GET omits advancedTools and PUT of core switches preserves existing advancedTools: true.
  const adv = mount({ evidenceDir, advancedTools: true }, t)
  const advGet = await adv.settings('GET')
  assert.equal(advGet.status, 200)
  assert.equal(Object.hasOwn(advGet.body.global, 'advancedTools'), false)
  assert.equal((await adv.settings('PUT', { values: { enabled: false } })).status, 200)
  assert.equal(adv.lastSaved().advancedTools, true)
  assert.equal(adv.lastSaved().enabled, false)
})

test('the settings API reads and saves assisted reading configuration', async t => {
  const app = mount({ evidenceDir }, t)
  const call = (method, body) => app.settings(method, body)
  const initial = await call('GET')
  assert.equal(initial.status, 200)
  assert.deepEqual(initial.body.global.delegateRead, {
    enabled: false, maxInputBytes: 131072, maxOutputTokens: 2048, timeoutMs: 900000, reasoningEffort: 'low', jev: jevDefaults, review: reviewDefaults,
  })
  assert.equal((await call('PUT', { values: { delegateRead: { enabled: true } } })).status, 400, 'enabled needs a route')
  assert.equal((await call('PUT', { values: { delegateRead: { enabled: true, provider: 'fixture' } } })).status, 400, 'provider needs model')
  assert.equal((await call('PUT', { values: { delegateRead: { enabled: true, model: 'small' } } })).status, 400, 'model needs provider')
  assert.equal((await call('PUT', { values: { delegateRead: { maxInputBytes: 0 } } })).status, 400)
  assert.equal((await call('PUT', { values: { delegateRead: { maxOutputTokens: -1 } } })).status, 400)
  assert.equal((await call('PUT', { values: { delegateRead: { timeoutMs: 2 ** 31 } } })).status, 400)
  assert.equal((await call('PUT', { values: { delegateRead: { reasoningEffort: '' } } })).status, 400)
  for (const jev of ['yes', { unknown: 1 }, { endpoint: 'http://example.com/x' }, { chunkBytes: 511 }, { maxCandidates: 65 }]) {
    assert.equal((await call('PUT', { values: { delegateRead: { jev } } })).status, 400, JSON.stringify(jev))
  }
  // Review mode llm/dual needs its own route and never inherits delegateRead's.
  for (const review of ['yes', { unknown: 1 }, { mode: 'both' }, { maxObjectionBytes: 0 }, { timeoutMs: 2 ** 31 },
    { enabled: true, mode: 'llm' }, { enabled: true, mode: 'dual' }]) {
    assert.equal((await call('PUT', { values: { delegateRead: { enabled: true, provider: 'fixture', model: 'small', review } } })).status, 400, JSON.stringify(review))
  }
  assert.equal((await call('PUT', { workspace: '/fixture', values: { delegateRead: { enabled: true } } })).status, 400, 'global only')
  assert.equal(app.writes(), 0, 'Rejected requests never reach the editor')
  assert.equal((await call('PUT', { values: { delegateRead: {
    enabled: true, provider: 'fixture', model: 'small', maxInputBytes: 4096, maxOutputTokens: 16, timeoutMs: 5000, reasoningEffort: 'high',
    jev: { enabled: true, maxCandidates: 40 },
  } } })).status, 200)
  assert.equal(app.writes(), 1)
})

test('installed DSH advertises the default file-mode tool surface in an isolated profile', {
  skip: !process.env.DSH_INSTALL_DIR && 'Set DSH_INSTALL_DIR to run isolated host acceptance',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cs-tool-set-'))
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
      { id: 'context-staging', config: { toolSet, evidenceDir: join(root, 'evidence') } },
    ]))
    const result = await runCommand(node, [cli, '--profile', 'headless', '--patch', patch, '--json', 'Run the synthetic tools.'], { cwd, env, timeout: 45_000 })
    if (failure) throw failure
    assert.equal(result.code, 0, result.stderr || result.stdout)
    assert.equal(requests.length, schedule.length + 1, result.stderr || result.stdout)
    const registered = ({ tools }) => tools.filter(tool => ptc || tool.function.name.startsWith('context_staging_'))
    const first = registered(requests[0])
    assert.deepEqual(first.map(tool => tool.function.name).sort(), expected.slice().sort())
    for (const request of requests) assert.deepEqual(registered(request), first)
    return requests.at(-1)
  }

  try {
    await run(undefined, [() => ['context_staging_browse', {}]], minimal)
    await run('minimal', [() => ['context_staging_browse', {}]], minimal)
    const ptcRequest = await run('minimal', [], ['run_code'], true)
    const prompt = JSON.stringify(ptcRequest.messages.filter(message => ['system', 'developer'].includes(message.role)))
    for (const name of minimal) assert(prompt.includes(name), name)
    for (const name of names(['phase', 'merge', 'retry', 'search', 'backfill', 'stage'])) assert(!prompt.includes(name), name)
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})