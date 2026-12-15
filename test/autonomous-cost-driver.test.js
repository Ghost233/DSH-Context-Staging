import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createPairedManifest } from './paired-variants.js'
import { runAutonomous } from './autonomous-cost.js'

test('driver pairs isolated sessions through the injected scripted upstream', async () => {
  const root = await mkdtemp(join(import.meta.dirname, '.autonomous-driver-test-'))
  const install = join(root, 'fake-dsh'), evidence = join(root, 'evidence')
  await mkdir(join(install, 'lib'), { recursive: true }); await mkdir(evidence)
  const cli = [
    "import fs from 'node:fs'",
    "const args = process.argv.slice(2)",
    "if (args[0] === 'plugin') process.exit(0)",
    "const patch = JSON.parse(fs.readFileSync(args[args.indexOf('--patch') + 1], 'utf8'))",
    "const provider = patch.find(item => item.id === 'llm-pi-ai').config.providers.gmd",
    "const session = args.includes('--session-id') ? args[args.indexOf('--session-id') + 1] : process.cwd().split('/').at(-2)",
    "console.log(JSON.stringify({ type: 'session', sessionId: session }))",
    "fetch(provider.baseURL + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: provider.models[0].id, stream: true, stream_options: { include_usage: true }, messages: [] }) }).then(async response => { await response.text(); console.log(JSON.stringify({ type: 'final', text: 'scripted', sessionId: session, reason: { kind: 'completed' } })) }).catch(error => { console.error(error); process.exitCode = 1 })",
  ].join('\n')
  await writeFile(join(install, 'lib', 'bin.js'), cli)
  const previous = process.env.DSH_INSTALL_DIR; process.env.DSH_INSTALL_DIR = install
  const seen = []
  const model = 'authorized/distinct-model'
  try {
    const result = await runAutonomous({ manifest: createPairedManifest('driver-test-seed'), root: evidence, reverse: true, model, joint: true, upstream: async (url, options) => {
      seen.push({ url, body: JSON.parse(options.body) })
      return new Response(`data: {"model":"${model}","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":2,"prompt_tokens_details":{"cached_tokens":0}}}\n\ndata: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    } })
    assert.deepEqual(result.arms.map(arm => arm.name), ['candidate', 'official'])
    assert(result.arms.every(arm => !arm.error && arm.turns.length > 1), JSON.stringify(result.arms.map(arm => arm.error)))
    assert.notEqual(result.arms[0].sessionId, result.arms[1].sessionId)
    assert.equal(seen.length, result.arms.reduce((n, arm) => n + arm.turns.length, 0))
    assert(seen.every(call => call.url === 'http://127.0.0.1:3425/v1/chat/completions' && call.body.stream_options.include_usage === true))
    assert(result.arms.every(arm => arm.turns.every(turn => turn.requests[0].usage[0].prompt_tokens === 12)))
    assert(seen.every(call => call.body.model === model))
    const requests = JSON.parse(await readFile(join(evidence, 'requests.json'), 'utf8'))
    assert.equal(requests.length, seen.length)
    assert(requests.every(request => /^[a-f0-9]{64}$/.test(request.bodySha256)))
    assert(Object.keys(result.arms[0].files ?? {}).length > 0)
    assert.deepEqual(result.arms[0].files, result.arms[1].files)
    const patch = JSON.parse(await readFile(join(result.arms[0].root, 'patch.json'), 'utf8'))
    assert.deepEqual(patch.find(item => item.id === 'context-staging').config, { enabled: true, autoStage: true, finalAnswerBatch: true, finalAnswerTools: ['read', 'grep', 'glob'], finalAnswerRetain: { read: [], grep: [], glob: [] } })
    const mismatched = join(root, 'mismatched')
    await mkdir(mismatched)
    const rejected = await runAutonomous({ manifest: createPairedManifest(), root: mismatched, model, joint: true,
      upstream: async () => new Response('data: {"model":"other/substitute","choices":[]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }),
    })
    assert(rejected.arms.every(arm => /unauthorized response model/.test(arm.error) && arm.turns.length === 1))
  } finally {
    if (previous === undefined) delete process.env.DSH_INSTALL_DIR; else process.env.DSH_INSTALL_DIR = previous
    await rm(root, { recursive: true, force: true })
  }
})

test('the relay finishes at DONE and rejects EOF or disconnect before DONE', { timeout: 20000 }, async () => {
  const root = await mkdtemp(join(import.meta.dirname, '.acceptance-autonomous-stream-test-'))
  const install = join(root, 'fake-dsh')
  const model = 'authorized/stream-model'
  const previousInstall = process.env.DSH_INSTALL_DIR
  const cli = [
    "import { request } from 'node:http'",
    "import { readFileSync } from 'node:fs'",
    "const args = process.argv.slice(2)",
    "if (args[0] === 'plugin') process.exit(0)",
    "const patch = JSON.parse(readFileSync(args[args.indexOf('--patch') + 1], 'utf8'))",
    "const provider = patch.find(item => item.id === 'llm-pi-ai').config.providers.gmd",
    "const sessionId = process.cwd()",
    "console.log(JSON.stringify({ type: 'session', sessionId }))",
    "const input = args.at(-1)",
    "const complete = () => console.log(JSON.stringify({ type: 'final', text: 'received', sessionId, reason: { kind: 'completed' } }))",
    "const call = request(provider.baseURL + '/chat/completions', { method: 'POST' }, response => {",
    "  let wire = ''",
    "  response.on('data', chunk => {",
    "    wire += chunk",
    "    if (wire.includes('data: [DONE]\\n\\n') || (input === 'disconnect' && wire.includes('prompt_tokens'))) {",
    "      response.destroy()",
    "      setTimeout(complete, 100)",
    "    }",
    "  })",
    "  response.on('end', complete)",
    "})",
    "call.on('error', error => { console.error(error); process.exitCode = 1 })",
    "call.end(JSON.stringify({ model: provider.models[0].id, stream: true, messages: [{ role: 'user', content: input }] }))",
  ].join('\n')
  const closed = []
  const upstream = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const input = JSON.parse(Buffer.concat(chunks)).messages[0].content
    response.once('close', () => closed.push(input))
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write(`data: ${JSON.stringify({ model, choices: [], usage: { prompt_tokens: 12, completion_tokens: 2 } })}\n\n`)
    if (input === 'eof') response.end()
    if (input === 'done') {
      response.write('data: [DO')
      setImmediate(() => response.write('NE]\n\n'))
    }
    // The peer never sends HTTP EOF unless the case explicitly exercises premature EOF.
  })
  try {
    await mkdir(join(install, 'lib'), { recursive: true })
    await writeFile(join(install, 'lib', 'bin.js'), cli)
    process.env.DSH_INSTALL_DIR = install
    upstream.listen(0, '127.0.0.1')
    await once(upstream, 'listening')
    for (const mode of ['done', 'eof', 'disconnect']) {
      const evidence = join(root, mode)
      await mkdir(evidence)
      const result = await runAutonomous({ manifest: createPairedManifest(), root: evidence, joint: true, model,
        prepareTask: async () => ({ files: {}, turns: [{ label: mode, prompt: mode, judge: text => text === 'received' }] }),
        upstream: (_route, options) => fetch(`http://127.0.0.1:${upstream.address().port}/stream`, { ...options,
          signal: AbortSignal.any([options.signal, AbortSignal.timeout(3000)]) }),
      })
      for (const arm of result.arms) {
        const row = arm.turns[0].requests[0]
        if (mode === 'done') {
          assert.equal(arm.error, undefined)
          assert.equal(row.error, undefined)
          assert.equal(row.completedStream, true)
          assert.deepEqual(row.models, [model])
          assert.equal(row.usage[0].prompt_tokens, 12)
          assert.equal(arm.turns[0].assessment.correct, true)
        } else {
          assert.match(arm.error, mode === 'eof' ? /Incomplete upstream stream/ : /AbortError/)
          assert.equal(row.completedStream, false)
          assert.equal(arm.turns[0].assessment.correct, null)
        }
      }
      assert.equal(closed.filter(input => input === mode).length, 2, 'Both upstream bodies must be released')
    }
  } finally {
    await new Promise(resolveClose => { upstream.close(resolveClose); upstream.closeAllConnections() })
    if (previousInstall === undefined) delete process.env.DSH_INSTALL_DIR; else process.env.DSH_INSTALL_DIR = previousInstall
    await rm(root, { recursive: true, force: true })
  }
})

