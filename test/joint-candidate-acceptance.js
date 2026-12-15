import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { runAutonomous } from './autonomous-cost.js'
import { prepareJointTask } from './joint-candidate-material.js'
import { runOffline } from './joint-candidate-offline.js'
import { assessJointPair } from './joint-candidate-verdict.js'
import { createPairedManifest } from './paired-variants.js'
import { loadPrimaryEvidence, sha256 } from './joint-candidate-archive.js'

const repo = resolve(import.meta.dirname, '..')
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
const save = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })

function verifyCandidate(candidate) {
  assert.match(candidate ?? '', /^[a-f0-9]{40}$/, 'Provide the frozen candidate’s full Git SHA')
  assert.equal(git('rev-parse', 'HEAD'), candidate, 'Candidate SHA differs from HEAD')
  assert.equal(git('status', '--porcelain', '--untracked-files=all'), '', 'Candidate must have a clean working tree')
}

function summary(result) {
  const { trajectory, ...verdict } = result
  const findings = verdict.findings.map(({ id, ...finding }) => id ? { ...finding, id: sha256(id).slice(0, 16) } : finding)
  return { ...verdict, findings, extraRequests: trajectory.comparison?.extraRequests ?? null,
    extraSummaryRequests: trajectory.comparison?.extraSummaryRequests ?? null,
    toolPaths: trajectory.comparison?.turns.map(({ label, requestDelta, official, candidate }) => ({ label, requestDelta,
      official: official.map(call => call.name), candidate: candidate.map(call => call.name),
    })), arms: trajectory.arms.map(arm => ({
    name: arm.name, metrics: arm.metrics, requests: arm.requests, summaryRequests: arm.summaryRequests,
    firstTextMs: arm.firstTextMs, elapsedMs: arm.elapsedMs,
    turns: arm.turns.map(turn => ({ label: turn.label, correct: turn.correct, elapsedMs: turn.elapsedMs,
      firstTextMs: turn.firstTextMs, firstThinkingMs: turn.firstThinkingMs,
      firstProviderGeneratedMs: turn.firstProviderGeneratedMs, firstProviderReasoningMs: turn.firstProviderReasoningMs,
      requests: turn.requests.map(row => ({ number: row.number, kind: row.kind, tokens: row.tokens, elapsedMs: row.elapsedMs, nativeCheckpoint: row.nativeCheckpoint, tools: row.transitions.map(change => ({ id: sha256(change.id).slice(0, 16), kind: change.kind, tool: change.tool, digest: change.digest, bytes: change.bytes, exactRecovery: change.exactRecovery })) })),
    })),
  })) }
}

const [mode, candidate, seed, model, priorRoot, pin, ...extra] = process.argv.slice(2)
const offlineMode = mode === '--offline' && !model
const realMode = mode === '--real' && !priorRoot
const appendMode = mode === '--append' && priorRoot && /^[a-f0-9]{64}$/.test(pin ?? '')
assert(!extra.length && (offlineMode || ((realMode || appendMode) && seed && model && /^[\w.-]+(?:\/[\w.:-]+)+$/.test(model))),
  'Usage: joint-candidate-acceptance.js --offline <candidate-sha> [seed] | --real <candidate-sha> <seed> <primary-provider/model> | --append <candidate-sha> <seed> <comparison-provider/model> <first-evidence-dir> <primary-report-sha256>')
