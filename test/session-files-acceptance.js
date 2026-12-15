import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { delimiter, dirname, join, resolve } from 'node:path'

assert(process.env.DSH_INSTALL_DIR, 'Set DSH_INSTALL_DIR to the installed DSH CLI package')
const cli = resolve(process.env.DSH_INSTALL_DIR, 'lib/bin.js')
const node = process.env.DSH_NODE_EXECUTABLE || process.execPath
const bundle = resolve(import.meta.dirname, '..')
const root = await mkdtemp(join(import.meta.dirname, '.acceptance-session-files-'))
const home = join(root, 'home')
const cwd = join(root, 'workspace')
await mkdir(home)
await mkdir(cwd)
console.log(`Evidence: ${root}`)
const input = join(cwd, 'records.txt')
const marker = '历史展示-17a8-🌱'
const material = Array.from({ length: 96 }, (_, i) => `record ${i.toString().padStart(2, '0')} humidity ${i * 67}${i === 57 ? ` ${marker}` : ''}`).join('\r\n') + '\r\n'
await writeFile(input, material)
const legacy = join(home, 'old-snapshot.sqlite')
const sentinel = 'isolated legacy bytes\n'
await writeFile(legacy, sentinel)
const legacyStat = await readFile(legacy)
const evidenceDir = join(home, 'session-files')
const unavailableDir = join(home, 'blocked-evidence')
await writeFile(unavailableDir, 'This path cannot contain evidence files.\n')
const sha256 = value => createHash('sha256').update(value).digest('hex')
const env = {
  PATH: [dirname(node), process.env.PATH || '/usr/bin:/bin'].join(delimiter),
  HOME: home, TMPDIR: home, DSH_HOME: home, DSH_AGENTS_HOME: home, DSH_TELEMETRY_DISABLED: '1',
  NO_PROXY: '127.0.0.1', XDG_CACHE_HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
  npm_config_store_dir: join(home, 'pnpm-store'),
}

let run
const server = createServer(async (request, response) => {
  try {
    assert.equal(request.url, '/v1/chat/completions')
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    const step = run.requests.push(body) - 1
    const action = run.plan[step]
    assert(action, `Unexpected model request ${run.label}/${step}`)
    const delta = typeof action === 'string' ? { role: 'assistant', content: action } : {
      role: 'assistant', content: 'I will inspect the evidence.', tool_calls: [{ index: 0, id: `${run.label}-${step}`,
        type: 'function', function: { name: action.name, arguments: JSON.stringify(action.args) } }],
    }
    const send = (delta, finish_reason) => `data: ${JSON.stringify({ object: 'chat.completion.chunk',
      id: `${run.label}-${step}`, created: 0, model: 'fixture', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.write(send(delta, null))
    response.end(send({}, typeof action === 'string' ? 'stop' : 'tool_calls') + 'data: [DONE]\n\n')
  } catch (error) { response.writeHead(500).end(String(error)) }
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')

async function command(label, args) {
  const child = spawn(node, [cli, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 45000 })
  let stdout = '', stderr = ''
  child.stdout.setEncoding('utf8').on('data', text => { stdout += text })
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
  const [code, signal] = await once(child, 'close')
  await writeFile(join(root, `${label}.out`), stdout)
  await writeFile(join(root, `${label}.err`), stderr)
  await writeFile(join(root, `${label}.process.json`), JSON.stringify({ pid: child.pid, code, signal }))
  assert.equal(code, 0, stderr || stdout)
  return stdout
}

async function session(label, dir, plan, sessionId, config = {}) {
  const patch = join(root, `${label}.json`)
  const disabled = ['settings', 'llm-deepseek', 'llm-deepseek-account', 'session-title-llm', 'deepseek-auth',
    'web-search-deepseek', 'web-deepseek-api', 'llm-retry', 'tool-registry-ptc']
  await writeFile(patch, JSON.stringify([
    ...disabled.map(id => ({ id, disabled: true })),
    { id: 'tool-registry-native', disabled: false },
    { id: 'agent-default-model', config: { provider: 'gmd', model: 'fixture' } },
    { id: 'llm-pi-ai', config: { providers: { gmd: { api: 'openai-completions',
      baseURL: `http://127.0.0.1:${server.address().port}/v1`, headers: { Authorization: 'Bearer loopback-fixture' },
      models: [{ id: 'fixture', contextWindow: 65536, maxTokens: 2048 }] } } } },
    { id: 'context-staging', config: { storageMode: 'files', evidenceDir: dir, snapshotPath: legacy,
      enabled: true, autoStage: true, finalAnswerTools: ['read'], ...config } },
  ]))
  run = { label, plan, requests: [] }
  let stdout
  try {
    stdout = await command(label, ['--profile', 'headless', '--patch', patch, '--json',
      ...(sessionId ? ['--session-id', sessionId] : []), `User instruction ${label}.`])
  } finally {
    await writeFile(join(root, `${label}.requests.json`), JSON.stringify(run.requests, null, 2))
  }
  assert.equal(run.requests.length, plan.length)
  const identity = JSON.parse(stdout.split('\n').find(line => line.startsWith('{"type":"session"')) ?? '{}').sessionId
  assert(identity, 'Host did not publish a session ID')
  if (sessionId) assert.equal(identity, sessionId)
  return { id: identity, requests: run.requests }
}

