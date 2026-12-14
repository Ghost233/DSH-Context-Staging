import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { delimiter, dirname, join, resolve } from 'node:path'

const real = process.argv.includes('--real')
const cli = process.env.DSH_INSTALL_DIR && resolve(process.env.DSH_INSTALL_DIR, 'lib/bin.js')
assert(cli, 'Set DSH_INSTALL_DIR to the installed DSH CLI package')
const node = process.env.DSH_NODE_EXECUTABLE || process.execPath
const root = await mkdtemp(join(import.meta.dirname, '.quota-pause-acceptance-'))
const bundle = resolve(import.meta.dirname, '..')
const fixturePath = resolve(import.meta.dirname, 'fixture.js')
const probePath = resolve(import.meta.dirname, 'quota-probe.js')
const model = 'summarymodel'
const gateway = 'http://127.0.0.1:54841/v1'
const visible = '02e98a7dd4b06f2c'
const prefix = 'STAGING-QUOTA '
const stagesOff = [
  { kind: 'archived-evidence', enabled: false },
  { kind: 'archived-cards', enabled: false },
  { kind: 'inactive-evidence', enabled: false },
]

if (real) {
  const response = await fetch(`${gateway}/models`, { redirect: 'error', signal: AbortSignal.timeout(5000) })
  assert(response.ok, `GMD model listing returned ${response.status}`)
  const { data } = await response.json()
  assert(data.some(item => item.id === model && item.owned_by === 'ghostmodeldeck'), 'The local GMD route is unavailable')
}

const toolMessages = request => request.messages.filter(message => message.role === 'tool')
const probeReports = request => toolMessages(request).filter(message => typeof message.content === 'string' && message.content.startsWith(prefix))
  .map(message => JSON.parse(message.content.slice(prefix.length)))
const savedIds = request => toolMessages(request).map(message => /^Saved output (cs-[a-f0-9-]+)\.$/.exec(message.content)?.[1]).filter(Boolean)
function result(request, name) {
  const ids = new Set(request.messages.flatMap(message => message.tool_calls ?? []).filter(call => call.function.name === name).map(call => call.id))
  const content = request.messages.findLast(message => message.role === 'tool' && ids.has(message.tool_call_id))?.content
  return typeof content === 'string' ? content : JSON.stringify(content)
}
const sha256 = async path => createHash('sha256').update(await readFile(path)).digest('hex')

