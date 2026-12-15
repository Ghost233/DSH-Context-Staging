import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

// Frozen from the #84 scorer: changes require a separately versioned policy.
export function scoreVersionFidelity(expected, answer, original, recovered = {}) {
  return {
    correct: answer?.retry === expected.retry && answer.checksum === expected.checksum &&
      answer.error === expected.error && answer.code === expected.code,
    delivered: recovered.source?.includes(`const RETRY_LIMIT = ${expected.retry}\n`) === true &&
      recovered.source.includes(expected.checksum) &&
      recovered.log?.includes(`error=${expected.error} exit=${expected.code} checkpoint=${expected.checksum}`) === true,
    verbatim: recovered.source === original.source && recovered.log === original.log,
  }
}

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const categories = new Set(['plugin', 'uncovered', 'model', 'environment', 'task', 'scoring'])
const unsafeKey = /^(?:path|file_path|cwd|root|workspace|trace|raw(?:Trace|Output|Result|Messages)?|messages|events|authorization|token|apiKey|password|secret)$/i

function safe(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    if (typeof value === 'string') assert(!/(?:^|[\s"'=(])(?:\/(?!\/)[^\s/]+|[a-z]:[\\/]|file:\/\/)|\bBearer\s+[\w.+/-]+|\b(?:api[_ -]?key|password|secret|token)\s*[:=]\s*\S/i.test(value), 'Possible absolute path or credential in archive text')
    return
  }
  if (typeof value === 'number') { assert(Number.isFinite(value), 'Non-finite value'); return }
  assert(value && typeof value === 'object', 'Expected JSON data')
  if (Array.isArray(value)) { value.forEach(safe); return }
  assert(Object.getPrototypeOf(value) === Object.prototype, 'Expected plain JSON object')
  for (const [key, item] of Object.entries(value)) {
    assert(!unsafeKey.test(key) && !['__proto__', 'constructor', 'prototype'].includes(key), `Unsafe archive field: ${key}`)
    safe(item)
  }
}

export function projectFixtureAssertion(value) {
  if (value === undefined) return { absent: true }
  if (Buffer.isBuffer(value)) return { sha256: createHash('sha256').update(value).digest('hex') }
  try {
    safe(value)
    return value
  } catch {
    try { return { sha256: hash(value) } } catch { return { sha256: hash(String(value)) } }
  }
}

async function descriptor(manifest) {
  assert(manifest && typeof manifest === 'object', 'Missing manifest')
  const { createPairedManifest } = await import('./paired-variants.js')
  const generated = createPairedManifest(manifest.seed)
  assert.equal(manifest.generatorVersion, generated.generatorVersion, 'Unsupported generator version')
  assert.equal(manifest.sha256, generated.sha256, 'Fixture material checksum mismatch')
  if (manifest.scenarios !== undefined) assert.deepEqual(manifest.scenarios, generated.scenarios, 'Fixture material mismatch')
  return { generatorVersion: generated.generatorVersion, seed: generated.seed, sha256: generated.sha256 }
}

function compare(expected, actual, path = '', differences = []) {
  if (expected && actual && typeof expected === 'object' && typeof actual === 'object' && !Array.isArray(expected) && !Array.isArray(actual)) {
    for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) compare(expected[key], actual[key], path ? `${path}.${key}` : key, differences)
  } else if (!isDeepStrictEqual(expected, actual)) {
    differences.push({ path, ...(expected === undefined ? {} : { expected }), ...(actual === undefined ? {} : { actual }) })
  }
  return differences
}

function verdict(cases) {
  const results = cases.map(item => {
    let expected = item.expected, actual = item.actual
    if (item.kind === 'version-fidelity') {
      expected = item.expected.marks ?? { correct: true, delivered: true, verbatim: true }
      actual = scoreVersionFidelity(item.expected.answer, item.actual.answer, item.expected.original, item.actual.recovered)
    } else if (item.kind === 'long-session-user-constraint') {
      // #83 originally joined user content as strings, so text blocks became [object Object].
      const { userContent, requiredConstraint } = item.parameters
      assert(Array.isArray(userContent) && typeof requiredConstraint === 'string' && requiredConstraint, 'Missing historical parser inputs')
      const text = userContent.map(block => typeof block === 'string' ? block : block.type === 'text' ? block.text : '').join('\n')
      actual = { ...actual, constraintDelivered: text.includes(requiredConstraint), scorerAccepted: userContent.join('\n').includes(requiredConstraint) }
    } else if (item.kind === 'mixed-replacement') {
      const { before, after, shortReferences } = actual
      assert(Array.isArray(before) && Array.isArray(after) && before.length > 0 && before.length === after.length, 'Invalid mixed hashes')
      assert([...before, ...after].every(value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)), 'Invalid mixed hash')
      assert(Array.isArray(shortReferences) && shortReferences.length === before.length && shortReferences.every(value => typeof value === 'boolean'), 'Invalid short references')
      actual = Object.fromEntries(Object.keys(expected).map(key => [key, key === 'replacement' ? before.every((value, i) => value !== after[i] && shortReferences[i]) : actual[key]]))
    }
    const differences = compare(expected, actual)
    return { id: item.id, origin: item.origin, category: item.category, passed: differences.length === 0, differences, ...(item.kind === 'version-fidelity' ? { marks: actual } : {}) }
  })
  return { version: 1, cases: results, passed: results.every(item => item.passed) }
}

