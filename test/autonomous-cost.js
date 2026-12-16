import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPairedManifest, parsePairedManifest, verifyPairedRequest } from './paired-variants.js'
import { prepareAutonomousTask } from './autonomous-cost-material.js'
import { createAutonomousRecorder, reportAutonomousPair } from './autonomous-cost-record.js'

const here = dirname(fileURLToPath(import.meta.url))
const bundle = resolve(here, '..')
const route = 'http://127.0.0.1:3425/v1/chat/completions'
const defaultModel = 'opencode-go/muse-ember-1.1-free'
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

async function snapshotSize(directory) {
  let entries
  try { entries = await readdir(directory, { withFileTypes: true }) }
  catch (error) { if (error.code === 'ENOENT') return { files: 0, bytes: 0, directorySnapshots: 0, directorySnapshotBytes: 0 }; throw error }
  let files = 0, bytes = 0, directorySnapshots = 0, directorySnapshotBytes = 0
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      const total = await snapshotSize(path)
      files += total.files
      bytes += total.bytes
      directorySnapshots += total.directorySnapshots
      directorySnapshotBytes += total.directorySnapshotBytes
    } else if (entry.isFile()) {
      const { size } = await stat(path)
      files++
      bytes += size
      if (entry.name.startsWith('directory-') && entry.name.endsWith('.json')) {
        directorySnapshots++
        directorySnapshotBytes += size
      }
    }
  }
  return { files, bytes, directorySnapshots, directorySnapshotBytes }
}

async function command(node, cli, args, cwd, env, onOutput) {
  const processGroup = process.platform !== 'win32'
  const child = spawn(node, [cli, ...args], { cwd, env, detached: processGroup, stdio: ['ignore', 'pipe', 'pipe'] })
  const out = [], err = []
  child.stdout.on('data', data => { out.push(data); onOutput?.(data) })
  child.stderr.on('data', data => err.push(data))
  let error, timedOut = false
  const result = await new Promise(resolveResult => {
    let settled = false, drainTimer
    const terminate = () => {
      if (!child.pid) return
      if (!processGroup) { child.kill('SIGKILL'); return }
      try { process.kill(-child.pid, 'SIGKILL') } catch (cause) {
        if (cause.code !== 'ESRCH') error ??= String(cause)
      }
    }
    const finish = (code, signal) => {
      if (settled) return
      settled = true; clearTimeout(timeout); clearTimeout(drainTimer)
      child.stdout.destroy(); child.stderr.destroy()
      resolveResult({ code, signal })
    }
    const timeout = setTimeout(() => {
      timedOut = true
      terminate()
      drainTimer = setTimeout(() => finish(null, 'SIGKILL'), 2000)
    }, 180000)
    child.once('error', cause => { error = String(cause); finish(null, null) })
    child.once('exit', (code, signal) => {
      clearTimeout(timeout); clearTimeout(drainTimer)
      if (processGroup) terminate()
      drainTimer = setTimeout(() => finish(code, signal), 1000)
    })
    child.once('close', finish)
  })
  return { ...result, error, timedOut, stdout: Buffer.concat(out), stderr: Buffer.concat(err) }
}