test('an unavailable CLI executable is reported and leaves an unscored turn', async () => {
  const root = await mkdtemp(join(import.meta.dirname, '.autonomous-driver-test-'))
  const previousInstall = process.env.DSH_INSTALL_DIR, previousNode = process.env.DSH_NODE_EXECUTABLE
  process.env.DSH_INSTALL_DIR = root
  process.env.DSH_NODE_EXECUTABLE = join(root, 'missing-node')
  try {
    const result = await runAutonomous({ root, manifest: createPairedManifest(null), upstream: () => { throw new Error('unexpected upstream') } })
    assert.match(result.arms[0].error, /ENOENT/)
    assert.equal(result.arms[0].turns[0].assessment.correct, null)
    assert.match(result.arms[1].error, /ENOENT/)
  } finally {
    if (previousInstall === undefined) delete process.env.DSH_INSTALL_DIR; else process.env.DSH_INSTALL_DIR = previousInstall
    if (previousNode === undefined) delete process.env.DSH_NODE_EXECUTABLE; else process.env.DSH_NODE_EXECUTABLE = previousNode
    await rm(root, { recursive: true, force: true })
  }
})

test('installed DSH replaces a completed scripted native read', { skip: !process.env.DSH_INSTALL_DIR }, async () => {
  const root = await mkdtemp(join(import.meta.dirname, '.acceptance-autonomous-cost-test-'))
  const manifest = createPairedManifest(null), material = manifest.scenarios['long-session-31']
  let active, seen = new Set()
  const model = 'opencode-go/muse-ember-1.1-free'
  try {
    const result = await runAutonomous({ root, manifest, upstream: async (_url, options) => {
      const body = JSON.parse(options.body)
      const dirs = (await readdir(root)).filter(name => name.startsWith('run-'))
      const fresh = dirs.find(name => !seen.has(name))
      if (fresh) { active = fresh; seen.add(fresh) }
      const last = body.messages.at(-1)
      const current = body.messages.findLast(message => message.role === 'user' && /Review the|has expired|incident handoff/.test(JSON.stringify(message.content)))
      let call
      if (last.role === 'user' && JSON.stringify(current?.content).includes('first incident export')) call = { name: 'glob', args: { pattern: '**/*.log' } }
      if (last.role === 'tool') {
        const calls = body.messages.findLast(message => message.role === 'assistant' && message.tool_calls)?.tool_calls ?? []
        if (calls[0]?.function.name === 'glob') call = { name: 'read', args: { file_path: join(root, active, 'workspace', material.logsDir, material.logs[0].name) } }
      }
      const delta = call ? { role: 'assistant', content: null, tool_calls: [{ index: 0, id: `script-${call.name}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] } : { role: 'assistant', content: 'checked' }
      const frames = [
        { id: 'script', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason: null }] },
        { id: 'script', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }] },
      ]
      return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
    } })
    assert(result.arms.every(arm => !arm.error), JSON.stringify(result.arms.map(arm => arm.error)))
    const candidate = result.arms.find(arm => arm.name === 'candidate')
    const read = candidate.turns[0].requests.find(row => row.body.messages.some(message => message.role === 'tool' && message.tool_call_id === 'script-read'))
    const original = read?.body.messages.find(message => message.role === 'tool' && message.tool_call_id === 'script-read')?.content
    const later = candidate.turns[1].requests[0].body.messages.find(message => message.role === 'tool' && message.tool_call_id === 'script-read')?.content
    assert(String(original).includes(material.logs[0].extraction), `native read must first deliver source: ${JSON.stringify(candidate.turns[0].requests.map(row => row.body.messages.at(-1)))}`)
    assert.match(String(later), /context_staging_read cs-file-/)
    assert(!String(later).includes(material.logs[0].extraction), 'replacement must remove original display')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('the isolated CLI cannot leave a tool process running in a later arm', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(import.meta.dirname, '.acceptance-autonomous-process-test-'))
  const savedInstall = process.env.DSH_INSTALL_DIR
  const delayedWrite = "setTimeout(() => require('node:fs').writeFileSync('escaped-process', 'late'), 600)"
  const cli = [
    "import { spawn } from 'node:child_process'",
    "const args = process.argv.slice(2)",
    "if (args[0] === 'plugin') process.exit(0)",
    `spawn(process.execPath, ['-e', ${JSON.stringify(delayedWrite)}], { stdio: 'inherit' }).unref()`,
    "const sessionId = process.cwd()",
    "console.log(JSON.stringify({ type: 'session', sessionId }))",
    "console.log(JSON.stringify({ type: 'final', sessionId, text: 'UNKNOWN', reason: { kind: 'completed' } }))",
  ].join('\n')
  try {
    await mkdir(join(root, 'lib'))
    await writeFile(join(root, 'lib', 'bin.js'), cli)
    process.env.DSH_INSTALL_DIR = root
    const result = await runAutonomous({ root, manifest: createPairedManifest(), upstream: () => { throw new Error('unexpected upstream') } })
    assert(result.arms.every(arm => !arm.error))
    await new Promise(resolve => setTimeout(resolve, 750))
    for (const arm of result.arms) assert(!(await readdir(join(arm.root, 'workspace'))).includes('escaped-process'))
  } finally {
    if (savedInstall === undefined) delete process.env.DSH_INSTALL_DIR; else process.env.DSH_INSTALL_DIR = savedInstall
    await rm(root, { recursive: true, force: true })
  }
})
