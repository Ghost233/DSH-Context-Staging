import { existsSync, readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, realpath, stat, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { delimiter, dirname, join, resolve } from 'node:path'
import { copyBundleFiles } from './bundle-copy.js'
import { createPairedManifest, parsePairedManifest, verifyPairedRequest } from './paired-variants.js'

assert(process.env.DSH_INSTALL_DIR, 'Set DSH_INSTALL_DIR to the installed DSH CLI package')
const cli = resolve(process.env.DSH_INSTALL_DIR, 'lib/bin.js')
const node = process.env.DSH_NODE_EXECUTABLE || process.execPath
const bundle = resolve(import.meta.dirname, '..')
const pairedIndex = process.argv.indexOf('--paired-arm')
const pairedRoot = pairedIndex === -1 ? undefined : process.argv[pairedIndex + 1]
if (pairedIndex !== -1) assert(pairedRoot, 'Missing paired arm directory')
const pairedManifest = pairedRoot ? parsePairedManifest(readFileSync(0, 'utf8')) : undefined
const archiveIndex = process.argv.indexOf('--archive-failure-verdicts')
const archiveSeed = archiveIndex === -1 ? undefined : process.argv[archiveIndex + 1]
if (archiveIndex !== -1) {
  assert(archiveSeed && !archiveSeed.startsWith('--'), 'Expected a failure archive seed')
  assert(!pairedRoot && process.argv.includes('--version-fidelity-five-stages'), 'Use the failure archive with a single version-fidelity run')
}
const archiveManifest = archiveSeed && createPairedManifest(archiveSeed)
const root = pairedRoot ?? await mkdtemp(join(import.meta.dirname, '.acceptance-session-files-'))
const home = join(root, 'home')
const cwd = join(root, 'workspace')
await mkdir(home)
await mkdir(cwd)
console.log(`Evidence: ${root}`)
const input = join(cwd, 'records.txt')
const marker = '历史展示-17a8-🌱'
const material = Array.from({ length: 96 }, (_, i) => `record ${i.toString().padStart(2, '0')} humidity ${i * 67}${i === 57 ? ` ${marker}` : ''}`).join('\r\n') + '\r\n'
await writeFile(input, material)
const legacy = join(home, 'old-snapshot.sqlite')
const sentinel = 'isolated legacy bytes\n'
await writeFile(legacy, sentinel)
const legacyStat = await readFile(legacy)
const evidenceDir = join(home, 'session-files')
const boundedFixture = join(root, 'bounded-fixture.js')
const unavailableDir = join(home, 'blocked-evidence')
await writeFile(unavailableDir, 'This path cannot contain evidence files.\n')
const sha256 = value => createHash('sha256').update(value).digest('hex')
const env = {
  PATH: [dirname(node), process.env.PATH || '/usr/bin:/bin'].join(delimiter),
  HOME: home, TMPDIR: home, DSH_HOME: home, DSH_AGENTS_HOME: home, DSH_TELEMETRY_DISABLED: '1',
  NO_PROXY: '127.0.0.1', XDG_CACHE_HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
  npm_config_store_dir: join(home, 'pnpm-store'),
}

async function directorySize(dir) {
  let objects = 0, bytes = 0
  async function visit(path) {
    let entries
    try { entries = await readdir(path, { withFileTypes: true }) } catch (error) { if (error.code === 'ENOENT') return; throw error }
    for (const entry of entries) {
      const child = join(path, entry.name)
      if (entry.isDirectory()) await visit(child)
      else if (entry.isFile() && /^directory-.*[.]json$/.test(entry.name)) { objects++; bytes += (await stat(child)).size }
    }
  }
  await visit(dir)
  return { objects, bytes }
}

let run, activeChild
const nonChatRequests = []
const processMeasurements = []
const server = createServer(async (request, response) => {
  try {
    if (request.url !== '/v1/chat/completions') nonChatRequests.push(request.url)
    assert.equal(request.url, '/v1/chat/completions')
    if (run?.measureDirectory) {
      run.directoryGrowth.push({ request: run.directoryGrowth.length + 1, ...await directorySize(run.measureDirectory) })
      await writeFile(join(root, `${run.label}.directory-growth.json`), JSON.stringify(run.directoryGrowth, null, 2))
    }
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const wire = Buffer.concat(chunks)
    const body = JSON.parse(wire)
    run.requestBytes.push(wire.length)
    run.requests.push(body)
    const manifest = pairedManifest || archiveManifest
    if (manifest) verifyPairedRequest(wire.toString('utf8'), manifest)
    const summary = JSON.stringify(body.messages.at(-1)?.content).includes('Output only the checkpoint text')
    if (!summary && run.overflow) {
      run.overflow = false
      response.writeHead(400, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: { code: 'context_length_exceeded', message: 'Maximum context length exceeded.' } }))
      return
    }
    const step = summary ? -1 : run.step++
    if (summary) run.summaries++
    const planned = summary ? 'Native checkpoint for synthetic records.' : run.plan[step]
    const action = typeof planned === 'function' ? planned(run.requests) : planned
    if (action === 'STOP_HOST') { activeChild.kill('SIGKILL'); response.destroy(); return }
    assert(action, `Unexpected model request ${run.label}/${step}`)
    const text = typeof action === 'string' ? action : action.truncatedText
    const actions = Array.isArray(action) ? action : [action]
    const delta = text === undefined ? {
      role: 'assistant', content: run.toolProse ? 'I will inspect the evidence.' : null,
      tool_calls: actions.map((call, index) => ({ index,
        id: `${run.label}-${step}${index ? `-${index}` : ''}`,
        type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } })),
    } : { role: 'assistant', content: text }
    const send = (delta, finish_reason) => `data: ${JSON.stringify({ object: 'chat.completion.chunk',
      id: `${run.label}-${step}`, created: 0, model: 'fixture', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.write(send(delta, null))
    response.end(send({}, text === undefined ? 'tool_calls' : action.truncatedText === undefined ? 'stop' : 'length') + 'data: [DONE]\n\n')
  } catch (error) { response.writeHead(500).end(String(error)) }
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')

async function command(label, args, { fault, expectedSignal, expectedOutcome, fullDisk } = {}) {
  const timed = process.platform === 'darwin' && ['--shared-read-window', '--navigation-retirement', '--readback-retirement', '--nested-evidence-merge']
    .some(flag => process.argv.includes(flag))
  const child = spawn(timed ? '/usr/bin/time' : node, timed ? ['-l', node, cli, ...args] : [cli, ...args], { cwd, env: { ...env, ...(fault ? { STAGING_TEST_CRASH: fault } : {}), ...(fullDisk ? { STAGING_TEST_ENOSPC: '1' } : {}) }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 45000 })
  activeChild = child
  let stdout = '', stderr = ''
  child.stdout.setEncoding('utf8').on('data', text => { stdout += text })
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
  const [code, signal] = await once(child, 'close')
  await writeFile(join(root, `${label}.out`), stdout)
  await writeFile(join(root, `${label}.err`), stderr)
  const rss = stderr.match(/(\d+)\s+maximum resident set size/)
  if (rss) processMeasurements.push({ label, peakRssBytes: Number(rss[1]) })
  await writeFile(join(root, `${label}.process.json`), JSON.stringify({ pid: child.pid, code, signal }))
  if (expectedSignal) assert.equal(signal, expectedSignal, stderr || stdout)
  else {
    assert.equal(code, expectedOutcome === 'max-tokens' ? 1 : 0, stderr || stdout)
    if (expectedOutcome) {
      const final = stdout.trim().split('\n').map(line => JSON.parse(line)).find(event => event.type === 'final')
      assert.equal(final?.reason.kind, expectedOutcome)
    }
  }
  assert(!stderr.includes('entry did not activate'), `${label}: ${stderr}`)
  return stdout
}

async function session(label, dir, plan, sessionId, config = {}, spill = false, fault, compaction) {
  const { bounded = false, stopHost = false, fullDisk = false, expectedOutcome, modelWindow = 65536, userPrompt = `User instruction ${label}.`, ptc = false, finalAnswerTools = ['read'],
    spillTokens, captureEvents = false, testFixture, toolProse = true, measureDirectory, advancedTools = true,
    finalAnswerRetain = Object.fromEntries(finalAnswerTools.map(name => [name, []])), ...pluginConfig } = config
  const patch = join(root, `${label}.json`)
  const disabled = ['settings', 'llm-deepseek', 'llm-deepseek-account', 'session-title-llm', 'deepseek-auth',
   'web-search-deepseek', 'web-deepseek-api', 'llm-retry', 'tool-registry-ptc']
    .concat(ptc ? [] : 'tool-registry-ptc')
  await writeFile(patch, JSON.stringify([
    ...disabled.map(id => ({ id, disabled: true })),
    { id: 'tool-registry-native', disabled: ptc },
    // The test command is already inside the outer worktree sandbox. macOS cannot apply a second Seatbelt profile.
    ...(ptc ? [{ id: 'tool-registry-ptc', disabled: false }, { id: 'ptc-runtime', config: { maxOutputBytes: 8192 } },
      { id: 'sandbox-policy', config: { mode: 'danger-full-access', workspaceRoot: cwd } },
      { id: 'permission', config: { defaultPreset: 'danger-full-access' } }] : []),
    ...(testFixture ? [{ insert: [{ id: 'long-session-fixture', name: testFixture.path, config: testFixture.config }] }] : []),
    ...(bounded ? [{ insert: [{ id: 'bounded-fixture', name: boundedFixture }] }] : []),
    { id: 'agent-default-model', config: { provider: 'gmd', model: 'fixture' } },
    { id: 'llm-pi-ai', config: { providers: { gmd: { api: 'openai-completions',
      baseURL: `http://127.0.0.1:${server.address().port}/v1`, headers: { Authorization: 'Bearer loopback-fixture' },
      models: [{ id: 'fixture', contextWindow: modelWindow, maxTokens: 2048 }] } } } },
    ...(spill ? [{ insert: [{ id: 'staging-fixture', name: join(import.meta.dirname, 'fixture.js'), config: { nativeHandoff: compaction === 'pressure' } }] }] : []),
    ...(spill || spillTokens !== undefined ? [
      { id: 'spill-policy', config: { maxInlineTokens: spillTokens ?? 500 } },
      { id: 'spill-local', config: { root: join(home, 'spill'), cleanupPeriodDays: 0 } },
    ] : []),
    ...(compaction ? [{ id: 'compaction-basic', disabled: false, config: { auto: true, thresholdRatio: compaction === 'pressure' ? 0.45 : 0.95, retainTokens: 200, headroomTokens: 4096, maxTokens: 1024, summarizationProvider: 'gmd', summarizationModel: 'fixture' } },
      { id: 'tool-result-pruner', config: { thresholdChars: 3200, headChars: 800, tailChars: 800 } }] : []),
    { id: 'context-staging', config: { ...(dir ? { evidenceDir: dir, snapshotPath: legacy } : {}),
      enabled: true, autoStage: true, finalAnswerTools, finalAnswerRetain, ...(advancedTools === null ? {} : { advancedTools }), ...pluginConfig } },
  ]))
  run = { label, plan, toolProse, measureDirectory, directoryGrowth: [], requests: [], requestBytes: [], step: 0, summaries: 0, overflow: compaction === 'overflow' }
  let stdout
  try {
    stdout = await command(label, ['--profile', 'headless', '--patch', patch, '--json',
      ...(sessionId ? ['--session-id', sessionId] : []), userPrompt], { fault, expectedSignal: fault || stopHost ? 'SIGKILL' : undefined, expectedOutcome, fullDisk })
  } finally {
    await writeFile(join(root, `${label}.requests.json`), JSON.stringify(run.requests, null, 2))
    await writeFile(join(root, `${label}.wire-bytes.json`), JSON.stringify(run.requestBytes))
  }
  assert.equal(run.step, plan.length)
  const identity = JSON.parse(stdout.split('\n').find(line => line.startsWith('{"type":"session"')) ?? '{}').sessionId
  assert(identity, 'Host did not publish a session ID')
  if (sessionId) assert.equal(identity, sessionId)
  const events = captureEvents ? stdout.trim().split('\n').map(line => JSON.parse(line)) : undefined
  return { id: identity, requests: run.requests, requestBytes: run.requestBytes, summaries: run.summaries, events, directoryGrowth: run.directoryGrowth }
}

const toolOutput = (request, label) => request.messages.find(message => message.role === 'tool' && message.tool_call_id === label)?.content

async function archiveFailureVerdicts(cases) {
  const { writeFailureArchive } = await import('./failure-verdict-replay.js')
  const { version: dsh } = JSON.parse(await readFile(resolve(process.env.DSH_INSTALL_DIR, 'package.json'), 'utf8'))
  const { version } = JSON.parse(await readFile(join(bundle, 'package.json'), 'utf8'))
  const implementation = await Promise.all(['index.js', 'session-files.js', 'session-daily-check.js', 'cordis.patch.yml']
    .map(async file => sha256(await readFile(join(bundle, file)))))
  const receipt = async label => {
    try {
      const { code, signal } = JSON.parse(await readFile(join(root, `${label}.process.json`), 'utf8'))
      return { code, signal }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return null
    }
  }
  for (const item of cases) {
    item.parameters.hostExit = await receipt(item.position.label)
    if (item.parameters.following) item.parameters.followingHostExit = await receipt(item.parameters.following)
  }
  const file = join(root, 'failure-verdict-archive.json')
  await writeFailureArchive(file, { manifest: archiveManifest, cases, versions: { dsh,
    node: execFileSync(node, ['--version'], { encoding: 'utf8', env }).trim(), plugin: `${version}+sha256.${sha256(implementation.join(''))}` } })
  console.log(`Failure verdict archive: ${file}`)
}

async function scenarioFailure(error, label) {
  const { projectFixtureAssertion: project } = await import('./failure-verdict-replay.js')
  const requests = run?.label === label ? run.requests : []
  const request = requests.at(-1)
  const callIds = request?.messages.findLast(message => message.tool_calls)?.tool_calls.map(call => call.id) ?? []
  const detail = Object.hasOwn(error, 'expected') && Object.hasOwn(error, 'actual')
  const [, source, line] = String(error.stack).match(/(version-fidelity-five-stages\.js|session-files-acceptance\.js):(\d+):\d+/) ?? []
  return { id: 'scenario-error', origin: 'observed', category: 'uncovered',
    position: { label, requestIndex: Math.max(0, requests.length - 1), callIds },
    parameters: { requestObserved: Boolean(request), model: request?.model ?? 'fixture', contextWindow: 65536, outputLimit: 2048,
      diagnostic: project(error.message), diagnosticSha256: sha256(String(error)), ...(source && { source, line: Number(line) }),
      ...(detail && { operator: project(error.operator) }) },
    expected: { completed: true, ...(detail && { detail: project(error.expected) }) },
    actual: { completed: false, ...(detail && { detail: project(error.actual) }) } }
}
const read = { name: 'read', args: { file_path: input } }
const conclusion = 'The humidity records are documented.'