function validate(archive) {
  assert(archive && typeof archive === 'object' && Array.isArray(archive.cases) && archive.cases.length, 'Missing cases')
  assert.deepEqual(Object.keys(archive).sort(), ['cases', 'manifest', 'versions'], 'Unexpected archive fields')
  safe({ versions: archive.versions, cases: archive.cases })
  assert.deepEqual(Object.keys(archive.versions).sort(), ['dsh', 'node', 'plugin'])
  assert(Object.values(archive.versions).every(value => typeof value === 'string' && value.length), 'Invalid versions')
  const ids = new Set()
  for (const item of archive.cases) {
    assert.deepEqual(Object.keys(item).filter(key => !['id', 'origin', 'category', 'kind', 'position', 'parameters', 'expected', 'actual'].includes(key)), [], 'Unexpected case field')
    assert(typeof item.id === 'string' && item.id && !ids.has(item.id), 'Invalid or duplicate case id'); ids.add(item.id)
    assert(['controlled', 'observed'].includes(item.origin) && categories.has(item.category), 'Invalid origin or category')
    assert(item.kind === undefined || ['checks', 'version-fidelity', 'mixed-replacement', 'long-session-user-constraint'].includes(item.kind), 'Invalid case kind')
    assert(item.position && typeof item.position.label === 'string' && Number.isInteger(item.position.requestIndex) && item.position.requestIndex >= 0 && Array.isArray(item.position.callIds) && item.position.callIds.every(id => typeof id === 'string'), 'Invalid position')
    assert.deepEqual(Object.keys(item.position).sort(), ['callIds', 'label', 'requestIndex'])
    assert(item.parameters && typeof item.parameters === 'object' && !Array.isArray(item.parameters), 'Invalid parameters')
    assert(item.expected && typeof item.expected === 'object' && item.actual && typeof item.actual === 'object', 'Missing projections')
  }
}

export async function writeFailureArchive(path, archive) {
  const material = await descriptor(archive.manifest)
  safe(material)
  const saved = { ...archive, manifest: material }
  validate(saved)
  const original = verdict(saved.cases)
  const payload = { format: 1, archive: saved, original }
  await writeFile(path, JSON.stringify({ ...payload, sha256: hash(payload) }) + '\n', { flag: 'wx', mode: 0o600 })
  return original
}

export async function replayFailureArchive(path, { seed, revision } = {}) {
  const sealed = JSON.parse(await readFile(path, 'utf8'))
  assert.deepEqual(Object.keys(sealed).sort(), ['archive', 'format', 'original', 'sha256'])
  const { sha256, ...payload } = sealed
  assert.equal(payload.format, 1, 'Unsupported archive format')
  assert.equal(sha256, hash(payload), 'Archive integrity mismatch')
  validate(payload.archive)
  const material = await descriptor(payload.archive.manifest)
  safe(material)
  assert.deepEqual(payload.archive.manifest, material, 'Unexpected manifest fields')
  if (seed !== undefined) assert.equal(material.seed, seed, 'Seed mismatch')
  const original = verdict(payload.archive.cases)
  assert.deepEqual(original, payload.original, 'Original verdict mismatch')
  if (revision === undefined) return { original }
  safe(revision)
  assert(revision && typeof revision.id === 'string' && revision.id && Array.isArray(revision.cases), 'Invalid revision')
  assert.deepEqual(Object.keys(revision).sort(), ['cases', 'id'])
  const changes = new Map()
  for (const change of revision.cases) {
    assert.deepEqual(Object.keys(change).sort(), ['expected', 'id'], 'Revision may only change expected')
    assert(typeof change.id === 'string' && !changes.has(change.id) && payload.archive.cases.some(item => item.id === change.id), 'Invalid revision case')
    assert(change.expected && typeof change.expected === 'object', 'Invalid revised expectation')
    changes.set(change.id, change.expected)
  }
  const revised = payload.archive.cases.map(item => changes.has(item.id) ? { ...item, expected: changes.get(item.id) } : item)
  return { original, revision: { id: revision.id, ...verdict(revised) } }
}

// Offline CLI: --revision reads a JSON file and never modifies the archive.
async function main() {
  const [mode, path, ...args] = process.argv.slice(2)
  assert(mode === '--replay' && path && args.length % 2 === 0, 'Usage: node test/failure-verdict-replay.js --replay <archive> [--seed <seed>] [--revision <json>]')
  const options = {}
  for (let i = 0; i < args.length; i += 2) {
    assert(['--seed', '--revision'].includes(args[i]) && args[i + 1] && !(args[i].slice(2) in options), 'Invalid replay option')
    options[args[i].slice(2)] = args[i + 1]
  }
  if (options.revision) options.revision = JSON.parse(await readFile(options.revision, 'utf8'))
  console.log(JSON.stringify(await replayFailureArchive(path, options), null, 2))
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error); process.exitCode = 1 })
}
