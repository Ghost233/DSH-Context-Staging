import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  ab, abEval, abWait, baseOverlayRows, cleanupAbSession, hostCli, isolatedEnv,
  prepareWebHome, runCommand, startScriptedResponder, startWebServer, writePatch,
} from './ui-harness.js'

const worktreeRoot = resolve(import.meta.dirname, '..')
const artifactsRoot = mkdtempSync(join(import.meta.dirname, '.acceptance-ui-silent-'))
const summary = { mode: 'scripted-local-only-rendering', artifactsRoot, scenarios: [], cleanup: [] }
const browserOptions = { cwd: worktreeRoot }
const recallSelector = 'details[data-context-staging-recall]'
const inspectRecall = `(() => { const transcript = document.querySelector('[data-conversation-session]'); if (!transcript) return false; return JSON.stringify({
  notices: [...document.querySelectorAll(${JSON.stringify(recallSelector)})].map(details => ({
    open: details.open, summary: details.querySelector('summary')?.textContent,
    visible: details.querySelector('summary')?.checkVisibility({ visibilityProperty: true }) === true,
    visibleText: details.innerText,
  })),
  nativeRecall: [...document.querySelectorAll('[data-context-source]')].some(el => el.textContent.trim() === 'context-staging'),
  transcriptHasRecall: transcript.textContent.includes('Context Staging recall ('),
}); })()`

async function verifyScenario(artifacts, evidence, group, silent) {
  const sessionId = evidence.sessionId
  const source = join(artifacts, group)
  const run = join(artifactsRoot, group)
  const home = join(run, 'home')
  const workspacePath = await realpath(join(source, 'workspace'))
  const browserSession = `t9-ui-${process.pid}-${group}`
  const cleanup = { group }
  summary.cleanup.push(cleanup)
  let server, responder, opened = false
  await mkdir(run)
  try {
    await prepareWebHome({ sourceHome: join(source, 'home'), home, sessionId, workspacePath, bundle: worktreeRoot, artifactsRoot: run })
    responder = await startScriptedResponder({ reply: 'UNUSED-RECALL-RENDERING' })
    const patchPath = await writePatch(home, `${group}.yml`, baseOverlayRows(responder.baseURL, join(home, 'storages', 'context-staging', 'snapshots.sqlite')))
    server = await startWebServer({ home, workspacePath, patchPath, label: group, logDir: run, env: isolatedEnv(home) })
    opened = true
    const open = ab(browserSession, ['open', server.url], { ...browserOptions, timeout: 120000 })
    assert.equal(open.status, 0, open.stderr || open.stdout)
    await abWait(browserSession, `(() => {
      const onboarding = [...document.querySelectorAll('button')].find(b => b.offsetParent && b.textContent.trim() === '继续');
      if (onboarding) { onboarding.click(); return false; }
      const items = [...document.querySelectorAll('[role=treeitem]')];
      const workspace = items.find(x => x.textContent.trim().startsWith('workspace'));
      if (workspace?.getAttribute('aria-expanded') === 'false') { workspace.click(); return false; }
      const item = items.find(x => x.textContent.includes('Record the settled conclusion now.')) || items.find(x => /run_code|Use [0-9]+ separate/.test(x.textContent));
      if (!item) return false;
      item.click();
      return true;
    })()`, { ...browserOptions, label: `${group} session in workspace tree` })
    await abWait(browserSession, `(() => {
      const transcript = document.querySelector('[data-conversation-session]');
      return Boolean(transcript?.textContent.includes('温度传感器校准') && transcript.textContent.includes('DONE'));
    })()`, { ...browserOptions, label: `${group} recalled transcript` })
    const initial = await abWait(browserSession, inspectRecall, { ...browserOptions, label: `${group} recall state` })
    assert.equal(initial.nativeRecall, false, `${group} must not render a duplicate native recall row`)
    let expanded
    if (silent) {
      assert.deepEqual(initial.notices, [])
      assert.equal(initial.transcriptHasRecall, false)
    } else {
      assert.equal(initial.notices.length, 1)
      assert.equal(initial.notices[0].open, false)
      assert.equal(initial.notices[0].visible, true)
      assert.match(initial.notices[0].summary, new RegExp(`${evidence.recallCount} (?:条线索|clues).*${evidence.recallTokens} Token`))
      assert.doesNotMatch(initial.notices[0].visibleText, /cards only, not opened/)
      const click = ab(browserSession, ['click', recallSelector + ' > summary'], browserOptions)
      assert.equal(click.status, 0, click.stderr || click.stdout)
      await abWait(browserSession, `document.querySelector(${JSON.stringify(recallSelector)})?.open === true`, { ...browserOptions, label: 'expanded recall details' })
      expanded = abEval(browserSession, inspectRecall, browserOptions)
      assert.match(expanded.notices[0].visibleText, /cards only, not opened/)
    }
    assert.equal(responder.requests.length, 0, `Inspecting ${group} unexpectedly requested a model`)
    return { group, silent, sessionId, initial, expanded, modelRequestsWhileBrowsing: responder.requests.length }
  } finally {
    try { if (opened) cleanup.browser = await cleanupAbSession(browserSession) } catch (error) { cleanup.browser = { error: error.message } }
    try { if (server) cleanup.server = await server.stop() } catch (error) { cleanup.server = { error: error.message } }
    if (responder) await responder.close()
  }
}

try {
  const { node } = hostCli()
  const capture = await runCommand(node, [join(import.meta.dirname, 'recall-acceptance.js')], { cwd: worktreeRoot, env: process.env, timeout: 300000 })
  await writeFile(join(artifactsRoot, 'recall-acceptance.log'), capture.stdout + capture.stderr)
  assert.equal(capture.code, 0, capture.stderr || capture.stdout)
  const record = capture.stdout.trim().split('\n').map(line => { try { return JSON.parse(line) } catch { return null } }).find(item => item?.artifacts)
  assert.equal(record?.mode, 'scripted isolated loopback')
  summary.recallArtifacts = record.artifacts
  for (const [group, silent] of [['silent', true], ['core', false]]) {
    const evidence = record.evidence.find(item => item.name === group)
    assert(evidence, `No validated request and recall event for ${group}`)
    if (silent) assert.equal(evidence.silent, true)
    summary.scenarios.push(await verifyScenario(record.artifacts, evidence, group, silent))
  }
  summary.outcome = 'passed'
} catch (error) {
  summary.outcome = 'failed'
  summary.error = error.message
  throw error
} finally {
  writeFileSync(join(artifactsRoot, 'summary.json'), JSON.stringify(summary, null, 2))
  console.log(JSON.stringify(summary))
}