async function checkFixedTools() {
  const dir = join(home, 'fixed-tools-evidence')
  // Explicitly enable advancedTools so this scenario checks the full 5-tool set.
  const oldSettings = { advancedTools: true, toolSet: 'minimal', embeddingBaseUrl: `http://127.0.0.1:${server.address().port}/v1`, embeddingModel: 'obsolete-fixture' }
  const initial = await session('fixed-new', dir, [read, conclusion], undefined, oldSettings)
  const files = (await readdir(dir)).filter(name => /^[a-f0-9]{64}-cs-file-.*[.]json$/.test(name))
  assert.equal(files.length, 1)
  await unlink(input)
  const reopened = await session('fixed-reopen', dir, [
    { name: 'grep', args: { path: cwd, pattern: marker } },
    requests => {
      const reference = toolOutput(requests[0], 'fixed-new-0')
      const locator = reference?.match(/context_staging_read (cs-file-[a-f0-9-]+) (\d+)\/\d+/)
      assert(locator, 'The model request must contain the saved result’s short reference')
      return { name: 'context_staging_read', args: { id: locator[1], part: Number(locator[2]) } }
    },
    'History checked.',
  ], initial.id, { ...oldSettings, autoStage: false })
  const expected = ['browse', 'merge', 'phase', 'read', 'retry'].map(name => `context_staging_${name}`).sort()
  const definitions = request => request.tools.filter(tool => tool.function.name.startsWith('context_staging_'))
  const first = definitions(initial.requests[0])
  assert.deepEqual(first.map(tool => tool.function.name).sort(), expected)
  for (const request of [...initial.requests, ...reopened.requests]) assert.deepEqual(definitions(request), first)
  const readDescription = first.find(tool => tool.function.name === 'context_staging_read').function.description
  const browseDescription = first.find(tool => tool.function.name === 'context_staging_browse').function.description
  assert.match(readDescription, /context_staging_read ID P\/N.*id=ID and part=P directly/)
  assert.match(readDescription, /id without source, version or observation/)
  assert.match(readDescription, /exact source, display digest \(version\) or observation number/)
  assert.match(readDescription, /Pass unread\.next unchanged/)
  assert.match(browseDescription, /when no short reference is available/)
  assert.match(browseDescription, /Native file search covers visible files only/)
  const search = toolOutput(reopened.requests[1], 'fixed-reopen-0')
  assert.match(search, /No matches found/i, 'Native search must report no visible matches')
  const recovered = toolOutput(reopened.requests[2], 'fixed-reopen-1')
  assert(recovered.includes(marker), 'A zero native search result does not rule out saved historical evidence')
  assert.deepEqual(nonChatRequests, [], 'Obsolete embedding configuration must not cause requests')
  assert.deepEqual(await readFile(legacy), legacyStat)
  console.log(JSON.stringify({ root, sessionId: initial.id, fixedTools: expected, historyToolDefinitionBytes: Buffer.byteLength(JSON.stringify(first)), nativeSearch: search, historyMarkerRecovered: true }))
}

async function checkCitedConclusion() {
  const dir = join(home, 'cited-conclusion-evidence')
  const first = await session('cited-origin', dir, [read, conclusion])
  const browse = args => ({ name: 'context_staging_browse', args })
  const phase = args => ({ name: 'context_staging_phase', args: { action: 'record', ...args } })
  const page = (requests, step, label) => JSON.parse(toolOutput(requests[step], label))
  const shownLines = toolOutput(first.requests[1], 'cited-origin-0').split(/\r\n|\r|\n/)
  const markerLine = shownLines.findIndex(line => line.includes(marker)) + 1
  assert(markerLine, 'The distinguishing marker must be present in the original host display')
  const selection = { block: 1, startLine: markerLine, endLine: markerLine }
  const openItems = ['Corroborate the recorded time.']
  const answer = 'The selected observation supports the finding.'
  const userPrompt = 'Use the historical humidity observation and leave the timing unresolved.'
  await writeFile(boundedFixture, [
    "import assert from 'node:assert/strict'",
    "export const inject = ['tools']",
    "export function apply(ctx) { ctx.tools.register({",
    "name: 'staging_check_requirement', description: 'Check the original user event.',",
    "parameters: { type: 'object', required: ['seq'], properties: { seq: { type: 'integer' } } },",
    "output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },",
    "async execute({ seq }, { agent }) {",
    "  const [event] = await agent.session.readEvents(seq, seq + 1)",
    "  assert.equal(event?.seq, seq)",
    "  assert.equal(event.type, 'user/message')",
    "  assert.equal(event.data.source.kind, 'user')",
    `  assert(event.data.content.some(block => block.text === ${JSON.stringify(userPrompt)}))`,
    "  return 'Original requirement verified.'",
    "} }) }",
  ].join('\n'))
  let citation
  const compared = await session('cited-investigation', dir, [
    browse({}),
    requests => browse({ snapshot: page(requests, 1, 'cited-investigation-0').snapshot, parent: 'recent' }),
    requests => {
      const [{ id, part, observation, version }] = page(requests, 2, 'cited-investigation-1').entries
      citation = { id, part, observation, version, selection }
      return { name: 'context_staging_read', args: { id, part, selection, retain: true } }
    },
    requests => {
      assert.match(page(requests, 3, 'cited-investigation-2').pieces[0].text, new RegExp(marker))
      return { name: 'context_staging_read', args: { id: citation.id, part: citation.part } }
    },
    requests => {
      assert.equal(toolOutput(requests[4], 'cited-investigation-3'), toolOutput(first.requests[1], 'cited-origin-0'))
      return read
    },
    () => phase({ citations: [citation], openItems }),
    requests => {
      const registered = page(requests, 6, 'cited-investigation-5')
      assert.equal(registered.status, 'registered', JSON.stringify(registered))
      return answer
    },
  ], first.id, { userPrompt, finalAnswerBatch: true })
  const reopened = await session('cited-reopened', dir, [
    browse({}),
    requests => {
      const rootPage = page(requests, 1, 'cited-reopened-0')
      assert.match(toolOutput(requests[0], 'cited-investigation-4'), /context_staging_read cs-file-/)
      const retired = page(requests, 0, 'cited-investigation-3')
      assert.equal(retired.retired, true)
      assert.equal(retired.reopen.id, citation.id)
      assert.deepEqual(page(requests, 0, 'cited-investigation-2'), page(compared.requests, 3, 'cited-investigation-2'))
      assert(rootPage.entries.some(item => item.path === 'conclusions'), JSON.stringify(rootPage))
      return browse({ snapshot: rootPage.snapshot, parent: 'conclusions' })
    },
    requests => {
      const [{ answer: reference, citations, openItems: pending, requirement }] = page(requests, 2, 'cited-reopened-1').entries
      assert(Number.isSafeInteger(reference.seq))
      assert.match(reference.digest, /^[a-f0-9]{64}$/)
      assert.equal(citations.length, 1)
      for (const [key, value] of Object.entries(citation)) assert.deepEqual(citations[0][key], value)
      assert.deepEqual(pending, openItems)
      for (const request of requests) assert.equal(request.messages.filter(message => message.content === answer).length, 1)
      return { name: 'staging_check_requirement', args: { seq: requirement } }
    },
    requests => {
      assert.equal(toolOutput(requests[3], 'cited-reopened-2'), 'Original requirement verified.')
      const { id, part, selection } = page(requests, 2, 'cited-reopened-1').entries[0].citations[0]
      return { name: 'context_staging_read', args: { id, part, selection } }
    },
    requests => {
      assert.equal(page(requests, 4, 'cited-reopened-3').pieces[0].text, shownLines[markerLine - 1] + '\n')
      return 'The saved citation is verifiable.'
    },
  ], compared.id, { bounded: true })
  assert.deepEqual(await readFile(legacy), legacyStat)
  console.log(JSON.stringify({ sessionId: reopened.id, observation: citation.observation, selectedRange: selection,
    requests: [first.requests.length, compared.requests.length, reopened.requests.length], answerOccurrences: 1 }))
}

async function checkPausedConclusion() {
  const dir = join(home, 'paused-conclusion-evidence')
  const origin = await session('pause-origin', dir, [read, conclusion])
  const display = toolOutput(origin.requests[1], 'pause-origin-0')
  const line = display.split(/\r\n|\r|\n/).findIndex(value => value.includes(marker)) + 1
  assert(line > 0)
  const browse = args => ({ name: 'context_staging_browse', args })
  const page = (requests, step, id) => JSON.parse(toolOutput(requests[step], id))
  const select = citation => ({ name: 'context_staging_read', args: { id: citation.id, part: citation.part, selection: citation.selection, retain: true } })
  const register = citation => ({ name: 'context_staging_phase', args: { action: 'record', citations: [citation], openItems: ['Timing remains open.'] } })
  let citation
  await session('pause-stopped', dir, [browse({}),
    requests => browse({ snapshot: page(requests, 1, 'pause-stopped-0').snapshot, parent: 'recent' }),
    requests => {
      const { id, part, observation, version } = page(requests, 2, 'pause-stopped-1').entries[0]
      citation = { id, part, observation, version, selection: { block: 1, startLine: line, endLine: line } }
      return select(citation)
    },
    () => register(citation),
    requests => {
      assert.equal(page(requests, 4, 'pause-stopped-3').status, 'registered')
      return 'STOP_HOST'
    },
  ], origin.id, { finalAnswerBatch: true, stopHost: true })
  const interjected = await session('pause-interjection', dir, [browse({}), requests => {
    const rootPage = page(requests, 1, 'pause-interjection-0')
    assert(!rootPage.entries.some(entry => entry.path === 'conclusions'), 'Stopped selection must not publish')
    assert.match(toolOutput(requests[0], 'pause-stopped-2'), new RegExp(marker))
    assert(requests[0].messages.some(message => message.tool_calls?.some(call => call.function.arguments.includes('Timing remains open.'))))
    return 'The interrupted investigation remains unfinished.'
  }], origin.id, { userPrompt: 'Stop the previous investigation; start a different task.' })
  await session('pause-limited', dir, [select(citation), () => register(citation), requests => {
    assert.equal(page(requests, 2, 'pause-limited-1').status, 'registered')
    return { truncatedText: 'The unfinished finding ends here.' }
  }], interjected.id, { userPrompt: 'Recheck the historical observation.', expectedOutcome: 'max-tokens' })
  await session('pause-continued', dir, [select(citation), () => register(citation), requests => {
    assert.equal(page(requests, 2, 'pause-continued-1').status, 'registered')
    return read
  }, 'The investigation continued.'], interjected.id, { userPrompt: 'Check the file before settling the finding.' })
  const answer = 'The independent task confirms the selected observation.'
  await session('pause-independent', dir, [select(citation), () => register(citation), requests => {
    assert.equal(page(requests, 2, 'pause-independent-1').status, 'registered')
    return answer
  }], interjected.id, { userPrompt: 'Independently verify the historical observation.', finalAnswerBatch: true })
  await session('pause-reopened', dir, [browse({}), requests => {
    const rootPage = page(requests, 1, 'pause-reopened-0')
    return browse({ snapshot: rootPage.snapshot, parent: 'conclusions' })
  }, requests => {
    const entries = page(requests, 2, 'pause-reopened-1').entries
    assert.equal(entries.length, 1, 'Only the independent task may publish')
    assert.equal(entries[0].citations.length, 1)
    assert.deepEqual(entries[0].citations[0], citation)
    for (const request of requests) assert.equal(request.messages.filter(message => message.content === answer).length, 1)
    return 'Independent conclusion verified.'
  }], origin.id)
  assert.deepEqual(await readFile(legacy), legacyStat)
  console.log(JSON.stringify({ scenario: 'paused-conclusion', sessionId: origin.id, citation, answerOccurrences: 1 }))
}

