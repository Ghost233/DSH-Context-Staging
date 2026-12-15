import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import {
  ab, abEval, abWait, baseOverlayRows, cleanupAbSession, findSessionId, generateDrilldownCapture,
  hashTree, isolatedEnv, openSyntheticSession, prepareWebHome, readCardGraph, seedLongCards,
  sha256, startScriptedResponder, startWebServer, writePatch,
} from './ui-harness.js'

const worktreeRoot = resolve(import.meta.dirname, '..')
const artifactsRoot = mkdtempSync(join(import.meta.dirname, '.acceptance-ui-t9-'))
const logDir = join(artifactsRoot, 'logs')
mkdirSync(logDir, { recursive: true })
const summary = { mode: 'scripted-local-only', clientSha256: sha256(await readFile(join(worktreeRoot, 'client.js'))), artifactsRoot, startedAt: new Date().toISOString(), cleanup: {} }
const servers = []
const responders = []
const browserSessions = []
const cwd = worktreeRoot
const message = 'T9-BROWSE-NEXT-MESSAGE: State the next step without tools.'
const reply = 'T9-BROWSE-ACK'

function saveJson(name, value) {
  const path = join(artifactsRoot, name)
  writeJsonSync(path, value)
  return path
}
import { writeFileSync } from 'node:fs'
function writeJsonSync(path, value) { writeFileSync(path, JSON.stringify(value, null, 2)) }

function cardSelector(cardId, node) {
  return '[data-context-staging-card="' + cardId + '"][data-context-staging-node="' + node + '"]'
}
function clickCardButtonExpression(cardId, node, text) {
  return "(() => { const card=document.querySelector(" + JSON.stringify(cardSelector(cardId, node)) + "); if(!card) return 'missing-card'; const b=[...card.querySelectorAll('button')].find(x=>x.textContent.includes(" + JSON.stringify(text) + ")); if(!b) return 'missing-button'; if(b.disabled) return 'disabled'; b.click(); return 'clicked'; })()"
}
function visibleCardsExpression() {
  return "JSON.stringify([...document.querySelectorAll('[data-context-staging-card]')].map(el=>({id:el.dataset.contextStagingCard,node:el.dataset.contextStagingNode,kind:el.dataset.cardKind||null,text:el.innerText.replace(/\\s+/g,' ').slice(0,200)})))"
}
function panelStateExpression() {
  return "JSON.stringify({panel:!!document.querySelector('[data-context-staging-panel]'),text:(document.querySelector('[data-context-staging-panel]')?.innerText||'').slice(0,1800),range:(document.querySelector('p.cs-panel-rangeinfo')?.textContent||''),evidenceSource:(document.querySelector('.cs-panel-detail')?.innerText.match(/证据来源[\\s\\S]{0,100}/)||[''])[0],evidenceHead:(document.querySelector('.cs-panel-evidence-text')?.textContent||'').slice(0,180),evidenceTail:(document.querySelector('.cs-panel-evidence-text')?.textContent||'').slice(-180),unverifiedNotice:document.querySelector('.cs-panel-detail')?.innerText.includes('来源未核实')||false,detailButtons:[...document.querySelectorAll('.cs-panel-detail button')].map(b=>b.textContent.trim()),panelButtons:[...document.querySelectorAll('[data-context-staging-panel] button')].map(b=>b.textContent.trim()).slice(0,20)})"
}
function panelClickButtonExpression(text, area) {
  const scope = area === 'detail' ? '.cs-panel-detail' : '[data-context-staging-panel]'
  return "(() => { const b=[...document.querySelectorAll(" + JSON.stringify(scope + ' button') + ")].find(x=>x.textContent.trim()===" + JSON.stringify(text) + " || x.textContent.includes(" + JSON.stringify(text) + ")); if(!b) return 'missing'; if(b.disabled) return 'disabled'; b.click(); return 'clicked'; })()"
}
async function sendMessage(group) {
  const session = group.browserSession
  const filled = ab(session, ['fill', '[role="textbox"]', message], { cwd, timeout: 60000 })
  assert.equal(filled.status, 0, filled.stderr || filled.stdout)
  await abWait(session, "(() => { const box=document.querySelector('[role=textbox]'); if(!box || !box.innerText.includes(" + JSON.stringify(message) + ")) return false; const b=[...document.querySelectorAll('button')].find(x=>{const a=(x.getAttribute('aria-label')||'')+' '+x.textContent; return a.includes('发送消息');}); return !!b && !b.disabled; })()", { cwd, label: group.label + ' send button enabled' })
  const clicked = abEval(session, "(() => { const b=[...document.querySelectorAll('button')].find(x=>{const a=(x.getAttribute('aria-label')||'')+' '+x.textContent; return a.includes('发送消息');}); if(!b||b.disabled) return 'not-ready'; b.click(); return 'clicked'; })()", { cwd })
  assert.equal(clicked, 'clicked', group.label + ' send click failed')
  const started = performance.now()
  while (group.responder.requests.length === 0 && performance.now() - started < 60000) await new Promise(resolve => setTimeout(resolve, 100))
  assert(group.responder.requests.length >= 1, group.label + ' produced no scripted outbound request')
  try {
    await abWait(session, "document.body.innerText.includes(" + JSON.stringify(reply) + ")", { cwd, timeout: 30000, label: group.label + ' reply rendered' })
  } catch (error) {
    summary.replyRenderGap = summary.replyRenderGap || []
    summary.replyRenderGap.push({ group: group.label, error: error.message })
  }
  await new Promise(resolve => setTimeout(resolve, 500))
  return group.responder.requests[0]
}