const toolOutput = (request, label) => request.messages.find(message => message.role === 'tool' && message.tool_call_id === label)?.content
const read = { name: 'read', args: { file_path: input } }
const conclusion = 'The humidity records are documented.'

try {
  await command('install', ['plugin', '--profile', 'headless', 'add', `link:${bundle}`, '--offline', '--ignore-scripts'])
  assert.equal(await realpath(join(home, 'profiles/headless/node_modules/dsh-context-staging')), await realpath(bundle))
  const first = await session('initial', evidenceDir, [read, conclusion])
  const original = toolOutput(first.requests[1], 'initial-0')
  assert(original?.includes(marker), 'The original must reach a real model request first')
  assert(first.requests[1].messages.some(message => message.role === 'assistant' && message.content === 'I will inspect the evidence.'))
  await writeFile(input, 'New file version.\n')
  const reopen = await session('reopen', evidenceDir, ['Reopen complete.'], first.id)
  const request = reopen.requests[0]
  const staged = toolOutput(request, 'initial-0')
  const id = staged?.match(/context_staging_read (cs-file-[a-f0-9-]+) 1\/1/)?.[1]
  assert(id, 'The reopened request must contain the new-format card and result number')
  const files = await readdir(evidenceDir)
  assert.equal(files.length, 1, 'A single result must produce a single evidence file')
  assert(files[0].endsWith('.json'))
  assert(!staged.includes(marker) && staged.length < original.length)
  assert(request.messages.some(message => message.role === 'assistant' && message.content === conclusion))
  assert(request.messages.some(message => message.role === 'assistant' && message.tool_calls?.some(call => call.id === 'initial-0')))
  assert(request.messages.some(message => message.role === 'assistant' && message.content === 'I will inspect the evidence.'))
  assert(request.messages.some(message => message.role === 'user' && (message.content === 'User instruction initial.' ||
    Array.isArray(message.content) && message.content.some(block => block.type === 'text' && block.text === 'User instruction initial.'))))
  const names = request.tools.map(tool => tool.function.name)
  assert(names.includes('context_staging_read'))
  assert(!names.includes('context_staging_search'))
  const locate = { name: 'context_staging_read', args: { id, part: 1 } }
  const restored = await session('readback', evidenceDir, [locate, 'Readback complete.'], first.id, { enabled: false })
  const recovered = toolOutput(restored.requests[1], 'readback-0')
  assert.equal(recovered, original, 'Readback must equal the prior request display after changing the current file')
  const wrong = await session('wrong-part', evidenceDir, [{ ...locate, args: { id, part: 2 } }, 'No such result.'], first.id)
  assert.match(toolOutput(wrong.requests[1], 'wrong-part-0'), /Unknown evidence part/i)
  assert(!toolOutput(wrong.requests[1], 'wrong-part-0').includes(marker))
  const foreign = await session('foreign', evidenceDir, [locate, 'No such card.'])
  assert.notEqual(foreign.id, first.id)
  assert(!toolOutput(foreign.requests[1], 'foreign-0').includes(marker))
  await writeFile(input, material)
  const blocked = await session('save-failure', unavailableDir, [read, conclusion])
  const blockedOriginal = toolOutput(blocked.requests[1], 'save-failure-0')
  assert.equal(blockedOriginal, original)
  const preserved = await session('failure-reopen', unavailableDir, ['Original still available.'], blocked.id)
  assert.equal(toolOutput(preserved.requests[0], 'save-failure-0'), blockedOriginal)
  assert.deepEqual(await readdir(evidenceDir), files)
  assert.deepEqual(await readFile(legacy), legacyStat)
  assert.deepEqual((await readdir(home)).filter(name => name.startsWith('old-snapshot.sqlite')), ['old-snapshot.sqlite'])
  console.log(JSON.stringify({ hostVersion: JSON.parse(await readFile(resolve(dirname(cli), '../package.json'), 'utf8')).version,
    sessionId: first.id, cardId: id, part: 1, originalBytes: Buffer.byteLength(original), stagedBytes: Buffer.byteLength(staged),
    originalSha256: sha256(original), readbackSha256: sha256(recovered), legacySha256: sha256(legacyStat), root }))
} finally {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
}
