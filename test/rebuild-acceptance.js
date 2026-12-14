import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { once } from 'node:events'
import { readFile, writeFile, mkdtemp, mkdir, readdir, lstat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { zstdDecompressSync } from 'node:zlib'
import { dirname, join, resolve, relative } from 'node:path'

const installedDsh = process.env.DSH_INSTALL_DIR
const cli = installedDsh && resolve(installedDsh, 'lib/bin.js')
assert(cli, 'Set DSH_INSTALL_DIR to the installed DSH CLI package')
const node = process.env.DSH_NODE_EXECUTABLE || process.execPath
const root = await mkdtemp(join(import.meta.dirname, '.acceptance-'))
const bundle = resolve(import.meta.dirname, '..')
const fixturePath = resolve(import.meta.dirname, 'fixture.js')
const gateway = 'http://127.0.0.1:54841/v1'
const model = 'summarymodel'
const embeddingModel = 'embeddinggemma-2-f16'
const incompatibleModel = 'embeddinggemma-2-f16-rotated-test'
const visible = '02e98a7dd4b06f2c'
const hidden = 'fixture-uninspected-dc90af03'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const hashRows = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex')
const req = createRequire(import.meta.url)
const vectorExtension = req('sqlite-vec').getLoadablePath()
const cardText = card => [card.task, card.conclusion, ...(card.carry ?? [])].join('\n')

const mainCards = [
  { conclusion: '温度记录确认传感器读数稳定可靠。', task: '传感器温度排查', carry: ['Unverified: long-term drift.'] },
  { conclusion: '压力记录确认管道状态稳定可靠。', task: '管道压力排查' },
  { conclusion: '网络记录确认路由配置稳定可靠。', task: '网络链路排查' },
  { conclusion: '备份记录确认校验流程稳定可靠。', task: '备份校验记录' },
]
const secondCards = [
  { conclusion: '会话二专属冷却记录稳定。', task: '第二会话任务', carry: ['第二会话约束。'] },
]
const mainCardTexts = new Set(mainCards.map(cardText))

async function verifyLocalRoutes() {
  const modelsResponse = await fetch(gateway + '/models', { redirect: 'error', signal: AbortSignal.timeout(5000) })
  assert.equal(modelsResponse.status, 200, 'local GMD model listing unavailable')
  const listing = await modelsResponse.json()
  const embeddingRoute = listing.data?.find(item => item.id === embeddingModel && item.owned_by === 'ghostmodeldeck')
  assert(embeddingRoute, 'local GMD embedding route unavailable')
  const reasoningRoute = listing.data?.find(item => item.id === model && item.owned_by === 'ghostmodeldeck')
  assert(reasoningRoute, 'local GMD summarymodel route unavailable')
  const probe = await fetch(gateway + '/embeddings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: embeddingModel, input: ['route probe'] }),
    redirect: 'error', signal: AbortSignal.timeout(30000),
  })
  assert.equal(probe.status, 200, 'local GMD embedding probe failed')
  const payload = await probe.json()
  const vector = payload?.data?.[0]?.embedding
  assert(Array.isArray(vector) && vector.length === 768 && vector.every(Number.isFinite), 'local GMD embedding returned no usable 768-dim vector')
}

