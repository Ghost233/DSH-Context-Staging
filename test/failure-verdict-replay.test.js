import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createPairedManifest } from './paired-variants.js'
import { projectFixtureAssertion, replayFailureArchive, writeFailureArchive } from './failure-verdict-replay.js'

const seed = 't10-private-fixture-alpha'
const { generatorVersion, sha256 } = createPairedManifest(seed)
const archive = {
  manifest: { generatorVersion, seed, sha256 },
  versions: { dsh: '0.3.0-rc.2', node: '24.22.3', plugin: '0.1.0' },
  cases: [{
    id: 'dual-failure', origin: 'controlled', category: 'environment',
    position: { label: 'fixture-failed', requestIndex: 0, callIds: [] },
    parameters: { model: 'fixture' },
    expected: { processCode: 0, archiveComplete: true },
    actual: { processCode: 1, archiveComplete: false },
  }],
}

test('offline replay checks the original seed and retains both independent failures', async t => {
  const dir = await mkdtemp(join(import.meta.dirname, '.acceptance-failure-unit-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'failure.json')
  await assert.rejects(replayFailureArchive(file), { code: 'ENOENT' })
  await writeFailureArchive(file, archive)
  const saved = await readFile(file, 'utf8')
  const { original } = await replayFailureArchive(file, { seed })
  assert.equal(original.cases[0].category, 'environment')
  assert.equal(original.cases[0].passed, false)
  assert.equal(original.cases[0].differences.length, 2)
  await assert.rejects(replayFailureArchive(file, { seed: 'substitute-seed' }), /seed/i)
  await assert.rejects(writeFailureArchive(file, archive), { code: 'EEXIST' })
  assert.equal(await readFile(file, 'utf8'), saved)
  for (const note of ['see /Users/example/private-document for details', 'failure at C:\\Users\\example\\file.txt',
    'service said Bearer synthetic-example', 'file at /secret']) {
    const payload = { ...archive, cases: [{ ...archive.cases[0], parameters: { note } }] }
    await assert.rejects(writeFailureArchive(join(dir, 'sensitive.json'), payload), /path or credential/i)
  }
  assert.deepEqual(projectFixtureAssertion({ source: '// Version 3\nconst RETRY_LIMIT = 7', values: ['a/b', 88] }),
    { source: '// Version 3\nconst RETRY_LIMIT = 7', values: ['a/b', 88] })
  assert.match(projectFixtureAssertion({ source: 'fixture read /secret' }).sha256, /^[0-9a-f]{64}$/)
  await writeFile(file, saved.replace('fixture-failed', 'fixture-edited'))
  await assert.rejects(replayFailureArchive(file), /checksum|integrity/i)
})

test('replay without the original work directory preserves all six attributions and exact fidelity marks', async t => {
  const dir = await mkdtemp(join(import.meta.dirname, '.acceptance-failure-detached-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const files = ['failure-verdict-replay.js', 'paired-variants.js', 'long-session-31.js', 'version-fidelity-five-stages.js',
    'failure-verdict-five-stages.json', 'failure-verdict-long-session.json']
  await Promise.all(files.map(file => copyFile(join(import.meta.dirname, file), join(dir, file))))
  const exec = (...args) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, ['failure-verdict-replay.js', '--replay', ...args],
      { cwd: dir, env: {}, encoding: 'utf8' })
    assert.equal(status, 0, stderr)
    return JSON.parse(stdout)
  }
  const seededFile = 'failure-verdict-five-stages.json'
  const historicFile = 'failure-verdict-long-session.json'
  const seeded = exec(seededFile, '--seed', seed).original
  const historical = exec(historicFile).original
  const found = new Map([...seeded.cases, ...historical.cases].map(item => [item.id, item]))
  assert.deepEqual(new Set([...found.values()].map(item => item.category)),
    new Set(['plugin', 'uncovered', 'model', 'environment', 'task', 'scoring']))
  assert.equal(found.get('mixed-whole-turn-skipped').origin, 'controlled')
  assert.deepEqual(found.get('mixed-whole-turn-skipped').differences, [{ path: 'replacement', expected: true, actual: false }])
  assert.deepEqual(found.get('missingRead').marks, { correct: true, delivered: false, verbatim: false })
  assert.deepEqual(found.get('wrongVersion').marks, { correct: true, delivered: false, verbatim: false })
  assert.deepEqual(found.get('prefixChecksum').marks, { correct: false, delivered: true, verbatim: true })
  assert.equal(found.get('native-bash-seatbelt').origin, 'observed')
  assert.equal(found.get('text-block-parser').origin, 'observed')
  assert.equal(found.get('text-block-parser').passed, false)
  assert.deepEqual(found.get('text-block-parser').differences.find(item => item.path === 'scorerAccepted'),
    { path: 'scorerAccepted', expected: true, actual: false })
  const raw = await readFile(join(dir, seededFile), 'utf8')
  const archived = JSON.parse(raw).archive.cases.find(item => item.id === 'missingRead')
  const revision = { id: 'task-answer-only-v2', cases: [{ id: archived.id,
    expected: { ...archived.expected, marks: { correct: true, delivered: false, verbatim: false } } }] }
  await writeFile(join(dir, 'revision.json'), JSON.stringify(revision))
  const rejudged = exec(seededFile, '--seed', seed, '--revision', 'revision.json')
  assert.deepEqual(rejudged.original, seeded)
  assert.equal(rejudged.revision.cases.find(item => item.id === archived.id).passed, true)
  assert.deepEqual(rejudged.revision.cases.find(item => item.id === archived.id).marks, found.get(archived.id).marks)
  assert.equal(await readFile(join(dir, seededFile), 'utf8'), raw)
  for (const file of [seededFile, historicFile]) {
    assert.doesNotMatch(await readFile(join(dir, file), 'utf8'), /\/(?:Volumes|Users|private|Applications|tmp)\/|Bearer|Authorization|apiKey/i)
  }
})

test('a modified original display or only one short reference does not prove replacement', async t => {
  const dir = await mkdtemp(join(import.meta.dirname, '.acceptance-failure-mixed-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'mixed.json')
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(char => char.repeat(64))
  const base = { ...archive.cases[0], category: 'plugin', kind: 'mixed-replacement', expected: { replacement: true } }
  const cases = [
    { ...base, id: 'changed-original', actual: { before: [a, b], after: [c, d], shortReferences: [false, false] } },
    { ...base, id: 'partial', actual: { before: [a, b], after: [c, b], shortReferences: [true, false] } },
    { ...base, id: 'complete', actual: { before: [a, b], after: [c, d], shortReferences: [true, true] } },
  ]
  await writeFailureArchive(file, { ...archive, cases })
  assert.deepEqual((await replayFailureArchive(file)).original.cases.map(item => item.passed), [false, false, true])
})
