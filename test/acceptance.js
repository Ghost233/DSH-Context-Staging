import { savedIds } from './saved-ids.js'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { delimiter, dirname, join, resolve } from 'node:path'
import { verifyCleanup } from './cleanup-acceptance.js'

const real = process.argv.includes('--real')
const stopAfterSnapshot = process.argv.includes('--safe-cancel-stop')
const pruneAfterSnapshot = process.argv.includes('--safe-cancel-prune')
const safeCancel = stopAfterSnapshot || pruneAfterSnapshot || process.argv.includes('--safe-cancel')
const native = safeCancel || process.argv.includes('--native')
const snapshotReview = process.argv.includes('--snapshot-review')
assert(!snapshotReview || (native && !real), 'Use --native with --snapshot-review for scripted isolated validation')
assert(!['--search', '--hybrid', '--backfill'].some(flag => process.argv.includes(flag)), 'Search, hybrid and backfill acceptance modes have been retired')
const nativeHandoff = process.argv.includes('--native-handoff')
const workspaceLifecycle = process.argv.includes('--workspace-lifecycle')
assert(!workspaceLifecycle || (native && !nativeHandoff), 'Use --native with --workspace-lifecycle')
assert(!nativeHandoff || native, 'Use --native with --native-handoff')
const references = process.argv.includes('--session-reference')
const manualCleanup = process.argv.includes('--manual-cleanup')
const dedup = manualCleanup || process.argv.includes('--dedup-snapshots')
assert(!dedup || (native && !real && !references), 'Use --native --dedup-snapshots with the scripted native-tool harness')
const pressureCheck = process.argv.includes('--pressure-check')
const batch = pressureCheck || process.argv.includes('--batch')
const retainLines = process.argv.includes('--retain-lines')
const multiRange = batch || retainLines || process.argv.includes('--multi-range')
const nativePrune = process.argv.includes('--multi-range-prune')
assert(!nativePrune || (multiRange && !batch && !retainLines), 'Use --multi-range-prune with --multi-range')
const mergeCards = process.argv.includes('--merge-cards')
const nestedRetain = process.argv.includes('--nested-retain')
const drilldownCards = nestedRetain || process.argv.includes('--drilldown-cards')
const autoStage = process.argv.includes('--auto-stage')
const mixedPhase = process.argv.includes('--phase-mixed')
const phase = mergeCards || drilldownCards || multiRange || autoStage || mixedPhase || process.argv.includes('--phase')
assert(!phase || !native, 'Phase acceptance requires the built-in PTC runtime')
assert(!mixedPhase || (!real && !mergeCards && !drilldownCards && !multiRange && !autoStage), 'Use --phase-mixed by itself for scripted PTC validation')
const history = Number(process.argv.find(value => value.startsWith('--history='))?.split('=')[1] ?? 0)
assert(!references || (native && !real), 'Session probes require the scripted native-tool harness')
assert(Number.isInteger(history) && history >= 0 && history <= 10000 && (!history || references), 'Use --session-reference with a history length of 0 to 10000')
const verifyIndex = process.argv.indexOf('--verify')
const verifyDir = verifyIndex < 0 ? undefined : process.argv[verifyIndex + 1]
assert(verifyIndex < 0 || verifyDir, 'Pass the capture directory after --verify')
assert(!dedup || !verifyDir, 'Run dedup acceptance in an isolated host to measure storage growth')
const cli = process.env.DSH_INSTALL_DIR && resolve(process.env.DSH_INSTALL_DIR, 'lib/bin.js')
assert(verifyDir || cli, 'Set DSH_INSTALL_DIR to the installed DSH CLI package')
const node = process.env.DSH_NODE_EXECUTABLE || process.execPath
const root = verifyDir ? resolve(verifyDir) : await mkdtemp(join(import.meta.dirname, '.acceptance-'))
const bundle = resolve(import.meta.dirname, '..')
const fixturePath = resolve(import.meta.dirname, 'fixture.js')
const model = 'summarymodel'
const gateway = 'http://127.0.0.1:54841/v1'
const visible = native ? '02e98a7dd4b06f2c' : 'fixture-display-7c643ea1'
const hidden = 'fixture-uninspected-dc90af03'
const card = 'Context staging card cs-'
const correction = { conclusion: 'The current temperature increased.', change: 'Record 103 now reports increased temperature.' }
const truncation = 'Output was truncated'
const digest = value => createHash('sha256').update(value).digest('hex')
const reportPrefix = 'STAGING-REFERENCE '
const dedupFindings = ['First task confirmed stable records.', 'Second task found consistent temperatures.']
const inspectProgram = 'const item = await tools.staging_fixture({}); inspect(item.visible);'
const stageProgram = "var stagingId = null; try { const result = await tools.context_staging_stage({ conclusion: 'The fixture contains temperature records.' }); stagingId = result.id; inspect(result); } catch (e) { inspect(e.message); }"
const readProgram = 'if (stagingId) inspect(await tools.context_staging_read({ id: stagingId })); else inspect("baseline");'
const submit = { action: 'submit', conclusion: 'The phase verified the fixture records.', retainSeqs: [] }
const autoConclusion = 'The fixture inspection confirmed stable temperature readings.'
const autoPrograms = [
  "inspect('staging-segment:A'); inspect((await tools.staging_fixture({})).visible);",
  "inspect('staging-segment:B'); inspect('Official fixture omission notice: output middle omitted; investigation unresolved.');",
  `const [settled] = await tools.staging_range_fixture({}); inspect(await tools.context_staging_phase({ action: 'record', ranges: [settled], conclusion: ${JSON.stringify(autoConclusion)} }));`,
]
const batchConclusions = ['Investigation A confirmed its fixture records.', 'Investigation B confirmed its fixture records.']

