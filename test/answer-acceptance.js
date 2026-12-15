import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { join, resolve } from 'node:path'
import { hostCli, isolatedEnv, runCommand } from './ui-harness.js'

const root = await mkdtemp(join(import.meta.dirname, '.acceptance-answer-'))
const cwd = join(root, 'workspace')
const home = join(root, 'home')
await mkdir(cwd)
await mkdir(home)
const env = isolatedEnv(home)
const { cli, node } = hostCli()
const patch = join(root, 'patch.yml')
const bundle = resolve(import.meta.dirname, '..')
const model = 'isolated-answer'
const reply = 'The verified temperature is stable. Calibration remains unverified.'
const requests = []
const inputs = []
let sessionId, cardId, failure
async function run(...args) {
  const r = await runCommand(node, [cli, ...args], { cwd, env })
  if (failure) throw failure
  assert.equal(r.code, 0, r.stderr)
  return r.stdout
}
async function turn(prompt) {
  const log = await run('--profile', 'headless', '--patch', patch, '--json', ...(sessionId ? ['--session-id', sessionId] : []), prompt)
  const session = JSON.parse(log.split('\n').find(line => line.startsWith('{"type":"session"')))
  sessionId ??= session.sessionId
  assert.equal(session.sessionId, sessionId)
}
// Hold the answer and all unrelated messages fixed. Reprice the whole request,
// including tool definitions, using only the local model's reported input usage.
async function measure(inputs, original, cardId) {
  const base = 'http://127.0.0.1:54841/v1'
  const options = () => ({ redirect: 'error', signal: AbortSignal.timeout(120000) })
  const models = await fetch(`${base}/models`, options())
  assert(models.ok)
  assert((await models.json()).data.some(m => m.source === 'native' && m.owned_by === 'ghostmodeldeck' && m.id === 'summarymodel'))
  let identity
  async function tokens(request) {
    const response = await fetch(`${base}/chat/completions`, {
      ...options(), method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...request, model: 'summarymodel', stream: false, stream_options: undefined,
        temperature: 0, max_completion_tokens: 1 }),
    })
    assert(response.ok, `Local model returned HTTP ${response.status}`)
    const { model, usage } = await response.json()
    assert(model && Number.isSafeInteger(usage?.prompt_tokens) && usage.prompt_tokens > 0)
    identity ??= model
    assert.equal(model, identity)
    return usage.prompt_tokens
  }
  const withCard = inputs[2]
  const withoutCard = structuredClone(withCard)
  const source = withoutCard.messages.find(m => m.role === 'tool' && m.content.startsWith(`Context staging card ${cardId}`))
  source.content = original
  const baseline = { ...withoutCard, tools: withoutCard.tools.filter(t => !t.function.name.startsWith('context_staging_')) }
  assert.equal(withoutCard.tools.length - baseline.tools.length, 7)
  const afterRead = inputs[4]
  const withRead = structuredClone(afterRead)
  const i = withRead.messages.findIndex(m => m.role === 'user' && JSON.stringify(m.content).includes(`Evidence read: ${cardId}.`))
  assert(i >= 0)
  withRead.messages.splice(i, 1, ...inputs[3].messages.slice(-2))
  const baseTokens = await tokens(baseline)
  const rawTokens = await tokens(withoutCard)
  const stagedTokens = await tokens(withCard)
  const retainedTokens = await tokens(withRead)
  const retiredTokens = await tokens(afterRead)
  console.log(JSON.stringify({ model: identity, baseTokens, rawTokens, stagedTokens, retainedTokens, retiredTokens,
    toolOverhead: rawTokens - baseTokens, resultSavings: rawTokens - stagedTokens, netSavings: baseTokens - stagedTokens,
    readbackSavings: retainedTokens - retiredTokens }))
}

const server = createServer(async (req, res) => {
  try {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const input = JSON.parse(Buffer.concat(chunks))
    inputs.push(input)
    const { messages } = input
    const i = requests.length
    requests.push(messages)
    if (i === 2) {
      const card = messages.flatMap(m => m.role === 'tool' ? [{ text: m.content }] : []).find(b => b.text?.startsWith('Context staging card '))
      cardId = card?.text.split('\n')[0].split(' ').at(-1)
      assert(cardId, 'Expected a durable reference at reopen')
      assert.equal(JSON.stringify(messages).split(reply).length, 2)
      assert(messages.some(m => m.tool_calls?.some(c => c.function.name === 'staging_fixture')))
    }
    const tool = i === 0 ? 'staging_fixture' : i === 2 ? 'context_staging_read' : undefined
    const delta = tool ? { role: 'assistant', tool_calls: [{ index: 0, id: `fixture-${i}`, type: 'function',
      function: { name: tool, arguments: JSON.stringify(i ? { id: cardId } : {}) } }] } : { role: 'assistant', content: i === 1 ? reply : 'Done.' }
    const chunk = (delta, finish_reason) => 'data: ' + JSON.stringify({ id: `request-${i}`, object: 'chat.completion.chunk', model,
      created: 0, choices: [{ index: 0, delta, finish_reason }] }) + '\n\n'
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(chunk(delta, null) + chunk({}, tool ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n')
  } catch (error) { failure = error; res.writeHead(500).end('stopped') }
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  await run('plugin', '--profile', 'headless', 'add', 'link:' + bundle, '--offline', '--ignore-scripts')
  const baseURL = `http://127.0.0.1:${server.address().port}/v1`
  await writeFile(patch, JSON.stringify([
    ...['settings', 'llm-deepseek', 'llm-deepseek-account', 'session-title-llm', 'deepseek-auth', 'web-search-deepseek', 'web-deepseek-api', 'llm-retry', 'tool-registry-ptc'].map(id => ({ id, disabled: true })),
    { id: 'tool-registry-native', disabled: false },
    { id: 'agent-default-model', config: { provider: 'local', model } },
    { id: 'llm-pi-ai', config: { providers: { local: { api: 'openai-completions', baseURL, headers: { Authorization: 'Bearer isolated' }, models: [{ id: model, contextWindow: 65536, maxTokens: 512 }] } } } },
    { insert: [{ id: 'staging-fixture', name: join(import.meta.dirname, 'fixture.js'), config: {} }] },
    { id: 'context-staging', config: { snapshotPath: join(home, 'snapshots.sqlite'), finalAnswerTools: ['staging_fixture'] } },
  ]))
  await turn('Inspect the temperature data.')
  assert.equal(requests.length, 2)
  const original = requests[1].at(-1).content
  assert(original.includes('02e98a7dd4b06f2c'))
  await turn('Check the historical evidence.')
  assert.equal(requests[3].at(-1).content, original)
  await turn('Continue from the conclusion.')
  assert.equal(requests.length, 5)
  assert(!JSON.stringify(requests[4]).includes('02e98a7dd4b06f2c'))
  assert(JSON.stringify(requests[4]).includes(cardId))
  assert(requests[4].every(m => !m.tool_calls?.some(c => c.function.name === 'context_staging_read')))
  console.log(JSON.stringify({ requests: requests.length, exactReadback: true, reopened: 2 }))
  if (process.argv.includes('--measure')) await measure(inputs, original, cardId)
} finally { server.closeAllConnections(); server.close() }
