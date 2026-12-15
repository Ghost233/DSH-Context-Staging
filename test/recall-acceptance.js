import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join, resolve, delimiter } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { createRequire } from 'node:module'

const cli = process.env.DSH_INSTALL_DIR && resolve(process.env.DSH_INSTALL_DIR, 'lib/bin.js')
const node = process.env.DSH_NODE_EXECUTABLE || process.execPath
assert(cli, 'Set DSH_INSTALL_DIR to the installed DSH package')
const currentBundle = resolve(import.meta.dirname, '..')
const bundle = process.env.RECALL_BUNDLE ? resolve(process.env.RECALL_BUNDLE) : currentBundle
const expectLegacy = process.env.RECALL_EXPECT_LEGACY === '1'
const upgradeFrom = process.env.RECALL_UPGRADE_FROM && resolve(process.env.RECALL_UPGRADE_FROM)
assert(!expectLegacy || (bundle !== currentBundle && !upgradeFrom), 'RECALL_EXPECT_LEGACY=1 requires a separate RECALL_BUNDLE without RECALL_UPGRADE_FROM')
const fixturePath = resolve(import.meta.dirname, 'fixture.js')
const root = await mkdtemp(join(import.meta.dirname, '.recall-'))
const model = 'summarymodel'
const embedModel = 'embeddinggemma-2-f16'
function legacyExtension(bundlePath) {
  if (!bundlePath) return {}
  const require = createRequire(join(bundlePath, 'package.json'))
  return { sqliteVecPath: require('sqlite-vec').getLoadablePath() }
}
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
    const step = current.chat.length - 1
    if (current.mode === 'seed') {
      if (step === 0) return sendTool(response, 'staging_fixture', {})
      if (step === 1) return sendTool(response, 'context_staging_stage', { conclusion: current.seed.conclusion, task: current.seed.task })
    }
    if (current.mode === 'read' && step === 0) return sendTool(response, 'context_staging_read', { id: current.cardId })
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