async function checkNestedEvidenceMerge() {
  const dir = join(home, 'nested-evidence-merge')
  const correcting = process.argv.includes('--conclusion-correction')
  const config = { finalAnswerBatch: true }
  const browse = args => ({ name: 'context_staging_browse', args })
  const readback = ({ id, part, selection }, retain = false) => ({ name: 'context_staging_read', args: { id, part, selection, retain } })
  const output = (requests, step, callId) => JSON.parse(toolOutput(requests[step], callId))
  const cardFiles = async () => (await readdir(dir)).filter(name => name.includes('-cs-file-') && name.endsWith('.json')).sort()
  const revisedMarker = '新版展示-94b2-🌿'
  const old = await session('merge-original', dir, [[read, read], conclusion], undefined, config)
  await writeFile(input, material.replace(marker, revisedMarker))
  const revised = await session('merge-revised', dir, [read, conclusion], old.id, config)
  const displays = [toolOutput(old.requests[1], 'merge-original-0'), toolOutput(old.requests[1], 'merge-original-0-1'),
    toolOutput(revised.requests[1], 'merge-revised-0')]
  const cards = await Promise.all((await cardFiles()).map(async name => JSON.parse(await readFile(join(dir, name), 'utf8'))))
  const original = cards.find(card => card.results.length === 2)
  const current = cards.find(card => card.results.length === 1)
  const observation = (card, index, text, anchor, extra = 0) => {
    const result = card.results[index]
    const lines = text.split(/\r\n|\r|\n/)
    const line = lines.findIndex(value => value.includes(anchor)) + 1
    assert(line > 0)
    const selection = { block: 1, startLine: line, endLine: line + extra }
    return { citation: { id: card.id, part: result.part, observation: result.seq, version: result.digest, selection },
      text: lines.slice(line - 1, line + extra).join('\n') + '\n' }
  }
  const first = observation(original, 0, displays[0], marker)
  const second = observation(original, 1, displays[1], marker)
  const changed = observation(current, 0, displays[2], revisedMarker)
  const independent = observation(original, 0, displays[0], marker, 1)
  assert.equal(first.citation.version, second.citation.version)
  assert.notEqual(first.citation.observation, second.citation.observation)
  assert.notEqual(first.citation.version, changed.citation.version)
  const tasks = [
    { label: 'merge-task-old', prompt: 'Keep OLD-CONSTRAINT-31 and verify both original observations.', pending: 'Original time remains open.', selected: [first, second] },
    { label: 'merge-task-new', prompt: 'Keep NEW-CONSTRAINT-64 and verify the revised observation.', pending: 'New date remains open.', selected: [changed] },
    { label: 'merge-task-independent', prompt: 'Keep INDEPENDENT-CONSTRAINT-91 and corroborate the original.', pending: 'Independent corroboration remains open.', selected: [independent] },
  ]
  const answerFor = task => correcting && task === tasks[0]
    ? `The records show ${marker} as the marker for record 57.`
    : `Completed investigation ${task.label}.`
  let retained
  for (const task of tasks) {
    await session(task.label, dir, [task.selected.map(({ citation }, index) => readback(citation, task === tasks[0] && index === 0)),
      requests => {
        for (const [index, { text }] of task.selected.entries()) {
          const callId = `${task.label}-0${index ? `-${index}` : ''}`
          const raw = toolOutput(requests[1], callId)
          assert.equal(JSON.parse(raw).pieces[0].text, text)
          if (task === tasks[0] && index === 0) retained = raw
        }
        return { name: 'context_staging_phase', args: { action: 'record', citations: task.selected.map(({ citation }) => citation), openItems: [task.pending] } }
      }, requests => {
        assert.equal(output(requests, 2, `${task.label}-1`).status, 'registered')
        return answerFor(task)
      },
    ], old.id, { ...config, userPrompt: task.prompt })
  }

  const inventory = await cardFiles()
  const routeDir = join(dir, `${sha256(old.id)}-observations`)
  const untouched = [...inventory.map(name => join(dir, name)),
    ...(await readdir(routeDir)).filter(name => /^conclusion-/.test(name)).map(name => join(routeDir, name))]
  const fingerprints = await Promise.all(untouched.map(async path => sha256(await readFile(path))))
  const parentOf = (snapshot, parent, limit) => browse({ snapshot, parent, limit })
  const merge = (childIds, conclusion) => ({ name: 'context_staging_merge', args: { action: 'submit', childIds, conclusion } })
  let priorNext, originalCards, inner, outer
  await session('merge-publish', dir, [browse({}), requests => {
    return parentOf(output(requests, 1, 'merge-publish-0').snapshot, 'conclusions', 2)
  }, requests => {
    const page = output(requests, 2, 'merge-publish-1')
    priorNext = page.next
    originalCards = page.entries
    return browse(priorNext)
  }, requests => {
    originalCards = [...originalCards, ...output(requests, 3, 'merge-publish-2').entries].reverse()
    assert.equal(originalCards.length, 3)
    assert.equal(new Set(originalCards.map(card => card.requirement)).size, 3)
    return merge(originalCards.slice(0, 2).map(card => card.id), 'Review the original and revised observations.')
  }, requests => {
    inner = output(requests, 4, 'merge-publish-3')
    assert(inner.id, JSON.stringify(inner))
    assert.equal(inner.childCount, 2)
    assert.equal(inner.children, undefined)
    return merge([inner.id, originalCards[2].id], 'Include the independent corroboration.')
  }, requests => {
    outer = output(requests, 5, 'merge-publish-4')
    assert(outer.id, JSON.stringify(outer))
    assert.equal(outer.childCount, 2)
    assert.equal(outer.children, undefined)
    return 'Two parent cards published.'
  }], old.id, config)

  let independentLink, outerLinks
  const replay = await session('merge-reopen', dir, [browse({}), requests => {
    assert.equal(toolOutput(requests[0], 'merge-task-old-0'), retained)
    const messages = JSON.stringify(requests[0].messages)
    for (const task of tasks) {
      assert(messages.includes(task.prompt))
      assert.equal(requests[0].messages.filter(message => message.content === answerFor(task)).length, 1)
    }
    const { snapshot, entries } = output(requests, 1, 'merge-reopen-0')
    assert(entries.some(entry => entry.path === 'merges'))
    return parentOf(snapshot, 'merges')
  }, requests => {
    const { snapshot, entries } = output(requests, 2, 'merge-reopen-1')
    const group = entries.find(entry => entry.id === outer.id)
    assert(group)
    return parentOf(snapshot, group.path, 1)
  }, requests => {
    const { entries, next } = output(requests, 3, 'merge-reopen-2')
    assert.equal(entries.length, 1)
    assert.equal(entries[0].path, `merges/${inner.id}`)
    assert(next)
    return browse(next)
  }, requests => {
    const { snapshot, entries } = output(requests, 4, 'merge-reopen-3')
    assert.equal(entries.length, 1)
    independentLink = entries[0]
    outerLinks = [...output(requests, 3, 'merge-reopen-2').entries, independentLink]
    return parentOf(snapshot, `merges/${inner.id}`)
  }, requests => {
    const { snapshot, entries } = output(requests, 5, 'merge-reopen-4')
    const links = [...entries, independentLink]
    assert.deepEqual(links.map(link => link.id), originalCards.map(card => card.id))
    for (const [index, link] of links.entries()) {
      assert.equal(link.requirement, originalCards[index].requirement)
      assert.equal(link.citationCount, tasks[index].selected.length)
      assert.equal(link.openItemCount, 1)
      assert.equal(link.trace, undefined)
      assert.equal(link.citations, undefined)
    }
    return links.map(link => parentOf(snapshot, link.path))
  }, requests => {
    const details = tasks.map((_, index) => output(requests, 6, `merge-reopen-5${index ? `-${index}` : ''}`).entries[0])
    assert.deepEqual(details, originalCards)
    for (const [index, card] of details.entries()) {
      assert.deepEqual(card.openItems, [tasks[index].pending])
      assert.deepEqual(card.citations, tasks[index].selected.map(({ citation }) => citation))
    }
    return [readback(details[0].citations[1]), readback(details[1].citations[0]), readback(details[2].citations[0])]
  }, requests => {
    assert.equal(output(requests, 7, 'merge-reopen-6').pieces[0].text, second.text)
    assert.equal(output(requests, 7, 'merge-reopen-6-1').pieces[0].text, changed.text)
    assert.equal(output(requests, 7, 'merge-reopen-6-2').pieces[0].text, independent.text)
    return browse(priorNext)
  }, requests => {
    assert.deepEqual(output(requests, 8, 'merge-reopen-7').entries, [originalCards[0]])
    return 'Historical display ranges verified.'
  }], old.id, config)
  if (correcting) {
    const target = originalCards[0]
    const correction = { corrects: target.id, change: `Record 57 uses ${marker} in the original display and ${revisedMarker} in the revised display.` }
    const answer = `The revised records show ${revisedMarker} as the marker for record 57.`
    await session('correction-publish', dir, [browse({}), requests => {
      return parentOf(output(requests, 1, 'correction-publish-0').snapshot, 'conclusions')
    }, requests => {
      assert.deepEqual(output(requests, 2, 'correction-publish-1').entries, [...originalCards].reverse())
      return [readback(first.citation), readback(changed.citation)]
    }, requests => {
      assert.equal(output(requests, 3, 'correction-publish-2').pieces[0].text, first.text)
      assert.equal(output(requests, 3, 'correction-publish-2-1').pieces[0].text, changed.text)
      return { name: 'context_staging_phase', args: { action: 'record', citations: [first.citation, changed.citation],
        openItems: ['Correction timing remains open.'], correction } }
    }, requests => {
      assert.equal(output(requests, 4, 'correction-publish-3').status, 'registered')
      return answer
    }], old.id, { ...config, userPrompt: 'Correct the old finding using both historical versions.' })
    let corrected
    for (const [iteration, order] of [[0, [target.id, outer.id]], [1, [outer.id, target.id]]]) {
      const label = `correction-reopen-${iteration}`
      await session(label, dir, [browse({}), requests => browse({ snapshot: output(requests, 1, `${label}-0`).snapshot, parent: 'conclusions' }), requests => {
        const page = output(requests, 2, `${label}-1`)
        assert.equal(page.entries.length, originalCards.length + 1, 'A completed correction must publish exactly one new conclusion')
        corrected = page.entries[0]
        assert.deepEqual(page.entries.slice(1), [...originalCards].reverse())
        assert(target.answer.seq < corrected.requirement && corrected.requirement < corrected.answer.seq)
        assert.deepEqual(corrected.correction, correction)
        assert.deepEqual(corrected.citations, [first.citation, changed.citation])
        assert.deepEqual(corrected.openItems, ['Correction timing remains open.'])
        assert.notEqual(corrected.id, target.id)
        assert.deepEqual(page.entries.find(card => card.id === target.id), target)
        assert.equal(requests[0].messages.filter(message => message.content === answerFor(tasks[0])).length, 1)
        assert.equal(requests[0].messages.filter(message => message.content === answer).length, 1)
        return order.map(id => browse({ snapshot: page.snapshot, parent: `${id === outer.id ? 'merges' : 'conclusions'}/${id}` }))
      }, requests => {
        const pages = order.map((_, index) => output(requests, 3, `${label}-2${index ? `-${index}` : ''}`))
        assert.deepEqual(pages[order.indexOf(target.id)].entries, [target])
        assert.deepEqual(pages[order.indexOf(outer.id)].entries, outerLinks)
        return [readback(corrected.citations[1]), readback(corrected.citations[0])]
      }, requests => {
        assert.equal(output(requests, 4, `${label}-3`).pieces[0].text, changed.text)
        assert.equal(output(requests, 4, `${label}-3-1`).pieces[0].text, first.text)
        return 'Correction and historical references verified.'
      }], old.id, config)
    }
    console.log(JSON.stringify({ scenario: 'conclusion-correction', root, sessionId: old.id, old: target.id, corrected: corrected.id,
      requirements: [target.requirement, corrected.requirement], answers: [target.answer.seq, corrected.answer.seq],
      citations: corrected.citations, merge: outer.id }))
  }
  assert.deepEqual(await cardFiles(), inventory)
  assert.deepEqual(await Promise.all(untouched.map(async path => sha256(await readFile(path)))), fingerprints)
  assert.deepEqual(await readFile(legacy), legacyStat)
  console.log(JSON.stringify({ scenario: 'nested-evidence-merge', root, sessionId: old.id, inner, outer,
    requirements: originalCards.map(card => card.requirement), displaySha256: displays.map(sha256),
    requestBytes: replay.requestBytes, processMeasurements, measurement: 'HTTP request body bytes and CLI peak RSS; model token usage not measured' }))
}

async function crashBundle(anchors) {
  const target = join(root, 'crash-bundle')
  await mkdir(target)
  await copyBundleFiles(bundle, target, 'session-files.js')
  let source = await readFile(join(bundle, 'session-files.js'), 'utf8')
  if (process.argv.includes('--storage-retirement')) {
    const write = 'writeFileSync(fd, bytes)'
    assert.equal(source.split(write).length, 2, 'Disk-full injection anchor must be unique')
    source = source.replace(write, `if (process.env.STAGING_TEST_ENOSPC === '1') {
        console.error('STAGING_TEST_ENOSPC')
        throw Object.assign(new Error('Injected full disk'), { code: 'ENOSPC' })
      }
      ${write}`)
  }
  for (const [name, anchor] of Object.entries(anchors)) {
    assert.equal(source.split(anchor).length, 2, `Crash anchor ${name} must be unique`)
    const fault = `if (process.env.STAGING_TEST_CRASH === ${JSON.stringify(name)}) { await ctx.sessions.flush(session); process.kill(process.pid, 'SIGKILL') }\n      `
    source = source.replace(anchor, fault + anchor)
  }
  await writeFile(join(target, 'session-files.js'), source)
  return target
}

async function checkSparsePart() {
  const tool = 'staging_sparse_fixture'
  const text = 'sparse-original-secret-'.repeat(1000)
  await writeFile(boundedFixture, [
    "export const inject = ['tools']",
    "export function apply(ctx) { ctx.tools.register({",
    `name: '${tool}', description: 'Return a short or long synthetic result.',`,
    "parameters: { type: 'object', properties: { long: { type: 'boolean' } } },",
    "output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },",
    `execute({ long }) { return long ? ${JSON.stringify(text)} : 'short' },`,
    "}) }",
  ].join('\n'))
  const dir = evidenceDir
  const origin = await session('sparse-origin', dir, [{ name: tool, args: { long: false } },
    { name: tool, args: { long: true } }, conclusion], undefined, { bounded: true, finalAnswerBatch: true, finalAnswerTools: [tool] })
  assert.equal(toolOutput(origin.requests[1], 'sparse-origin-0'), 'short')
  assert.equal(toolOutput(origin.requests[2], 'sparse-origin-1'), text)
  const file = (await readdir(dir)).find(name => /^[a-f0-9]{64}-cs-file-.*[.]json$/.test(name))
  assert(file, 'Expected a saved evidence card')
  const card = JSON.parse(await readFile(join(dir, file), 'utf8'))
  assert.deepEqual(card.results.map(result => result.part), [2])
  const readPart = part => ({ name: 'context_staging_read', args: { id: card.id, part } })
  const result = await session('sparse-read', dir, [readPart(1), readPart(2), 'Checked.'], origin.id, { enabled: false })
  const error = toolOutput(result.requests[1], 'sparse-read-0')
  assert.equal(error, 'Error: Unknown evidence part. Use the P in the shown ID P/N. Numbers can have gaps.')
  assert(!error.includes(tool) && !error.includes('sparse-original-secret'))
  const rawPage = toolOutput(result.requests[2], 'sparse-read-1')
  assert(Array.from(rawPage).length <= 8192)
  const page = JSON.parse(rawPage)
  assert.equal(page.origin.part, 2)
  assert(text.startsWith(page.pieces[0].text))
  assert(Buffer.byteLength(page.pieces[0].text) > 4096 && Buffer.byteLength(page.pieces[0].text) <= 8192)
  assert(page.unread.next)
  const foreign = await session('sparse-foreign', dir, [readPart(1), 'Checked.'], undefined, { enabled: false })
  const denied = toolOutput(foreign.requests[1], 'sparse-foreign-0')
  assert.equal(denied, 'Error: Saved output ID not found in this session')
  assert(!denied.includes(tool) && !denied.includes('sparse-original-secret'))
  assert.deepEqual(nonChatRequests, [])
  console.log(JSON.stringify({ scenario: 'sparse-part', root, sessionId: origin.id, parts: [2] }))
}