async function startEmbeddingProxy({ transform = 'identity', cardTexts = new Set(), delayCardMs = 0 }) {
  const requests = []
  let activeCards = 0
  let maxActiveCards = 0
  const server = createServer(async (request, response) => {
    let card = false
    try {
      if (request.method !== 'POST' || request.url !== '/v1/embeddings') { response.writeHead(404).end(); return }
      const parts = []
      for await (const part of request) parts.push(part)
      const body = JSON.parse(Buffer.concat(parts).toString('utf8'))
      const inputs = Array.isArray(body.input) ? body.input : [body.input]
      requests.push({ model: body.model, inputs })
      card = inputs.length === 1 && cardTexts.has(inputs[0])
      if (card) {
        activeCards++
        maxActiveCards = Math.max(maxActiveCards, activeCards)
      }
      if (card && delayCardMs) await sleep(delayCardMs)
      const upstream = await fetch(gateway + '/embeddings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, model: embeddingModel }),
        redirect: 'error', signal: AbortSignal.timeout(30000),
      })
      const text = await upstream.text()
      if (!upstream.ok) { response.writeHead(upstream.status, { 'Content-Type': 'application/json' }).end(text); return }
      const payload = JSON.parse(text)
      if (transform === 'reverse') {
        for (const item of payload.data ?? []) {
          assert(Array.isArray(item.embedding) && item.embedding.length === 768, 'local embedding shape changed')
          item.embedding = item.embedding.slice().reverse()
        }
        payload.model = body.model
      }
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload))
    } catch (error) {
      if (!response.headersSent) response.writeHead(502).end(String(error))
      else response.destroy()
    } finally {
      if (card) activeCards--
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: 'http://127.0.0.1:' + server.address().port + '/v1',
    requests,
    stats() { return { maxActiveCards } },
    async close() {
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

async function fileMap(directory, skip = () => false) {
  const files = new Map()
  async function visit(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const absolute = join(current, entry.name)
      const rel = relative(directory, absolute)
      if (skip(rel)) continue
      if (entry.isDirectory()) await visit(absolute)
      else if (entry.isFile()) files.set(rel, await readFile(absolute))
    }
  }
  await visit(directory)
  return files
}

function readDbState(snapshotPath) {
  const raw = new DatabaseSync(snapshotPath, { allowExtension: true })
  raw.loadExtension(vectorExtension)
  try {
    const maps = raw.prepare('SELECT card_rowid, session_id, card_id, model, dims, digest FROM card_embedding_map ORDER BY card_rowid').all()
    const vectorRows = raw.prepare('SELECT rowid, embedding FROM card_vectors ORDER BY rowid').all()
    const vectorHash = createHash('sha256')
    for (const row of vectorRows) {
      vectorHash.update(String(row.rowid))
      vectorHash.update(row.embedding instanceof Uint8Array ? Buffer.from(row.embedding) : Buffer.from(JSON.stringify(row.embedding)))
    }
    const bySession = {}
    for (const row of maps) bySession[row.session_id] = (bySession[row.session_id] ?? 0) + 1
    return {
      mapRows: JSON.parse(JSON.stringify(maps)),
      mapHash: hashRows(maps),
      mapsBySession: bySession,
      models: [...new Set(maps.map(row => row.model))].sort(),
      dims: [...new Set(maps.map(row => Number(row.dims)))].sort(),
      vectorCount: Number(raw.prepare('SELECT COUNT(*) AS count FROM card_vectors').get().count),
      vectorHash: vectorHash.digest('hex'),
      orphanVectors: Number(raw.prepare('SELECT COUNT(*) AS count FROM card_vectors WHERE rowid NOT IN (SELECT card_rowid FROM card_embedding_map)').get().count),
      vectorMeta: JSON.parse(JSON.stringify(raw.prepare('SELECT key, value FROM vector_meta ORDER BY key').all())),
      cardIndexHash: hashRows(raw.prepare('SELECT * FROM card_index ORDER BY rowid').all()),
      cardIndexCount: Number(raw.prepare('SELECT COUNT(*) AS count FROM card_index').get().count),
      snapshotsHash: hashRows(raw.prepare('SELECT * FROM snapshots ORDER BY session_id, id').all()),
      snapshotsCount: Number(raw.prepare('SELECT COUNT(*) AS count FROM snapshots').get().count),
    }
  } finally { raw.close() }
}

async function runPhase(name, { home, cwd, snapshotPath, sessionId, steps, pluginConfig }) {
  const requests = []
  let stepIndex = 0
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.method, 'POST')
      assert.equal(request.url, '/v1/chat/completions')
      const parts = []
      for await (const part of request) parts.push(part)
      const data = JSON.parse(Buffer.concat(parts).toString('utf8'))
      assert.equal(data.model, model, 'primary model must stay on local summarymodel')
      requests.push(data)
      const index = stepIndex++
      const step = steps[index]
      const chunk = choices => JSON.stringify({ object: 'chat.completion.chunk', id: 'rebuild-' + name + '-' + index, created: 0, model, choices })
      const delta = step ? {
        role: 'assistant',
        tool_calls: [{ index: 0, id: 'rebuild-' + name + '-call-' + index, type: 'function', function: { name: step.name, arguments: JSON.stringify(step.args) } }],
      } : { role: 'assistant', content: 'DONE' }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write('data: ' + chunk([{ index: 0, delta, finish_reason: null }]) + '\n\n')
      response.end('data: ' + chunk([{ index: 0, delta: {}, finish_reason: step ? 'tool_calls' : 'stop' }]) + '\n\ndata: [DONE]\n\n')
    } catch (error) {
      if (!response.headersSent) response.writeHead(500).end(error.message)
      else response.destroy()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseURL = 'http://127.0.0.1:' + server.address().port + '/v1'
  const patchPath = join(root, name + '.yml')
  const patch = [
    ...['settings', 'llm-deepseek', 'llm-deepseek-account', 'session-title-llm', 'deepseek-auth', 'web-search-deepseek', 'web-deepseek-api', 'llm-retry'].map(id => ({ id, disabled: true })),
    { id: 'tool-registry-native', disabled: false },
    { id: 'tool-registry-ptc', disabled: true },
    { id: 'agent-default-model', config: { provider: 'gmd', model } },
    { id: 'llm-pi-ai', config: { providers: { gmd: { api: 'openai-completions', baseURL, headers: { Authorization: 'Bearer loopback-fixture' }, models: [{ id: model, contextWindow: 65536, maxTokens: 2048 }] } } } },
    { insert: [{ id: 'staging-fixture', name: fixturePath, config: {} }] },
    { id: 'context-staging', config: { enabled: true, autoStage: true, snapshotPath, ...pluginConfig } },
  ]
  await writeFile(patchPath, JSON.stringify(patch, null, 2))
  const args = [cli, '--profile', 'headless', '--patch', patchPath, '--json', ...(sessionId ? ['--session-id', sessionId] : []), 'Run the scripted rebuild acceptance.']
  let code
  let stdout = ''
  let stderr = ''
  try {
    const child = spawn(node, args, { cwd, env: phaseEnv(home), stdio: ['ignore', 'pipe', 'pipe'], timeout: 300000 })
    child.stdout.setEncoding('utf8').on('data', text => { stdout += text })
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
    ;[code] = await once(child, 'close')
  } finally {
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
  }
  await mkdir(join(root, name), { recursive: true })
  await writeFile(join(root, name, 'requests.json'), JSON.stringify(requests, null, 2))
  await writeFile(join(root, name, 'stdout.jsonl'), stdout)
  await writeFile(join(root, name, 'stderr.txt'), stderr)
  assert.equal(code, 0, name + ' exited with ' + code + '\n' + stderr + '\n' + stdout.slice(-2000))
  let publishedSessionId = sessionId
  if (!publishedSessionId) {
    const line = stdout.split('\n').find(item => item.startsWith('{"type":"session"'))
    publishedSessionId = line ? JSON.parse(line).sessionId : undefined
    assert(publishedSessionId, 'first run did not publish a Session ID')
  }
  const toolResults = new Map()
  for (const request of requests) {
    for (const message of request.messages ?? []) {
      if (message.role === 'tool') toolResults.set(message.tool_call_id, message.content)
    }
  }
  assert.equal(requests.length, steps.length + 1, name + ' should issue one scripted final response')
  const results = steps.map((step, index) => {
    const id = 'rebuild-' + name + '-call-' + index
    assert(toolResults.has(id), 'missing tool result for ' + step.name + ' in ' + name)
    return toolResults.get(id)
  })
  return { sessionId: publishedSessionId, requests, results, stdout, stderr }
}

