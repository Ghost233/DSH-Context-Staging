import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { apply } from '../index.js'
import { hostCli, isolatedEnv, runCommand, startWebServer, writePatch, writeWorkspaceState } from './ui-harness.js'
import { mkdir, realpath } from 'node:fs/promises'

function fixture(t, { config = {}, persisted = new Map() } = {}) {
  const root = mkdtempSync(join(import.meta.dirname, '.lifecycle-'))
  const snapshotPath = join(root, 'snapshots.sqlite')
  const listeners = new Map()
  const routes = new Map()
  const tools = new Map()
  const disposers = []
  const live = new Map()
  const artifacts = new Set()
  const entry = {}
  let settings = { ...config, snapshotPath }
  const services = {
    sessionPersistence: {
      async stat(id) {
        const result = persisted.get(id)
        if (result instanceof Error) throw result
        return result
      },
      async hasStoredJsonl(id) { return artifacts.has(id) },
    },
    workspaceRegistry: { archivedSessionIds: [], list: () => [{ path: '/fixture', title: 'Fixture' }] },
    configEditor: { async edit(target, change) {
      assert.equal(target, entry)
      settings = change(settings)
    } },
  }
  const ctx = {
    fiber: { entry }, get: name => services[name],
    tools: { register(tool) { tools.set(tool.name, tool) } },
    tokenMeter: { estimateMessage: message => JSON.stringify(message.content).length },
    sessions: { get: id => live.get(id) },
    agents: { get() {} },
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
    effect(fn) { disposers.push(fn()) },
    inject(names, fn) { if (names.every(name => this[name])) fn(this) },
    on(event, handler) { listeners.set(event, handler) },
  }
  const mount = () => apply(ctx, settings)
  const dispose = () => disposers.splice(0).reverse().forEach(fn => fn?.())
  t.after(() => { dispose(); rmSync(root, { recursive: true, force: true }) })
  mount()
  async function request(path, method = 'GET', body, query = '', headers = {}) {
    const url = '/api/context-staging/' + path
    const route = routes.get(url)
    assert.ok(route, `Registered route ${url}`)
    assert.equal(route.auth, 'required')
    const response = {}
    await route.handler({ method, url: url + query, headers, async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body))
    } }, { writeHead(status) { response.status = status }, end(text) { response.body = JSON.parse(text) } })
    return response
  }
  function seed(rows, extra) {
    // Open plugin-owned storage through its normal quota write before simulating preexisting records.
    return request('storage/quota', 'PUT', { quotaBytes: 1_000_000 }).then(({ status }) => {
      assert.equal(status, 200)
      const connection = new DatabaseSync(snapshotPath)
      try {
        for (const { sessionId, id = 'saved', pending, content = { output: [{ type: 'text', text: 'evidence' }] } } of rows) {
          connection.prepare('INSERT INTO snapshots (session_id, id, source_seq, content, card, created_at) VALUES (?, ?, 0, ?, ?, 1)')
            .run(sessionId, id, JSON.stringify(content), 'fixture card')
          if (pending) connection.prepare('INSERT INTO submissions (session_id, id, status) VALUES (?, ?, ?)').run(sessionId, id, pending)
        }
        extra?.(connection)
      } finally { connection.close() }
    })
  }
  return { request, seed, snapshotPath, live, persisted, artifacts, services, listeners, tools, settings: () => settings, remount() { dispose(); mount() } }
}

test('explicit orphan check protects unloaded history, archive, live and inaccessible sessions and rechecks a candidate', async t => {
  const { request, seed, live, persisted, artifacts, services, listeners } = fixture(t)
  const protectedIds = ['archived', 'closed', 'live', 'malformed', 'pending', 'unavailable']
  await seed(['gone', ...protectedIds].map(sessionId => ({ sessionId })))
  persisted.set('closed', { header: { id: 'closed' } })
  persisted.set('pending', { header: { id: 'pending' }, revision: 'pending' })
  artifacts.add('malformed')
  persisted.set('unavailable', new Error('storage temporarily unavailable'))
  live.set('live', { id: 'live' })
  listeners.get('workspace/session-archived')({ sessionId: 'archived' })
  services.workspaceRegistry.archivedSessionIds = ['archived']
  listeners.get('session/disposed')({ id: 'closed' })
  assert.equal((await request('storage')).body.sessions.length, 7)
  const check = () => request('storage', 'GET', undefined, '?check=orphaned')
  const remove = headers => request('storage', 'DELETE', undefined, '?sessionId=gone&scope=orphan', headers)
  let result = await check()
  assert.deepEqual(result.body.orphans, ['gone'])
  assert.equal(result.body.unknown, 1)
  assert.equal((await remove()).status, 400)
  const confirm = { 'x-context-staging-confirm': 'delete-orphan' }
  persisted.set('gone', { header: { id: 'gone' } })
  assert.equal((await remove(confirm)).status, 409)
  persisted.delete('gone')
  assert.equal((await remove(confirm)).status, 200)
  assert.deepEqual((await check()).body.orphans, [])
  assert.deepEqual((await request('storage')).body.sessions.map(row => row.sessionId).sort(), protectedIds)
})

