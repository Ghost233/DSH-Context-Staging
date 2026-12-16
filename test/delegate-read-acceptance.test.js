import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { hostCli, isolatedEnv, model, runCommand, sha256 } from './ui-harness.js'

const toolName = 'context_staging_delegate_read'
const material = ['alpha first line', 'beta second line', 'gamma marker-9f3', 'delta fourth line'].join('\n') + '\n'
const version = sha256(material)
const delegateAnswer = JSON.stringify({ status: 'confirmed', summary: 'The marker is on line 3.',
  evidence: [{ source: 'records.txt', version, line: 3, endLine: 3, quote: 'gamma marker-9f3' }], gaps: [] })

// Isolated headless profile plus a scripted loopback provider: the main model
// and the auxiliary delegate call both hit this one server, so the request
// sequence proves what was sent. No real model or network is used.
test('delegated reading is registered, tool-less and evidence-verified only when enabled', {
  skip: !process.env.DSH_INSTALL_DIR && 'Set DSH_INSTALL_DIR to run isolated host acceptance',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cs-delegate-acceptance-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const cwd = join(root, 'workspace')
  await Promise.all([mkdir(home), mkdir(cwd)])
  await writeFile(join(cwd, 'records.txt'), material)
  const { cli, node } = hostCli()
  const env = isolatedEnv(home)
  const bundle = resolve(import.meta.dirname, '..')
  const install = await runCommand(node, [cli, 'plugin', '--profile', 'headless', 'add', `link:${bundle}`, '--offline', '--ignore-scripts'], { cwd, env, timeout: 30_000 })
  assert.equal(install.code, 0, install.stderr || install.stdout)

  let requests = []
  let steps = []
  let failure
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.url, '/v1/chat/completions')
      const buffers = []
      for await (const buffer of request) buffers.push(buffer)
      const wire = JSON.parse(Buffer.concat(buffers).toString())
      assert.equal(wire.model, model)
      const step = requests.length
      requests.push(wire)
      assert(step < steps.length, 'Unexpected extra model request')
      const planned = steps[step]
      const action = typeof planned === 'function' ? planned(wire, requests) : planned
      const text = typeof action === 'string' ? action : undefined
      const delta = text !== undefined ? { role: 'assistant', content: text }
        : { role: 'assistant', tool_calls: [{ index: 0, id: `step-${step}`, type: 'function',
          function: { name: action.name, arguments: JSON.stringify(action.args) } }] }
      const event = (content, finishReason) => 'data: ' + JSON.stringify({ object: 'chat.completion.chunk', id: `fixture-${step}`,
        created: 0, model, choices: [{ index: 0, delta: content, finish_reason: finishReason }] }) + '\n\n'
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(event(delta, null))
      response.end(event({}, text !== undefined ? 'stop' : 'tool_calls') + 'data: [DONE]\n\n')
    } catch (error) {
      failure ??= error
      response.writeHead(500).end(error.message)
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(done => server.close(done)))
  const baseURL = `http://127.0.0.1:${server.address().port}/v1`

  async function run(label, delegateRead, schedule) {
    requests = []
    steps = schedule
    failure = undefined
    const patch = join(root, `${label}.yml`)
    await writeFile(patch, JSON.stringify([
      ...['settings', 'llm-deepseek', 'llm-deepseek-account', 'session-title-llm', 'deepseek-auth', 'web-search-deepseek', 'web-deepseek-api', 'llm-retry'].map(id => ({ id, disabled: true })),
      { id: 'tool-registry-native', disabled: false },
      { id: 'tool-registry-ptc', disabled: true },
      { id: 'agent-default-model', config: { provider: 'fixture', model } },
      { id: 'llm-pi-ai', config: { providers: { fixture: { api: 'openai-completions', baseURL,
        headers: { Authorization: 'Bearer loopback-fixture' }, models: [{ id: model, contextWindow: 65536, maxTokens: 2048 }] } } } },
      { id: 'context-staging', config: { enabled: true, autoStage: true, evidenceDir: join(root, `${label}-evidence`),
        ...(delegateRead ? { delegateRead } : {}) } },
    ]))
    const result = await runCommand(node, [cli, '--profile', 'headless', '--patch', patch, '--json', 'Use the delegated reader when it is available.'], { cwd, env, timeout: 45_000 })
    if (failure) throw failure
    assert.equal(result.code, 0, result.stderr || result.stdout)
    assert.equal(requests.length, schedule.length)
    return { requests, stdout: result.stdout }
  }

  // Off by default: the main model never sees the tool.
  const off = await run('delegate-off', undefined, ['No delegation needed.'])
  const names = request => request.tools.map(tool => tool.function.name)
  assert.equal(names(off.requests[0]).includes(toolName), false)
  assert.equal(off.requests.length, 1)

  // On: one main call, one independent tool-less inference, one main answer.
  let delegateWire
  const on = await run('delegate-on', { enabled: true, provider: 'fixture', model }, [
    { name: toolName, args: { sources: ['records.txt'], task: 'Which line has the marker?' } },
    (wire, all) => {
      delegateWire = wire
      assert.equal(wire.tools, undefined, 'The auxiliary request carries no tools')
      const texts = wire.messages.map(message => typeof message.content === 'string' ? message.content
        : (message.content ?? []).map(block => block.text ?? '').join(''))
      const materialIndex = texts.findIndex(text => text.includes('MATERIAL 1'))
      const taskIndex = texts.findIndex(text => text.includes('Which line has the marker?'))
      assert.ok(materialIndex >= 0, 'The material block is sent')
      assert.ok(taskIndex > materialIndex, 'The question follows the material for prefix reuse')
      assert.ok(texts[materialIndex].includes('SOURCE: "records.txt"'))
      assert.ok(texts[materialIndex].includes(`VERSION: ${version}`))
      assert.ok(texts[materialIndex].includes('3: gamma marker-9f3'))
      const systemIndex = wire.messages.findIndex(message => message.role === 'system')
      assert.ok(systemIndex === -1 || systemIndex < materialIndex, 'The system contract precedes the material')
      assert.equal(texts.some(text => text.includes('Use the delegated reader when it is available.')), false,
        'The main conversation is not copied')
      assert.equal(all.length, 2)
      return delegateAnswer
    },
    (_wire, all) => {
      assert.equal(all.length, 3)
      const results = all[2].messages.filter(message => message.role === 'tool')
      assert.equal(results.length, 1)
      assert.equal(results[0].tool_call_id, 'step-0')
      const result = JSON.parse(results[0].content)
      assert.equal(result.status, 'confirmed')
      assert.deepEqual(result.evidence, [{ source: 'records.txt', version, line: 3, endLine: 3, quote: 'gamma marker-9f3', verified: true }])
      assert.deepEqual(result.coverage, [{ source: 'records.txt', totalBytes: Buffer.byteLength(material), includedBytes: Buffer.byteLength(material), complete: true }])
      assert.deepEqual(result.gaps, [])
      return 'DONE'
    },
  ])
  assert.equal(names(on.requests[0]).includes(toolName), true)
  assert.equal(on.requests[0].tools.length, off.requests[0].tools.length + 1)
  assert.ok(delegateWire)
  // One DSH session: the runner prints a single session identity.
  const sessions = on.stdout.split('\n').filter(line => line.startsWith('{"type":"session"'))
  assert.equal(sessions.length, 1, on.stdout)
})
