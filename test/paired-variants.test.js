import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPairedManifest, parsePairedManifest, verifyPairedRequest } from './paired-variants.js'

test('paired scenario material is reproducible and varies with the seed', () => {
  const first = createPairedManifest('fixture-a')
  const replay = createPairedManifest('fixture-a')
  const other = createPairedManifest('fixture-b')
  const fixed = createPairedManifest()
  assert.deepEqual(first, replay)
  assert.deepEqual(fixed, createPairedManifest())
  assert.deepEqual(Object.keys(first.scenarios), ['long-session-31', 'version-fidelity-five-stages'])
  for (const name of Object.keys(first.scenarios)) {
    assert.notDeepEqual(first.scenarios[name], other.scenarios[name], name)
    assert.notDeepEqual(first.scenarios[name], fixed.scenarios[name], name)
  }
  assert.match(first.sha256, /^[0-9a-f]{64}$/)
  assert.notEqual(first.sha256, other.sha256)
  assert.deepEqual(parsePairedManifest(JSON.stringify(first)), first)
  assert.throws(() => parsePairedManifest(JSON.stringify({ ...first, seed: other.seed })), /checksum/)
  first.scenarios['long-session-31'] = {}
  assert.throws(() => parsePairedManifest(JSON.stringify(first)), /checksum/)
})

test('fixture request check rejects private seed, material checksum, and artifacts', () => {
  const manifest = createPairedManifest('isolated "fixture" seed')
  const wire = content => JSON.stringify({ messages: [{ role: 'user', content }] })
  assert.doesNotThrow(() => verifyPairedRequest(wire('Explain the observed version and checksum.'), manifest))
  for (const value of [manifest.sha256, 'fixture-manifest.json', 'version-fidelity-inputs', 'long-session-hidden-logs']) {
    assert.throws(() => verifyPairedRequest(wire(value), manifest), /private fixture metadata/)
  }
  assert.throws(() => verifyPairedRequest(wire(manifest.seed), manifest), /seed is visible/)
})