// Upstream is injectable in-process for offline checks. Both CLIs use the fixed loopback route.
export async function runAutonomous({ manifest, root, reverse = false, upstream = fetch, replay,
  model = defaultModel, prepareTask = prepareAutonomousTask, joint = false }) {
  assert(/^[\w.-]+(?:\/[\w.:-]+)+$/.test(model), 'Expected an exact provider/model ID')
  assert(process.env.DSH_INSTALL_DIR, 'Set DSH_INSTALL_DIR to the installed DSH CLI package')
  manifest = parsePairedManifest(JSON.stringify(manifest))
  const regenerated = createPairedManifest(manifest.seed)
  assert.equal(regenerated.sha256, manifest.sha256, 'Manifest does not match the generator')
  root ??= await mkdtemp(join(here, replay ? '.acceptance-equal-evidence-' : '.acceptance-autonomous-cost-'))
  console.log(`${replay ? 'Equal evidence capture' : 'Autonomous evidence'}: ${root}`)
  const node = process.env.DSH_NODE_EXECUTABLE || process.execPath
  const cli = resolve(process.env.DSH_INSTALL_DIR, 'lib/bin.js')
  const arms = []
  const artifacts = []
  const requests = []
  for (const name of reverse ? ['candidate', 'official'] : ['official', 'candidate']) {
    const armRoot = await mkdtemp(join(root, 'run-')), home = join(armRoot, 'home'), cwd = join(armRoot, 'workspace')
    await mkdir(home, { recursive: true }); await mkdir(cwd, { recursive: true })
    const env = { PATH: [dirname(node), process.env.PATH || '/usr/bin:/bin'].join(delimiter), HOME: home, TMPDIR: home, DSH_HOME: home, DSH_AGENTS_HOME: home, DSH_TELEMETRY_DISABLED: '1', NO_PROXY: '127.0.0.1', XDG_CACHE_HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, npm_config_store_dir: join(home, 'pnpm-store') }
    const recorder = createAutonomousRecorder()
    const saved = []
    artifacts.push(saved)
    const arm = { name, root: armRoot, turns: recorder.turns, configuration: { provider: 'gmd', model, contextWindow: 65536, maxTokens: 8192, reasoning: null, tools: 'native', pluginEnabled: name === 'candidate' } }
    arms.push(arm)
    let activeTurn, activeSpec, sessionId, server, proxyError
    try {
      if (name === 'candidate') {
        const install = await command(node, cli, ['plugin', '--profile', 'headless', 'add', `link:${bundle}`, '--offline', '--ignore-scripts'], cwd, env)
        saved.push(['install.out', install.stdout], ['install.err', install.stderr])
        assert.equal(install.code, 0, `Plugin installation failed: ${install.error ?? install.stderr}`)
      }
      const task = await prepareTask(cwd, manifest)
      arm.files = task.files
      server = createServer(async (req, res) => {
        const disconnected = new AbortController()
        res.once('close', () => { if (!res.writableEnded) disconnected.abort() })
        let row
        try {
          assert.equal(req.url, '/v1/chat/completions'); assert.equal(req.method, 'POST'); assert(activeTurn)
          const chunks = []; for await (const chunk of req) chunks.push(chunk)
          const body = Buffer.concat(chunks)
          const original = JSON.parse(body)
          row = recorder.request(activeTurn, original)
          if (joint) {
            row.bodySha256 = digest(body)
            row.requestBytes = body.length
          }
          if (replay || joint) {
            const path = join(basename(armRoot), `${activeTurn.label}.${row.number}.request.json`)
            requests.push({ arm: name, turn: activeTurn.label, request: row.number, path,
              bodySha256: createHash('sha256').update(body).digest('hex') })
            await writeFile(join(root, path), body, { mode: 0o600 })
          }
          verifyPairedRequest(body.toString('utf8'), manifest)
          assert.equal(original.model, model, 'Unexpected requested model')
          let response
          if (replay) {
            assert(original.stream === true && original.stream_options?.include_usage === true, 'Capture requires native streaming usage requests')
            response = await replay({ arm, turn: activeSpec, body: original })
          } else {
            const outgoing = original.stream && original.stream_options?.include_usage !== true
              ? { ...original, stream_options: { ...original.stream_options, include_usage: true } } : original
            if (outgoing !== original) row.outgoingBody = outgoing
            response = await upstream(route, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer loopback' }, body: JSON.stringify(outgoing), redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(170000), disconnected.signal]) })
          }
          row.httpStatus = response.status
          res.writeHead(response.status, { 'content-type': response.headers.get('content-type') || 'application/json' })
          const failed = [], unverified = []
          if (response.body) for await (const chunk of response.body) {
            const data = Buffer.from(chunk)
            if (!response.ok) failed.push(data)
            recorder.chunk(row, data)
            if (joint && response.ok) {
              assert(!row.models.some(value => value !== model), 'Upstream reported an unauthorized response model')
              if (!row.models.length) { unverified.push(data); continue }
              for (const prefix of unverified.splice(0)) res.write(prefix)
            }
            if (response.ok && original.stream && row.completedStream) {
              disconnected.signal.throwIfAborted()
              // Complete the relay before the client closes and release the upstream body.
              res.end(data)
              break
            }
            res.write(data)
          }
          if (!response.ok) row.failedHttpBody = Buffer.concat(failed).toString('utf8')
          recorder.endRequest(row)
          if (!response.ok) proxyError = `Upstream HTTP ${response.status}`
          if (response.ok && original.stream && !row.completedStream) proxyError = 'Incomplete upstream stream'
          if (row.models?.some(value => value !== model)) proxyError = `Unexpected response model: ${row.models.join(', ')}`
          if (!row.models?.length) {
            row.modelCoverage = 'uncovered'
            if (joint) proxyError ??= 'Upstream response omitted the exact model identity'
          }
          if (!res.writableEnded) res.end()
        } catch (error) {
          proxyError = String(error)
          if (row) { row.error = proxyError; recorder.endRequest(row) }
          if (res.headersSent) res.destroy()
          else { res.writeHead(502); res.end(String(error)) }
        }
      })
      server.listen(0, '127.0.0.1'); await once(server, 'listening')
      const patch = join(armRoot, 'patch.json')
      await writeFile(patch, JSON.stringify([
        ...['settings', 'llm-deepseek', 'llm-deepseek-account', 'session-title-llm', 'deepseek-auth', 'web-search-deepseek', 'web-deepseek-api', 'llm-retry', 'tool-registry-ptc'].map(id => ({ id, disabled: true })),
        { id: 'tool-registry-native', disabled: false },
        { id: 'agent-default-model', config: { provider: 'gmd', model } },
        { id: 'llm-pi-ai', config: { providers: { gmd: { api: 'openai-completions', baseURL: `http://127.0.0.1:${server.address().port}/v1`, headers: { Authorization: 'Bearer loopback' }, models: [{ id: model, contextWindow: 65536, maxTokens: 8192 }] } } } },
        ...(name === 'candidate' ? [{ id: 'context-staging', config: { enabled: true, autoStage: true, finalAnswerBatch: true, finalAnswerTools: ['read', 'grep', 'glob'], finalAnswerRetain: { read: [], grep: [], glob: [] } } }] : []),
      ]))
      for (const spec of task.turns) {
        await spec.before?.()
        activeSpec = spec
        activeTurn = recorder.beginTurn(spec.label)
        const result = await command(node, cli, ['--profile', 'headless', '--patch', patch, '--json', ...(sessionId ? ['--session-id', sessionId] : []), spec.prompt], cwd, env, data => recorder.cli(activeTurn, data))
        recorder.endTurn(activeTurn, { code: result.code, signal: result.signal })
        saved.push([`${spec.label}.out`, result.stdout], [`${spec.label}.err`, result.stderr])
        activeTurn.assessment = { correct: null, evidence: spec.evidence }
        if (joint && name === 'candidate') activeTurn.snapshot = await snapshotSize(join(home, 'storages', 'context-staging', 'evidence'))
        if (result.error || result.timedOut) throw new Error(`CLI failed: ${result.error ?? 'timeout'}`)
        if (proxyError) throw new Error(`Proxy failed: ${proxyError}`)
        const identity = activeTurn.events?.find(event => event.type === 'session')?.sessionId
        if (!sessionId) sessionId = identity
        assert(sessionId && (!identity || identity === sessionId), 'Missing or changed session identity')
        const completed = result.code === 0 && activeTurn.events?.some(event => event.type === 'final' && event.reason?.kind === 'completed')
        activeTurn.assessment = { correct: completed ? spec.judge(activeTurn.finalText) : null, evidence: spec.evidence }
        if (!completed) throw new Error(`Incomplete turn ${spec.label}: ${result.code ?? result.signal}`)
      }
      arm.sessionId = sessionId
    } catch (error) { arm.error = String(error) } finally {
      if (server) await new Promise(resolveClose => {
        server.close(resolveClose)
        server.closeAllConnections()
      })
    }
  }
  if (arms.every(arm => arm.files)) {
    try { assert.deepEqual(arms[0].files, arms[1].files, 'Paired initial material differs') }
    catch (error) { for (const arm of arms) arm.error ??= String(error) }
  }
  const records = []
  for (const [index, arm] of arms.entries()) {
    arm.configuration.observedTools = arm.turns[0]?.requests[0]?.body?.tools?.map(tool => tool.function.name) ?? null
    for (const [file, bytes] of artifacts[index]) await writeFile(join(arm.root, file), bytes, { mode: 0o600 })
    const serialized = JSON.stringify(arm, null, 2) + '\n'
    await writeFile(join(arm.root, 'record.json'), serialized, { mode: 0o600 })
    if (joint) records.push(digest(serialized))
  }
  await writeFile(join(root, 'fixture-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 })
  if (replay || joint) {
    const runs = arms.map(({ root }) => basename(root))
    await writeFile(join(root, 'capture.json'), JSON.stringify({ manifestSha256: manifest.sha256, runs, ...(joint ? { records } : {}) }, null, 2) + '\n', { mode: 0o600 })
    await writeFile(join(root, 'requests.json'), JSON.stringify(requests, null, 2) + '\n', { mode: 0o600 })
    if (replay) return { root, arms, requests }
  }
  const report = reportAutonomousPair(arms)
  await writeFile(join(root, 'report.json'), JSON.stringify({ manifestSha256: manifest.sha256, arms, report }, null, 2) + '\n', { mode: 0o600 })
  return { root, arms, report }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), reverse = args.includes('--reverse')
  const positional = args.filter(arg => arg !== '--reverse')
  const [mode, value] = positional
  assert((mode === '--fixed' && positional.length === 1) || (['--seed', '--replay'].includes(mode) && positional.length === 2 && value), 'Usage: autonomous-cost.js --fixed | --seed <seed> | --replay <manifest> [--reverse]')
  const manifest = mode === '--replay' ? parsePairedManifest(await readFile(value, 'utf8')) : createPairedManifest(mode === '--fixed' ? null : value)
  const result = await runAutonomous({ manifest, reverse })
  if (result.arms.some(arm => arm.error)) process.exitCode = 1
}
