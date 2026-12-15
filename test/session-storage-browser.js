import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rename, stat, symlink, truncate, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { ab, abWait, baseOverlayRows, cleanupAbSession, hostCli, isolatedEnv, runCommand, sha256,
  startScriptedResponder, startWebServer, writePatch, writeWorkspaceState } from './ui-harness.js'

const cwd = resolve(import.meta.dirname, '..')
const browser = `t9-ui-${process.pid}-session-storage`
const artifacts = await mkdtemp(join(import.meta.dirname, '.acceptance-session-storage-'))
const home = join(artifacts, 'home')
const workspacePath = join(artifacts, 'workspace')
const evidenceDir = join(home, 'session-files')
const options = { cwd }
const report = { artifacts, browser, checks: [], cleanup: {} }
await mkdir(workspacePath)
await mkdir(evidenceDir, { recursive: true })
const env = isolatedEnv(home)
const { node, cli } = hostCli()
const responder = await startScriptedResponder({ reply: 'STORAGE-FIXTURE-ACK' })
let web, opened = false

function browserCommand(args) {
  const result = ab(browser, args, options)
  assert.equal(result.status, 0, (result.stderr || result.stdout).replace(/token=\S+/g, 'token=<redacted>'))
  return result.stdout
}

async function selectSession(title) {
  await abWait(browser, `(() => {
    const items = [...document.querySelectorAll('[role=treeitem]')];
    const workspace = items.find(item => item.textContent.trim().startsWith('workspace'));
    if (workspace?.getAttribute('aria-expanded') === 'false') { workspace.click(); return false; }
    const row = items.find(item => item !== workspace && item.textContent.includes(${JSON.stringify(title)}));
    if (!row) return false;
    row.click();
    return true;
  })()`, { ...options, label: title })
}

async function inspectDock(label, expected, screenshot) {
  const state = await abWait(browser, `(() => {
    const element = document.querySelector('[data-composer-dock] [data-context-staging-storage]');
    if (!element?.checkVisibility() || !${JSON.stringify(Array.isArray(expected) ? expected : [expected])}.some(value => element.textContent.endsWith(' · ' + value))) return false;
    const dock = element.closest('[data-composer-dock]');
    const editor = document.querySelector('[role=textbox]');
    return { text: element.textContent, dock: dock.innerText, visibility: document.visibilityState,
      hostActivity: Boolean(dock.querySelector('[data-composer-stat=activity]')),
      hostContext: [...dock.querySelectorAll('button[aria-label]')].some(button => /%/.test(button.getAttribute('aria-label'))),
      role: element.getAttribute('role'), live: element.getAttribute('aria-live'),
      belowEditor: element.getBoundingClientRect().top >= (editor?.getBoundingClientRect().bottom ?? Infinity),
      inViewport: element.getBoundingClientRect().right <= window.innerWidth };
  })()`, { ...options, label })
  assert.equal(state.live, null)
  assert.equal(state.role, null)
  assert.equal(state.belowEditor, true)
  assert.equal(state.inViewport, true)
  assert.equal(state.hostActivity, true)
  assert.equal(state.hostContext, true)
  report.checks.push({ label, expected, ...state })
  if (screenshot) browserCommand(['screenshot', join(artifacts, `${screenshot}.png`)])
  return state
}

