import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  ab, abEval, abWait, baseOverlayRows, cleanupAbSession, findSessionId, isolatedEnv,
  prepareWebHome, runCommand, sha256, startScriptedResponder, startWebServer, writePatch, hostCli,
} from './ui-harness.js'

const worktreeRoot = resolve(import.meta.dirname, '..')
const artifactsRoot = mkdtempSync(join(import.meta.dirname, '.acceptance-ui-silent-'))
const summary = { mode: 'scripted-local-only-rendering', candidateBase: 'b93f5b8', artifactsRoot, startedAt: new Date().toISOString(), cleanup: {} }
const servers = []
const responders = []
const browserSessions = []
function writeJsonSync(path, value) { writeFileSync(path, JSON.stringify(value, null, 2)) }
function stateExpr() {
  return "JSON.stringify({bodyText:document.body.innerText.slice(0,5000),flowKinds:[...document.querySelectorAll('[data-chat-flow-kind]')].map(el=>({kind:el.getAttribute('data-chat-flow-kind'),text:el.innerText.slice(0,500),visible:el.offsetParent!==null})),recallTextNodes:[...document.querySelectorAll('*')].filter(el=>el.children.length===0 && /context-staging|上下文注入|clue|tokens|线索|Token/.test(el.textContent)).slice(0,30).map(el=>({tag:el.tagName,cls:(el.className||'').toString().slice(0,120),text:el.textContent.slice(0,300),attrs:[...el.attributes].reduce((o,a)=>{o[a.name]=a.value.slice(0,120);return o;},{})})),buttons:[...document.querySelectorAll('button')].map(b=>({text:b.textContent.trim().slice(0,100),expanded:b.getAttribute('aria-expanded'),cls:(b.className||'').toString().slice(0,80)})).slice(0,120)})"
}
try {
  const { node } = hostCli()
  const recallLog = join(artifactsRoot, 'recall-acceptance.log')
  const recallRun = await runCommand(node, [join(worktreeRoot, 'test', 'recall-acceptance.js')], { cwd: worktreeRoot, env: process.env, timeout: 300000 })
  await writeFile(recallLog, recallRun.stdout + recallRun.stderr)
  assert.equal(recallRun.code, 0, recallRun.stderr || recallRun.stdout)
  let recallArtifacts
  for (const line of recallRun.stdout.trim().split('\n').reverse()) {
    try { const parsed = JSON.parse(line); if (parsed.artifacts) { recallArtifacts = parsed.artifacts; break } } catch {}
  }
  assert(recallArtifacts, 'recall acceptance did not report artifacts')
  const silentDir = join(recallArtifacts, 'silent')
  const sourceHome = join(silentDir, 'home')
  const workspacePath = await realpath(join(silentDir, 'workspace'))
  const sessionId = await findSessionId(sourceHome)
  const home = join(artifactsRoot, 'home')
  const prepared = await prepareWebHome({ sourceHome, home, sessionId, workspacePath, bundle: worktreeRoot, artifactsRoot })
  const responder = await startScriptedResponder({ reply: 'UNUSED-SILENT-RENDERING' })
  responders.push(responder)
  const snapshotPath = join(home, 'storages', 'context-staging', 'snapshots.sqlite')
  const patchPath = await writePatch(home, 't9-silent-patch.yml', baseOverlayRows(responder.baseURL, snapshotPath))
  const server = await startWebServer({ home, workspacePath, patchPath, label: 'silent', logDir: artifactsRoot, env: isolatedEnv(home) })
  servers.push(server)
  const browserSession = 't9-ui-silent-' + process.pid
  browserSessions.push(browserSession)
  const opened = ab(browserSession, ['open', server.url], { cwd: worktreeRoot, timeout: 120000 })
  assert.equal(opened.status, 0, opened.stderr || opened.stdout)
  await abWait(browserSession, 'document.readyState === "complete" && document.body && document.body.innerText.length > 20', { cwd: worktreeRoot, label: 'silent page ready' })
  for (let i = 0; i < 20; i++) {
    const clicked = abEval(browserSession, "(() => { const b=[...document.querySelectorAll('button')].find(x=>x.offsetParent!==null && x.textContent.trim()==='继续'); if(b){b.click(); return 'clicked';} return 'none'; })()", { cwd: worktreeRoot })
    if (clicked !== 'clicked') break
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  await abWait(browserSession, "(() => { const items=[...document.querySelectorAll('[role=treeitem]')]; const ws=items.find(x=>x.textContent.trim().startsWith('workspace')); if(ws && ws.getAttribute('aria-expanded')==='false') ws.click(); return items.some(x=>x.textContent.includes('Record the settled conclusion now.') || /run_code|Use \\d+ separate/.test(x.textContent)); })()", { cwd: worktreeRoot, label: 'recall workspace tree' })
  const clickedSession = abEval(browserSession, "(() => { const items=[...document.querySelectorAll('[role=treeitem]')]; const item=items.find(x=>x.textContent.includes('Record the settled conclusion now.')) || items.find(x=>/run_code|Use \\d+ separate/.test(x.textContent)); if(!item) return 'missing'; item.click(); return 'clicked'; })()", { cwd: worktreeRoot })
  assert.equal(clickedSession, 'clicked')
  await abWait(browserSession, "document.querySelector('[data-conversation-session]') !== null && document.body.innerText.includes('温度传感器校准')", { cwd: worktreeRoot, label: 'recall synthetic conversation' })
  const stamp = { initial: abEval(browserSession, stateExpr(), { cwd: worktreeRoot }) }
  writeJsonSync(join(artifactsRoot, 'state-initial.json'), stamp.initial)
  const cleared = ab(browserSession, ['network', 'requests', '--clear'], { cwd: worktreeRoot })
  assert.equal(cleared.status, 0, cleared.stderr || cleared.stdout)
  for (let round = 0; round < 8; round++) {
    const clicked = abEval(browserSession, "(() => { const buttons=[...document.querySelectorAll('button[aria-expanded=\"false\"]')].filter(b=>b.offsetParent!==null); const targets=buttons.filter(b=>/运行了|已完成|已注入上下文/.test(b.textContent)); const target=targets[0] || null; if(!target) return 'none'; target.click(); return target.textContent.trim().slice(0,80); })()", { cwd: worktreeRoot })
    if (clicked === 'none') break
    await new Promise(resolve => setTimeout(resolve, 300))
  }
  stamp.afterGroups = abEval(browserSession, stateExpr(), { cwd: worktreeRoot })
  writeJsonSync(join(artifactsRoot, 'state-after-groups.json'), stamp.afterGroups)
  const targetedExpr = "JSON.stringify((() => { const el=[...document.querySelectorAll('[data-context-source=\"true\"]')].find(x=>x.textContent.includes('context-staging')); if(!el) return {found:false}; const row=el.closest('[role=button]'); const flow=el.closest('[data-chat-flow-kind]'); return {found:true, flowKind:flow?.getAttribute('data-chat-flow-kind')||null, expanded:row?.getAttribute('aria-expanded')||null, rowText:(row?.innerText||'').trim(), flowText:(flow?.innerText||'').trim(), bodyPresent:!!flow?.querySelector('[data-context-injection-body=\"true\"]'), flowVisible:flow?.offsetParent!==null}; })())"
  stamp.beforeRowClick = abEval(browserSession, targetedExpr, { cwd: worktreeRoot })
  writeJsonSync(join(artifactsRoot, 'state-before-click.json'), stamp.beforeRowClick)
  assert.equal(stamp.beforeRowClick.found, true, 'context-staging recall source row not found')
  assert.equal(stamp.beforeRowClick.flowKind, 'context')
  assert.equal(stamp.beforeRowClick.flowVisible, true)
  assert.equal(stamp.beforeRowClick.expanded, 'false', 'Recall context injection row should start folded')
  assert.equal(stamp.beforeRowClick.bodyPresent, false)
  assert.match(stamp.beforeRowClick.rowText, /上下文注入/)
  assert.match(stamp.beforeRowClick.rowText, /context-staging/)
  const rowClick = abEval(browserSession, "(() => { const el=[...document.querySelectorAll('[data-context-source=\"true\"]')].find(x=>x.textContent.includes('context-staging')); if(!el) return 'missing'; const row=el.closest('[role=button]'); if(!row) return 'no-row'; row.click(); return 'clicked'; })()", { cwd: worktreeRoot })
  assert.equal(rowClick, 'clicked')
  await abWait(browserSession, "(() => { const el=[...document.querySelectorAll('[data-context-source=\"true\"]')].find(x=>x.textContent.includes('context-staging')); const flow=el?.closest('[data-chat-flow-kind]'); const body=flow?.querySelector('[data-context-injection-body=\"true\"]'); return !!body && (body.querySelector('[data-context-text=\"true\"]')?.textContent||'').includes('Context Staging recall (1 clue, 45 tokens; cards only, not opened)'); })()", { cwd: worktreeRoot, label: 'expanded recall context body' })
  const detailExpr = "JSON.stringify((() => { const el=[...document.querySelectorAll('[data-context-source=\"true\"]')].find(x=>x.textContent.includes('context-staging')); const row=el?.closest('[role=button]'); const flow=el?.closest('[data-chat-flow-kind]'); const body=flow?.querySelector('[data-context-injection-body=\"true\"]'); return {flowKind:flow?.getAttribute('data-chat-flow-kind')||null, expanded:row?.getAttribute('aria-expanded')||null, rowText:(row?.innerText||'').trim(), bodyText:(body?.querySelector('[data-context-text=\"true\"]')?.textContent||''), fieldsText:(body?.querySelector('[data-context-fields=\"true\"]')?.innerText||''), flowText:(flow?.innerText||'').slice(0,2000), flowVisible:flow?.offsetParent!==null}; })())"
  stamp.afterRowClick = abEval(browserSession, detailExpr, { cwd: worktreeRoot })
  writeJsonSync(join(artifactsRoot, 'state-after-row-click.json'), stamp.afterRowClick)
  assert.equal(stamp.afterRowClick.expanded, 'true')
  assert.equal(stamp.afterRowClick.flowKind, 'context')
  assert.match(stamp.afterRowClick.bodyText, /Context Staging recall \(1 clue, 45 tokens; cards only, not opened\):/)
  assert.match(stamp.afterRowClick.bodyText, /温度传感器校准记录确认基线稳定可靠/)
  for (const fragment of ['"collapsed":true', '"silent":true', '"count":1', '"usedTokens":45', '"clues"']) {
    assert(stamp.afterRowClick.fieldsText.includes(fragment), 'Expanded host fields missing ' + fragment)
  }
  const network = ab(browserSession, ['network', 'requests', '--json'], { cwd: worktreeRoot })
  let networkPayload = null
  if (network.status === 0) { try { networkPayload = JSON.parse(network.stdout) } catch {} }
  const networkRequests = networkPayload?.data?.requests ?? []
  writeJsonSync(join(artifactsRoot, 'network.json'), networkRequests.map(entry => ({ method: entry.method, url: entry.url, status: entry.status, resourceType: entry.resourceType })))
  const modelNetworkRequests = networkRequests.filter(entry => /\/v1\/|embedding|chat\/completions/i.test(entry.url))
  assert.equal(modelNetworkRequests.length, 0, 'Host model/embedding requests occurred while inspecting recall row')
  assert.equal(responder.requests.length, 0, 'Scripted responder must stay unused for silent rendering inspection')
  stamp.rowClick = rowClick
  stamp.networkRequests = networkRequests.map(entry => ({ method: entry.method, url: entry.url, status: entry.status }))
  stamp.modelRequests = responder.requests.length
  writeJsonSync(join(artifactsRoot, 'state.json'), stamp)
  summary.sessionId = sessionId
  summary.recallArtifacts = recallArtifacts
  summary.modelRequests = responder.requests.length
  summary.modelNetworkRequests = modelNetworkRequests.length
  summary.beforeRowClick = {
    flowKind: stamp.beforeRowClick.flowKind, flowVisible: stamp.beforeRowClick.flowVisible,
    expanded: stamp.beforeRowClick.expanded, bodyPresent: stamp.beforeRowClick.bodyPresent,
    rowText: stamp.beforeRowClick.rowText,
  }
  summary.afterRowClick = {
    flowKind: stamp.afterRowClick.flowKind, expanded: stamp.afterRowClick.expanded,
    rowText: stamp.afterRowClick.rowText, bodyText: stamp.afterRowClick.bodyText,
    fieldsText: stamp.afterRowClick.fieldsText, flowVisible: stamp.afterRowClick.flowVisible,
  }
  summary.hostVisualNote = 'Host renders the recall source as a folded context injection row (上下文注入 context-staging) inside the turn process group. After expanding, it shows the 1 clue / 45 tokens occupancy text and the source recall fields including collapsed:true and silent:true; silent does not get a distinct collapsed style from the host.'
  summary.outcome = 'passed'
} catch (error) {
  summary.outcome = 'failed'
  summary.error = error.stack || error.message
  throw error
} finally {
  const cleanup = { servers: [], responders: [], browserSessions: [] }
  for (const session of browserSessions) { try { cleanup.browserSessions.push(await cleanupAbSession(session)) } catch (error) { cleanup.browserSessions.push({ session, error: error.message }) } }
  for (const server of servers) { try { cleanup.servers.push(await server.stop()) } catch (error) { cleanup.servers.push({ error: error.message }) } }
  for (const responder of responders) { try { await responder.close(); cleanup.responders.push({ closed: true }) } catch (error) { cleanup.responders.push({ closed: false, error: error.message }) } }
  summary.cleanup = cleanup
  summary.finishedAt = new Date().toISOString()
  writeJsonSync(join(artifactsRoot, 'summary.json'), summary)
  console.log(JSON.stringify(summary))
}
