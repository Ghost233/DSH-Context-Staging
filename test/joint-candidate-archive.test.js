import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { createPairedManifest } from './paired-variants.js'
import { loadPrimaryEvidence, sha256 } from './joint-candidate-archive.js'

test('append rejects mutations to the original verdict or its captured records', async () => {
  const root = await mkdtemp(join(import.meta.dirname, '.acceptance-joint-pin-'))
  const materials = [createPairedManifest(), createPairedManifest('candidate-replay-seed')]
  const base = { candidate: 'original-sha', host: { dsh: 'test' }, mode: 'real-autonomous' }
  const model = 'authorized/original', comparison = 'authorized/comparison'
  const options = { base, materials, model: comparison }
  const save = async (path, data) => { const raw = JSON.stringify(data); await writeFile(path, raw); return sha256(raw) }
  try {
    const pairs = []
    const files = { fixture: sha256("material") }
    for (const [index, manifest] of [materials[0], materials[0], materials[1], materials[1]].entries()) {
      const label = `pair-${index + 1}`
      const directory = join(root, label)
      await mkdir(directory)
      await save(join(directory, 'fixture-manifest.json'), manifest)
      const runs = ['run-first1', 'run-last22'], records = []
      for (const name of runs) {
        await mkdir(join(directory, name))
        records.push(await save(join(directory, name, 'record.json'), { name, configuration: { model }, files, sessionId: `${label}-${name}` }))
      }
      const captureSha256 = await save(join(directory, 'capture.json'), { manifestSha256: manifest.sha256, runs, records })
      pairs.push({ model, label, order: index % 2 ? 'reverse' : 'forward', fixture: { seed: manifest.seed, sha256: manifest.sha256, fileHashes: files }, captureSha256, passed: false })
    }
    const original = { ...base, status: 'awaiting-second-model', pairs }
    const primary = join(root, 'primary-report.json')
    const pin = await save(primary, original)
    const authentic = await loadPrimaryEvidence(root, { ...options, pin })
    assert.deepEqual(authentic.pairs, pairs)
    assert.equal(authentic.sessions.size, 8)
    await save(primary, { ...original, pairs: pairs.map(pair => ({ ...pair, passed: true })) })
    await assert.rejects(loadPrimaryEvidence(root, { ...options, pin }), /primary report digest/i)
    await save(primary, original)
    const run = join(root, 'pair-1')
    const record = await save(join(run, 'run-first1', 'record.json'), { configuration: { model }, files, sessionId: 'forged' })
    await save(join(run, 'capture.json'), { manifestSha256: materials[0].sha256, runs: ['run-first1', 'run-last22'], records: [record, record] })
    await assert.rejects(loadPrimaryEvidence(root, { ...options, pin }), /capture digest/i)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
