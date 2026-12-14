import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join, resolve, delimiter } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'

const cli = process.env.DSH_INSTALL_DIR && resolve(process.env.DSH_INSTALL_DIR, 'lib/bin.js')
const node = process.env.DSH_NODE_EXECUTABLE || process.execPath
assert(cli, 'Set DSH_INSTALL_DIR to the installed DSH package')
const bundle = resolve(import.meta.dirname, '..')
const fixturePath = resolve(import.meta.dirname, 'fixture.js')
const root = await mkdtemp(join(import.meta.dirname, '.recall-'))
const model = 'summarymodel'
const embedModel = 'embeddinggemma-2-f16'
const real = process.argv.includes('--real')
let realTarget
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const serverState = { run: null }
const readBody = async request => {
  const parts = []
  for await (const part of request) parts.push(part)
  return Buffer.concat(parts)
}
const chunk = choices => JSON.stringify({ object: 'chat.completion.chunk', id: 'recall-fixture', created: 0, model, choices })
function sendTool(response, name, args) {
  const delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'recall-call-' + Date.now(), type: 'function', function: { name, arguments: JSON.stringify(args) } }] }
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  response.write('data: ' + chunk([{ index: 0, delta, finish_reason: null }]) + '\n\n')
  response.end('data: ' + chunk([{ index: 0, delta: {}, finish_reason: 'tool_calls' }]) + '\n\ndata: [DONE]\n\n')
}
function sendDone(response) {
  const delta = { role: 'assistant', content: 'DONE' }
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  response.write('data: ' + chunk([{ index: 0, delta, finish_reason: null }]) + '\n\n')
  response.end('data: ' + chunk([{ index: 0, delta: {}, finish_reason: 'stop' }]) + '\n\ndata: [DONE]\n\n')
}

const server = createServer(async (request, response) => {
  try {
    const current = serverState.run
    if (request.url === '/v1/embeddings') {
      const body = JSON.parse((await readBody(request)).toString())
      const record = { time: Date.now(), body, behavior: current?.embedBehavior }
      current?.embeds.push(record)
      if (current?.embedBehavior === 'fail') {
        record.respondedAt = Date.now()
        response.writeHead(500, { 'Content-Type': 'application/json' }).end('{"error":"local embedding offline"}')
        return
      }
      const respond = () => {
        if (record.respondedAt) return
        record.respondedAt = Date.now()
        if (!response.writableEnded && !response.destroyed) {
          response.writeHead(200, { 'Content-Type': 'application/json' })
          response.end(JSON.stringify({ object: 'list', data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2, 0.3, 0.4] }], model: body.model }))
        }
      }
      if (current?.embedBehavior === 'slow') {
        const timer = setTimeout(respond, current.embedDelayMs ?? 900)
        current.embedTimers.push(timer)
      } else respond()
      return
    }
    assert.equal(request.method, 'POST')
    assert.equal(request.url, '/v1/chat/completions')
    const raw = await readBody(request)
    const body = JSON.parse(raw.toString())
    assert.equal(body.model, model)
    const entry = { time: Date.now(), body }
    current.chat.push(entry)
    if (current.proxyChat) {
      const upstream = await fetch('http://127.0.0.1:54841/v1/chat/completions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw, redirect: 'error', signal: AbortSignal.timeout(180000),
      })
      entry.status = upstream.status
      response.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('Content-Type') || 'text/plain' })
      const chunks = []
      for await (const chunk of upstream.body) { chunks.push(chunk); response.write(chunk) }
      const wire = Buffer.concat(chunks).toString()
      const usages = wire.split('\n').filter(line => line.startsWith('data: {')).map(line => { try { return JSON.parse(line.slice(6)).usage } catch { return null } }).filter(Boolean)
      entry.usage = usages.at(-1) ?? null
      response.end()
      return
    }
    const step = current.chat.length - 1
    if (current.mode === 'seed') {
      if (step === 0) return sendTool(response, 'staging_fixture', {})
      if (step === 1) return sendTool(response, 'context_staging_stage', { conclusion: current.seed.conclusion, task: current.seed.task })
    }
    return sendDone(response)
  } catch (error) {
    if (!response.headersSent) response.writeHead(500).end(String(error))
    else response.destroy()
  }
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const port = server.address().port
const llmBase = 'http://127.0.0.1:' + port + '/v1'