const mergeTask = 'fixture-temperature'
const childSeed = suffix => `Investigation ${suffix} reached its local finding. `
const parentConclusion = 'Combined temperature checks resolved the fixture question.'
const preservedFacts = ['Constraint: retain original units.', 'Failure: first calibration failed.', 'Unverified: production calibration.']
const childPhase = (suffix, facts, keep = false) => `var child${suffix} = (await tools.context_staging_phase({ ...${JSON.stringify(submit)}, task: '${mergeTask}', ${keep ? 'retain: [{ sourceSeq: await tools.staging_last_result_fixture({}), block: 1, startLine: 3, endLine: 4 }], ' : ''}carry: ${JSON.stringify(facts)}, conclusion: '${childSeed(suffix)}'.repeat(14) })).committed?.[0]?.id; inspect(child${suffix});`
const selectedLines = { block: 1, startLine: 3, endLine: 4 }
const sourceSelection = `{ sourceSeq: ranges[1].endSeq, ...${JSON.stringify(selectedLines)} }`
const phaseProse = 'I’ll inspect the fixture records before closing this investigation.'
const phaseSubmitProse = 'I’ve reviewed the records and will save the displayed evidence.'
const phaseEvidenceTail = 'synthetic end of displayed evidence 7ec2e'
const phasePrograms = mixedPhase ? [
  "inspect(await tools.context_staging_phase({ action: 'mark' }));",
  `inspect((await tools.staging_fixture({})).visible.slice(0, 2400) + ${JSON.stringify(phaseEvidenceTail)});`,
  `const receipt = await tools.context_staging_phase(${JSON.stringify(submit)}); var phaseId = receipt.committed?.[0]?.id; inspect(JSON.stringify(receipt));`,
  "if (phaseId) { const blocks = await tools.context_staging_read({ id: phaseId, view: 'evidence', part: 1 }); for (const block of blocks) inspect(block.text); }",
] : batch ? [
  "inspect('staging-segment:A'); inspect((await tools.staging_fixture({})).visible);",
  "inspect('staging-segment:B'); inspect((await tools.staging_fixture({})).visible);",
  ...batchConclusions.map((conclusion, index) =>
    `const ranges = await tools.staging_range_fixture({}); const receipt = await tools.context_staging_phase({ ...${JSON.stringify({ ...submit, conclusion })}, ranges: [ranges[${index}]] }); ${index ? 'var batchIds = receipt.committed?.map(item => item.id); ' : pressureCheck ? 'await tools.staging_pressure_fixture({}); ' : ''}inspect(JSON.stringify(receipt));`),
  'if (batchIds) { const recovered = []; for (const id of batchIds) { const blocks = await tools.context_staging_read({ id }); recovered.push(["A", "B"].filter(segment => blocks.some(block => block.text.includes("staging-segment:" + segment)))); } inspect(JSON.stringify(recovered)); }',
] : mergeCards || drilldownCards ? [
  "inspect(await tools.context_staging_phase({ action: 'mark' }));",
  "inspect((await tools.staging_fixture({})).visible.slice(0, 2600));",
  childPhase('A', preservedFacts.slice(0, 1), nestedRetain),
  ...(drilldownCards ? ["inspect(await tools.staging_interleave_fixture({}));"] : []),
  "inspect(await tools.context_staging_phase({ action: 'mark' }));",
  "inspect((await tools.staging_fixture({})).visible.slice(2600, 5200));",
  childPhase('B', preservedFacts.slice(1)),
  ...(drilldownCards ? ["inspect(await tools.staging_interleave_fixture({}));"] : []),
  `if (childA && childB) inspect(JSON.stringify(await tools.context_staging_merge({ action: 'recommend', task: '${mergeTask}' })));`,
  `var parentP = null; if (childA && childB) { parentP = await tools.context_staging_merge({ action: 'submit', childIds: [childA, childB], conclusion: '${parentConclusion}' }); inspect(JSON.stringify(parentP)); }`,
  ...(drilldownCards ? [
    "inspect(await tools.context_staging_phase({ action: 'mark' }));",
    "inspect((await tools.staging_fixture({})).visible.slice(5200, 6500));",
    childPhase('C', ['Unverified: drilldown C remaining check.']),
    `if (parentP && childC) inspect(JSON.stringify(await tools.context_staging_merge({ action: 'submit', childIds: [parentP.id, childC], conclusion: 'Root conclusion for nested drilldown.' })));`,
  ] : []),
] : multiRange ? [
  "var phaseValue = 42; inspect('staging-segment:A'); inspect((await tools.staging_fixture({})).visible);",
  "inspect((await tools.bash({ description: 'Read the isolated repository status', command: 'git --no-optional-locks status --short --branch' })).stdout.text);",
  retainLines
    ? "const rows = (await tools.staging_fixture({})).visible.split('\\n').slice(1); rows[1] = '  ' + rows[1] + '  '; inspect(['staging-segment:B', ...rows].join('\\r\\n'));"
    : "inspect('staging-segment:B'); inspect((await tools.staging_fixture({})).visible.slice(0, 2400));",
  `const ranges = await tools.staging_range_fixture({}); ${retainLines ? `var selection = ${sourceSelection}; ` : ''}const receipt = await tools.context_staging_phase({ ...${JSON.stringify(submit)}, ranges${retainLines ? ', retain: [selection, selection]' : ''} }); var phaseId = receipt.committed?.[0]?.id; inspect(JSON.stringify(receipt));`,
  retainLines
    ? 'if (phaseId) { inspect(phaseValue); inspect(await tools.context_staging_read({ id: phaseId })); }'
    : 'if (phaseId) { const blocks = await tools.context_staging_read({ id: phaseId }); inspect({ phaseValue, recovered: blocks.some(block => block.text.includes("staging-segment:B")) }); }',
  ...(retainLines ? ['if (phaseId) { const blocks = await tools.context_staging_read({ id: phaseId, selection }); for (const block of blocks) inspect(block.text); }'] : []),
] : [
  "inspect(await tools.context_staging_phase({ action: 'mark' }));",
  "var phaseValue = 42; const phaseItem = await tools.staging_fixture({}); inspect(phaseItem.visible);",
  "inspect(await tools.staging_plain_fixture({})); inspect((await tools.read({ file_path: 'phase.txt' })).lines[0].text);",
  `const receipt = await tools.context_staging_phase(${JSON.stringify(submit)}); var phaseId = receipt.committed?.[0]?.id; inspect(JSON.stringify(receipt));`,
  'inspect({ phaseValue }); if (phaseId) { const blocks = await tools.context_staging_read({ id: phaseId }); inspect(blocks.some(block => block.text.includes("fixture-display-7c643ea1"))); }',
]
const phaseSibling = 'inspect("fixture-paired-sibling");'
const cancelConclusion = 'The fixture contains temperature records.'
const prompt = (snapshotReview ? ['Run the scripted source review test.'] : safeCancel ? [
  `Call staging_fixture exactly once. Then call context_staging_stage ${pruneAfterSnapshot ? 2 : 3} times in separate steps.`,
  `Each staging call must use exactly ${JSON.stringify({ conclusion: cancelConclusion })}. Omit sourceSeq.`,
  'The first two calls may be interrupted. Continue the sequence when you see a fixture message.',
  'Then use context_staging_read with the saved ID shown in a staging result. Respond only DONE and do not quote results.',
] : autoStage ? [
  'Use three separate run_code steps exactly as shown. Never repeat the inspected text in reasoning or final response. If a tool reports skipped, continue.',
  ...autoPrograms.map((program, index) => `${index + 1}. ${program}`),
  'Then respond only DONE.',
] : nativeHandoff ? [
  'Run the following tools in order, one call per step. Call staging_fixture, then context_staging_stage with conclusion "The fixture confirms temperature records.".',
  'Call staging_fixture again, then staging_pressure_fixture. After the native checkpoint, call context_staging_read with the saved ID if available.',
  'Do not quote any result text or repeat tools. Finish with DONE.',
] : phase ? [
  `Use ${phasePrograms.length} separate run_code steps exactly as shown below. Never repeat inspected output in your reasoning or final response. Continue the sequence if a step reports skipped.`,
  ...(retainLines ? ['A user reminder may ask you to check Git. That is step 2. Run investigation B in step 3 before submitting in step 4.'] : []),
  ...phasePrograms.map((program, index) => `${index + 1}. ${program}`),
  'Then respond only DONE.',
] : native ? [
  'Run an integration test. Call staging_fixture first with {}. In the next model step call context_staging_stage with exactly {"conclusion":"The fixture contains temperature records."}. Omit sourceSeq. In the next step call context_staging_read with the returned id, or use baseline if staging was disabled. Never quote individual records or checksums. After these three separate tool calls respond only DONE.',
] : [
  'Execute this integration test using exactly three separate run_code calls in order. Do not reproduce the tool outputs in your response.',
  `First run exactly: ${inspectProgram}` ,
  `Second run exactly: ${stageProgram}` ,
  `Third run exactly: ${readProgram}` ,
  'After completing those calls, respond only DONE.',
]).join('\n')

