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
const rolling = process.argv.includes('--rolling')
const long = rolling || process.argv.includes('--long')
const parallel = process.argv.includes('--parallel')
const mixedReadback = process.argv.includes('--mixed-readback')
const multi = parallel || long || mixedReadback || process.argv.includes('--multi')
const mixed = process.argv.includes('--mixed')
assert(!mixed || (!long && !process.argv.includes('--measure')), 'Use --mixed with the scripted single or multi-tool harness')
assert(!mixedReadback || (!parallel && !long && !mixed && !process.argv.includes('--measure')), 'Use --mixed-readback by itself')
const prose = 'I’ll check the temperature records before drawing a conclusion.'
const readProse = 'I’ll open the original evidence for the first temperature reading.'
const sequentialParts = new Map([[2, 1], [3, 2], [5, 1], [6, 2]])
const initialPrompt = 'Inspect the temperature data.'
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
  if (parallel) {
    const restored = structuredClone(inputs[7])
    const before = new Map([4, 6].flatMap(i => inputs[i].messages.slice(-2).map(m => [m.tool_call_id, m.content])))
    assert.equal(before.size, 4)
    for (const m of restored.messages) {
      if (m.role === 'tool' && before.has(m.tool_call_id)) m.content = before.get(m.tool_call_id)
    }
    const originalTokens = await tokens(restored)
    const shortenedTokens = await tokens(inputs[7])
    assert(shortenedTokens < originalTokens)
    console.log(JSON.stringify({ model: identity, originalTokens, shortenedTokens, savings: originalTokens - shortenedTokens }))
    return
  }
  if (long) {
    const rows = []
    const restored = new Map()
    for (const [i, request] of inputs.entries()) {
      const raw = structuredClone(request)
      for (const msg of raw.messages.filter(m => m.role === 'tool')) {
        if (!restored.has(msg.tool_call_id)) restored.set(msg.tool_call_id, msg.content)
        msg.content = restored.get(msg.tool_call_id)
      }
      const baseline = { ...raw, tools: raw.tools.filter(t => !t.function.name.startsWith('context_staging_')) }
      const baseTokens = await tokens(baseline)
      const stagedTokens = await tokens(request)
      rows.push({ i, baseTokens, stagedTokens, netSavings: baseTokens - stagedTokens })
      await writeFile(join(root, 'series.json'), JSON.stringify({ model: identity, rows }))
      console.log(JSON.stringify(rows.at(-1)))
    }
    assert.equal(restored.size, 20)
    return
  }
  const withCard = inputs[2]
  const withoutCard = structuredClone(withCard)
  for (const source of withoutCard.messages.filter(m => m.role === 'tool' && m.content.includes(cardId))) {
    source.content = original.find(m => m.tool_call_id === source.tool_call_id).content
  }
  const baseline = { ...withoutCard, tools: withoutCard.tools.filter(t => !t.function.name.startsWith('context_staging_')) }
  assert.equal(withoutCard.tools.length - baseline.tools.length, 7)
  const afterRead = inputs[4]
  const withRead = structuredClone(afterRead)
  const result = withRead.messages.find(m => m.role === 'tool' && m.content.includes(`Evidence read: ${cardId}.`))
  assert(result)
  result.content = inputs[3].messages.at(-1).content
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
    if (!long && i === 2) {
      const results = messages.filter(m => m.role === 'tool')
      if (mixed) {
        const firstDisplay = requests[1]
        const userContent = JSON.stringify([{ type: 'text', text: initialPrompt }])
        for (const request of [firstDisplay, messages]) {
          assert(request.some(m => m.role === 'user' && JSON.stringify(m.content) === userContent))
        }
        const [assistant] = firstDisplay.filter(m => m.role === 'assistant')
        assert.equal(assistant.content, prose)
        assert.deepEqual(messages.filter(m => m.role === 'assistant'), [assistant, { role: 'assistant', content: reply }])
        assert.deepEqual(results.map(m => m.tool_call_id), assistant.tool_calls.map(call => call.id))
        assert(!results.some(m => m.content.includes('02e98a7dd4b06f2c')), 'Original tool body reached the next request')
        const firstLine = firstDisplay.find(m => m.tool_call_id === assistant.tool_calls[0].id).content.split('\n')[0]
        assert.equal(results[0].content.split('\n')[0], firstLine)
      }
      cardId = results[0]?.content.match(/context_staging_read (cs-[a-f0-9-]+) 1\/\d+\]$/)?.[1]
      assert(cardId, 'Expected a durable reference at reopen')
      assert.equal(JSON.stringify(messages).split(reply).length, 2)
      assert(messages.some(m => m.tool_calls?.some(c => c.function.name === 'staging_fixture')))
      if (multi) {
        assert.equal(messages.filter(m => m.role === 'tool' && m.content.includes(cardId)).length, 2)
        assert(results[0].content.startsWith('record 0 temperature stable'))
        if (!mixedReadback) {
          assert(results[1].content.startsWith('fixture-nested-plain'))
          assert(!results[1].content.includes('record 0 temperature stable'))
        }
        assert(!JSON.stringify(messages).includes('02e98a7dd4b06f2c'))
      }
    }
    if (long && i % 2 === 0) {
      const tools = messages.filter(m => m.role === 'tool')
      assert.equal(tools.length, i)
      const archived = rolling ? Math.max(0, i - 2) : i
      assert.equal(tools.filter(m => m.content.endsWith(' 2/2]')).length, archived / 2)
      for (const [index, m] of tools.entries()) {
        assert(m.content.startsWith('record 0 temperature stable'))
        assert.equal(m.content.includes('02e98a7dd4b06f2c'), index >= archived)
        assert.equal(m.content.includes('context_staging_read cs-'), index < archived)
      }
    }
    const readPart = mixedReadback ? sequentialParts.get(i) : undefined
    const tool = readPart || (parallel && [2, 3, 5].includes(i)) ? 'context_staging_read' : long ? (i < 20 && i % 2 === 0 ? 'staging_fixture' : undefined)
      : i === 0 ? 'staging_fixture' : i === 2 ? 'context_staging_read' : undefined
    const delta = tool ? { role: 'assistant', tool_calls: [{ index: 0, id: `fixture-${i}`, type: 'function',
      function: { name: tool, arguments: JSON.stringify(tool === 'context_staging_read' ? { id: cardId, part: readPart } : {}) } }] } : { role: 'assistant', content: i === 1 ? reply : 'Done.' }
    if (multi && tool === 'staging_fixture') delta.tool_calls.push({ index: 1, id: `second-${i}`, type: 'function',
      function: { name: long || mixedReadback ? 'staging_fixture' : 'staging_plain_fixture', arguments: mixedReadback ? '{"updated":true}' : '{}' } })
    if (mixed && i === 0) delta.content = prose
    if (mixedReadback && (i === 2 || i === 5)) delta.content = readProse
    if (parallel && (i === 2 || i === 3 || i === 5)) {
      const name = i === 2 ? 'context_staging_search' : 'context_staging_read'
      delta.tool_calls = [1, 2].map((part, index) => ({ index, id: `step-${i}-${part}`, type: 'function',
        function: { name, arguments: JSON.stringify(i === 2 ? { id: cardId } : { id: cardId, part }) } }))
    }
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
    { insert: [{ id: 'staging-fixture', name: join(import.meta.dirname, 'fixture.js'), config: { phase: multi, snapshotReview: mixedReadback } }] },
    { id: 'context-staging', config: { snapshotPath: join(home, 'snapshots.sqlite'), finalAnswerTools: ['staging_fixture', 'staging_plain_fixture'],
      ...(multi && { finalAnswerBatch: true, finalAnswerKeepLatest: rolling, finalAnswerRetain: { staging_fixture: [{ block: 1, startLine: 1, endLine: 1 }] } }) } },
  ]))
  if (long) {
    for (let round = 1; round <= 10; round++) await turn(`Inspect temperature and calibration for batch ${round}.`)
    await turn('Review the ten batch conclusions.')
    assert.equal(requests.length, 21)
    console.log(JSON.stringify({ root, rounds: 10, results: 20 }))
    if (process.argv.includes('--measure')) await measure(inputs)
  } else {
    await turn(initialPrompt)
    assert.equal(requests.length, 2)
    const original = requests[1].filter(m => m.role === 'tool')
    assert.equal(original.length, multi ? 2 : 1)
    assert(original[0].content.includes('02e98a7dd4b06f2c'))
    await turn('Check the historical evidence.')
    if (mixedReadback) {
      assert.equal(requests.length, 5)
      assert.notEqual(original[0].content, original[1].content)
      await turn('Read those same results again.')
      await turn('Continue after the repeated readback.')
      assert.equal(requests.length, 9)
      const pair = (request, i) => {
        const id = `fixture-${i}`
        return [request.find(m => m.tool_calls?.some(call => call.id === id)), request.find(m => m.tool_call_id === id)]
      }
      for (const [index, i] of [2, 3].entries()) {
        const [beforeCall, beforeResult] = pair(requests[4], i)
        const [afterCall, afterResult] = pair(requests[5], i)
        const [repeatedCall, repeatedResult] = pair(requests[7], i + 3)
        const [lastCall, lastResult] = pair(requests[8], i + 3)
        assert.equal(beforeResult.content, original[index].content)
        if (i === 2) assert.equal(beforeCall.content, readProse)
        assert.deepEqual(afterCall, beforeCall)
        assert(afterResult.content.length < beforeResult.content.length, `Evidence call ${i} still carries its original body after natural stop`)
        assert.equal(afterResult.content, `[Evidence read: ${cardId}. Original omitted.]`)
        assert.equal(repeatedResult.content, original[index].content)
        assert.deepEqual(lastCall, repeatedCall)
        assert.equal(lastResult.content, afterResult.content)
      }
      console.log(JSON.stringify({ requests: requests.length, mixedReadback, exactReadback: true, reopened: 3 }))
    } else if (parallel) {
      assert.equal(requests.length, 5)
      assert.deepEqual(requests[4].slice(-2).map(m => m.content), original.map(m => m.content))
      await turn('Read those two pieces again.')
      assert.deepEqual(requests[6].slice(-2).map(m => m.content), original.map(m => m.content))
      await turn('Continue from the two answers.')
      for (const i of [5, 7]) {
        const text = JSON.stringify(requests[i])
        assert(!text.includes('02e98a7dd4b06f2c'))
        assert(requests[i].every(m => !m.tool_calls?.some(c => c.function.name === 'context_staging_search')))
        const reads = requests[i].flatMap(m => (m.tool_calls ?? []).filter(c => c.function.name === 'context_staging_read'))
        assert.equal(reads.length, i === 5 ? 2 : 4)
        for (const call of reads) {
          const response = requests[i].find(m => m.tool_call_id === call.id)
          assert(response.content.includes(cardId) || response.content === 'fixture-nested-plain')
        }
      }
      console.log(JSON.stringify({ requests: requests.length, parallel: true, exactReadback: true, reopened: 3 }))
      if (process.argv.includes('--measure')) await measure(inputs)
    } else {
      const recovered = requests[3].at(-1).content
      if (multi) {
        for (const source of original) assert(recovered.includes(source.content))
      } else assert.equal(recovered, original[0].content)
      await turn('Continue from the conclusion.')
      assert.equal(requests.length, 5)
      assert(!JSON.stringify(requests[4]).includes('02e98a7dd4b06f2c'))
      assert(JSON.stringify(requests[4]).includes(cardId))
      assert(requests[4].some(m => m.tool_calls?.some(c => c.function.name === 'context_staging_read')))
      assert(requests[4].some(m => m.role === 'tool' && m.content.includes(`Evidence read: ${cardId}.`)))
      console.log(JSON.stringify({ requests: requests.length, exactReadback: true, reopened: 2 }))
      if (process.argv.includes('--measure')) await measure(inputs, original, cardId)
    }
  }
} finally {
  server.closeAllConnections()
  server.close()
  if (mixed || mixedReadback) {
    const capture = join(root, 'requests.json')
    await writeFile(capture, JSON.stringify(requests, null, 2))
    console.log(JSON.stringify({ capture, sessionId, cardId }))
  }
}