function createEnv(home) {
  const toolPath = dirname(node)
  return {
    PATH: [join(toolPath, 'bin'), toolPath, process.env.PATH ?? '/usr/bin:/bin'].join(delimiter),
    HOME: home, TMPDIR: home, DSH_HOME: home, DSH_AGENTS_HOME: home, DSH_TELEMETRY_DISABLED: '1',
    NO_PROXY: '127.0.0.1', XDG_CACHE_HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
    npm_config_store_dir: join(home, 'pnpm-store'),
  }
}

async function runProcess(command, args, options) {
  const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', text => { stdout += text })
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
  const [code, signal] = await once(child, 'close')
  return { code, signal, stdout, stderr }
}

async function writePatch(group, config) {
  const patch = [
    ...['settings', 'llm-deepseek', 'llm-deepseek-account', 'session-title-llm', 'deepseek-auth', 'web-search-deepseek', 'web-deepseek-api', 'llm-retry'].map(id => ({ id, disabled: true })),
    { id: 'tool-registry-native', disabled: false },
    { id: 'tool-registry-ptc', disabled: true },
    { id: 'agent-default-model', config: { provider: 'gmd', model } },
    { id: 'llm-pi-ai', config: { providers: { gmd: { api: 'openai-completions', baseURL: llmBase, headers: { Authorization: 'Bearer loopback-fixture' }, models: [{ id: model, contextWindow: 65536, maxTokens: 2048 }] } } } },
    { insert: [{ id: 'staging-fixture', name: fixturePath, config: {} }] },
    { id: 'context-staging', config: { snapshotPath: join(group.home, 'storages', 'context-staging', 'snapshots.sqlite'), ...config } },
  ]
  await writeFile(group.patchPath, JSON.stringify(patch, null, 2))
  group.config = config
}

async function prepareGroup(name, configFactory) {
  const dir = join(root, name)
  const home = join(dir, 'home')
  const workspace = join(dir, 'workspace')
  await mkdir(home, { recursive: true })
  await mkdir(workspace, { recursive: true })
  const env = createEnv(home)
  const install = await runProcess(node, [cli, 'plugin', '--profile', 'headless', 'add', 'link:' + bundle, '--offline', '--ignore-scripts'], { cwd: workspace, env, timeout: 30000 })
  assert.equal(install.code, 0, install.stderr || install.stdout)
  const group = { name, dir, home, cwd: realpathSync(workspace), env, patchPath: join(home, 'acceptance.yml') }
  await writePatch(group, configFactory(group))
  return group
}

async function invoke(group, prompt, sessionId) {
  const args = [cli, '--profile', 'headless', '--patch', group.patchPath, '--json']
  if (sessionId) args.push('--session-id', sessionId)
  args.push(prompt)
  return runProcess(node, args, { cwd: group.cwd, env: group.env, timeout: 60000 })
}

function parseSession(stdout) {
  const line = stdout.split('\n').find(item => item.startsWith('{"type":"session"'))
  assert(line, 'DSH did not publish a Session record: ' + stdout.slice(0, 500))
  return JSON.parse(line)
}

async function seedCard(group, conclusion, task, sessionId) {
  const run = { id: group.name + '-seed-' + Date.now(), mode: 'seed', seed: { conclusion, task }, chat: [], embeds: [], embedTimers: [], embedBehavior: 'ok' }
  serverState.run = run
  const result = await invoke(group, 'Record the settled conclusion now.', sessionId)
  assert.equal(result.code, 0, result.stderr || result.stdout)
  const session = parseSession(result.stdout)
  const messages = run.chat.at(-1)?.body.messages ?? []
  const saved = JSON.stringify(messages).match(/Saved output (cs-[a-f0-9-]+)/)
  assert(saved, 'seed did not publish a card: ' + JSON.stringify(messages).slice(-600))
  return { sessionId: session.sessionId, cardId: saved[1], run }
}