if (real && !verifyDir) {
  const response = await fetch(`${gateway}/models`, { redirect: 'error', signal: AbortSignal.timeout(5000) })
  assert(response.ok, `GMD model listing returned ${response.status}`)
  const { data } = await response.json()
  assert(data.some(item => item.id === model && item.owned_by === 'ghostmodeldeck'), 'The local GMD route is unavailable')
}
async function fakeResponse(response, step, requests, probe, summary, programs, workspaceRun) {
  const code = [inspectProgram, stageProgram, readProgram][step]
  // A canceled replacement can still name its recoverable snapshot in the error.
  const id = savedIds(requests.at(-1)).at(-1) ??
    JSON.stringify(requests.at(-1).messages).match(/Saved output (cs-[a-f0-9-]+)/)?.[1] ?? 'baseline'
  let name = native ? ['staging_fixture', 'context_staging_stage', 'context_staging_read'][step] : code && 'run_code'
  let args = native ? [{}, { conclusion: 'The fixture contains temperature records.' }, { id }][step] : { code, description: 'Run context staging acceptance step' }
  if (safeCancel) {
    const readStep = pruneAfterSnapshot ? 3 : 4
    name = ['staging_fixture', ...Array(readStep - 1).fill('context_staging_stage'), 'context_staging_read'][step]
    args = step === 0 ? {} : step === readStep ? { id } : { conclusion: cancelConclusion }
  }
  if (probe) {
    const reports = requests[step].messages.filter(message => message.role === 'tool' && message.content.startsWith(reportPrefix))
      .map(message => JSON.parse(message.content.slice(reportPrefix.length)))
    const before = reports.find(report => report.phase === 'before')
    const after = reports.find(report => report.phase === 'after')
    const probes = { 1: { phase: 'before' }, 4: { phase: 'after', ref: before?.ref }, 6: { phase: 'reopened', ref: before?.ref, replacementSeq: after?.replacementSeq } }
    name = ['staging_fixture', 'staging_reference_probe', 'context_staging_stage', 'context_staging_read', 'staging_reference_probe', undefined, 'staging_reference_probe', 'context_staging_read'][step]
    args = probes[step] ?? (step === 2 ? { sourceSeq: before?.ref.seq, conclusion: 'The fixture contains temperature records.' } : step === 3 || step === 7 ? { id } : {})
  }
  if (nativeHandoff) {
    const savedId = JSON.stringify(requests).match(/Saved output (cs-[a-f0-9-]+)/)?.[1]
    name = summary ? undefined : ['staging_fixture', 'context_staging_stage', 'staging_fixture', 'staging_pressure_fixture', savedId && 'context_staging_read', undefined, 'context_staging_read'][step]
    args = step === 1 ? { conclusion: 'The fixture confirms temperature records.' } : step === 4 || step === 6 ? { id: savedId } : {}
  }
  if (snapshotReview) {
    const latest = requests.at(-1)
    const probeStep = step === 4 ? 3 : 6
    const currentSeq = Number(resultFor(latest, 'staging_review_fixture', call => call.id === `fixture-call-${probeStep}-0`)?.content)
    const correctionId = step === 11 ? JSON.parse(resultFor(latest, 'context_staging_review', call => call.id === 'fixture-call-9-0').content).correctionId : undefined
    name = ['staging_fixture', 'context_staging_stage', 'staging_fixture', 'staging_review_fixture', 'context_staging_review',
      'staging_fixture', 'staging_review_fixture', 'context_staging_review', 'context_staging_read', 'context_staging_review',
      'context_staging_read', 'context_staging_read'][step]
    args = [{}, { conclusion: 'The fixture contains temperature records.' }, {}, {}, { id, currentSeq },
      { updated: true }, {}, { id, currentSeq }, { id }, { id, currentSeq, correction }, { id }, { id: correctionId, view: 'card' }][step]
  }
  if (workspaceRun === 'disabled') {
    name = ['staging_fixture', 'context_staging_stage', 'context_staging_read'][step]
    args = [{}, { conclusion: 'Attempt to stage while disabled.' }, { id }][step]
  } else if (workspaceRun === 're-enabled') {
    name = step === 0 ? 'context_staging_stage' : undefined
    args = { conclusion: 'Attempt to stage prior output.' }
  }
  let calls = name ? [[name, args]] : []
  if (dedup) {
    const steps = programs ?? dedupFindings.flatMap((conclusion, index) => [
      ['staging_fixture', {}], ['context_staging_stage', { task: `task-${index}`, conclusion }],
    ])
    calls = steps.slice(step, step + 1)
  }
  if (phase) {
    const program = (programs ?? (autoStage ? autoPrograms : phasePrograms))[step]
    calls = program ? [['run_code', { code: program, description: 'Run phase acceptance step' }]] : []
  }
  if (phase && !multiRange && !mergeCards && !drilldownCards && !autoStage && step === 1) calls.push(['run_code', { code: phaseSibling, description: 'Run sibling in same assistant message' }])
  const delta = calls.length ? { role: 'assistant', tool_calls: calls.map(([name, args], index) => ({
    index, id: `fixture-call-${requests.length - 1}-${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) },
  })) } : { role: 'assistant', content: summary ? 'Native checkpoint for synthetic records.' : 'DONE' }
  if (mixedPhase && step === 1) delta.content = phaseProse
  if (mixedPhase && step === 2) delta.content = phaseSubmitProse
  const chunk = choices => JSON.stringify({ object: 'chat.completion.chunk', id: `fixture-${step}`, created: 0, model, choices })
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  if (dedup && calls[0]?.[0] === 'context_staging_stage') {
    response.write(`data: ${chunk([{ index: 0, delta: { role: 'assistant', reasoning_content: 'fixture analysis' }, finish_reason: null }])}\n\n`)
  }
  response.write(`data: ${chunk([{ index: 0, delta, finish_reason: null }])}\n\n`)
  response.end(`data: ${chunk([{ index: 0, delta: {}, finish_reason: calls.length ? 'tool_calls' : 'stop' }])}\n\ndata: [DONE]\n\n`)
}

async function run(group, enabled, failSave = false) {
  if (verifyDir) {
    const load = async name => JSON.parse(await readFile(join(root, group, name), 'utf8'))
    const timing = await load('timing.json').catch(error => { if (error.code !== 'ENOENT') throw error })
    return {
      requests: await load('requests.json'), responses: await load('usage.json'), elapsedMs: timing?.elapsedMs,
    }
  }
  const requests = []
  const responses = []
  let resumePrograms
  let resumeRequestIndex
  let resumeStarted
  let resumeToFirstRequestMs
  let conversationSteps = 0
  let workspaceRun
  const storageSizes = []
  const snapshotPath = join(root, group, 'home', 'storages', 'context-staging', 'snapshots.sqlite')
  const server = createServer(async (request, response) => {
    try {
      if (resumeStarted !== undefined) resumeToFirstRequestMs ??= performance.now() - resumeStarted
      assert.equal(request.method, 'POST')
      assert.equal(request.url, '/v1/chat/completions')
      const parts = []
      for await (const part of request) parts.push(part)
      const bytes = Buffer.concat(parts)
      const data = JSON.parse(bytes)
      assert.equal(data.model, model)
      requests.push(data)
      if (dedup) storageSizes.push(await stat(snapshotPath).then(info => info.size, error => {
        if (error.code !== 'ENOENT') throw error
        return 0
      }))
      const summary = nativeHandoff && JSON.stringify(data.messages.at(-1)?.content).includes('Output only the checkpoint text')
      if (!real) {
        const step = summary ? -1 : resumePrograms ? requests.length - 1 - resumeRequestIndex : conversationSteps++
        return await fakeResponse(response, step, requests, references && !failSave, summary, resumePrograms, workspaceRun)
      }
      const upstream = await fetch(`${gateway}/chat/completions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: bytes,
        redirect: 'error', signal: AbortSignal.timeout(120000),
      })
      response.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('Content-Type') || 'text/plain' })
      const chunks = []
      for await (const chunk of upstream.body) { chunks.push(chunk); response.write(chunk) }
      const wire = Buffer.concat(chunks).toString()
      const usages = wire.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)).usage).filter(Boolean)
      responses.push({ status: upstream.status, usage: usages.at(-1) ?? null })
      response.end()
    } catch (error) {
      if (response.headersSent) response.destroy()
      else response.writeHead(500).end(error.message)
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const baseURL = `http://127.0.0.1:${server.address().port}/v1`
    const home = join(root, group, 'home')
    const cwd = join(root, group, 'workspace')
    await mkdir(home, { recursive: true })
    await mkdir(cwd, { recursive: true })
    if (phase) await writeFile(join(cwd, 'phase.txt'), 'fixture-nested-read\n')
    const toolPath = dirname(node)
    const env = {
      PATH: [join(toolPath, 'bin'), toolPath, process.env.PATH ?? '/usr/bin:/bin'].join(delimiter),
      HOME: home, TMPDIR: home, DSH_HOME: home, DSH_AGENTS_HOME: home, DSH_TELEMETRY_DISABLED: '1',
      NO_PROXY: '127.0.0.1', XDG_CACHE_HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
      npm_config_store_dir: join(home, 'pnpm-store'),
    }
    if (multiRange) execFileSync('git', ['init', '--quiet', '--initial-branch=staging-fixture', cwd], { cwd, env })
    const install = spawn(node, [cli, 'plugin', '--profile', 'headless', 'add', `link:${bundle}`, '--offline', '--ignore-scripts'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 })
    let installLog = ''
    install.stdout.on('data', text => { installLog += text })
    install.stderr.on('data', text => { installLog += text })
    const [installCode] = await once(install, 'close')
    await writeFile(join(root, group, 'install.txt'), installLog)
    assert.equal(installCode, 0, installLog)
    const profile = JSON.parse(await readFile(join(home, 'profiles', 'headless', 'package.json'), 'utf8'))
    assert(profile.dsh.profile.bundles.includes('dsh-context-staging'))
    const patch = join(home, 'acceptance.yml')
    const overlay = [
      ...['settings', 'llm-deepseek', 'llm-deepseek-account', 'session-title-llm', 'deepseek-auth', 'web-search-deepseek', 'web-deepseek-api', 'llm-retry'].map(id => ({ id, disabled: true })),
      { id: 'tool-registry-native', disabled: !native },
      { id: 'tool-registry-ptc', disabled: native },
      ...(!native ? [{ id: 'sandbox-policy', config: { mode: 'danger-full-access', workspaceRoot: cwd } }] : []),
      { id: 'ptc-runtime', config: { maxOutputBytes: 8192 } },
      { id: 'agent-default-model', config: { provider: 'gmd', model } },
      { id: 'llm-pi-ai', config: { providers: { gmd: { api: 'openai-completions', baseURL, headers: { Authorization: 'Bearer loopback-fixture' }, models: [{ id: model, contextWindow: 65536, maxTokens: 2048 }] } } } },
      { insert: [{ id: 'staging-fixture', name: fixturePath, config: {
        splitBlocks: references && !failSave, phase, multiRange, nativePrune, nativeHandoff, pressureCheck, autoStage, interleave: drilldownCards, nestedRetain, snapshotReview,
        ...(safeCancel ? { cancel: { snapshotPath: join(home, 'storages', 'context-staging', 'snapshots.sqlite'), stop: stopAfterSnapshot, prune: pruneAfterSnapshot } } : {}),
      } }] },
      ...(manualCleanup ? [{ insert: [
        { id: 'cleanup-webserver', name: '@deepseek-ai/dsh-host-webserver', config: { host: '127.0.0.1', port: 0 } },
        { id: 'staging-cleanup-probe', name: resolve(import.meta.dirname, 'cleanup-probe.js') },
      ] }] : []),
      ...(nativeHandoff || pressureCheck ? [
        { id: 'compaction-basic', disabled: false, config: { auto: true, thresholdRatio: 0.45, retainTokens: 200, headroomTokens: 4096, maxTokens: 1024, summarizationProvider: 'gmd', summarizationModel: model } },
        { id: 'tool-result-pruner', config: { thresholdChars: 3200, headChars: 800, tailChars: 800 } },
      ] : []),
      ...(nativePrune || pruneAfterSnapshot ? [{ id: 'tool-result-pruner', config: { thresholdChars: 3200, headChars: 800, tailChars: 800 } }] : []),
      ...(references ? [
        { insert: [{ id: 'staging-reference-probe', name: resolve(import.meta.dirname, 'reference-probe.js'), config: { history } }] },
        { id: 'tool-result-pruner', config: { thresholdChars: 900, headChars: 400, tailChars: 400 } },
      ] : []),
      ...(!enabled || failSave || pressureCheck || (phase && !batch) ? [{ id: 'context-staging', config: {
        enabled: autoStage || enabled, autoStage: !autoStage || enabled,
        snapshotPath: failSave ? home : join(home, 'storages', 'context-staging', 'snapshots.sqlite'),
        ...(phase && !batch ? { batchMinTokens: 1, batchMaxTokens: 1 } : {}),
        ...(pressureCheck ? { batchMinTokens: 8000, batchMaxTokens: 8000 } : {}),
      } }] : []),
    ]
    const workspacePath = await realpath(cwd)
    const configureWorkspace = async active => {
      await writeFile(patch, JSON.stringify([...overlay.filter(row => row.id !== 'context-staging'), {
        id: 'context-staging', config: {
          enabled: !active, autoRecall: false,
          snapshotPath: join(home, 'storages', 'context-staging', 'snapshots.sqlite'),
          workspaceOverrides: { [workspacePath]: { enabled: active } },
        },
      }], null, 2))
    }
    if (workspaceLifecycle) await configureWorkspace(enabled)
    else await writeFile(patch, JSON.stringify(overlay, null, 2))
    const started = performance.now()
    const child = spawn(node, [cli, '--profile', 'headless', '--patch', patch, '--json', prompt], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 300000 })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', text => { stdout += text })
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
    const [code, signal] = await once(child, 'close')
    const elapsedMs = Math.round(performance.now() - started)
    let resumeCode
    let resumeError
    const mixedId = mixedPhase && enabled && !failSave && mixedPhaseReceipt(requests[3])?.content.match(/"id":"(cs-[a-f0-9-]+)"/)?.[1]
    if ((references && !failSave) || ((nativeHandoff || mergeCards) && enabled) || autoStage || dedup || mixedId) {
      assert.equal(code, 0, stderr || stdout)
      const { sessionId } = JSON.parse(stdout.split('\n').find(line => line.startsWith('{"type":"session"')) ?? '{}')
      assert(sessionId, 'First run did not publish a Session ID')
      let resumePrompt = autoStage ? 'Respond only DONE. Do not execute tools.' : 'Probe the original reference.'
      if (mixedId) {
        resumePrograms = [`const blocks = await tools.context_staging_read({ id: ${JSON.stringify(mixedId)}, view: 'evidence', part: 1 }); for (const block of blocks) inspect(block.text);`]
        resumeRequestIndex = requests.length
        resumePrompt = 'Read the first saved result again.'
      }
      if (mergeCards) {
        const receipt = mergeReceipt(requests.at(-1), requests.at(-2))
        assert(receipt?.id, 'The first run must publish a committed parent card')
        const [child] = receipt.children
        resumePrograms = [
          `inspect((await tools.context_staging_read({ id: '${receipt.id}', view: 'card' }))[0].text);`,
          `inspect((await tools.context_staging_read({ id: '${child}', view: 'card' }))[0].text);`,
          `inspect((await tools.context_staging_read({ id: '${child}', view: 'evidence' })).at(-1).text);`,
        ]
        resumeRequestIndex = requests.length
        resumePrompt = ['Run exactly these three separate run_code calls in order. Never quote results. Finish with DONE.', ...resumePrograms].join('\n')
      }
      if (nativeHandoff) {
        const savedId = JSON.stringify(requests).match(/Saved output (cs-[a-f0-9-]+)/)?.[1]
        assert(savedId, 'The original result was never saved')
        resumePrompt = `Call context_staging_read with id ${savedId}, then reply only DONE. Do not quote the recovered text.`
      }
      if (dedup) {
        const ids = savedIds(requests.at(-1))
        assert.equal(new Set(ids).size, 2)
        resumePrograms = ids.flatMap(id => [
          ['context_staging_read', { id, view: 'card' }],
          ['context_staging_read', { id, view: 'evidence' }],
        ])
        resumeRequestIndex = requests.length
      }
      resumeStarted = performance.now()
      const resumed = spawn(node, [cli, '--profile', 'headless', '--patch', patch, '--json', '--session-id', sessionId, resumePrompt], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 300000 })
      let resumedOut = ''
      let resumedError = ''
      resumed.stdout.setEncoding('utf8').on('data', text => { resumedOut += text })
      resumed.stderr.setEncoding('utf8').on('data', text => { resumedError += text })
      const [reopenedCode] = await once(resumed, 'close')
      resumeCode = reopenedCode
      resumeError = resumedError || resumedOut
      await writeFile(join(root, group, 'reopened.jsonl'), resumedOut)
      await writeFile(join(root, group, 'reopened-stderr.txt'), resumedError)
      console.log(JSON.stringify({ group, resumeCode, history, resumeToFirstRequestMs }))
      if (dedup) {
        assert.equal(reopenedCode, 0, resumeError)
        resumePrograms = resumePrograms.filter(([, { view }]) => view === 'evidence')
          .map(([tool, { id }]) => [tool, { id }])
        resumeRequestIndex = requests.length
        const foreign = spawn(node, [cli, '--profile', 'headless', '--patch', patch, '--json', resumePrompt], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 300000 })
        let foreignOut = ''
        let foreignError = ''
        foreign.stdout.setEncoding('utf8').on('data', text => { foreignOut += text })
        foreign.stderr.setEncoding('utf8').on('data', text => { foreignError += text })
        const [foreignCode] = await once(foreign, 'close')
        assert.equal(foreignCode, 0, foreignError)
        const foreignSession = JSON.parse(foreignOut.split('\n').find(line => line.startsWith('{"type":"session"')) ?? '{}')
        assert(foreignSession.sessionId && foreignSession.sessionId !== sessionId)
        if (manualCleanup) {
          await verifyCleanup(snapshotPath, sessionId, savedIds(requests[4]), async (steps, reopen = false) => {
            resumePrograms = steps
            resumeRequestIndex = requests.length
            const probe = spawn(node, [cli, '--profile', 'headless', '--patch', patch, '--json',
              ...(reopen ? ['--session-id', sessionId] : []), 'Run the scheduled acceptance tools.'],
              { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 })
            let out = ''
            let err = ''
            probe.stdout.on('data', text => { out += text })
            probe.stderr.on('data', text => { err += text })
            const [code] = await once(probe, 'close')
            assert.equal(code, 0, err || out)
            const request = requests.at(-1)
            if (reopen) {
              const entry = out.split('\n').find(line => line.startsWith('{"type":"session"'))
              assert.equal(JSON.parse(entry).sessionId, sessionId)
              assert.equal(savedIds(request).length, 2)
            }
            return request.messages.filter(message => message.role === 'tool').slice(-steps.length).map(message => message.content)
          })
        }
      }
    }
    if (workspaceLifecycle && enabled) {
      assert.equal(code, 0, stderr)
      const { sessionId } = JSON.parse(stdout.split('\n').find(line => line.startsWith('{"type":"session"')) ?? '{}')
      const savedId = JSON.stringify(requests).match(/Saved output (cs-[a-f0-9-]+)/)?.[1]
      assert(sessionId && savedId, 'The enabled workspace must save a card before reopening')
      async function transition(active, label, message) {
        await configureWorkspace(active)
        workspaceRun = label
        conversationSteps = 0
        const first = requests.length
        const resumed = spawn(node, [cli, '--profile', 'headless', '--patch', patch, '--json', '--session-id', sessionId, message],
          { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 })
        let out = ''
        let err = ''
        resumed.stdout.setEncoding('utf8').on('data', text => { out += text })
        resumed.stderr.setEncoding('utf8').on('data', text => { err += text })
        const [resumedCode] = await once(resumed, 'close')
        await writeFile(join(root, group, `${label}.jsonl`), out)
        await writeFile(join(root, group, `${label}-stderr.txt`), err)
        console.log(JSON.stringify({ workspace: label, resumedCode, requests: requests.length - first }))
        assert.equal(resumedCode, 0, err)
      }
      await transition(false, 'disabled', 'Workspace disabled test. Call staging_fixture, then context_staging_stage with conclusion "Attempt to stage while disabled." even if disabled, then context_staging_read with id ' + savedId + '. Use separate steps. Never quote results. Finish with DONE.')
      await transition(true, 're-enabled', 'Workspace re-enabled test. Call context_staging_stage now with conclusion "Attempt to stage prior output." and no other tools, then respond only DONE.')
    }
    await writeFile(join(root, group, 'stdout.jsonl'), stdout)
    await writeFile(join(root, group, 'stderr.txt'), stderr)
    await writeFile(join(root, group, 'requests.json'), JSON.stringify(requests, null, 2))
    await writeFile(join(root, group, 'usage.json'), JSON.stringify(responses, null, 2))
    await writeFile(join(root, group, 'timing.json'), JSON.stringify({ elapsedMs }))
    console.log(JSON.stringify({ group, installCode, code, signal, requests: requests.length, responses, artifacts: join(root, group) }))
    assert.equal(code, 0, stderr)
    if (resumeCode !== undefined) assert.equal(resumeCode, 0, resumeError)
    if (phase) assert(!stdout.includes('sandbox-unavailable'), 'Built-in PTC could not start its nested sandbox')
    if (enabled && !failSave) await access(join(home, 'storages', 'context-staging', 'snapshots.sqlite'))
    return { requests, responses, elapsedMs, storageSizes }
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