test('reopening reclaims only proven unsubmitted rows and retains shared evidence and uncertain or cancelled cards', async t => {
  const { seed, live, persisted, listeners, request, remount, tools } = fixture(t)
  const sessionId = 'reopen'
  const evidence = [{ type: 'text', text: 'shared snapshot body' }]
  const snapshotHash = 'fixture-shared'
  const reference = { sha256: createHash('sha256').update(JSON.stringify(evidence)).digest('hex') }
  const rows = [
    { sessionId, id: 'orphan', pending: 'pending', content: { output: reference, positions: [11] } },
    { sessionId, id: 'owner', content: { output: { snapshotHash } } },
    { sessionId, id: 'shared', pending: 'pending', content: { output: { snapshotHash }, positions: [11] } },
    { sessionId, id: 'cancelled', pending: 'unsubmitted', content: { output: evidence, positions: [11] } },
    { sessionId, id: 'unknown', pending: 'pending', content: { output: evidence, positions: [9] } },
    { sessionId, id: 'linked', pending: 'pending', content: { output: reference, positions: [12] } },
    { sessionId, id: 'parent', content: { children: ['linked'] } },
  ]
  await seed(rows, connection => {
    connection.prepare('INSERT INTO snapshot_bodies (session_id, sha256, content) VALUES (?, ?, ?)')
      .run(sessionId, snapshotHash, JSON.stringify(evidence))
  })
  remount()
  const reads = []
  const session = { id: sessionId, seq: 10, async readEvents(start, end) {
    reads.push([start, end])
    return start === 0 ? [{ seq: 0, type: 'tool/result', surfaceOp: 'append', data: { message: { content: evidence } } }] : []
  } }
  live.set(sessionId, session)
  persisted.set(sessionId, { header: { id: sessionId }, eventCount: 10 })
  await listeners.get('session/created')(session)
  assert.deepEqual(reads, [[0, 1], [9, 10], [0, 1]])
  const cards = (await request('cards', 'GET', undefined, '?sessionId=reopen')).body.cards
  assert.deepEqual(Object.fromEntries(cards.map(({ id, status }) => [id, status])), {
    owner: 'committed', cancelled: 'unsubmitted', unknown: 'unknown', linked: 'unsubmitted', parent: 'committed', shared: 'unsubmitted',
  })
  const read = tools.get('context_staging_read')
  assert.deepEqual(await read.execute({ id: 'owner', view: 'evidence' }, { agent: { session } }), evidence)
})