async function openEnvironment(label) {
  const base = join(root, label)
  const home = join(base, 'home')
  const cwd = join(base, 'workspace')
  await mkdir(home, { recursive: true })
  await mkdir(cwd, { recursive: true })
  const env = {
    PATH: [join(dirname(node), 'bin'), dirname(node), process.env.PATH ?? '/usr/bin:/bin'].join(delimiter),
    HOME: home, TMPDIR: home, DSH_HOME: home, DSH_AGENTS_HOME: home, DSH_TELEMETRY_DISABLED: '1',
    NO_PROXY: '127.0.0.1', XDG_CACHE_HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
    npm_config_store_dir: join(home, 'pnpm-store'),
  }
  const install = spawn(node, [cli, 'plugin', '--profile', 'headless', 'add', `link:${bundle}`, '--offline', '--ignore-scripts'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 })
  let installLog = ''
  install.stdout.on('data', text => { installLog += text })
  install.stderr.on('data', text => { installLog += text })
  const [installCode] = await once(install, 'close')
  await writeFile(join(base, 'install.txt'), installLog)
  assert.equal(installCode, 0, installLog)
  const profile = JSON.parse(await readFile(join(home, 'profiles', 'headless', 'package.json'), 'utf8'))
  assert(profile.dsh.profile.bundles.includes('dsh-context-staging'))
  let current
  let conversationSteps = 0
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.method, 'POST')
      assert.equal(request.url, '/v1/chat/completions')
      const parts = []
      for await (const part of request) parts.push(part)
      const bytes = Buffer.concat(parts)
      const data = JSON.parse(bytes)
      assert.equal(data.model, model)
      current.requests.push(data)
      if (real) {
        const upstream = await fetch(`${gateway}/chat/completions`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: bytes,
          redirect: 'error', signal: AbortSignal.timeout(120000),
        })
        response.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('Content-Type') || 'text/plain' })
        const chunks = []
        for await (const chunk of upstream.body) { chunks.push(chunk); response.write(chunk) }
        const wire = Buffer.concat(chunks).toString()
        const usages = wire.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)).usage).filter(Boolean)
        current.responses.push({ status: upstream.status, usage: usages.at(-1) ?? null })
        response.end()
        return
      }
      const step = current.steps[conversationSteps++]
      let calls = typeof step === 'function' ? step(current.requests) : step
      calls ??= []
      const delta = calls.length ? { role: 'assistant', tool_calls: calls.map(([name, args], index) => ({
        index, id: `pause-call-${current.requests.length - 1}-${index}`, type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      })) } : { role: 'assistant', content: 'DONE' }
      const chunk = choices => JSON.stringify({ object: 'chat.completion.chunk', id: `pause-fixture-${step}`, created: 0, model, choices })
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(`data: ${chunk([{ index: 0, delta, finish_reason: null }])}\n\n`)
      response.end(`data: ${chunk([{ index: 0, delta: {}, finish_reason: calls.length ? 'tool_calls' : 'stop' }])}\n\ndata: [DONE]\n\n`)
    } catch (error) {
      if (response.headersSent) response.destroy()
      else response.writeHead(500).end(error.message)
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseURL = `http://127.0.0.1:${server.address().port}/v1`
  const patch = join(home, 'acceptance.yml')
  await writeFile(patch, JSON.stringify([
    ...['settings', 'llm-deepseek', 'llm-deepseek-account', 'session-title-llm', 'deepseek-auth', 'web-search-deepseek', 'web-deepseek-api', 'llm-retry'].map(id => ({ id, disabled: true })),
    { id: 'tool-registry-native', disabled: false },
    { id: 'tool-registry-ptc', disabled: true },
    { id: 'agent-default-model', config: { provider: 'gmd', model } },
    { id: 'llm-pi-ai', config: { providers: { gmd: { api: 'openai-completions', baseURL, headers: { Authorization: 'Bearer loopback-fixture' }, models: [{ id: model, contextWindow: 65536, maxTokens: 2048 }] } } } },
    { insert: [
      { id: 'staging-fixture', name: fixturePath, config: {} },
      { id: 'staging-quota-webserver', name: '@deepseek-ai/dsh-host-webserver', config: { host: '127.0.0.1', port: 0 } },
      { id: 'staging-quota-probe', name: probePath },
    ] },
    { id: 'spill-policy', config: { maxInlineTokens: 500 } },
    { id: 'spill-local', config: { root: join(home, 'spill'), cleanupPeriodDays: 0 } },
  ], null, 2))
  async function run(name, { steps, sessionId, prompt } = {}) {
    current = { name, steps, requests: [], responses: [] }
    conversationSteps = 0
    const effectivePrompt = prompt ?? 'Run the scheduled quota pause acceptance steps. Never repeat tool output.'
    const args = [cli, '--profile', 'headless', '--patch', patch, '--json', ...(sessionId ? ['--session-id', sessionId] : []), effectivePrompt]
    const child = spawn(node, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 300000 })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', text => { stdout += text })
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
    const [code, signal] = await once(child, 'close')
    await writeFile(join(base, `${name}-stdout.jsonl`), stdout)
    await writeFile(join(base, `${name}-stderr.txt`), stderr)
    await writeFile(join(base, `${name}-requests.json`), JSON.stringify(current.requests, null, 2))
    await writeFile(join(base, `${name}-responses.json`), JSON.stringify(current.responses, null, 2))
    console.log(JSON.stringify({ run: `${label}/${name}`, code, signal, requests: current.requests.length, responses: current.responses }))
    assert.equal(code, 0, stderr || stdout)
    const entry = stdout.split('\n').find(line => line.startsWith('{"type":"session"'))
    const reportedSessionId = entry ? JSON.parse(entry).sessionId : undefined
    if (sessionId) assert.equal(reportedSessionId, sessionId)
    const last = current.requests.at(-1)
    assert(last, 'The isolated host did not issue a model request')
    return {
      sessionId: reportedSessionId, requests: current.requests, responses: current.responses, last,
      reports: probeReports(last), tools: toolMessages(last).map(message => message.content),
    }
  }
  async function close() {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
  return { base, home, env, patch, run, close }
}