async function checkSingleBlockContinuation() {
  const tool = 'staging_single_block_fixture'
  const selected = '中🌱'.repeat(100) + '\r\n'
  const text = 'before'.repeat(3000) + '\r\n' + selected + 'after'
  await writeFile(boundedFixture, [
    "export const inject = ['tools']",
    "export function apply(ctx) { ctx.tools.register({",
    `name: '${tool}', description: 'Return a single historical display block.',`,
    "parameters: { type: 'object', properties: {} },",
    "output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },",
    `execute() { return ${JSON.stringify(text)} },`,
    "}) }",
  ].join('\n'))
  const dir = join(home, 'single-block-evidence')
  const origin = await session('single-origin', dir, [{ name: tool, args: {} }, conclusion], undefined,
    { bounded: true, finalAnswerTools: [tool] })
  assert.equal(toolOutput(origin.requests[1], 'single-origin-0'), text)
  const file = (await readdir(dir)).find(name => /^[a-f0-9]{64}-cs-file-.*[.]json$/.test(name))
  const cardBytes = await readFile(join(dir, file))
  const card = JSON.parse(cardBytes)
  const cardsBefore = (await readdir(dir)).filter(name => /^[a-f0-9]{64}-cs-file-.*[.]json$/.test(name))
  let first, next
  const result = await session('single-continuation', dir, [
    { name: 'context_staging_read', args: { id: card.id, part: 1, selection: { startLine: 2, endLine: 2, maxBytes: 400 } } },
    requests => {
      first = JSON.parse(toolOutput(requests[1], 'single-continuation-0'))
      assert(first.unread?.next, 'First model request must receive the complete continuation')
      next = JSON.parse(JSON.stringify(first.unread.next))
      assert.equal(typeof next.cursor, 'string')
      return [
        { name: 'context_staging_read', args: { cursor: JSON.stringify(next) } },
        { name: 'context_staging_read', args: { id: card.id, part: 1, cursor: next.cursor } },
      ]
    },
    requests => {
      assert.deepEqual(JSON.parse(toolOutput(requests[1], 'single-continuation-0')).unread.next, next)
      const continued = JSON.parse(toolOutput(requests[2], 'single-continuation-1'))
      assert(!continued.unread.next)
      const firstText = first.pieces.map(piece => piece.text).join('')
      assert(firstText && selected.startsWith(firstText), 'First delivery must be an exact prefix')
      assert.equal(continued.pieces.map(piece => piece.text).join(''), selected.slice(firstText.length))
      assert.deepEqual(JSON.parse(toolOutput(requests[2], 'single-continuation-1-1')), continued)
      return 'Checked.'
    },
  ], origin.id, { bounded: true, enabled: false })
  const originalReference = toolOutput(result.requests[0], 'single-origin-0')
  assert.match(originalReference, /context_staging_read cs-file-/)
  for (const request of result.requests) assert.equal(toolOutput(request, 'single-origin-0'), originalReference)
  const denied = await session('single-foreign', dir, [{ name: 'context_staging_read', args: { cursor: JSON.stringify(next) } }, 'Checked.'], undefined, { bounded: true, enabled: false })
  const foreign = toolOutput(denied.requests[1], 'single-foreign-0')
  assert.equal(foreign, 'Error: Invalid display continuation')
  assert.doesNotMatch(foreign, /中🌱/)
  assert.deepEqual((await readdir(dir)).filter(name => /^[a-f0-9]{64}-cs-file-.*[.]json$/.test(name)), cardsBefore)
  assert.deepEqual(await readFile(join(dir, file)), cardBytes)
  assert.deepEqual(nonChatRequests, [])
  console.log(JSON.stringify({ scenario: 'single-block-continuation', root, sessionId: origin.id, requests: result.requests.length }))
}

async function checkBoundedReads() {
  const tool = 'staging_bounded_fixture'
  const crlf = String.fromCharCode(13, 10)
  const blocks = [
    { type: 'text', text: ['入口', '', '中🌱é'.repeat(160), '无换行尾行'].join(crlf) },
    { type: 'text', text: `第二块${String.fromCharCode(13)}独立回车${String.fromCharCode(10, 10)}无换行尾行` },
  ]
  await writeFile(boundedFixture, [
    "export const inject = ['tools']",
    'export function apply(ctx) { ctx.tools.register({',
    `  name: '${tool}', description: 'Return synthetic historical display blocks.',`,
    "  parameters: { type: 'object', properties: {} },",
    "  output: { schema: { type: 'array', items: { type: 'object', required: ['type', 'text'], properties: { type: { type: 'string', const: 'text' }, text: { type: 'string' } } } }, render: (_args, blocks) => blocks },",
    `  execute() { return ${JSON.stringify(blocks)} },`,
    '}) }',
  ].join(String.fromCharCode(10)))
  const dir = join(home, 'bounded-evidence')
  const captured = await session('bounded-origin', dir, [{ name: tool, args: {} }, conclusion], undefined,
    { bounded: true, finalAnswerTools: [tool] })
  assert.match(toolOutput(captured.requests[1], 'bounded-origin-0'), /中🌱é/)
  const stored = await readdir(dir)
  const cardFile = stored.find(name => /^[a-f0-9]{64}-cs-file-.*[.]json$/.test(name))
  assert(cardFile, 'The official host must save the two-block result')
  assert.equal(stored.filter(name => name.includes('-copy-')).length, 0, 'No access copy before first read')
  const card = JSON.parse(await readFile(join(dir, cardFile), 'utf8'))
  assert.equal(card.results[0].displayBlocks, 2)
  const locator = { id: card.id, part: 1 }
  const firstArgs = { ...locator, selection: { maxBytes: 400 } }
  const readPage = async (label, args, sessionId = captured.id) => {
    const result = await session(label, dir, [{ name: 'context_staging_read', args }, 'Checked.'], sessionId, { enabled: false })
    return toolOutput(result.requests[1], `${label}-0`)
  }
  const firstWire = await readPage('bounded-first', firstArgs)
  const first = JSON.parse(firstWire)
  assert(first.unread.next, 'The long display must require a continuation')
  const [copy] = (await readdir(dir)).filter(name => name.includes('-copy-'))
  assert(copy, 'The first read must materialize the authorized display')
  const copyPath = join(dir, copy)
  const originalStat = await stat(copyPath)
  assert.equal(originalStat.mode & 0o222, 0)
  assert.equal(await readPage('bounded-reuse', firstArgs), firstWire)
  assert.equal((await stat(copyPath)).ino, originalStat.ino, 'A valid read-only copy is reused')
  await unlink(copyPath)
  const output = ['', '']
  let page = first, pageCount = 0
  while (true) {
    assert(++pageCount < 12, 'Continuation made no progress')
    assert.equal(page.origin.observation, card.results[0].seq)
    assert.equal(page.origin.version, card.results[0].digest)
    assert.equal(page.delivery, 'prepared')
    for (const piece of page.pieces) output[piece.block - 1] += piece.text
    if (!page.unread.next) break
    page = JSON.parse(await readPage(`bounded-page-${pageCount}`, page.unread.next))
  }
  assert.equal((await stat(copyPath)).mode & 0o222, 0, 'Continuation re-created the deleted access copy')
  assert.deepEqual(output, blocks.map(block => block.text), 'Provider request fragments must reconstruct each original block')
  const selected = JSON.parse(await readPage('bounded-display-line', { ...locator, selection: { block: 1, startLine: 2, endLine: 2 } }))
  assert.deepEqual(selected.pieces.map(piece => piece.text), [crlf])
  const columns = { block: 1, startLine: 3, endLine: 3, startColumn: 2, endColumn: 3 }
  const segment = JSON.parse(await readPage('bounded-display-column', { ...locator, selection: columns }))
  assert.deepEqual(segment.pieces.map(piece => piece.text), ['🌱'])
  const outOfRange = await readPage('bounded-out-of-range', { ...locator, selection: { block: 3 } })
  assert.match(outOfRange, /range|bounds|block/i)
  assert.doesNotMatch(outOfRange, /中🌱é/)
  const foreignPage = await readPage('bounded-cross-session', firstArgs, null)
  assert.match(foreignPage, /not found|session/i)
  assert.doesNotMatch(foreignPage, /中🌱é/)
  return { root, sessionId: captured.id, pages: pageCount, blockSha256: output.map(sha256), observation: card.results[0].seq }
}

async function checkSharedReadWindow() {
  const tool = 'staging_bounded_fixture'
  const escaped = ['\0', '\t', '\\', '"', '🌱'].join('') + 'B'.repeat(15)
  const blocks = ['A'.repeat(16000), escaped + 'B'.repeat(15980)]
  await writeFile(boundedFixture, [
    "export const inject = ['tools']",
    "export function apply(ctx) { ctx.tools.register({",
    `name: '${tool}', description: 'Return historical display blocks.',`,
    "parameters: { type: 'object', properties: {} },",
    "output: { schema: { type: 'array', items: { type: 'object', properties: { type: { type: 'string' }, text: { type: 'string' } } } }, render: (_args, blocks) => blocks },",
    `execute() { return ${JSON.stringify(blocks.map(text => ({ type: 'text', text })))} },`,
    "}) }",
  ].join('\n'))
  const makeRead = selection => ({ name: 'context_staging_read', args: { part: 1, ...(selection ? { selection } : {}) } })
  const page = (request, id) => JSON.parse(toolOutput(request, id))
  const large = block => makeRead({ block })
  const small = makeRead({ block: 2, startLine: 1, endLine: 1, startColumn: 1, endColumn: 21 })
  const runs = []
  const failures = []
  async function check(label, fn) {
    try { await fn() } catch (error) { failures.push({ label, error: String(error) }) }
  }
  async function exercise(label, calls, modelWindow = 12000, retain = false) {
    const localDir = join(home, `${label}-evidence`)
    const fresh = await session(`${label}-origin`, localDir, [{ name: tool, args: {} }, conclusion], undefined,
      { bounded: true, finalAnswerTools: [tool] })
    const file = (await readdir(localDir)).find(name => /^[a-f0-9]{64}-cs-file-.*[.]json$/.test(name))
    const localCard = JSON.parse(await readFile(join(localDir, file), 'utf8'))
    const mapped = calls.map(call => call.name === 'context_staging_read' ? { ...call, args: { ...call.args, id: localCard.id } } : call)
    if (retain) await session(`${label}-retained`, localDir, [mapped[0], 'Retained.'], fresh.id, { bounded: true, enabled: false, modelWindow: 65536 })
    const result = await session(label, localDir, [mapped, 'Checked.'], fresh.id, { bounded: true, enabled: false, modelWindow })
    runs.push({ label, peakWireBytes: Math.max(...result.requestBytes) })
    return result.requests[1]
  }
  let baselineBytes
  for (const [label, order] of [['shared-forward', [1, 2]], ['shared-reverse', [2, 1]]]) {
    await check(label, async () => {
      const request = await exercise(label, order.map(large))
      for (const [index, block] of order.entries()) {
        const result = page(request, `${label}-0${index ? `-${index}` : ''}`)
        const text = result.pieces?.[0]?.text
        assert(text && blocks[block - 1].startsWith(text), `${label}: each large range must deliver an exact prefix`)
        assert(result.unread?.next, `${label}: each large range must have a continuation`)
        if (label === 'shared-forward' && index === 0) baselineBytes = Buffer.byteLength(text)
      }
    })
  }
  for (const [label, calls, smallIndex] of [['shared-small-last', [makeRead(), small], 1], ['shared-small-first', [small, makeRead()], 0]]) {
    await check(label, async () => {
      const request = await exercise(label, calls)
      const result = page(request, `${label}-0${smallIndex ? `-${smallIndex}` : ''}`)
      assert.equal(result.pieces?.[0]?.text, escaped, `${label}: explicit small range takes precedence`)
      const broad = page(request, `${label}-0${smallIndex ? '' : '-1'}`)
      assert(broad.pieces?.[0]?.text.length > 0, `${label}: the broader request still receives evidence`)
    })
  }
  await check('mixed and window', async () => {
  const mixedBefore = await exercise('shared-other-before', [{ name: tool, args: {} }, large(1)])
  const afterOther = page(mixedBefore, 'shared-other-before-0-1')
  assert.equal(afterOther.status, 'insufficient_capacity', 'A committed large tool result consumes the available window')
  const mixedAfter = await exercise('shared-other-after', [large(1), { name: tool, args: {} }])
  const beforeOther = page(mixedAfter, 'shared-other-after-0')
  assert.equal(beforeOther.status, 'insufficient_capacity', 'An unknown later tool result must produce a compact hint')
  const high = await exercise('shared-window-high', [large(1), large(2)], 65536)
  assert(Buffer.byteLength(page(high, 'shared-window-high-0').pieces[0].text) > baselineBytes, 'A larger window permits a larger fragment')
  const retained = await exercise('shared-retained', [large(1), large(2)], 12000, true)
  const retainedFirst = page(retained, 'shared-retained-0')
  assert(retainedFirst.status === 'insufficient_capacity' || Buffer.byteLength(retainedFirst.pieces[0].text) < baselineBytes, 'Retained readback consumes the available window')
  })
  console.log(JSON.stringify({ sharedReadWindow: runs, processMeasurements, failures, measurement: 'HTTP request body bytes; CLI peak RSS from /usr/bin/time -l; token usage not measured', root }))
  assert.deepEqual(failures, [], 'Shared read window acceptance failures')
}

