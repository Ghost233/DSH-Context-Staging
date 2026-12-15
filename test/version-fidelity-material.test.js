import test from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeVersionFidelityMaterial, checkVersionFidelity } from './version-fidelity-five-stages.js'

test('seeded material drives the scenario-visible files and prompt', async () => {
  const low = makeVersionFidelityMaterial((min) => min)
  const high = makeVersionFidelityMaterial((min, max) => max)
  assert.notDeepEqual(low, high)
  assert.deepEqual(JSON.parse(JSON.stringify(low)), low)
  assert.equal(high.versions.length, 13)
  assert.notEqual(low.versions[0].version, high.versions[0].version)
  assert.deepEqual(makeVersionFidelityMaterial().versions.map(item => item.version), Array.from({ length: 13 }, (_, index) => index))
  assert.match(high.versions[0].source, new RegExp(`^// Version ${high.versions[0].version} ·`))
  assert.match(high.versions[0].source, /Previous audit candidate 7: pending review.[\s\S]*const RETRY_LIMIT = 101/)
  assert.match(high.versions[0].log, /candidate=7 status=pending\nerror=AUDIT_E408 exit=30/)
  assert.match(makeVersionFidelityMaterial().versions[0].source, /^\/\/ Version 0 · Baseline 🌱\nconst RETRY_LIMIT = 71\n/)
  const root = await mkdtemp(join(tmpdir(), 'fidelity-material-'))
  try {
    await assert.rejects(checkVersionFidelity({ root, cwd: root, evidenceDir: root, material: high,
      session: async (_label, _dir, _plan, _id, options) => {
        assert.ok(options.userPrompt.includes(`observe version ${high.versions[0].version}.`))
        await assert.rejects(access(join(root, 'version-fidelity-inputs')), { code: 'ENOENT' })
        assert.ok(options.userPrompt.includes(high.sourceName))
        assert.equal(await readFile(join(root, high.sourceName), 'utf8'), high.versions[0].source)
        assert.equal(await readFile(join(root, high.logName), 'utf8'), high.versions[0].log)
        throw new Error('captured first observation')
      },
    }), /captured first observation/)
    const archive = join(root, 'version-fidelity-inputs')
    assert.equal(await readFile(join(archive, '0.js'), 'utf8'), high.versions[0].source)
    assert.equal(await readFile(join(archive, '0.log'), 'utf8'), high.versions[0].log)
    await assert.rejects(access(join(archive, '1.js')), { code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('archive failure does not replace the original scenario error', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fidelity-archive-error-'))
  const original = new Error('scenario failed')
  try {
    await assert.rejects(checkVersionFidelity({ root, cwd: root, evidenceDir: root,
      session: async () => {
        await writeFile(join(root, 'version-fidelity-inputs'), 'blocks archive directory')
        throw original
      },
    }), error => error === original)
  } finally { await rm(root, { recursive: true, force: true }) }
})