const sentinelDir = join(root, 'official-fixture')
await mkdir(sentinelDir, { recursive: true })
const sentinelSession = join(sentinelDir, 'session-sentinel.jsonl')
const sentinelSpill = join(sentinelDir, 'spill-sentinel.txt')
await writeFile(sentinelSession, '{"official":"session-sentinel"}\n')
await writeFile(sentinelSpill, 'official spill sentinel\n')
const beforeSentinel = {
  session: { hash: await sha256(sentinelSession), mtime: (await stat(sentinelSession)).mtimeMs },
  spill: { hash: await sha256(sentinelSpill), mtime: (await stat(sentinelSpill)).mtimeMs },
}
async function assertSentinels(label) {
  assert.equal(await sha256(sentinelSession), beforeSentinel.session.hash, `${label}: official session sentinel changed`)
  assert.equal((await stat(sentinelSession)).mtimeMs, beforeSentinel.session.mtime, `${label}: official session sentinel touched`)
  assert.equal(await sha256(sentinelSpill), beforeSentinel.spill.hash, `${label}: official spill sentinel changed`)
  assert.equal((await stat(sentinelSpill)).mtimeMs, beforeSentinel.spill.mtime, `${label}: official spill sentinel touched`)
}

try {
  if (real) {
    const prompt = [
      'Use these tools in order, one step at a time. Never repeat tool output or write any records in your responses.',
      '1. Call staging_fixture with {}.',
      '2. Call context_staging_stage with {"conclusion":"The first quota pause fixture card was saved."}.',
      '3. Call staging_quota_probe with {"action":"update","policy":{"stages":[{"kind":"archived-evidence","enabled":false},{"kind":"archived-cards","enabled":false},{"kind":"inactive-evidence","enabled":false}]}}.',
      '4. Call staging_quota_probe with {"action":"set-ratio","ratio":0.6}.',
      '5. Call staging_fixture with {}.',
      '6. Call context_staging_stage with {"conclusion":"The second quota pause fixture card caused a single overshoot."}.',
      '7. Call staging_quota_probe with {"action":"status"}.',
      '8. Call staging_fixture with {}.',
      '9. Call context_staging_stage with {"conclusion":"This third card must not replace the result while paused."}.',
      '10. Call staging_quota_probe with {"action":"update","policy":{"quotaBytes":2147483648}}.',
      '11. Call staging_fixture with {}.',
      '12. Call context_staging_stage with {"conclusion":"The fourth fixture card resumed after increasing the quota."}.',
      'Then respond only DONE.',
    ].join('\n')
    const env = await openEnvironment('real-expand')
    try {
      const result = await env.run('real-expand', { prompt })
      assert(result.responses.every(item => item.status === 200), 'Local GMD did not return HTTP 200 for every request')
      const reports = result.reports
      const statuses = reports.filter(report => report.action === 'status')
      assert(statuses.length >= 1 && statuses.some(report => report.body.paused === true), 'Real model did not observe the paused state')
      const setRatio = reports.find(report => report.action === 'set-ratio' && report.status === 200)
      assert(setRatio && setRatio.body.paused === false, 'Real model did not configure the quota before the oversized write')
      const finalUpdate = reports.filter(report => report.action === 'update' && report.body.policy.quotaBytes === 2 * 1024 ** 3).at(-1)
      assert(finalUpdate && finalUpdate.body.paused === false, 'Real model did not resume after increasing the quota')
      assert(finalUpdate.body.notices.some(notice => notice.kind === 'resumed'), 'Real resume notice missing')
      assert(savedIds(result.last).length >= 3, 'Real model did not retain and resume card staging')
      assert(result.tools.some(text => typeof text === 'string' && /Context staging is paused/i.test(text)), 'Real paused rejection was not reported to the model')
      assert(JSON.stringify(result.last).includes('Full formatted result stored at:'), 'Official spill preview was not retained while paused')
      await assertSentinels('real-expand')
      console.log(JSON.stringify({ real: true, mode: 'gmd/summarymodel', responses: result.responses.length, cards: savedIds(result.last).length,
        statuses: statuses.map(report => report.body.paused), pausedNotice: true, resumed: true, officialPreviewRetained: true, artifacts: root }))
    } finally {
      await env.close()
    }
  } else {
    const env = await openEnvironment('expand')
    try {
      const steps = [
        [['staging_fixture', {}]],
        [['context_staging_stage', { conclusion: 'The quota pause fixture confirmed temperature records.' }]],
        [['staging_quota_probe', { action: 'update', policy: { stages: stagesOff } }]],
        [['staging_quota_probe', { action: 'set-ratio', ratio: 0.6 }]],
        [['staging_fixture', {}]],
        [['context_staging_stage', { conclusion: 'The second fixture also confirmed temperature records.' }]],
        [['staging_quota_probe', { action: 'status' }]],
        requests => {
          const id = savedIds(requests.at(-1)).at(-1)
          assert(id, 'The overshoot card was not published for readback')
          return [['context_staging_read', { id }]]
        },
        [['staging_fixture', {}]],
        [['context_staging_stage', { conclusion: 'This third card must remain in context while paused.' }]],
        [['staging_quota_probe', { action: 'status' }]],
        requests => {
          const preview = result(requests.at(-1), 'staging_fixture')
          const locator = preview?.match(/Full formatted result stored at: (.+?)\. Use read/)?.[1]
          assert(locator, 'Official spill locator missing while paused')
          return [['read', { file_path: locator }]]
        },
        [['staging_quota_probe', { action: 'status' }]],
        [['staging_quota_probe', { action: 'update', policy: { quotaBytes: 2 * 1024 ** 3 } }]],
        [['staging_fixture', {}]],
        [['context_staging_stage', { conclusion: 'After increasing the quota the fixture staged again.' }]],
        [],
      ]
      const run = await env.run('expand', { steps })
      const requests = run.requests
      const reports = run.reports
      assert.deepEqual(reports.map(report => report.action), ['update', 'set-ratio', 'status', 'status', 'status', 'update'])
      assert.deepEqual(reports[0].body.policy.stages, stagesOff)
      assert.equal(reports[0].body.paused, false)
      assert.equal(reports[1].body.paused, false)
      const statuses = reports.filter(report => report.action === 'status')
      assert.equal(statuses.length, 3)
      const overshoot = statuses[0].body.usage.totalBytes
      assert.ok(overshoot > reports[1].body.usage.totalBytes)
      for (const status of statuses) {
        assert.equal(status.status, 200)
        assert.equal(status.body.paused, true)
        assert.equal(status.body.usage.totalBytes, overshoot)
        assert.ok(status.body.usage.totalBytes > status.body.policy.quotaBytes)
        assert.deepEqual(status.body.lastReclaim.actions, [])
        assert.equal(status.body.lastReclaim.freedBytes, 0)
        assert.equal(status.body.lastReclaim.reachedTarget, false)
        assert.equal(status.body.notices.filter(notice => notice.kind === 'paused').length, 1)
      }
      const recovered = reports.filter(report => report.action === 'update').at(-1)
      assert.equal(recovered.status, 200)
      assert.equal(recovered.body.policy.quotaBytes, 2 * 1024 ** 3)
      assert.equal(recovered.body.paused, false)
      assert.equal(recovered.body.notices.filter(notice => notice.kind === 'paused').length, 1)
      assert.equal(recovered.body.notices.filter(notice => notice.kind === 'resumed').length, 1)
      const ids = savedIds(run.last)
      assert.equal(ids.length, 3)
      assert.equal(new Set(ids).size, 3)
      const preview2 = result(requests[5], 'staging_fixture')
      assert(preview2.includes('Full formatted result stored at: '), 'Official spill did not externalize the fixture preview')
      assert(!preview2.includes(visible), 'Official spill preview unexpectedly retained the omitted marker')
      assert.equal(result(requests[8], 'context_staging_read'), preview2, 'Saved card readback changed while paused')
      const preview3 = result(requests[9], 'staging_fixture')
      assert(preview3.includes('Full formatted result stored at: '), 'The paused request did not keep the official preview')
      assert.match(result(requests[10], 'context_staging_stage'), /paused/i)
      assert.equal(result(requests[10], 'staging_fixture'), preview3, 'Paused staging removed the source tool result')
      assert.equal(savedIds(requests[10]).length, 2, 'Paused staging saved a new card')
      const hostRead = result(requests[12], 'read')
      assert(hostRead.includes(visible), 'Host native read did not retrieve the spilled original while paused')
      assert(hostRead.includes('Output was truncated'), 'Host native read lost the fixture truncation notice')
      assert(JSON.stringify(run.last).includes(`Context staging card ${ids[1]}`), 'The single overshoot card was not retained')
      assert(run.tools.some(text => typeof text === 'string' && /Context staging is paused/i.test(text)))
      await assertSentinels('expand')
      console.log(JSON.stringify({
        run: 'expand', pausedAfterOvershoot: true, retainedOvershootCard: ids[1], blockedSourcePreserved: true,
        readbackWhilePaused: true, hostReadWhilePaused: true, officialSpillPreviewRetained: true,
        resumedWithoutRestart: true, cards: ids.length, notices: recovered.body.notices.map(notice => notice.kind), artifacts: env.base,
      }))
    } finally {
      await env.close()
    }

    const releaseEnv = await openEnvironment('release')
    try {
      const seed = await releaseEnv.run('seed', { steps: [
        [['staging_fixture', {}]],
        [['context_staging_stage', { conclusion: 'The archived session stored its quota fixture card.' }]],
        [['staging_quota_probe', { action: 'update', policy: { stages: stagesOff } }]],
        [['staging_quota_probe', { action: 'set-ratio', ratio: 0.6 }]],
        [],
      ] })
      const sessionA = seed.sessionId
      assert(sessionA, 'Seed session did not publish an ID')
      const seedRuns = probeReports(seed.last)
      assert.equal(seedRuns[0].body.paused, false)
      assert.equal(seedRuns[1].body.paused, false)
      const released = await releaseEnv.run('release', { steps: [
        [['staging_quota_probe', { action: 'archive', sessionId: sessionA }]],
        [['staging_fixture', {}]],
        [['context_staging_stage', { conclusion: 'The running session overfilled storage while all reclaim stages were closed.' }]],
        requests => {
          const id = savedIds(requests.at(-1)).at(-1)
          assert(id, 'Release fixture card was not published')
          return [['context_staging_read', { id }]]
        },
        [['staging_quota_probe', { action: 'status' }]],
        [['staging_quota_probe', { action: 'delete-session', sessionId: sessionA }]],
        [['staging_quota_probe', { action: 'status' }]],
        [['staging_fixture', {}]],
        [['context_staging_stage', { conclusion: 'After releasing old plugin data a new card resumes without restart.' }]],
        [],
      ] })
      const reports = released.reports
      assert.deepEqual(reports.map(report => report.action), ['archive', 'status', 'delete-session', 'status'])
      const paused = reports[1]
      assert.equal(paused.status, 200)
      assert.equal(paused.body.paused, true)
      assert.equal(paused.body.notices.filter(notice => notice.kind === 'paused').length, 1)
      const cleanup = reports[2]
      assert.equal(cleanup.status, 200)
      assert.ok(cleanup.body.totalBytes < paused.body.usage.totalBytes)
      const resumed = reports[3]
      assert.equal(resumed.status, 200)
      assert.equal(resumed.body.paused, false)
      assert.ok(resumed.body.usage.totalBytes <= resumed.body.policy.quotaBytes)
      assert.equal(resumed.body.notices.filter(notice => notice.kind === 'resumed').length, 1)
      const ids = savedIds(released.last)
      assert.equal(ids.length, 2)
      assert.equal(new Set(ids).size, 2)
      const preview = result(released.requests[2], 'staging_fixture')
      assert.equal(result(released.requests[4], 'context_staging_read'), preview, 'Saved card readback failed while paused')
      assert.match(result(released.last, 'context_staging_stage'), /^Saved output cs-/, 'Resumed staging did not succeed through the same isolated host')
      await assertSentinels('release')
      console.log(JSON.stringify({
        run: 'release', pausedAfterOvershoot: true, readbackWhilePaused: true,
        releasedBytes: paused.body.usage.totalBytes - cleanup.body.totalBytes, resumedWithoutRestart: true,
        cards: ids.length, notices: resumed.body.notices.map(notice => notice.kind), artifacts: releaseEnv.base,
      }))
    } finally {
      await releaseEnv.close()
    }
  }
} finally {
  console.log(JSON.stringify({ artifacts: root }))
}
