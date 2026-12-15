import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { ab, abEval, abWait, baseOverlayRows, cleanupAbSession, generateDrilldownCapture,
  isolatedEnv, model, openSyntheticSession, prepareWebHome, startWebServer, writePatch } from './ui-harness.js'

const cwd = resolve(import.meta.dirname, '..')
const browser = 't9-ui-' + process.pid + '-stats'
const artifacts = await mkdtemp(join(import.meta.dirname, '.acceptance-ui-stats-'))
const home = join(artifacts, 'home')
const logDir = join(artifacts, 'logs')
await mkdir(logDir)
const report = { artifacts, requests: 0 }
const reply = 'SYNTHETIC-USAGE-ACK'
const responder = createServer(async (request, response) => {
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') return response.writeHead(404).end()
  for await (const _ of request) { /* Drain the synthetic prompt. */ }
  report.requests++
  const chunk = value => 'data: ' + JSON.stringify({ id: 'stats-fixture', object: 'chat.completion.chunk', created: 0, model, ...value }) + '\n\n'
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  response.write(chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }] }))
  response.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }))
  response.end(chunk({ choices: [], usage: { prompt_tokens: 920, completion_tokens: 12, total_tokens: 932,
    prompt_tokens_details: { cached_tokens: 220 } } }) + 'data: [DONE]\n\n')
})
responder.listen(0, '127.0.0.1')
await once(responder, 'listening')
let web
let browserStarted = false
try {
  const capture = await generateDrilldownCapture(cwd, join(logDir, 'capture.log'))
  await prepareWebHome({ ...capture, sourceHome: capture.home, home, bundle: cwd, artifactsRoot: artifacts })
  const config = await writePatch(home, 'stats-web-patch.yml', baseOverlayRows('http://127.0.0.1:' + responder.address().port + '/v1'))
  web = await startWebServer({ home, workspacePath: capture.workspacePath, patchPath: config, label: 'stats', logDir, env: isolatedEnv(home) })
  browserStarted = true
  await openSyntheticSession(browser, web.url, { cwd })
  const opened = abEval(browser, `(() => {
    const root = document.querySelector('[data-context-staging-node="full"]');
    const button = [...root.querySelectorAll("button")].find(item => item.textContent.includes("在侧栏查看"));
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`, { cwd })
  assert.equal(opened, true)
  const summary = '.cs-panel-stats summary'
  const details = '.cs-panel-stats'
  try {
    await abWait(browser, `document.querySelector(${JSON.stringify(summary)}) !== null`, { cwd, label: 'stats disclosure available' })
  } catch (error) {
    report.sidebar = abEval(browser, `({
      available: Boolean(document.querySelector("[data-context-staging-panel]")),
      card: document.querySelector('[data-context-staging-node="full"]')?.innerText.slice(0, 400),
      regions: [...document.querySelectorAll('[role="tab"]')].map(node => node.textContent)
    })`, { cwd })
    throw error
  }
  assert.equal(abEval(browser, `performance.getEntriesByType("resource").filter(x => x.name.includes("/context-staging/stats?")).length`, { cwd }), 0)
  assert.equal(ab(browser, ['click', summary], { cwd }).status, 0)
  await abWait(browser, `document.querySelector(${JSON.stringify(details)})?.innerText.includes("暂未观察到")`, { cwd, label: 'seed events excluded' })
  assert.equal(report.requests, 0)
  const composer = ab(browser, ['fill', '[role="textbox"]', 'State the next step without tools.'], { cwd })
  assert.equal(composer.status, 0, composer.stderr || composer.stdout)
  await abWait(browser, '[...document.querySelectorAll("button")].some(button => button.getAttribute("aria-label")?.includes("发送消息") && !button.disabled)', { cwd, label: 'composer send enabled' })
  assert.equal(ab(browser, ['find', 'role', 'button', 'click', '--name', '发送消息'], { cwd }).status, 0)
  try {
    await abWait(browser, `document.body.innerText.includes(${JSON.stringify(reply)})`, { cwd, label: 'loopback responder reply' })
  } catch (error) {
    report.page = abEval(browser, 'document.body.innerText.slice(-2500)', { cwd })
    throw error
  }
  const refresh = details + ' button'
  assert.equal(ab(browser, ['click', refresh], { cwd }).status, 0)
  report.stats = await abEval(browser, `fetch("/api/context-staging/stats?sessionId=" + ${JSON.stringify(capture.sessionId)}).then(response => response.json())`, { cwd })
  assert.equal(report.requests, 1)
  assert.equal(report.stats.stats.requests, 1)
  assert.equal(report.stats.stats.metrics.input.sum, 920)
  assert.equal(report.stats.stats.metrics.uncached.sum, 700)
  assert.equal(report.stats.stats.metrics.cached.sum, 220)
  await abWait(browser, `document.querySelector(${JSON.stringify(details)})?.innerText.includes("920")`, { cwd, label: 'actual input visible in the panel' })
  report.panelText = abEval(browser, `document.querySelector(${JSON.stringify(details)}).innerText`, { cwd })
  assert.match(report.panelText, /最近一次输入 920 Token/)
  assert.match(report.panelText, /总输入\s+920\s+920\s+1\/1/)
  assert.match(report.panelText, /未缓存输入\s+700\s+700\s+1\/1/)
  assert.match(report.panelText, /缓存输入\s+220\s+220\s+1\/1/)
} finally {
  try {
    if (browserStarted) report.browser = await cleanupAbSession(browser)
  } finally {
    report.stop = await web?.stop()
    responder.closeAllConnections()
    await new Promise(resolve => responder.close(resolve))
    await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2))
    console.log(JSON.stringify(report))
  }
}
