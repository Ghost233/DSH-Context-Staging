import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { delimiter, dirname, join, resolve } from 'node:path'

const real = process.argv.includes('--real')
const cli = process.env.DSH_INSTALL_DIR && resolve(process.env.DSH_INSTALL_DIR, 'lib/bin.js')
assert(cli, 'Set DSH_INSTALL_DIR to the installed DSH CLI package')
const node = process.env.DSH_NODE_EXECUTABLE || process.execPath
const root = await mkdtemp(join(import.meta.dirname, '.quota-acceptance-'))
const bundle = resolve(import.meta.dirname, '..')
const fixturePath = resolve(import.meta.dirname, 'fixture.js')
const probePath = resolve(import.meta.dirname, 'quota-probe.js')
const model = 'summarymodel'
const gateway = 'http://127.0.0.1:54841/v1'
const visible = '02e98a7dd4b06f2c'
const prefix = 'STAGING-QUOTA '
const defaultStages = ['archived-evidence', 'archived-cards', 'inactive-evidence'].map(kind => ({ kind, enabled: true }))
const defaultPolicy = {
  quotaBytes: 2 * 1024 ** 3, warningLowRatio: 0.8, warningHighRatio: 0.9,
  reclaimRatio: 0.95, reclaimTargetRatio: 0.8, stages: defaultStages,
}
const customStages = [
  { kind: 'inactive-evidence', enabled: true },
  { kind: 'archived-cards', enabled: false },
  { kind: 'archived-evidence', enabled: true },
]
const customPolicy = {
  warningLowRatio: 0.7, warningHighRatio: 0.85, reclaimRatio: 0.9, reclaimTargetRatio: 0.75, stages: customStages,
}

if (real) {
  const response = await fetch(`${gateway}/models`, { redirect: 'error', signal: AbortSignal.timeout(5000) })
  assert(response.ok, `GMD model listing returned ${response.status}`)
  const { data } = await response.json()
  assert(data.some(item => item.id === model && item.owned_by === 'ghostmodeldeck'), 'The local GMD route is unavailable')
}

const home = join(root, 'home')
const cwd = join(root, 'workspace')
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
      index, id: `quota-call-${current.requests.length - 1}-${index}`, type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    })) } : { role: 'assistant', content: 'DONE' }
    const chunk = choices => JSON.stringify({ object: 'chat.completion.chunk', id: `quota-fixture-${step}`, created: 0, model, choices })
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
  { id: 'tool-registry-ptc', disabled: true },
  { id: 'agent-default-model', config: { provider: 'gmd', model } },
  { id: 'llm-pi-ai', config: { providers: { gmd: { api: 'openai-completions', baseURL, headers: { Authorization: 'Bearer loopback-fixture' }, models: [{ id: model, contextWindow: 65536, maxTokens: 2048 }] } } } },
  { insert: [
    { id: 'staging-fixture', name: fixturePath, config: {} },
    { id: 'staging-quota-webserver', name: '@deepseek-ai/dsh-host-webserver', config: { host: '127.0.0.1', port: 0 } },
    { id: 'staging-quota-probe', name: probePath },
  ] },
], null, 2))

const toolMessages = request => request.messages.filter(message => message.role === 'tool')
const probeReports = request => toolMessages(request).filter(message => typeof message.content === 'string' && message.content.startsWith(prefix))
  .map(message => JSON.parse(message.content.slice(prefix.length)))
const savedIds = request => toolMessages(request).map(message => /^Saved output (cs-[a-f0-9-]+)\.$/.exec(message.content)?.[1]).filter(Boolean)
const sha256 = async path => createHash('sha256').update(await readFile(path)).digest('hex')

async function run(name, steps, { sessionId, prompt } = {}) {
  current = { name, steps, requests: [], responses: [] }
  conversationSteps = 0
  const effectivePrompt = prompt ?? 'Run the scheduled quota acceptance steps. Never repeat tool output.'
  const args = [cli, '--profile', 'headless', '--patch', patch, '--json', ...(sessionId ? ['--session-id', sessionId] : []), effectivePrompt]
  const child = spawn(node, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 300000 })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', text => { stdout += text })
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
  const [code, signal] = await once(child, 'close')
  await writeFile(join(root, `${name}-stdout.jsonl`), stdout)
  await writeFile(join(root, `${name}-stderr.txt`), stderr)
  await writeFile(join(root, `${name}-requests.json`), JSON.stringify(current.requests, null, 2))
  await writeFile(join(root, `${name}-responses.json`), JSON.stringify(current.responses, null, 2))
  console.log(JSON.stringify({ run: name, code, signal, requests: current.requests.length, responses: current.responses }))
  assert.equal(code, 0, stderr || stdout)
  const entry = stdout.split('\n').find(line => line.startsWith('{"type":"session"'))
  const reportedSessionId = entry ? JSON.parse(entry).sessionId : undefined
  if (sessionId) assert.equal(reportedSessionId, sessionId)
  const last = current.requests.at(-1)
  assert(last, 'The isolated host did not issue a model request')
  return { sessionId: reportedSessionId, requests: current.requests, responses: current.responses, last, reports: probeReports(last), tools: toolMessages(last).map(message => message.content) }
}

