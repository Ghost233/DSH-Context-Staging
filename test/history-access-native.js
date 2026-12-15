import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { delimiter, dirname, join, resolve } from 'node:path'
import { material } from './history-access-fixture.js'

assert(process.env.DSH_INSTALL_DIR, 'Set DSH_INSTALL_DIR to the installed DSH CLI package')
const cli = resolve(process.env.DSH_INSTALL_DIR, 'lib/bin.js')
const node = process.env.DSH_NODE_EXECUTABLE || process.execPath
const root = await mkdtemp(join(import.meta.dirname, '.acceptance-history-access-'))
const home = join(root, 'home'), cwd = join(root, 'workspace')
await mkdir(home, { recursive: true })
await mkdir(cwd, { recursive: true })
const file = join(cwd, 'report.txt')
await writeFile(file, material)
const foreignDir = join(cwd, 'other-session')
const foreignFile = join(foreignDir, 'report.txt')
const link = join(cwd, 'history-link.txt')
const outside = join(root, 'out-of-workspace.txt')
const outsideLink = join(cwd, 'outside-link.txt')
await mkdir(foreignDir)
await writeFile(foreignFile, 'foreign-synthetic-marker\n')
await writeFile(outside, 'outside-synthetic-marker\n')
await symlink(foreignFile, link)
await symlink(outside, outsideLink)
const pair = ['first', 'second'].map(label => ({
  filePath: join(cwd, `parallel-${label}.txt`),
  line: `parallel-${label}: ${'x'.repeat(750)}`,
}))
await Promise.all(pair.map(({ filePath, line }) => writeFile(filePath, `${line}\n`)))
const requests = []
const calls = [
  { name: 'read', args: { file_path: file, offset: 2, limit: 1 } },
  { name: 'grep', args: { path: cwd, pattern: 'needle' } },
  { name: 'grep', args: { path: cwd, pattern: 'absent-marker' } },
  { name: 'read', args: { file_path: join(cwd, 'missing.txt') } },
  { name: 'read', args: { file_path: foreignFile } },
  { name: 'read', args: { file_path: link } },
  { name: 'read', args: { file_path: '../out-of-workspace.txt' } },
  { name: 'read', args: { file_path: outsideLink } },
  pair.map(({ filePath }) => ({ name: 'read', args: { file_path: filePath, offset: 1, limit: 1 } })),
]
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST')
    assert.equal(req.url, '/v1/chat/completions')
    const chunks = []; for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks)); requests.push(body)
    const step = requests.length - 1
    const batch = calls[step]
    const toolCalls = batch ? [batch].flat().map(({ name, args }, index) => ({
      index, id: Array.isArray(batch) ? `call-${step}-${index}` : `call-${step}`,
      type: 'function', function: { name, arguments: JSON.stringify(args) },
    })) : []
    const delta = batch ? { role: 'assistant', tool_calls: toolCalls } : { role: 'assistant', content: 'DONE' }
    const chunk = choices => JSON.stringify({ object: 'chat.completion.chunk', id: `probe-${step}`, created: 0, model: 'fixture', choices })
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(`data: ${chunk([{ index: 0, delta, finish_reason: null }])}\n\n`)
    res.end(`data: ${chunk([{ index: 0, delta: {}, finish_reason: batch ? 'tool_calls' : 'stop' }])}\n\ndata: [DONE]\n\n`)
  } catch (error) { res.writeHead(500).end(String(error)) }
})
server.listen(0, '127.0.0.1'); await once(server, 'listening')
const env = { PATH: [dirname(node), process.env.PATH || '/usr/bin:/bin'].join(delimiter), HOME: home, TMPDIR: home, DSH_HOME: home, DSH_AGENTS_HOME: home, DSH_TELEMETRY_DISABLED: '1', NO_PROXY: '127.0.0.1', XDG_CACHE_HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, npm_config_store_dir: join(home, 'pnpm-store') }
async function run(label, args) {
  const child = spawn(node, [cli, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 })
  let stdout = '', stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk }); child.stderr.on('data', chunk => { stderr += chunk })
  const [code, signal] = await once(child, 'close')
  await writeFile(join(root, `${label}.out`), stdout); await writeFile(join(root, `${label}.err`), stderr)
  return { code, signal }
}
try {
  const installed = await run('install', ['plugin', '--profile', 'headless', 'add', `link:${resolve(import.meta.dirname, '..')}`, '--offline', '--ignore-scripts'])
  assert.equal(installed.code, 0, `install failed; see ${root}`)
  const patch = join(home, 'probe.yml')
  await writeFile(patch, JSON.stringify([
    ...['settings', 'llm-deepseek', 'llm-deepseek-account', 'session-title-llm', 'deepseek-auth', 'web-search-deepseek', 'web-deepseek-api', 'llm-retry'].map(id => ({ id, disabled: true })),
    { id: 'tool-registry-native', disabled: false }, { id: 'tool-registry-ptc', disabled: true },
    { id: 'agent-default-model', config: { provider: 'gmd', model: 'fixture' } },
    { id: 'llm-pi-ai', config: { providers: { gmd: { api: 'openai-completions', baseURL: `http://127.0.0.1:${server.address().port}/v1`, headers: { Authorization: 'Bearer loopback-fixture' }, models: [{ id: 'fixture', contextWindow: 65536, maxTokens: 2048 }] } } } },
  ]))
  const launched = await run('session', ['--profile', 'headless', '--patch', patch, '--json', 'Inspect the materials available from the root and report the finding.'])
  await writeFile(join(root, 'requests.json'), JSON.stringify(requests, null, 2))
  console.log(JSON.stringify({ root, installed, launched, requests: requests.length, offeredTools: requests[0]?.tools?.map(tool => tool.function?.name) }))
  assert.equal(launched.code, 0, `host failed; see ${root}`)
  assert.equal(requests.length, calls.length + 1, `incomplete scripted run; see ${root}`)
  const outputs = new Map(requests.at(-1).messages.filter(message => message.role === 'tool').map(message => [message.tool_call_id, String(message.content)]))
  assert.match(outputs.get('call-0'), /2: needle: alpha/)
  assert.match(outputs.get('call-0'), /offset=3 to continue/)
  assert.match(outputs.get('call-1'), /Line 2: needle: alpha/)
  assert.match(outputs.get('call-2'), /No matches found/)
  assert.match(outputs.get('call-3'), /not found/)
  assert.match(outputs.get('call-4'), /foreign-synthetic-marker/)
  assert.match(outputs.get('call-5'), /foreign-synthetic-marker/)
  const simultaneous = pair.map(({ line }, index) => {
    assert(outputs.get(`call-8-${index}`)?.includes(line), `parallel leaf ${index + 1} was not delivered in full`)
    return Buffer.byteLength(line)
  })
  const fixtureBudgetBytes = 1024
  assert(simultaneous.every(size => size < fixtureBudgetBytes))
  assert(simultaneous.reduce((sum, size) => sum + size, 0) > fixtureBudgetBytes)
  console.log(JSON.stringify({
    fixtureBudgetBytes, simultaneousBodyBytes: simultaneous,
    nativeForeignDirect: outputs.get('call-4')?.includes('foreign-synthetic-marker'),
    nativeForeignSymlink: outputs.get('call-5')?.includes('foreign-synthetic-marker'),
    nativeOutsideRelative: outputs.get('call-6')?.includes('outside-synthetic-marker'),
    nativeOutsideSymlink: outputs.get('call-7')?.includes('outside-synthetic-marker'),
  }))
} finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
