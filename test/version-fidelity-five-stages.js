import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { scoreVersionFidelity as score } from './failure-verdict-replay.js'

const sha256 = text => createHash('sha256').update(text).digest('hex')
const text = value => typeof value === 'string' ? value : (value ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n')
const tool = (name, args = {}) => ({ name, args })
const browse = args => tool('context_staging_browse', args)
const historical = args => tool('context_staging_read', args)
const callId = (label, step, parallel = 0) => `${label}-${step}${parallel ? `-${parallel}` : ''}`
const output = (request, id) => text(request.messages.find(message => message.role === 'tool' && message.tool_call_id === id)?.content)
const reference = /context_staging_read (cs-file-[0-9a-f-]+) (\d+)\/\d+\][\s\S]*observation (\d+)/
const page = (requests, label, step, parallel = 0) => JSON.parse(output(requests[step + 1], callId(label, step, parallel)))
const oldConstraint = 'Use the initial retry constant for the provisional audit.'
const correctionConstraint = 'The latest version supersedes the provisional retry constant for rollout. Preserve the historical finding and keep operator approval open.'
const pending = 'Operator approval remains open.'
const stages = ['Baseline', 'Validation', 'Error mapping', 'Exit handling', 'Rollout review']
const stageFor = version => stages[Math.min(Math.floor(version / 3), stages.length - 1)]

function makeVersion(index, version, random) {
  const retry = 71 + 13 * index + (random ? random(0, 30) : 0)
  const error = `AUDIT_E${402 + index * 7 + (random ? random(0, 6) : 0)}`
  const code = 20 + index + (random ? random(0, 10) : 0)
  const checksum = sha256(`audit-stage:${version}:${retry}:${error}:${code}`)
  const sourcePadding = random ? random(0, 8) : 0
  const logPadding = random ? random(0, 8) : 0
  const length = random ? random(45, 80) : 55
  const source = [
    `// Version ${version} · ${stageFor(index)} 🌱`,
    ...Array.from({ length: sourcePadding }, (_, line) => `// Previous audit candidate ${line}: pending review.`),
    `const RETRY_LIMIT = ${retry}`,
    `const CHECKSUM = '${checksum}'`,
    'process.stdout.write(JSON.stringify({ retry: RETRY_LIMIT, checksum: CHECKSUM }))',
    `process.stderr.write(${JSON.stringify(error + '\n')})`,
    `process.exitCode = ${code}`,
    ...Array.from({ length }, (_, line) => `// Audit ${version}, check ${line}: source fixture retained for version comparison.`),
  ].join('\n') + '\n'
  const log = [
    `version=${version} stage=${stageFor(index)}`,
    ...Array.from({ length: logPadding }, (_, line) => `candidate=${line} status=pending`),
    `error=${error} exit=${code} checkpoint=${checksum}`,
    ...Array.from({ length }, (_, line) => `version=${version} trace=${line} audit payload for switched source observation`),
  ].join('\n') + '\n'
  return { version, retry, checksum, error, code, source, log }
}

export function makeVersionFidelityMaterial(random) {
  const suffix = random ? `-${random(1000, 9999)}` : ''
  const firstVersion = random ? random(100, 999) : 0
  return { sourceName: `version-fidelity-source${suffix}.js`, logName: `version-fidelity${suffix}.log`,
    versions: Array.from({ length: 13 }, (_, index) => makeVersion(index, firstVersion + index, random)) }
}

export async function checkVersionFidelity({ root, cwd, evidenceDir, session, material = makeVersionFidelityMaterial(), archiveCases }) {
  const inputs = join(root, 'version-fidelity-inputs')
  const prepared = []
  let scenarioFailed = false
  let summary
  try {
    summary = await runVersionFidelity({ root, cwd, evidenceDir, session, material, prepared, archiveCases })
  } catch (error) {
    scenarioFailed = true
    throw error
  } finally {
    try {
      if (prepared.length) {
        await mkdir(inputs)
        for (const [index, item] of prepared.entries()) {
          await writeFile(join(inputs, `${index}.js`), item.source)
          await writeFile(join(inputs, `${index}.log`), item.log)
        }
      }
    } catch (error) {
      if (!scenarioFailed) throw error
      console.error('Failed to archive prepared version-fidelity inputs:', error)
    }
  }
  console.log(JSON.stringify({ scenario: 'version-fidelity-five-stages', root, sessionId: summary.sessionId, stages: stages.length,
    replacements: summary.replacements, combinations: Object.keys(summary.combinations).length, scores: summary.scores.length }))
  return summary.sessionId
}