test('legacy sidebar and cleanup leave retired tables intact without loading their module', async t => {
  const { seed, snapshotPath, remount, request } = fixture(t)
  await seed([{ sessionId: 'older' }, { sessionId: 'older', id: 'other' }], connection => {
    connection.exec(`
      CREATE TABLE card_index (id TEXT PRIMARY KEY, tokens TEXT NOT NULL);
      INSERT INTO card_index VALUES ('saved', 'retired tokens');
      CREATE VIRTUAL TABLE card_vectors USING fts5(payload);
      INSERT INTO card_vectors VALUES ('retired payload');
      ALTER TABLE storage_usage ADD COLUMN index_bytes INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE storage_usage ADD COLUMN vector_bytes INTEGER NOT NULL DEFAULT 0;
      UPDATE storage_usage SET index_bytes = 2000000, vector_bytes = 3000000;
    `)
    // Model the old virtual table whose module is unavailable in this process.
    connection.enableDefensive?.(false)
    connection.exec(`
      PRAGMA writable_schema = ON;
      UPDATE sqlite_schema SET sql = 'CREATE VIRTUAL TABLE card_vectors USING vec0(embedding float[2])'
        WHERE name = 'card_vectors';
      PRAGMA writable_schema = OFF;
    `)
  })
  remount()
  const connection = new DatabaseSync(snapshotPath)
  t.after(() => connection.close())
  assert.throws(() => connection.prepare('SELECT * FROM card_vectors'), /no such module: vec0/)
  const schema = () => connection.prepare("SELECT name, sql FROM sqlite_schema WHERE name IN ('card_index', 'card_vectors', 'storage_usage') ORDER BY name").all()
  const before = schema()
  const cards = () => request('cards', 'GET', undefined, '?sessionId=older')
  assert.deepEqual((await cards()).body.cards.map(card => card.id), ['other', 'saved'])
  assert.equal((await request('cards', 'GET', undefined, '?sessionId=older&q=retired')).status, 400)
  const [usage] = (await request('storage')).body.sessions
  assert.deepEqual(Object.keys(usage).sort(), ['cardBytes', 'sessionId', 'snapshotBytes'])
  assert.equal((await request('storage', 'DELETE', undefined, '?sessionId=older&scope=card&cardId=saved',
    { 'x-context-staging-confirm': 'delete-card' })).status, 200)
  assert.deepEqual((await cards()).body.cards.map(card => card.id), ['other'])
  assert.deepEqual(schema(), before)
  assert.equal(connection.prepare('SELECT tokens FROM card_index WHERE id = ?').get('saved').tokens, 'retired tokens')
  assert.equal(connection.prepare('SELECT index_bytes + vector_bytes AS total FROM storage_usage').get().total, 5_000_000)
})

test('retired recall and search settings are ignored at both configuration scopes without rewriting saved values', async t => {
  const retired = { autoRecall: true, recallSilent: true, recallTimeoutMs: 0, recallMaxResults: 3,
    recallTokenBudget: 200, recallMinScore: 0.3, recallCooldownMs: 30000, recallFailureThreshold: 2,
    toolSet: 'invalid-obsolete-mode', searchPageSize: 0, searchTokenBudget: 0,
    embeddingBaseUrl: 'http://127.0.0.1:9/v1', embeddingModel: 'obsolete', embeddingTimeoutMs: 0,
    sqliteVecPath: '/missing/vec0', backfillBatchSize: 0, backfillConcurrency: 0 }
  const workspace = '/fixture'
  const { request, settings, remount } = fixture(t, { config: { enabled: true, ...retired,
    workspaceOverrides: { [workspace]: { enabled: false, ...retired } } } })
  const read = async () => (await request('settings')).body
  const initial = await read()
  for (const key of Object.keys(retired)) assert.equal(Object.hasOwn(initial.global, key), false)
  assert.deepEqual(initial.workspaces[0].overrides, { enabled: false })
  for (const where of [{}, { workspace }]) {
    for (const [key, value] of Object.entries(retired)) {
      assert.equal((await request('settings', 'PUT', { ...where, values: { [key]: value } })).status, 400, key)
    }
  }
  assert.equal((await request('settings', 'PUT', { workspace, values: { autoStage: false } })).status, 200)
  remount()
  assert.deepEqual((await read()).workspaces[0].overrides, { enabled: false, autoStage: false })
  for (const [key, value] of Object.entries(retired)) {
    assert.equal(settings()[key], value)
    assert.equal(settings().workspaceOverrides[workspace][key], value)
  }
})

test('settings save global values and per-workspace inheritance through the config editor', async t => {
  const { request, settings, remount } = fixture(t, { config: { enabled: true, workspaceOverrides: { '/fixture': { autoStage: false } } } })
  const get = () => request('settings')
  const put = body => request('settings', 'PUT', body)
  const initial = await get()
  assert.equal(initial.body.global.enabled, true)
  assert.equal(initial.body.global.batchMaxTokens, 8000)
  assert.deepEqual(initial.body.workspaces, [{ path: '/fixture', title: 'Fixture', overrides: { autoStage: false } }])
  assert.equal((await put({ values: { enabled: false, batchMinTokens: 0 } })).status, 400)
  assert.equal(settings().enabled, true)
  assert.equal((await put({ values: { enabled: false, batchMinTokens: 1200 } })).status, 200)
  remount()
  assert.equal((await get()).body.global.enabled, false)
  assert.equal((await get()).body.global.batchMinTokens, 1200)
  assert.equal((await put({ workspace: '/fixture', values: { enabled: true, autoStage: null, batchMaxTokens: 1500 } })).status, 200)
  remount()
  assert.deepEqual((await get()).body.workspaces[0].overrides, { enabled: true, batchMaxTokens: 1500 })
  assert.equal(settings().batchMinTokens, 1200)
  assert.equal(settings().autoStage, undefined)
})