async function checkNavigationRetirement() {
  const sources = Array.from({ length: 12 }, (_, index) => `retirement-source-${index}-` + 'z'.repeat(12000))
  await writeFile(boundedFixture, [
    "export const inject = ['tools']",
    "export function apply(ctx) { ctx.tools.register({",
    "name: 'staging_bounded_fixture', description: 'Return evidence.',",
    "parameters: { type: 'object', properties: { index: { type: 'integer' } }, required: ['index'] },",
    "output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },",
    `execute({ index }) { return ${JSON.stringify(sources)}[index] },`,
    "}) }",
  ].join('\n'))
  const fixture = { name: 'staging_bounded_fixture', args: {} }
  const browse = args => ({ name: 'context_staging_browse', args })
  const output = (requests, index, call) => JSON.parse(toolOutput(requests[index], call))
  const prompt = 'Keep constraint NAV-CONSTRAINT-47. Unfinished item NAV-UNFINISHED-82 must remain unresolved.'
  const modelWindow = 20000
  // Installed DSH estimates a single text tool message as ceil(UTF-16 length / 4) + 8.
  const sourceEstimate = sources.reduce((sum, source) => sum + Math.ceil(source.length / 4) + 8, 0)
  assert(sourceEstimate > modelWindow, 'The captured leaf corpus exceeds the configured window under the DSH estimator')
  const runs = []
  for (const enabled of [true, false]) {
  const mode = enabled ? 'enabled' : 'disabled'
  const dir = join(home, `navigation-${mode}-evidence`)
  const started = Date.now()
  const inventory = []
  let origin
  let known = new Set()
  for (let index = 0; index < 12; index++) {
    const label = `navigation-${mode}-origin-${index}`
    origin = await session(label, dir, [{ ...fixture, args: { index } }, conclusion], origin?.id,
      { bounded: true, finalAnswerTools: [fixture.name] })
    assert.equal(toolOutput(origin.requests[1], `${label}-0`), sources[index])
    const files = (await readdir(dir)).filter(name => /^[a-f0-9]{64}-cs-file-.*[.]json$/.test(name))
    const added = files.filter(name => !known.has(name))
    assert.equal(added.length, 1, `${label}: expected one new card`)
    const card = JSON.parse(await readFile(join(dir, added[0]), 'utf8'))
    inventory.push({ id: card.id, part: card.results[0].part, observation: card.results[0].seq })
    known = new Set(files)
  }
  const label = `navigation-${mode}`
  const result = await session(label, dir, [
      browse({}),
      requests => browse({ snapshot: output(requests, 1, `${label}-0`).snapshot, parent: 'tasks', retirePrevious: true }),
      browse({}),
      requests => browse({ snapshot: output(requests, 3, `${label}-2`).snapshot, parent: 'recent', limit: 2, retirePrevious: true }),
      requests => {
        const page = output(requests, 4, `${label}-3`)
        assert(page.next, 'Wide directory must expose a continuation')
        return browse({ ...page.next, retirePrevious: true })
      },
      requests => {
        const leaves = output(requests, 5, `${label}-4`).entries
        assert.equal(leaves.length, 2)
        return leaves.map(leaf => ({ name: 'context_staging_read', args: { id: leaf.id, part: leaf.part, selection: { maxBytes: 100 } } }))
      },
      'Comparison remains unfinished.',
    ], origin.id, { bounded: true, enabled, autoStage: false, modelWindow, userPrompt: prompt, measureDirectory: dir })
    assert(result.directoryGrowth?.length >= 7, 'Record directory size before each request')
    assert(result.directoryGrowth.some(row => row.objects > 0 && row.bytes > 0), 'Browsing must create measured directory objects')
    const before = toolOutput(result.requests[1], `${label}-0`)
    const after = toolOutput(result.requests[2], `${label}-0`)
    if (enabled) {
      assert(before && after && before !== after && after.length < before.length, 'Completed root navigation must be shortened in the next model request')
      assert.deepEqual(JSON.parse(after), { retired: true, reopen: { snapshot: JSON.parse(before).snapshot, parent: 'root' } })
      const recent = JSON.parse(toolOutput(result.requests[4], `${label}-3`))
      assert.deepEqual(JSON.parse(toolOutput(result.requests[5], `${label}-3`)),
        { retired: true, reopen: { snapshot: recent.snapshot, parent: 'recent', limit: 2 } })
    } else {
      for (const [index, call] of [[0, 1], [2, 3], [3, 4]]) {
        assert.equal(toolOutput(result.requests[call], `${label}-${index}`), toolOutput(result.requests[call + 1], `${label}-${index}`), `${label}: page must remain unchanged`)
      }
    }
    assert.equal(toolOutput(result.requests[2], `${label}-1`), toolOutput(result.requests[3], `${label}-1`), 'A page remains unchanged without explicit retirement')
    const finalRequest = result.requests[6]
    const compared = []
    const leaves = output(result.requests, 5, `${label}-4`).entries
    for (const [position, sourceIndex] of [9, 8].entries()) {
      const id = `${label}-5${position ? '-1' : ''}`
      const expected = inventory[sourceIndex]
      for (const key of ['id', 'part', 'observation']) assert.equal(leaves[position][key], expected[key])
      const page = JSON.parse(toolOutput(finalRequest, id))
      for (const key of ['id', 'part', 'observation']) assert.equal(page.origin[key], expected[key])
      const text = page.pieces?.[0]?.text
      assert.equal(text, sources[sourceIndex].slice(0, 100), `${id}: comparison evidence must match its source`)
      compared.push(text)
    }
    assert.notEqual(compared[0], compared[1], 'Parallel comparison must preserve both distinct displays')
    const messages = JSON.stringify(finalRequest.messages)
    assert(messages.includes('NAV-CONSTRAINT-47') && messages.includes('NAV-UNFINISHED-82'))
    const browseAndReadIds = new Set([0, 1, 2, 3, 4, 5, '5-1'].map(step => `${label}-${step}`))
    const calls = finalRequest.messages.filter(message => message.role === 'assistant' &&
      message.tool_calls?.some(call => browseAndReadIds.has(call.id)))
    assert.equal(calls.length, 6)
    assert(calls.every(message => message.content === 'I will inspect the evidence.'))
    const callIds = calls.flatMap(message => message.tool_calls.map(call => call.id))
    assert.deepEqual(callIds.sort(), [...browseAndReadIds].sort())
    for (const id of callIds) {
      assert.equal(finalRequest.messages.filter(message => message.role === 'tool' && message.tool_call_id === id).length, 1,
        `Expected one paired result for ${id}`)
    }
    runs.push({ mode, elapsedMs: Date.now() - started, directoryGrowth: result.directoryGrowth, directoryGrowthPath: join(root, `${label}.directory-growth.json`), requestBytes: result.requestBytes, comparedSha256: compared.map(sha256), locators: [inventory[9], inventory[8]] })
    if (enabled) {
      const retired = [0, 2, 3].map(index => {
        const id = `${label}-${index}`
        const marker = JSON.parse(toolOutput(finalRequest, id))
        assert.equal(marker.retired, true)
        return { reopen: marker.reopen, prior: toolOutput(result.requests[index + 1], id) }
      })
      const replay = await session('navigation-reopen', dir, [retired.map(page => browse(page.reopen)), 'Navigation replayed.'],
        origin.id, { bounded: true, autoStage: false, modelWindow })
      for (const [index, page] of retired.entries()) {
        const id = `navigation-reopen-0${index ? `-${index}` : ''}`
        assert.equal(toolOutput(replay.requests[1], id), page.prior)
      }
    }
    assert.deepEqual(new Set((await readdir(dir)).filter(name => /^[a-f0-9]{64}-cs-file-.*[.]json$/.test(name))), known)
  }
  assert.deepEqual(runs[0].comparedSha256, runs[1].comparedSha256)
  console.log(JSON.stringify({ root, sourceSha256: sources.map(sha256), sourceBytes: sources.map(source => Buffer.byteLength(source)),
    totalLeafBytes: sources.reduce((sum, source) => sum + Buffer.byteLength(source), 0), sourceEstimate,
    modelWindow, runs, processMeasurements, measurement: 'HTTP request body bytes and CLI peak RSS; model token usage not measured' }))
  assert.equal(env.NODE_PATH, undefined)
}

async function checkReadbackRetirement() {
  const sources = ['PLAIN-SOURCE-39:' + 'a'.repeat(6000), 'RANGED-SOURCE-72:' + 'b'.repeat(12000)]
  await writeFile(boundedFixture, [
    "export const inject = ['tools']",
    "export function apply(ctx) { ctx.tools.register({",
    "name: 'staging_bounded_fixture', description: 'Return evidence.',",
    "parameters: { type: 'object', properties: { index: { type: 'integer' } }, required: ['index'] },",
    "output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },",
    `execute({ index }) { return ${JSON.stringify(sources)}[index] },`,
    "}) }",
  ].join('\n'))
  const dir = join(home, 'readback-retirement-evidence')
  const config = { bounded: true, finalAnswerTools: ['staging_bounded_fixture'] }
  const locators = []
  let origin
  let known = new Set()
  for (let index = 0; index < sources.length; index++) {
    const label = `retire-origin-${index}`
    origin = await session(label, dir, [{ name: 'staging_bounded_fixture', args: { index } }, conclusion], origin?.id, config)
    assert.equal(toolOutput(origin.requests[1], `${label}-0`), sources[index])
    const files = (await readdir(dir)).filter(name => /^[a-f0-9]{64}-cs-file-.*[.]json$/.test(name))
    const added = files.filter(name => !known.has(name))
    assert.equal(added.length, 1)
    const card = JSON.parse(await readFile(join(dir, added[0]), 'utf8'))
    locators.push({ id: card.id, part: card.results[0].part })
    known = new Set(files)
  }
  const readback = args => ({ name: 'context_staging_read', args })
  const prompt = 'Keep READBACK-CONSTRAINT-57, unresolved READBACK-QUESTION-94, and the explicitly retained excerpt.'
  const answer = 'Comparison answer READBACK-ANSWER-26.'
  const compared = await session('retire-compare', dir, [
    [readback(locators[0]), readback({ ...locators[1], selection: { maxBytes: 3000 } }),
      readback({ ...locators[0], selection: { maxBytes: 600 }, retain: true })],
    requests => {
      const page = JSON.parse(toolOutput(requests[1], 'retire-compare-0-1'))
      assert(page.unread.next, 'Ranged evidence must have a continuation')
      return readback(page.unread.next)
    },
    answer,
  ], origin.id, { bounded: true, userPrompt: prompt })
  const ids = ['retire-compare-0', 'retire-compare-0-1', 'retire-compare-1']
  const delivered = ids.map((id, index) => toolOutput(compared.requests[index < 2 ? 1 : 2], id))
  const retainedId = 'retire-compare-0-2'
  const retained = toolOutput(compared.requests[2], retainedId)
  assert.equal(JSON.parse(retained).pieces[0].text, sources[0].slice(0, 600))
  assert.equal(JSON.parse(retained).unread.next.retain, true)
  assert.equal(delivered[0], sources[0])
  const firstPage = JSON.parse(delivered[1])
  const nextPage = JSON.parse(delivered[2])
  assert.equal(firstPage.pieces[0].text, sources[1].slice(0, 3000))
  assert.equal(nextPage.pieces[0].text, sources[1].slice(3000, 6000))
  for (const [index, id] of ids.entries()) assert.equal(toolOutput(compared.requests[2], id), delivered[index], 'Comparison evidence must remain until the normal answer')
  const inventory = (await readdir(dir)).filter(name => /^[a-f0-9]{64}-cs-file-.*[.]json$/.test(name) || name.includes('-copy-')).sort()
  const checkRetired = request => ids.map((id, index) => {
    const raw = toolOutput(request, id)
    assert(raw?.startsWith('{'), `${id}: expected compact retired JSON`)
    const result = JSON.parse(raw)
    assert.equal(result.retired, true, `${id}: expected retired readback`)
    assert.equal(result.reopen.id, locators[index === 0 ? 0 : 1].id)
    assert.equal(result.reopen.part, locators[index === 0 ? 0 : 1].part)
    assert(raw.length < delivered[index].length, `${id}: retirement must save space`)
    assert(request.messages.some(message => message.role === 'assistant' && message.tool_calls?.some(call => call.id === id)))
    return result.reopen
  })
  const after = await session('retire-after', dir, ['Next answer.'], origin.id, { bounded: true })
  const reopen = checkRetired(after.requests[0])
  assert.equal(toolOutput(after.requests[0], retainedId), retained, 'The user-designated excerpt must remain verbatim')
  const messages = JSON.stringify(after.requests[0].messages)
  for (const text of [prompt, answer, 'I will inspect the evidence.']) assert(messages.includes(text))
  const replay = await session('retire-replay', dir, [reopen.map(readback), 'Replay complete.'], origin.id, { bounded: true })
  for (const [index, text] of delivered.entries()) assert.equal(toolOutput(replay.requests[1], `retire-replay-0${index ? `-${index}` : ''}`), text)
  assert(JSON.stringify(replay.requests[0].messages).includes('Next answer.'))
  const again = await session('retire-again', dir, ['Checked again.'], origin.id, { bounded: true })
  checkRetired(again.requests[0])
  assert.equal(toolOutput(again.requests[0], retainedId), retained)
  for (const [index, text] of delivered.entries()) {
    const retired = JSON.parse(toolOutput(again.requests[0], `retire-replay-0${index ? `-${index}` : ''}`))
    assert.equal(retired.retired, true)
    assert(JSON.stringify(retired).length < text.length)
  }
  assert.deepEqual((await readdir(dir)).filter(name => /^[a-f0-9]{64}-cs-file-.*[.]json$/.test(name) || name.includes('-copy-')).sort(), inventory)
  const runs = { compared, after, replay, again }
  for (const [label, result] of Object.entries(runs)) {
    assert.equal(result.summaries, 0, `${label}: no summary requests expected`)
    assert.equal(result.requests.length, label === 'compared' ? 3 : label === 'replay' ? 2 : 1)
  }
  console.log(JSON.stringify({ root, locators, deliveredSha256: delivered.map(sha256), requestBytes: Object.fromEntries(Object.entries(runs).map(([label, result]) => [label, result.requestBytes])), processMeasurements, measurement: 'HTTP request body bytes and CLI peak RSS; model token usage not measured' }))
}

async function checkGrepFailure() {
  const config = { finalAnswerBatch: true, captureEvents: true, expectedOutcome: 'completed' }
  const invalid = { name: 'grep', args: { path: cwd, pattern: 'level=(?!INFO|WARN)' } }
  const failures = []
  for (const [label, calls, errorStep, successStep] of [
    ['grep-before', [invalid, read], 0, 1],
    ['grep-after', [read, invalid], 1, 0],
  ]) {
    const turn = await session(label, evidenceDir, [...calls, conclusion], undefined, config)
    const errorId = `${label}-${errorStep}`, successId = `${label}-${successStep}`
    const error = toolOutput(turn.requests[errorStep + 1], errorId)
    const original = toolOutput(turn.requests[successStep + 1], successId)
    assert(error && /regex|regular expression|parse/i.test(error), `${label}: expected the native invalid regex failure`)
    assert(original?.includes(marker))
    const next = await session(`${label}-reopen`, evidenceDir, ['Follow-up complete.'], turn.id, config)
    assert.equal(toolOutput(next.requests[0], errorId), error, `${label}: failure must remain verbatim`)
    const messages = next.requests[0].messages
    for (const [id, name] of [[errorId, 'grep'], [successId, 'read']]) {
      assert(messages.some(message => message.role === 'assistant' && message.tool_calls?.some(call => call.id === id && call.function.name === name)), `${label}: ${name} call must remain visible`)
    }
    assert(messages.some(message => message.role === 'assistant' && message.content === 'I will inspect the evidence.'))
    const reduced = toolOutput(next.requests[0], successId)
    if (!/context_staging_read cs-file-/.test(reduced ?? '') || reduced.includes(marker)) failures.push(label)
  }
  console.log(JSON.stringify({ scenario: 'grep-failure', root, failures }))
  assert.deepEqual(failures, [], 'A native grep failure must not prevent an independent result from staging')
}