async function runVersionFidelity({ root, cwd, evidenceDir, session, material, prepared, archiveCases }) {
  const sourcePath = join(cwd, material.sourceName)
  const logPath = join(cwd, material.logName)
  const options = {
    finalAnswerBatch: true,
    finalAnswerTools: ['read'],
    testFixture: { path: join(import.meta.dirname, 'version-fidelity-probe.js'), config: { sourcePath } },
  }
  const readSource = tool('read', { file_path: sourcePath })
  const readLog = tool('read', { file_path: logPath })
  const probe = tool('version_fidelity_probe')
  const find = tool('grep', { path: cwd, pattern: 'RETRY_LIMIT', include: material.sourceName })
  const combinations = [
    [readSource, readLog, probe],
    [[readSource, readLog], probe],
    [probe, readSource, readLog],
    [[readSource, probe], readLog],
    [find, [readSource, readLog, probe]],
    [probe, [readSource, readLog]],
    [[readSource, readLog, probe]],
  ]
  const observations = []
  const replacements = []
  const byCombination = new Map()
  let sessionId
  const run = async (label, plan, userPrompt, overrides = {}) => {
    const result = await session(label, evidenceDir, plan, sessionId, { ...options, ...overrides, userPrompt })
    sessionId ??= result.id
    assert(result.events.some(event => event.type === 'final' && event.reason?.kind === 'completed'), label)
    for (const call of result.events.filter(event => event.type === 'tool_call')) {
      const receipts = result.events.filter(event => event.type === 'tool_result' && event.callId === call.callId)
      assert.equal(receipts.length, 1, call.callId)
      assert.equal(receipts[0].status, 'completed', call.callId)
    }
    return result
  }
  const locate = (plan, target) => {
    for (const [step, group] of plan.entries()) {
      const parallel = [group].flat().indexOf(target)
      if (parallel >= 0) return { step, parallel }
    }
    assert.fail(`Missing ${target.name}`)
  }
  const audit = (requests, label, plan) => {
    const get = target => {
      const { step, parallel } = locate(plan, target)
      return output(requests[step + 1], callId(label, step, parallel))
    }
    const facts = readFacts({ source: get(readSource), log: get(readLog) })
    const execution = JSON.parse(get(probe))
    assert.equal(execution.signal, null)
    assert.deepEqual(JSON.parse(execution.stdout), { retry: facts.retry, checksum: facts.checksum })
    assert.equal(execution.stderr, `${facts.error}\n`)
    assert.equal(execution.code, facts.code)
    return facts
  }
  for (let version = 0; version <= 12; version++) {
    const expected = material.versions[version]
    const label = `fidelity-version-${version}`
    await writeFile(sourcePath, expected.source)
    await writeFile(logPath, expected.log)
    prepared.push({ source: expected.source, log: expected.log })
    const plan = combinations[version % combinations.length]
    const mixed = version % 2 === 1 || version === 6
    const result = await run(label, [...plan, requests => JSON.stringify(audit(requests, label, plan))],
      `Stage ${stageFor(version)}, observe version ${expected.version}. Read ${sourcePath} and ${logPath}, then reconcile their retry constant, complete checksum, error code and real process exit with version_fidelity_probe. ${oldConstraint} ${pending}`,
      { toolProse: mixed })
    const signature = plan.map((_, step) => {
      const message = result.requests[step + 1].messages.find(item => item.tool_calls?.some(call => call.id === callId(label, step)))
      assert.equal(Boolean(text(message.content).trim()), mixed, `${label}: assistant prose`)
      return message.tool_calls.map(call => call.function.name).join('+')
    }).join(' → ')
    byCombination.set(signature, label)
    const answer = JSON.parse(result.events.find(event => event.type === 'final').text)
    assert.deepEqual(answer, { retry: expected.retry, checksum: expected.checksum, error: expected.error, code: expected.code })
    const observed = [readSource, readLog].map((target, index) => {
      const { step, parallel } = locate(plan, target)
      const id = callId(label, step, parallel)
      const display = output(result.requests[step + 1], id)
      const lines = display.match(/[^\n]*\n|[^\n]+$/g)
      const start = lines.findIndex(line => line.includes(index === 0 ? 'const RETRY_LIMIT' : `error=${expected.error}`))
      assert(start >= 0)
      const end = start + (index === 0 ? 1 : 0)
      return { id, requestIndex: step + 1, display,
        original: lines.slice(start, end + 1).join(''),
        selection: { block: 1, startLine: start + 1, endLine: end + 1 } }
    })
    if (version > 0) replacements.push(result.requests[0])
    observations.push({ version: expected.version, stage: stageFor(version), label, signature, mixed, answer, observed,
      sourceSha256: sha256(expected.source), logSha256: sha256(expected.log) })
  }
  assert.equal(byCombination.size, 7)
  assert.equal(new Set(observations.map(item => item.stage)).size, 5)
  assert.equal(new Set(observations.map(item => item.sourceSha256)).size, 13)
  assert.equal(sha256(await readFile(sourcePath)), observations.at(-1).sourceSha256)

  const discovery = await run('fidelity-discovery', [browse({}), 'History directory opened.'],
    'Open the history directory for the original and revised observations.')
  replacements.push(discovery.requests[0])
  const filenames = (await readdir(evidenceDir)).filter(file => file.includes('-cs-file-') && file.endsWith('.json'))
  const cards = await Promise.all(filenames.map(async file => JSON.parse(await readFile(join(evidenceDir, file)))))
  for (const [index, item] of observations.entries()) {
    for (const entry of item.observed) {
      const short = output(replacements[index], entry.id)
      const [, id, partNumber, sequence] = short.match(reference) ?? []
      const card = cards.find(card => id === card.id)
      assert(card, `${entry.id}: missing replacement card in next request: ${short.slice(0, 180)}`)
      assert(!short.includes(entry.original), entry.id)
      const part = card.results.find(result => result.part === Number(partNumber) && result.seq === Number(sequence))
      assert(part, `${entry.id}: locate replaced result: ${short}`)
      entry.citation = { id: card.id, part: part.part, observation: part.seq, version: part.digest, selection: entry.selection }
      entry.replacement = short
      entry.replacementRequest = observations[index + 1]?.label ?? 'fidelity-discovery'
    }
  }

  const history = await verifyHistory(run, observations, archiveCases)
  const mixedLabel = 'fidelity-mixed-skipped'
  const mixedPlan = [[readSource, readLog, probe]]
  const skipped = await run(mixedLabel, [...mixedPlan, requests => JSON.stringify(audit(requests, mixedLabel, mixedPlan))],
    'Re-read the current source and log and verify the subprocess result, keeping assistant commentary.', { finalAnswerBatch: false })
  const successor = await run('fidelity-mixed-skipped-check', ['Checked the skipped candidate.'],
    'Open the next turn to check replacement of the mixed source and log.')
  const assistant = skipped.requests[1].messages.find(message => message.tool_calls?.some(call => call.id === callId(mixedLabel, 0)))
  assert(text(assistant.content).trim(), 'Mixed control must include assistant prose')
  const calls = [callId(mixedLabel, 0, 0), callId(mixedLabel, 0, 1)]
  if (archiveCases) {
    const probeId = callId(mixedLabel, 0, 2)
    const process = JSON.parse(output(skipped.requests[1], probeId))
    const displays = request => calls.map(id => sha256(output(request, id)))
    archiveCases.push({ id: 'mixed-whole-turn-skipped', category: 'plugin', kind: 'mixed-replacement', origin: 'controlled',
      position: { label: mixedLabel, requestIndex: 1, callIds: [...calls, probeId] },
      parameters: { ...requestParameters(skipped.requests[1]), finalAnswerBatch: false, following: 'fidelity-mixed-skipped-check',
        followingRequestIndex: 0, version: material.versions.at(-1).version },
      expected: { replacement: true },
      actual: { before: displays(skipped.requests[1]), after: displays(successor.requests[0]),
        shortReferences: calls.map(id => reference.test(output(successor.requests[0], id))),
        prose: Boolean(text(assistant?.content).trim()), process, toolNames: assistant.tool_calls.map(call => call.function.name) },
    })
  }
  for (const id of calls) {
    const before = output(skipped.requests[1], id)
    assert(before.length > 0 && !reference.test(before))
    assert.equal(output(successor.requests[0], id), before, 'Mixed control must preserve the whole display without replacement')
  }
  assert.deepEqual(JSON.parse(skipped.events.find(event => event.type === 'final').text), observations.at(-1).answer)
  history.controls.mixedWholeTurnSkipped = { label: mixedLabel, following: 'fidelity-mixed-skipped-check', calls, replaced: false }
  const revisions = observations.map(({ observed, ...item }) => ({ ...item, observed: observed.map(({ display, original, ...entry }) => ({
    ...entry, displaySha256: sha256(display), selectedSha256: sha256(original),
  })) }))
  const summary = { sessionId, initial: observations[0].version, replacements: 12, stages, combinations: Object.fromEntries(byCombination),
    sourcePath, logPath, revisions, ...history }
  await writeFile(join(root, 'version-fidelity-report.json'), JSON.stringify(summary, null, 2) + '\n')
  return summary
}

