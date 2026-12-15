import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const cli = process.env.DSH_INSTALL_DIR && resolve(process.env.DSH_INSTALL_DIR, 'lib/bin.js')
assert(cli, 'Set DSH_INSTALL_DIR to the installed DSH CLI package')
const node = process.env.DSH_NODE_EXECUTABLE || process.execPath
const manifest = JSON.parse(await readFile(join(dirname(cli), '..', 'package.json'), 'utf8'))
const root = await mkdtemp(join(import.meta.dirname, '.acceptance-release-'))
const currentBundle = resolve(import.meta.dirname, '..')
const previousBundle = process.env.STAGING_PREVIOUS_CANDIDATE || resolve(import.meta.dirname, '..', '..', '18-quota-pause')
assert(existsSync(join(previousBundle, 'package.json')), 'Set STAGING_PREVIOUS_CANDIDATE to a confirmed previous candidate directory')
const fixturePath = resolve(import.meta.dirname, 'fixture.js')
const model = 'summarymodel'
const visible = '02e98a7dd4b06f2c'
const truncation = 'Output was truncated'
const spillPattern = /Full formatted result stored at: (.+?)\. Use read/
const sha256 = value => createHash('sha256').update(value).digest('hex')

async function copyCandidate(source, destination) {
  await mkdir(join(destination, 'locale'), { recursive: true })
  for (const name of ['package.json', 'index.js', 'client.js', 'cordis.patch.yml', 'icon.svg', 'README.md']) {
    if (existsSync(join(source, name))) await cp(join(source, name), join(destination, name))
  }
  for (const name of await readdir(join(source, 'locale'))) {
    if (name.endsWith('.json')) await cp(join(source, 'locale', name), join(destination, 'locale', name))
  }
  const pkgBytes = await readFile(join(destination, 'package.json'))
  const pkg = JSON.parse(pkgBytes)
  const index = await readFile(join(destination, 'index.js'))
  return {
    path: destination, name: pkg.name, version: pkg.version, engines: pkg.engines,
    exports: Object.keys(pkg.exports ?? {}), files: pkg.files,
    hasClient: existsSync(join(destination, 'client.js')),
    indexBytes: index.length, indexSha256: sha256(index), packageSha256: sha256(pkgBytes),
  }
}

const oldBundle = await copyCandidate(previousBundle, join(root, 'old-bundle'))
const newBundle = await copyCandidate(currentBundle, join(root, 'new-bundle'))
assert.equal(oldBundle.name, newBundle.name)
assert.notEqual(oldBundle.indexSha256, newBundle.indexSha256, 'Previous candidate must differ from the release candidate')
assert(newBundle.hasClient && newBundle.exports.includes('./client'))
const oldIndexText = await readFile(join(previousBundle, 'index.js'), 'utf8')
assert(!oldIndexText.includes("name: 'context_staging_search'"), 'Previous candidate must predate search/review/recall')
assert(newBundle.indexBytes > oldBundle.indexBytes)

const home = join(root, 'home')
const cwd = join(root, 'workspace')
await mkdir(home, { recursive: true })
await mkdir(cwd, { recursive: true })
const toolPath = dirname(node)
const env = {
  PATH: [join(toolPath, 'bin'), toolPath, process.env.PATH ?? '/usr/bin:/bin'].join(delimiter),
  HOME: home, TMPDIR: home, DSH_HOME: home, DSH_AGENTS_HOME: home, DSH_TELEMETRY_DISABLED: '1',
  NO_PROXY: '127.0.0.1', XDG_CACHE_HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
  npm_config_store_dir: join(home, 'pnpm-store'),
}
const snapshotPath = join(home, 'storages', 'context-staging', 'snapshots.sqlite')
const spillRoot = join(home, 'spill')