const off = mergeCards || drilldownCards || snapshotReview || dedup || safeCancel ? undefined : await run('off', false)
const on = await run('on', true)
const failed = !workspaceLifecycle && !snapshotReview && !dedup && !safeCancel && !nativeHandoff && !real && !multiRange && !mergeCards && !drilldownCards && !autoStage && (native || phase) ? await run('save-failure', true, true) : undefined
const body = (group, index) => JSON.stringify(group.requests[index].messages)
function toolMessages(request) { return request.messages.filter(message => message.role === 'tool') }
function toolCalls(request) { return request.messages.flatMap(message => message.tool_calls ?? []) }
const results = request => toolMessages(request).map(message => message.content)
if (safeCancel) {
  const stderr = await readFile(join(root, 'on', 'stderr.txt'), 'utf8')
  const observations = stderr.split('\n').filter(line => line.startsWith('STAGING-CANCEL '))
    .map(line => JSON.parse(line.slice('STAGING-CANCEL '.length)))
  assert.deepEqual(observations, [
    { boundary: 'before-snapshot', snapshots: 0, replacements: 0, fixtureRuns: 1 },
    { boundary: 'after-snapshot', snapshots: 1, replacements: 0, fixtureRuns: 1 },
    ...(!pruneAfterSnapshot ? [{ boundary: 'after-commit', snapshots: 1, replacements: 1, fixtureRuns: 1 }] : []),
  ])
  const requestAt = boundary => on.requests.find(request => request.messages.some(message =>
    message.role === 'user' && JSON.stringify(message.content).includes(`Fixture message ${boundary}.`)))
  const before = requestAt('before-snapshot')
  const after = pruneAfterSnapshot ? on.requests.find(request => results(request).some(text =>
    text.includes('surface changed before submission. Saved output'))) : requestAt('after-snapshot')
  const committed = requestAt('after-commit')
  const original = resultFor(before, 'staging_fixture')
  assert(original?.content.includes(visible))
  const savedId = results(after).join('\n').match(/Saved output (cs-[a-f0-9-]+)/)?.[1]
  if (pruneAfterSnapshot) {
    assert.match(stderr, /^STAGING-PRUNE 1$/m)
    assert.match(resultFor(after, 'staging_fixture')?.content, /tool result middle pruned/)
    assert(savedId && !on.requests.some(request => resultFor(request, 'staging_fixture')?.content.startsWith(card)))
  } else {
    assert.equal(resultFor(after, 'staging_fixture')?.content, original.content)
    assert.match(resultFor(committed, 'staging_fixture').content, /^Context staging card cs-/)
    if (stopAfterSnapshot) assert.match(stderr, /^STAGING-STOP user$/m)
    else assert(savedId && resultFor(committed, 'staging_fixture').content.includes(savedId))
  }
  assert.equal(resultFor(on.requests.at(-1), 'context_staging_read')?.content, original.content)
  console.log(JSON.stringify({ mode: real ? 'gmd/summarymodel' : 'scripted loopback responder', stopAfterSnapshot, pruneAfterSnapshot, observations,
    requests: on.requests.length, recoveredBytes: Buffer.byteLength(original.content), recoveredSha256: digest(original.content) }))
  process.exit(0)
}
if (snapshotReview) {
  const seen = (step, tool) => resultFor(on.requests[step], tool, call => call.id === `fixture-call-${step - 1}-0`)?.content
  const [unchanged, changed, corrected] = [5, 8, 10].map(step => JSON.parse(seen(step, 'context_staging_review')))
  assert.equal(unchanged.status, 'unchanged')
  assert.equal(unchanged.id, seen(2, 'context_staging_stage').match(/Saved output (cs-[a-f0-9-]+)/)[1])
  assert.equal(changed.status, 'changed')
  assert.match(changed.message, /block 1, line 104/)
  assert(changed.message.includes('historical conclusion is unchanged'))
  const original = seen(1, 'staging_fixture')
  assert.equal(seen(9, 'context_staging_read'), original)
  assert.equal(corrected.status, 'corrected')
  assert(seen(11, 'context_staging_read').startsWith(original))
  assert(seen(11, 'context_staging_read').includes(`Confirmed correction: ${corrected.correctionId}`))
  assert(seen(12, 'context_staging_read').includes(correction.change))
  assert(seen(12, 'context_staging_read').includes(`Corrects ${unchanged.id}`))
  console.log(JSON.stringify({ snapshotReview, displayedResults: [unchanged.status, changed.status, corrected.status], historicalReadExact: true, correctionHint: true }))
  process.exit(0)
}
if (manualCleanup) process.exit(0)
if (dedup) {
  const sources = [1, 3].map(index => toolMessages(on.requests[index]).at(-1))
  const originalText = sources[0].content
  assert.equal(sources[1].content, originalText)
  const ids = savedIds(on.requests[4])
  assert.equal(ids.length, 2)
  const reopened = on.requests[5]
  assert.deepEqual(savedIds(reopened), ids)
  assert(!toolCalls(reopened).some(call => call.function.name === 'context_staging_stage'))
  assert(!results(reopened).some(text => text.startsWith('Saved output cs-')))
  assert(toolMessages(reopened).every(result => toolCalls(reopened).some(call => call.id === result.tool_call_id)))
  for (const [index, id] of ids.entries()) {
    const request = on.requests[6 + index * 2]
    assert(toolMessages(request).at(-1).content.includes(dedupFindings[index]))
    assert.equal(toolMessages(on.requests[7 + index * 2]).at(-1).content, originalText)
    const replacement = toolMessages(on.requests[4]).find(message => message.tool_call_id === sources[index].tool_call_id)
    assert(replacement?.content.startsWith(`Context staging card ${id}\n${dedupFindings[index]}`))
  }
  assert(results(on.requests.at(-1)).filter(text => text.includes('Saved output ID not found in this session')).length === 2)
  const secondCardBytes = on.storageSizes[4] - on.storageSizes[2]
  const bodyBytes = Buffer.byteLength(originalText)
  assert(secondCardBytes < bodyBytes)
  console.log(JSON.stringify({ dedup, readbacks: ids.length, crossSessionRejections: 2, bodyBytes, secondCardBytes }))
  process.exit(0)
}
if (nativeHandoff) {
  const checkpoint = 'automatically generated checkpoint condensing an earlier span'
  const hint = 'Context Staging history remains available.'
  const requestWith = (group, text) => group.requests.find(request => JSON.stringify(request.messages).includes(text))
  assert(requestWith(off, checkpoint), 'The disabled control did not run native compaction')
  assert(!requestWith(off, hint), 'The disabled control unexpectedly presented a history hint')
  const after = requestWith(on, hint)
  assert(after, 'No history hint reached the model')
  assert.match(JSON.stringify(after.messages), new RegExp(checkpoint))
  assert.equal(JSON.stringify(after.messages).split(hint).length - 1, 1)
  assert(!after.messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(card)))
  assert(requestWith(on, 'tool result middle pruned'), 'Official result pruning did not reach a request')
  const before = on.requests.flatMap(toolMessages).find(message => message.content.includes(visible))
  assert(before, 'The original result did not reach the model')
  const recovered = on.requests.map(request => resultFor(request, 'context_staging_read')).filter(Boolean)
  assert(recovered.length >= 2, 'Expected an original read and a read after reopening')
  assert(recovered.every(result => result.content === before.content), 'Archived result changed after native compaction')
  console.log(JSON.stringify({ nativeHandoff, mode: real ? 'gmd/summarymodel' : 'scripted loopback responder', compared: [off.requests.length, on.requests.length], readback: true }))
  process.exit(0)
}
if (phase) {
  if (mixedPhase) verifyMixedPhase()
  else if (autoStage) verifyAutoStage()
  else if (pressureCheck) verifyPressureCheck()
  else if (batch) verifyBatch()
  else if (mergeCards) verifyMerge()
  else if (drilldownCards) verifyDrilldown()
  else if (multiRange) verifyMultiRange()
  else verifyPhase()
  process.exit(0)
}

