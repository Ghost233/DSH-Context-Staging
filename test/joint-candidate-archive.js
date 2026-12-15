import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parsePairedManifest } from './paired-variants.js'

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

async function pinnedJson(path, expected, label) {
  const bytes = await readFile(path)
  assert.equal(sha256(bytes), expected, `${label} digest differs`)
  return JSON.parse(bytes)
}

export async function loadPrimaryEvidence(root, { base, materials, model, pin }) {
  assert.match(pin ?? '', /^[a-f0-9]{64}$/, 'Provide the SHA-256 printed by the first run')
  const primary = await pinnedJson(join(root, 'primary-report.json'), pin, 'Primary report')
  assert.deepEqual({ candidate: primary.candidate, host: primary.host, mode: primary.mode }, base, 'First evidence has a different candidate or host')
  assert(primary.status === 'awaiting-second-model' && primary.pairs.length === 4, 'First model must complete both materials in both orders')
  const firstModel = primary.pairs[0].model
  assert.notEqual(firstModel, model, 'The second authorized model must differ')
  const sessions = new Set()
  for (const [index, pair] of primary.pairs.entries()) {
    const manifest = materials[Math.floor(index / 2)]
    assert(pair.model === firstModel && pair.order === (index % 2 ? 'reverse' : 'forward') && pair.label === `pair-${index + 1}` &&
      pair.fixture.sha256 === manifest.sha256 && pair.fixture.seed === manifest.seed, 'First evidence has different model, material or ordering')
    const run = join(root, pair.label)
    const saved = parsePairedManifest(await readFile(join(run, 'fixture-manifest.json'), 'utf8'))
    assert.equal(saved.sha256, manifest.sha256, 'Saved first-model material differs')
    const capture = await pinnedJson(join(run, 'capture.json'), pair.captureSha256, 'Capture')
    assert(capture.manifestSha256 === manifest.sha256 && capture.runs.length === 2 && capture.runs.every(name => /^run-[a-z0-9]{6}$/i.test(name)), 'Invalid first-model arm metadata')
    for (const [armIndex, name] of capture.runs.entries()) {
      const arm = await pinnedJson(join(run, name, 'record.json'), capture.records[armIndex], 'Record')
      assert.equal(arm.configuration.model, firstModel, 'Saved first-model configuration differs')
      if (arm.files) assert.deepEqual(arm.files, pair.fixture.fileHashes, 'Saved first-model workspace fingerprints differ')
      if (arm.sessionId) sessions.add(arm.sessionId)
    }
  }
  return { pairs: primary.pairs, sessions }
}
