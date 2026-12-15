import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeLongSessionMaterial } from './long-session-31.js'
import { makeVersionFidelityMaterial } from './version-fidelity-five-stages.js'

const generatorVersion = 1
const generators = {
  'long-session-31': makeLongSessionMaterial,
  'version-fidelity-five-stages': makeVersionFidelityMaterial,
}
const sha256 = content => createHash('sha256').update(content).digest('hex')

function randomFor(seed, scenario) {
  let draw = 0
  return (min, max) => {
    const hex = sha256(JSON.stringify([generatorVersion, seed, scenario, draw++]))
    return min + (Number.parseInt(hex.slice(0, 8), 16) % (max - min + 1))
  }
}

function checksum(seed, scenarios) {
  return sha256(JSON.stringify({ generatorVersion, seed, scenarios }))
}

export function createPairedManifest(seed = null) {
  assert(seed === null || (typeof seed === 'string' && seed.length > 0), 'Expected a nonempty seed string or null for fixed material')
  const scenarios = Object.fromEntries(Object.entries(generators).map(([name, make]) => [
    name, make(seed === null ? undefined : randomFor(seed, name)),
  ]))
  return { generatorVersion, seed, scenarios, sha256: checksum(seed, scenarios) }
}

export function parsePairedManifest(json) {
  const manifest = JSON.parse(json)
  assert.equal(manifest.generatorVersion, generatorVersion, 'Unsupported fixture generator version')
  assert(manifest.seed === null || (typeof manifest.seed === 'string' && manifest.seed.length > 0), 'Invalid fixture seed')
  assert.deepEqual(Object.keys(manifest.scenarios), Object.keys(generators), 'Unexpected fixture scenarios')
  assert.equal(manifest.sha256, checksum(manifest.seed, manifest.scenarios), 'Fixture material checksum mismatch')
  return manifest
}

function verifyPrivateMaterialAbsent(content, manifest, surface) {
  const privatePaths = ['fixture-manifest.json', 'paired-arm.json', 'pair-report.json', 'version-fidelity-inputs', 'version-fidelity-report.json', 'long-session-hidden-logs']
  for (const value of [manifest.sha256, ...privatePaths]) assert(!content.includes(value), `${surface}: private fixture metadata is visible`)
  // Long seed strings can be checked directly without conflating a short seed with ordinary facts.
  if (manifest.seed?.length >= 16) {
    const escapedSeed = JSON.stringify(manifest.seed).slice(1, -1)
    assert(!content.includes(manifest.seed) && !content.includes(escapedSeed), `${surface}: seed is visible`)
  }
}

export function verifyPairedRequest(wire, manifest) {
  verifyPrivateMaterialAbsent(wire, manifest, 'model request')
}

async function fixtureFiles(directory, manifest, prefix = '') {
  const files = {}
  const entries = await readdir(join(directory, prefix), { withFileTypes: true })
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const relative = join(prefix, entry.name)
    verifyPrivateMaterialAbsent(relative, manifest, 'workspace path')
    if (entry.isDirectory()) Object.assign(files, await fixtureFiles(directory, manifest, relative))
    else {
      assert(entry.isFile(), `Unexpected fixture workspace entry ${relative}`)
      const bytes = await readFile(join(directory, relative))
      verifyPrivateMaterialAbsent(bytes.toString('utf8'), manifest, 'workspace file')
      files[relative] = sha256(bytes)
    }
  }
  return files
}

async function runArm(scenario, json) {
  const root = await mkdtemp(join(import.meta.dirname, '.acceptance-session-files-'))
  const runner = join(import.meta.dirname, 'session-files-acceptance.js')
  const child = spawn(process.execPath, [runner, `--${scenario}`, '--paired-arm', root], { stdio: ['pipe', 'inherit', 'inherit'] })
  child.stdin.on('error', error => { if (error.code !== 'EPIPE') child.kill() })
  child.stdin.end(json)
  const [code, signal] = await once(child, 'close')
  assert.equal(code, 0, `${scenario} in ${root} exited with ${code ?? signal}`)
  return JSON.parse(await readFile(join(root, 'paired-arm.json'), 'utf8'))
}

async function runPair(manifest) {
  const root = await mkdtemp(join(import.meta.dirname, '.acceptance-session-files-paired-'))
  const json = JSON.stringify(manifest)
  console.log(`Paired evidence: ${root}`)
  let pairFailed = false
  try {
    for (const scenario of Object.keys(manifest.scenarios)) {
      const scenarioRoot = join(root, scenario)
      await mkdir(scenarioRoot)
      const a = await runArm(scenario, json)
      const archive = manifest.scenarios[scenario].hiddenDir ?? 'version-fidelity-inputs'
      const snapshot = async arm => ({
        workspace: await fixtureFiles(join(arm.root, 'workspace'), manifest),
        originals: await fixtureFiles(join(arm.root, archive), manifest),
      })
      const files = await snapshot(a)
      const b = await runArm(scenario, json)
      assert.equal(a.materialSha256, manifest.sha256)
      assert.equal(b.materialSha256, manifest.sha256)
      assert(a.sessionId && b.sessionId && a.sessionId !== b.sessionId, 'Pair must use distinct sessions')
      assert.notEqual(a.root, b.root, 'Pair must use distinct run directories')
      for (const [arm, other] of [[a, b], [b, a]]) {
        const requests = (await readdir(arm.root)).filter(file => file.endsWith('.requests.json'))
        assert(requests.length, 'Paired arm has no model request evidence')
        for (const file of requests) {
          const wire = await readFile(join(arm.root, file), 'utf8')
          assert(!wire.includes(other.root), `${file}: sibling arm path is visible`)
          assert(!wire.includes(root), `${file}: pair report directory is visible`)
        }
      }
      assert.deepEqual(await snapshot(a), files, 'Second arm changed the first arm material')
      assert.deepEqual(await snapshot(b), files, 'Paired workspace or original material differs')
      await writeFile(join(scenarioRoot, 'pair-report.json'), JSON.stringify({ scenario, first: a, second: b, files }, null, 2) + '\n')
    }
  } catch (error) {
    pairFailed = true
    throw error
  } finally {
    // Preserve replay inputs even on failure, after the model-facing runs have stopped.
    try {
      await writeFile(join(root, 'fixture-manifest.json'), json + '\n', { mode: 0o600 })
    } catch (error) {
      if (!pairFailed) throw error
      console.error('Failed to archive the paired fixture manifest:', error)
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, value, ...extra] = process.argv.slice(2)
  assert(!extra.length && ((mode === '--fixed' && value === undefined) ||
    (['--seed', '--replay'].includes(mode) && value)), 'Usage: paired-variants.js --fixed | --seed <seed> | --replay <manifest>')
  const saved = mode === '--replay' ? parsePairedManifest(await readFile(value, 'utf8')) : undefined
  const manifest = createPairedManifest(saved ? saved.seed : value)
  if (saved) assert.equal(manifest.sha256, saved.sha256, 'Saved material does not match the generator and seed')
  await runPair(manifest)
}
