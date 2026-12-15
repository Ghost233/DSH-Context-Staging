import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describeAutonomousTurns } from './autonomous-cost-material.js'
import { runAutonomous } from './autonomous-cost.js'
import { createEqualEvidenceModel } from './equal-evidence-model.js'
import { reportEqualEvidence } from './equal-evidence-report.js'
import { createPairedManifest, parsePairedManifest } from './paired-variants.js'

const jsonFile = async path => JSON.parse(await readFile(path, 'utf8'))

export async function readEqualCapture(root) {
  const manifest = parsePairedManifest(await readFile(join(root, 'fixture-manifest.json'), 'utf8'))
  const { manifestSha256, runs } = await jsonFile(join(root, 'capture.json'))
  assert.equal(manifestSha256, manifest.sha256, 'Capture manifest mismatch')
  assert(Array.isArray(runs) && runs.length === 2 && new Set(runs).size === 2 && runs.every(run => /^run-[a-z0-9]{6}$/i.test(run)), 'Invalid capture run directories')
  const arms = await Promise.all(runs.map(run => jsonFile(join(root, run, 'record.json'))))
  const requests = await jsonFile(join(root, 'requests.json'))
  const validTurns = new Set(describeAutonomousTurns(manifest).map(turn => turn.label))
  assert(arms.every(arm => arm.turns.every(turn => validTurns.has(turn.label) &&
    turn.requests.every((row, i) => row.number === i + 1))), 'Invalid capture turn or request numbering')
  const expected = arms.flatMap((arm, index) => arm.turns.flatMap(turn => turn.requests.map(row => ({
    arm: arm.name, turn: turn.label, request: row.number, path: join(runs[index], `${turn.label}.${row.number}.request.json`), body: row.body,
  }))))
  assert.equal(requests.length, expected.length, 'Request index is incomplete')
  for (const [index, entry] of requests.entries()) {
    const { body, ...identity } = expected[index]
    const { bodySha256, ...indexed } = entry
    assert.deepEqual(indexed, identity, 'Request index identity mismatch')
    const bytes = await readFile(join(root, identity.path))
    assert.equal(createHash('sha256').update(bytes).digest('hex'), bodySha256, 'Captured request digest mismatch')
    assert.deepEqual(JSON.parse(bytes), body, 'Captured request differs from host record')
  }
  return { arms, manifest, requests }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args[0] === '--report') {
    assert(args.length === 2 || args.length === 3, 'Usage: equal-evidence-replay.js --report <capture-dir> [usage.json]')
    const capture = await readEqualCapture(args[1])
    const usage = args[2] ? await jsonFile(args[2]) : []
    console.log(JSON.stringify(reportEqualEvidence({ ...capture, usage }), null, 2))
  } else {
    const reverse = args.at(-1) === '--reverse'
    const [mode, value, ...extra] = reverse ? args.slice(0, -1) : args
    assert(!extra.length && ((mode === '--fixed' && value === undefined) || (['--seed', '--replay'].includes(mode) && value)), 'Usage: equal-evidence-replay.js --fixed | --seed <seed> | --replay <manifest> [--reverse]')
    const manifest = mode === '--replay' ? parsePairedManifest(await readFile(value, 'utf8')) : createPairedManifest(mode === '--fixed' ? null : value)
    const { root } = await runAutonomous({ manifest, reverse, replay: createEqualEvidenceModel(manifest) })
    const capture = await readEqualCapture(root)
    const report = reportEqualEvidence(capture)
    await writeFile(join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
    if (capture.arms.some(arm => arm.error) || !report.comparison.complete) process.exitCode = 1
  }
}