async function command(args, { timeout = 60000 } = {}) {
  const started = performance.now()
  const child = spawn(node, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', text => { stdout += text })
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
  const [code, signal] = await once(child, 'close')
  return { code, signal, stdout, stderr, elapsedMs: Math.round(performance.now() - started) }
}

function chunk(payload) {
  return 'data: ' + JSON.stringify({ object: 'chat.completion.chunk', id: 'release-fixture', created: 0, model, choices: [{ index: 0, ...payload }] }) + '\n\n'
}
function sendTool(response, step, name, args) {
  const delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'release-call-' + step, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  response.write(chunk({ delta, finish_reason: null }))
  response.end(chunk({ delta: {}, finish_reason: 'tool_calls' }) + 'data: [DONE]\n\n')
}
function sendText(response, text, finish = 'stop') {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  response.write(chunk({ delta: { role: 'assistant', content: text }, finish_reason: null }))
  response.end(chunk({ delta: {}, finish_reason: finish }) + 'data: [DONE]\n\n')
}
function toolMessages(request) {
  return request.messages.filter(message => message.role === 'tool').map(message => typeof message.content === 'string' ? message.content : JSON.stringify(message.content))
}
function toolNames(request) {
  return (request.tools ?? []).map(tool => tool.function?.name ?? tool.name).filter(Boolean)
}
function resultFor(request, name) {
  const ids = new Set(request.messages.flatMap(message => message.tool_calls ?? []).filter(call => call.function?.name === name).map(call => call.id))
  return request.messages.findLast(message => message.role === 'tool' && ids.has(message.tool_call_id))?.content
}
function savedId(request) {
  return toolMessages(request).join('\n').match(/Saved output (cs-[a-f0-9-]+)/)?.[1]
}
function spillLocator(text) {
  return text?.match(spillPattern)?.[1]
}
function digestLocator(text) {
  return text?.replace(spillPattern, '<isolated locator>')
}
async function treeManifest(path, base = path) {
  const entries = {}
  async function walk(dir) {
    let list
    try { list = await readdir(dir, { withFileTypes: true }) } catch (error) { if (error.code === 'ENOENT') return; throw error }
    for (const entry of list.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) {
        const bytes = await readFile(full)
        entries[relative(base, full)] = { bytes: bytes.length, sha256: sha256(bytes) }
      }
    }
  }
  await walk(path)
  return entries
}
function sessionIdOf(stdout) {
  return JSON.parse(stdout.split('\n').find(line => line.startsWith('{"type":"session"')) ?? '{}').sessionId
}