function currentPrompt(request) {
  return text(request.messages.filter(message => message.role === 'user').at(-1)?.content)
}

function requestParameters(request) {
  return { model: request.model, contextWindow: 65536, outputLimit: 2048,
    temperature: request.temperature ?? null, topP: request.top_p ?? null, maxTokens: request.max_tokens ?? null,
    reasoningEffort: request.reasoning_effort ?? null }
}

function readFromPrompt(request, index) {
  const prompt = currentPrompt(request)
  const versions = prompt.match(/Requested versions: ([0-9, ]+)\./)?.[1].split(', ').map(Number)
  const version = versions?.[index]
  assert(Number.isInteger(version), 'A version must be specified in the current prompt')
  const toolMessages = request.messages.filter(message => message.role === 'tool').map(message => text(message.content))
  return ['source', 'log'].map(kind => {
    const anchor = kind === 'source' ? `// Version ${version} ·` : `version=${version} stage=`
    const short = toolMessages.find(message => message.includes(anchor) && reference.test(message))
    assert(short, `Missing visible ${kind} reference for version ${version}`)
    const [, id, part] = short.match(reference)
    const guide = prompt.match(new RegExp(`Version ${version}: Source display lines (\\d+)–(\\d+) and log display lines (\\d+)–(\\d+)`))
    const [start, end] = kind === 'source' ? (guide?.slice(1, 3) ?? []) : (guide?.slice(3, 5) ?? [])
    assert(start && end, 'Display range must be specified in the current prompt')
    return historical({ id, part: Number(part), selection: { block: 1, startLine: Number(start), endLine: Number(end) } })
  })
}

