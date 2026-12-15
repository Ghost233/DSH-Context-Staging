import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPairedManifest, parsePairedManifest } from './paired-variants.js'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const testDir = join(repo, 'test')
const node = process.env.DSH_NODE_EXECUTABLE || process.execPath
const hash = value => createHash('sha256').update(value).digest('hex')
const suites = [
  ['T1', ['session-files.test.js'], ['--default-install']],
  ['T2', ['history-access.test.js', 'history-access-files.test.js', 'history-access-unicode.test.js'], ['--fixed-tools']],
  ['T3', ['history-access-unicode.test.js', 'session-files.test.js'], ['--shared-read-window'], ['--navigation-retirement'], ['--readback-retirement']],
  ['T4', ['session-files.test.js'], ['--cited-conclusion'], ['--paused-conclusion'], ['--nested-evidence-merge'], ['--conclusion-correction']],
  ['T5', ['session-files.test.js'], ['--host-prune-spill']],
  ['T6', ['file-recovery.test.js', 'session-files.test.js'], []],
  ['T7', ['session-daily-check.test.js', 'stats.test.js'], ['--storage-retirement']],
  ['T8', ['long-session-material.test.js'], ['--long-session-31']],
  ['T9', ['version-fidelity-material.test.js'], ['--version-fidelity-five-stages']],
]

const criteria = {
  T1: { names: ['Eligibility and preservation regression', 'Mixed-message replacement and exact recovery'], gap: 'Full interruption, parallel and retained-evidence combinations are not established by these checks.' },
  T2: { names: ['History access and long-line isolation regressions', 'Fixed tool-set host check'], gap: 'All four equivalent access approaches have not been compared under identical permissions.' },
  T3: { names: ['Long-line and bounded-read regressions', 'Parallel shared window and RSS', 'Paged navigation and directory growth', 'Readback retirement and recovery'], gap: 'Independent large-directory acceptance remains outstanding.' },
  T4: { names: ['Investigation and citation regression', 'Explicit citation', 'Paused conclusion', 'Nested merge', 'Correction'], gap: 'Not every cross-task and interruption combination is established.' },
  T5: { names: ['Host coexistence regression', 'Native spill and disabled history'], gap: 'Complete UI and all native compaction combinations remain outstanding.' },
  T6: { names: ['Recovery and storage regressions', 'Host fault and retry scenarios'], gap: 'The selected checks do not establish every crash and concurrency interleaving.' },
  T7: { names: ['Daily check and storage accounting regressions', 'Storage failure and recovery'], gap: 'Web storage display and all cleanup scenarios remain outstanding.' },
  T8: { names: ['31-turn fixture material', 'Scripted 31-turn host execution'] },
  T9: { names: ['Version fidelity fixture material', 'Scripted five-stage host execution'] },
}

export function assessOfflineCase(scenario, runs) {
  const spec = criteria[scenario]
  if (!spec) throw new Error(`Unknown scenario ${scenario}`)
  const checks = spec.names.map((name, index) => {
    const id = index ? `${scenario}-host-${index - 1}` : `${scenario}-unit`
    const run = runs.find(item => item.id === id)
    const evidence = run ? [run.stdout, ...(run.evidencePaths || [])].filter(Boolean) : []
    const passed = run?.status === 'passed' && run.exitCode === 0 && Boolean(run.stdout) && (index === 0 || run.evidencePaths?.length > 0)
    return { id, name, status: passed ? 'covered' : run?.status === 'failed' || (run?.exitCode != null && run.exitCode !== 0) ? 'failed' : 'unexecuted', evidence, ...(passed ? {} : { reason: run?.reason || (run ? 'Command or required host evidence unavailable.' : 'Command was not executed.') }) }
  })
  if (spec.gap) checks.push({ id: `${scenario}-remaining`, name: spec.gap, status: 'unexecuted', evidence: [], reason: spec.gap })
  return { coverage: checks.every(check => check.status === 'covered') ? 'complete' : 'partial', checks, realCoverage: { status: 'unexecuted', reason: 'Offline scripted execution does not establish real model behavior.' } }
}