try {
  const legacy = join(home, 'old.sqlite')
  const rows = baseOverlayRows(responder.baseURL, legacy)
  Object.assign(rows.at(-1).config, { storageMode: 'files', evidenceDir })
  const patchPath = await writePatch(home, 'fixture.json', rows)
  const seedPatch = await writePatch(home, 'seed.json', rows.slice(0, -1))
  const ids = []
  for (const title of ['Storage fixture alpha', 'Storage fixture beta']) {
    const result = await runCommand(node, [cli, '--profile', 'headless', '--patch', seedPatch, '--json', title], { cwd: workspacePath, env })
    assert.equal(result.code, 0, result.stderr || result.stdout)
    const event = result.stdout.split('\n').find(line => line.startsWith('{"type":"session"'))
    const { sessionId } = JSON.parse(event)
    assert(sessionId)
    ids.push(sessionId)
  }
  const modelRequestsBefore = responder.requests.length
  assert.equal(modelRequestsBefore, 2)
  const install = await runCommand(node, [cli, 'plugin', '--profile', 'web', 'add', `link:${cwd}`, '--offline', '--ignore-scripts'], { cwd: workspacePath, env })
  await writeFile(join(artifacts, 'install.log'), install.stdout + install.stderr)
  assert.equal(install.code, 0, install.stderr || install.stdout)
  await writeWorkspaceState(home, workspacePath, ids[0])
  const workspaceFile = join(home, 'storages', 'workspace.json')
  const workspace = JSON.parse(await readFile(workspaceFile, 'utf8'))
  Object.values(workspace.tables.workspaces)[0].sessionIds = ids
  await writeFile(workspaceFile, JSON.stringify(workspace))

  const observations = join(evidenceDir, `${sha256(ids[0])}-observations`)
  const copy = join(evidenceDir, `${sha256(ids[0])}-copy-${'a'.repeat(64)}.json`)
  const conclusion = join(observations, 'conclusion-4.json')
  await mkdir(observations)
  await writeFile(copy, '🌱')
  await writeFile(conclusion, '{"conclusion":"fixture"}')
  await writeFile(legacy, 'legacy sentinel')
  await symlink(legacy, join(evidenceDir, `${sha256(ids[0])}-copy-${'b'.repeat(64)}.json`))
  const bytes = async () => (await stat(copy)).size + (await stat(conclusion)).size

  web = await startWebServer({ home, workspacePath, patchPath, label: 'storage', logDir: artifacts, env })
  opened = true
  browserCommand(['open', web.url])
  await abWait(browser, `(() => {
    const next = [...document.querySelectorAll('button')].find(b => b.offsetParent && /^(继续|Continue)$/.test(b.textContent.trim()));
    if (next) { next.click(); return false; }
    return document.querySelector('[role=treeitem]') !== null;
  })()`, { ...options, label: 'workspace ready' })
  await selectSession('Storage fixture alpha')
  const quotaStatus = await abWait(browser, `fetch('/api/context-staging/storage/quota').then(response => ({ status: response.status }))`,
    { ...options, label: 'retired settings route' })
  assert.equal(quotaStatus.status, 404)
  report.checks.push({ label: 'retired settings route', ...quotaStatus })
  // A sparse file exercises logical size without consuming 2 GiB of physical storage.
  await truncate(copy, 2 * 1024 ** 3 + 1)
  await selectSession('Storage fixture beta')
  await selectSession('Storage fixture alpha')
  await inspectDock('alpha over former 2 GiB soft limit', '2048 MiB', 'alpha-over-former-limit')
  assert.equal(await bytes(), 2 * 1024 ** 3 + 1 + (await stat(conclusion)).size)
  await truncate(copy, 4)
  await selectSession('Storage fixture beta')
  await selectSession('Storage fixture alpha')
  await inspectDock('alpha logical size', `${await bytes()} B`, 'alpha')
  await selectSession('Storage fixture beta')
  await inspectDock('beta empty storage', '0 B', 'beta')
  await writeFile(copy, 'x'.repeat(109))
  await selectSession('Storage fixture alpha')
  const alpha = await inspectDock('alpha reflects external overwrite on switch', `${await bytes()} B`)
  await unlink(copy)
  if (alpha.visibility === 'hidden') {
    await selectSession('Storage fixture beta')
    await inspectDock('beta after alpha deletion', '0 B')
    await selectSession('Storage fixture alpha')
  }
  await inspectDock('alpha reflects deletion', `${(await stat(conclusion)).size} B`)
  await writeFile(copy, 'x'.repeat(211))
  browserCommand(['reload'])
  await selectSession('Storage fixture alpha')
  await inspectDock('alpha reconciled after reload', `${await bytes()} B`, 'alpha-reopened')
  const offline = `${evidenceDir}-offline`
  await rename(evidenceDir, offline)
  try {
    browserCommand(['reload'])
    await selectSession('Storage fixture alpha')
    await inspectDock('missing storage displays unknown', ['未知', 'Unknown'], 'alpha-unknown')
  } finally { await rename(offline, evidenceDir) }
  report.modelRequestsWhileBrowsing = responder.requests.length - modelRequestsBefore
  assert.equal(report.modelRequestsWhileBrowsing, 0)
  assert.equal(await readFile(legacy, 'utf8'), 'legacy sentinel')
  report.outcome = 'passed'
} catch (error) {
  report.outcome = 'failed'
  report.error = error.message.replace(/token=\S+/g, 'token=<redacted>')
  process.exitCode = 1
  if (opened) {
    try { browserCommand(['screenshot', join(artifacts, 'failure.png')]) } catch { /* Keep the original failure. */ }
  }
} finally {
  try {
    if (opened) report.cleanup.browser = await cleanupAbSession(browser)
  } catch (error) {
    report.cleanup.browser = { error: error.message }
    process.exitCode = 1
  } finally {
    report.cleanup.web = await web?.stop()
    await responder.close()
    await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2))
    console.log(JSON.stringify(report))
  }
}
