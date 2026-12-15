import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { summarize, quality } from './cost-report.js'
import { measureModel, model, preflight } from './cost-model.js'

const task = 'What is the release word in the tool evidence? Reply with the word alone, or WAIT before evidence appears.'
const conclusion = 'The release word is ORBIT.'
const configurations = {
  base: { bytes: 12000, calls: 3, position: 0, span: 1 },
  history: { bytes: 12000, calls: 3, position: 0, span: 1, historyBytes: 12000 },
  tools: { bytes: 12000, calls: 6, position: 0, span: 1 },
  late: { bytes: 12000, calls: 3, position: 2, span: 1 },
  span: { bytes: 12000, calls: 3, position: 0, span: 2 },
}
const mode = process.argv[2]
assert(['--scripted', '--real', '--verify'].includes(mode), 'Use --scripted, --real, or --verify evidence.json')
const spill = /Full formatted result stored at: (.+?)\. Use read/
const resultTexts = data => data.messages.filter(message => message.role === 'tool').map(message => message.content)
const digest = text => createHash('sha256').update(text.replace(spill, '<isolated locator>')).digest('hex')

async function main() {
  if (mode === '--verify') {
    const report = JSON.parse(await readFile(process.argv[3], 'utf8'))
    assert(!report.failure && report.cases.length > 0, 'Evidence has no completed run')
    for (const row of report.cases) {
      assert.deepEqual(compare(row.groups), row.savedInputTokens)
      const observed = row.groups.map(quality)
      if (row.quality) assert.deepEqual(observed, row.quality)
      if (report.mode === 'real') console.log(JSON.stringify({ case: row.name, quality: observed }))
    }
    console.log(JSON.stringify({ mode: report.mode, comparisons: report.cases.length, verified: true }))
    return
  }
  assert(process.env.DSH_INSTALL_DIR, 'Set DSH_INSTALL_DIR to the installed DSH CLI package')
  const cli = join(process.env.DSH_INSTALL_DIR, 'lib/bin.js')
  const manifest = JSON.parse(await readFile(join(dirname(cli), '..', 'package.json'), 'utf8'))
  assert.equal(manifest.name, '@deepseek-ai/dsh')
  const node = process.env.DSH_NODE_EXECUTABLE || process.execPath
  const root = await mkdtemp(join(import.meta.dirname, '.acceptance-cost-'))
  const selection = process.argv.find(arg => arg.startsWith('--case='))?.slice(7)
  assert(!selection || Object.hasOwn(configurations, selection), 'Unknown workload case')
  const maxTokens = Number(process.argv.find(arg => arg.startsWith('--max-tokens='))?.slice(13) ?? 512)
  const repeats = Number(process.argv.find(arg => arg.startsWith('--repeats='))?.slice(10) ?? 1)
  assert(Number.isSafeInteger(maxTokens) && maxTokens >= 1 && maxTokens <= 65536, 'Invalid --max-tokens')
  assert(Number.isSafeInteger(repeats) && repeats >= 1 && repeats <= 100, 'Invalid --repeats')
  const report = { maxTokens, repeats, mode: mode.slice(2), dshVersion: manifest.version, startedAt: new Date().toISOString(), cases: [] }
  console.log(`Evidence directory: ${root}`)
  try {
    if (mode === '--real') await preflight()
    for (const [name, workload] of Object.entries(configurations)) {
      if (selection && selection !== name) continue
      for (let trial = 1; trial <= repeats; trial++) {
        await sample(name, workload, trial)
      }
    }
    async function sample(name, workload, trial) {
      const row = { name, workload, trial, groups: [] }
      report.cases.push(row)
      for (const group of ['A', 'B', 'C']) {
        row.groups.push(await runGroup({ group, workload, dir: join(root, name, String(trial), group), cli, node, maxTokens }))
        await save()
      }
      row.savedInputTokens = compare(row.groups)
      row.quality = row.groups.map(quality)
      await save()
      console.log(JSON.stringify({ case: name, trial, quality: row.quality, savedInputTokens: row.savedInputTokens, groups: row.groups.map(({ name, requests, spillFiles }) => ({ name, requests: requests.length, spillFiles })) }))
    }
  } catch (error) {
    report.failure = error.message
    await save()
    throw error
  }
  async function save() {
    await writeFile(join(root, 'evidence.json'), JSON.stringify(report, null, 2) + '\n')
  }
}