function verifyPressureCheck() {
  const registered = on.requests.filter(request => results(request).some(text => text.includes('"status":"registered"')))
  assert(registered.length >= 2, 'Expected both phases to register below the batch threshold')
  const cardCount = request => request.messages.filter(message =>
    message.role === 'user' && JSON.stringify(message.content).includes(card)).length
  for (const request of registered) {
    assert.equal(cardCount(request), 1, 'The sustained crossing should stage only the first phase')
    assert(request.messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(batchConclusions[0])))
    assert(!results(request).some(text => text.includes('staging-segment:A')))
    assert(results(request).some(text => text.includes('staging-segment:B')))
    assert(!JSON.stringify(request.messages).includes('automatically generated checkpoint'))
  }
  assert(off.requests.some(request => results(request).some(text => text.includes('staging-segment:A')) &&
    results(request).some(text => text.includes('staging-segment:B'))))
  console.log(JSON.stringify({ pressureCheck, registeredRequests: registered.length, off: off.requests.length, on: on.requests.length }))
}

function verifyAutoStage() {
  for (const [group, enabled] of [[off, false], [on, true]]) {
    const receipt = group.requests.findIndex(request => resultFor(request, 'context_staging_phase'))
    assert(receipt >= 3, 'Expected the model to record after reading both fixture outputs')
    assert.match(resultFor(group.requests[receipt], 'context_staging_phase').content,
      enabled ? /registered/ : /skipped/)
    assert(body(group, receipt).includes(visible))
    assert(group.requests.slice(0, -1).every((_, index) => !body(group, index).includes(card)))
    const next = group.requests.at(-1)
    const original = resultFor(next, 'staging_fixture')
    assert.equal(Boolean(original), !enabled)
    assert(results(next).some(text => text.includes('investigation unresolved')))
    assert.equal(body(group, group.requests.length - 1).split(card).length - 1, enabled ? 1 : 0)
    if (enabled) assert(next.messages.some(message => message.role === 'user' && JSON.stringify(message).includes(autoConclusion)))
    assert.equal(body(group, group.requests.length - 1).includes(visible), !enabled)
    if (real) assert.equal(group.responses.at(-1)?.status, 200)
    console.log(JSON.stringify({ autoStage: enabled, mode: real ? 'gmd/summarymodel' : 'scripted loopback responder', ...totals(group, group.requests.length - 1) }))
  }
}

function verifyBatch() {
  const receipt = (request, status) => toolMessages(request).find(result => result.content.includes(`"status":"${status}"`))
  const at = (group, status) => group.requests.findIndex(request => receipt(request, status))
  const waiting = at(on, 'registered')
  const staged = at(on, 'committed')
  const control = at(off, 'skipped') + 1
  assert(waiting > 0 && staged === waiting + 1 && control > 1, 'Expected registration followed by one batch commit')
  assert.match(receipt(on.requests[waiting], 'registered').content, /"threshold":3277/)
  const after = on.requests[staged]
  for (const segment of ['A', 'B']) {
    const original = resultFor(on.requests[waiting], 'staging_fixture', call => call.function.arguments.includes(`staging-segment:${segment}`))
    assert(original?.content.includes(visible))
    assert(!toolCalls(after).some(call => call.id === original.tool_call_id))
    assert(!toolMessages(after).some(result => result.tool_call_id === original.tool_call_id || result.content.includes(`staging-segment:${segment}`)))
  }
  const cards = after.messages.filter(message => message.role === 'user' && JSON.stringify(message.content).includes(card))
  assert.equal(cards.length, 2)
  for (const [index, message] of cards.entries()) assert(JSON.stringify(message.content).includes(batchConclusions[index]))
  assert(on.requests.slice(staged + 1).some(request => results(request).some(text => text.includes('[["A"],["B"]]'))))
  assert(body(on, staged).length < body(off, control).length)
  if (real) {
    assert.equal(on.responses[staged]?.status, 200)
    assert.equal(off.responses[control]?.status, 200)
    assert(on.responses[staged]?.usage?.prompt_tokens < off.responses[control]?.usage?.prompt_tokens)
  }
  console.log(JSON.stringify({ batch, mode: real ? 'gmd/summarymodel' : 'scripted loopback responder', off: totals(off, control), on: totals(on, staged) }))
}