function collectDiffs(a, b, path = '$', out = []) {
  if (out.length >= 40) return out
  if (Object.is(a, b)) return out
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
    out.push({ path, control: typeof a === 'string' ? a.slice(0, 2000) : a, browse: typeof b === 'string' ? b.slice(0, 2000) : b })
    return out
  }
  if (Array.isArray(a) !== Array.isArray(b)) {
    out.push({ path, control: a, browse: b })
    return out
  }
  if (Array.isArray(a)) {
    if (a.length !== b.length) out.push({ path: path + '.length', control: a.length, browse: b.length })
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (i >= a.length || i >= b.length) out.push({ path: path + '[' + i + ']', control: a[i], browse: b[i] })
      else collectDiffs(a[i], b[i], path + '[' + i + ']', out)
    }
    return out
  }
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const key of [...keys].sort()) {
    if (!(key in a)) { out.push({ path: path + '.' + key, control: '<missing>', browse: b[key] }); continue }
    if (!(key in b)) { out.push({ path: path + '.' + key, control: a[key], browse: '<missing>' }); continue }
    if (key === 'data' && typeof a[key] === 'string' && a[key].startsWith('data: {') && typeof b[key] === 'string') continue
    collectDiffs(a[key], b[key], path + '.' + key, out)
  }
  return out
}

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1
}

const HOST_DYNAMIC_PATTERNS = [
  { name: 'webGuiUrl', pattern: /Current DeepSeek Harness Web GUI URL: "[^"]*"/g, replacement: 'Current DeepSeek Harness Web GUI URL: "<isolated-web-origin>"' },
  { name: 'timeSampled', pattern: /Time sampled while preparing turn \d+, step \d+: [^\n]+/g, replacement: 'Time sampled while preparing turn <turn>, step <step>: <sampled-time>' },
  { name: 'elapsed', pattern: /Elapsed since the preceding model-visible message: [^\n]+/g, replacement: 'Elapsed since the preceding model-visible message: <elapsed>' },
]
const DYNAMIC_DIFF_MARKERS = [
  'Current DeepSeek Harness Web GUI URL:',
  'Time sampled while preparing turn',
  'Elapsed since the preceding model-visible message:',
]
function normalizeDynamicHostValue(value, counts) {
  if (typeof value === 'string') {
    let text = value
    for (const { name, pattern, replacement } of HOST_DYNAMIC_PATTERNS) {
      text = text.replace(pattern, () => { counts[name] = (counts[name] ?? 0) + 1; return replacement })
    }
    return text
  }
  if (Array.isArray(value)) return value.map(item => normalizeDynamicHostValue(item, counts))
  if (value && typeof value === 'object') {
    const next = {}
    for (const [key, item] of Object.entries(value)) next[key] = normalizeDynamicHostValue(item, counts)
    return next
  }
  return value
}
function normalizeHostPayload(parsed) {
  const counts = {}
  return { normalized: normalizeDynamicHostValue(parsed, counts), counts }
}

