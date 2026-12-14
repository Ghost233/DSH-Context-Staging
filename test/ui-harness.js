import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { cp, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { delimiter, dirname, join, resolve } from 'node:path'

export const model = 'summarymodel'
export const visible = '02e98a7dd4b06f2c'
export const sha256 = value => createHash('sha256').update(value).digest('hex')

export async function runCommand(executable, args, { cwd, env = process.env, timeout = 120000 } = {}) {
  const started = performance.now()
  const child = spawn(executable, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', text => { stdout += text })
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
  const [code, signal] = await once(child, 'close')
  return { code, signal, stdout, stderr, elapsedMs: Math.round(performance.now() - started) }
}

export function isolatedEnv(home) {
  const toolPath = dirname(process.env.DSH_NODE_EXECUTABLE || process.execPath)
  return {
    PATH: [join(toolPath, 'bin'), toolPath, process.env.PATH ?? '/usr/bin:/bin'].join(delimiter),
    HOME: home, TMPDIR: home, DSH_HOME: home, DSH_AGENTS_HOME: home, DSH_TELEMETRY_DISABLED: '1',
    NO_PROXY: '127.0.0.1,localhost,::1', no_proxy: '127.0.0.1,localhost,::1',
    XDG_CACHE_HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
    npm_config_store_dir: join(home, 'pnpm-store'), npm_config_offline: 'true',
  }
}

export function hostCli() {
  const cli = process.env.DSH_INSTALL_DIR && resolve(process.env.DSH_INSTALL_DIR, 'lib/bin.js')
  assert(cli, 'Set DSH_INSTALL_DIR to the installed DSH CLI package')
  const node = process.env.DSH_NODE_EXECUTABLE || process.execPath
  return { cli, node }
}

export async function copyTree(source, destination) {
  await cp(source, destination, { recursive: true, filter: path => !path.includes('/.git/') })
}

export async function findSessionId(home) {
  const sessionsRoot = join(home, 'sessions')
  const entries = await readdir(sessionsRoot)
  for (const workspaceDir of entries) {
    const sessions = await readdir(join(sessionsRoot, workspaceDir))
    const session = sessions.find(name => name.startsWith('session-'))
    if (session) return session
  }
  throw new Error('No synthetic session found under ' + sessionsRoot)
}

export async function writeWorkspaceState(home, workspacePath, sessionId, workspaceId = '774a717b-e9dd-4f2f-aaf0-1b73c84423dd') {
  const state = {
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: [workspaceId], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: {
      workspaces: {
        [workspaceId]: {
          path: workspacePath, title: 'workspace', sessionIds: [sessionId],
          createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z',
        },
      },
    },
  }
  await mkdir(join(home, 'storages'), { recursive: true })
  await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify(state, null, 2))
}

export async function prepareWebHome({ sourceHome, home, sessionId, workspacePath, bundle, artifactsRoot }) {
  await copyTree(sourceHome, home)
  for (const removable of ['profiles', 'node-compile-cache', 'pnpm', 'acceptance.yml']) {
    await rm(join(home, removable), { recursive: true, force: true })
  }
  const { cli, node } = hostCli()
  const env = isolatedEnv(home)
  await mkdir(workspacePath, { recursive: true })
  const install = await runCommand(node, [cli, 'plugin', '--profile', 'web', 'add', 'link:' + bundle, '--offline', '--ignore-scripts'], {
    cwd: workspacePath, env, timeout: 60000,
  })
  if (artifactsRoot) await writeFile(join(artifactsRoot, 'install.log'), install.stdout + install.stderr)
  assert.equal(install.code, 0, install.stderr || install.stdout)
  const profile = JSON.parse(await readFile(join(home, 'profiles', 'web', 'package.json'), 'utf8'))
  assert(profile.dsh.profile.bundles.includes('dsh-context-staging'))
  await writeWorkspaceState(home, workspacePath, sessionId)
  return { install, env }
}

export function seedLongCards(home, sessionId) {
  const dbPath = join(home, 'storages', 'context-staging', 'snapshots.sqlite')
  const db = new DatabaseSync(dbPath)
  const hash = text => createHash('sha256').update(text).digest('hex')
  const now = Date.now()
  const lines = Array.from({ length: 140 }, (_, i) => 'synthetic log line ' + String(i + 1).padStart(3, '0') + ' temperature sample value=' + (i * 7 % 100))
  const notice = '(Omitted 123 bytes. Full formatted result stored at: /synthetic/opaque-spill.txt. Use read with offset/limit, or grep this path to search within it.)'
  const blocks = [
    { type: 'text', text: lines.join('\n') + '\n' + notice },
    { type: 'text', text: 'second block synthetic content\n' },
  ]
  const bodyText = JSON.stringify(blocks)
  const bodyHash = hash(bodyText)
  const longId = 'cs-11111111-2222-4333-8444-555555555555'
  const switchId = 'cs-44444444-5555-4666-8777-888888888888'
  const insertSnapshot = db.prepare('INSERT OR REPLACE INTO snapshots (session_id, id, source_seq, content, card, created_at) VALUES (?, ?, ?, ?, ?, ?)')
  const insertBody = db.prepare('INSERT OR REPLACE INTO snapshot_bodies (session_id, sha256, content) VALUES (?, ?, ?)')
  try {
    insertBody.run(sessionId, bodyHash, bodyText)
    insertSnapshot.run(sessionId, longId, 17, JSON.stringify({
      kind: 'output', title: '合成长日志卡片', task: 'temperature', conclusion: 'Long synthetic log retained for sidebar readback.',
      carry: ['Synthetic unverified constraint for sidebar display.'], positions: [21], ranges: [{ startSeq: 17, endSeq: 21 }],
      benefit: { before: 4000, after: 200, saved: 3800, ratio: 0.95 }, output: { snapshotHash: bodyHash },
    }), 'Context staging card ' + longId + '\nLong synthetic log retained for sidebar readback.', now)
    const switchBody = JSON.stringify([{ type: 'text', text: 'second synthetic card evidence line 1\nline 2\n' }])
    const switchHash = hash(switchBody)
    insertBody.run(sessionId, switchHash, switchBody)
    insertSnapshot.run(sessionId, switchId, 17, JSON.stringify({
      kind: 'output', title: '切换目标卡片', task: 'temperature', conclusion: 'Second synthetic card for sidebar switching.',
      carry: [], positions: [21], ranges: [{ startSeq: 17, endSeq: 21 }],
      benefit: { before: 100, after: 50, saved: 50, ratio: 0.5 }, output: { snapshotHash: switchHash },
    }), 'Context staging card ' + switchId + '\nSecond synthetic card for sidebar switching.', now)
  } finally {
    db.close()
  }
  return { longId, switchId, longLines: lines.length, notice }
}

export function readCardGraph(home, sessionId) {
  const dbPath = join(home, 'storages', 'context-staging', 'snapshots.sqlite')
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rows = db.prepare('SELECT id, content FROM snapshots WHERE session_id = ?').all(sessionId)
      .map(row => ({ id: row.id, content: JSON.parse(row.content) }))
    const parent = new Map()
    for (const row of rows) for (const child of row.content.children ?? []) parent.set(child, row.id)
    const roots = rows.filter(row => !parent.has(row.id) && Array.isArray(row.content.children) && row.content.children.length)
    assert.equal(roots.length, 1, 'Expected one synthetic root parent card')
    const root = roots[0]
    const middle = rows.find(row => row.id === root.content.children.find(id => {
      const candidate = rows.find(item => item.id === id)
      return candidate?.content.children?.length
    }))
    const leaves = rows.filter(row => parent.get(row.id) === middle.id)
    const other = rows.find(row => parent.get(row.id) === root.id && row.id !== middle.id)
    assert(middle && leaves.length >= 2 && other, 'Expected three nested card layers plus sibling')
    return {
      rootId: root.id, middleId: middle.id, leafIds: leaves.map(row => row.id), siblingId: other.id,
      conclusions: {
        root: 'Root conclusion for nested drilldown.',
        middle: 'Combined temperature checks resolved the fixture question.',
        leafA: 'Investigation A reached its local finding.',
        leafB: 'Investigation B reached its local finding.',
        sibling: 'Investigation C reached its local finding.',
      },
    }
  } finally {
    db.close()
  }
}