function postedCards(request) {
  return request.messages.filter(m => m.role === 'user' || m.role === 'tool')
    .flatMap(m => typeof m.content === 'string' ? [m.content] : m.content.map(block => block.text))
    .map(text => text?.match(/^Context staging card (cs-[a-f0-9-]+)\n/)?.[1]).filter(Boolean)
}

function mergeReceipt(request, previous) {
  const last = request?.messages.at(-1)
  const id = last?.role === 'user' && last.content?.[0]?.text?.match(/^Merged (cs-[a-f0-9-]+)\.$/)?.[1]
  if (id) {
    assert.deepEqual(postedCards(request), [id])
    return { id, children: postedCards(previous) }
  }
  // Archived acceptance traces still carry the full tool receipt.
  if (last?.role === 'tool' && typeof last.content === 'string') {
    const line = last.content.split('\n').find(text => text.startsWith('{"id":"cs-') && text.includes('"children"'))
    if (line) return JSON.parse(line)
  }
}

function verifyDrilldown() {
  const receipts = on.requests.map((request, i) => mergeReceipt(request, on.requests[i - 1]))
  const parentRequest = receipts.findIndex(Boolean)
  const rootRequest = receipts.findLastIndex(Boolean)
  assert(parentRequest > 2 && rootRequest > parentRequest, 'Expected both parent replacements on outbound requests')
  const parent = receipts[parentRequest]
  const root = receipts[rootRequest]
  assert.equal(parent.children.length, 2)
  assert.equal(root.children.length, 2)
  assert.equal(root.children[0], parent.id)
  const beforeParent = body(on, parentRequest - 1)
  const afterParent = body(on, parentRequest)
  const cardTexts = request => request.messages.filter(message => message.role === 'user' && typeof message.content !== 'string').map(message => {
    const content = Array.isArray(message.content) ? message.content : []
    return content.filter(block => block?.type === 'text').map(block => block.text).join('')
  }).filter(text => text.startsWith('Context staging card '))
  assert.equal(cardTexts(on.requests[parentRequest - 1]).length, 2)
  const parentCards = cardTexts(on.requests[parentRequest])
  assert.equal(parentCards.length, 1)
  assert(parentCards[0].startsWith(`Context staging card ${parent.id}\n${parentConclusion}`))
  for (const suffix of ['A', 'B']) {
    const childBody = childSeed(suffix).repeat(14)
    assert(beforeParent.includes(childBody), `Child ${suffix} did not reach the pre-merge request`)
    assert(!afterParent.includes(childBody), `Child ${suffix} remained on the post-merge request`)
  }
  assert.equal(afterParent.split(`Context staging card ${parent.id}`).length - 1, 1)
  assert(afterParent.includes(parentConclusion))
  for (const fact of preservedFacts) assert(afterParent.includes(fact))
  const beforeRoot = body(on, rootRequest - 1)
  const afterRoot = body(on, rootRequest)
  const childC = root.children[1]
  assert.equal(cardTexts(on.requests[rootRequest - 1]).length, 2)
  assert(cardTexts(on.requests[rootRequest - 1]).some(text => text.startsWith(`Context staging card ${parent.id}\n`)))
  assert(beforeRoot.includes(childSeed('C').repeat(14)))
  const rootCards = cardTexts(on.requests[rootRequest])
  assert.equal(rootCards.length, 1)
  assert(rootCards[0].startsWith(`Context staging card ${root.id}\nRoot conclusion for nested drilldown.`))
  assert(!rootCards[0].includes(parentConclusion) && !rootCards[0].includes(childSeed('C').repeat(14)))
  assert.equal(afterRoot.split(`Context staging card ${root.id}`).length - 1, 1)
  assert(afterRoot.includes('Root conclusion for nested drilldown.'))
  assert(afterRoot.includes('Interleaved user instruction for drilldown.'))
  if (nestedRetain) {
    const child = cardTexts(on.requests[parentRequest - 1]).find(text => text.includes(childSeed('A')))
    const excerpt = child?.match(/Session event [^\n]+SHA-256 [a-f0-9]{64}[^\n]*\n[^\n]*\n[^\n]*/)?.[0]
    assert(excerpt?.includes('record 1 temperature stable checksum 127'), 'Missing source lines in child card')
    for (const card of [parentCards[0], rootCards[0]]) {
      assert.equal(card.split(excerpt).length, 2, 'Keep the exact original excerpt once in every merged card')
      assert(!card.includes('record 3 temperature stable checksum 381'))
    }
  }
  for (const fact of [...preservedFacts, 'Unverified: drilldown C remaining check.']) assert(afterRoot.includes(fact))
  if (!verifyDir) {
    assert(rootCards[0].includes('Child cards: 2.'))
    for (const id of [parent.id, childC]) assert(!rootCards[0].includes(id))
  }
  for (const request of on.requests) {
    assert(!JSON.stringify(request).includes(hidden))
    const callIds = new Set(toolCalls(request).map(call => call.id))
    assert(toolMessages(request).every(result => callIds.has(result.tool_call_id)))
  }
  if (real) assert(on.responses.length === on.requests.length && on.responses.every(response => response.status === 200))
  console.log(JSON.stringify({ drilldownCards, mode: real ? 'gmd/summarymodel' : 'scripted loopback responder',
    requests: on.requests.length, parentRequest, rootRequest, parent: parent.id, root: root.id, children: root.children.length }))
}

function verifyMerge() {
  const committed = on.requests.findIndex((request, i) => mergeReceipt(request, on.requests[i - 1]))
  assert(committed >= 2, 'Expected a merge receipt on the actual next request')
  const receipt = mergeReceipt(on.requests[committed], on.requests[committed - 1])
  assert.equal(receipt.children.length, 2)
  if (!verifyDir) assert(!toolCalls(on.requests[committed]).some(call => callsTool(call, 'context_staging_merge') && call.function.arguments.includes('submit')))
  const before = body(on, committed - 1)
  const after = body(on, committed)
  for (const suffix of ['A', 'B']) {
    const childBody = childSeed(suffix).repeat(14)
    assert(before.includes(childBody), `Child ${suffix} did not reach the pre-merge request`)
    assert(!after.includes(childBody), `Child ${suffix} remained on the post-merge request`)
  }
  const parentHeader = `Context staging card ${receipt.id}`
  assert.equal(after.split(parentHeader).length - 1, 1)
  for (const fact of preservedFacts) assert(after.includes(fact))
  if (!verifyDir) assert(after.includes('Child cards: 2.'))
  const firstReopened = on.requests.findIndex((_request, index) => body(on, index).includes('Run exactly these three separate run_code calls'))
  assert(firstReopened > committed && body(on, firstReopened).includes(parentHeader))
  assert(!body(on, firstReopened).includes(childSeed('A').repeat(14)))
  const readParent = resultFor(on.requests[firstReopened + 1], 'context_staging_read')?.content
  const readChild = resultFor(on.requests[firstReopened + 2], 'context_staging_read', call => call.function.arguments.includes(receipt.children[0]))?.content
  const readEvidence = resultFor(on.requests[firstReopened + 3], 'context_staging_read', call => call.function.arguments.includes("view: 'evidence'"))?.content
  assert(readParent?.includes(parentHeader) && receipt.children.every(id => readParent.includes(id)))
  assert(readChild?.includes(childSeed('A').repeat(14)) && !readChild.includes(childSeed('B').repeat(14)))
  const original = on.requests.flatMap(request => results(request)).find(text => text.startsWith(visible))
  assert(original && !original.includes(hidden))
  // The restarted PTC inspect adds one newline after printing the already rendered source.
  assert.equal(readEvidence, `${original}\n`, 'Readback must match the original, plus the readback inspect newline')
  for (const request of on.requests) {
    assert(!JSON.stringify(request).includes(hidden))
    const callIds = new Set(toolCalls(request).map(call => call.id))
    assert(toolMessages(request).every(result => callIds.has(result.tool_call_id)))
  }
  if (real) assert(on.responses.length === on.requests.length && on.responses.every(response => response.status === 200))
  console.log(JSON.stringify({ mergeCards, drilldownCards, mode: real ? 'gmd/summarymodel' : 'scripted loopback responder',
    before: totals(on, committed - 1), after: totals(on, committed), firstReopenedRequest: firstReopened + 1,
    selectiveReadback: true, evidenceDigest: digest(original) }))
}