assert(!process.env.NODE_PATH, 'Unset NODE_PATH for the isolated candidate')
assert(process.env.DSH_INSTALL_DIR, 'Set DSH_INSTALL_DIR to the installed DSH CLI package')
verifyCandidate(candidate)
const packageInfo = JSON.parse(await readFile(join(process.env.DSH_INSTALL_DIR, 'package.json'), 'utf8'))
const host = { dsh: packageInfo.version, cliSha256: sha256(await readFile(join(process.env.DSH_INSTALL_DIR, 'lib/bin.js'))), node: process.version }
const testDir = await realpath(import.meta.dirname)
const root = appendMode ? await realpath(priorRoot) : await mkdtemp(join(testDir, '.acceptance-joint-'))
assert(root.startsWith(`${testDir}/.acceptance-joint-`) && !root.slice(testDir.length + 1).includes('/'), 'Expected a joint evidence directory in this candidate worktree')
console.log(`Joint evidence: ${root}`)
const base = { candidate, host, mode: offlineMode ? 'offline-scripted' : 'real-autonomous' }
const reportPath = join(root, 'joint-report.json')
if (offlineMode) {
  const manifest = createPairedManifest(seed ?? null)
  const offline = await runOffline(join(root, 'offline'), { manifest })
  verifyCandidate(candidate)
  const commandPassed = offline.cases.every(item => item.commandStatus === 'passed') && offline.replay.every(item => item.status === 'passed') && offline.reproduction?.status === 'passed'
  const coverageComplete = offline.cases.every(item => item.coverage === 'complete')
  const passed = commandPassed && coverageComplete
  await save(reportPath, { ...base, materialSha256: manifest.sha256, passed, commandPassed, coverageComplete, offline })
  if (!passed) process.exitCode = 1
} else {
  const materials = [createPairedManifest(), createPairedManifest(seed)]
  const { pairs, sessions } = appendMode
    ? await loadPrimaryEvidence(root, { base, materials, model, pin })
    : { pairs: [], sessions: new Set() }
  for (const manifest of materials) {
    for (const reverse of [false, true]) {
      verifyCandidate(candidate)
      const label = `pair-${pairs.length + 1}`
      const run = join(root, label)
      await mkdir(run, { mode: 0o700 })
      let prompts
      const prepareTask = async (cwd, material) => {
        const task = await prepareJointTask(cwd, material)
        const expected = Object.fromEntries(task.turns.map(({ label, prompt }) => [label, prompt]))
        if (prompts) assert.deepEqual(expected, prompts, 'Paired user prompts differ')
        prompts = expected
        return task
      }
      const { arms } = await runAutonomous({ manifest, root: run, reverse, model, prepareTask, joint: true })
      const verdict = summary(assessJointPair(arms, model, prompts))
      const priorPair = appendMode ? pairs[pairs.length - 4] : undefined
      if (priorPair && JSON.stringify(arms[0].files) !== JSON.stringify(priorPair.fixture.fileHashes)) {
        verdict.findings.push({ category: 'environment', check: 'workspace-fingerprints' })
      }
      for (const arm of arms) {
        if (!arm.sessionId || sessions.has(arm.sessionId)) verdict.findings.push({ category: 'environment', check: 'fresh-session', arm: arm.name })
        if (arm.sessionId) sessions.add(arm.sessionId)
      }
      const captureSha256 = sha256(await readFile(join(run, 'capture.json')))
      const pair = { label, model, captureSha256, order: reverse ? 'reverse' : 'forward', fixture: { generatorVersion: manifest.generatorVersion, seed: manifest.seed, sha256: manifest.sha256, fileHashes: arms[0].files },
        configuration: arms.map(arm => ({ arm: arm.name, ...arm.configuration })), snapshot: arms.find(arm => arm.name === 'candidate').turns.map(turn => ({ label: turn.label, ...turn.snapshot })),
        ...verdict, passed: verdict.findings.length === 0 }
      pairs.push(pair)
      await save(reportPath, { ...base, status: 'in-progress', passed: false, pairs })
      verifyCandidate(candidate)
    }
  }
  const findings = pairs.some(pair => pair.mixedReplacements > 0) ? [] : [{ category: 'uncovered', check: 'mixed-replacement-coverage' }]
  if (!appendMode) findings.push({ category: 'uncovered', check: 'second-authorized-model' })
  const passed = pairs.every(pair => pair.passed) && !findings.length
  const final = { ...base, status: appendMode ? 'completed' : 'awaiting-second-model', passed, findings, pairs,
    verdictScope: 'autonomous-only', equalEvidence: { status: 'separate-report-required' } }
  if (!appendMode) {
    const primary = join(root, 'primary-report.json')
    await save(primary, final)
    console.log(`Primary report SHA-256: ${sha256(await readFile(primary))}`)
  }
  await save(reportPath, final)
  if (!passed) process.exitCode = !appendMode && pairs.every(pair => pair.passed) ? 2 : 1
}