try {
  const capture = await generateDrilldownCapture(worktreeRoot, join(logDir, 'capture.log'))
  summary.capture = { artifacts: capture.artifacts, sessionId: capture.sessionId, requests: 'scripted loopback capture regenerated by test/acceptance.js --drilldown-cards' }
  writeJsonSync(join(artifactsRoot, 'capture.json'), summary.capture)
  const groups = {}
  for (const label of ['control', 'browse']) {
    const groupRoot = join(artifactsRoot, label)
    await mkdir(groupRoot, { recursive: true })
    const home = join(groupRoot, 'home')
    const prepared = await prepareWebHome({
      sourceHome: capture.home, home, sessionId: capture.sessionId, workspacePath: capture.workspacePath,
      bundle: worktreeRoot, artifactsRoot: groupRoot,
    })
    const seed = seedLongCards(home, capture.sessionId)
    const graph = readCardGraph(home, capture.sessionId)
    const responder = await startScriptedResponder({ reply })
    responders.push(responder)
    const snapshotPath = join(home, 'storages', 'context-staging', 'snapshots.sqlite')
    const patchPath = await writePatch(home, 't9-web-patch.yml', baseOverlayRows(responder.baseURL, snapshotPath))
    const server = await startWebServer({ home, workspacePath: capture.workspacePath, patchPath, label, logDir, env: isolatedEnv(home) })
    servers.push(server)
    const browserSession = 't9-ui-' + process.pid + '-' + label
    browserSessions.push(browserSession)
    await openSyntheticSession(browserSession, server.url, { cwd })
    groups[label] = { label, groupRoot, home, prepared, seed, graph, responder, snapshotPath, patchPath, server, browserSession }
  }
  summary.groups = {
    control: { sessionId: capture.sessionId, rootId: groups.control.graph.rootId, middleId: groups.control.graph.middleId, leafIds: groups.control.graph.leafIds, siblingId: groups.control.graph.siblingId, longId: groups.control.seed.longId, switchId: groups.control.seed.switchId },
    browse: { rootId: groups.browse.graph.rootId, middleId: groups.browse.graph.middleId, leafIds: groups.browse.graph.leafIds, siblingId: groups.browse.graph.siblingId, longId: groups.browse.seed.longId, switchId: groups.browse.seed.switchId },
  }

  const baseline = {}
  for (const label of ['control', 'browse']) {
    baseline[label] = abEval(groups[label].browserSession, visibleCardsExpression(), { cwd })
    writeJsonSync(join(artifactsRoot, label, 'browser-baseline.json'), baseline[label])
    assert.equal(baseline[label].length, 1, label + ' must open with only the root full card visible')
    assert.equal(baseline[label][0].id, groups[label].graph.rootId)
    assert.equal(baseline[label][0].node, 'full')
  }
  summary.browse = { baseline: { cardCount: baseline.browse.length, rootVisible: true } }

  const browseGroup = groups.browse
  const browseSession = browseGroup.browserSession
  const graph = browseGroup.graph
  const browseBeforeHashes = { sessions: await hashTree(join(browseGroup.home, 'sessions')), pluginDb: sha256(await readFile(browseGroup.snapshotPath)) }
  writeJsonSync(join(artifactsRoot, 'browse-persistence-before.json'), browseBeforeHashes)

  const cleared = ab(browseSession, ['network', 'requests', '--clear'], { cwd })
  assert.equal(cleared.status, 0, cleared.stderr || cleared.stdout)
  const stamps = {}

  // Layer 1: expand the root parent card.
  let result = abEval(browseSession, clickCardButtonExpression(graph.rootId, 'full', '展开子项'), { cwd })
  assert.equal(result, 'clicked')
  await abWait(browseSession, "document.querySelectorAll('[data-context-staging-card]').length >= 3", { cwd, label: 'root children rendered' })
  stamps.afterRootExpand = abEval(browseSession, visibleCardsExpression(), { cwd })
  assert(stamps.afterRootExpand.some(card => card.id === graph.middleId && card.node === 'child'))
  assert(stamps.afterRootExpand.some(card => card.id === graph.siblingId && card.node === 'child'))
  assert(stamps.afterRootExpand.some(card => card.id === graph.rootId && card.node === 'full'))

  // Layer 2: expand the middle parent, exposing grandchildren A and B.
  result = abEval(browseSession, clickCardButtonExpression(graph.middleId, 'child', '展开子项'), { cwd })
  assert.equal(result, 'clicked')
  await abWait(browseSession, "document.querySelectorAll('[data-context-staging-card]').length >= 5", { cwd, label: 'grandchild cards rendered' })
  stamps.afterMiddleExpand = abEval(browseSession, visibleCardsExpression(), { cwd })
  for (const leafId of graph.leafIds) assert(stamps.afterMiddleExpand.some(card => card.id === leafId && card.node === 'child'))
  assert(stamps.afterMiddleExpand.some(card => card.id === graph.rootId && card.node === 'full'))

  // Layer 3: expand details on a grandchild card.
  const firstLeaf = graph.leafIds[0]
  const leafSelector = JSON.stringify('[data-context-staging-card="' + firstLeaf + '"]')
  result = abEval(browseSession, clickCardButtonExpression(firstLeaf, 'child', '展开详情'), { cwd })
  assert.equal(result, 'clicked')
  await abWait(browseSession, "(() => { const card=document.querySelector(" + leafSelector + "); return !!card && [...card.querySelectorAll('button')].some(b=>b.textContent.includes('收起详情')); })()", { cwd, label: 'grandchild details expanded' })
  stamps.afterLeafDetails = abEval(browseSession, "JSON.stringify((() => { const card=document.querySelector(" + leafSelector + "); return {id:card?.dataset.contextStagingCard||null, buttons:[...(card?.querySelectorAll('button')||[])].map(b=>b.textContent.trim()), text:(card?.innerText||'').replace(/\\s+/g,' ').slice(0,260)}; })())", { cwd })
  assert(stamps.afterLeafDetails.buttons.includes('收起详情'))
  stamps.afterBrowsingCards = abEval(browseSession, visibleCardsExpression(), { cwd })
  assert.equal(stamps.afterBrowsingCards.length, 5)

  // Sidebar: open from the root card, select long-log card, paginate, set a range, switch card.
  result = abEval(browseSession, clickCardButtonExpression(graph.rootId, 'full', '在侧栏查看'), { cwd })
  assert.equal(result, 'clicked')
  await abWait(browseSession, "!!document.querySelector('[data-context-staging-panel]') && document.querySelector('[data-context-staging-panel]').innerText.includes(" + JSON.stringify(browseGroup.seed.longId) + ")", { cwd, label: 'sidebar panel with seeded long card' })
  result = abEval(browseSession, "(() => { const b=[...document.querySelectorAll('[data-context-staging-panel] button')].find(x=>x.textContent.includes(" + JSON.stringify(browseGroup.seed.longId) + ")); if(!b) return 'missing'; b.click(); return 'clicked'; })()", { cwd })
  assert.equal(result, 'clicked')
  await abWait(browseSession, "document.querySelector('p.cs-panel-rangeinfo')?.textContent.includes('1–80') && document.querySelector('.cs-panel-evidence-text')?.textContent.includes('synthetic log line 001')", { cwd, timeout: 20000, label: 'long log first range' })
  stamps.panelInitial = abEval(browseSession, panelStateExpression(), { cwd })
  assert(stamps.panelInitial.unverifiedNotice)
  assert(!stamps.panelInitial.detailButtons.some(label => label.includes('复制官方')))
  result = abEval(browseSession, panelClickButtonExpression('下一段', 'detail'), { cwd })
  assert.equal(result, 'clicked')
  await abWait(browseSession, "document.querySelector('p.cs-panel-rangeinfo')?.textContent.includes('81–141') && document.querySelector('.cs-panel-evidence-text')?.textContent.includes('synthetic log line 081')", { cwd, timeout: 20000, label: 'long log next range' })
  stamps.panelNextRange = abEval(browseSession, panelStateExpression(), { cwd })
  const setRange = abEval(browseSession, "(() => { const detail=document.querySelector('.cs-panel-detail'); if(!detail) return 'no-detail'; const nums=[...detail.querySelectorAll('input[type=number]')]; if(nums.length<2) return 'no-inputs'; const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; set.call(nums[0],'12'); nums[0].dispatchEvent(new Event('input',{bubbles:true})); set.call(nums[1],'7'); nums[1].dispatchEvent(new Event('input',{bubbles:true})); return 'set'; })()", { cwd })
  assert.equal(setRange, 'set')
  await new Promise(resolve => setTimeout(resolve, 150))
  result = abEval(browseSession, panelClickButtonExpression('加载范围', 'detail'), { cwd })
  assert.equal(result, 'clicked')
  await abWait(browseSession, "document.querySelector('p.cs-panel-rangeinfo')?.textContent.includes('12–18') && document.querySelector('.cs-panel-evidence-text')?.textContent.includes('synthetic log line 012') && document.querySelector('.cs-panel-evidence-text')?.textContent.includes('synthetic log line 018')", { cwd, timeout: 20000, label: 'long log custom range' })
  stamps.panelCustomRange = abEval(browseSession, panelStateExpression(), { cwd })
  result = abEval(browseSession, "(() => { const b=[...document.querySelectorAll('[data-context-staging-panel] button')].find(x=>x.textContent.includes(" + JSON.stringify(browseGroup.seed.switchId) + ")); if(!b) return 'missing'; b.click(); return 'clicked'; })()", { cwd })
  assert.equal(result, 'clicked')
  await abWait(browseSession, "document.querySelector('.cs-panel-detail')?.innerText.includes('Second synthetic card for sidebar switching.') && document.querySelector('.cs-panel-evidence-text')?.textContent.includes('second synthetic card evidence line 1')", { cwd, timeout: 20000, label: 'sidebar switched card' })
  stamps.panelSwitched = abEval(browseSession, panelStateExpression(), { cwd })
  const switchBack = abEval(browseSession, "(() => { const b=[...document.querySelectorAll('[data-context-staging-panel] button')].find(x=>x.textContent.includes(" + JSON.stringify(browseGroup.seed.longId) + ")); if(!b) return 'missing'; b.click(); return 'clicked'; })()", { cwd })
  assert.equal(switchBack, 'clicked')
  await abWait(browseSession, "document.querySelector('.cs-panel-detail')?.innerText.includes('Long synthetic log retained for sidebar readback.')", { cwd, timeout: 20000, label: 'sidebar switched back' })
  stamps.panelSwitchedBack = abEval(browseSession, panelStateExpression(), { cwd })

  const network = ab(browseSession, ['network', 'requests', '--json'], { cwd })
  assert.equal(network.status, 0, network.stderr || network.stdout)
  const networkPayload = JSON.parse(network.stdout)
  const networkRequests = networkPayload?.data?.requests ?? []
  writeJsonSync(join(artifactsRoot, 'browser-browse-network.json'), networkPayload)
  const networkSummary = networkRequests.map(entry => ({ method: entry.method, url: entry.url, status: entry.status, resourceType: entry.resourceType }))
  assert(networkRequests.length > 0, 'Sidebar browsing did not issue its expected local plugin requests')
  for (const entry of networkSummary) {
    assert(entry.url.startsWith(browseGroup.server.origin + '/api/context-staging/'), 'Unexpected network request during browsing: ' + entry.url)
    assert(entry.method === 'GET')
  }
  assert(!networkSummary.some(entry => /\/v1\/|embedding|chat\/completions/i.test(entry.url)))
  writeJsonSync(join(artifactsRoot, 'browse-state.json'), { stamps, networkSummary })
  summary.browse.stamps = {
    afterRootExpandCards: stamps.afterRootExpand.length,
    afterMiddleExpandCards: stamps.afterMiddleExpand.length,
    afterBrowsingCards: stamps.afterBrowsingCards.length,
    leafDetailsExpanded: stamps.afterLeafDetails.buttons.includes('收起详情'),
    panelInitialRange: stamps.panelInitial.range,
    panelInitialSource: stamps.panelInitial.evidenceSource,
    panelNextRange: stamps.panelNextRange.range,
    panelNextRangeHead: stamps.panelNextRange.evidenceHead.slice(0, 40),
    panelCustomRange: stamps.panelCustomRange.range,
    panelSwitchedTitleFound: stamps.panelSwitched.text.includes('切换目标卡片'),
    panelSwitchedBack: stamps.panelSwitchedBack.text.includes('合成长日志卡片'),
    networkRequests: networkSummary,
  }
  const browseAfterHashes = { sessions: await hashTree(join(browseGroup.home, 'sessions')), pluginDb: sha256(await readFile(browseGroup.snapshotPath)) }
  assert.deepEqual(browseAfterHashes, browseBeforeHashes, 'Browsing must not mutate session history or plugin SQLite')
  writeJsonSync(join(artifactsRoot, 'browse-persistence-after.json'), browseAfterHashes)
  summary.browse.persistenceUnchanged = true

  // Send the identical next message to both isolated copies and capture full outbound requests.
  const outgoing = {}
  for (const label of ['control', 'browse']) {
    const group = groups[label]
    const request = await sendMessage(group)
    outgoing[label] = request
    await writeFile(join(group.groupRoot, 'request-body.bin'), request.raw)
    await writeFile(join(group.groupRoot, 'request-body.json'), JSON.stringify(request.parsed, null, 2))
    const safeHeaders = { ...request.headers }
    for (const key of Object.keys(safeHeaders)) if (/authorization|cookie|token/i.test(key)) safeHeaders[key] = '<redacted>'
    writeJsonSync(join(group.groupRoot, 'request-meta.json'), { capturedAt: request.at, bytes: request.raw.length, sha256: sha256(request.raw), headers: safeHeaders, responderRequests: group.responder.requests.length })
  }
  assert.equal(groups.control.responder.requests.length, 1, 'Control group must emit exactly one scripted outbound chat request')
  assert.equal(groups.browse.responder.requests.length, 1, 'Browse group must emit exactly one scripted outbound chat request')
  assert.equal(outgoing.control.headers.host.includes('127.0.0.1'), true)
  assert.equal(outgoing.browse.headers.host.includes('127.0.0.1'), true)
  const controlParsed = outgoing.control.parsed
  const browseParsed = outgoing.browse.parsed
  const rawEqual = outgoing.control.raw.equals(outgoing.browse.raw)
  const controlNormalized = normalizeHostPayload(controlParsed)
  const browseNormalized = normalizeHostPayload(browseParsed)
  const normalizedControlRaw = Buffer.from(JSON.stringify(controlNormalized.normalized))
  const normalizedBrowseRaw = Buffer.from(JSON.stringify(browseNormalized.normalized))
  const normalizedRawEqual = normalizedControlRaw.equals(normalizedBrowseRaw)
  const messagesEqualRaw = JSON.stringify(controlParsed.messages) === JSON.stringify(browseParsed.messages)
  const messagesEqual = JSON.stringify(controlNormalized.normalized.messages) === JSON.stringify(browseNormalized.normalized.messages)
  const toolsEqual = JSON.stringify(controlNormalized.normalized.tools) === JSON.stringify(browseNormalized.normalized.tools)
  const topKeys = [...new Set([...Object.keys(controlParsed), ...Object.keys(browseParsed)])].sort()
  const keyDiffs = topKeys.filter(key => JSON.stringify(controlParsed[key]) !== JSON.stringify(browseParsed[key]))
  const normalizedEqual = normalizedRawEqual
  const allDiffs = collectDiffs(controlParsed, browseParsed)
  const unexpectedDynamicDiffs = allDiffs.filter(diff => !(typeof diff.control === 'string' && typeof diff.browse === 'string' &&
    DYNAMIC_DIFF_MARKERS.some(marker => diff.control.includes(marker) || diff.browse.includes(marker))))
  const controlText = JSON.stringify(controlNormalized.normalized.messages)
  const browseText = JSON.stringify(browseNormalized.normalized.messages)
  const markerDefs = [
    { name: 'nextUserMessage', text: message },
    { name: 'rootConclusion', text: graph.conclusions.root },
    { name: 'middleConclusion', text: graph.conclusions.middle },
    { name: 'leafAConclusion', text: graph.conclusions.leafA },
    { name: 'leafBConclusion', text: graph.conclusions.leafB },
    { name: 'siblingConclusion', text: graph.conclusions.sibling },
    { name: 'interleavedInstruction', text: 'Interleaved user instruction for drilldown.' },
    { name: 'browseOnlyLongLog', text: 'synthetic log line' },
    { name: 'browseOnlyLongConclusion', text: 'Long synthetic log retained for sidebar readback.' },
    { name: 'browseOnlySwitchConclusion', text: 'Second synthetic card for sidebar switching.' },
    { name: 'replyText', text: reply },
  ]
  const markerCounts = { control: {}, browse: {} }
  for (const { name, text } of markerDefs) {
    markerCounts.control[name] = countOccurrences(controlText, text)
    markerCounts.browse[name] = countOccurrences(browseText, text)
  }
  assert.equal(unexpectedDynamicDiffs.length, 0, 'Unexpected non-host differences between control and browse requests: ' + JSON.stringify(unexpectedDynamicDiffs.slice(0, 5)))
  assert(messagesEqual, 'Browsing changed the outbound messages after host-field normalization: ' + JSON.stringify(allDiffs.slice(0, 5)))
  assert(toolsEqual, 'Browsing changed the outbound tools')
  assert(normalizedEqual, 'Normalized outbound requests differ')
  assert.deepEqual(controlNormalized.counts, browseNormalized.counts, 'Dynamic host reminder fields were not present symmetrically in both requests')
  assert(keyDiffs.length === 0 || keyDiffs.every(key => ['model', 'messages', 'tools'].includes(key)))
  assert(markerCounts.control.nextUserMessage === 1 && markerCounts.browse.nextUserMessage === 1)
  assert.deepEqual(markerCounts.control, markerCounts.browse, 'Marker counts differ between control and browse requests')
  assert.equal(markerCounts.control.browseOnlyLongLog, 0)
  assert.equal(markerCounts.control.browseOnlyLongConclusion, 0)
  assert.equal(markerCounts.control.browseOnlySwitchConclusion, 0)
  const comparison = {
    rawEqual,
    rawBytes: { control: outgoing.control.raw.length, browse: outgoing.browse.raw.length },
    rawSha256: { control: sha256(outgoing.control.raw), browse: sha256(outgoing.browse.raw) },
    normalizedRawEqual,
    normalizedRawBytes: { control: normalizedControlRaw.length, browse: normalizedBrowseRaw.length },
    normalizedRawSha256: { control: sha256(normalizedControlRaw), browse: sha256(normalizedBrowseRaw) },
    messagesEqualRaw,
    messagesEqualAfterHostNormalization: messagesEqual,
    toolsEqual,
    normalizedEqual,
    dynamicHostNormalization: {
      fields: HOST_DYNAMIC_PATTERNS.map(item => item.name),
      counts: { control: controlNormalized.counts, browse: browseNormalized.counts },
    },
    controlTopLevelKeys: Object.keys(controlParsed).sort(),
    browseTopLevelKeys: Object.keys(browseParsed).sort(),
    differingTopLevelKeys: keyDiffs,
    structuralDiffCount: allDiffs.length,
    structuralDiffs: allDiffs.slice(0, 20),
    unexpectedNonHostDiffCount: unexpectedDynamicDiffs.length,
    markerCounts,
    explanation: rawEqual
      ? 'Control and browse requests were byte-identical despite three-level card browsing and sidebar evidence paging/switching.'
      : 'Original raw bytes differ only in host-injected dynamic reminder fields: the isolated Web GUI URL line (different local port) and time sampled/elapsed lines. Message count and byte length match; after normalizing those host fields, raw bytes, messages, tools and markers are identical. No browsed card/sidebar content entered the outbound request.',
    requestPaths: { control: join(groups.control.groupRoot, 'request-body.bin'), browse: join(groups.browse.groupRoot, 'request-body.bin') },
  }
  writeJsonSync(join(artifactsRoot, 'comparison.json'), comparison)
  summary.comparison = comparison
  summary.outcome = 'passed'
} catch (error) {
  summary.outcome = 'failed'
  summary.error = error.stack || error.message
  throw error
} finally {
  const cleanup = { servers: [], responders: [], browserSessions: [] }
  for (const session of browserSessions) {
    try { cleanup.browserSessions.push(await cleanupAbSession(session)) } catch (error) { cleanup.browserSessions.push({ session, error: error.message }) }
  }
  for (const server of servers) {
    try { cleanup.servers.push(await server.stop()) } catch (error) { cleanup.servers.push({ error: error.message }) }
  }
  for (const responder of responders) {
    try { await responder.close(); cleanup.responders.push({ closed: true }) } catch (error) { cleanup.responders.push({ closed: false, error: error.message }) }
  }
  summary.cleanup = cleanup
  summary.finishedAt = new Date().toISOString()
  writeJsonSync(join(artifactsRoot, 'summary.json'), summary)
  console.log(JSON.stringify(summary))
}
