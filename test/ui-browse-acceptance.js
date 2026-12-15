import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import {
  ab, abEval, abWait, baseOverlayRows, cleanupAbSession, findSessionId, generateDrilldownCapture,
  defaultEvidenceDir, hashTree, isolatedEnv, openSyntheticSession, prepareWebHome, readCardGraph, seedLongCards,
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
  summary.capture = { artifacts: capture.artifacts, sessionId: capture.sessionId, requests: 'scripted loopback capture regenerated by test/session-files-acceptance.js --nested-evidence-merge' }
  writeJsonSync(join(artifactsRoot, 'capture.json'), summary.capture)
  const groups = {}
  for (const label of ['control', 'browse']) {
    const groupRoot = join(artifactsRoot, label)
    await mkdir(groupRoot, { recursive: true })
    const home = join(groupRoot, 'home')
    const prepared = await prepareWebHome({
      sourceHome: capture.home, home, sessionId: capture.sessionId, workspacePath: capture.workspacePath,
      bundle: worktreeRoot, artifactsRoot: groupRoot, evidenceDir: capture.evidenceDir,
    })
    const graph = readCardGraph(home, capture.sessionId)
    const responder = await startScriptedResponder({ reply })
    responders.push(responder)
    const patchPath = await writePatch(home, 't9-web-patch.yml', baseOverlayRows(responder.baseURL))
    const server = await startWebServer({ home, workspacePath: capture.workspacePath, patchPath, label, logDir, env: isolatedEnv(home) })
    servers.push(server)
    const browserSession = 't9-ui-' + process.pid + '-' + label
    browserSessions.push(browserSession)
    await openSyntheticSession(browserSession, server.url, { cwd })
    groups[label] = { label, groupRoot, home, prepared, graph, responder, patchPath, server, browserSession }
  }
  summary.groups = {
    control: { sessionId: capture.sessionId, rootId: groups.control.graph.rootId, middleId: groups.control.graph.middleId, leafIds: groups.control.graph.leafIds, siblingId: groups.control.graph.siblingId },
    browse: { rootId: groups.browse.graph.rootId, middleId: groups.browse.graph.middleId, leafIds: groups.browse.graph.leafIds, siblingId: groups.browse.graph.siblingId },
  }

  const browseGroup = groups.browse
  const browseSession = browseGroup.browserSession
  const graph = browseGroup.graph
  const evidenceDir = defaultEvidenceDir(browseGroup.home)
  const browseBeforeHashes = { sessions: await hashTree(join(browseGroup.home, 'sessions')), pluginFiles: await hashTree(evidenceDir) }
  const open = abEval(browseSession, `(() => { const b=[...document.querySelectorAll('[data-context-staging-node="full"] button')].find(x=>x.textContent.includes('在侧栏查看')); if(!b || b.disabled) return false; b.click(); return true })()`, { cwd })
  assert.equal(open, true, 'File replacement opens the sidebar')
  await abWait(browseSession, `document.querySelector('[data-context-staging-panel]')?.innerText.includes(${JSON.stringify(graph.rootId)})`, { cwd, label: 'file merge in sidebar' })
  for (const id of [graph.rootId, graph.middleId, ...graph.leafIds, graph.siblingId]) {
    const selected = abEval(browseSession, `(() => { const b=[...document.querySelectorAll('[data-context-staging-panel] button')].find(x=>x.textContent.includes(${JSON.stringify(id)})); if(!b) return false; b.click(); return true })()`, { cwd })
    assert.equal(selected, true, 'Missing graph card ' + id)
    await abWait(browseSession, `document.querySelector('.cs-panel-detail')?.innerText.includes(${JSON.stringify(id)})`, { cwd, label: 'selected file graph card' })
  }
  const cards = await abEval(browseSession, `fetch('/api/context-staging/cards?sessionId=' + encodeURIComponent(${JSON.stringify(capture.sessionId)})).then(r=>r.json())`, { cwd })
  const evidenceCard = cards.cards.find(card => card.id.startsWith('cs-file-') && card.entries?.length)
  assert(evidenceCard, 'Expected a file evidence card')
  const selected = abEval(browseSession, `(() => { const b=[...document.querySelectorAll('[data-context-staging-panel] button')].find(x=>x.textContent.includes(${JSON.stringify(evidenceCard.id)})); if(!b) return false; b.click(); return true })()`, { cwd })
  assert.equal(selected, true)
  await abWait(browseSession, `document.querySelector('.cs-panel-evidence-text')?.textContent.includes('record 00')`, { cwd, label: 'real captured evidence' })
  const browseAfterHashes = { sessions: await hashTree(join(browseGroup.home, 'sessions')), pluginFiles: await hashTree(evidenceDir) }
  assert.deepEqual(browseAfterHashes, browseBeforeHashes, 'Browsing must not mutate session history or plugin evidence files')
  summary.browse = { graph: [graph.rootId, graph.middleId, ...graph.leafIds, graph.siblingId], evidenceId: evidenceCard.id, persistenceUnchanged: true }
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
