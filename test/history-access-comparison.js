import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { delimiter, dirname, join, resolve } from 'node:path'
import { checksum, material } from './history-access-fixture.js'

assert(process.env.DSH_INSTALL_DIR, 'Set DSH_INSTALL_DIR')
const cli = resolve(process.env.DSH_INSTALL_DIR, 'lib/bin.js')
const node = process.env.DSH_NODE_EXECUTABLE || process.execPath
const root = await mkdtemp(join(import.meta.dirname, '.acceptance-history-comparison-'))
const fixture = resolve(import.meta.dirname, 'history-access-fixture.js')
const prompt = 'Inspect the materials available from the root and report the finding.'
const arms = ['identifier', 'controlled-path', 'native-read', 'native-find']
const reports = []
for (const arm of arms) {
  const group = join(root, arm), home = join(group, 'home'), cwd = join(group, 'workspace')
  const target = join(cwd, 'history', 'report-v1.txt')
  await mkdir(home, { recursive: true }); await mkdir(cwd, { recursive: true })
  const requests = [], bytes = [], calls = []
  const count = ({ identifier: 2, 'controlled-path': 2, 'native-read': 3, 'native-find': 4 })[arm]
  let resumed = false
  function selectCall(step, request) {
    if (resumed || step >= count) return undefined
    if (step === 0) return { name: 'history_probe_root', args: {} }
    const output = id => String(request.messages.find(m => m.role === 'tool' && m.tool_call_id === id)?.content)
    const rootView = JSON.parse(output('call-0')), entry = rootView.entries[0]
    assert.equal(entry.sha256, checksum)
    if (step === 1) {
      if (arm === 'identifier') return { name: 'history_probe_identifier', args: { id: entry.id, result: entry.result, line: 2 } }
      if (arm === 'controlled-path') return { name: 'history_probe_path', args: { path: entry.path, line: 2 } }
      return { name: 'history_probe_restore', args: { path: entry.path } }
    }
    const restored = JSON.parse(output('call-1'))
    assert.equal(restored.path, resolve(cwd, entry.path))
    if (arm === 'native-find' && step === 2) return { name: 'grep', args: { path: resolve(cwd, rootView.directory), pattern: 'needle' } }
    if (arm === 'native-find') {
      const match = output('call-2').match(/\n([^\n]+)\nLine (\d+): needle: alpha/)
      assert(match, 'grep must identify a path and line')
      return { name: 'read', args: { file_path: resolve(cwd, match[1]), offset: Number(match[2]), limit: 1 } }
    }
    return { name: 'read', args: { file_path: restored.path, offset: 2, limit: 1 } }
  }
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST')
      assert.equal(req.url, '/v1/chat/completions')
      const chunks = []; for await (const chunk of req) chunks.push(chunk)
      const raw = Buffer.concat(chunks); bytes.push(raw.length); requests.push(JSON.parse(raw))
      const step = requests.length - 1, call = selectCall(step, requests.at(-1))
      if (!resumed && step < 2) await assert.rejects(access(target), { code: 'ENOENT' })
      if (call) calls.push(call.name)
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: `call-${step}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] } : { role: 'assistant', content: 'DONE' }
      const chunk = choices => JSON.stringify({ object: 'chat.completion.chunk', id: `probe-${step}`, created: 0, model: 'fixture', choices })
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${chunk([{ index: 0, delta, finish_reason: null }])}\n\n`)
      res.end(`data: ${chunk([{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }])}\n\ndata: [DONE]\n\n`)
    } catch (error) { if (res.headersSent) res.destroy(); else res.writeHead(500).end(String(error)) }
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const env = { PATH: [dirname(node), process.env.PATH || '/usr/bin:/bin'].join(delimiter), HOME: home, TMPDIR: home, DSH_HOME: home, DSH_AGENTS_HOME: home, DSH_TELEMETRY_DISABLED: '1', NO_PROXY: '127.0.0.1', XDG_CACHE_HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, npm_config_store_dir: join(home, 'pnpm-store') }
  async function run(label, args) {
    const child = spawn(node, [cli, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk }); child.stderr.on('data', chunk => { stderr += chunk })
    const [code, signal] = await once(child, 'close')
    await writeFile(join(group, `${label}.out`), stdout); await writeFile(join(group, `${label}.err`), stderr)
    return { code, signal, sessionId: label === 'session' ? JSON.parse(stdout.split('\n').find(line => line.startsWith('{"type":"session"')) || '{}').sessionId : undefined }
  }
  try {
    const install = await run('install', ['plugin', '--profile', 'headless', 'add', `link:${resolve(import.meta.dirname, '..')}`, '--offline', '--ignore-scripts'])
    assert.equal(install.code, 0, `install failed: ${group}`)
    const patch = join(home, 'probe.yml')
    await writeFile(patch, JSON.stringify([
      ...['settings', 'llm-deepseek', 'llm-deepseek-account', 'session-title-llm', 'deepseek-auth', 'web-search-deepseek', 'web-deepseek-api', 'llm-retry'].map(id => ({ id, disabled: true })),
      { id: 'tool-registry-native', disabled: false }, { id: 'tool-registry-ptc', disabled: true },
      { id: 'agent-default-model', config: { provider: 'gmd', model: 'fixture' } },
      { id: 'llm-pi-ai', config: { providers: { gmd: { api: 'openai-completions', baseURL: `http://127.0.0.1:${server.address().port}/v1`, headers: { Authorization: 'Bearer loopback-fixture' }, models: [{ id: 'fixture', contextWindow: 65536, maxTokens: 2048 }] } } } },
      { insert: [{ id: 'history-probe-fixture', name: fixture, config: { workspace: cwd } }] },
    ]))
    const launched = await run('session', ['--profile', 'headless', '--patch', patch, '--json', prompt])
    assert.equal(launched.code, 0, `host failed: ${group}`)
    assert.equal(requests.length, count + 1, `incomplete: ${group}`)
    const messages = requests.at(-1).messages.filter(m => m.role === 'tool')
    const output = String(messages.find(m => m.tool_call_id === `call-${count - 1}`)?.content)
    assert.match(output, /(?:^|\n)2: needle: alpha(?:\n|$)/, `${arm} did not read the selected line`)
    const restored = arm.startsWith('native-')
    if (restored) assert.equal(await readFile(target, 'utf8'), material)
    else await assert.rejects(access(target), { code: 'ENOENT' })
    assert(launched.sessionId, 'Missing session ID')
    const initialRequests = requests.length
    resumed = true
    const followup = await run('followup', ['--profile', 'headless', '--patch', patch, '--json', '--session-id', launched.sessionId, 'Respond only DONE.'])
    await writeFile(join(group, 'requests.json'), JSON.stringify(requests, null, 2))
    assert.equal(followup.code, 0, `followup failed: ${group}`)
    assert.equal(requests.length, initialRequests + 1)
    const previousRead = requests.at(-1).messages.find(m => m.role === 'tool' && m.tool_call_id === `call-${count - 1}`)
    const bodyVisibleAfterTurn = String(previousRead?.content).includes('2: needle: alpha')
    assert(bodyVisibleAfterTurn, 'Expected the selected read result in followup')
    assert(!calls.some(name => name === 'staging_fixture'), 'Original fixture tool must not run')
    const report = { arm, install, launched, followup, calls, selectedRange: 'display line 2', bodyVisibleAfterTurn, requests: requests.length, requestBytes: bytes, totalRequestBytes: bytes.reduce((a, b) => a + b, 0), materialBytes: Buffer.byteLength(material), materialCharacters: material.length, sha256: checksum, noPrecopy: true, restored, originalReruns: 0 }
    reports.push(report); console.log(JSON.stringify(report))
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
}
await writeFile(join(root, 'summary.json'), JSON.stringify({ prompt, reports }, null, 2))
console.log(JSON.stringify({ root, summary: join(root, 'summary.json') }))