async function prepareGroup(name, configFactory, bundlePath = bundle) {
  const dir = join(root, name)
  const home = join(dir, 'home')
  const workspace = join(dir, 'workspace')
  await mkdir(home, { recursive: true })
  await mkdir(workspace, { recursive: true })
  const env = createEnv(home)
  const install = await runProcess(node, [cli, 'plugin', '--profile', 'headless', 'add', 'link:' + bundlePath, '--offline', '--ignore-scripts'], { cwd: workspace, env, timeout: 30000 })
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
    id: group.name + '-' + (options.name ?? 'query'), mode: options.cardId ? 'read' : 'query', cardId: options.cardId, chat: [], embeds: [], embedTimers: [],
    embedBehavior: options.embedBehavior ?? 'ok', embedDelayMs: options.embedDelayMs ?? 900,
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

const conclusion = "温度传感器校准记录确认基线稳定可靠。"
const query = "再次帮我排查温度传感器校准的问题"
const toolDefinitions = request => (request.tools ?? []).filter(tool => tool.function?.name?.startsWith('context_staging_'))

try {
  const historicalConfig = { enabled: true, autoRecall: true, embeddingBaseUrl: llmBase, embeddingModel: embedModel }
  const group = await prepareGroup('comparison', () => ({ ...historicalConfig, ...legacyExtension(expectLegacy ? bundle : undefined) }))
  const seed = await seedCard(group, conclusion, '温度传感器校准')
  if (!expectLegacy) assert.equal(seed.run.embeds.length, 0, 'retired settings must not trigger embeddings while staging')
  const before = recallEvents(group, seed.sessionId).length
  const result = await ask(group, seed.sessionId, query)
  const request = result.requests[0]
  const hints = recallHints([request])
  const queryIndex = (request.messages ?? []).findLastIndex(message => message.role === 'user' && messageText(message) === query)
  assert(queryIndex >= 0, 'matching user query reaches the model')
  const appended = request.messages.slice(queryIndex)
  const text = JSON.stringify(appended)
  const definitions = toolDefinitions(request)
  await writeFile(join(root, 'query-requests.json'), JSON.stringify(result.requests, null, 2))
  await writeFile(join(root, 'query-embeddings.json'), JSON.stringify(result.run.embeds, null, 2))
  assert.deepEqual(definitions, toolDefinitions(seed.run.chat[0].body), 'tool definitions stay stable after staging')
  assert(definitions.some(tool => tool.function.name === 'context_staging_read'), 'read tool is available')
  console.log(JSON.stringify({ phase: 'query', artifacts: root, sessionId: seed.sessionId, cardId: seed.cardId, seedEmbeddingCalls: seed.run.embeds.length, hints: hints.map(h => h.text), embeddingCalls: result.run.embeds.length, eventDelta: recallEvents(group, seed.sessionId).length - before, tools: definitions.map(tool => tool.function.name) }))
  if (expectLegacy) {
    assert.equal(hints.length, 1, 'baseline must demonstrate the matching automatic clue')
    assert(hints[0].text.includes(seed.cardId))
    assert(result.run.embeds.length > 0, 'baseline must demonstrate automatic embedding')
  } else {
    assert.equal(hints.length, 0, 'matching query must not inject a recall clue')
    assert.equal(recallEvents(group, seed.sessionId).length, before, 'matching query must not append recall events')
    assert.equal(result.run.embeds.length, 0, 'matching query must not call embeddings')
    assert(!text.includes(conclusion), 'matching query must not inject historical conclusion')
    assert(!text.includes('record 0 temperature'), 'matching query must not inject historical body')
  }
  const read = await ask(group, seed.sessionId, 'Read the saved evidence.', { cardId: seed.cardId })
  await writeFile(join(root, 'read-requests.json'), JSON.stringify(read.requests, null, 2))
  assert.deepEqual(toolDefinitions(read.requests[0]), definitions, 'tool definitions stay stable across requests')
  if (!expectLegacy) assert.equal(read.run.embeds.length, 0, 'explicit read must not call embeddings')
  const last = read.requests.at(-1)
  const toolMessages = (last.messages ?? []).filter(message => message.role === 'tool')
  assert(toolMessages.some(message => messageText(message).includes('record 0 temperature stable checksum 0')), 'explicit read returns the original evidence')
  console.log(JSON.stringify({ phase: 'explicit-read', artifacts: root, sessionId: seed.sessionId, cardId: seed.cardId, stableDefinitions: definitions.length, recovered: true }))
  if (upgradeFrom) {
    const old = await prepareGroup('upgrade', () => ({ ...historicalConfig, ...legacyExtension(upgradeFrom) }), upgradeFrom)
    const seeded = await seedCard(old, conclusion, '温度传感器校准')
    const legacy = await ask(old, seeded.sessionId, query)
    const oldEvents = recallEvents(old, seeded.sessionId)
    assert.equal(oldEvents.length, 1, 'legacy run persisted a recall event')
    assert.equal(recallHints(legacy.requests).length, 1)
    const install = await runProcess(node, [cli, 'plugin', '--profile', 'headless', 'add', 'link:' + bundle, '--offline', '--ignore-scripts'], { cwd: old.cwd, env: old.env, timeout: 30000 })
    assert.equal(install.code, 0, install.stderr || install.stdout)
    const reopened = await ask(old, seeded.sessionId, query)
    const newEvents = recallEvents(old, seeded.sessionId)
    assert.deepEqual(newEvents, oldEvents, 'old persisted recall is retained and no event is added')
    assert.equal(recallHints(reopened.requests).length, 1, 'only the persisted old clue remains')
    assert.equal(reopened.run.embeds.length, 0, 'reopened candidate does not embed')
    await writeFile(join(root, 'upgrade-requests.json'), JSON.stringify(reopened.requests, null, 2))
    console.log(JSON.stringify({ phase: 'upgrade', artifacts: root, sessionId: seeded.sessionId, oldEvents: oldEvents.length, newEvents: newEvents.length, embeddingCalls: reopened.run.embeds.length }))
  }
} finally {
  for (const timer of serverState.run?.embedTimers ?? []) clearTimeout(timer)
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
}