async function checkOrdinaryResultFailure() {
  const config = { finalAnswerBatch: true, captureEvents: true, expectedOutcome: 'completed' }
  const missing = { name: 'read', args: { file_path: join(cwd, 'missing-records.txt') } }
  const initial = await session('ordinary-initial', evidenceDir, [[missing, read], conclusion], undefined, config)
  const initialFailure = 'ordinary-initial-0', originalCall = 'ordinary-initial-0-1'
  const original = toolOutput(initial.requests[1], originalCall)
  const initialError = toolOutput(initial.requests[1], initialFailure)
  assert(original?.includes(marker))
  assert(initialError && initial.events.some(event => event.type === 'tool_result' && event.callId === initialFailure && event.status === 'error'))
  const returnedCall = 'ordinary-readback-0', laterFailure = 'ordinary-readback-1'
  let id, part
  const recovered = await session('ordinary-readback', evidenceDir, [requests => {
    const first = requests[0]
    assert.equal(toolOutput(first, initialFailure), initialError, 'The failed tool result must stay verbatim')
    const short = toolOutput(first, originalCall)
    const locator = short?.match(/context_staging_read (cs-file-[a-f0-9-]+) (\d+)\/\d+/)
    assert(locator && !short.includes(marker), 'An ordinary sibling error must not veto independent native staging')
    id = locator[1]
    part = Number(locator[2])
    return { name: 'context_staging_read', args: { id, part } }
  }, missing, 'Readback complete.'], initial.id, config)
  const recalled = toolOutput(recovered.requests[1], returnedCall)
  const laterError = toolOutput(recovered.requests[2], laterFailure)
  assert.equal(recalled, original)
  assert.equal(toolOutput(recovered.requests[2], returnedCall), original)
  assert(laterError && recovered.events.some(event => event.type === 'tool_result' && event.callId === laterFailure && event.status === 'error'))
  const after = await session('ordinary-after', evidenceDir, ['Follow-up complete.'], initial.id, config)
  const first = after.requests[0]
  assert.equal(toolOutput(first, initialFailure), initialError)
  assert.equal(toolOutput(first, laterFailure), laterError)
  for (const callId of [initialFailure, originalCall, returnedCall, laterFailure]) {
    assert(first.messages.some(message => message.role === 'assistant' && message.tool_calls?.some(call => call.id === callId)))
  }
  for (const text of ['I will inspect the evidence.', conclusion, 'Readback complete.']) {
    assert(first.messages.some(message => message.role === 'assistant' && message.content === text))
  }
  for (const text of ['User instruction ordinary-initial.', 'User instruction ordinary-readback.']) {
    assert(first.messages.some(message => message.role === 'user' && (message.content === text ||
      Array.isArray(message.content) && message.content.some(block => block.type === 'text' && block.text === text))))
  }
  const retirement = toolOutput(first, returnedCall)
  assert(retirement?.length < recalled.length, 'A successfully delivered readback must retire after normal completion')
  const receipt = JSON.parse(retirement)
  assert.equal(receipt.retired, true)
  assert.equal(receipt.reopen.id, id)
  assert.equal(receipt.reopen.part, part)
  for (const [label, plan, errorStep, successStep] of [
    ['ordinary-before', [missing, read, conclusion], 0, 1],
    ['ordinary-later', [read, missing, conclusion], 1, 0],
  ]) {
    const turn = await session(label, evidenceDir, plan, undefined, config)
    const failedCall = `${label}-${errorStep}`, successfulCall = `${label}-${successStep}`
    const failure = toolOutput(turn.requests[errorStep + 1], failedCall)
    assert(failure && turn.events.some(event => event.type === 'tool_result' && event.callId === failedCall && event.status === 'error'))
    assert(toolOutput(turn.requests[successStep + 1], successfulCall)?.includes(marker))
    const followup = await session(`${label}-after`, evidenceDir, ['Follow-up complete.'], turn.id, config)
    assert.equal(toolOutput(followup.requests[0], failedCall), failure)
    const reduced = toolOutput(followup.requests[0], successfulCall)
    assert.match(reduced, /context_staging_read cs-file-/)
    assert(!reduced.includes(marker))
  }
  console.log(JSON.stringify({ scenario: 'ordinary-result-failure', originalSha256: sha256(original), readbackSha256: sha256(recalled),
    initialErrorSha256: sha256(initialError), laterErrorSha256: sha256(laterError), readbackBytes: Buffer.byteLength(recalled), retiredBytes: Buffer.byteLength(retirement) }))
}