async function execute(id, args, root) {
  const result = await new Promise(done => {
    const child = spawn(node, args, { cwd: repo, env: { ...process.env, NODE_PATH: '', TMPDIR: root, DSH_TELEMETRY_DISABLED: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })
    const out = [], err = []; let error
    child.stdout.on('data', chunk => out.push(chunk)); child.stderr.on('data', chunk => err.push(chunk))
    child.on('error', cause => { error = String(cause) })
    child.on('close', (code, signal) => done({ code, signal, error, stdout: Buffer.concat(out), stderr: Buffer.concat(err) }))
  })
  const stdout = join(root, `${id}.out`), stderr = join(root, `${id}.err`)
  await writeFile(stdout, result.stdout); await writeFile(stderr, result.stderr)
  const paths = [...result.stdout.toString().matchAll(/(?:Evidence|Equal evidence capture): (.+)/g)].map(match => match[1].trim())
  const measurements = []
  for (const line of result.stdout.toString().split('\n')) {
    try { const data = JSON.parse(line); if (data.processMeasurements || data.sharedReadWindow || data.requestBytes) measurements.push(data) } catch {}
  }
  for (const capture of paths) {
    try { measurements.push(JSON.parse(await readFile(join(capture, 'report.json'), 'utf8'))) } catch {}
  }
  return { id, measurements, command: [node, ...args], status: result.code === 0 && !result.signal && !result.error ? 'passed' : 'failed', exitCode: result.code, signal: result.signal, error: result.error ?? null, stdout, stderr, stdoutSha256: hash(result.stdout), stderrSha256: hash(result.stderr), evidencePaths: paths }
}

export async function runOffline(root, { manifest = createPairedManifest('joint-candidate-offline') } = {}) {
  manifest = parsePairedManifest(JSON.stringify(manifest))
  if (!root || !isAbsolute(root)) throw new Error('Evidence root must be an absolute path inside the worktree')
  const target = resolve(root), rel = relative(repo, target)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('Evidence root must be inside the worktree')
  const actualRepo = await realpath(repo)
  const parentRel = relative(actualRepo, await realpath(dirname(target)))
  if (parentRel.startsWith('..') || isAbsolute(parentRel)) throw new Error('Evidence root must be inside the worktree')
  await mkdir(target, { recursive: false }).catch(error => { if (error.code !== 'EEXIST') throw error })
  const actual = await realpath(target), actualRel = relative(actualRepo, actual)
  if (!actualRel || actualRel.startsWith('..') || isAbsolute(actualRel)) throw new Error('Evidence root must be inside the worktree')
  const manifestPath = join(actual, 'fixture-manifest.json')
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  const cases = []
  for (const [scenario, tests, ...flags] of suites) {
    const existing = tests.filter(name => name.endsWith('.test.js'))
    const runs = [await execute(`${scenario}-unit`, ['--test', ...existing.map(name => join(testDir, name))], actual)]
    for (const [index, flag] of flags.entries()) {
      if (!process.env.DSH_INSTALL_DIR) runs.push({ id: `${scenario}-host-${index}`, status: 'unexecuted', reason: 'DSH_INSTALL_DIR not set' })
      else runs.push(await execute(`${scenario}-host-${index}`, [join(testDir, 'session-files-acceptance.js'), ...flag], actual))
    }
    cases.push({ scenario, commandStatus: runs.some(run => run.status === 'failed') ? 'failed' : runs.some(run => run.status === 'unexecuted') ? 'partial' : 'passed', ...assessOfflineCase(scenario, runs), runs })
  }
  const replay = []
  for (const reverse of [false, true]) {
    const id = reverse ? 'replay-reverse' : 'replay-forward'
    if (!process.env.DSH_INSTALL_DIR) replay.push({ id, status: 'unexecuted', reason: 'DSH_INSTALL_DIR not set' })
    else replay.push(await execute(id, [join(testDir, 'equal-evidence-replay.js'), '--replay', manifestPath, ...(reverse ? ['--reverse'] : [])], actual))
  }
  const reproduction = await execute('T12-reproduction', ['--test', join(testDir, 'failure-verdict-replay.test.js')], actual)
  const report = { mode: 'offline-mock', status: cases.some(item => item.commandStatus === 'failed') || replay.some(item => item.status === 'failed') || reproduction.status === 'failed' ? 'failed' : cases.every(item => item.coverage === 'complete') && replay.every(item => item.status === 'passed') && reproduction.status === 'passed' ? 'passed' : 'partial', candidateRoot: repo, manifestPath, manifestSha256: manifest.sha256, cases, replay, reproduction, limitations: ['Unit and scripted host checks do not establish real-model behavior.', 'RSS and request-byte peaks are available only where produced by the host fixture; model input tokens are not measured.', 'Directory growth and full scenario coverage require inspection of recorded fixture evidence.'] }
  await writeFile(join(actual, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  return report
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = await runOffline(process.argv[2])
  console.log(JSON.stringify(report, null, 2))
  if (report.status !== 'passed') process.exitCode = 1
}