async function ask(group, sessionId, prompt, options = {}) {
  const run = {
    id: group.name + '-' + (options.name ?? 'query'), mode: 'query', chat: [], embeds: [], embedTimers: [],
    embedBehavior: options.embedBehavior ?? 'ok', embedDelayMs: options.embedDelayMs ?? 900,
    proxyChat: options.proxyChat ?? false,
  }
  serverState.run = run
  const result = await invoke(group, prompt, sessionId)
  assert.equal(result.code, 0, result.stderr || result.stdout)
  return { ...result, run, requests: run.chat.map(entry => entry.body) }
}

function sessionLog(group, sessionId) {
  const stack = [join(group.home, 'sessions')]
  while (stack.length) {
    const dir = stack.pop()
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.name === 'session.v4.jsonl.zstd' && full.includes(sessionId)) {
        return zstdDecompressSync(readFileSync(full)).toString().trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      }
    }
  }
  assert.fail('Session log not found for ' + sessionId)
}

function recallEvents(group, sessionId) {
  return sessionLog(group, sessionId).filter(event => event.type === 'user/message' && event.data?.source?.kind === 'context-staging' && event.data.source.recall)
}

const messageText = message => typeof message.content === 'string' ? message.content
  : Array.isArray(message.content) ? message.content.map(block => block.text ?? '').join('') : ''
function recallHints(requests) {
  return requests.flatMap((request, requestIndex) => (request.messages ?? [])
    .filter(message => message.role === 'user' && messageText(message).startsWith('Context Staging recall ('))
    .map(message => ({ requestIndex, text: messageText(message) })))
}

const evidence = []
function record(name, detail) {
  evidence.push({ name, ...detail })
  console.log(JSON.stringify({ scenario: name, ...detail }))
}