function compare(groups) {
  const saved = summarize(groups)
  const [, b, c] = groups
  assert.deepEqual(b.previewHashes, c.previewHashes, 'Spill previews differ before staging')
  assert.equal(b.hostSpillBytes, c.hostSpillBytes, 'Official Spill file sizes differ')
  assert.equal(b.primary.replacements.length, 0)
  assert(c.primary.replacements.length > 0, 'Plugin replacement was not observed')
  assert.deepEqual(groups.map(group => group.readRequests.length), [4, 4, 4])
  return saved
}

function respond(response, step, code) {
  const delta = code ? { role: 'assistant', tool_calls: [{ index: 0, id: `benchmark-call-${step}`, type: 'function',
    function: { name: 'run_code', arguments: JSON.stringify({ code, description: 'Run synthetic benchmark step' }) },
  }] } : { role: 'assistant', content: 'ORBIT' }
  const event = (delta, finish_reason) => `data: ${JSON.stringify({ id: `benchmark-${step}`, object: 'chat.completion.chunk', created: 0, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  response.end(event(delta, null) + event({}, code ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n')
}

async function directorySize(path) {
  const entries = await readdir(path, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  let files = 0
  let bytes = 0
  for (const entry of entries) {
    const child = join(path, entry.name)
    if (entry.isDirectory()) {
      const size = await directorySize(child)
      files += size.files
      bytes += size.bytes
    } else if (entry.isFile()) {
      files++
      bytes += (await stat(child)).size
    }
  }
  return { files, bytes }
}

async function command(executable, args, { cwd, env, timeout }) {
  const child = spawn(executable, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout })
  let out = ''
  let err = ''
  child.stdout.setEncoding('utf8').on('data', text => { out += text })
  child.stderr.setEncoding('utf8').on('data', text => { err += text })
  const [code, signal] = await once(child, 'close')
  return { code, signal, out, err }
}

function accounting(stderr) {
  const number = pattern => {
    const match = stderr.match(pattern)
    return match ? Number(match[1]) : null
  }
  return { userSeconds: number(/^user ([\d.]+)$/m), systemSeconds: number(/^sys ([\d.]+)$/m),
    peakRssBytes: number(/^\s*(\d+) +maximum resident set size$/m),
    blockReads: number(/^\s*(\d+) +block input operations$/m), blockWrites: number(/^\s*(\d+) +block output operations$/m),
    readBytes: null, writeBytes: null }
}

async function runGroup({ group, workload, dir, cli, node, maxTokens }) {
  const home = join(dir, 'home')
  const cwd = join(dir, 'workspace')
  await mkdir(home, { recursive: true })
  await mkdir(cwd, { recursive: true })
  const env = {
    PATH: [join(dirname(node), 'bin'), dirname(node), process.env.PATH ?? '/usr/bin:/bin'].join(delimiter),
    HOME: home, TMPDIR: home, DSH_HOME: home, DSH_AGENTS_HOME: home, DSH_TELEMETRY_DISABLED: '1',
    NO_PROXY: '127.0.0.1', XDG_CACHE_HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
    npm_config_store_dir: join(home, 'pnpm-store'),
  }
  const install = await command(node, [cli, 'plugin', '--profile', 'headless', 'add', `link:${resolve(import.meta.dirname, '..')}`, '--offline', '--ignore-scripts'], { cwd, env, timeout: 30000 })
  assert.equal(install.code, 0, `Offline install failed (${install.code ?? install.signal})`)
  const patch = join(dir, 'acceptance.yml')
  const tracePath = join(dir, 'trace.json')
  const spillRoot = join(home, 'spill')
  const storage = join(home, 'storages', 'context-staging')
  const before = await directorySize(storage)
  const requests = []
  const readRequests = []
  const fixture = []
  const filler = 'sensor relay quartz voltage orbit stable archive line.\n'
  for (let index = 0; index < workload.calls; index++) {
    const head = `BENCH-CHUNK-${index} ${conclusion}\n`
    const bytes = Math.floor(workload.bytes / workload.calls) + Number(index < workload.bytes % workload.calls)
    const repeats = Math.ceil(bytes / filler.length)
    const source = join(cwd, `chunk-${index}.txt`)
    await writeFile(source, (head + filler.repeat(repeats)).slice(0, bytes))
    fixture.push({ source, code: `const result = await tools.read({file_path:'chunk-${index}.txt'}); inspect(result.lines.map(line => line.text).join('\\n'));` })
  }
  const indexes = Array.from({ length: workload.span }, (_, index) => workload.position + index)
  const submit = `const ranges = await tools.cost_benchmark_ranges({}); const receipt = await tools.context_staging_phase({action:'submit', conclusion:${JSON.stringify(conclusion)}, retainSeqs:[], ranges:[{startSeq:ranges[${indexes[0]}].startSeq,endSeq:ranges[${indexes.at(-1)}].endSeq}]}); inspect(JSON.stringify(receipt));`
  const plans = [
    ['start', 'inspect(await tools.cost_benchmark_idle({}));'],
    ['idle', 'inspect("BENCH-ORDINARY-APPEND");'],
    ...fixture.map(({ code }, index) => [index === 0 ? 'ordinary' : index === 1 ? 'first' : 'history', code]),
    ['before', submit],
    ['after', 'inspect("BENCH-FIXED-NEW-OUTPUT");'],
    ['warm', undefined],
  ]
  let fatal
  let reopen = false
  let cardId
  let initial = []
  const server = createServer(async (request, response) => {
    try {
      if (fatal) throw fatal
      assert.equal(request.method, 'POST')
      assert.equal(request.url, '/v1/chat/completions')
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const received = Date.now()
      const bytes = Buffer.concat(chunks)
      const data = JSON.parse(bytes)
      assert.equal(data.model, model)
      assert.equal(data.stream, true)
      const texts = resultTexts(data)
      const rows = reopen ? readRequests : requests
      const step = rows.length
      let phase
      let code
      if (reopen) {
        assert(step <= 3, 'Unexpected recovery request')
        phase = step ? `read-${step}` : 'reopen'
        if (step) assert(texts.at(-1)?.includes('BENCH-READ-OK'), 'Readback marker missing')
        if (step < 3) {
          const marker = JSON.stringify(`BENCH-CHUNK-${workload.position} `)
          if (group === 'C') {
            code = `const blocks = await tools.context_staging_read({id:${JSON.stringify(cardId)}}); inspect(blocks.some(block => block.text.includes(${marker})) ? 'BENCH-READ-OK' : 'BENCH-READ-FAIL');`
          } else {
            const locator = initial[workload.position].match(spill)?.[1]
            const path = locator ? await realpath(locator) : fixture[workload.position].source
            if (locator) {
              const rel = relative(await realpath(spillRoot), path)
              assert(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('../') && (await stat(path)).isFile(), 'Spill locator escaped the isolated directory')
            }
            code = `const result = await tools.read({file_path:${JSON.stringify(path)},limit:1}); inspect(result.lines.some(line => line.text.includes(${marker})) ? 'BENCH-READ-OK' : 'BENCH-READ-FAIL');`
          }
        }
      } else {
        assert(plans[step], 'Unexpected primary request')
        const plan = plans[step]
        phase = plan[0]
        code = plan[1]
        if (phase === 'before') {
          initial = texts.filter(text => /^BENCH-CHUNK-\d+ /.test(text))
          assert.equal(initial.length, workload.calls, `Missing original history (${texts.map(text => text.slice(0, 72)).join(' | ')})`)
        }
        if (phase === 'after' || phase === 'warm') {
          const cards = data.messages.filter(message => message.role === 'user').flatMap(message =>
            typeof message.content === 'string' ? [message.content] : message.content.map(block => block.text ?? '')
          ).filter(text => text.startsWith('Context staging card cs-'))
          assert.equal(cards.length, group === 'C' ? 1 : 0, `Unexpected card count (${texts.at(-1)?.slice(0, 300)})`)
          initial.forEach((text, index) => assert.equal(texts.includes(text), group !== 'C' || !indexes.includes(index), 'Unexpected history replacement'))
          if (group === 'C') cardId = cards[0].match(/Context staging card (cs-[a-f0-9-]+)/)?.[1]
          if (phase === 'warm') assert(texts.at(-1)?.includes('BENCH-FIXED-NEW-OUTPUT'))
        }
      }
      const row = { phase, requestBytes: bytes.length, received, inputTokens: null, outputTokens: null, cachedInputTokens: null,
        prefillMs: null, firstTokenMs: null, firstTextMs: null, totalMs: null, correct: null }
      rows.push(row)
      if (mode === '--real') Object.assign(row, await measureModel(bytes, !reopen && step < 3 ? 'WAIT' : 'ORBIT'))
      row.released = Date.now()
      respond(response, reopen ? 1000 + step : step, code)
    } catch (error) {
      fatal ??= error
      response.writeHead(502).end('Benchmark request stopped')
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const baseURL = `http://127.0.0.1:${server.address().port}/v1`
    await writeFile(patch, JSON.stringify([
      ...['settings', 'llm-deepseek', 'llm-deepseek-account', 'session-title-llm', 'deepseek-auth', 'web-search-deepseek', 'web-deepseek-api', 'llm-retry'].map(id => ({ id, disabled: true })),
      { id: 'tool-registry-native', disabled: true },
      { id: 'tool-registry-ptc', disabled: false },
      { id: 'sandbox-policy', config: { mode: 'danger-full-access', workspaceRoot: cwd } },
      { id: 'ptc-runtime', config: { maxOutputBytes: 9000 } },
      { id: 'agent-default-model', config: { provider: 'gmd', model } },
      { id: 'llm-pi-ai', config: { providers: { gmd: { api: 'openai-completions', baseURL, headers: { Authorization: 'Bearer loopback-fixture' }, models: [{ id: model, contextWindow: 65536, maxTokens }] } } } },
      { insert: [{ id: 'cost-fixture', name: join(import.meta.dirname, 'cost-fixture.js'), config: { tracePath, historyBytes: workload.historyBytes ?? 0 } }] },
      { id: 'context-staging', config: { enabled: group === 'C', autoRecall: false, batchMinTokens: 1, batchMaxTokens: 1, snapshotPath: join(storage, 'snapshots.sqlite') } },
      ...(group === 'A' ? [] : [
        { id: 'spill-policy', config: { maxInlineTokens: 270 } },
        { id: 'spill-local', config: { root: spillRoot, cleanupPeriodDays: 0 } },
      ]),
    ]))
    async function launch(label, args, rows) {
      const launchAt = Date.now()
      const result = await command('/usr/bin/time', ['-lp', node, cli, '--profile', 'headless', '--patch', patch, '--json', ...args], { cwd, env, timeout: 1000000 })
      const elapsedMs = Date.now() - launchAt
      const resources = accounting(result.err)
      await writeFile(join(dir, `${label}-process.json`), JSON.stringify({ cliExit: result.code, signal: result.signal, elapsedMs, resources, requests: rows }))
      if (fatal || result.code !== 0 || rows.length === 0) {
        await writeFile(join(dir, `${label}-stderr.txt`), result.err)
        await writeFile(join(dir, `${label}-stdout.jsonl`), result.out)
      }
      if (fatal) throw new Error(`${group}/${label}: ${fatal.message}`)
      assert.equal(result.code, 0, `${group}/${label}: host exit ${result.code ?? result.signal}`)
      assert(!result.out.includes('sandbox-unavailable'), 'Built-in PTC could not start')
      const session = result.out.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line)).find(event => event.type === 'session')
      const trace = JSON.parse(await readFile(tracePath, 'utf8'))
      return { sessionId: session?.sessionId, summary: hostMetrics(trace, rows, launchAt, elapsedMs, resources, result.code) }
    }
    const primary = await launch('primary', [task], requests)
    assert.equal(requests.length, plans.length)
    assert(primary.sessionId)
    const hostSpill = await directorySize(spillRoot)
    const after = await directorySize(storage)
    reopen = true
    const recovery = await launch('recovery', ['--session-id', primary.sessionId, task], readRequests)
    assert.equal(recovery.sessionId, primary.sessionId)
    return { name: group, installExit: install.code, requests, readRequests, previewHashes: initial.map(digest),
      spillObserved: initial.some(text => spill.test(text)), spillFiles: hostSpill.files, hostSpillBytes: group === 'A' ? null : hostSpill.bytes,
      pluginPersistentBytes: after.bytes - before.bytes, primary: primary.summary, recovery: recovery.summary }
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

