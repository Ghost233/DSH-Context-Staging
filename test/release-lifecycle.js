import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { copyBundleFiles } from './bundle-copy.js'

// Isolated rollback check: a packaged previous candidate keeps its SQLite evidence,
// the release candidate writes the file-format default, and reinstalling the old
// package still reads its own cards. No migration, no cross-format reads.
const cli = process.env.DSH_INSTALL_DIR && resolve(process.env.DSH_INSTALL_DIR, 'lib/bin.js')
assert(cli, 'Set DSH_INSTALL_DIR to the installed DSH CLI package')
const node = process.env.DSH_NODE_EXECUTABLE || process.execPath
const manifest = JSON.parse(await readFile(join(dirname(cli), '..', 'package.json'), 'utf8'))
const currentBundle = resolve(import.meta.dirname, '..')
const previousBundle = process.env.STAGING_PREVIOUS_CANDIDATE
assert(previousBundle && existsSync(join(previousBundle, 'package.json')), 'Set STAGING_PREVIOUS_CANDIDATE to a packaged previous candidate directory')
const root = await mkdtemp(join(import.meta.dirname, '.acceptance-release-'))
const fixturePath = resolve(import.meta.dirname, 'fixture.js')
const model = 'summarymodel'
const visible = '02e98a7dd4b06f2c'
const truncation = 'Output was truncated'
const spillPattern = /Full formatted result stored at: (.+?)\. Use read/
const sha256 = value => createHash('sha256').update(value).digest('hex')

async function copyCandidate(source, destination) {
  await mkdir(destination, { recursive: true })
  await copyBundleFiles(source, destination)
  const pkgBytes = await readFile(join(destination, 'package.json'))
  const pkg = JSON.parse(pkgBytes)
  return { path: destination, name: pkg.name, version: pkg.version, packageSha256: sha256(pkgBytes) }
}