test('isolated Web settings save and reload through the shipped profile editor', {
  skip: process.env.STAGING_WEB_SETTINGS_ACCEPTANCE !== '1',
  timeout: 90_000,
}, async () => {
  const root = mkdtempSync(join(import.meta.dirname, '.lifecycle-web-'))
  const home = join(root, 'home')
  const workspacePath = join(root, 'workspace')
  const { cli, node } = hostCli()
  const env = isolatedEnv(home)
  let server
  try {
    await mkdir(home)
    await mkdir(workspacePath)
    const workspace = await realpath(workspacePath)
    const bundle = await realpath(join(import.meta.dirname, '..'))
    const install = await runCommand(node, [cli, 'plugin', '--profile', 'web', 'add', 'link:' + bundle, '--offline', '--ignore-scripts'], { cwd: workspace, env })
    assert.equal(install.code, 0, install.stderr || install.stdout)
    await writeWorkspaceState(home, workspace, 'session-settings-fixture')
    const patchPath = await writePatch(home, 'disabled-network.yml',
      ['llm-deepseek', 'llm-deepseek-account', 'session-title-llm', 'deepseek-auth', 'web-search-deepseek', 'web-deepseek-api', 'llm-retry']
        .map(id => ({ id, disabled: true })))
    const options = { home, workspacePath: workspace, patchPath, env }
    async function start() {
      server = await startWebServer(options)
      const base = server.origin + '/api/context-staging/settings'
      assert.equal((await fetch(base, { redirect: 'manual' })).status, 401)
      const bootstrap = await fetch(server.url, { redirect: 'manual' })
      const cookie = bootstrap.headers.getSetCookie()[0]?.split(';', 1)[0]
      assert.ok(cookie, 'Isolated Web login issues a session cookie')
      return async (method = 'GET', values) => {
        const response = await fetch(base, { method, headers: { cookie, origin: server.origin, 'Content-Type': 'application/json' },
          ...(values && { body: JSON.stringify(values) }), signal: AbortSignal.timeout(5000) })
        return { status: response.status, body: await response.json() }
      }
    }
    let request = await start()
    const initial = await request()
    assert.equal(initial.status, 200)
    assert.equal(initial.body.canSave, true)
    assert.equal(initial.body.workspaces.find(item => item.path === workspace).title, 'workspace')
    assert.equal((await request('PUT', { values: { enabled: false, autoStage: false, batchMaxTokens: 4000 } })).status, 200)
    assert.equal((await request()).body.global.enabled, false)
    assert.equal((await request('PUT', { workspace, values: { enabled: true, autoStage: true } })).status, 200)
    assert.equal((await request('PUT', { workspace, values: { autoStage: null } })).status, 200)
    await server.stop()
    request = await start()
    const reopened = (await request()).body
    assert.equal(reopened.global.enabled, false)
    assert.equal(reopened.global.autoStage, false)
    assert.equal(reopened.global.batchMaxTokens, 4000)
    assert.deepEqual(reopened.workspaces.find(item => item.path === workspace).overrides, { enabled: true })
  } finally {
    await server?.stop()
    rmSync(root, { recursive: true, force: true })
  }
})

test('unavailable editor and inconclusive storage probes stay read-only', async t => {
  const { request, seed, services } = fixture(t)
  delete services.configEditor
  delete services.sessionPersistence.hasStoredJsonl
  await seed([{ sessionId: 'unclassified' }])
  assert.equal((await request('settings')).body.canSave, false)
  assert.equal((await request('settings', 'PUT', { values: { enabled: false } })).status, 503)
  assert.deepEqual((await request('storage', 'GET', undefined, '?check=orphaned')).body, { orphans: [], unknown: 1 })
  const headers = { 'x-context-staging-confirm': 'delete-orphan' }
  assert.equal((await request('storage', 'DELETE', undefined, '?sessionId=unclassified&scope=orphan', headers)).status, 409)
  assert.equal((await request('storage')).body.sessions.length, 1)
})