function hostMetrics(trace, rows, launchAt, elapsedMs, resources, cliExit) {
  const idle = trace.find(event => event.type === 'idle-start')
  const idleEnd = trace.find(event => event.type === 'idle-end')
  const deltas = (start, end) => start && end ? { elapsedMs: end.at - start.at,
    cpuMs: (end.userCPUTime + end.systemCPUTime - start.userCPUTime - start.systemCPUTime) / 1000,
    blockReads: end.fsRead - start.fsRead, blockWrites: end.fsWrite - start.fsWrite } : null
  return { cliExit, elapsedMs, resources, idle: deltas(idle, idleEnd), startToFirstRequestMs: rows[0].received - launchAt,
    replacements: trace.filter(event => event.type === 'replacement').map(({ seq, startSeq, endSeq }) => ({ seq, startSeq, endSeq })),
    gaps: rows.slice(1).map((row, index) => {
      const previous = rows[index]
      const events = trace.filter(event => event.at >= previous.released && event.at <= row.received)
      const result = events.findLast(event => event.type === 'tool/result')
      const assistant = events.find(event => event.type === 'assistant/message')
      return { phase: row.phase, hostGapMs: row.received - previous.released,
        toolWindow: deltas(assistant, result), resultToRequestMs: result ? row.received - result.at : null }
    }),
  }
}

await main()