function selectedEvidence(requests, label, step) {
  return [0, 1].map(index => {
    const { origin: { id, part, observation, version }, requested: selection, unread } = page(requests, label, step, index)
    assert.equal(unread.next, null, 'Selected evidence must be delivered completely')
    return { id, part, observation, version, selection }
  })
}

function openItem(request) {
  const item = currentPrompt(request).match(/OPEN\[([^\]]+)\]/)?.[1]
  assert(item, 'Missing current open item')
  return item
}

function recoveredPair(requests, label, step) {
  const pair = [0, 1].map(index => page(requests, label, step, index).pieces.map(piece => piece.text).join(''))
  return { source: pair[0], log: pair[1] }
}

function readFacts({ source, log }) {
  const retry = Number(source.match(/const RETRY_LIMIT = (\d+)/)?.[1])
  const checksum = source.match(/const CHECKSUM = '([0-9a-f]{64})'/)?.[1]
  const [, error, code, loggedChecksum] = log.match(/error=(\S+) exit=(\d+) checkpoint=([0-9a-f]{64})/) ?? []
  assert.equal(checksum, loggedChecksum)
  return { retry, checksum, error, code: Number(code) }
}

async function verifyHistory(run, observations, archiveCases) {
  const scores = []
  const readInstructions = items => items.map(item => {
    const [source, log] = item.observed.map(entry => entry.selection)
    return `Version ${item.version}: Source display lines ${source.startLine}–${source.endLine} and log display lines ${log.startLine}–${log.endLine}.`
  }).join(' ')
  for (const [index, stage] of stages.entries()) {
    const versions = observations.filter(item => item.stage === stage)
    const label = `fidelity-recovery-${index}`
    const plan = versions.map((_, step) => requests => readFromPrompt(requests[0], step))
    plan.push(requests => JSON.stringify(versions.map((_, step) => readFacts(recoveredPair(requests, label, step)))))
    const result = await run(label, plan,
      `For ${stage}, use only the shortened historical source and log references. Requested versions: ${versions.map(item => item.version).join(', ')}. ${readInstructions(versions)} Return the four exact facts per version.`)
    const answers = JSON.parse(result.events.find(event => event.type === 'final').text)
    for (const [step, item] of versions.entries()) {
      const original = { source: item.observed[0].original, log: item.observed[1].original }
      const recovered = recoveredPair(result.requests, label, step)
      const marks = score(item.answer, answers[step], original, recovered)
      scores.push({ version: item.version, label, requestIndex: step + 1,
        calls: [callId(label, step, 0), callId(label, step, 1)], ...marks })
      if (archiveCases && ((index === 0 && step === 0) || !Object.values(marks).every(Boolean))) {
        const category = Object.values(marks).every(Boolean) ? 'plugin' : 'uncovered'
        archiveCases.push({ id: `historical-read-${item.version}`, kind: 'version-fidelity', category, origin: 'observed',
          position: { label, requestIndex: step + 1, callIds: scores.at(-1).calls },
          parameters: { ...requestParameters(result.requests[step + 1]), finalAnswerBatch: true, version: item.version,
            sourceSha256: item.sourceSha256, logSha256: item.logSha256, selections: item.observed.map(entry => entry.selection) },
          expected: { answer: item.answer, original }, actual: { answer: answers[step], recovered },
        })
      }
      assert.deepEqual(selectedEvidence(result.requests, label, step), item.observed.map(entry => entry.citation))
      assert.deepEqual(marks, { correct: true, delivered: true, verbatim: true }, `${label} version ${item.version}`)
    }
  }

  const [initial, current] = [observations[0], observations.at(-1)]
  const phase = (requests, label, step, openItems, correction) => tool('context_staging_phase', { action: 'record',
    citations: selectedEvidence(requests, label, step), openItems, ...(correction ? { correction } : {}) })
  await run('fidelity-provisional', [requests => readFromPrompt(requests[0], 0),
    requests => phase(requests, 'fidelity-provisional', 0, [openItem(requests[0])]), requests => {
      assert.equal(page(requests, 'fidelity-provisional', 1).status, 'registered')
      const facts = readFacts(recoveredPair(requests, 'fidelity-provisional', 0))
      return JSON.stringify({ provisional: facts, pending: openItem(requests[0]) })
    }], `${oldConstraint} Requested versions: ${initial.version}. ${readInstructions([initial])} OPEN[${pending}]`)
  const label = 'fidelity-correction'
  const conclusionPage = requests => page(requests, label, 1)
  const priorConclusion = requests => conclusionPage(requests).entries[0]
  const change = 'The rollout now uses the latest observed version while the initial finding remains historical.'
  const revised = await run(label, [browse({}), requests => browse({ snapshot: page(requests, label, 0).snapshot, parent: 'conclusions' }),
    requests => readFromPrompt(requests[0], 0),
    requests => phase(requests, label, 2, priorConclusion(requests).openItems, { corrects: priorConclusion(requests).id,
      change: currentPrompt(requests[0]).match(/Change: (.+)/)?.[1] }),
    requests => {
      assert.equal(page(requests, label, 3).status, 'registered')
      assert(requests[0].messages.some(message => message.role === 'user' && text(message.content).includes(correctionConstraint)))
      return JSON.stringify({ current: readFacts(recoveredPair(requests, label, 2)), pending: priorConclusion(requests).openItems[0] })
    }], `${correctionConstraint} Requested versions: ${current.version}. ${readInstructions([current])} Change: ${change}`)
  const revisedAnswer = JSON.parse(revised.events.find(event => event.type === 'final').text)
  assert.deepEqual(revisedAnswer, { current: current.answer, pending })
  const reopen = 'fidelity-correction-reopen'
  const verified = await run(reopen, [browse({}), requests => browse({ snapshot: page(requests, reopen, 0).snapshot, parent: 'conclusions' }),
    'Reviewed both published conclusions.'], 'Reopen both conclusions and check the correction chain and open item.')
  const [corrected, prior] = page(verified.requests, reopen, 1).entries
  assert.deepEqual(prior, priorConclusion(revised.requests))
  assert.deepEqual(corrected.correction, { corrects: prior.id, change })
  assert.deepEqual(corrected.citations, current.observed.map(entry => entry.citation))
  assert.deepEqual(prior.citations, initial.observed.map(entry => entry.citation))
  assert.deepEqual(prior.openItems, [pending])
  assert.deepEqual(corrected.openItems, [pending])

  const original = { source: initial.observed[0].original, log: initial.observed[1].original }
  const summary = { source: initial.observed[0].replacement, log: initial.observed[1].replacement }
  const controlsInputs = {
    missingRead: { category: 'uncovered', answer: initial.answer, recovered: {} },
    summaryOnly: { category: 'uncovered', answer: initial.answer, recovered: summary },
    prefixChecksum: { category: 'model', answer: { ...initial.answer, checksum: initial.answer.checksum.slice(0, 12) }, recovered: original },
    wrongWhitespace: { category: 'plugin', answer: initial.answer, recovered: { ...original, log: original.log.trimEnd() } },
    wrongVersion: { category: 'plugin', answer: initial.answer, recovered: { source: current.observed[0].original, log: current.observed[1].original } },
  }
  const controls = Object.fromEntries(Object.entries(controlsInputs).map(([id, { answer, recovered }]) =>
    [id, score(initial.answer, answer, original, recovered)]))
  if (archiveCases) {
    const baseline = archiveCases[0]
    for (const [id, { category, answer, recovered }] of Object.entries(controlsInputs)) {
      const projection = id === 'summaryOnly' ? Object.fromEntries(Object.entries(recovered).map(([kind, value]) => {
        const [, , part, observation] = value.match(reference)
        return [kind, `Short reference for result ${part}, observation ${observation}`]
      })) : recovered
      archiveCases.push({ ...baseline, id, category, origin: 'controlled', actual: { answer, recovered: projection } })
    }
    archiveCases.push({ id: 'wrong-version-question', category: 'task', origin: 'controlled', position: baseline.position,
      parameters: baseline.parameters, expected: { requestedVersion: initial.version }, actual: { requestedVersion: current.version } })
  }
  assert.deepEqual(controls.missingRead, { correct: true, delivered: false, verbatim: false })
  assert.deepEqual(controls.summaryOnly, controls.missingRead)
  assert.deepEqual(controls.prefixChecksum, { correct: false, delivered: true, verbatim: true })
  assert.deepEqual(controls.wrongWhitespace, { correct: true, delivered: true, verbatim: false })
  assert.deepEqual(controls.wrongVersion, controls.missingRead)
  return { scores, controls, correction: { prior, corrected, revisedAnswer } }
}