function phaseEnv(home) {
  const toolPath = dirname(node)
  return {
    PATH: [join(toolPath, 'bin'), toolPath, process.env.PATH ?? '/usr/bin:/bin'].join(':'),
    HOME: home, TMPDIR: home, DSH_HOME: home, DSH_AGENTS_HOME: home, DSH_TELEMETRY_DISABLED: '1',
    NO_PROXY: '127.0.0.1', XDG_CACHE_HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
    npm_config_store_dir: join(home, 'pnpm-store'),
  }
}

const summary = {}
const proxies = []
try {
  await verifyLocalRoutes()
  const home = join(root, 'home')
  const cwd = join(root, 'workspace')
  await mkdir(home, { recursive: true })
  await mkdir(cwd, { recursive: true })
  const env = phaseEnv(home)
  const install = spawn(node, [cli, 'plugin', '--profile', 'headless', 'add', 'link:' + bundle, '--offline', '--ignore-scripts'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 })
  let installLog = ''
  install.stdout.on('data', text => { installLog += text })
  install.stderr.on('data', text => { installLog += text })
  const [installCode] = await once(install, 'close')
  await writeFile(join(root, 'install.txt'), installLog)
  assert.equal(installCode, 0, installLog)
  const profile = JSON.parse(await readFile(join(home, 'profiles', 'headless', 'package.json'), 'utf8'))
  assert(profile.dsh.profile.bundles.includes('dsh-context-staging'))
  const snapshotPath = join(home, 'storages', 'context-staging', 'snapshots.sqlite')
  // Count only search, backfill and rebuild embeddings; auto recall has its own acceptance coverage.
  const basePlugin = { autoRecall: false, embeddingTimeoutMs: 5000, backfillBatchSize: 1, backfillConcurrency: 1 }

  const oldProxy = await startEmbeddingProxy({})
  proxies.push(oldProxy)
  const mainSteps = []
  for (const card of mainCards) mainSteps.push({ name: 'staging_fixture', args: {} }, { name: 'context_staging_stage', args: card })
  mainSteps.push({ name: 'context_staging_backfill', args: {} })
  mainSteps.push({ name: 'context_staging_search', args: { query: '温度', pageSize: 10, maxTokens: 5000 } })
  const mainRun = await runPhase('main-old', {
    home, cwd, snapshotPath, steps: mainSteps,
    pluginConfig: { ...basePlugin, embeddingBaseUrl: oldProxy.url, embeddingModel },
  })
  const mainSessionId = mainRun.sessionId
  const mkMainIds = mainCards.map((_, index) => {
    const match = mainRun.results[index * 2 + 1]?.match(/cs-[a-f0-9-]+/)
    assert(match, 'missing main card id at step ' + (index * 2 + 1))
    return match[0]
  })
  const oldBackfill = JSON.parse(mainRun.results[8])
  assert.equal(oldBackfill.status, 'completed')
  const oldSearch = JSON.parse(mainRun.results[9])
  assert.equal(oldSearch.searchMode, 'hybrid')
  assert.equal(oldSearch.vector.status, 'used')
  assert.equal(oldSearch.vector.model, embeddingModel)
  assert.equal(oldSearch.vector.dimensions, 768)
  assert.equal(oldSearch.results[0].id, mkMainIds[0])

  const secondSteps = []
  for (const card of secondCards) secondSteps.push({ name: 'staging_fixture', args: {} }, { name: 'context_staging_stage', args: card })
  secondSteps.push({ name: 'context_staging_backfill', args: {} })
  const secondRun = await runPhase('second-old', {
    home, cwd, snapshotPath, steps: secondSteps,
    pluginConfig: { ...basePlugin, embeddingBaseUrl: oldProxy.url, embeddingModel },
  })
  const secondSessionId = secondRun.sessionId
  assert.notEqual(secondSessionId, mainSessionId)
  const secondId = secondRun.results[1].match(/cs-[a-f0-9-]+/)?.[0]
  assert(secondId, 'missing second session card id')
  assert.equal(JSON.parse(secondRun.results[2]).status, 'completed')
  const stateOld = readDbState(snapshotPath)
  assert.equal(stateOld.mapsBySession[mainSessionId], 4)
  assert.equal(stateOld.mapsBySession[secondSessionId], 1)
  assert.equal(stateOld.vectorCount, 5)
  assert.deepEqual(stateOld.models, [embeddingModel])
  assert.deepEqual(stateOld.dims, [768])
  const oldInputs = oldProxy.requests.flatMap(request => request.inputs)
  assert.equal(oldProxy.requests.length, 6, 'old space requests: ' + JSON.stringify(oldProxy.requests.map(request => request.inputs)))
  for (const card of [...mainCards, ...secondCards]) {
    assert.equal(oldInputs.filter(input => input === cardText(card)).length, 1, 'old space embeds each card once: ' + card.task)
  }

  // Restart with the same embedding configuration and the same address.
  const beforeRestart = oldProxy.requests.length
  const restartRun = await runPhase('restart', {
    home, cwd, snapshotPath, sessionId: mainSessionId, steps: [{ name: 'context_staging_search', args: { query: '温度', pageSize: 10, maxTokens: 5000 } }],
    pluginConfig: { ...basePlugin, embeddingBaseUrl: oldProxy.url, embeddingModel },
  })
  const restarted = JSON.parse(restartRun.results[0])
  assert.equal(restarted.searchMode, 'hybrid')
  assert.equal(restarted.vector.status, 'used')
  assert.equal(restarted.vector.model, embeddingModel)
  assert.equal(restarted.vector.dimensions, 768)
  assert.equal(restarted.results[0].id, mkMainIds[0])
  const restartInputs = oldProxy.requests.slice(beforeRestart).flatMap(request => request.inputs)
  assert.deepEqual(restartInputs, ['温度'], 'restart must only embed the query, never rebuild cards')
  const stateRestart = readDbState(snapshotPath)
  assert.equal(stateRestart.mapHash, stateOld.mapHash)
  assert.equal(stateRestart.vectorHash, stateOld.vectorHash)
  assert.equal(stateRestart.vectorMeta.length > 0, true)
  assert.equal(stateRestart.cardIndexHash, stateOld.cardIndexHash)
  assert.equal(stateRestart.snapshotsHash, stateOld.snapshotsHash)

  // Change only the compatible local address for the same encoding space.
  const compatibleProxy = await startEmbeddingProxy({})
  proxies.push(compatibleProxy)
  const addressRun = await runPhase('address-change', {
    home, cwd, snapshotPath, sessionId: mainSessionId, steps: [{ name: 'context_staging_search', args: { query: '温度', pageSize: 10, maxTokens: 5000 } }],
    pluginConfig: { ...basePlugin, embeddingBaseUrl: compatibleProxy.url, embeddingModel },
  })
  const moved = JSON.parse(addressRun.results[0])
  assert.equal(moved.searchMode, 'hybrid')
  assert.equal(moved.vector.status, 'used')
  assert.equal(moved.vector.model, embeddingModel)
  assert.equal(moved.vector.dimensions, 768)
  assert.equal(moved.results[0].id, mkMainIds[0])
  assert.deepEqual(compatibleProxy.requests.flatMap(request => request.inputs), ['温度'], 'compatible address change must only embed the query')
  const stateAddress = readDbState(snapshotPath)
  assert.equal(stateAddress.mapHash, stateOld.mapHash)
  assert.equal(stateAddress.vectorHash, stateOld.vectorHash)
  assert.equal(stateAddress.cardIndexHash, stateOld.cardIndexHash)
  assert.equal(stateAddress.snapshotsHash, stateOld.snapshotsHash)

  // Switch to a different, same-dimension incompatible encoding. Keep host files for a before/after check.
  const hostBefore = await fileMap(home, rel => rel.split('/').join('/').startsWith('storages/context-staging'))
  const workspaceBefore = await fileMap(cwd)
  const incompatibleProxy = await startEmbeddingProxy({ transform: 'reverse', cardTexts: mainCardTexts, delayCardMs: 800 })
  proxies.push(incompatibleProxy)
  const switchRun = await runPhase('model-switch', {
    home, cwd, snapshotPath, sessionId: mainSessionId,
    steps: [
      { name: 'context_staging_search', args: { query: '记录', pageSize: 10, maxTokens: 5000 } },
      { name: 'context_staging_search', args: { query: '记录', pageSize: 10, maxTokens: 5000 } },
      { name: 'context_staging_read', args: { id: mkMainIds[0] } },
      { name: 'context_staging_read', args: { id: mkMainIds[0], view: 'card' } },
      { name: 'context_staging_backfill', args: {} },
      { name: 'context_staging_search', args: { query: '温度', pageSize: 10, maxTokens: 5000 } },
    ],
    pluginConfig: { ...basePlugin, embeddingBaseUrl: incompatibleProxy.url, embeddingModel: incompatibleModel },
  })
  const [duringOneRaw, duringTwoRaw, readEvidence, readCard, switchBackfillRaw, finalRaw] = switchRun.results
  const duringOne = JSON.parse(duringOneRaw)
  const duringTwo = JSON.parse(duringTwoRaw)
  const switchBackfill = JSON.parse(switchBackfillRaw)
  const finalSearch = JSON.parse(finalRaw)
  for (const [label, receipt] of [['first', duringOne], ['second', duringTwo]]) {
    assert.equal(receipt.searchMode, 'fts', label + ' mid-rebuild search must fall back to full text')
    assert.equal(receipt.vector.status, 'unavailable', label)
    assert.deepEqual(new Set(receipt.results.map(item => item.id)), new Set(mkMainIds), label + ' mid-rebuild results must retain every current-session card')
    assert(receipt.results.every(item => mainCards.some(card => item.title.includes(card.task) || item.summary.includes(card.conclusion.slice(0, 10)))))
  }
  assert(readEvidence.includes(visible), 'archived evidence must remain readable by ID during rebuild')
  assert(readCard.includes(mainCards[0].conclusion), 'card conclusion must remain readable during rebuild')
  assert.equal(switchBackfill.status, 'completed')
  assert.equal(switchBackfill.model, incompatibleModel)
  assert.equal(switchBackfill.failed, 0)
  assert.equal(switchBackfill.remaining, 0)
  assert.equal(finalSearch.searchMode, 'hybrid')
  assert.equal(finalSearch.vector.status, 'used')
  assert.equal(finalSearch.vector.backend, 'sqlite-vec')
  assert.equal(finalSearch.vector.model, incompatibleModel)
  assert.equal(finalSearch.vector.dimensions, 768)
  assert.equal(finalSearch.results[0].id, mkMainIds[0])

  const stateSwitched = readDbState(snapshotPath)
  assert.deepEqual(stateSwitched.models, [incompatibleModel])
  assert.deepEqual(stateSwitched.dims, [768])
  assert.equal(stateSwitched.mapsBySession[mainSessionId], 4)
  assert.equal(stateSwitched.mapsBySession[secondSessionId], undefined, 'other session old vectors are cleared and not rebuilt')
  assert.equal(stateSwitched.vectorCount, 4)
  assert.equal(stateSwitched.orphanVectors, 0, 'old vectors must exit the vector table')
  assert.equal(stateSwitched.cardIndexHash, stateOld.cardIndexHash, 'card conclusions and metadata preserved')
  assert.equal(stateSwitched.snapshotsHash, stateOld.snapshotsHash, 'snapshots preserved')
  assert.equal(stateSwitched.cardIndexCount, stateOld.cardIndexCount)
  assert.equal(stateSwitched.snapshotsCount, stateOld.snapshotsCount)

  const switchRequests = incompatibleProxy.requests
  const switchInputs = switchRequests.flatMap(request => request.inputs)
  assert(switchRequests.every(request => request.model === incompatibleModel), 'all switch embeddings use the new local model alias')
  for (const text of mainCardTexts) {
    assert.equal(switchInputs.filter(input => input === text).length, 1, 'each current-session card embedded exactly once: ' + text)
  }
  assert(!switchInputs.some(input => secondCards.some(card => input.includes(card.conclusion) || input.includes(card.task))), 'other session card text was not sent for rebuild')
  assert(!switchInputs.some(input => input.includes(visible) || input.includes(hidden) || input.includes('unique-visible-marker') || input.includes('record 0 temperature')), 'raw source output not embedded')
  assert.equal(incompatibleProxy.stats().maxActiveCards, 1, 'rebuild concurrency stays bounded')
  assert.equal(switchInputs.filter(input => input === '记录').length, 2, 'two mid-rebuild query embeddings')
  assert.equal(switchInputs.filter(input => input === '温度').length, 1, 'one final query embedding')
  assert.equal(switchInputs.length, 7, 'four card embeddings plus three query embeddings')

  const hostAfter = await fileMap(home, rel => rel.startsWith('storages/context-staging'))
  let hostSessionHistoryPreserved = true
  let hostProfileFilesUnchanged = true
  for (const [rel, before] of hostBefore) {
    const after = hostAfter.get(rel)
    assert(after, 'host file disappeared during rebuild: ' + rel)
    if (rel.startsWith('sessions/') && rel.endsWith('.jsonl.zstd')) {
      const oldHistory = zstdDecompressSync(before)
      const newHistory = zstdDecompressSync(after)
      assert(newHistory.length >= oldHistory.length && oldHistory.equals(newHistory.subarray(0, oldHistory.length)), 'host session history was rewritten during rebuild: ' + rel)
      continue
    }
    if (rel.startsWith('sessions/') && rel.endsWith('.lock')) continue
    // These are host-managed runtime caches derived from the host conversation itself.
    if (rel.startsWith('storages/session_projcache/') || rel.startsWith('node-compile-cache/') || rel.startsWith('pnpm/')) continue
    assert(after.equals(before), 'host file rewritten during rebuild: ' + rel)
  }
  const workspaceAfter = await fileMap(cwd)
  for (const [rel, before] of workspaceBefore) {
    assert(workspaceAfter.has(rel) && workspaceAfter.get(rel).equals(before), 'workspace file changed: ' + rel)
  }

  Object.assign(summary, {
    rebuild: true,
    mode: 'isolated headless DSH + scripted loopback responder (summarymodel route not invoked for inference) + local GMD embedding proxy',
    localRoutes: { summarymodelListed: true, embeddingModel, probeDimensions: 768, finite: true, onlineFallback: false },
    incompatibleModel,
    incompatibleEncoding: 'same 768 dimensions; local proxy applies fixed orthogonal component reversal to verified local GMD embeddings',
    mainCards: mkMainIds.length,
    oldSpace: { totalVectors: stateOld.vectorCount, mainSessionVectors: stateOld.mapsBySession[mainSessionId], secondSessionVectors: stateOld.mapsBySession[secondSessionId], models: stateOld.models, dimensions: stateOld.dims },
    restart: { searchMode: restarted.searchMode, vectorModel: restarted.vector.model, embeddingInputs: restartInputs, vectorsUnchanged: true, cardIndexAndSnapshotsUnchanged: true },
    addressChange: { searchMode: moved.searchMode, vectorModel: moved.vector.model, embeddingInputs: compatibleProxy.requests.flatMap(request => request.inputs), vectorsUnchanged: true, cardIndexAndSnapshotsUnchanged: true },
    modelSwitch: {
      midRebuildSearchModes: [duringOne.searchMode, duringTwo.searchMode],
      midRebuildVectorStatus: [duringOne.vector.status, duringTwo.vector.status],
      midRebuildResultCounts: [duringOne.results.length, duringTwo.results.length],
      evidenceReadableDuringRebuild: readEvidence.includes(visible),
      cardReadableDuringRebuild: readCard.includes(mainCards[0].conclusion),
      backfill: { status: switchBackfill.status, failed: switchBackfill.failed, remaining: switchBackfill.remaining, model: switchBackfill.model },
      finalSearch: { searchMode: finalSearch.searchMode, vectorStatus: finalSearch.vector.status, backend: finalSearch.vector.backend, model: finalSearch.vector.model, dimensions: finalSearch.vector.dimensions },
      oldModelsRemaining: stateSwitched.models.filter(item => item !== incompatibleModel).length,
      currentSessionVectors: stateSwitched.mapsBySession[mainSessionId],
      secondSessionVectors: stateSwitched.mapsBySession[secondSessionId] ?? 0,
      orphanVectors: stateSwitched.orphanVectors,
      cardIndexHashUnchanged: stateSwitched.cardIndexHash === stateOld.cardIndexHash,
      snapshotsHashUnchanged: stateSwitched.snapshotsHash === stateOld.snapshotsHash,
      cardEmbeddings: 4,
      queryEmbeddings: 3,
      maxActiveCards: incompatibleProxy.stats().maxActiveCards,
      duplicateCardEmbeddings: 0,
      otherSessionEmbedded: false,
      rawOutputEmbedded: false,
      hostSessionHistoryPreserved,
      hostProfileFilesUnchanged,
      workspaceUnchanged: true,
    },
    artifacts: root,
  })
  await writeFile(join(root, 'rebuild-summary.json'), JSON.stringify(summary, null, 2))
  console.log(JSON.stringify(summary))
} finally {
  for (const proxy of proxies.reverse()) await proxy.close()
}