const sentinelDir = join(home, 'official-fixture')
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
      '2. Call context_staging_stage with {"conclusion":"The quota fixture confirmed temperature records."}.',
      '3. Call staging_quota_probe with {"action":"status"}.',
      '4. Call staging_quota_probe with {"action":"set-ratio","ratio":0.96}.',
      '5. Call staging_quota_probe with {"action":"status"}.',
      'Then respond only DONE.',
    ].join('\n')
    const result = await run('real', undefined, { prompt })
    assert(result.responses.every(item => item.status === 200), 'Local GMD did not return HTTP 200 for every request')
    assert(savedIds(result.last).length >= 1, 'The real model did not stage a fixture output')
    const reports = result.reports
    const initial = reports.find(report => report.action === 'status')
    assert(initial, 'The real model did not query quota status')
    assert.deepEqual(initial.body.policy, defaultPolicy)
    const changed = reports.filter(report => report.action === 'set-ratio')
    assert(changed.length >= 1, 'The real model did not exercise the quota route')
    assert.equal(changed[0].body.lastReclaim.freedBytes, 0)
    assert.equal(changed[0].body.lastReclaim.reachedTarget, false)
    const final = reports.filter(report => report.action === 'status').at(-1)
    assert.ok(final.body.notices.some(notice => notice.kind === 'warning-low'))
    assert.ok(final.body.notices.some(notice => notice.kind === 'warning-high'))
    assert.equal(final.body.notices.filter(notice => notice.kind === 'reclaim').length, 1)
    assert.equal(final.body.usage.totalBytes, changed[0].body.usage.totalBytes)
    console.log(JSON.stringify({ real: true, mode: 'gmd/summarymodel', responses: result.responses.length, policy: final.body.policy.quotaBytes,
      notices: final.body.notices.map(notice => notice.kind), protectedRunning: true }))
    await assertSentinels('real')
  } else {
    const readId = requests => {
      const id = JSON.stringify(requests.at(-1).messages).match(/Saved output (cs-[a-f0-9-]+)/)?.[1]
      assert(id, 'Saved card ID was not published')
      return [['context_staging_read', { id }]]
    }
    const run1 = await run('first-session', [
      [['staging_fixture', {}]],
      [['context_staging_stage', { conclusion: 'The quota fixture confirmed temperature records.' }]],
      [['staging_quota_probe', { action: 'status' }]],
      [['staging_quota_probe', { action: 'set-ratio', ratio: 0.85 }]],
      [['staging_quota_probe', { action: 'status' }]],
      [['staging_quota_probe', { action: 'set-ratio', ratio: 0.92 }]],
      [['staging_quota_probe', { action: 'status' }]],
      [['staging_quota_probe', { action: 'set-ratio', ratio: 0.96 }]],
      [['staging_quota_probe', { action: 'status' }]],
      [['staging_quota_probe', { action: 'status' }]],
      readId,
    ])
    const sessionA = run1.sessionId
    assert(sessionA, 'First isolated session did not publish an ID')
    const idA = savedIds(run1.last).at(-1)
    assert(idA, 'First isolated session did not save a card')
    const statuses1 = run1.reports.filter(report => report.action === 'status')
    assert.equal(statuses1.length, 5)
    assert.deepEqual(statuses1[0].body.policy, defaultPolicy)
    assert.deepEqual(statuses1[0].body.defaults, defaultPolicy)
    assert.ok(statuses1[0].body.usage.totalBytes > 0)
    assert.equal(statuses1[1].body.level, 1)
    assert.deepEqual(statuses1[1].body.notices.map(notice => notice.kind), ['warning-low'])
    assert.equal(statuses1[2].body.level, 2)
    assert.deepEqual(statuses1[2].body.notices.map(notice => notice.kind), ['warning-low', 'warning-high'])
    const highIds = statuses1[2].body.notices.map(notice => notice.id)
    const setReclaim = run1.reports.filter(report => report.action === 'set-ratio').at(-1)
    assert(setReclaim?.status === 200 && setReclaim.body.lastReclaim, 'Running session reclaim check did not complete')
    assert.equal(setReclaim.body.lastReclaim.freedBytes, 0)
    assert.equal(setReclaim.body.lastReclaim.reachedTarget, false)
    assert.equal(setReclaim.body.lastReclaim.actions.length, 0)
    assert.deepEqual(statuses1[3].body.notices.map(notice => notice.kind), ['warning-low', 'warning-high', 'reclaim'])
    assert.equal(statuses1[3].body.usage.totalBytes, statuses1[0].body.usage.totalBytes)
    assert.deepEqual(statuses1[4].body.notices.map(notice => notice.id), statuses1[3].body.notices.map(notice => notice.id))
    assert.ok(statuses1[3].body.notices.slice(0, 2).every((notice, index) => notice.id === highIds[index]))
    assert(run1.tools.some(text => typeof text === 'string' && text.includes(visible)), 'Running session card lost its display readback')
    await assertSentinels('after first session')
    console.log(JSON.stringify({ run: 'first-session', defaults: defaultPolicy.quotaBytes, warnings: ['warning-low', 'warning-high'],
      duplicateNotices: false, runningProtected: true, readback: true, notices: statuses1[3].body.notices.map(notice => notice.kind) }))

    const run2 = await run('second-session', [
      [['staging_quota_probe', { action: 'update', policy: { quotaBytes: defaultPolicy.quotaBytes } }]],
      [['staging_fixture', {}]],
      [['context_staging_stage', { conclusion: 'The second isolated quota session.' }]],
      [['staging_quota_probe', { action: 'status' }]],
      [['staging_quota_probe', { action: 'archive', sessionId: sessionA }]],
      [['staging_quota_probe', { action: 'set-ratio', ratio: 0.96 }]],
      [['staging_quota_probe', { action: 'status' }]],
      [['staging_quota_probe', { action: 'update', policy: customPolicy }]],
      [['staging_quota_probe', { action: 'status' }]],
      [['staging_quota_probe', { action: 'reset' }]],
      [['staging_quota_probe', { action: 'status' }]],
    ])
    const sessionB = run2.sessionId
    assert(sessionB && sessionB !== sessionA, 'Second run reused the first session')
    const statuses2 = run2.reports.filter(report => report.action === 'status')
    assert.equal(statuses2.length, 4)
    const reclaim2 = run2.reports.find(report => report.action === 'set-ratio' && report.status === 200 && report.body.lastReclaim?.freedBytes > 0)
    assert(reclaim2, 'Archived session reclaim did not release plugin data')
    assert.equal(reclaim2.body.lastReclaim.reachedTarget, true)
    assert.deepEqual(reclaim2.body.lastReclaim.actions.map(action => [action.kind, action.sessionId]), [['archived-cards', sessionA]])
    assert.ok(reclaim2.body.usage.totalBytes <= reclaim2.body.policy.quotaBytes * reclaim2.body.policy.reclaimTargetRatio)
    assert(statuses2[1].body.usage.totalBytes <= reclaim2.body.policy.quotaBytes * reclaim2.body.policy.reclaimTargetRatio)
    const customUpdate = run2.reports.find(report => report.action === 'update' && report.status === 200 && report.body.policy.warningLowRatio === 0.7)
    assert(customUpdate, 'Custom space policy update was not accepted')
    assert.equal(customUpdate.body.policy.warningLowRatio, 0.7)
    assert.deepEqual(customUpdate.body.policy.stages, customStages)
    assert.deepEqual(statuses2[2].body.policy.stages, customStages)
    const reset = run2.reports.find(report => report.action === 'reset')
    assert.equal(reset.status, 200)
    assert.deepEqual(reset.body.policy, defaultPolicy)
    assert.deepEqual(statuses2[3].body.policy, defaultPolicy)
    assert.equal(statuses2[1].body.usage.totalBytes < statuses2[0].body.usage.totalBytes, true)
    await assertSentinels('after second session')
    console.log(JSON.stringify({ run: 'second-session', reclaimed: reclaim2.body.lastReclaim.actions.map(action => [action.kind, action.sessionId]),
      freedBytes: reclaim2.body.lastReclaim.freedBytes, reachedTarget: reclaim2.body.lastReclaim.reachedTarget,
      customOrderPersisted: true, restoredDefaults: true, officialSentinelsUnchanged: true }))

    const run3 = await run('reopen-first', [
      [['staging_quota_probe', { action: 'status' }]],
      [['staging_quota_probe', { action: 'usage' }]],
      [['context_staging_read', { id: idA }]],
    ], { sessionId: sessionA })
    const status3 = run3.reports.find(report => report.action === 'status')
    assert.deepEqual(status3.body.policy, defaultPolicy)
    const usage3 = run3.reports.find(report => report.action === 'usage')
    assert.ok(usage3.body.sessions.some(row => row.sessionId === sessionB), 'Running session B plugin data was not protected')
    assert.ok(!usage3.body.sessions.some(row => row.sessionId === sessionA), 'Archived session A plugin data remained')
    assert(run3.tools.some(text => typeof text === 'string' && /historical card may have been deleted/i.test(text)), 'Deleted card was not reported on reopen')
    await assertSentinels('after reopen')
    console.log(JSON.stringify({ run: 'reopen-first', hostSessionReopened: true, cardMissing: true, runningSessionRetained: true,
      defaultsPersisted: true, officialSentinelsUnchanged: true, artifacts: root }))
  }
} finally {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
}