let scenario
const server = createServer(async (request, response) => {
  try {
    assert.equal(request.method, 'POST')
    assert.equal(request.url, '/v1/chat/completions')
    const parts = []
    for await (const part of request) parts.push(part)
    const data = JSON.parse(Buffer.concat(parts))
    assert.equal(data.model, model)
    assert(scenario, 'A scenario must be active')
    const lastText = JSON.stringify(data.messages.at(-1)?.content ?? '')
    if (lastText.includes('Output only the checkpoint text')) {
      scenario.summaryRequests.push(data)
      return sendText(response, 'Native checkpoint after plugin uninstall.')
    }
    scenario.requests.push(data)
    const step = scenario.nextStep++
    const action = scenario.plan[step]
    if (action === undefined) return sendTool(response, step, 'never', {})
    if (action === 'DONE') return sendText(response, scenario.finalText ?? 'DONE')
    if (typeof action === 'object' && action.text) return sendText(response, action.text)
    const chosen = typeof action === 'function' ? action(data, scenario) : action
    if (chosen.text !== undefined) return sendText(response, chosen.text)
    return sendTool(response, step, chosen.tool, chosen.args)
  } catch (error) {
    if (response.headersSent) response.destroy()
    else response.writeHead(500).end(error.message)
  }
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const baseURL = 'http://127.0.0.1:' + server.address().port + '/v1'

const disabled = ['settings', 'llm-deepseek', 'llm-deepseek-account', 'session-title-llm', 'deepseek-auth', 'web-search-deepseek', 'web-deepseek-api', 'llm-retry']
function baseOverlay({ spill = false, prune = false, compaction = false, fixtureConfig = {} } = {}) {
  return [
    ...disabled.map(id => ({ id, disabled: true })),
    { id: 'tool-registry-native', disabled: false },
    { id: 'tool-registry-ptc', disabled: true },
    { id: 'agent-default-model', config: { provider: 'gmd', model } },
    { id: 'llm-pi-ai', config: { providers: { gmd: { api: 'openai-completions', baseURL, headers: { Authorization: 'Bearer loopback-fixture' }, models: [{ id: model, contextWindow: 65536, maxTokens: 2048 }] } } } },
    { insert: [{ id: 'staging-fixture', name: fixturePath, config: fixtureConfig }] },
    ...(spill ? [
      { id: 'spill-policy', config: { maxInlineTokens: 500 } },
      { id: 'spill-local', config: { root: spillRoot, cleanupPeriodDays: 0 } },
    ] : []),
    ...(prune ? [{ id: 'tool-result-pruner', config: { thresholdChars: 3200, headChars: 800, tailChars: 800 } }] : []),
    ...(compaction ? [
      { id: 'compaction-basic', disabled: false, config: { auto: true, thresholdRatio: 0.45, retainTokens: 200, headroomTokens: 4096, maxTokens: 1024, summarizationProvider: 'gmd', summarizationModel: model } },
      { id: 'tool-result-pruner', config: { thresholdChars: 3200, headChars: 800, tailChars: 800 } },
    ] : []),
  ]
}
async function writePatch(name, rows) {
  const path = join(home, name)
  await writeFile(path, JSON.stringify(rows, null, 2))
  return path
}
async function runScenario(name, patch, args, plan, options = {}) {
  const state = { name, requests: [], summaryRequests: [], nextStep: 0, plan, finalText: options.finalText, state: {} }
  scenario = state
  const started = performance.now()
  let result
  try {
    result = await command([cli, '--profile', 'headless', '--patch', patch, '--json', ...args], { timeout: 300000 })
  } finally {
    scenario = undefined
  }
  result.elapsedMs = Math.round(performance.now() - started)
  const dir = join(root, 'runs', name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'stdout.jsonl'), result.stdout)
  await writeFile(join(dir, 'stderr.txt'), result.stderr)
  await writeFile(join(dir, 'requests.json'), JSON.stringify(state.requests, null, 2))
  await writeFile(join(dir, 'summary-requests.json'), JSON.stringify(state.summaryRequests, null, 2))
  await writeFile(join(dir, 'process.json'), JSON.stringify({ code: result.code, signal: result.signal, elapsedMs: result.elapsedMs }, null, 2))
  assert.equal(result.code, 0, result.stderr || result.stdout)
  const sessionId = sessionIdOf(result.stdout)
  assert(sessionId, 'Host did not publish an isolated Session ID')
  return { ...result, sessionId, requests: state.requests, summaryRequests: state.summaryRequests }
}

function planStageRun() {
  return [
    { tool: 'staging_fixture', args: {} },
    { tool: 'context_staging_stage', args: { conclusion: 'Old candidate staged the temperature records.' } },
    (request, state) => {
      const id = savedId(request)
      assert(id, 'Stage acknowledgement must reach the next request')
      state.state.cardId = id
      return { tool: 'context_staging_read', args: { id } }
    },
    'DONE',
  ]
}

try {
  // 1. Install previous confirmed candidate with the official CLI.
  const installOld = await command([cli, 'plugin', '--profile', 'headless', 'add', 'link:' + oldBundle.path, '--offline', '--ignore-scripts'])
  await writeFile(join(root, 'install-old.log'), installOld.stdout + installOld.stderr)
  assert.equal(installOld.code, 0, installOld.stderr || installOld.stdout)
  const profilePath = join(home, 'profiles', 'headless', 'package.json')
  const profileOld = JSON.parse(await readFile(profilePath, 'utf8'))
  assert(profileOld.dsh.profile.bundles.includes(newBundle.name))
  assert(profileOld.dependencies[newBundle.name].includes(oldBundle.path), 'Old candidate must be linked in the isolated profile')
  const linkedOld = await realpath(join(home, 'profiles', 'headless', 'node_modules', newBundle.name))
  assert.equal(linkedOld, await realpath(oldBundle.path))

  const oldPatch = await writePatch('old.yml', [
    ...baseOverlay(),
    { id: 'context-staging', config: { enabled: true, autoStage: false, snapshotPath } },
  ])
  const oldRun = await runScenario('old-install', oldPatch, ['Run the old candidate staging scenario.'], planStageRun())
  assert(oldRun.requests.length === 4)
  assert(toolNames(oldRun.requests[0]).includes('context_staging_stage') && toolNames(oldRun.requests[0]).includes('context_staging_read'))
  assert(!toolNames(oldRun.requests[0]).includes('context_staging_search'))
  const oldOriginal = resultFor(oldRun.requests[1], 'staging_fixture')
  assert(oldOriginal?.includes(visible) && oldOriginal.includes(truncation))
  const oldCardId = savedId(oldRun.requests[2])
  assert(oldCardId, 'Old candidate did not save a card')
  assert(resultFor(oldRun.requests[2], 'staging_fixture')?.includes('Context staging card ' + oldCardId))
  assert.equal(resultFor(oldRun.requests[3], 'context_staging_read'), oldOriginal)
  assert(existsSync(snapshotPath), 'Old candidate SQLite database must exist')
  {
    const connection = new DatabaseSync(snapshotPath, { readOnly: true })
    try {
      const row = connection.prepare('SELECT id, card FROM snapshots WHERE session_id = ? AND id = ?').get(oldRun.sessionId, oldCardId)
      assert(row?.card.includes('Old candidate staged the temperature records.'))
    } finally { connection.close() }
  }

  // 2. Upgrade the same isolated profile to the release candidate.
  const profileBeforeUpgrade = await readFile(profilePath, 'utf8')
  const upgrade = await command([cli, 'plugin', '--profile', 'headless', 'add', 'link:' + newBundle.path, '--offline', '--ignore-scripts'])
  const profileAfterUpgradeRaw = await readFile(profilePath, 'utf8')
  await writeFile(join(root, 'upgrade.log'), upgrade.stdout + upgrade.stderr)
  assert.equal(upgrade.code, 0, upgrade.stderr || upgrade.stdout)
  const profileAfterUpgrade = JSON.parse(await readFile(profilePath, 'utf8'))
  assert(profileAfterUpgrade.dsh.profile.bundles.filter(name => name === newBundle.name).length === 1)
  assert(profileAfterUpgrade.dependencies[newBundle.name].includes(newBundle.path), 'Profile must link the new candidate after upgrade')
  const linkedNew = await realpath(join(home, 'profiles', 'headless', 'node_modules', newBundle.name))
  assert.equal(linkedNew, await realpath(newBundle.path), 'Installed package must resolve to the release candidate')
  assert.equal(JSON.parse(await readFile(join(linkedNew, 'package.json'), 'utf8')).exports['./client'], './client.js')

  const upgradedPatch = await writePatch('upgraded.yml', [
    ...baseOverlay(),
    { id: 'context-staging', config: { enabled: true, autoStage: false, snapshotPath } },
  ])
  const upgradeRun = await runScenario('upgrade-reopen', upgradedPatch, ['--session-id', oldRun.sessionId, 'Search and read the card saved before upgrade.'], [
    { tool: 'context_staging_search', args: { query: 'temperature records' } },
    () => ({ tool: 'context_staging_read', args: { id: oldCardId } }),
    'DONE',
  ])
  assert.equal(upgradeRun.sessionId, oldRun.sessionId)
  const upgradeTools = toolNames(upgradeRun.requests[0])
  assert(upgradeTools.includes('context_staging_search') && upgradeTools.includes('context_staging_backfill'))
  const searchRaw = resultFor(upgradeRun.requests[1], 'context_staging_search')
  assert(searchRaw?.includes(oldCardId), 'Search after upgrade must find the previously saved card')
  assert(searchRaw.includes('Old candidate staged the temperature records.') || searchRaw.includes('temperature records'))
  assert.equal(resultFor(upgradeRun.requests[2], 'context_staging_read'), oldOriginal, 'Readback after upgrade must be verbatim')

  // 3. Trigger official Spill on the upgraded candidate and keep its assets as controls.
  const spillPatch = await writePatch('spill.yml', [
    ...baseOverlay({ spill: true }),
    { id: 'context-staging', config: { enabled: true, autoStage: false, snapshotPath } },
  ])
  const spillPlan = [
    { tool: 'staging_fixture', args: {} },
    { tool: 'context_staging_stage', args: { conclusion: 'Release candidate staged the spilled preview.' } },
    (request, state) => {
      const id = savedId(request)
      assert(id, 'Stage acknowledgement missing in spill scenario')
      state.state.cardId = id
      return { tool: 'context_staging_read', args: { id } }
    },
    'DONE',
  ]
  const spillRun = await runScenario('spill-before-uninstall', spillPatch, ['Run the release candidate spill scenario.'], spillPlan)
  const spillOriginal = resultFor(spillRun.requests[1], 'staging_fixture')
  assert(spillOriginal?.includes('Full formatted result stored at: ') && spillOriginal.includes('Omitted '), 'Official Spill preview was not produced')
  assert(!spillOriginal.includes(visible))
  const locator = spillLocator(spillOriginal)
  assert(locator && isAbsolute(locator), 'Official Spill locator missing')
  const realSpillRoot = await realpath(spillRoot)
  const realSpillFile = await realpath(locator)
  const localSpill = relative(realSpillRoot, realSpillFile)
  assert(localSpill && !localSpill.startsWith('..' + sep) && localSpill !== '..' && !isAbsolute(localSpill), 'Spill target must stay inside isolated root')
  const spillStored = await readFile(realSpillFile, 'utf8')
  assert(spillStored.includes(visible) && spillStored.includes(truncation))
  const cardIdAfter = savedId(spillRun.requests[2])
  assert(cardIdAfter && resultFor(spillRun.requests[2], 'staging_fixture')?.includes('Context staging card ' + cardIdAfter))
  assert.equal(resultFor(spillRun.requests[3], 'context_staging_read'), spillOriginal)

  const officialBefore = {
    spill: await treeManifest(spillRoot),
    sessions: await treeManifest(join(home, 'sessions')),
    projections: await treeManifest(join(home, 'storages', 'session_projcache')),
  }
  assert(Object.keys(officialBefore.spill).length === 1)
  const pluginDbBefore = await readFile(snapshotPath)

  // 4. Uninstall with the official CLI.
  const remove = await command([cli, 'plugin', '--profile', 'headless', 'remove', newBundle.name])
  await writeFile(join(root, 'uninstall.log'), remove.stdout + remove.stderr)
  assert.equal(remove.code, 0, remove.stderr || remove.stdout)
  const profileRemoved = JSON.parse(await readFile(profilePath, 'utf8'))
  assert(!profileRemoved.dsh.profile.bundles.includes(newBundle.name), 'Bundle must be removed from the isolated profile')
  assert(!(profileRemoved.dependencies ?? {})[newBundle.name], 'Dependency must be removed from the isolated profile')
  const linkResidue = existsSync(join(home, 'profiles', 'headless', 'node_modules', newBundle.name))
  const officialAfter = {
    spill: await treeManifest(spillRoot),
    sessions: await treeManifest(join(home, 'sessions')),
    projections: await treeManifest(join(home, 'storages', 'session_projcache')),
  }
  assert.deepEqual(officialAfter, officialBefore, 'Uninstall must not modify official spill, session, or projection assets')
  assert.deepEqual(await readFile(snapshotPath), pluginDbBefore, 'Uninstall must not modify plugin-owned SQLite data')

  // 5. Native tools, official Spill, session reopen, pruning, and compaction after uninstall.
  const nativeSpillPatch = await writePatch('native-spill.yml', baseOverlay({ spill: true }))
  const nativeSpillRun = await runScenario('native-spill-after-uninstall', nativeSpillPatch, ['Run the native Spill scenario without the plugin.'], [
    { tool: 'staging_fixture', args: {} },
    (request) => {
      const preview = resultFor(request, 'staging_fixture')
      const target = spillLocator(preview)
      assert(target, 'Post-uninstall native preview did not carry a Spill locator')
      return { tool: 'read', args: { file_path: target } }
    },
    'DONE',
  ])
  const nativeToolsBefore = toolNames(nativeSpillRun.requests[0])
  assert(!nativeToolsBefore.some(name => name.startsWith('context_staging_')))
  assert(nativeToolsBefore.includes('staging_fixture') && nativeToolsBefore.includes('read'))
  const nativePreview = resultFor(nativeSpillRun.requests[1], 'staging_fixture')
  assert(nativePreview?.includes('Full formatted result stored at: ') && nativePreview.includes('Omitted '))
  assert.equal(digestLocator(nativePreview), digestLocator(spillOriginal), 'Native Spill preview changed after plugin uninstall')
  const nativeRead = resultFor(nativeSpillRun.requests[2], 'read')
  assert(nativeRead?.includes(visible) && nativeRead.includes(truncation), 'Native explicit read failed after uninstall')
  assert((await readFile(realSpillFile, 'utf8')) === spillStored, 'Native read must not alter the original official spill file')

  const reopenPatch = await writePatch('reopen.yml', baseOverlay({ spill: true }))
  const reopenRun = await runScenario('reopen-before-uninstall-session', reopenPatch, ['--session-id', spillRun.sessionId, 'Report after reopening without the plugin.'], [{ text: 'REOPENED-WITHOUT-PLUGIN' }])
  assert.equal(reopenRun.sessionId, spillRun.sessionId)
  assert(!toolNames(reopenRun.requests[0]).some(name => name.startsWith('context_staging_')))
  const reopenedBody = JSON.stringify(reopenRun.requests[0].messages)
  assert(reopenedBody.includes('Release candidate staged the spilled preview.'), 'Host session history saved through the plugin must remain readable after uninstall')

  const compactionPatch = await writePatch('native-compaction.yml', baseOverlay({ compaction: true, fixtureConfig: { nativeHandoff: true } }))
  const compactionRun = await runScenario('native-compaction-after-uninstall', compactionPatch, ['Run the native compaction scenario without the plugin.'], [
    { tool: 'staging_fixture', args: {} },
    { tool: 'staging_pressure_fixture', args: {} },
    'DONE',
  ])
  assert(!toolNames(compactionRun.requests[0]).some(name => name.startsWith('context_staging_')))
  assert(compactionRun.summaryRequests.length >= 1, 'Native compaction did not call the summarization model after uninstall')
  assert(JSON.stringify(compactionRun.requests.at(-1).messages).includes('Native checkpoint after plugin uninstall.'), 'Native compaction checkpoint missing from request')
  assert.match(compactionRun.stderr, /"event":"compaction\/prune","failed":false/, 'Native pruning did not occur during pressure handling after uninstall')
  assert.match(compactionRun.stderr, /"event":"compaction\/summary","failed":false/, 'Native summarization did not succeed after uninstall')

  const summary = {
    releaseCandidate: { dshVersion: manifest.version, node: process.version, expected: newBundle, previous: oldBundle },
    install: { code: installOld.code, profileBeforeUpgradeOk: profileOld.dsh.profile.bundles.includes(newBundle.name), linkedOld },
    oldRun: { code: oldRun.code, sessionId: oldRun.sessionId, cardId: oldCardId, requests: oldRun.requests.length, originalBytes: Buffer.byteLength(oldOriginal) },
    upgrade: { code: upgrade.code, linkedNew, profileManifestUpdated: profileBeforeUpgrade !== profileAfterUpgradeRaw, sessionId: upgradeRun.sessionId, searchFoundOldCard: true, readbackExact: true, toolsAdded: ['context_staging_search', 'context_staging_backfill'] },
    uninstall: { code: remove.code, bundleRemoved: true, nodeModulesLinkResidueAfterPnpmRemove: linkResidue, officialAssetsUnchanged: true, pluginDatabaseUnchanged: true, officialFiles: { spill: Object.keys(officialBefore.spill).length, sessions: Object.keys(officialBefore.sessions).length, projections: Object.keys(officialBefore.projections).length } },
    afterUninstall: {
      nativeSpill: { code: nativeSpillRun.code, sessionId: nativeSpillRun.sessionId, previewUnchanged: true, explicitReadBytes: Buffer.byteLength(nativeRead), pluginToolsAbsent: true },
      reopenSavedSession: { code: reopenRun.code, sessionId: reopenRun.sessionId, historyPreserved: true },
      nativeCompaction: { code: compactionRun.code, sessionId: compactionRun.sessionId, summaryRequests: compactionRun.summaryRequests.length, checkpointPresent: true, pruneEvent: true, summaryEvent: true },
    },
    artifacts: root,
  }
  await writeFile(join(root, 'summary.json'), JSON.stringify(summary, null, 2))
  console.log(JSON.stringify(summary))
} finally {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
}