async function main() {
  // 1. Core trigger, clue shape, acknowledgement/PTC skipping, same-session isolation of raw evidence.
  {
    const group = await prepareGroup('core', () => ({ enabled: true, autoRecall: true }))
    const seed = await seedCard(group, '温度传感器校准记录确认基线稳定可靠。', '温度传感器校准')
    assert.equal(recallEvents(group, seed.sessionId).length, 0, 'tool continuation steps must not trigger recall')
    const first = await ask(group, seed.sessionId, '再次帮我排查温度传感器校准的问题', { name: 'first' })
    const hints = recallHints(first.requests)
    assert.equal(hints.length, 1, 'one compact hint in the first model request')
    assert(hints[0].text.includes(seed.cardId))
    assert.match(hints[0].text, /Context Staging recall \(\d+ clues?, \d+ tokens; cards only, not opened\):/)
    assert(!hints[0].text.includes('fixture-display-7c643ea1'))
    assert(!hints[0].text.includes('record 0 temperature'))
    const events1 = recallEvents(group, seed.sessionId)
    assert.equal(events1.length, 1)
    assert.equal(events1[0].data.source.recall.collapsed, true)
    assert.equal(events1[0].data.source.recall.silent, false)
    assert(events1[0].data.source.recall.count >= 1 && events1[0].data.source.recall.count <= 3)
    assert(events1[0].data.source.recall.usedTokens <= 200)
    assert(events1[0].data.source.recall.clues.some(clue => clue.id === seed.cardId))
    const calls = sessionLog(group, seed.sessionId).filter(event => event.type === 'tool/call')
    assert(!calls.some(event => event.data?.tool === 'context_staging_read' || event.data?.name === 'context_staging_read'), 'recall must not auto-open card evidence through tools')
    const ack = await ask(group, seed.sessionId, '继续', { name: 'ack' })
    assert.equal(recallEvents(group, seed.sessionId).length, 1, 'standalone short acknowledgement adds no recall')
    assert.equal(recallHints(ack.requests).length, 1, 'only the prior turn hint remains in history')
    const unrelated = await ask(group, seed.sessionId, '今天天气不错我们去公园散步喝咖啡', { name: 'unrelated' })
    assert.equal(recallEvents(group, seed.sessionId).length, 1)
    assert.equal(recallHints(unrelated.requests).length, 1)
    record('core', { sessionId: seed.sessionId, cardId: seed.cardId, recallTokens: events1[0].data.source.recall.usedTokens, recallCount: events1[0].data.source.recall.count, ackRecalls: 0, unrelatedRecalls: 0 })
    realTarget = { group, sessionId: seed.sessionId }
  }

  // 2. Default dual budget: at most 3 clues and at most 200 estimated tokens.
  {
    const group = await prepareGroup('budgets', () => ({ enabled: true, autoRecall: true }))
    let sessionId
    let cardId
    for (let index = 0; index < 5; index++) {
      const seeded = await seedCard(group, '温度传感器校准记录第' + index + '份，确认基线稳定且可重复。', '温度传感器校准', sessionId)
      sessionId = seeded.sessionId
      cardId = seeded.cardId
    }
    const result = await ask(group, sessionId, '温度传感器校准', { name: 'budget' })
    const events = recallEvents(group, sessionId)
    assert.equal(events.length, 1)
    const recall = events[0].data.source.recall
    assert(recall.count >= 1 && recall.count <= 3)
    assert(recall.count === recall.clues.length)
    assert(recall.usedTokens <= 200)
    const hints = recallHints(result.requests)
    assert.equal(hints.length, 1)
    assert(hints[0].text.includes('Context Staging recall (' + recall.count + ' clue'))
    assert(hints[0].text.includes(', ' + recall.usedTokens + ' tokens; cards only, not opened):'))
    assert(hints[0].text.includes(cardId) || recall.clues.length >= 1)
    record('budgets', { sessionId, cards: 5, recallCount: recall.count, recallTokens: recall.usedTokens, budgetClues: 3, budgetTokens: 200 })
  }

  // 3. Global/workspace switch combinations.
  {
    const group = await prepareGroup('workspace', group => ({ enabled: true, autoRecall: false, workspaceOverrides: { [group.cwd]: { autoRecall: true } } }))
    const seed = await seedCard(group, '温度传感器校准记录确认基线稳定可靠。', '温度传感器校准')
    const on = await ask(group, seed.sessionId, '温度传感器校准', { name: 'workspace-on' })
    assert.equal(recallEvents(group, seed.sessionId).length, 1)
    assert.equal(recallHints(on.requests).length, 1)
    await writePatch(group, { enabled: true, autoRecall: true, workspaceOverrides: { [group.cwd]: { autoRecall: false } } })
    const off = await ask(group, seed.sessionId, '温度传感器校准', { name: 'workspace-off' })
    assert.equal(recallEvents(group, seed.sessionId).length, 1, 'workspace override disables recall despite global default')
    assert.equal(recallHints(off.requests).length, 1, 'no new hint was injected')
    await writePatch(group, { enabled: false, autoRecall: true })
    const recallOnly = await ask(group, seed.sessionId, '温度传感器校准', { name: 'recall-only' })
    assert.equal(recallEvents(group, seed.sessionId).length, 2, 'recall works with compression disabled')
    assert.equal(recallHints(recallOnly.requests).length, 2)
    record('workspace', { sessionId: seed.sessionId, globalOffWorkspaceOn: true, globalOnWorkspaceOff: true, compressionOffRecallOn: true })
  }

  // 4. Global off switch
  {
    const group = await prepareGroup('off', () => ({ enabled: true, autoRecall: false }))
    const seed = await seedCard(group, '温度传感器校准记录确认基线稳定可靠。', '温度传感器校准')
    const result = await ask(group, seed.sessionId, '温度传感器校准', { name: 'off' })
    assert.equal(recallEvents(group, seed.sessionId).length, 0)
    assert.equal(recallHints(result.requests).length, 0)
    record('off', { sessionId: seed.sessionId, recalls: 0 })
  }

  // 5. Silent mode keeps model clues and marks the folded hint silent.
  {
    const group = await prepareGroup('silent', () => ({ enabled: true, autoRecall: true, recallSilent: true }))
    const seed = await seedCard(group, '温度传感器校准记录确认基线稳定可靠。', '温度传感器校准')
    const result = await ask(group, seed.sessionId, '温度传感器校准', { name: 'silent' })
    const events = recallEvents(group, seed.sessionId)
    assert.equal(events.length, 1)
    assert.equal(events[0].data.source.recall.silent, true)
    assert.equal(events[0].data.source.recall.collapsed, true)
    assert.equal(recallHints(result.requests).length, 1)
    record('silent', { sessionId: seed.sessionId, silent: events[0].data.source.recall.silent, collapsed: events[0].data.source.recall.collapsed })
  }

  // 6. Shared 300ms budget, partial result on timeout, late response ignored, all-timeout skip, cooldown.
  {
    const group = await prepareGroup('timeout', group => ({
      enabled: true, autoRecall: true, recallTimeoutMs: 300, recallCooldownMs: 5000, recallFailureThreshold: 2,
      embeddingBaseUrl: llmBase, embeddingModel: embedModel,
    }))
    const seed = await seedCard(group, '温度传感器校准记录确认基线稳定可靠。', '温度传感器校准')
    const partial = await ask(group, seed.sessionId, '温度传感器校准', { name: 'partial', embedBehavior: 'slow', embedDelayMs: 900 })
    const embed = partial.run.embeds[0]
    assert(embed, 'embedding query was launched')
    assert.equal(embed.body.model, embedModel)
    assert(embed.body.input[0].includes('温度传感器校准'))
    const waitMs = partial.run.chat[0].time - embed.time
    assert(waitMs >= 240 && waitMs < 850, 'partial timeout used shared 300ms budget: ' + waitMs)
    const partialEvents = recallEvents(group, seed.sessionId)
    assert.equal(partialEvents.length, 1)
    assert.equal(recallHints(partial.requests).length, 1, 'keyword clue is injected when semantic times out')
    assert(recallHints(partial.requests)[0].text.includes(seed.cardId))
    await sleep(750)
    assert(embed.respondedAt > partial.run.chat[0].time, 'late embedding response arrived after the model request')
    assert.equal(recallEvents(group, seed.sessionId).length, 1, 'late response injected no second hint')

    const none = await ask(group, seed.sessionId, '今天天气不错我们去公园散步', { name: 'none', embedBehavior: 'slow', embedDelayMs: 900 })
    const embed2 = none.run.embeds[0]
    assert(embed2, 'second embedding query attempted')
    const noneWait = none.run.chat[0].time - embed2.time
    assert(noneWait >= 240 && noneWait < 850, 'all-timeout skip used shared 300ms budget: ' + noneWait)
    assert.equal(recallEvents(group, seed.sessionId).length, 1, 'no hint when all providers yield no completed clue')
    assert.equal(recallHints(none.requests).length, 1, 'only prior turn hint remains')
    await sleep(750)

    const cooling = await ask(group, seed.sessionId, '温度传感器校准', { name: 'cooldown', embedBehavior: 'slow', embedDelayMs: 900 })
    assert.equal(cooling.run.embeds.length, 0, 'semantic provider is skipped during cooldown')
    assert.equal(recallEvents(group, seed.sessionId).length, 2, 'keyword recall still supplies a clue during cooldown')
    assert(recallHints(cooling.requests).at(-1).text.includes(seed.cardId))
    record('timeout', { sessionId: seed.sessionId, partialBudgetWaitMs: waitMs, noneBudgetWaitMs: noneWait, lateResponseAt: embed.respondedAt - embed.time, cooldownEmbedCalls: cooling.run.embeds.length })
    // Use the timeout group for the real local probes: it already has a stored
    // scripted 4-dimensional card space to verify automatic recall never resets it.
    realTarget = { group, sessionId: seed.sessionId }
  }

  if (real) {
    const listing = await fetch('http://127.0.0.1:54841/v1/models', { redirect: 'error', signal: AbortSignal.timeout(5000) })
    assert(listing.ok, 'local GMD model listing returned ' + listing.status)
    const models = await listing.json()
    assert(models.data.some(item => item.id === model && item.owned_by === 'ghostmodeldeck'), 'local GMD summarymodel route is unavailable')
    const { group, sessionId } = realTarget
    const before = recallEvents(group, sessionId).length
    const result = await ask(group, sessionId, '温度传感器校准的结果是什么？请只回复 DONE，不要调用工具。', { name: 'real', proxyChat: true })
    const events = recallEvents(group, sessionId)
    assert.equal(events.length, before + 1, 'real local model request carried a new recall hint')
    assert.equal(result.run.chat[0].status, 200, 'local GMD chat completion returned HTTP 200')
    assert(result.run.chat[0].usage, 'local GMD returned usage')
    assert(recallHints(result.requests).at(-1).text.includes('cs-'))
    record('real-local-gmd', { sessionId, model, httpStatus: result.run.chat[0].status, usage: result.run.chat[0].usage, recallCount: events.at(-1).data.source.recall.count, recallTokens: events.at(-1).data.source.recall.usedTokens })
    await writePatch(group, { enabled: true, autoRecall: true, recallTimeoutMs: 1500, embeddingBaseUrl: 'http://127.0.0.1:54841/v1', embeddingModel: embedModel })
    const embedded = await ask(group, sessionId, '温度传感器校准', { name: 'real-embedding' })
    const afterEmbed = recallEvents(group, sessionId)
    assert.equal(afterEmbed.length, events.length + 1, 'local embedding recall still injects the keyword clue')
    assert(recallHints(embedded.requests).at(-1).text.includes('cs-'))
    const storageDbPath = join(group.home, 'storages', 'context-staging', 'snapshots.sqlite')
    const localProvider = 'semantic:' + embedModel + ':http://127.0.0.1:54841/v1/embeddings'
    const healthDb = new DatabaseSync(storageDbPath)
    const health = healthDb.prepare('SELECT provider, failures, cooldown_until FROM recall_health WHERE session_id = ? AND provider = ?').all(sessionId, localProvider)
    const spaceDims = healthDb.prepare("SELECT value FROM vector_meta WHERE key = 'dims'").get()?.value
    const mappedDims = healthDb.prepare('SELECT dims FROM card_embedding_map WHERE session_id = ?').all(sessionId).map(row => Number(row.dims))
    healthDb.close()
    assert.equal(health.length, 1, 'local embedding provider health was recorded')
    assert.equal(Number(health[0].failures), 1, 'valid local 768-dimensional vector mismatched the scripted 4-dimensional automatic recall space and was recorded as a source fault')
    assert.equal(Number(health[0].cooldown_until), 0)
    assert.equal(String(spaceDims), '4', 'automatic recall did not reset the existing vector space')
    assert.deepEqual(mappedDims, [4], 'automatic recall did not schedule a rebuild of existing cards')
    record('real-local-embedding', { sessionId, model: embedModel, provider: health[0].provider, failures: Number(health[0].failures), cooldownUntil: Number(health[0].cooldown_until), automaticSpaceDims: String(spaceDims), rebuilt: false })
  }

  console.log(JSON.stringify({ mode: 'scripted isolated loopback', artifacts: root, scenarios: evidence.length, evidence }))
}

try {
  await main()
} finally {
  for (const entry of [...(serverState.run?.embedTimers ?? [])]) clearTimeout(entry)
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
}