async function checkSessionFiles() {
  const first = await session('initial', evidenceDir, [read, conclusion])
  const notice = 'Session history is available. Use context_staging_browse with no arguments to open the directory.'
  assert(!JSON.stringify(first.requests[0].messages).includes(notice), 'Empty history must not advertise an entry')
  const original = toolOutput(first.requests[1], 'initial-0')
  assert(original?.includes(marker), 'The original must reach a real model request first')
  assert(first.requests[1].messages.some(message => message.role === 'assistant' && message.content === 'I will inspect the evidence.'))
  await writeFile(input, 'New file version.\n')
  const reopen = await session('reopen', evidenceDir, ['Reopen complete.'], first.id)
  const request = reopen.requests[0]
  for (const projected of reopen.requests) {
    assert(!JSON.stringify(projected.messages).includes(notice), 'No projected request may contain a synthetic history entry')
  }
  const staged = toolOutput(request, 'initial-0')
  const id = staged?.match(/context_staging_read (cs-file-[a-f0-9-]+) 1\/1/)?.[1]
  assert(id, 'The reopened request must contain the new-format card and result number')
  const files = await readdir(evidenceDir)
  assert.equal(files.filter(name => /^[a-f0-9]{64}-cs-file-.*[.]json$/.test(name)).length, 1, 'A single result must produce a single evidence card')
  assert(!staged.includes(marker) && staged.length < original.length)
  assert(request.messages.some(message => message.role === 'assistant' && message.content === conclusion))
  assert(request.messages.some(message => message.role === 'assistant' && message.tool_calls?.some(call => call.id === 'initial-0')))
  assert(request.messages.some(message => message.role === 'assistant' && message.content === 'I will inspect the evidence.'))
  assert(request.messages.some(message => message.role === 'user' && (message.content === 'User instruction initial.' ||
    Array.isArray(message.content) && message.content.some(block => block.type === 'text' && block.text === 'User instruction initial.'))))
  const names = request.tools.map(tool => tool.function.name)
  assert(names.includes('context_staging_read'))
  assert(!names.includes('context_staging_search'))
  const locate = { name: 'context_staging_read', args: { id, part: 1 } }
  const restored = await session('readback', evidenceDir, [locate, 'Readback complete.'], first.id, { enabled: false })
  const recovered = toolOutput(restored.requests[1], 'readback-0')
  assert.equal(recovered, original, 'Readback must equal the prior request display after changing the current file')
  const wrong = await session('wrong-part', evidenceDir, [{ ...locate, args: { id, part: 2 } }, 'No such result.'], first.id)
  assert.match(toolOutput(wrong.requests[1], 'wrong-part-0'), /Unknown evidence part/i)
  assert(!toolOutput(wrong.requests[1], 'wrong-part-0').includes(marker))
  const foreign = await session('foreign', evidenceDir, [locate, 'No such card.'])
  assert.notEqual(foreign.id, first.id)
  assert(!JSON.stringify(foreign.requests[0].messages).includes(notice), 'Another session must not inherit the entry')
  assert(!toolOutput(foreign.requests[1], 'foreign-0').includes(marker))
  await writeFile(input, material)
  const blocked = await session('save-failure', unavailableDir, [read, conclusion])
  const blockedOriginal = toolOutput(blocked.requests[1], 'save-failure-0')
  assert.equal(blockedOriginal, original)
  const preserved = await session('failure-reopen', unavailableDir, ['Original still available.'], blocked.id)
  assert.equal(toolOutput(preserved.requests[0], 'save-failure-0'), blockedOriginal)
  assert.deepEqual(await readdir(evidenceDir), files)
  assert.deepEqual(await readFile(legacy), legacyStat)
  assert.deepEqual((await readdir(home)).filter(name => name.startsWith('old-snapshot.sqlite')), ['old-snapshot.sqlite'])

  // Two observations of identical displayed content share a version, not an identity.
  const observationDir = join(home, 'observation-evidence')
  const batchConfig = { finalAnswerBatch: true }
  const batch = await session('observations', observationDir, [[read, read], conclusion], undefined, batchConfig)
  const displays = [toolOutput(batch.requests[1], 'observations-0'), toolOutput(batch.requests[1], 'observations-0-1')]
  assert(displays.every(display => display?.includes(marker)), 'Both native reads must reach the model')
  assert.equal(displays[0], displays[1])
  const routeDirectory = join(observationDir, `${sha256(batch.id)}-observations`)
  const firstRoutes = (await readdir(routeDirectory)).filter(name => /^\d+\.json$/.test(name))
  assert.equal(firstRoutes.length, 2)
  const pendingRoutePath = join(routeDirectory, firstRoutes.sort()[0])
  const { confirmed, ...pendingRoute } = JSON.parse(await readFile(pendingRoutePath, 'utf8'))
  assert.equal(confirmed, true)
  // Recreate the durable state immediately before the confirmation write.
  await writeFile(pendingRoutePath, JSON.stringify(pendingRoute))
  const revisedMaterial = material.replace(marker, '新版展示-94b2-🌿')
  await writeFile(input, revisedMaterial)
  const revised = await session('revised', observationDir, [read, conclusion], batch.id, batchConfig)
  const revisedDisplay = toolOutput(revised.requests[1], 'revised-0')
  assert(revisedDisplay?.includes('新版展示-94b2-🌿'))
  const partial = await session('partial-display', observationDir, [{ ...read, args: { ...read.args, offset: 1, limit: 40 } }, conclusion], batch.id, batchConfig)
  const partialDisplay = toolOutput(partial.requests[1], 'partial-display-0')
  assert(partialDisplay?.includes('humidity 0') && !partialDisplay.includes('新版展示-94b2-🌿'))
  assert.match(partialDisplay, /Showing lines 1-40 of 96. Use offset=41 to continue./)
  const query = args => ({ name: 'context_staging_read', args })
  const discover = await session('discover', observationDir, [query({ source: input }), 'Candidates received.'], batch.id, batchConfig)
  const discoveryOutput = toolOutput(discover.requests[1], 'discover-0')
  assert(discoveryOutput?.startsWith('{'), `Expected candidate JSON, got: ${discoveryOutput}`)
  const candidates = JSON.parse(discoveryOutput).candidates
  assert.equal(candidates.length, 4, 'All observations must remain distinct after a new version and partial read')
  assert(candidates.every(candidate => candidate.source === input && /^cs-file-[a-f0-9-]+$/.test(candidate.id) &&
    Number.isInteger(candidate.part) && /^[a-f0-9]{64}$/.test(candidate.version) && Number.isInteger(candidate.observation)))
  assert.equal(new Set(candidates.map(candidate => candidate.observation)).size, 4)
  const versions = [...new Set(candidates.map(candidate => candidate.version))]
  assert.equal(versions.length, 3)
  const oldVersion = versions.find(version => candidates.filter(candidate => candidate.version === version).length === 2)
  assert(oldVersion, 'Identical observations must retain their shared version')
  const oldCandidates = candidates.filter(candidate => candidate.version === oldVersion)
  assert.equal(oldCandidates[0].id, oldCandidates[1].id)
  assert.deepEqual(oldCandidates.map(candidate => candidate.part), [1, 2])

  // Exercise the public directory through real host requests, including reopen.
  const browse = args => ({ name: 'context_staging_browse', args })
  async function directory(label, args) {
    const result = await session(label, observationDir, [browse(args), 'Directory received.'], batch.id, batchConfig)
    assert(result.requests[0].tools.some(tool => tool.function.name === 'context_staging_browse'))
    return JSON.parse(toolOutput(result.requests[1], `${label}-0`))
  }
  const rootPage = await directory('browse-root', {})
  assert.equal(typeof rootPage.snapshot, 'string')
  assert.deepEqual(rootPage.entries.map(entry => [entry.kind, entry.path]),
    [['branch', 'tasks'], ['branch', 'versions'], ['branch', 'recent']])
  const snapshot = rootPage.snapshot
  const recentPage = await directory('browse-recent-first', { snapshot, parent: 'recent', limit: 2 })
  assert.equal(recentPage.entries.length, 2)
  assert(recentPage.next, 'A bounded directory must expose its continuation')
  assert.equal(typeof recentPage.next.cursor, 'string')
  assert.equal(recentPage.next.parent, 'recent')
  assert.equal(recentPage.next.snapshot, snapshot)
  const recentTail = await directory('browse-recent-next', recentPage.next)
  const crossed = await session('browse-cross-parent', observationDir,
    [browse({ ...recentPage.next, parent: 'versions' }), 'Rejected.'], batch.id, batchConfig)
  assert.match(toolOutput(crossed.requests[1], 'browse-cross-parent-0'), /invalid|cursor|error/i)
  const recent = [...recentPage.entries, ...recentTail.entries]
  assert.equal(recent.length, candidates.length)
  assert.deepEqual(recent.map(entry => entry.observation),
    candidates.map(candidate => candidate.observation).sort((a, b) => b - a))
  for (const entry of recent) {
    const candidate = candidates.find(item => item.observation === entry.observation)
    assert(candidate)
    for (const key of ['id', 'part', 'source', 'version']) assert.equal(entry[key], candidate[key])
    assert.equal(entry.kind, 'observation')
    assert.equal(entry.versionKind, 'display-digest')
    assert(['pending', 'readable', 'unconfirmed'].includes(entry.status))
    assert(entry.range && (entry.range.displayBlocks === null || Number.isInteger(entry.range.displayBlocks)))
    assert(Array.isArray(entry.gaps) && entry.gaps.every(gap => typeof gap === 'string'))
  }
  for (const branch of ['tasks', 'versions']) {
    const groups = await directory(`browse-${branch}`, { snapshot, parent: branch })
    assert(groups.entries.length > 0)
    const leaves = []
    for (const [index, group] of groups.entries.entries()) {
      assert.equal(group.kind, 'branch')
      assert(group.path.startsWith(`${branch}/`))
      const page = await directory(`browse-${branch}-${index}`, { snapshot, parent: group.path })
      leaves.push(...page.entries)
    }
    assert.deepEqual(leaves.map(entry => entry.observation).sort((a, b) => a - b),
      candidates.map(candidate => candidate.observation).sort((a, b) => a - b))
  }
  // Official event-backed displays are pending until retrieved via the read tool.
  const leaf = recent[0]
  assert.equal(leaf.status, 'pending')
  assert(leaf.gaps.includes('source_extent_unknown'))
  const leafRead = await session('browse-leaf-read', observationDir, [query({ id: leaf.id, part: leaf.part }), 'Read.'], batch.id, batchConfig)
  const leafIndex = candidates.findIndex(candidate => candidate.observation === leaf.observation)
  assert.equal(toolOutput(leafRead.requests[1], 'browse-leaf-read-0'), [displays[0], displays[1], revisedDisplay, partialDisplay][leafIndex])
  await session('browse-new-observation', observationDir, [read, conclusion], batch.id, batchConfig)
  const oldSnapshot = await directory('browse-old-snapshot', { snapshot, parent: 'recent' })
  assert.deepEqual(oldSnapshot.entries.map(entry => entry.observation), recent.map(entry => entry.observation))
  const newRoot = await directory('browse-new-root', {})
  const newRecent = await directory('browse-new-recent', { snapshot: newRoot.snapshot, parent: 'recent' })
  assert.equal(newRecent.entries.length, recent.length + 1)
  assert(newRecent.entries[0].observation > recent[0].observation)

  const oldLookup = await session('old-ambiguous', observationDir, [query({ source: input, version: oldVersion }), 'Candidates received.'], batch.id, batchConfig)
  const byObservation = items => [...items].sort((a, b) => a.observation - b.observation)
  assert.deepEqual(byObservation(JSON.parse(toolOutput(oldLookup.requests[1], 'old-ambiguous-0')).candidates), byObservation(oldCandidates))
  for (const [index, candidate] of candidates.entries()) {
    const expected = [displays[0], displays[1], revisedDisplay, partialDisplay][index]
    for (const [method, args] of Object.entries({ observation: { observation: candidate.observation },
      qualified: { source: input, version: candidate.version, observation: candidate.observation },
      card: { id: candidate.id, part: candidate.part } })) {
      const label = `restore-${index}-${method}`
      const result = await session(label, observationDir, [query(args), 'Restored.'], batch.id, batchConfig)
      assert.equal(toolOutput(result.requests[1], `${label}-0`), expected, `${label} must restore the exact historical display`)
    }
  }
  const stranger = await session('observation-foreign', observationDir, [query({ observation: candidates[0].observation }), 'Rejected.'], undefined, batchConfig)
  assert.notEqual(stranger.id, batch.id)
  assert.match(toolOutput(stranger.requests[1], 'observation-foreign-0'), /unknown|not found|error/i)
  assert(!toolOutput(stranger.requests[1], 'observation-foreign-0').includes(marker))
  const missing = await session('observation-missing', observationDir, [query({ source: join(cwd, 'missing.txt') }), 'Rejected.'], batch.id, batchConfig)
  assert.match(toolOutput(missing.requests[1], 'observation-missing-0'), /unknown|not found|error/i)

  const spillDir = join(home, 'spill-evidence')
  const omitted = '02e98a7dd4b06f2c'
  const spill = await session('spill-preview', spillDir, [{ name: 'staging_fixture', args: {} }, conclusion],
    undefined, { finalAnswerTools: ['staging_fixture'] }, true)
  const preview = toolOutput(spill.requests[1], 'spill-preview-0')
  assert.match(preview, /Omitted \d+ bytes.*Full formatted result stored at:/)
  assert.doesNotMatch(preview, new RegExp(omitted))
  const asset = preview.match(/Full formatted result stored at: (.+?)\. Use read/)?.[1]
  const spillRoot = await realpath(join(home, 'spill'))
  assert(asset, 'The official preview must include a spill locator')
  const assetPath = await realpath(asset)
  assert(assetPath.startsWith(`${spillRoot}/`), 'Read only the isolated fixture asset')
  const spilled = await readFile(assetPath, 'utf8')
  assert(spilled.includes(omitted), 'The omitted marker must exist in the official asset')
  assert(!spilled.includes('fixture-uninspected-dc90af03'), 'The never-rendered field must stay outside the display')
  const spillFiles = await readdir(spillDir)
  const spillCard = spillFiles.find(name => name.endsWith('.json'))
  assert(spillCard, 'The official Spill preview must be staged')
  const { id: previewId } = JSON.parse(await readFile(join(spillDir, spillCard), 'utf8'))
  // No synthetic history entry is projected; native compaction summarizes the real span.
  const reopenedWorkspace = await realpath(cwd)
  const compacted = await session('native-compaction', spillDir, [
    { name: 'staging_pressure_fixture', args: {} }, browse({}), browse({}), 'Directory checked.',
  ], spill.id, { enabled: false, autoRecall: true,
    workspaceOverrides: { [reopenedWorkspace]: { autoRecall: true } },
    userPrompt: 'Review the earlier temperature records.' }, true, undefined, 'pressure')
  const checkpoint = 'automatically generated checkpoint condensing an earlier span'
  assert(compacted.summaries > 0, 'A real native summarization request must occur')
  const afterCheckpoint = compacted.requests.filter(request => JSON.stringify(request.messages).includes(checkpoint))
  assert(afterCheckpoint.length >= 2, 'Inspect sequential requests after the native checkpoint')
  for (const request of afterCheckpoint) {
    assert.equal(JSON.stringify(request.messages).split(notice).length - 1, 0, 'No projected request may contain a synthetic history entry')
    assert.doesNotMatch(JSON.stringify(request.messages), /Context Staging recall \(/)
    assert(request.tools.some(tool => tool.function.name === 'context_staging_browse'))
    assert(!JSON.stringify(request.messages).includes(omitted), 'Never inject undelivered content')
    for (const result of request.messages.filter(message => message.role === 'tool')) {
      assert(request.messages.some(message => message.role === 'assistant' && message.tool_calls?.some(call => call.id === result.tool_call_id)), 'Tool calls and results must remain paired')
    }
  }
  const compactRoot = JSON.parse(toolOutput(compacted.requests.find(request => toolOutput(request, 'native-compaction-1')), 'native-compaction-1'))
  assert.deepEqual(compactRoot.entries.map(entry => entry.path), ['tasks', 'versions', 'recent'])
  const compactRecent = await session('native-recent', spillDir, [browse({ snapshot: compactRoot.snapshot, parent: 'recent' }), 'Recent checked.'], spill.id, { enabled: false })
  const previewLeaf = JSON.parse(toolOutput(compactRecent.requests[1], 'native-recent-0')).entries.find(entry => entry.id === previewId)
  assert(previewLeaf, 'The directory must expose the original preview after compaction and process reopen')
  const overflow = await session('native-overflow', spillDir, [browse({}), 'Overflow recovered.'], spill.id,
    { enabled: false }, true, undefined, 'overflow')
  assert.equal(overflow.summaries, 1, 'The provider error must trigger a second native compaction')
  assert.equal(overflow.requests.length, 4, 'Expected overflow, summary, retry and tool continuation')
  const [refused, summary, retry, afterBrowse] = overflow.requests
  assert(JSON.stringify(summary.messages.at(-1)?.content).includes('Output only the checkpoint text'))
  assert(!JSON.stringify(summary.messages).includes(notice), 'Native overflow summary must not contain a synthetic history entry')
  assert(JSON.stringify(retry.messages).includes(checkpoint))
  for (const request of [refused, retry, afterBrowse]) {
    assert.equal(JSON.stringify(request.messages).split(notice).length - 1, 0, 'No projected request may contain a synthetic history entry')
    assert.deepEqual(request.tools, refused.tools)
  }
  assert.deepEqual(JSON.parse(toolOutput(afterBrowse, 'native-overflow-0')).entries.map(entry => entry.path), ['tasks', 'versions', 'recent'])
  const reopenedSpill = await session('spill-reopen', spillDir, [query({ id: previewId, part: 1 }), 'Preview recovered.'], spill.id, { enabled: false })
  assert.equal(JSON.stringify(reopenedSpill.requests[0].messages).split(notice).length - 1, 0, 'No projected request may contain a synthetic history entry')
  assert.equal(toolOutput(reopenedSpill.requests[1], 'spill-reopen-0'), preview)
  const previewRange = await session('spill-read-page', spillDir, [query({ id: previewId, part: 1, selection: { block: 1, maxBytes: 80 } }), 'Preview page recovered.'], spill.id, { enabled: false })
  const previewPage = JSON.parse(toolOutput(previewRange.requests[1], 'spill-read-page-0'))
  assert.equal(previewPage.pieces[0].text, preview.slice(0, 80))
  assert.equal(previewPage.sourceCoverage, 'unknown')
  assert.doesNotMatch(JSON.stringify(previewPage), new RegExp(omitted))
  assert.equal(new Set(spill.requests.flatMap(request => request.messages.flatMap(message => message.tool_calls ?? []))
    .filter(call => call.function.name === 'staging_fixture').map(call => call.id)).size, 1)
  assert(!reopenedSpill.requests.some(request => request.messages.some(message =>
    message.tool_calls?.some(call => call.function.name === 'staging_fixture'))), 'Recovery must not rerun the fixture')
  assert.equal(env.NODE_PATH, undefined)
  await writeFile(input, material)
  for (const cut of ['before-save', 'before-arm', 'before-replace', 'before-register']) {
    const dir = join(home, `crash-${cut}`)
    const killed = await session(`crash-${cut}`, dir, [read, conclusion], undefined, {}, false, cut)
    const initialDisplay = toolOutput(killed.requests[1], `crash-${cut}-0`)
    assert(initialDisplay?.includes(marker), `${cut}: original must reach the model`)
    const resumed = await session(`resume-${cut}`, dir, ['Resumed.'], killed.id, { autoStage: false })
    const displayed = toolOutput(resumed.requests[0], `crash-${cut}-0`)
    if (cut === 'before-register') {
      assert(!displayed.includes(marker), `${cut}: durable replacement should survive`)
    } else {
      assert.equal(displayed, initialDisplay, `${cut}: unsubmitted original should survive`)
    }
    if (cut === 'before-save') continue
    const cardFile = (await readdir(dir)).find(name => /^[a-f0-9]{64}-cs-file-.*\.json$/.test(name))
    assert(cardFile, `${cut}: saved card missing`)
    const card = JSON.parse(await readFile(join(dir, cardFile), 'utf8'))
    const observation = card.results[0].seq
    if (cut !== 'before-register') {
      const retried = await session(`retry-${cut}`, dir, [{ name: 'context_staging_retry', args: { id: card.id } }, 'Retried.'], killed.id, cut === 'before-arm' ? { autoStage: false } : {})
      assert.equal(JSON.parse(toolOutput(retried.requests[1], `retry-${cut}-0`)).status, 'committed')
      const afterRetry = await session(`after-retry-${cut}`, dir, ['Checked.'], killed.id, { autoStage: false })
      const replaced = toolOutput(afterRetry.requests[0], `crash-${cut}-0`)
      assert(replaced?.includes(card.id) && !replaced.includes(marker), `${cut}: retry must publish the saved card`)
    }
    const routeDir = join(dir, `${sha256(killed.id)}-observations`)
    const submissions = (await readdir(routeDir)).filter(name => name.startsWith(`${card.id}-submit-`)).sort()
    const again = await session(`retry-again-${cut}`, dir, [{ name: 'context_staging_retry', args: { id: card.id } }, 'Checked.'], killed.id)
    assert.equal(JSON.parse(toolOutput(again.requests[1], `retry-again-${cut}-0`)).status, 'committed')
    assert.deepEqual((await readdir(routeDir)).filter(name => name.startsWith(`${card.id}-submit-`)).sort(), submissions, `${cut}: retry must not submit again`)
    const recovered = await session(`recover-${cut}`, dir, [{ name: 'context_staging_read', args: cut === 'before-register' ? { observation } : { id: card.id, part: 1 } }, 'Recovered.'], killed.id, { autoStage: false })
    assert.equal(toolOutput(recovered.requests[1], `recover-${cut}-0`), initialDisplay, `${cut}: exact historical display must survive`)
  }
  console.log(JSON.stringify({ hostVersion: JSON.parse(await readFile(resolve(dirname(cli), '../package.json'), 'utf8')).version,
    sessionId: first.id, cardId: id, part: 1, originalBytes: Buffer.byteLength(original), stagedBytes: Buffer.byteLength(staged),
    originalSha256: sha256(original), readbackSha256: sha256(recovered), legacySha256: sha256(legacyStat),
    spill: { sessionId: spill.id, cardId: previewId, previewSha256: sha256(preview), omittedMarker: omitted },
    observations: candidates.map((candidate, index) => ({ ...candidate, wireSha256: sha256([displays[0], displays[1], revisedDisplay, partialDisplay][index]) })), root }))
}

async function checkDisabledHistory() {
  for (const [label, config] of [
    ['disabled-global', { enabled: false }],
    ['disabled-workspace', { workspaceOverrides: { [cwd]: { enabled: false } } }],
    ['retention-undeclared', { finalAnswerRetain: {} }],
  ]) {
    const dir = join(home, `${label}-evidence`)
    const first = await session(label, dir, [read, conclusion], undefined, config)
    const original = toolOutput(first.requests[1], `${label}-0`)
    assert(original?.includes(marker))
    const future = await session(`${label}-enabled`, dir, ['Continue with staging enabled.'], first.id)
    assert.equal(toolOutput(future.requests[0], `${label}-0`), original)
    await assert.rejects(stat(dir), { code: 'ENOENT' })
  }
}

async function checkPtcDisplay() {
  const tool = 'staging_bounded_fixture'
  const visible = 'PTC-INITIAL-45e9'
  const omitted = 'PTC-NOT-SERVED-f8d2'
  const output = [visible, ...Array(900).fill('inspection record 1762'), omitted].join(String.fromCharCode(10))
  await writeFile(boundedFixture, [
    "export const inject = ['tools']",
    'export function apply(ctx) { ctx.tools.register({',
    `  name: '${tool}', description: 'Return synthetic PTC records.',`,
    "  parameters: { type: 'object', properties: {} },",
    "  output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },",
    `  execute() { return ${JSON.stringify(output)} },`,
    '}) }',
  ].join(String.fromCharCode(10)))
  const call = { name: 'run_code', args: { code: `inspect(await tools.${tool}({}))`, description: 'Inspect synthetic records' } }
  const opts = { bounded: true, ptc: true, finalAnswerBatch: true, finalAnswerTools: [tool] }
  for (const [label, spillTokens] of [['ptc-truncated', undefined], ['ptc-spill', 500]]) {
    const dir = join(home, `${label}-evidence`)
    const first = await session(label, dir, [call, conclusion], undefined, { ...opts, spillTokens })
    const display = toolOutput(first.requests[1], `${label}-0`)
    assert(display?.includes(visible) && !display.includes(omitted))
    assert.match(display, /Program completed[.] Output was truncated/)
    const asset = display.match(/Full formatted result stored at: (.+?). Use read/)?.[1]
    assert.equal(Boolean(asset), Boolean(spillTokens))
    if (asset) {
      const path = await realpath(asset)
      assert(path.startsWith(await realpath(join(home, 'spill')) + '/'))
      await unlink(path)
    }
    const resumed = await session(`${label}-reopened`, dir, [requests => {
      const { messages } = requests[0]
      const staged = toolOutput(requests[0], `${label}-0`)
      const id = staged?.match(/context_staging_read (cs-file-[a-f0-9-]+) 1\/1/)?.[1]
      assert(id && staged.length < display.length)
      assert(messages.some(message => message.role === 'assistant' && message.content === conclusion))
      assert(messages.some(message => message.role === 'assistant' && message.content === 'I will inspect the evidence.' &&
        message.tool_calls?.some(call => call.id === `${label}-0`)))
      assert(messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(`User instruction ${label}.`)))
      return { name: 'context_staging_read', args: { id, part: 1 } }
    }, 'Exact display recovered.'], first.id, { enabled: false })
    const recovered = toolOutput(resumed.requests[1], `${label}-reopened-0`)
    assert.equal(recovered, display)
    console.log(JSON.stringify({ label, displayBytes: Buffer.byteLength(display), displaySha256: sha256(display), readbackSha256: sha256(recovered) }))
  }
  for (const [label, code] of [
    ['ptc-unrelated-output', `await tools.${tool}({}); inspect('other task records'.repeat(325))`],
    ['ptc-mixed-dispatch', `inspect(await tools.${tool}({})); await tools.read({ file_path: ${JSON.stringify(input)} })`],
  ]) {
    const dir = join(home, `${label}-evidence`)
    const first = await session(label, dir, [{ ...call, args: { ...call.args, code } }, conclusion], undefined, opts)
    const display = toolOutput(first.requests[1], `${label}-0`)
    assert(display?.includes(label === 'ptc-unrelated-output' ? 'other task records' : visible))
    assert.doesNotMatch(display, /^Error:/)
    const reopened = await session(`${label}-reopened`, dir, ['The display stays in place.'], first.id, { enabled: false })
    assert.equal(sha256(toolOutput(reopened.requests[0], `${label}-0`)), sha256(display))
    await assert.rejects(stat(dir), { code: 'ENOENT' })
  }
  assert.deepEqual(await readFile(legacy), legacyStat)
}