export function baseOverlayRows(baseURL, snapshotPath) {
  return [
    ...['llm-deepseek', 'llm-deepseek-account', 'session-title-llm', 'deepseek-auth', 'web-search-deepseek', 'web-deepseek-api', 'llm-retry']
      .map(id => ({ id, disabled: true })),
    { id: 'agent-default-model', config: { provider: 'gmd', model } },
    { id: 'llm-pi-ai', config: { providers: { gmd: { api: 'openai-completions', baseURL, headers: { Authorization: 'Bearer loopback-fixture' }, models: [{ id: model, contextWindow: 65536, maxTokens: 2048 }] } } } },
    { id: 'context-staging', config: { enabled: true, autoStage: true, autoRecall: false, snapshotPath, batchMinTokens: 1, batchMaxTokens: 1 } },
  ]
}

export async function writePatch(home, name, rows) {
  const path = join(home, name)
  await writeFile(path, JSON.stringify(rows, null, 2))
  return path
}

export async function startScriptedResponder({ reply = 'T9-BROWSE-ACK' } = {}) {
  const requests = []
  const server = createServer(async (request, response) => {
    try {
      if (request.method === 'GET' && request.url === '/v1/models') {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ object: 'list', data: [{ id: model, object: 'model', owned_by: 'ghost-local-scripted' }] }))
        return
      }
      if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
        response.writeHead(404).end('not a scripted local route')
        return
      }
      const parts = []
      for await (const part of request) parts.push(part)
      const raw = Buffer.concat(parts)
      const parsed = JSON.parse(raw.toString('utf8'))
      requests.push({ raw, parsed, headers: request.headers, at: Date.now() })
      const chunk = payload => 'data: ' + JSON.stringify({ id: 't9-local', object: 'chat.completion.chunk', created: 0, model, choices: [{ index: 0, ...payload }] }) + '\n\n'
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(chunk({ delta: { role: 'assistant', content: reply }, finish_reason: null }))
      response.end(chunk({ delta: {}, finish_reason: 'stop' }) + 'data: [DONE]\n\n')
    } catch (error) {
      if (response.headersSent) response.destroy()
      else response.writeHead(500).end(error.message)
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  return {
    baseURL: 'http://127.0.0.1:' + port + '/v1',
    requests,
    close: async () => {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

export async function startWebServer({ home, workspacePath, patchPath, label, logDir, env }) {
  const { cli, node } = hostCli()
  const child = spawn(node, [cli, '--profile', 'web', '--patch', patchPath, '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    cwd: workspacePath, env, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', text => { stdout += text })
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
  const started = performance.now()
  let url
  while (performance.now() - started < 60000) {
    const match = (stdout + '\n' + stderr).match(/https?:\/\/127\.0\.0\.1:\d+\/\?token=\S+/)
    if (match) { url = match[0]; break }
    if (child.exitCode !== null) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const sanitize = text => text.replace(/token=\S+/g, 'token=<redacted>')
  if (logDir) {
    await writeFile(join(logDir, label + '-stdout.log'), sanitize(stdout))
    await writeFile(join(logDir, label + '-stderr.log'), sanitize(stderr))
  }
  if (!url) {
    try { child.kill('SIGKILL') } catch {}
    throw new Error('DSH Web did not announce an isolated URL: ' + sanitize(stderr || stdout))
  }
  let stopped
  return {
    url, origin: new URL(url).origin, pid: child.pid,
    stop: async () => {
      if (stopped) return stopped
      if (child.exitCode === null) {
        child.kill('SIGTERM')
        await Promise.race([once(child, 'close'), new Promise(resolve => setTimeout(resolve, 5000))])
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        await Promise.race([once(child, 'close'), new Promise(resolve => setTimeout(resolve, 1000))])
      }
      stopped = { pid: child.pid, code: child.exitCode, signal: child.signalCode }
      return stopped
    },
  }
}

export function ab(session, args, { cwd, timeout = 90000 } = {}) {
  assert(!args.includes('--cdp') && !args.some(arg => arg.startsWith('--cdp=')), 'Never pass explicit --cdp to the default test Chrome wrapper')
  const env = { ...process.env, AGENT_BROWSER_SOCKET_DIR: process.env.AGENT_BROWSER_SOCKET_DIR || '/tmp/agent-browser' }
  const result = spawnSync('agent-browser', ['--headed', '--session', session, ...args], { cwd, env, encoding: 'utf8', timeout })
  if (result.error) throw result.error
  return result
}

export function abEval(session, expression, options) {
  const result = ab(session, ['eval', expression], options)
  if (result.status !== 0) throw new Error('agent-browser eval failed: ' + (result.stderr || result.stdout))
  const text = result.stdout.trim()
  try {
    const outer = JSON.parse(text)
    if (typeof outer === 'string') {
      try { return JSON.parse(outer) } catch { return outer }
    }
    return outer
  } catch {
    return text
  }
}

export async function abWait(session, expression, { timeout = 20000, interval = 150, label = 'condition', cwd } = {}) {
  const started = performance.now()
  let last
  while (performance.now() - started < timeout) {
    try {
      last = abEval(session, expression, { cwd })
      if (last) return last
    } catch (error) { last = error.message }
    await new Promise(resolve => setTimeout(resolve, interval))
  }
  throw new Error('Timed out waiting for ' + label + ': ' + JSON.stringify(last))
}

export async function cleanupAbSession(session) {
  assert(session.startsWith('t9-ui-' + process.pid + '-') || session === 't9-ui-silent-' + process.pid)
  const tab = ab(session, ['tab', 'close'], { timeout: 10000 })
  const result = ab(session, ['close'], { timeout: 15000 })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  return { session, closed: true, tabClosed: tab.status === 0 }
}

export async function hashTree(root) {
  const result = {}
  async function walk(dir) {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) result[full.slice(root.length + 1)] = { bytes: (await stat(full)).size, sha256: sha256(await readFile(full)) }
    }
  }
  await walk(root)
  return result
}

export async function generateDrilldownCapture(worktreeRoot, logPath) {
  const { node } = hostCli()
  const result = await runCommand(node, [join(worktreeRoot, 'test', 'acceptance.js'), '--drilldown-cards'], {
    cwd: worktreeRoot, env: process.env, timeout: 300000,
  })
  if (logPath) await writeFile(logPath, result.stdout + result.stderr)
  assert.equal(result.code, 0, result.stderr || result.stdout)
  const lines = result.stdout.trim().split('\n')
  let artifacts
  for (const line of lines.reverse()) {
    try {
      const parsed = JSON.parse(line)
      if (parsed.artifacts) { artifacts = parsed.artifacts; break }
    } catch {}
  }
  assert(artifacts, 'Drilldown capture did not report its artifact directory')
  const groupDir = artifacts.endsWith('/on') || artifacts.endsWith('\\on') ? artifacts : join(artifacts, 'on')
  const home = join(groupDir, 'home')
  const sessionId = await findSessionId(home)
  const workspacePath = await realpath(join(groupDir, 'workspace'))
  return { artifacts: groupDir, groupDir, home, sessionId, workspacePath }
}

export async function openSyntheticSession(session, url, { cwd } = {}) {
  const opened = ab(session, ['open', url], { cwd, timeout: 120000 })
  assert.equal(opened.status, 0, opened.stderr || opened.stdout)
  await abWait(session, 'document.readyState === "complete" && document.body && document.body.innerText.length > 20', { cwd, label: 'page ready' })
  for (let i = 0; i < 20; i++) {
    const clicked = abEval(session, "(() => { const b=[...document.querySelectorAll('button')].find(x=>x.offsetParent!==null && x.textContent.trim()==='继续'); if(b){b.click(); return 'clicked';} return 'none'; })()", { cwd })
    if (clicked !== 'clicked') break
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  await abWait(session, "(() => { const items=[...document.querySelectorAll('[role=treeitem]')]; const ws=items.find(x=>x.textContent.trim().startsWith('workspace')); if(ws && ws.getAttribute('aria-expanded')==='false') ws.click(); return items.some(x=>/run_code|Use \\d+ separate/.test(x.textContent)); })()", { cwd, label: 'workspace tree' })
  const clickedSession = abEval(session, "(() => { const items=[...document.querySelectorAll('[role=treeitem]')].filter(x=>/run_code|Use \\d+ separate/.test(x.textContent)); const item=items[0]; if(!item) return 'missing'; item.click(); return 'clicked'; })()", { cwd })
  assert.equal(clickedSession, 'clicked', 'Synthetic session was missing from the workspace tree')
  await abWait(session, "document.querySelectorAll('[data-context-staging-node=\"full\"]').length > 0", { cwd, label: 'full card and synthetic history' })
  return { opened: opened.stdout.trim() }
}
