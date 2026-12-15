import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { createPairedManifest } from './paired-variants.js'
import { runAutonomous } from './autonomous-cost.js'
import { readEqualCapture } from './equal-evidence-replay.js'

test('offline replay keeps the exact DSH request bytes and never calls an upstream', async () => {
  const root = await mkdtemp(join(import.meta.dirname, '.acceptance-equal-capture-'))
  const previous = process.env.DSH_INSTALL_DIR
  const bytes = '{ "model":"opencode-go/muse-ember-1.1-free", "stream":true,"stream_options":{"include_usage":true}, "messages":[] }\n'
  try {
    const install = join(root, 'fake-dsh')
    await mkdir(join(install, 'lib'), { recursive: true })
    await writeFile(join(install, 'lib', 'bin.js'), [
      "import fs from 'node:fs'",
      "const args = process.argv.slice(2)",
      "if (args[0] === 'plugin') process.exit(0)",
      "const patch = JSON.parse(fs.readFileSync(args[args.indexOf('--patch') + 1], 'utf8'))",
      "const provider = patch.find(item => item.id === 'llm-pi-ai').config.providers.gmd",
      "console.log(JSON.stringify({ type: 'session', sessionId: process.cwd() }))",
      `fetch(provider.baseURL + '/chat/completions', { method: 'POST', body: ${JSON.stringify(bytes)} }).then(async response => { if (!response.ok) throw new Error(await response.text()); await response.text(); console.log(JSON.stringify({ type: 'final', text: 'scripted', reason: { kind: 'completed' } })) }).catch(error => { console.error(error); process.exitCode = 1 })`,
    ].join('\n'))
    process.env.DSH_INSTALL_DIR = install
    const calls = []
    const result = await runAutonomous({ root, manifest: createPairedManifest(), upstream: () => assert.fail('offline replay must not call upstream'), replay: async context => {
      calls.push(context)
      return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
    } })
    assert(result.arms.every(arm => !arm.error), JSON.stringify(result.arms.map(arm => arm.error)))
    assert.equal(calls.length, 8)
    assert.equal(calls[0].turn.label, 'inspect-1')
    const requests = JSON.parse(await readFile(join(root, 'requests.json'), 'utf8'))
    assert.equal(requests.length, 8)
    for (const row of requests) {
      assert.equal(await readFile(join(root, row.path), 'utf8'), bytes)
      assert.equal(row.bodySha256, createHash('sha256').update(bytes).digest('hex'))
      assert.equal(row.request, 1)
    }
    assert.deepEqual((await readEqualCapture(root)).requests, requests)
    await writeFile(join(root, requests[0].path), JSON.stringify(JSON.parse(bytes)))
    await assert.rejects(readEqualCapture(root), /digest mismatch/)
  } finally {
    if (previous === undefined) delete process.env.DSH_INSTALL_DIR
    else process.env.DSH_INSTALL_DIR = previous
    await rm(root, { recursive: true, force: true })
  }
})