const oldBundle = await copyCandidate(previousBundle, join(root, 'old-bundle'))
const newBundle = await copyCandidate(currentBundle, join(root, 'new-bundle'))
assert.equal(oldBundle.name, newBundle.name)
const oldIndex = await readFile(join(previousBundle, 'index.js'), 'utf8')
assert(oldIndex.includes('Configure an absolute context staging snapshotPath'), 'The previous candidate must be the SQLite-format package')
const newIndex = await readFile(join(currentBundle, 'index.js'), 'utf8')
assert.notEqual(sha256(oldIndex), sha256(newIndex), 'Previous and release candidates must differ')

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
const defaultEvidence = join(home, 'storages', 'context-staging', 'evidence')
const spillRoot = join(home, 'spill')
const records = join(cwd, 'records.txt')
await writeFile(records, Array.from({ length: 120 }, (_, index) => `record ${index} temperature stable checksum ${index * 127} ${index === 57 ? visible : ''}`).join('\n') + '\n')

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
function fileCardId(request) {
  return toolMessages(request).join('\n').match(/context_staging_read (cs-file-[a-f0-9-]+) /)?.[1]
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
    const wire = Buffer.concat(parts)
    assert(wire.length < 8 * 1024 * 1024, `Isolated request body grew unexpectedly: ${wire.length} bytes`)
    const data = JSON.parse(wire)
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
    // An exhausted plan must end the turn; a stray tool call would grow the request forever.
    if (action === undefined) return sendText(response, scenario.finalText ?? 'DONE')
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

const install = bundle => command([cli, 'plugin', '--profile', 'headless', 'add', 'link:' + bundle, '--offline', '--ignore-scripts'])
const installedPath = () => realpath(join(home, 'profiles', 'headless', 'node_modules', newBundle.name))

function oldStagePlan(conclusion) {
  return [
    { tool: 'staging_fixture', args: {} },
    { tool: 'context_staging_stage', args: { conclusion } },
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
  // 1. Packaged previous candidate: SQLite evidence, explicit snapshotPath.
  const installOld = await install(oldBundle.path)
  await writeFile(join(root, 'install-old.log'), installOld.stdout + installOld.stderr)
  assert.equal(installOld.code, 0, installOld.stderr || installOld.stdout)
  assert.equal(await installedPath(), await realpath(oldBundle.path), 'The isolated profile must link the previous package')
  const oldPatch = await writePatch('old.yml', [...baseOverlay(),
    { id: 'context-staging', config: { enabled: true, autoStage: false, snapshotPath } }])
  const oldRun = await runScenario('old-install', oldPatch, ['Run the old candidate staging scenario.'], oldStagePlan('Old candidate staged the temperature records.'))
  assert.equal(oldRun.requests.length, 4)
  assert(toolNames(oldRun.requests[0]).includes('context_staging_stage') && toolNames(oldRun.requests[0]).includes('context_staging_read'))
  const oldOriginal = resultFor(oldRun.requests[1], 'staging_fixture')
  assert(oldOriginal?.includes(visible) && oldOriginal.includes(truncation))
  const oldCardId = savedId(oldRun.requests[2])
  assert(oldCardId, 'Old candidate did not save a card')
  assert.equal(resultFor(oldRun.requests[3], 'context_staging_read'), oldOriginal)
  assert(existsSync(snapshotPath), 'The previous package must create its SQLite database')
  {
    const connection = new DatabaseSync(snapshotPath, { readOnly: true })
    try {
      const row = connection.prepare('SELECT id, card FROM snapshots WHERE session_id = ? AND id = ?').get(oldRun.sessionId, oldCardId)
      assert(row?.card.includes('Old candidate staged the temperature records.'))
    } finally { connection.close() }
  }
  const oldDatabaseBefore = await readFile(snapshotPath)

  // 2. Release candidate with no storage configuration: file-format default.
  const upgrade = await install(newBundle.path)
  await writeFile(join(root, 'upgrade.log'), upgrade.stdout + upgrade.stderr)
  assert.equal(upgrade.code, 0, upgrade.stderr || upgrade.stdout)
  assert.equal(await installedPath(), await realpath(newBundle.path), 'Installed package must resolve to the release candidate')
  const newPatch = await writePatch('new.yml', [...baseOverlay(),
    { id: 'context-staging', config: { enabled: true, autoStage: true, finalAnswerTools: ['read'], finalAnswerRetain: { read: [] } } }])
  const first = await runScenario('new-default-save', newPatch, ['Save one result with the default file storage.'],
    [{ tool: 'read', args: { file_path: records } }, { text: 'Staged automatically.' }])
  assert.equal(first.requests.length, 2, 'The default-format save needs the source request and the reply request')
  assert(toolNames(first.requests[0]).some(name => name === 'context_staging_read'))
  const firstOriginal = resultFor(first.requests[1], 'read')
  assert(firstOriginal?.includes(visible), 'The original display must reach the model first')
  assert(existsSync(defaultEvidence), 'The default file storage must live under storages/context-staging/evidence')
  const cards = (await readdir(defaultEvidence)).filter(name => /^[a-f0-9]{64}-cs-file-.*[.]json$/.test(name))
  assert.equal(cards.length, 1, 'One default-format card must be written')
  const storedCard = JSON.parse(await readFile(join(defaultEvidence, cards[0]), 'utf8'))
  assert(storedCard.id?.startsWith('cs-file-'))
  assert.deepEqual(await readFile(snapshotPath), oldDatabaseBefore, 'The previous SQLite database must stay byte-identical')

  const reopen = await runScenario('new-default-reopen', newPatch, ['--session-id', first.sessionId, 'Read the default-format card.'],
    [request => ({ tool: 'context_staging_read', args: { id: fileCardId(request), part: 1 } }), { text: 'Readback complete.' }])
  assert.equal(reopen.sessionId, first.sessionId)
  const reopenedCardId = fileCardId(reopen.requests[0])
  assert.equal(reopenedCardId, storedCard.id, 'The reopened request must carry the saved file-format card')
  assert.equal(resultFor(reopen.requests[1], 'context_staging_read'), firstOriginal, 'File-format readback must be verbatim')
  assert(!JSON.stringify(reopen.requests[0].messages).includes('Saved output ' + oldCardId), 'The previous SQLite card must not be read as a new-format card')

  // 3. A previous-format identifier is refused rather than reinterpreted.
  const legacyId = await runScenario('new-default-legacy-id', newPatch, ['--session-id', first.sessionId, 'Try the previous card identifier.'],
    [{ tool: 'context_staging_read', args: { id: oldCardId, part: 1 } }, { text: 'Legacy identifier refused.' }])
  const legacyResult = resultFor(legacyId.requests[1], 'context_staging_read')
  assert.match(legacyResult, /Saved output ID not found in this session/i, 'A previous-format identifier must be rejected explicitly')
  assert(!legacyResult.includes('Old candidate staged the temperature records.'), 'The previous database must not be read through a new-format call')
  assert.deepEqual(await readFile(snapshotPath), oldDatabaseBefore)
  const evidenceBeforeRollback = await treeManifest(defaultEvidence)

  // 4. Rollback: reinstall the packaged previous candidate and read its own card.
  const rollback = await install(oldBundle.path)
  await writeFile(join(root, 'rollback.log'), rollback.stdout + rollback.stderr)
  assert.equal(rollback.code, 0, rollback.stderr || rollback.stdout)
  assert.equal(await installedPath(), await realpath(oldBundle.path), 'Rollback must restore the previous package')
  const rollbackRun = await runScenario('rollback-read-old-card', oldPatch, ['--session-id', oldRun.sessionId, 'Read the card saved before the upgrade.'],
    [{ tool: 'context_staging_read', args: { id: oldCardId } }, { text: 'Rollback complete.' }])
  assert.equal(rollbackRun.sessionId, oldRun.sessionId)
  assert.equal(resultFor(rollbackRun.requests[1], 'context_staging_read'), oldOriginal, 'The previous package must still read its own evidence verbatim')
  assert.deepEqual(await readFile(snapshotPath), oldDatabaseBefore, 'Rollback must not rewrite the previous database')
  assert.deepEqual(await treeManifest(defaultEvidence), evidenceBeforeRollback, 'Rollback must not touch new-format evidence')
  assert(JSON.stringify(rollbackRun.requests[0].messages).includes('Old candidate staged the temperature records.'), 'The previous candidate host history must survive the upgrade and rollback')

  // 5. Reinstall the release package before checking uninstall.
  const reinstallNew = await install(newBundle.path)
  await writeFile(join(root, 'reinstall-new.log'), reinstallNew.stdout + reinstallNew.stderr)
  assert.equal(reinstallNew.code, 0, reinstallNew.stderr || reinstallNew.stdout)
  assert.equal(await installedPath(), await realpath(newBundle.path))
  const spillPatch = await writePatch('spill.yml', [...baseOverlay({ spill: true }),
    { id: 'context-staging', config: { enabled: true, autoStage: true, finalAnswerTools: ['staging_fixture'], finalAnswerRetain: { staging_fixture: [] } } }])
  const spillRun = await runScenario('spill-before-uninstall', spillPatch, ['Run the release candidate spill scenario.'],
    [{ tool: 'staging_fixture', args: {} }, { text: 'Spill preview saved.' }])
  const spillOriginal = resultFor(spillRun.requests[1], 'staging_fixture')
  assert(spillOriginal?.includes('Full formatted result stored at: ') && spillOriginal.includes('Omitted '), 'Official Spill preview was not produced')
  assert(!spillOriginal.includes(visible))
  const locator = spillLocator(spillOriginal)
  assert(locator && isAbsolute(locator), 'Official Spill locator missing')
  const realSpillFile = await realpath(locator)
  const localSpill = relative(await realpath(spillRoot), realSpillFile)
  assert(localSpill && !localSpill.startsWith('..' + sep) && localSpill !== '..' && !isAbsolute(localSpill), 'Spill target must stay inside the isolated root')
  const spillStored = await readFile(realSpillFile, 'utf8')
  assert(spillStored.includes(visible) && spillStored.includes(truncation))

  const officialBefore = {
    spill: await treeManifest(spillRoot),
    sessions: await treeManifest(join(home, 'sessions')),
    projections: await treeManifest(join(home, 'storages', 'session_projcache')),
  }
  const pluginBefore = { database: await readFile(snapshotPath), evidence: await treeManifest(defaultEvidence) }
  const remove = await command([cli, 'plugin', '--profile', 'headless', 'remove', newBundle.name])
  await writeFile(join(root, 'uninstall.log'), remove.stdout + remove.stderr)
  assert.equal(remove.code, 0, remove.stderr || remove.stdout)
  const profileRemoved = JSON.parse(await readFile(join(home, 'profiles', 'headless', 'package.json'), 'utf8'))
  assert(!profileRemoved.dsh.profile.bundles.includes(newBundle.name), 'Bundle must be removed from the isolated profile')
  assert(!(profileRemoved.dependencies ?? {})[newBundle.name], 'Dependency must be removed from the isolated profile')
  const linkResidue = existsSync(join(home, 'profiles', 'headless', 'node_modules', newBundle.name))
  assert.deepEqual(await treeManifest(spillRoot), officialBefore.spill, 'Uninstall must not modify official Spill assets')
  assert.deepEqual(await treeManifest(join(home, 'sessions')), officialBefore.sessions, 'Uninstall must not modify host session logs')
  assert.deepEqual(await treeManifest(join(home, 'storages', 'session_projcache')), officialBefore.projections, 'Uninstall must not modify official projection caches')
  assert.deepEqual(await readFile(snapshotPath), pluginBefore.database, 'Uninstall must not modify the previous plugin database')
  assert.deepEqual(await treeManifest(defaultEvidence), pluginBefore.evidence, 'Uninstall must not delete file-format evidence')

  // 6. Host-native behavior after uninstall.
  const nativeSpillPatch = await writePatch('native-spill.yml', baseOverlay({ spill: true }))
  const nativeSpillRun = await runScenario('native-spill-after-uninstall', nativeSpillPatch, ['Run the native Spill scenario without the plugin.'], [
    { tool: 'staging_fixture', args: {} },
    request => {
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
  assert.equal(await readFile(realSpillFile, 'utf8'), spillStored, 'Native read must not alter the official Spill file')

  const reopenHost = await runScenario('reopen-before-uninstall-session', nativeSpillPatch, ['--session-id', spillRun.sessionId, 'Report after reopening without the plugin.'], [{ text: 'REOPENED-WITHOUT-PLUGIN' }])
  assert.equal(reopenHost.sessionId, spillRun.sessionId)
  assert(!toolNames(reopenHost.requests[0]).some(name => name.startsWith('context_staging_')))
  assert(JSON.stringify(reopenHost.requests[0].messages).includes('Spill preview saved.'), 'Host session history saved through the plugin must remain readable after uninstall')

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
    releaseCandidate: { dshVersion: manifest.version, node: process.version, current: newBundle, previous: oldBundle },
    previousCandidate: { code: installOld.code, database: relative(home, snapshotPath), cardId: oldCardId, requests: oldRun.requests.length, originalBytes: Buffer.byteLength(oldOriginal) },
    releaseCandidateDefault: { code: upgrade.code, storage: relative(home, defaultEvidence), cardId: storedCard.id, previousDatabaseUnchanged: true, legacyIdentifierRejected: true, reopenedCardId, readbackExact: true },
    rollback: { code: rollback.code, sessionId: rollbackRun.sessionId, previousCardReadable: true, previousDatabaseUnchanged: true, newEvidenceUnchanged: true },
    uninstall: { code: remove.code, bundleRemoved: true, nodeModulesLinkResidueAfterPnpmRemove: linkResidue, officialAssetsUnchanged: true, pluginDataUnchanged: true,
      officialFiles: { spill: Object.keys(officialBefore.spill).length, sessions: Object.keys(officialBefore.sessions).length, projections: Object.keys(officialBefore.projections).length } },
    afterUninstall: {
      nativeSpill: { code: nativeSpillRun.code, sessionId: nativeSpillRun.sessionId, previewUnchanged: true, explicitReadBytes: Buffer.byteLength(nativeRead), pluginToolsAbsent: true },
      reopenSavedSession: { code: reopenHost.code, sessionId: reopenHost.sessionId, historyPreserved: true },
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