async function checkStorageRetirement() {
  const dir = join(home, 'storage-retirement-evidence')
  const oldSettings = { quotaBytes: 1, storagePolicy: { quotaBytes: 1, warningLowRatio: 0.1,
    warningHighRatio: 0.2, reclaimRatio: 0.3, reclaimTargetRatio: 0.1 } }
  const cardFiles = async () => (await readdir(dir)).filter(name => /^[a-f0-9]{64}-cs-file-.*[.]json$/.test(name)).sort()
  const original = await session('retirement-before-limit', dir, [read, conclusion], undefined, oldSettings)
  const [originalCard] = await cardFiles()
  const originalPath = join(dir, originalCard)
  const cardText = await readFile(originalPath, 'utf8')
  assert(Buffer.byteLength(cardText) > oldSettings.quotaBytes)
  const historical = { name: 'context_staging_read', args: { id: JSON.parse(cardText).id, part: 1 } }

  const markerDuringFailure = 'NEW-DISPLAY-DURING-ENOSPC'
  await writeFile(input, material.replace(marker, markerDuringFailure))
  const failed = await session('retirement-full', dir, [read, conclusion], original.id, { ...oldSettings, fullDisk: true })
  const unsaved = toolOutput(failed.requests[1], 'retirement-full-0')
  assert(unsaved.includes(markerDuringFailure))
  assert.match(await readFile(join(root, 'retirement-full.err'), 'utf8'), /STAGING_TEST_ENOSPC/)
  assert.deepEqual(await cardFiles(), [originalCard])
  assert.equal(await readFile(originalPath, 'utf8'), cardText)

  const reopened = await session('retirement-reopened', dir, [historical, 'Old evidence recovered.'], original.id,
    { ...oldSettings, enabled: false })
  assert.equal(toolOutput(reopened.requests[0], 'retirement-full-0'), unsaved)
  assert.equal(toolOutput(reopened.requests[1], 'retirement-reopened-0'), toolOutput(original.requests[1], 'retirement-before-limit-0'))

  const resumed = await session('retirement-resumed', dir, [read, conclusion], original.id, oldSettings)
  assert.equal(toolOutput(resumed.requests[1], 'retirement-resumed-0'), unsaved)
  const after = await cardFiles()
  assert.equal(after.length, 2)
  assert.equal(await readFile(originalPath, 'utf8'), cardText)
  const final = await session('retirement-final', dir, ['Storage writes resumed.'], original.id, { ...oldSettings, enabled: false })
  assert.match(toolOutput(final.requests[0], 'retirement-resumed-0'), /context_staging_read cs-file-/)
  assert.deepEqual(await readFile(legacy), legacyStat)
  assert.deepEqual((await readdir(home)).filter(name => name.startsWith('old-snapshot.sqlite')), ['old-snapshot.sqlite'])
  console.log(JSON.stringify({ scenario: 'storage-retirement', root, sessionId: original.id, priorCardSha256: sha256(cardText),
    preservedDisplaySha256: sha256(unsaved), cardCountAfterFailure: 1, cardCountAfterRecovery: after.length }))
}

async function checkDefaultInstall() {
  // A clean install must work with no plugin database, no embedding service and
  // no explicit evidenceDir. The only files written are the file-format ones.
  const absentEvidence = join(home, 'storages', 'context-staging', 'evidence')
  assert.equal(existsSync(absentEvidence), false, 'The default evidence directory must not exist before first use')
  const oldSettings = { toolSet: 'minimal', embeddingBaseUrl: 'http://127.0.0.1:9/v1', embeddingModel: 'obsolete' }
  const first = await session('default-install', undefined, [read, conclusion], undefined, { advancedTools: null })
  const key = createHash('sha256').update(first.id).digest('hex')
  const files = (await readdir(absentEvidence)).sort()
  const cards = files.filter(name => name.startsWith(key + '-cs-file-'))
  assert.equal(cards.length, 1, 'The default install must save exactly one file-format card')
  const card = JSON.parse(await readFile(join(absentEvidence, cards[0]), 'utf8'))
  assert.match(card.id, /^cs-file-/)
  assert.deepEqual(files.filter(name => /[.]sqlite/.test(name)), [], 'No plugin database may be created')
  assert.deepEqual(await readFile(legacy), legacyStat, 'A legacy database in the same home stays untouched')
  assert.deepEqual(nonChatRequests, [], 'Retired embedding settings must not cause requests')
  const historical = { name: 'context_staging_read', args: { id: card.id, part: 1 } }
  const reopened = await session('default-reopen', undefined, [historical, 'History recovered.'], first.id, { ...oldSettings, advancedTools: null, enabled: false, snapshotPath: legacy })
  const original = toolOutput(first.requests[1], 'default-install-0')
  const replaced = toolOutput(reopened.requests[0], 'default-install-0')
  assert.match(replaced, /context_staging_read cs-file-/)
  assert.notEqual(replaced, original)
  assert(replaced.length < original.length)
  assert(reopened.requests[0].messages.some(message => message.role === 'assistant' && message.content === 'I will inspect the evidence.' && message.tool_calls?.some(call => call.id === 'default-install-0')))
  assert.equal(toolOutput(reopened.requests[1], 'default-reopen-0'), original)
  const browsed = await session('default-browse', undefined, [{ name: 'context_staging_browse', args: {} }, conclusion], first.id,
    { ...oldSettings, advancedTools: null, enabled: false })
  assert.match(toolOutput(browsed.requests[1], 'default-browse-0'), /"kind":"branch"|"entries"/)
  // Compression: an explicitly selected, already delivered historical range is
  // registered for the final answer without any plugin database.
  const citation = { id: card.id, part: 1, observation: card.results[0].seq, version: card.results[0].digest }
  const recorded = await session('default-record', undefined, [
    historical,
    { name: 'context_staging_phase', args: { action: 'record', citations: [citation], openItems: ['Timing unresolved.'] } },
    'Recorded the selected evidence.',
  ], first.id, oldSettings)
  const registered = JSON.parse(toolOutput(recorded.requests[2], 'default-record-1'))
  assert.ok(['recorded', 'registered', 'pending'].includes(registered.status), 'A delivered citation must register: ' + JSON.stringify(registered))
  // A correction without a prior published conclusion in this session is refused,
  // never silently published.
  const refused = await session('default-refuse', undefined, [
    historical,
    { name: 'context_staging_phase', args: { action: 'record', citations: [citation],
      correction: { corrects: 'conclusion-0-' + '0'.repeat(64), change: 'The earlier reading was incomplete.' } } },
    'No correction published.',
  ], first.id, oldSettings)
  const refusedOutput = JSON.parse(toolOutput(refused.requests[2], 'default-refuse-1'))
  assert.equal(refusedOutput.status, 'skipped', 'An unknown earlier conclusion must not publish a correction')
  const tools = first.requests[0].tools.filter(tool => tool.function.name.startsWith('context_staging_'))
    .map(tool => tool.function.name).sort()
  assert.deepEqual(tools, ['context_staging_browse', 'context_staging_read'])
  console.log(JSON.stringify({ scenario: 'default-install', root, sessionId: first.id, evidenceDir: absentEvidence,
    cardId: card.id, cardSha256: sha256(await readFile(join(absentEvidence, cards[0]))), tools,
    legacySha256: sha256(legacyStat), files: files.length }))
}

try {
  const hostPruneSpill = process.argv.includes('--host-prune-spill')
  const citedConclusion = process.argv.includes('--cited-conclusion')
  const pausedConclusion = process.argv.includes('--paused-conclusion')
  const nestedEvidenceMerge = process.argv.includes('--nested-evidence-merge')
  const conclusionCorrection = process.argv.includes('--conclusion-correction')
  const fixedTools = process.argv.includes('--fixed-tools')
  const ordinaryFailure = process.argv.includes('--ordinary-result-failure')
  const longSession = process.argv.includes('--long-session-31')
  const versionFidelity = process.argv.includes('--version-fidelity-five-stages')
  if (pairedManifest) assert(longSession !== versionFidelity, 'A paired arm runs exactly one fixture scenario')
  const isolatedBundle = versionFidelity || longSession || ordinaryFailure || process.argv.includes('--grep-failure') || process.argv.includes('--default-install') || fixedTools || hostPruneSpill || citedConclusion || pausedConclusion || nestedEvidenceMerge || conclusionCorrection || process.argv.includes('--bounded') || process.argv.includes('--sparse-part') || process.argv.includes('--single-block-continuation') || process.argv.includes('--shared-read-window') || process.argv.includes('--navigation-retirement') || process.argv.includes('--readback-retirement') ? bundle : await crashBundle({
    'before-save': 'save(cardPath(session, id),',
    'before-arm': 'save(submissionPath(session, routes[0].id, attempt),',
    'before-replace': "const receipts = replaceResults(session, outputs, generation, 'replacement')",
    'before-register': 'for (const route of verified)',
  })
  await command('install', ['plugin', '--profile', 'headless', 'add', `link:${isolatedBundle}`, '--offline', '--ignore-scripts'])
  assert.equal(await realpath(join(home, 'profiles/headless/node_modules/dsh-context-staging')), await realpath(isolatedBundle))
  if (isolatedBundle === bundle) {
    assert.equal(env.NODE_PATH, undefined)
    if (longSession || versionFidelity) {
      const [scenario, check] = longSession
        ? ['long-session-31', (await import('./long-session-31.js')).checkLongSession]
        : ['version-fidelity-five-stages', (await import('./version-fidelity-five-stages.js')).checkVersionFidelity]
      const manifest = pairedManifest || archiveManifest
      let latestLabel = 'install'
      let scenarioError, sessionId
      const failureCases = []
      try {
        sessionId = await check({ root, cwd, evidenceDir, material: manifest?.scenarios[scenario],
          archiveCases: archiveManifest ? failureCases : undefined, session(label, dir, plan, id, config) {
            latestLabel = label
            return session(label, dir, plan, id, { ...config, captureEvents: true })
          } })
        assert.deepEqual(nonChatRequests, [])
        assert.deepEqual(await readFile(legacy), legacyStat)
      } catch (error) {
        scenarioError = error
        throw error
      } finally {
        if (archiveManifest) {
          try {
            if (scenarioError) failureCases.push(await scenarioFailure(scenarioError, latestLabel))
            await archiveFailureVerdicts(failureCases)
          } catch (error) {
            if (!scenarioError) throw error
            console.error('Failed to archive version-fidelity verdicts:', error)
          }
        }
      }
      if (pairedManifest) await writeFile(join(root, 'paired-arm.json'), JSON.stringify({ root, sessionId, materialSha256: pairedManifest.sha256 }))
      console.log(`${scenario} completed`)
    } else if (process.argv.includes('--default-install')) await checkDefaultInstall()
    else if (fixedTools) await checkFixedTools()
    else if (ordinaryFailure) await checkOrdinaryResultFailure()
    else if (process.argv.includes('--grep-failure')) await checkGrepFailure()
    else if (hostPruneSpill) {
      await checkPtcDisplay()
      await checkDisabledHistory()
    } else if (citedConclusion) await checkCitedConclusion()
    else if (pausedConclusion) await checkPausedConclusion()
    else if (nestedEvidenceMerge || conclusionCorrection) await checkNestedEvidenceMerge()
    else if (process.argv.includes('--readback-retirement')) await checkReadbackRetirement()
    else if (process.argv.includes('--navigation-retirement')) await checkNavigationRetirement()
    else if (process.argv.includes('--shared-read-window')) await checkSharedReadWindow()
    else if (process.argv.includes('--single-block-continuation')) await checkSingleBlockContinuation()
    else if (process.argv.includes('--sparse-part')) await checkSparsePart()
    else console.log(JSON.stringify(await checkBoundedReads()))
  } else if (process.argv.includes('--storage-retirement')) await checkStorageRetirement()
  else await checkSessionFiles()
} finally {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
}