function verifyMultiRange() {
  const submitResult = request => resultFor(request, 'context_staging_phase')
  const staged = on.requests.findIndex(request => submitResult(request)?.content.includes('"status":"committed"'))
  const control = off.requests.findIndex(request => submitResult(request)?.content.includes('No enabled session history'))
  assert(staged >= 4 && control >= 4, 'Expected a submit receipt on each outbound request')
  const before = on.requests[staged - 1]
  const after = on.requests[staged]
  const userBlocks = message => message.role !== 'user' ? [] : typeof message.content === 'string'
    ? [message.content] : message.content.map(block => block.text ?? '')
  const insertedInstruction = 'Check Git before resuming the investigation.'
  const preservedUser = message => userBlocks(message).includes(insertedInstruction)
  const gitCall = request => toolCalls(request).find(call => callsTool(call, 'bash'))
  const gitBefore = resultFor(before, 'bash')
  assert.match(gitBefore?.content ?? '', /No commits yet on staging-fixture/)
  assert.deepEqual(gitCall(after), gitCall(before))
  assert.deepEqual(resultFor(after, 'bash'), gitBefore)
  const gitIndex = after.messages.findIndex(message => message.tool_calls?.some(call => call.id === gitBefore.tool_call_id))
  const userBefore = before.messages.find(preservedUser)
  const userIndex = after.messages.findIndex(preservedUser)
  assert(userBefore && userIndex >= 0 && userIndex < gitIndex, 'The inserted user instruction lost its place before Git')
  assert.equal(userBlocks(after.messages[userIndex]).filter(text => text === insertedInstruction).length, 1)
  assert.equal(after.messages[gitIndex + 1].tool_call_id, gitBefore.tool_call_id)
  for (const segment of ['A', 'B']) {
    const investigation = request => resultFor(request, 'staging_fixture', call => call.function.arguments.includes(`staging-segment:${segment}`))
    const original = investigation(before)
    assert(original?.content.includes(retainLines && segment === 'B' ? 'staging-segment:B' : visible),
      `Investigation ${segment} did not reach the model before submission`)
    const remaining = investigation(after)
    if (nativePrune && segment === 'A') {
      assert.equal(remaining?.tool_call_id, original.tool_call_id)
      assert.match(remaining.content, /tool result middle pruned/)
    } else {
      assert(!remaining && !toolCalls(after).some(call => call.id === original.tool_call_id))
    }
  }
  const receipt = submitResult(after).content
  assert.equal((receipt.match(/"id":"cs-/g) ?? []).length, nativePrune ? 1 : 2)
  if (nativePrune) assert.match(receipt, /Range no longer matches the current request surface/)
  assert.equal(body(on, staged).split(card).length - 1, 1)
  const cardIndex = after.messages.findIndex(message => userBlocks(message).some(text => text.startsWith(card)))
  assert(cardIndex > gitIndex + 1, 'The full conclusion did not occupy the later investigation position')
  if (!nativePrune) assert(after.messages.slice(0, userIndex + 1).some(message => userBlocks(message).some(text => text.startsWith('PTC evidence archived with cs-'))))
  for (const request of [before, after]) {
    const pairs = toolCalls(request).map(call => call.id)
    assert(toolMessages(request).every(result => pairs.includes(result.tool_call_id)))
  }
  if (retainLines) {
    const original = resultFor(before, 'staging_fixture', call => call.function.arguments.includes('staging-segment:B'))
    const expected = '  record 1 temperature stable checksum 127  \r\nrecord 2 temperature stable checksum 254\r\n'
    const notice = 'Program completed. Output was truncated'
    assert(original.content.includes(expected) && original.content.includes(notice))
    const sourceSeq = JSON.parse(receipt).committed.at(-1).endSeq
    const coordinates = new RegExp(`Session event ${sourceSeq}, displayed block 1, lines 3–4 of [0-9]+; SHA-256 ([a-f0-9]{64})`)
    const cardText = userBlocks(after.messages[cardIndex]).join('\n')
    assert(cardText.includes(submit.conclusion) && cardText.includes(notice))
    const version = cardText.match(coordinates)?.[1]
    assert(version, 'Card must identify the original displayed event and version')
    assert.equal(cardText.split(expected).length, 2)
    assert(!cardText.includes('record 3 temperature stable checksum 381'))
    assert.equal(after.messages.filter(message => userBlocks(message).some(text => text.includes(expected))).length, 1)
    const later = on.requests.slice(staged + 1)
    const full = later.map(request => resultFor(request, 'context_staging_read', call => !call.function.arguments.includes('selection'))).find(Boolean)
    assert(full?.content.startsWith('42') && full.content.includes(notice) && !full.content.includes('staging-segment:B'),
      'Full readback must report fresh host truncation before reaching investigation B')
    const ranged = later.map(request => resultFor(request, 'context_staging_read', call => call.function.arguments.includes('selection'))).find(Boolean)
    assert(ranged?.content.includes('Partial readback') && ranged.content.includes(expected) && ranged.content.includes(notice))
    assert.equal(ranged.content.match(coordinates)?.[1], version)
    assert(!ranged.content.includes('record 3 temperature stable checksum 381'))
    assert.equal(later.at(-1).messages.filter(message => message.tool_calls?.some(call => call.function.arguments.includes('staging-segment:B') && callsTool(call, 'staging_fixture'))).length, 0)
    assert(body(on, staged).length < body(off, control).length)
    assert(!body(on, staged).includes(hidden), 'The retained card must exclude uninspected tool data')
  } else {
    assert(on.requests.slice(staged + 1).some(request => results(request).some(text => /phaseValue[': ]+42/.test(text) && /recovered[': ]+true/.test(text))))
  }
  if (real) assert.equal(on.responses[staged]?.status, 200)
  console.log(JSON.stringify({ multiRange, nativePrune, retainLines, mode: real ? 'gmd/summarymodel' : 'scripted loopback responder', off: totals(off, control), on: totals(on, staged) }))
}

function verifyPhase() {
  const evidence = visible
  const submitResult = request => resultFor(request, 'context_staging_phase', call => /\bsubmit\b/.test(JSON.parse(call.function.arguments).code))
  const checkpoint = (group, text) => group.requests.findIndex(request => submitResult(request)?.content.includes(text))
  const staged = checkpoint(on, '"status":"committed"')
  const control = checkpoint(off, 'No enabled session history')
  assert(staged >= 4, 'No completed phase reached the actual request')
  assert(control >= 4, 'Disabled phase submission did not reach the actual request')
  const initial = group => group.requests.findIndex(request => results(request).some(text => text.includes(evidence)))
  for (const group of [off, on]) {
    assert(initial(group) > 0 && initial(group) < staged, 'Initial phase output was never sent')
    assert(!group.requests.some(request => JSON.stringify(request).includes(hidden)), 'Undisplayed nested value reached request transport')
    for (const request of group.requests) {
      const ids = new Set(toolCalls(request).map(call => call.id))
      assert(toolMessages(request).every(result => ids.has(result.tool_call_id)), 'Tool result lost its call pair')
    }
  }
  assert(results(off.requests[control]).some(text => text.includes(evidence)), 'Disabled group lost the original tool evidence')
  assert(!results(on.requests[staged]).some(text => text.includes(evidence)), 'Archived marker remained in tool results')
  assert(!on.requests[staged].messages.some(message => message.role === 'assistant' && JSON.stringify(message).includes(evidence)),
    'Archived marker remained in an assistant message')
  assert.equal(body(on, staged).split(card).length - 1, 1)
  assert(body(on, staged).length < body(off, control).length)
  // The model receives the original results on the request that produces the submit call.
  const beforeSubmit = on.requests[staged - 1]
  const phaseResult = resultFor(beforeSubmit, 'staging_fixture')
  const nestedResult = resultFor(beforeSubmit, 'staging_plain_fixture')
  assert(phaseResult?.content.includes(evidence), 'The submit call did not see the original fixture output')
  assert(nestedResult?.content.includes('fixture-nested-plain') && nestedResult.content.includes('fixture-nested-read'),
    'The submit call did not see both nested outputs')
  const archivedIds = new Set([phaseResult.tool_call_id, nestedResult.tool_call_id])
  if (!real) {
    const paired = toolMessages(beforeSubmit).find(result => result.content.includes('fixture-paired-sibling'))
    assert(paired, 'Sibling PTC result did not reach the original request')
    archivedIds.add(paired.tool_call_id)
  }
  assert(!toolCalls(on.requests[staged]).some(call => archivedIds.has(call.id)), 'Archived calls remained on the request')
  assert(on.requests.slice(staged + 1).some(request => results(request).some(text => /phaseValue[': ]+42/.test(text) && text.includes('true'))))
  if (failed) {
    const rejected = checkpoint(failed, 'Could not save the snapshot')
    assert(rejected >= 4, 'Save failure did not reach the actual request')
    assert(results(failed.requests[rejected]).some(text => text.includes(evidence)))
    assert(!body(failed, rejected).includes(card))
  }
  if (real) {
    assert.equal(on.responses[staged]?.status, 200)
    assert.equal(off.responses[control]?.status, 200)
    assert(on.responses[staged]?.usage?.prompt_tokens < off.responses[control]?.usage?.prompt_tokens)
  }
  console.log(JSON.stringify({ phase: true, mode: real ? 'gmd/summarymodel' : 'scripted loopback responder', off: totals(off, control), on: totals(on, staged), saveFailureRetainedOriginal: Boolean(failed) }))
}
function mixedPhaseReceipt(request) {
  return resultFor(request, 'context_staging_phase', call => call.function.arguments.includes('submit'))
}

function verifyMixedPhase() {
  const source = request => resultFor(request, 'staging_fixture')
  const before = on.requests[2]
  const after = on.requests[3]
  const original = source(before)
  assert(original?.content.includes(phaseEvidenceTail))
  assert.match(mixedPhaseReceipt(after)?.content ?? '', /"status":"committed"/)
  const assistant = request => request.messages.find(message => message.content === phaseProse)
  assert.equal(assistant(before)?.tool_calls.length, 2)
  assert.deepEqual(assistant(after), assistant(before))
  assert(after.messages.some(message => message.role === 'assistant' && message.content === phaseSubmitProse))
  for (const call of assistant(after).tool_calls) assert(toolMessages(after).some(message => message.tool_call_id === call.id))
  assert.equal(source(after)?.tool_call_id, original.tool_call_id)
  assert(!source(after).content.includes(phaseEvidenceTail))
  assert(source(after).content.length < original.content.length)
  assert.deepEqual(mixedPhaseReceipt(on.requests[4]), mixedPhaseReceipt(after), 'Keep the management pair when the assistant added visible prose')
  const recovered = resultFor(on.requests[4], 'context_staging_read')
  assert.equal(recovered?.content, `${original.content}\n`, 'Recovery adds only the final PTC inspect newline')
  const [reopened, afterReopen] = on.requests.slice(5)
  assert.deepEqual(assistant(reopened), assistant(before))
  assert.deepEqual(source(reopened), source(after))
  assert(reopened.messages.some(message => message.role === 'assistant' && message.content === 'DONE'))
  const reopenedRead = resultFor(afterReopen, 'context_staging_read', call => call.id !== recovered.tool_call_id)
  assert.equal(reopenedRead?.content, recovered.content)
  assert.equal(source(off.requests[3])?.content, original.content)
  assert.equal(source(failed.requests[3])?.content, original.content)
  assert.match(mixedPhaseReceipt(failed.requests[3])?.content ?? '', /Could not save the snapshot/)
  console.log(JSON.stringify({ mixedPhase, exactReadback: true, evidenceDigest: digest(original.content), capture: join(root, 'on', 'requests.json') }))
}

function referenceReports(group) {
  const reports = new Map()
  for (const request of group.requests) for (const text of results(request)) {
    if (!text.startsWith(reportPrefix)) continue
    const report = JSON.parse(text.slice(reportPrefix.length))
    reports.set(report.phase, report)
  }
  assert.deepEqual([...reports.keys()], ['before', 'after', 'reopened'])
  return reports
}
function callsTool(call, name) {
  if (native) return call.function.name === name
  if (call.function.name !== 'run_code') return false
  return JSON.parse(call.function.arguments).code.includes(`tools.${name}(`)
}
function resultFor(request, name, predicate) {
  const ids = new Set(toolCalls(request).filter(call => callsTool(call, name) && (!predicate || predicate(call))).map(call => call.id))
  return toolMessages(request).find(message => ids.has(message.tool_call_id))
}
const initial = group => group.requests.findIndex(request => results(request).some(text => text.includes(visible)))
for (const group of [off, on]) {
  assert(!group.requests.some(request => JSON.stringify(request).includes(hidden)), 'Undisplayed PTC object reached the transport')
  assert(!body(group, 0).includes(visible))
  assert(initial(group) > 0, 'No transport request contained the initial displayed marker')
  assert(results(group.requests[initial(group)]).some(text => text.includes(visible) && text.includes(truncation)), 'Upstream truncation marker was missing')
}
const control = off.requests.findIndex(request => results(request).some(text => text.includes('Context staging is disabled')))
const staged = on.requests.findIndex(request => results(request).some(text => text.startsWith(card)))
assert(control > initial(off), 'Disabled-group staging result did not reach the receiver')
assert(staged > initial(on), 'Enabled-group card did not reach the receiver')
const before = toolMessages(on.requests[initial(on)]).find(message => message.content.includes(visible))
const after = toolMessages(on.requests[staged]).find(message => message.content.startsWith(card))
assert.equal(resultFor(on.requests[initial(on)], 'staging_fixture')?.tool_call_id, before.tool_call_id)
const stagedAck = resultFor(on.requests[staged], 'context_staging_stage', call => {
  const response = toolMessages(on.requests[staged]).find(message => message.tool_call_id === call.id)
  return response?.content.includes('Saved output cs-')
})
const id = after.content.match(/^Context staging card (cs-[a-f0-9-]+)\n/)?.[1]
assert(id && stagedAck?.content.includes(id), 'Card ID must match the staging tool acknowledgement')
assert.equal(after.tool_call_id, before.tool_call_id)
assert(body(off, control).includes(visible))
assert(!body(off, control).includes(card))
assert(!body(on, staged).includes(visible))
assert.equal(body(on, staged).split(card).length - 1, 1)
assert(body(on, staged).length < body(off, control).length)
const recovered = on.requests.slice(staged + 1).map(request => resultFor(request, 'context_staging_read', call => !native || JSON.parse(call.function.arguments).id === id)).find(Boolean)
assert.equal(recovered?.content, before.content, 'The read tool must return exactly what the fixture first displayed')
if (workspaceLifecycle) {
  const disabledStarts = on.requests.findIndex(request => JSON.stringify(request.messages).includes('Workspace disabled test.'))
  const reopenedStarts = on.requests.findIndex(request => JSON.stringify(request.messages).includes('Workspace re-enabled test.'))
  assert(disabledStarts > staged && reopenedStarts > disabledStarts)
  const disabled = on.requests[reopenedStarts - 1]
  const reopened = on.requests.at(-1)
  const stageResults = request => toolCalls(request).filter(call => call.function.name === 'context_staging_stage')
    .map(call => toolMessages(request).find(message => message.tool_call_id === call.id)?.content)
  assert(stageResults(disabled).some(text => text?.includes('Context staging is disabled')))
  assert(stageResults(reopened).some(text => text?.includes('No eligible tool output has been read')))
  const readCalls = request => toolCalls(request).filter(call => call.function.name === 'context_staging_read' && JSON.parse(call.function.arguments).id === id)
  const earlier = readCalls(on.requests[disabledStarts - 1])
  const later = readCalls(disabled).filter(call => !earlier.some(previous => previous.id === call.id))
  assert(earlier.length && later.length, 'The same ID must be read before and after disabling compression')
  if (!verifyDir) assert.equal(readCalls(on.requests[disabledStarts]).length, 0, 'Do not carry the completed read across turns')
  assert.equal(toolMessages(disabled).find(message => message.tool_call_id === later.at(-1).id)?.content, before.content)
  assert.deepEqual(savedIds(reopened), [id])
  if (!verifyDir) assert(!stageResults(reopened).some(text => text?.startsWith('Saved output cs-')))
  console.log(JSON.stringify({ workspaceLifecycle, mode: real ? 'gmd/summarymodel' : 'scripted loopback responder', sameSession: true,
    displayDigest: digest(before.content), disabledReadMatches: true, reopenedHistorySkipped: true }))
}
if (references) {
  for (const [group, enabled] of [[off, false], [on, true]]) {
    const reports = referenceReports(group)
    const first = reports.get('before')
    const original = results(group.requests[initial(group)]).find(text => text.includes(visible))
    assert.equal(first.wireDigest, digest(original))
    assert.equal(first.blocks, 2)
    assert.equal(first.rawDigest, first.projectedDigest)
    assert.equal(first.onSurface, true)
    assert.equal(toolCalls(group.requests.at(-1)).filter(call => callsTool(call, 'staging_fixture')).length, 1)
    assert(reports.get('reopened').pointRead.historyEvents > history, 'Requested history did not survive the restart')
    for (const phase of ['after', 'reopened']) {
      const report = reports.get(phase)
      assert.deepEqual(report.ref, first.ref)
      assert.equal(report.rawDigest, first.rawDigest)
      assert.equal(report.projectedDigest, first.projectedDigest)
      assert.equal(report.foreignRejected, true)
      assert.equal(report.onSurface, false)
      assert.equal(report.officialPrune, !enabled)
      assert.equal(report.cardOnSurface, enabled)
    }
    if (!enabled) {
      const reopened = group.requests.at(-1)
      const replaced = resultFor(reopened, 'staging_fixture')?.content
      assert(replaced?.includes('[... tool result middle pruned ...]'))
      assert(!replaced.includes(visible), 'Pruned middle must be absent from the reopened request')
    }
    if (enabled) {
      const readResult = (request, step) => resultFor(request, 'context_staging_read',
        call => call.id === `fixture-call-${step}-0`)?.content
      // The reopened request still carries the retired result of the first read.
      const reopened = group.requests.at(-1)
      assert.equal(readResult(group.requests[4], 3), original)
      assert.match(readResult(reopened, 3) ?? '', /^\[Evidence read: cs-[a-f0-9-]+\. Original omitted\.\]$/)
      assert.equal(readResult(reopened, 7), original)
    }
    console.log(JSON.stringify({ reference: enabled ? 'plugin replacement' : 'official prune', reports: [...reports.values()].map(({ ref, ...report }) => report) }))
  }
}
if (failed) {
  const rejected = failed.requests.find(request => results(request).some(text => text.includes('Could not save the snapshot')))
  assert(rejected && results(rejected).includes(before.content), 'Snapshot failure must retain the original on the next request')
  assert(!results(rejected).some(text => text.startsWith(card)))
}
for (const group of [off, on]) {
  for (const request of group.requests) {
    const calls = new Set(toolCalls(request).map(call => call.id))
    assert(request.messages.filter(message => message.role === 'tool').every(result => calls.has(result.tool_call_id)))
  }
}
if (real) {
  assert.equal(on.responses[staged]?.status, 200)
  assert.equal(off.responses[control]?.status, 200)
  assert(on.responses[staged]?.usage?.prompt_tokens < off.responses[control]?.usage?.prompt_tokens, 'GMD did not report fewer input tokens')
}
function totals(group, index) {
  const sum = key => group.responses.reduce((total, response) => total + (response.usage?.[key] ?? 0), 0)
  return {
    comparisonRequest: index + 1, requestCount: group.requests.length,
    elapsedMs: group.elapsedMs ?? null,
    messageBytes: Buffer.byteLength(body(group, index)),
    promptTokens: group.responses[index]?.usage?.prompt_tokens ?? null,
    totalPromptTokens: real ? sum('prompt_tokens') : null,
    totalCompletionTokens: real ? sum('completion_tokens') : null,
  }
}
