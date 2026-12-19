import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { apply, matchesSurface } from '../index.js'
import { applyFiles } from '../session-files.js'
import {
  alignPageEnd,
  buildC2Digest,
  buildCompactionCardIndex,
  buildTurnFoldManifest,
  diffTimelineDone,
  diffTodoCompleted,
  episodeDefaults,
  estimateThresholdTokens,
  extractEditedPaths,
  extractReadOnlyLines,
  extractSshCommand,
  hasBashFailureMarker,
  isBashVerificationSuccess,
  isSubstantialSummary,
  isWrapperTool,
  parseReadTarget,
  rangesSupersede,
  resolveEpisodeSettings,
  resolveHostCompactionPolicy,
  selectEntriesToSeal,
  selectTurnFoldSpan,
} from '../episode-staging.js'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const clientPreviewPattern = /\[\.\.\. omitted; context_staging_read (cs-file-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}) ([1-9]\d*)\/([1-9]\d*)\]\n\[Source ("(?:[^"\\]|\\.)*"), observation (0|[1-9]\d*)\]$/

test('resolveEpisodeSettings validates types, ranges, unknown keys, and regexes', () => {
  const defaults = resolveEpisodeSettings()
  assert.equal(defaults.keepRecentClusters, episodeDefaults.keepRecentClusters)
  assert.deepEqual(defaults.verifyCommandPatterns, [])
  assert.throws(() => resolveEpisodeSettings(null), /plain object/)
  assert.throws(() => resolveEpisodeSettings([]), /plain object/)
  assert.throws(() => resolveEpisodeSettings(new Date()), /plain object/)
  assert.throws(() => resolveEpisodeSettings(new Map()), /plain object/)
  assert.throws(() => resolveEpisodeSettings({ bogus: true }), /Unknown episode setting/)
  assert.throws(() => resolveEpisodeSettings({ keepRecentClusters: 0 }), /positive integer/)
  assert.throws(() => resolveEpisodeSettings({ minSealTokens: -1 }), /positive integer/)
  assert.throws(() => resolveEpisodeSettings({ safetyReserveTokens: -1 }), /non-negative integer/)
  assert.throws(() => resolveEpisodeSettings({ openWindowRatio: 0 }), /\(0, 1\]/)
  assert.throws(() => resolveEpisodeSettings({ thresholdRatio: 1.5 }), /\(0, 1\]/)
  assert.throws(() => resolveEpisodeSettings({ thresholdTokens: 0 }), /positive integer/)
  assert.throws(() => resolveEpisodeSettings({ verifyCommandPatterns: 'npm test' }), /array/)
  assert.throws(() => resolveEpisodeSettings({ verifyCommandPatterns: [''] }), /non-empty/)
  assert.throws(() => resolveEpisodeSettings({ verifyCommandPatterns: ['(unclosed'] }), /Invalid/)
  const custom = resolveEpisodeSettings({ keepRecentSteps: 0, thresholdTokens: 50000, verifyCommandPatterns: ['^npm test$'] })
  assert.equal(custom.keepRecentSteps, 0)
  assert.equal(custom.thresholdTokens, 50000)
  assert.equal(custom.compiledVerifyPatterns.length, 1)
})

test('wrapper tools, bash verification markers, and target parsing', () => {
  assert.equal(isWrapperTool('context_staging_browse'), true)
  assert.equal(isWrapperTool('read_mcp_resource'), true)
  assert.equal(isWrapperTool('mcp__termius__ssh_send'), true)
  assert.equal(isWrapperTool('mcp__termius__ssh_wait_for'), true)
  assert.equal(isWrapperTool('ssh_send'), true)
  assert.equal(isWrapperTool('subscribe_mcp_resource'), true)
  assert.equal(isWrapperTool('mcp__srv__read_mcp_resource'), true)
  assert.equal(isWrapperTool('mcp__termius__ssh_read'), false)
  assert.equal(isWrapperTool('read'), false)

  assert.equal(hasBashFailureMarker('ok\n[exit code: 0]\n'), false)
  assert.equal(hasBashFailureMarker('logged [exit code: 1] earlier\nPASS\n[exit code: 0]\n'), false, 'mid-output marker ignored')
  assert.equal(hasBashFailureMarker('fail\n[exit code: 1]\n'), true)
  assert.equal(hasBashFailureMarker('fail\n[exit code: -1]\n'), true)
  assert.equal(hasBashFailureMarker('x\n[timed out after 100ms]\n'), true)
  assert.equal(hasBashFailureMarker('x\n[killed by signal: SIGKILL]\n'), true)
  assert.equal(hasBashFailureMarker('x\n[stopped: cancelled]\n'), true)
  assert.equal(hasBashFailureMarker('x\n[still running after 50ms; moved to background job 1]\n'), true)

  const compiled = resolveEpisodeSettings({ verifyCommandPatterns: ['npm test'] }).compiledVerifyPatterns
  assert.equal(isBashVerificationSuccess(JSON.stringify({ command: 'npm test' }), 'PASS\n[exit code: 0]', compiled), true)
  assert.equal(isBashVerificationSuccess(JSON.stringify({ command: 'npm test' }), 'FAIL\n[exit code: 1]', compiled), false)
  assert.equal(isBashVerificationSuccess(JSON.stringify({ command: 'echo hi' }), 'hi', compiled), false)
  assert.equal(isBashVerificationSuccess(JSON.stringify({ command: 'npm test' }), 'PASS', []), false)

  assert.equal(parseReadTarget('context_staging_browse', '{}'), null)
  assert.equal(parseReadTarget('mcp__termius__ssh_send', '{"data":"ls\\n"}'), null)
  const rMeta = parseReadTarget('read', '{"file_path":"/arg/a.js"}', { path: '/meta/a.js', offset: 10, lines: 20, totalLines: 100 })
  assert.deepEqual(rMeta, { targetKey: 'path:/meta/a.js', label: 'a.js', path: '/meta/a.js', range: { start: 10, end: 29, totalLines: 100 }, inferred: false })
  const rArg = parseReadTarget('read', '{"file_path":"/arg/b.js","offset":1,"limit":50}')
  assert.equal(rArg.targetKey, 'path:/arg/b.js')
  assert.equal(rangesSupersede({ range: { start: 10, end: 20 } }, { range: { start: 1, end: 50 } }), true)
  assert.equal(rangesSupersede({ range: { start: 10, end: 20 } }, { range: { start: 15, end: 50 } }), false)

  assert.equal(parseReadTarget('context_staging_read', '{"id":"cs-file-abc","part":2}').targetKey, 'card:cs-file-abc#2')
  assert.equal(parseReadTarget('grep', '{"path":"/var/log","pattern":"ERROR"}').targetKey, 'search:/var/log')
  assert.equal(parseReadTarget('bash', '{"command":"cat /etc/nginx/nginx.conf"}').targetKey, 'inferred:/etc/nginx/nginx.conf')
  assert.equal(parseReadTarget('bash', '{"command":"curl https://example.com/api/v1"}').targetKey, 'tool:bash', 'URL is not inferred as path')
  const sshCmd = extractSshCommand('mcp__termius__ssh_send', '{"data":"nl -ba /var/log/nginx/error.log | sed -n 1,50p\\n"}')
  assert.equal(sshCmd.server, 'termius')
  const sshMap = new Map([[sshCmd.server, sshCmd.command]])
  assert.equal(parseReadTarget('mcp__termius__ssh_read', '{}', undefined, sshMap).targetKey, 'inferred:/var/log/nginx/error.log')
  assert.equal(parseReadTarget('mcp__github__get_issue', '{}', undefined, sshMap).targetKey, 'tool:mcp__github__get_issue', 'recentSshCommand does not leak across MCP servers')
  assert.equal(parseReadTarget('mcp__termius__ssh_read', '{}', undefined, 'uname -a').targetKey, 'tool:mcp__termius__ssh_read')
  assert.deepEqual(extractEditedPaths('apply_patch', JSON.stringify({
    patch: '*** Begin Patch\n*** Update File: /a.js\n*** Add File: /b.js\n*** Move to: /c.js\n*** End Patch',
  })), ['/a.js', '/b.js', '/c.js'])
})

test('estimateThresholdTokens, timeline/todo diffs, and substantial summary check', () => {
  const settings = resolveEpisodeSettings()
  assert.equal(estimateThresholdTokens({ contextWindow: 131072, maxTokens: 16384, settings }), 49152)
  assert.equal(estimateThresholdTokens({ contextWindow: 262144, maxTokens: 8192, settings }), 188416)
  assert.equal(estimateThresholdTokens({ contextWindow: 524288, maxTokens: 65536, settings }), 393216)
  assert.equal(estimateThresholdTokens({ contextWindow: 95000, maxTokens: 30000, settings }), 65000, 'clamped to messageBudget when pressureBudget <= 0')

  const t1 = diffTimelineDone(new Map(), { id: 'tree-1', tasks: [{ id: 'a', status: 'done' }, { id: 'b', status: 'running' }] })
  assert.equal(t1.changed, false, 'initial done task does not fire')
  const t2 = diffTimelineDone(t1.next, { id: 'tree-1', tasks: [{ id: 'a', status: 'done' }, { id: 'b', status: 'done' }] })
  assert.equal(t2.changed, true, 'transition to done fires')
  const t3 = diffTimelineDone(t2.next, { id: 'tree-1', tasks: [{ id: 'a', status: 'done' }, { id: 'b', status: 'done', children: [{ id: 'c', status: 'done' }] }] })
  assert.equal(t3.changed, true, 'newly appended done task in existing tree fires')
  const tNew = diffTimelineDone(t3.next, { id: 'tree-2', tasks: [{ id: 'x', status: 'done' }] })
  assert.equal(tNew.changed, false, 'brand new tree with pre-existing done task does not fire')
  // Colon prefix collision: tree 'a' with task 'b:1' must not match brand-new tree 'a:b'.
  const tc1 = diffTimelineDone(new Map(), { id: 'a', tasks: [{ id: 'b:1', status: 'running' }] })
  const tc2 = diffTimelineDone(tc1.next, { id: 'a:b', tasks: [{ id: '1', status: 'done' }] })
  assert.equal(tc2.changed, false, 'no colon prefix collision across tree IDs')
  // Cycle guard in walkTimelineTasks.
  const cyc = { id: 'loop', status: 'done', children: [] }
  cyc.children.push(cyc)
  assert.doesNotThrow(() => diffTimelineDone(new Map(), { id: 'cyc', tasks: [cyc] }))

  const td1 = diffTodoCompleted(new Map(), [{ id: '1', status: 'completed' }, { id: '2', status: 'in_progress' }])
  assert.equal(td1.changed, false)
  const td2 = diffTodoCompleted(td1.next, [{ id: '1', status: 'completed' }, { id: '2', status: 'completed' }])
  assert.equal(td2.changed, true)

  assert.equal(isSubstantialSummary('short', 200), false)
  assert.equal(isSubstantialSummary('x'.repeat(210) + ':', 200), false, 'trailing colon near threshold is lead-in')
  assert.equal(isSubstantialSummary('x'.repeat(210) + '：', 200), false)
  assert.equal(isSubstantialSummary('x'.repeat(210) + '.', 200), true)
})

test('buildC2Digest unwraps JSON ssh_read read-only, extracts log/code/plain summaries, and respects UTF-8 cap', () => {
  assert.equal(buildC2Digest({ label: 'tiny', rawText: 'hello' }), undefined)

  const innerLines = [
    'nl -ba /var/log/nginx/error.log',
    '     1\t2026/02/15 03:10:00 [notice] 100#0: start worker',
    '     2\t2026/02/15 03:11:00 [emerg] 100#0: bind() to 0.0.0.0:80 failed',
    ...Array.from({ length: 40 }, (_, i) => `     ${i + 3}\t2026/02/15 03:12:${String(i).padStart(2, '0')} [error] 100#*${i + 1} connect() failed (111: Connection refused)`),
    '    43\t2026/02/15 03:15:00 [warn] 100#0: upstream timeout',
  ].join('\r\n') + '\r\n'
  const wrapped = JSON.stringify({ data: innerLines, closed: false, terminalId: 't-1' })
  const extracted = extractReadOnlyLines(wrapped)
  assert.equal(extracted.unwrapped, true)
  assert.equal(extracted.totalLines, 44)
  const digest = buildC2Digest({ label: 'error.log', rawText: wrapped, maxBytes: 1200 })
  assert.ok(digest)
  assert.ok(Buffer.byteLength(digest) <= 1200)
  assert.match(digest, /, logical\]/)
  assert.match(digest, /Time: 2026\/02\/15 03:10:00 \.\. 2026\/02\/15 03:15:00/)
  assert.match(digest, /emerg=1 error=40 warn=1 notice=1/)
  assert.match(digest, /bind\(\) to 0\.0\.0\.0:80 failed/)
  assert.match(digest, /Archived after you viewed the full output earlier in this turn/)
  assert.equal(digest.includes('deterministic summary only'), false)
  // Deduplicated repeated *N connection refused errors
  assert.equal((digest.match(/Connection refused/g) ?? []).length, 1)

  const code = [
    'export async function loadConfig(path) {',
    ...Array.from({ length: 30 }, (_, i) => `  const v${i} = ${i}`),
    '}',
    'export class ServerRunner {',
    '  start() {}',
    '}',
    '[exit code: 0]',
  ].join('\n')
  const codeDigest = buildC2Digest({ label: 'server.js', rawText: code, maxBytes: 800, isBash: true })
  assert.match(codeDigest, /Outline:/)
  assert.match(codeDigest, /export async function loadConfig/)
  assert.match(codeDigest, /Status: \[exit code: 0\]/)
  const nonBashCode = buildC2Digest({ label: 'server.js', rawText: code, maxBytes: 800, isBash: false })
  assert.equal(nonBashCode.includes('Status:'), false)

  // ReDoS linear-time guard, adjacent escaped newlines, non-first payload key, trailing \", \/ and \uXXXX.
  const evil = 'a\\nb\\nc\\n' + '","a"'.repeat(20000)
  const t0 = performance.now()
  extractReadOnlyLines(evil)
  assert.ok(performance.now() - t0 < 200, 'extractReadOnlyLines stays linear without ReDoS')
  assert.equal(extractReadOnlyLines('a\\n\\n\\n\\nb').unwrapped, true, 'adjacent escaped newlines counted')
  // Truncated JSON (no closing brace) directly exercises the linear-scan fallback unescape branch.
  assert.deepEqual(extractReadOnlyLines('{"closed":false,"data":"a\\/1\\n\\u4e2d\\nc\\n\\""').lines, ['a/1', '中', 'c', '"'])
  assert.equal(hasBashFailureMarker('err\n[exit code: 2]\n(Omitted 5000 bytes. Full formatted result stored at: /tmp/spill.txt)\n'), true, 'trailing spill notice does not mask bash exit code')

  const plainCjk = Array.from({ length: 40 }, (_, i) => `中文数据行😀编号${i} ${'内容'.repeat(20)}`).join('\n')
  const cjkDigest = buildC2Digest({ label: 'notes.txt', rawText: plainCjk, maxBytes: 500 })
  assert.ok(cjkDigest && Buffer.byteLength(cjkDigest) <= 500)
  assert.equal(cjkDigest.includes('\uFFFD'), false, 'no split UTF-8/surrogate')
  assert.match(cjkDigest, /Head:/)
  assert.match(cjkDigest, /Tail:/)
})

test('alignPageEnd aligns to newline or even-backslash JSON escaped newline', () => {
  const plain = 'a'.repeat(550) + '\n' + 'b'.repeat(200)
  assert.equal(alignPageEnd(plain, 0, 600, plain.length), 551)
  assert.equal(alignPageEnd(plain, 0, 50, plain.length), 50)
  assert.equal(alignPageEnd(plain, 0, plain.length, plain.length), plain.length, 'keeps stop at end')

  // UTF-8 byte backtracking on CJK (3 B/char): newline 100 CJK chars (300 B) before stop is NOT reached when maxBacktrack=256.
  const cjk = '中'.repeat(300) + '\n' + '文'.repeat(200)
  assert.equal(alignPageEnd(cjk, 0, 401, cjk.length, 256), 401, 'does not backtrack > 256 UTF-8 bytes on CJK')
  assert.equal(alignPageEnd(cjk, 0, 351, cjk.length, 256), 301, 'backtracks 150 UTF-8 bytes to newline on CJK')

  // Backslash parity checks from index 0 across start boundary.
  const crossStart = '\\'.repeat(300) + 'n' + 'x'.repeat(300)
  assert.equal(alignPageEnd(crossStart, 0, 350, crossStart.length), 350)
  assert.equal(alignPageEnd(crossStart, 1, 350, crossStart.length), 350)

  const jsonEsc = '{"data":"' + 'x'.repeat(540) + '\\r\\n' + 'y'.repeat(100) + '"}'
  assert.equal(alignPageEnd(jsonEsc, 0, 600, jsonEsc.length), 9 + 540 + 4)

  const oddSlash = 'x'.repeat(560) + '\\\\n' + 'y'.repeat(100)
  // Two backslashes before n means an escaped literal backslash followed by 'n' (NOT a newline).
  assert.equal(alignPageEnd(oddSlash, 0, 600, oddSlash.length), 600)

  const tripleSlash = 'x'.repeat(560) + '\\\\\\n' + 'y'.repeat(100)
  // Three backslashes: two escape each other, third precedes n -> actual escaped newline.
  assert.equal(alignPageEnd(tripleSlash, 0, 600, tripleSlash.length), 564)
})

test('selectEntriesToSeal enforces consumed invariant, wrapper exemption, B1/B2/B3/B6, batch atomicity, and pinning', () => {
  const settings = resolveEpisodeSettings({ keepRecentClusters: 2, minSealTokens: 1000, keepRecentSteps: 1, maxOpenTokens: 5000 })
  const mk = (seq, step, targetKey, tokens, extra = {}) => ({
    seq, step, targetKey, estimatedTokens: tokens, consumed: true, sealed: false, ...extra,
  })

  // Unconsumed entries are never sealed.
  assert.deepEqual(selectEntriesToSeal({
    entries: [mk(1, 1, 'path:/a', 4000, { consumed: false }), mk(2, 2, 'path:/b', 4000, { consumed: false })],
    currentStep: 3, triggers: { writeSuccess: true, b1Step: 2 }, settings,
  }).selected, [])

  // B2 keeps newest 2 clusters; search:/dir aliases into path:/dir/file without eating a slot.
  const b2 = selectEntriesToSeal({
    entries: [
      mk(1, 1, 'path:/old', 1500),
      mk(2, 2, 'path:/mid', 1500),
      mk(3, 3, 'search:/dir', 1000),
      mk(4, 4, 'path:/dir/file.js', 1000),
    ],
    currentStep: 5, settings,
  })
  assert.deepEqual(b2.selected.map(s => s.seq), [1])
  assert.equal(b2.reason, 'b2-switch')

  // Wrapper steps (gaps in step numbers) do not break protected newest reading step.
  const wrappedGap = selectEntriesToSeal({
    entries: [mk(1, 1, 'path:/a', 1500), mk(2, 2, 'path:/b', 1500), mk(3, 8, 'path:/c', 1500)],
    currentStep: 12, settings,
  })
  assert.deepEqual(wrappedGap.selected.map(s => s.seq), [1])

  // B1 keeps latest edited read 1 step even when sharing batchId with another read.
  const b1 = selectEntriesToSeal({
    entries: [mk(1, 1, 'path:/err.log', 500, { batchId: 10 }), mk(2, 1, 'path:/app.js', 500, { batchId: 10 })],
    currentStep: 3, triggers: { writeSuccess: true, b1Step: 2, editedPaths: new Set(['/app.js']) }, settings,
  })
  assert.deepEqual(b1.selected.map(s => s.seq), [1])
  assert.equal(b1.reason, 'b1-write')

  // B3 substantialText uses c1 (and propagates c1 across batch siblings); timelineDone uses c2.
  const b3Text = selectEntriesToSeal({
    entries: [mk(1, 1, 'path:/a', 500)],
    currentStep: 3, triggers: { substantialText: true, b3Step: 2 }, settings,
  })
  assert.deepEqual(b3Text.selected, [{ seq: 1, payload: 'c1', reason: 'b3-done' }])
  const b3Tl = selectEntriesToSeal({
    entries: [mk(1, 1, 'path:/a', 500)],
    currentStep: 3, triggers: { timelineDone: true, b3Step: 2 }, settings,
  })
  assert.deepEqual(b3Tl.selected, [{ seq: 1, payload: 'c2', reason: 'b3-done' }])

  // Pinning protects target outside hardPressure, bypassed under hardPressure.
  const pinned = new Set(['path:/a'])
  const noHard = selectEntriesToSeal({
    entries: [mk(1, 1, 'path:/a', 2000), mk(2, 2, 'path:/b', 2000), mk(3, 3, 'path:/c', 2000)],
    currentStep: 4, pinnedTargets: pinned, settings,
  })
  assert.equal(noHard.selected.some(s => s.seq === 1), false)
  const hard = selectEntriesToSeal({
    entries: [mk(1, 1, 'path:/a', 2000), mk(2, 2, 'path:/b', 2000)],
    currentStep: 3, pinnedTargets: pinned, estThreshold: 20000, measuredTotal: 19000,
    settings: resolveEpisodeSettings({ safetyReserveTokens: 5000, keepRecentClusters: 2 }),
  })
  assert.equal(hard.hardPressure, true)
  assert.ok(hard.selected.some(s => s.seq === 1))

  // Parallel batch atomicity folds eligible sibling in.
  const batched = selectEntriesToSeal({
    entries: [
      mk(1, 1, 'path:/a', 1500, { batchId: 10 }),
      mk(2, 1, 'path:/b', 1500, { batchId: 10 }),
      mk(3, 2, 'path:/c', 1500),
    ],
    currentStep: 3, settings,
  })
  assert.deepEqual(batched.selected.map(s => s.seq).sort(), [1, 2])

  // Superseded entry uses c1, waits for consumed supersededBySeq, does NOT pull active batch sibling; wrapper/skipStage ignored.
  const supWait = selectEntriesToSeal({
    entries: [
      mk(1, 1, 'path:/a', 1200, { superseded: true, supersededBySeq: 2, batchId: 9 }),
      mk(2, 2, 'path:/a', 1200, { consumed: false }),
      mk(3, 1, 'path:/b', 1200, { batchId: 9 }),
    ],
    currentStep: 3, settings,
  })
  assert.deepEqual(supWait.selected, [], 'superseded waits until superseding read is consumed')
  const sup = selectEntriesToSeal({
    entries: [
      mk(1, 1, 'path:/a', 1200, { superseded: true, supersededBySeq: 2, batchId: 9 }),
      mk(2, 2, 'path:/a', 1200, { consumed: true }),
      mk(3, 1, 'path:/b', 1200, { batchId: 9 }),
      mk(4, 1, 'path:/tiny', 100, { skipStage: true }),
      mk(5, 3, 'tool:ssh_send', 5000, { isWrapper: true }),
    ],
    currentStep: 4, settings,
  })
  assert.deepEqual(sup.selected, [{ seq: 1, payload: 'c1', reason: 'superseded' }])

  // B2 equal-step tie-break keeps higher maxSeq, and B6 with safetyReserveTokens=0 triggers at measuredTotal === estThreshold.
  const tie = selectEntriesToSeal({
    entries: [
      mk(1, 1, 'path:/old-seq', 1500),
      mk(2, 1, 'path:/new-seq', 1500),
      mk(3, 2, 'path:/newest', 1500),
    ],
    currentStep: 3, settings,
  })
  assert.deepEqual(tie.selected.map(s => s.seq), [1])
  const zeroReserve = selectEntriesToSeal({
    entries: [mk(1, 1, 'path:/a', 1000)],
    currentStep: 2, estThreshold: 10000, measuredTotal: 10000,
    settings: resolveEpisodeSettings({ safetyReserveTokens: 0 }),
  })
  assert.deepEqual(zeroReserve.selected.map(s => s.seq), [1])
})

function createHarness(t, configExtra = {}) {
  let root
  const ready = mkdtemp(join(import.meta.dirname, '.episode-int-')).then(dir => {
    root = dir
    t.after(() => rm(dir, { recursive: true, force: true }))
    return dir
  })
  return ready.then(evidenceDir => {
    const listeners = new Map()
    const tools = new Map()
    const routes = new Map()
    const events = new Map()
    const replacements = []
    const prunes = []
    let measuredTotal = 10000
    const userFolds = []
    let compactionConfig = undefined
    const session = {
      id: 'ep-session-1',
      seq: 1,
      header: { id: 'ep-session-1' },
      surface: { nodes: [], contentGeneration: 0, replaceGeneration: 0 },
      messages: [],
      requestContext: () => ({ provider: 'local', model: 'summarymodel', contextWindow: 131072 }),
      requestHeader: () => ({ config: { provider: 'local', model: 'summarymodel', maxTokens: 16384 } }),
      deriveMessages() { return this.messages },
      deriveEventMessage: e => e.type === 'user/message' ? e.data : e.data.message,
      async readEvents(start, end = start + 1) {
        const out = []
        for (let s = start; s < end; s++) if (events.has(s)) out.push(events.get(s))
        return out
      },
      append(batch) {
        const published = batch.map(([type, data, options]) => {
          const e = { seq: this.seq++, type, data, ...options }
          events.set(e.seq, e)
          if (type === 'compaction/prune') prunes.push(data)
          if (type === 'tool/result') {
            const pos = this.surface.nodes.indexOf(options.surfaceOp.startSeq)
            assert(pos >= 0, `target seq ${options.surfaceOp.startSeq} missing from surface`)
            this.surface.nodes[pos] = e.seq
            const msgIdx = this.messages.findIndex(m => m.source?.callId === data.message.source?.callId && m.role === 'tool')
            if (msgIdx >= 0) this.messages[msgIdx] = data.message
            replacements.push({ source: options.surfaceOp.startSeq, event: e, message: data.message })
          }
          if (type === 'user/message' && options?.surfaceOp?.op === 'replace') {
            const startIdx = this.surface.nodes.indexOf(options.surfaceOp.startSeq)
            const endIdx = this.surface.nodes.indexOf(options.surfaceOp.endSeq)
            assert(startIdx >= 0 && endIdx >= startIdx, `invalid span replace ${options.surfaceOp.startSeq}..${options.surfaceOp.endSeq}`)
            this.surface.nodes.splice(startIdx, endIdx - startIdx + 1, e.seq)
            userFolds.push({ start: options.surfaceOp.startSeq, end: options.surfaceOp.endSeq, event: e, message: data })
          }
          return e
        })
        this.surface.contentGeneration++
        this.surface.replaceGeneration++
        return published
      },
    }
    const ctx = {
      on(name, fn) {
        assert.equal(listeners.has(name), false, `duplicate listener ${name}`)
        listeners.set(name, fn)
      },
      effect: fn => fn(),
      get: name => name === 'compaction' ? (compactionConfig ? { config: compactionConfig } : undefined) : undefined,
      inject(deps, fn) {
        if (deps.includes('webServer')) {
          fn({ effect: f => f(), webServer: { register: r => { routes.set(r.path, r); return () => routes.delete(r.path) } } })
        }
      },
      tools: { register: def => { tools.set(def.name, def); return () => tools.delete(def.name) } },
      logger: { warn(...args) { throw new Error(`unexpected warn: ${args.map(String).join(' ')}`) }, debug() {} },
      sessions: { get: id => id === session.id ? session : undefined, flush: async () => true },
      tokenMeter: {
        measure: () => ({ totalTokens: measuredTotal }),
        estimateMessage: m => Math.ceil(JSON.stringify(m.content).length / 4),
      },
    }
    apply(ctx, {
      evidenceDir,
      enabled: true,
      autoStage: true,
      stageTiming: 'episode',
      finalAnswerBatch: true,
      finalAnswerTools: ['read', 'bash', 'mcp__termius__ssh_read'],
      finalAnswerRetain: { read: [], bash: [], mcp__termius__ssh_read: [] },
      ...configExtra,
    })
    listeners.get('session/created')?.(session)
    const agent = { session, inbox: { nextStep: [], nextTurn: [] } }
    const emit = (type, data = {}, surfaceOp) => {
      const e = { seq: session.seq++, type, data, surfaceOp }
      events.set(e.seq, e)
      if (surfaceOp === 'append') {
        session.surface.nodes.push(e.seq)
        session.surface.contentGeneration++
        session.messages.push(e.type === 'user/message' && !e.data.message ? e.data : e.data.message)
      }
      listeners.get('session/event')(session, e)
      return e
    }
    const preStep = async (turn, step, signal = new AbortController().signal, onNext) => {
      let order = []
      const res = await listeners.get('agent/pre-step')({ agent, signal, turn, step }, async () => {
        order.push('next')
        onNext?.()
        return { kind: 'enter', messages: [] }
      })
      return { res, signal, order }
    }
    const stream = signal => listeners.get('llm/stream')({ sessionId: session.id, signal, messages: session.messages }, () => ({}))
    const execCtx = callId => ({ agent, session, signal: new AbortController().signal, ...(callId ? { callId } : {}) })
    return {
      evidenceDir, session, agent, listeners, tools, routes, events, replacements, prunes, userFolds,
      emit, preStep, stream, execCtx,
      setMeasured: v => { measuredTotal = v },
      setCompactionConfig: c => { compactionConfig = c },
    }
  })
}

test('episode integration: consumed invariant, B1 mid-turn C2 seal before next(), readOwner header, client.js footer, and retry', async t => {
  const h = await createHarness(t, { advancedTools: true })
  const sig = new AbortController().signal
  h.emit('user/message', { turn: 1, message: { role: 'user', content: [{ type: 'text', text: 'check log' }] } }, 'append')
  h.emit('turn/start', { turn: 1 })
  h.emit('step/start', { turn: 1, step: 1 })
  await h.preStep(1, 1, sig)
  h.emit('assistant/message', {
    turn: 1, step: 1,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: JSON.stringify({ file_path: '/var/log/app.log' }) }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  const logBody = [
    '<path>/var/log/app.log</path>',
    '<type>file</type>',
    '<content>',
    '1: 2026-05-01 01:00:00 [info] booted',
    '2: 2026-05-01 01:01:00 [emerg] fatal disk full on /data',
    ...Array.from({ length: 80 }, (_, i) => `${i + 3}: 2026-05-01 01:02:00 [info] padding line ${i} ${'z'.repeat(80)}`),
    '</content>',
  ].join('\n')
  const r1 = h.emit('tool/result', {
    turn: 1, step: 1, meta: { path: '/var/log/app.log', offset: 1, lines: 82, totalLines: 82 },
    message: { id: 'm1', role: 'tool', source: { callId: 'c1' }, isError: false, content: [{ type: 'text', text: logBody }] },
  }, 'append')
  h.emit('step/end', { turn: 1, step: 1 })

  // Step 2: max-tokens and error/missing finish assistant/messages must NOT mark r1 as consumed.
  h.emit('step/start', { turn: 1, step: 2 })
  await h.preStep(1, 2, sig)
  h.stream(sig)
  h.emit('assistant/message', {
    turn: 1, step: 2,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c2', name: 'edit', arguments: JSON.stringify({ file_path: '/tmp/other.js' }) }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'max-tokens' } } }],
  }, 'append')
  h.emit('tool/result', {
    turn: 1, step: 2,
    message: { id: 'm2', role: 'tool', source: { callId: 'c2' }, isError: false, content: [{ type: 'text', text: 'edited' }] },
  }, 'append')
  h.emit('step/end', { turn: 1, step: 2 })

  h.emit('step/start', { turn: 1, step: 3 })
  await h.preStep(1, 3, sig)
  assert.equal(h.replacements.length, 0, 'unconsumed (max-tokens) result must not seal')

  // Step 3: in-band finish error must NOT mark r1 consumed (and must preserve the B1 edit trigger from step 2).
  h.stream(sig)
  h.emit('assistant/message', {
    turn: 1, step: 3,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c3-err', name: 'bash', arguments: '{"command":"echo retry"}' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'error', message: 'in-band error' } } }],
  }, 'append')
  h.emit('step/end', { turn: 1, step: 3 })
  h.emit('step/start', { turn: 1, step: 4 })
  await h.preStep(1, 4, sig)
  assert.equal(h.replacements.length, 0, 'in-band finish error must not mark r1 consumed')

  // Step 4: clean assistant/message with a harmless bash call consumes r1; the preserved B1 trigger from step 2 seals r1 at step 5.
  h.stream(sig)
  h.emit('assistant/message', {
    turn: 1, step: 4,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c4', name: 'bash', arguments: '{"command":"echo ok"}' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  h.emit('tool/result', {
    turn: 1, step: 4,
    message: { id: 'm4', role: 'tool', source: { callId: 'c4' }, isError: false, content: [{ type: 'text', text: 'ok' }] },
  }, 'append')
  h.emit('step/end', { turn: 1, step: 4 })

  // Step 5 pre-step: r1 must be sealed BEFORE next() (ahead of compaction-basic).
  h.emit('step/start', { turn: 1, step: 5 })
  let replacementsWhenNextRan = -1
  await h.preStep(1, 5, sig, () => { replacementsWhenNextRan = h.replacements.length })
  assert.equal(replacementsWhenNextRan, 1, 'sealed before next()')
  assert.equal(h.replacements[0].source, r1.seq)
  const text = h.replacements[0].message.content[0].text
  assert.match(text, /fatal disk full on \/data/)
  const match = clientPreviewPattern.exec(text)
  assert.ok(match, 'replacement matches client.js parseReplacement trailing 2 lines')
  const cardId = match[1]
  assert.equal(h.prunes.length, 1)
  assert.deepEqual(h.prunes[0].shadowedSeqs, [r1.seq])

  // Card header keeps version, id, sessionId as first 3 keys within 1024 B for readOwner().
  const files = await readdir(h.evidenceDir)
  const cardFile = files.find(f => f.includes(cardId) && f.endsWith('.json'))
  assert.ok(cardFile)
  const rawCard = await readFile(join(h.evidenceDir, cardFile), 'utf8')
  assert.match(rawCard.slice(0, 1024), /^\{"version":2,"id":"cs-file-[^"]+","sessionId":"ep-session-1",/)
  const parsedCard = JSON.parse(rawCard)
  assert.equal(parsedCard.episode.reason, 'b1-write')
  assert.ok(typeof parsedCard.results[0].summary === 'string' && parsedCard.results[0].summary.length > 0)

  // context_staging_retry returns committed for an already-committed C2 card.
  const retry = h.tools.get('context_staging_retry')
  const retryRes = await retry.execute({ id: cardId }, h.execCtx())
  assert.equal(retryRes.status, 'committed')

  // Web cards route exposes episode label/reason.
  const cardsRoute = h.routes.get('/api/context-staging/cards')
  if (cardsRoute) {
    let status, body = ''
    await cardsRoute.handler(
      { method: 'GET', url: `/api/context-staging/cards?sessionId=${h.session.id}` },
      { writeHead: s => { status = s }, end: b => { body = b } },
    )
    assert.equal(status, 200)
    const payload = JSON.parse(body)
    assert.equal(payload.cards[0].conclusion, 'b1-write')
    assert.equal(payload.cards[0].title, 'app.log')
  }

  // Re-reading the sealed card via context_staging_read restores exact original content verbatim.
  const readTool = h.tools.get('context_staging_read')
  const restored = await readTool.execute({ id: cardId, part: 1, selection: { maxBytes: 4000 } }, h.execCtx())
  const page = JSON.parse(restored[0].text)
  assert.ok(page.pieces[0].text.includes('fatal disk full on /data'))
  assert.ok(page.pieces[0].text.endsWith('\n'), 'alignPageEnd aligns page boundary to newline')
  // Legacy pageBytes bypasses alignment for exact replay.
  const legacy = await readTool.execute({ id: cardId, part: 1, selection: { maxBytes: 4000 }, pageBytes: 1003 }, h.execCtx())
  const legacyPage = JSON.parse(legacy[0].text)
  assert.equal(Buffer.byteLength(legacyPage.pieces[0].text), 1003)

  // Turn-end fallback does not re-stage already sealed r1.
  h.stream(sig)
  h.emit('assistant/message', {
    turn: 1, step: 5,
    message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }],
  }, 'append')
  h.emit('step/end', { turn: 1, step: 5 })
  await h.listeners.get('agent/turn-stopping')({ agent: h.agent, signal: sig, turn: 1 })
  assert.equal(h.replacements.length, 1)
})

test('episode integration: browse auto-retire, explicit readbacks stay verbatim mid-turn and retire cross-turn, request-error and compaction resilience', async t => {
  const h = await createHarness(t, { episode: { keepRecentClusters: 1, minSealTokens: 100 } })
  const sig1 = new AbortController().signal
  h.emit('user/message', { turn: 1, message: { role: 'user', content: [{ type: 'text', text: 'read ssh' }] } }, 'append')
  h.emit('turn/start', { turn: 1 })
  h.emit('step/start', { turn: 1, step: 1 })
  await h.preStep(1, 1, sig1)
  h.emit('assistant/message', {
    turn: 1, step: 1,
    message: { role: 'assistant', content: [
      { type: 'tool-call', id: 's1', name: 'mcp__termius__ssh_read', arguments: '{}' },
      { type: 'tool-call', id: 's2', name: 'mcp__termius__ssh_read', arguments: '{}' },
    ] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  const sshLog = tag => JSON.stringify({
    data: [
      `2026/05/01 00:00:01 [info] start ${tag}`,
      `2026/05/01 00:00:02 [emerg] ${tag}_ANCHOR_TOKEN critical failure`,
      ...Array.from({ length: 60 }, (_, i) => `2026/05/01 00:01:${String(i).padStart(2, '0')} [info] ${tag} row ${i} ${'a'.repeat(80)}`),
    ].join('\r\n') + '\r\n',
    closed: false,
  })
  h.emit('tool/result', { turn: 1, step: 1, message: { id: 'sm1', role: 'tool', source: { callId: 's1' }, isError: false, content: [{ type: 'text', text: sshLog('ALPHA') }] } }, 'append')
  h.emit('tool/result', { turn: 1, step: 1, message: { id: 'sm2', role: 'tool', source: { callId: 's2' }, isError: false, content: [{ type: 'text', text: sshLog('BETA') }] } }, 'append')
  h.emit('step/end', { turn: 1, step: 1 })
  // Simulate transient agent/request-error + assistant/attempt + compaction cycle in episode mode: neither drops live turn.sources or keepReads.
  await h.listeners.get('agent/request-error')({ agent: h.agent, signal: sig1 }, async () => {})
  h.emit('assistant/attempt', { turn: 1, step: 2 })
  h.emit('compaction/start', { turn: 1 })
  h.emit('compaction/end', { turn: 1 })
  h.emit('step/start', { turn: 1, step: 2 })
  await h.preStep(1, 2, sig1)
  h.stream(sig1)
  h.emit('assistant/message', {
    turn: 1, step: 2,
    message: { role: 'assistant', content: [{ type: 'text', text: 'Recorded both.' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }],
  }, 'append')
  h.emit('step/end', { turn: 1, step: 2 })
  await h.listeners.get('agent/turn-stopping')({ agent: h.agent, signal: sig1, turn: 1 })
  h.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(h.replacements.length, 2)
  const cardId = clientPreviewPattern.exec(h.replacements[0].message.content[0].text)[1]

  // Turn 2: browse -> read part 1 -> read part 2; browse auto-retires on leaving nav; part 1 readback retires with C2 digest (never bare).
  const sig2 = new AbortController().signal
  h.emit('user/message', { turn: 2, message: { role: 'user', content: [{ type: 'text', text: 'inspect' }] } }, 'append')
  h.emit('turn/start', { turn: 2 })
  h.emit('step/start', { turn: 2, step: 1 })
  await h.preStep(2, 1, sig2)
  const browseTool = h.tools.get('context_staging_browse')
  const readTool = h.tools.get('context_staging_read')
  h.emit('assistant/message', {
    turn: 2, step: 1,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'b1', name: 'context_staging_browse', arguments: '{}' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  const bOut = browseTool.output.render({}, browseTool.execute({}, h.execCtx('b1')))
  const bEvt = h.emit('tool/result', { turn: 2, step: 1, message: { id: 'bm1', role: 'tool', source: { callId: 'b1' }, isError: false, content: bOut } }, 'append')
  h.emit('step/end', { turn: 2, step: 1 })

  // Step 2: browse consumed and left for read part 1.
  h.emit('step/start', { turn: 2, step: 2 })
  await h.preStep(2, 2, sig2)
  h.stream(sig2)
  h.emit('assistant/message', {
    turn: 2, step: 2,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'r1', name: 'context_staging_read', arguments: JSON.stringify({ id: cardId, part: 1, selection: { maxBytes: 4000 } }) }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  const r1Out = await readTool.execute({ id: cardId, part: 1, selection: { maxBytes: 4000 } }, h.execCtx('r1'))
  const r1Evt = h.emit('tool/result', { turn: 2, step: 2, message: { id: 'rm1', role: 'tool', source: { callId: 'r1' }, isError: false, content: r1Out } }, 'append')
  h.emit('step/end', { turn: 2, step: 2 })

  // Step 3: browse page bEvt is auto-retired! Model consumes r1 and reads part 2.
  h.emit('step/start', { turn: 2, step: 3 })
  await h.preStep(2, 3, sig2)
  const bRetired = h.replacements.find(r => r.source === bEvt.seq)
  assert.ok(bRetired, 'consumed browse page auto-retired on leaving navigation')
  assert.equal(JSON.parse(bRetired.message.content[0].text).retired, true)
  h.stream(sig2)
  h.emit('assistant/message', {
    turn: 2, step: 3,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'r2', name: 'context_staging_read', arguments: JSON.stringify({ id: cardId, part: 2, selection: { maxBytes: 4000 } }) }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  const r2Out = await readTool.execute({ id: cardId, part: 2, selection: { maxBytes: 4000 } }, h.execCtx('r2'))
  h.emit('tool/result', { turn: 2, step: 3, message: { id: 'rm2', role: 'tool', source: { callId: 'r2' }, isError: false, content: r2Out } }, 'append')
  h.emit('step/end', { turn: 2, step: 3 })

  // Step 4 (soft) and Step 5 (hard pressure): explicit context_staging_read stays verbatim mid-turn (never thrashes).
  h.emit('step/start', { turn: 2, step: 4 })
  await h.preStep(2, 4, sig2)
  assert.equal(h.replacements.find(r => r.source === r1Evt.seq), undefined, 'readback stays verbatim outside hardPressure')

  h.setMeasured(42000)
  h.emit('step/start', { turn: 2, step: 5 })
  await h.preStep(2, 5, sig2)
  assert.equal(h.replacements.find(r => r.source === r1Evt.seq), undefined, 'explicit readback stays verbatim even under hardPressure')

  // Finish turn 2 and enter turn 3 step 1 -> readback retires cleanly to bare { retired: true, reopen }.
  h.stream(sig2)
  h.emit('assistant/message', {
    turn: 2, step: 5,
    message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }],
  }, 'append')
  h.emit('step/end', { turn: 2, step: 5 })
  await h.listeners.get('agent/turn-stopping')({ agent: h.agent, signal: sig2, turn: 2 })
  h.emit('turn/end', { turn: 2, reason: { kind: 'completed' } })
  const sig3 = new AbortController().signal
  h.emit('turn/start', { turn: 3 })
  h.emit('step/start', { turn: 3, step: 1 })
  await h.preStep(3, 1, sig3)
  const retired = h.replacements.find(r => r.source === r1Evt.seq)
  assert.ok(retired, 'next turn step 1 retires prior-turn readback to bare reopen locator')
  const retiredBody = JSON.parse(retired.message.content[0].text)
  assert.equal(retiredBody.retired, true)
  assert.equal(retiredBody.reopen.id, cardId)
  assert.equal(retiredBody.reopen.part, 1)
})

test('episode integration: C2 falls back to C1 when digest fails minStageSavedBytes and skips retry loop', async t => {
  const h = await createHarness(t, { episode: { minSealTokens: 100 } })
  const sig = new AbortController().signal
  h.emit('user/message', { turn: 1, message: { role: 'user', content: [{ type: 'text', text: 'check' }] } }, 'append')
  h.emit('turn/start', { turn: 1 })
  h.emit('step/start', { turn: 1, step: 1 })
  await h.preStep(1, 1, sig)
  h.emit('assistant/message', {
    turn: 1, step: 1,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"cat /tmp/m.log"}' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  // ~1050 bytes: C2 digest (~900 B) saves < 512 B, while C1 (~160 B) saves > 800 B.
  const medium = Array.from({ length: 12 }, (_, i) => `2026-05-01 00:00:${String(i).padStart(2, '0')} [error] unique_failure_code_${i}_${'x'.repeat(35)}`).join('\n')
  const r1 = h.emit('tool/result', { turn: 1, step: 1, message: { id: 'm1', role: 'tool', source: { callId: 'c1' }, isError: false, content: [{ type: 'text', text: medium }] } }, 'append')
  h.emit('step/end', { turn: 1, step: 1 })

  h.emit('step/start', { turn: 1, step: 2 })
  await h.preStep(1, 2, sig)
  h.stream(sig)
  h.emit('assistant/message', {
    turn: 1, step: 2,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c2', name: 'edit', arguments: '{"file_path":"/tmp/x.js"}' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  h.emit('tool/result', { turn: 1, step: 2, message: { id: 'm2', role: 'tool', source: { callId: 'c2' }, isError: false, content: [{ type: 'text', text: 'ok' }] } }, 'append')
  h.emit('step/end', { turn: 1, step: 2 })

  h.emit('step/start', { turn: 1, step: 3 })
  await h.preStep(1, 3, sig)
  assert.equal(h.replacements.length, 1)
  assert.equal(h.replacements[0].source, r1.seq)
  assert.equal(h.replacements[0].message.content[0].text.includes('deterministic summary only'), false, 'fell back to C1 when C2 saved < 512 B')
})

test('episode integration: timeline B3 trigger, between-turn snapshot, and single-part re-read pinning', async t => {
  const h = await createHarness(t, { episode: { keepRecentClusters: 1, minSealTokens: 100, pinSteps: 3 } })
  // Between-turn initial timeline snapshot with pre-existing done task must not trigger turn 1.
  h.emit('plugin:timeline/tree', { sessionId: h.session.id, tree: { id: 'tr-1', tasks: [{ id: 't0', status: 'done' }, { id: 't1', status: 'running' }] } })
  const sig = new AbortController().signal
  h.emit('user/message', { turn: 1, message: { role: 'user', content: [{ type: 'text', text: 'check' }] } }, 'append')
  h.emit('turn/start', { turn: 1 })
  h.emit('step/start', { turn: 1, step: 1 })
  await h.preStep(1, 1, sig)
  h.emit('assistant/message', {
    turn: 1, step: 1,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"file_path":"/tmp/pin.log"}' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  const big = tag => `${tag} `.repeat(1200)
  const r1 = h.emit('tool/result', {
    turn: 1, step: 1, meta: { path: '/tmp/pin.log' },
    message: { id: 'm1', role: 'tool', source: { callId: 'c1' }, isError: false, content: [{ type: 'text', text: big('FIRST') }] },
  }, 'append')
  h.emit('step/end', { turn: 1, step: 1 })

  // Step 2: consume r1, transition t1 -> done.
  h.emit('step/start', { turn: 1, step: 2 })
  await h.preStep(1, 2, sig)
  h.stream(sig)
  h.emit('assistant/message', {
    turn: 1, step: 2,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c2', name: 'bash', arguments: '{"command":"echo next"}' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  h.emit('plugin:timeline/tree', { sessionId: h.session.id, tree: { id: 'tr-1', tasks: [{ id: 't0', status: 'done' }, { id: 't1', status: 'done' }] } })
  h.emit('tool/result', { turn: 1, step: 2, message: { id: 'm2', role: 'tool', source: { callId: 'c2' }, isError: false, content: [{ type: 'text', text: 'next' }] } }, 'append')
  h.emit('step/end', { turn: 1, step: 2 })

  // Step 3: r1 sealed via b3-done; re-read /tmp/pin.log directly -> pins targetKey for rest of turn.
  h.emit('step/start', { turn: 1, step: 3 })
  await h.preStep(1, 3, sig)
  assert.equal(h.replacements.length, 1)
  assert.equal(h.replacements[0].source, r1.seq)
  const cardId = clientPreviewPattern.exec(h.replacements[0].message.content[0].text)[1]
  h.stream(sig)
  h.emit('assistant/message', {
    turn: 1, step: 3,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c3', name: 'context_staging_read', arguments: JSON.stringify({ id: cardId }) }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  const rr = await h.tools.get('context_staging_read').execute({ id: cardId }, h.execCtx('c3'))
  h.emit('tool/result', { turn: 1, step: 3, message: { id: 'm3', role: 'tool', source: { callId: 'c3' }, isError: false, content: rr } }, 'append')
  h.emit('step/end', { turn: 1, step: 3 })

  // Step 4: read /tmp/pin.log again, then step 5 switch to /tmp/other.log -> /tmp/pin.log stays unsealed (pinned via cardId without part!).
  h.emit('step/start', { turn: 1, step: 4 })
  await h.preStep(1, 4, sig)
  h.stream(sig)
  h.emit('assistant/message', {
    turn: 1, step: 4,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c4', name: 'read', arguments: '{"file_path":"/tmp/pin.log"}' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  const r4 = h.emit('tool/result', {
    turn: 1, step: 4, meta: { path: '/tmp/pin.log' },
    message: { id: 'm4', role: 'tool', source: { callId: 'c4' }, isError: false, content: [{ type: 'text', text: big('AGAIN') }] },
  }, 'append')
  h.emit('step/end', { turn: 1, step: 4 })

  h.emit('step/start', { turn: 1, step: 5 })
  await h.preStep(1, 5, sig)
  h.stream(sig)
  h.emit('assistant/message', {
    turn: 1, step: 5,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c5', name: 'read', arguments: '{"file_path":"/tmp/other.log"}' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  h.emit('tool/result', {
    turn: 1, step: 5, meta: { path: '/tmp/other.log' },
    message: { id: 'm5', role: 'tool', source: { callId: 'c5' }, isError: false, content: [{ type: 'text', text: big('OTHER') }] },
  }, 'append')
  h.emit('step/end', { turn: 1, step: 5 })

  h.emit('step/start', { turn: 1, step: 6 })
  await h.preStep(1, 6, sig)
  assert.equal(h.replacements.some(r => r.source === r4.seq), false, 're-read pinned target stays open on B2 switch')
})

test('episode integration: next-turn browse auto-retire and pending C2 context_staging_retry replay', async t => {
  const h = await createHarness(t, { advancedTools: true, episode: { minSealTokens: 100 } })
  const sig1 = new AbortController().signal
  h.emit('user/message', { turn: 1, message: { role: 'user', content: [{ type: 'text', text: 'go' }] } }, 'append')
  h.emit('turn/start', { turn: 1 })
  h.emit('step/start', { turn: 1, step: 1 })
  await h.preStep(1, 1, sig1)
  h.emit('assistant/message', {
    turn: 1, step: 1,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"file_path":"/tmp/r.log"}' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  const bigLog = '2026-05-01 00:00:01 [emerg] RETRY_ANCHOR\n' + '2026-05-01 00:00:02 [info] line padding '.repeat(300)
  const r1 = h.emit('tool/result', {
    turn: 1, step: 1, meta: { path: '/tmp/r.log' },
    message: { id: 'm1', role: 'tool', source: { callId: 'c1' }, isError: false, content: [{ type: 'text', text: bigLog }] },
  }, 'append')
  h.emit('step/end', { turn: 1, step: 1 })

  // Step 2: consume r1 and trigger B1 via edit, but reject first append so the C2 card stays pending.
  h.emit('step/start', { turn: 1, step: 2 })
  await h.preStep(1, 2, sig1)
  h.stream(sig1)
  h.emit('assistant/message', {
    turn: 1, step: 2,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c2', name: 'edit', arguments: '{"file_path":"/tmp/other.js"}' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  h.emit('tool/result', { turn: 1, step: 2, message: { id: 'm2', role: 'tool', source: { callId: 'c2' }, isError: false, content: [{ type: 'text', text: 'ok' }] } }, 'append')
  h.emit('step/end', { turn: 1, step: 2 })

  const origAppend = h.session.append.bind(h.session)
  let blocked = true
  // Temporarily simulate host rejecting the first append (returns [] without mutating surface).
  h.session.append = batch => blocked ? (blocked = false, []) : origAppend(batch)
  h.emit('step/start', { turn: 1, step: 3 })
  await assert.rejects(() => h.preStep(1, 3, sig1), /could not confirm replacement/)
  h.session.append = origAppend
  assert.equal(h.replacements.length, 0)
  const files = await readdir(h.evidenceDir)
  const cardFile = files.find(f => f.includes('cs-file-') && f.endsWith('.json'))
  assert.ok(cardFile, 'pending C2 card persisted before append')
  const card = JSON.parse(await readFile(join(h.evidenceDir, cardFile), 'utf8'))
  assert.match(card.results[0].summary, /RETRY_ANCHOR/)

  // Explicit context_staging_retry reproduces the exact C2 replacementDigest and commits it.
  const retryRes = await h.tools.get('context_staging_retry').execute({ id: card.id }, h.execCtx())
  assert.equal(retryRes.status, 'committed')
  assert.equal(h.replacements.length, 1)
  assert.equal(h.replacements[0].source, r1.seq)
  assert.match(h.replacements[0].message.content[0].text, /RETRY_ANCHOR/)

  // Call browse at end of turn 1 without leaving navigation, finish turn 1, then verify turn 2 step 1 auto-retires it.
  const browseTool = h.tools.get('context_staging_browse')
  h.stream(sig1)
  h.emit('assistant/message', {
    turn: 1, step: 3,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'b1', name: 'context_staging_browse', arguments: '{}' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  const bOut = browseTool.output.render({}, browseTool.execute({}, h.execCtx('b1')))
  const bEvt = h.emit('tool/result', { turn: 1, step: 3, message: { id: 'bm1', role: 'tool', source: { callId: 'b1' }, isError: false, content: bOut } }, 'append')
  h.emit('step/end', { turn: 1, step: 3 })
  h.emit('step/start', { turn: 1, step: 4 })
  await h.preStep(1, 4, sig1)
  h.stream(sig1)
  h.emit('assistant/message', {
    turn: 1, step: 4,
    message: { role: 'assistant', content: [{ type: 'text', text: 'Finished browsing.' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }],
  }, 'append')
  h.emit('step/end', { turn: 1, step: 4 })
  await h.listeners.get('agent/turn-stopping')({ agent: h.agent, signal: sig1, turn: 1 })
  h.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(h.replacements.some(r => r.source === bEvt.seq), false, 'not yet retired before turn 2')

  const sig2 = new AbortController().signal
  h.emit('turn/start', { turn: 2 })
  h.emit('step/start', { turn: 2, step: 1 })
  await h.preStep(2, 1, sig2)
  assert.equal(h.replacements.some(r => r.source === bEvt.seq), true, 'auto-retired on turn 2 step 1')
})

test('episode integration: assistant/attempt preserves readback retirement, completed-readbacks stays minimal, and load rejects malformed episode/summary', async t => {
  const h = await createHarness(t, { episode: { keepRecentClusters: 2, minSealTokens: 100 } })
  const sig1 = new AbortController().signal
  h.emit('user/message', { turn: 1, message: { role: 'user', content: [{ type: 'text', text: 'go' }] } }, 'append')
  h.emit('turn/start', { turn: 1 })
  h.emit('step/start', { turn: 1, step: 1 })
  await h.preStep(1, 1, sig1)
  h.emit('assistant/message', {
    turn: 1, step: 1,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"file_path":"/tmp/m.log"}' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  h.emit('tool/result', {
    turn: 1, step: 1, meta: { path: '/tmp/m.log' },
    message: { id: 'm1', role: 'tool', source: { callId: 'c1' }, isError: false, content: [{ type: 'text', text: 'row data\n'.repeat(400) }] },
  }, 'append')
  h.emit('step/end', { turn: 1, step: 1 })
  h.emit('step/start', { turn: 1, step: 2 })
  await h.preStep(1, 2, sig1)
  h.stream(sig1)
  h.emit('assistant/message', {
    turn: 1, step: 2,
    message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }],
  }, 'append')
  h.emit('step/end', { turn: 1, step: 2 })
  await h.listeners.get('agent/turn-stopping')({ agent: h.agent, signal: sig1, turn: 1 })
  h.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const cardId = clientPreviewPattern.exec(h.replacements[0].message.content[0].text)[1]

  // Turn 2: read card, emit assistant/attempt (retry), finish turn -> completed-readbacks.json is written with only 4 minimal keys.
  const sig2 = new AbortController().signal
  h.emit('user/message', { turn: 2, message: { role: 'user', content: [{ type: 'text', text: 'recheck' }] } }, 'append')
  h.emit('turn/start', { turn: 2 })
  h.emit('step/start', { turn: 2, step: 1 })
  await h.preStep(2, 1, sig2)
  h.emit('assistant/attempt', { turn: 2, step: 1 })
  h.emit('assistant/message', {
    turn: 2, step: 1,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'r1', name: 'context_staging_read', arguments: JSON.stringify({ id: cardId }) }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  const rOut = await h.tools.get('context_staging_read').execute({ id: cardId }, h.execCtx('r1'))
  h.emit('tool/result', { turn: 2, step: 1, message: { id: 'rm1', role: 'tool', source: { callId: 'r1' }, isError: false, content: rOut } }, 'append')
  h.emit('step/end', { turn: 2, step: 1 })
  h.emit('step/start', { turn: 2, step: 2 })
  await h.preStep(2, 2, sig2)
  h.stream(sig2)
  h.emit('assistant/message', {
    turn: 2, step: 2,
    message: { role: 'assistant', content: [{ type: 'text', text: 'verified' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }],
  }, 'append')
  h.emit('step/end', { turn: 2, step: 2 })
  await h.listeners.get('agent/turn-stopping')({ agent: h.agent, signal: sig2, turn: 2 })
  const files = await readdir(h.evidenceDir)
  const obsDir = files.find(f => f.endsWith('-observations'))
  assert.ok(obsDir, 'observations directory created')
  const ret = JSON.parse(await readFile(join(h.evidenceDir, obsDir, 'completed-readbacks.json'), 'utf8'))
  assert.deepEqual(Object.keys(ret.reads[0]).sort(), ['digest', 'originDigest', 'reopen', 'seq'])

  // Corrupt card with malformed episode field -> context_staging_read rejects it via loadCard validation.
  const cardFile = files.find(f => f.includes(cardId) && f.endsWith('.json'))
  const cardJson = JSON.parse(await readFile(join(h.evidenceDir, cardFile), 'utf8'))
  cardJson.episode = { reason: 123 }
  await writeFile(join(h.evidenceDir, cardFile), JSON.stringify(cardJson))
  await assert.rejects(() => h.tools.get('context_staging_read').execute({ id: cardId }, h.execCtx('bad')), /not found/)
})

test('episode integration: sparse single-part card pins via bare id and replacementFor does not drop short retained line', async t => {
  const h = await createHarness(t, {
    finalAnswerRetain: { read: [{ block: 1, startLine: 1, endLine: 1 }], bash: [], mcp__termius__ssh_read: [] },
    episode: { keepRecentClusters: 1, minSealTokens: 100, pinSteps: 3 },
  })
  const sig = new AbortController().signal
  h.emit('user/message', { turn: 1, message: { role: 'user', content: [{ type: 'text', text: 'go' }] } }, 'append')
  h.emit('turn/start', { turn: 1 })
  h.emit('step/start', { turn: 1, step: 1 })
  await h.preStep(1, 1, sig)
  h.emit('assistant/message', {
    turn: 1, step: 1,
    message: { role: 'assistant', content: [
      { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"file_path":"/tmp/tiny.log"}' },
      { type: 'tool-call', id: 'c2', name: 'read', arguments: '{"file_path":"/tmp/big.log"}' },
    ] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  h.emit('tool/result', { turn: 1, step: 1, meta: { path: '/tmp/tiny.log' }, message: { id: 'm1', role: 'tool', source: { callId: 'c1' }, isError: false, content: [{ type: 'text', text: 'tiny' }] } }, 'append')
  // Line 1 is "error", which is a substring of "Levels: error=2" in C2 summary, yet MUST be retained.
  const big = 'error\n' + Array.from({ length: 40 }, (_, i) => `2026-05-01 00:00:${String(i).padStart(2, '0')} [error] unique_${i}_${'x'.repeat(80)}`).join('\n')
  h.emit('tool/result', { turn: 1, step: 1, meta: { path: '/tmp/big.log' }, message: { id: 'm2', role: 'tool', source: { callId: 'c2' }, isError: false, content: [{ type: 'text', text: big }] } }, 'append')
  h.emit('step/end', { turn: 1, step: 1 })

  // Step 2: B1 via apply_patch on /tmp/other.js seals only part 2/2 (part 1 skipped as tiny -> partCount === 1).
  h.emit('step/start', { turn: 1, step: 2 })
  await h.preStep(1, 2, sig)
  h.stream(sig)
  h.emit('assistant/message', {
    turn: 1, step: 2,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c3', name: 'apply_patch', arguments: JSON.stringify({ patch: '*** Begin Patch\n*** Update File: /tmp/other.js\n*** End Patch' }) }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  h.emit('tool/result', { turn: 1, step: 2, message: { id: 'm3', role: 'tool', source: { callId: 'c3' }, isError: false, content: [{ type: 'text', text: 'patched' }] } }, 'append')
  h.emit('step/end', { turn: 1, step: 2 })

  h.emit('step/start', { turn: 1, step: 3 })
  await h.preStep(1, 3, sig)
  assert.equal(h.replacements.length, 1)
  const replText = h.replacements[0].message.content[0].text
  assert.match(replText, /\n\[\.\.\.\]\nerror\n/, 'short retained line "error" is not suppressed by substring "Levels: error="')
  const cardId = clientPreviewPattern.exec(replText)[1]
  // Re-read using bare cardId (no part) -> pins /tmp/big.log and card:<id>#2 even though part is 2/2!
  h.stream(sig)
  h.emit('assistant/message', {
    turn: 1, step: 3,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c4', name: 'context_staging_read', arguments: JSON.stringify({ id: cardId }) }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  const rr = await h.tools.get('context_staging_read').execute({ id: cardId }, h.execCtx('c4'))
  const rrEvt = h.emit('tool/result', { turn: 1, step: 3, message: { id: 'm4', role: 'tool', source: { callId: 'c4' }, isError: false, content: rr } }, 'append')
  h.emit('step/end', { turn: 1, step: 3 })

  // Step 4: native read /tmp/big.log + switch to /tmp/third.log -> bare-id card readback pinned /tmp/big.log so native read stays unsealed despite keepRecentClusters=1!
  h.emit('step/start', { turn: 1, step: 4 })
  await h.preStep(1, 4, sig)
  h.stream(sig)
  h.emit('assistant/message', {
    turn: 1, step: 4,
    message: { role: 'assistant', content: [
      { type: 'tool-call', id: 'c5', name: 'read', arguments: '{"file_path":"/tmp/big.log"}' },
      { type: 'tool-call', id: 'c6', name: 'read', arguments: '{"file_path":"/tmp/third.log"}' },
    ] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  const rereadNative = h.emit('tool/result', { turn: 1, step: 4, meta: { path: '/tmp/big.log' }, message: { id: 'm5', role: 'tool', source: { callId: 'c5' }, isError: false, content: [{ type: 'text', text: big }] } }, 'append')
  h.emit('tool/result', { turn: 1, step: 4, meta: { path: '/tmp/third.log' }, message: { id: 'm6', role: 'tool', source: { callId: 'c6' }, isError: false, content: [{ type: 'text', text: 'third '.repeat(1000) }] } }, 'append')
  h.emit('step/end', { turn: 1, step: 4 })

  // Step 5: switch cluster to /tmp/fourth.log so /tmp/big.log is outside keepRecentClusters=1.
  h.emit('step/start', { turn: 1, step: 5 })
  await h.preStep(1, 5, sig)
  h.stream(sig)
  h.emit('assistant/message', {
    turn: 1, step: 5,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c7', name: 'read', arguments: '{"file_path":"/tmp/fourth.log"}' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  h.emit('tool/result', { turn: 1, step: 5, meta: { path: '/tmp/fourth.log' }, message: { id: 'm7', role: 'tool', source: { callId: 'c7' }, isError: false, content: [{ type: 'text', text: 'fourth '.repeat(1000) }] } }, 'append')
  h.emit('step/end', { turn: 1, step: 5 })

  h.emit('step/start', { turn: 1, step: 6 })
  await h.preStep(1, 6, sig)
  assert.equal(h.replacements.some(r => r.source === rrEvt.seq), false, 'readOnly readback never retires mid-turn')
  assert.equal(h.replacements.some(r => r.source === rereadNative.seq), false, 'sparse single-part bare id pinned underlying /tmp/big.log native read')
})

test('readOnly readbacks do not mask B1, block batch atomicity, or get selected under hardPressure', () => {
  const settings = resolveEpisodeSettings({ keepRecentClusters: 1, minSealTokens: 100, keepRecentSteps: 1 })
  // 1) B1: readOnly entry with same targetKey/sourcePath must NOT mask earlier native read.
  const b1 = selectEntriesToSeal({
    entries: [
      { seq: 10, step: 1, targetKey: 'path:/app.js', consumed: true, estimatedTokens: 4000 },
      { seq: 20, step: 2, targetKey: 'path:/app.js', sourcePath: '/app.js', readOnly: true, estimatedTokens: 4000 },
    ],
    currentStep: 4,
    triggers: { writeSuccess: true, b1Step: 3, editedPaths: new Set(['/app.js']) },
    settings,
  })
  assert.deepEqual(b1.selected, [], 'real latest read seq 10 remains protected by B1 despite later readOnly entry')

  // 2) Batch atomicity: readOnly sibling sharing batchId must NOT block sealable sibling.
  const batch = selectEntriesToSeal({
    entries: [
      { seq: 1, step: 1, batchId: 100, targetKey: 'path:/a.log', consumed: true, estimatedTokens: 4000 },
      { seq: 2, step: 1, batchId: 100, targetKey: 'path:/b.log', consumed: true, estimatedTokens: 500 },
      { seq: 3, step: 1, batchId: 100, targetKey: 'card:c1#1', readOnly: true, estimatedTokens: 1000 },
      { seq: 4, step: 2, targetKey: 'path:/c.log', consumed: true, estimatedTokens: 4000 },
    ],
    currentStep: 3,
    settings,
  })
  assert.deepEqual(batch.selected.map(x => x.seq), [1, 2], 'sealable batch siblings fold atomically without readOnly blocking')

  // 3) hardPressure: readOnly occupancy pushes older normal source out, readOnly itself is never selected, and pinned/latest stop at pressureNeededRaw.
  const hp = selectEntriesToSeal({
    entries: [
      { seq: 1, step: 1, targetKey: 'path:/old.log', consumed: true, estimatedTokens: 2000 },
      { seq: 2, step: 2, targetKey: 'path:/pin.log', consumed: true, estimatedTokens: 2000 },
      { seq: 3, step: 3, targetKey: 'card:c1#1', readOnly: true, estimatedTokens: 6000 },
    ],
    currentStep: 4,
    pinnedTargets: new Set(['path:/pin.log']),
    measuredTotal: 40000,
    estThreshold: 49000,
    settings: resolveEpisodeSettings({ keepRecentClusters: 5, minSealTokens: 100, safetyReserveTokens: 14000 }),
  })
  assert.equal(hp.selected.some(x => x.seq === 3), false, 'readOnly never selected even under hardPressure')
  assert.equal(hp.selected.some(x => x.seq === 1), true, 'older source sealed under pressure')
})

test('resolveHostCompactionPolicy resolves modelPolicies and fallback defaults', () => {
  const cfg = {
    thresholdRatio: 0.75,
    headroomTokens: 32768,
    modelPolicies: [
      { provider: 'anthropic', model: 'claude-sonnet', thresholdRatio: 0.9, headroomTokens: 16384 },
    ],
  }
  assert.deepEqual(resolveHostCompactionPolicy(cfg, { provider: 'anthropic', model: 'claude-sonnet' }), {
    thresholdRatio: 0.9, headroomTokens: 16384,
  })
  assert.deepEqual(resolveHostCompactionPolicy(cfg, { provider: 'local', model: 'summarymodel' }), {
    thresholdRatio: 0.75, headroomTokens: 32768,
  })
  assert.deepEqual(resolveHostCompactionPolicy(undefined, { provider: 'local', model: 'summarymodel' }), {})
  assert.throws(() => resolveEpisodeSettings({ turnFold: 'yes' }), /boolean/)
  assert.throws(() => resolveEpisodeSettings({ maxTurnFoldBytes: 256 }), />= 512/)
  assert.throws(() => resolveEpisodeSettings({ minTurnFoldSavedTokens: 0 }), /positive integer/)
})

test('selectTurnFoldSpan and buildTurnFoldManifest preserve boundaries and exact UUIDs', () => {
  const id1 = 'cs-file-11111111-1111-4111-8111-111111111111'
  const id2 = 'cs-file-22222222-2222-4222-8222-222222222222'
  const base = [
    { seq: 1, type: 'system/message', data: {}, message: { role: 'system', content: [{ type: 'text', text: 'sys' }] }, tokens: 10 },
    { seq: 2, type: 'user/message', data: { turn: 1 }, message: { role: 'user', content: [{ type: 'text', text: 'go' }] }, tokens: 20 },
    { seq: 3, type: 'assistant/message', data: { turn: 1, step: 1 }, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"file_path":"/tmp/a.log"}' }] }, tokens: 50 },
    { seq: 4, type: 'tool/result', data: { turn: 1, step: 1, meta: { path: '/tmp/a.log' } }, message: { role: 'tool', source: { callId: 'c1' }, content: [{ type: 'text', text: `see ${id1}` }] }, tokens: 1000 },
    { seq: 5, type: 'assistant/message', data: { turn: 1, step: 2 }, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c2', name: 'context_staging_read', arguments: JSON.stringify({ id: id2, part: 1 }) }] }, tokens: 50 },
    { seq: 6, type: 'tool/result', data: { turn: 1, step: 2 }, message: { role: 'tool', source: { callId: 'c2' }, content: [{ type: 'text', text: 'payload' }] }, tokens: 1500 },
    { seq: 7, type: 'assistant/message', data: { turn: 1, step: 3 }, message: { role: 'assistant', content: [{ type: 'text', text: 'Final.' }] }, tokens: 30 },
  ]
  const span = selectTurnFoldSpan({ surfaceEvents: base, turn: 1, userSeq: 2, answerSeq: 7 })
  assert.deepEqual(span.shadowedSeqs, [3, 4, 5, 6])
  assert.equal(span.shadowedTokenCount, 2600)
  const manifest = buildTurnFoldManifest({
    turn: 1,
    events: span.events,
    cardRecords: [{ id: id1, confirmed: true, observation: 4, source: '/tmp/a.log' }],
    maxBytes: 1800,
  })
  assert.ok(Buffer.byteLength(manifest) <= 1800)
  assert.ok(manifest.includes(id1))
  assert.ok(manifest.includes(id2))
  assert.match(manifest, /readx1/)
  assert.match(manifest, /a\.log/)

  // Preserves retained, interrupted, image, developer/message, and unbalanced spans.
  assert.equal(selectTurnFoldSpan({ surfaceEvents: base, turn: 1, userSeq: 2, answerSeq: 7, retainedSeqs: new Set([6]) }), null)
  const withImage = base.map(e => e.seq === 6 ? { ...e, message: { ...e.message, content: [{ type: 'image', data: 'x' }] } } : e)
  assert.equal(selectTurnFoldSpan({ surfaceEvents: withImage, turn: 1, userSeq: 2, answerSeq: 7 }), null)
  const withInterrupt = base.map(e => e.seq === 6 ? { ...e, data: { ...e.data, interrupted: true } } : e)
  assert.equal(selectTurnFoldSpan({ surfaceEvents: withInterrupt, turn: 1, userSeq: 2, answerSeq: 7 }), null)
  const withDev = [...base.slice(0, 4), { seq: 4.5, type: 'developer/message', data: { turn: 1 }, message: { role: 'developer', content: [{ type: 'text', text: 'tools' }] }, tokens: 10 }, ...base.slice(4)]
  assert.deepEqual(selectTurnFoldSpan({ surfaceEvents: withDev, turn: 1, userSeq: 2, answerSeq: 7 }).shadowedSeqs, [5, 6], 'developer/message stays intact and only trailing balanced span folds')
})

test('episode integration: L1 turn-fold, browse+read allowance, delayed retireReadbacks, and compaction UUID guard', async t => {
  const h = await createHarness(t, { episode: { keepRecentClusters: 1, minSealTokens: 100, minTurnFoldSavedTokens: 500 } })
  const sig1 = new AbortController().signal
  h.emit('user/message', { turn: 1, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'investigate' }] }, 'append')
  h.emit('turn/start', { turn: 1 })
  h.emit('step/start', { turn: 1, step: 1 })
  await h.preStep(1, 1, sig1)
  h.emit('assistant/message', {
    turn: 1, step: 1,
    message: { role: 'assistant', content: [
      { type: 'reasoning', text: 'Analyzing first log source carefully. '.repeat(60) },
      { type: 'tool-call', id: 'f1', name: 'read', arguments: '{"file_path":"/tmp/one.log"}' },
    ] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  const big = 'logline '.repeat(1200)
  h.emit('tool/result', { turn: 1, step: 1, meta: { path: '/tmp/one.log' }, message: { id: 'fm1', role: 'tool', source: { callId: 'f1' }, isError: false, content: [{ type: 'text', text: big }] } }, 'append')
  h.emit('step/end', { turn: 1, step: 1 })
  h.emit('step/start', { turn: 1, step: 2 })
  await h.preStep(1, 2, sig1)
  h.stream(sig1)
  h.emit('assistant/message', {
    turn: 1, step: 2,
    message: { role: 'assistant', content: [
      { type: 'reasoning', text: 'Cross-checking second command output. '.repeat(60) },
      { type: 'tool-call', id: 'f2', name: 'bash', arguments: '{"command":"cat /tmp/two.log"}' },
    ] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  h.emit('tool/result', { turn: 1, step: 2, message: { id: 'fm2', role: 'tool', source: { callId: 'f2' }, isError: false, content: [{ type: 'text', text: 'out '.repeat(1200) }] } }, 'append')
  h.emit('step/end', { turn: 1, step: 2 })
  h.emit('step/start', { turn: 1, step: 3 })
  await h.preStep(1, 3, sig1)
  h.stream(sig1)
  h.emit('assistant/message', {
    turn: 1, step: 3,
    message: { role: 'assistant', content: [{ type: 'text', text: 'Turn 1 done.' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }],
  }, 'append')
  h.emit('step/end', { turn: 1, step: 3 })
  await h.listeners.get('agent/turn-stopping')({ agent: h.agent, signal: sig1, turn: 1 })
  h.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const cardMatch = clientPreviewPattern.exec(h.replacements[0].message.content[0].text)
  assert.ok(cardMatch)
  const cardId = cardMatch[1]

  // Turn 2 step 1 triggers L1 foldCompletedTurn!
  const sig2 = new AbortController().signal
  h.emit('user/message', { turn: 2, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'followup' }] }, 'append')
  h.emit('turn/start', { turn: 2 })
  h.emit('step/start', { turn: 2, step: 1 })
  await h.preStep(2, 1, sig2)
  assert.equal(h.userFolds.length, 1, 'heavy completed turn folded into 1 user/message process card')
  assert.equal(h.userFolds[0].message.source.kind, 'context-staging')
  assert.equal(h.userFolds[0].message.source.entry, 'turn-fold')
  assert.ok(h.userFolds[0].message.content[0].text.includes(cardId), 'folded card includes exact cs-file UUID')
  // Card remains 100% readable after turn fold.
  const readBack = await h.tools.get('context_staging_read').execute({ id: cardId, part: 1, selection: { maxBytes: 1000 } }, h.execCtx())
  assert.ok(readBack[0].text.includes('logline'))

  // Parallel context_staging_browse + context_staging_read succeeds without spurious insufficient_capacity.
  h.emit('assistant/message', {
    turn: 2, step: 1,
    message: { role: 'assistant', content: [
      { type: 'tool-call', id: 'pb', name: 'context_staging_browse', arguments: '{}' },
      { type: 'tool-call', id: 'pr', name: 'context_staging_read', arguments: JSON.stringify({ id: cardId, part: 1, selection: { maxBytes: 500 } }) },
    ] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  const prOut = await h.tools.get('context_staging_read').execute({ id: cardId, part: 1, selection: { maxBytes: 500 } }, h.execCtx('pr'))
  assert.equal(prOut[0].text.includes('insufficient_capacity'), false, 'browse sibling reserves bounded capacity instead of vetoing read')
  const pbOut = h.tools.get('context_staging_browse').output.render({}, h.tools.get('context_staging_browse').execute({}, h.execCtx('pb')))
  h.emit('tool/result', { turn: 2, step: 1, message: { id: 'pm1', role: 'tool', source: { callId: 'pb' }, isError: false, content: pbOut } }, 'append')
  const prEvt = h.emit('tool/result', { turn: 2, step: 1, message: { id: 'pm2', role: 'tool', source: { callId: 'pr' }, isError: false, content: prOut } }, 'append')
  h.emit('step/end', { turn: 2, step: 1 })
  h.emit('step/start', { turn: 2, step: 2 })
  await h.preStep(2, 2, sig2)
  h.stream(sig2)
  h.emit('assistant/message', {
    turn: 2, step: 2,
    message: { role: 'assistant', content: [{ type: 'text', text: 'Read done.' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }],
  }, 'append')
  h.emit('step/end', { turn: 2, step: 2 })
  await h.listeners.get('agent/turn-stopping')({ agent: h.agent, signal: sig2, turn: 2 })
  h.emit('turn/end', { turn: 2, reason: { kind: 'completed' } })

  // Turn 3 skipped step 1 -> Turn 4 step 1 STILL retires Turn 2's readback (and skips L1 fold because post-retirement gain < 500).
  const sig4 = new AbortController().signal
  h.emit('turn/start', { turn: 4 })
  h.emit('step/start', { turn: 4, step: 1 })
  await h.preStep(4, 1, sig4)
  assert.equal(h.replacements.some(r => r.source === prEvt.seq), true, 'delayed retireReadbacks retires turn 2 readback on turn 4 step 1')
  assert.equal(h.userFolds.length, 1, 'tiny post-retirement turn does not fold into a process card')

  // Compaction UUID guard injects missing active cs-file-<uuid> before finish.
  const streamChunks = async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'Summary without ids.' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Summary without ids.' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const outChunks = []
  const wrapped = h.listeners.get('llm/stream')(
    { sessionId: h.session.id, purpose: 'compaction', messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(5000) }] }] },
    () => streamChunks(),
  )
  for await (const ch of wrapped) outChunks.push(ch)
  const injectedText = outChunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  assert.ok(injectedText.includes('[Active Context Staging Cards') && injectedText.includes(cardId), 'compaction guard injects missing UUID')
  // Non-iterable mock still returns cleanly.
  assert.deepEqual(h.listeners.get('llm/stream')({ sessionId: h.session.id, purpose: 'compaction', messages: [] }, () => ({ ok: true })), { ok: true })
  // Compaction guard skips error finish.
  const errChunks = async function* () {
    yield { type: 'text-delta', index: 0, text: 'partial' }
    yield { type: 'finish', reason: { kind: 'error', message: 'boom' } }
  }
  const errOut = []
  for await (const ch of h.listeners.get('llm/stream')(
    { sessionId: h.session.id, purpose: 'compaction', messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(5000) }] }] },
    () => errChunks(),
  )) errOut.push(ch)
  assert.equal(errOut.some(c => c.text?.includes('[Active Context Staging Cards')), false)
  // buildCompactionCardIndex skips already-present IDs.
  assert.equal(buildCompactionCardIndex({ records: [{ id: cardId, confirmed: true, observation: 1, source: '/tmp/one.log' }], summaryText: cardId }), '')
})

test('completed-turn-fold.json is allowlisted in storage accounting and release capture, and applyFiles tolerates omitted episode', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 1, 12).getTime() })
  const root = await mkdtemp(join(repoRoot, 'test', '.tmp-turn-fold-release-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cards = join(root, 'cards')
  await mkdir(cards)
  const id = 'deleted-episode-session'
  const key = createHash('sha256').update(id).digest('hex')
  const obsDir = join(cards, `${key}-observations`)
  await mkdir(obsDir)
  const cardPath = join(cards, `${key}-cs-file-11111111-1111-4111-8111-111111111111.json`)
  const foldPath = join(obsDir, 'completed-turn-fold.json')
  await writeFile(cardPath, JSON.stringify({ version: 2, id: 'cs-file-11111111-1111-4111-8111-111111111111', sessionId: id, results: [] }))
  await writeFile(foldPath, JSON.stringify({ sessionId: id, turn: 1, endSeq: 10, userSeq: 2, answerSeq: 9, answerDigest: 'a'.repeat(64), retainedSeqs: [] }))

  const listeners = new Map()
  const warnings = []
  const ctx = {
    sessions: { get: () => undefined },
    get: name => name === 'workspaceRegistry' ? { archivedSessionIds: [] } : undefined,
    on(name, fn) { listeners.set(name, fn) },
    effect(fn) { const d = fn(); if (typeof d === 'function') t.after(d) },
    tools: { register() { return () => {} } },
    inject(services, callback) {
      if (services.includes('sessionPersistence')) {
        callback({ sessionPersistence: { stat: async () => undefined }, effect(fn) { const d = fn(); if (typeof d === 'function') t.after(d) } })
      }
    },
    logger: { warn(...args) { warnings.push(args) } },
  }
  // Omit stageTiming & episode in answerSettings to match legacy direct applyFiles callers.
  applyFiles(ctx, { evidenceDir: cards, enabled: true, autoStage: true }, {
    resolveSettings: () => () => ({ enabled: true, autoStage: true }),
    answerSettings: () => ({ finalAnswerTools: new Set(), retainByTool: new Map() }),
    observeAnswer() {},
    matchesSurface: () => false,
    replaceAt: () => ({}),
    shortenedOutput: () => '',
    extractDisplay: () => null,
    messageDigest: () => '0'.repeat(64),
  }, {
    receipt: async () => ({ sessionId: id, scope: 'host-fixture', deletedAt: new Date(Date.now() - 3600000).toISOString() }),
    withReleaseLease: async (_id, _receipt, run) => run(() => true),
    revalidate: async () => ({ scope: 'host-fixture', deleted: true, healthy: true, inUse: false, archived: false, restoring: false }),
  })
  for (let i = 0; i < 100 && !(await readdir(cards)).some(name => name.startsWith(`${key}-daily-check-`)); i++) {
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.deepEqual(warnings, [])
  assert.equal(existsSync(cardPath), false, 'anchor card released cleanly')
  assert.equal(existsSync(foldPath), false, 'completed-turn-fold.json released cleanly without unverified_entry')

  // Verify default episode fallback prevents TypeError in agent/pre-step and session/event.
  const dummySession = { id: 'legacy-caller', seq: 1, surface: { nodes: [], contentGeneration: 0 } }
  const dummyAgent = { session: dummySession, inbox: { nextStep: [], nextTurn: [] } }
  await listeners.get('agent/pre-step')({ agent: dummyAgent, turn: 2, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  await listeners.get('session/event')(dummySession, {
    seq: 1, type: 'assistant/message', surfaceOp: 'append',
    data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] }, stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }] },
  })
  assert.deepEqual(warnings, [])
})

test('session-storage detail counts completed-turn-fold.json as classified', async t => {
  const h = await createHarness(t, { episode: { keepRecentClusters: 1, minSealTokens: 100, minTurnFoldSavedTokens: 500 } })
  const sig = new AbortController().signal
  h.emit('user/message', { turn: 1, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }, 'append')
  h.emit('turn/start', { turn: 1 })
  h.emit('step/start', { turn: 1, step: 1 })
  await h.preStep(1, 1, sig)
  h.emit('assistant/message', {
    turn: 1, step: 1,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 's1', name: 'read', arguments: '{"file_path":"/tmp/s.log"}' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  h.emit('tool/result', { turn: 1, step: 1, meta: { path: '/tmp/s.log' }, message: { id: 'sm1', role: 'tool', source: { callId: 's1' }, isError: false, content: [{ type: 'text', text: 'row '.repeat(800) }] } }, 'append')
  h.emit('step/end', { turn: 1, step: 1 })
  h.emit('step/start', { turn: 1, step: 2 })
  await h.preStep(1, 2, sig)
  h.stream(sig)
  h.emit('assistant/message', {
    turn: 1, step: 2,
    message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }],
  }, 'append')
  h.emit('step/end', { turn: 1, step: 2 })
  await h.listeners.get('agent/turn-stopping')({ agent: h.agent, signal: sig, turn: 1 })
  h.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })

  const route = h.routes.get('/api/context-staging/session-storage')
  assert.ok(route)
  let status, body = ''
  await route.handler(
    { method: 'GET', url: `/api/context-staging/session-storage?sessionId=${h.session.id}&detail=1&refresh=1` },
    { writeHead: s => { status = s }, end: b => { body = b } },
  )
  assert.equal(status, 200)
  const parsed = JSON.parse(body)
  assert.ok(parsed.totalBytes > 0 && parsed.current.bytes === parsed.totalBytes && parsed.current.metadataBytes === parsed.totalBytes,
    `expected completed-turn-fold.json classified in current.metadataBytes, got ${body}`)
  const obsDir = (await readdir(h.evidenceDir)).find(f => f.endsWith('-observations'))
  const foldRaw = await readFile(join(h.evidenceDir, obsDir, 'completed-turn-fold.json'), 'utf8')
  assert.ok(parsed.current.metadataBytes > Buffer.byteLength(foldRaw), 'metadataBytes includes completed-turn-fold.json plus card/route')
})

test('L1 turn-fold respects finalAnswerTools: [], finalAnswerRetain, and large unarchived tool outputs', async t => {
  // 1) Empty finalAnswerTools -> no fold descriptor written and no fold performed.
  const hEmpty = await createHarness(t, { finalAnswerTools: [], finalAnswerRetain: {}, episode: { minTurnFoldSavedTokens: 100 } })
  const sigE = new AbortController().signal
  hEmpty.emit('user/message', { turn: 1, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }, 'append')
  hEmpty.emit('turn/start', { turn: 1 })
  hEmpty.emit('step/start', { turn: 1, step: 1 })
  await hEmpty.preStep(1, 1, sigE)
  hEmpty.emit('assistant/message', {
    turn: 1, step: 1,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'e1', name: 'bash', arguments: '{"command":"echo big"}' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  hEmpty.emit('tool/result', { turn: 1, step: 1, message: { id: 'em1', role: 'tool', source: { callId: 'e1' }, isError: false, content: [{ type: 'text', text: 'data '.repeat(1200) }] } }, 'append')
  hEmpty.emit('step/end', { turn: 1, step: 1 })
  hEmpty.emit('step/start', { turn: 1, step: 2 })
  await hEmpty.preStep(1, 2, sigE)
  hEmpty.stream(sigE)
  hEmpty.emit('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }, stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }] }, 'append')
  hEmpty.emit('step/end', { turn: 1, step: 2 })
  await hEmpty.listeners.get('agent/turn-stopping')({ agent: hEmpty.agent, signal: sigE, turn: 1 })
  hEmpty.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const eFiles = await readdir(hEmpty.evidenceDir)
  assert.equal(eFiles.some(f => f.endsWith('-observations')), false, 'no completed-turn-fold.json written when finalAnswerTools is empty')
  hEmpty.emit('user/message', { turn: 2, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'next' }] }, 'append')
  hEmpty.emit('turn/start', { turn: 2 })
  hEmpty.emit('step/start', { turn: 2, step: 1 })
  await hEmpty.preStep(2, 1, new AbortController().signal)
  assert.equal(hEmpty.userFolds.length, 0)

  // 2) Explicit finalAnswerRetain protects tool result from L1 turn-fold.
  const hRet = await createHarness(t, {
    finalAnswerTools: ['read'],
    finalAnswerRetain: { read: [{ block: 1, startLine: 1, endLine: 2 }] },
    episode: { keepRecentClusters: 1, minSealTokens: 100, minTurnFoldSavedTokens: 100 },
  })
  const sigR = new AbortController().signal
  hRet.emit('user/message', { turn: 1, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }, 'append')
  hRet.emit('turn/start', { turn: 1 })
  hRet.emit('step/start', { turn: 1, step: 1 })
  await hRet.preStep(1, 1, sigR)
  hRet.emit('assistant/message', {
    turn: 1, step: 1,
    message: { role: 'assistant', content: [
      { type: 'reasoning', text: 'Think. '.repeat(200) },
      { type: 'tool-call', id: 'r1', name: 'read', arguments: '{"file_path":"/tmp/ret.log"}' },
    ] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  hRet.emit('tool/result', { turn: 1, step: 1, meta: { path: '/tmp/ret.log' }, message: { id: 'rm1', role: 'tool', source: { callId: 'r1' }, isError: false, content: [{ type: 'text', text: 'keep1\nkeep2\n' + 'body '.repeat(1200) }] } }, 'append')
  hRet.emit('step/end', { turn: 1, step: 1 })
  hRet.emit('step/start', { turn: 1, step: 2 })
  await hRet.preStep(1, 2, sigR)
  hRet.stream(sigR)
  hRet.emit('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }, stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }] }, 'append')
  hRet.emit('step/end', { turn: 1, step: 2 })
  await hRet.listeners.get('agent/turn-stopping')({ agent: hRet.agent, signal: sigR, turn: 1 })
  hRet.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  hRet.emit('user/message', { turn: 2, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'next' }] }, 'append')
  hRet.emit('turn/start', { turn: 2 })
  hRet.emit('step/start', { turn: 2, step: 1 })
  await hRet.preStep(2, 1, new AbortController().signal)
  assert.equal(hRet.userFolds.length, 0, 'explicit finalAnswerRetain protects result from L1 fold')

  // 3) Large (> 512 B) unarchived tool output (not in finalAnswerTools) is protected from L1 fold.
  const hUnarch = await createHarness(t, {
    finalAnswerTools: ['read'],
    finalAnswerRetain: { read: [] },
    episode: { keepRecentClusters: 1, minSealTokens: 100, minTurnFoldSavedTokens: 100 },
  })
  const sigU = new AbortController().signal
  hUnarch.emit('user/message', { turn: 1, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }, 'append')
  hUnarch.emit('turn/start', { turn: 1 })
  hUnarch.emit('step/start', { turn: 1, step: 1 })
  await hUnarch.preStep(1, 1, sigU)
  hUnarch.emit('assistant/message', {
    turn: 1, step: 1,
    message: { role: 'assistant', content: [
      { type: 'reasoning', text: 'Think. '.repeat(200) },
      { type: 'tool-call', id: 'u1', name: 'bash', arguments: '{"command":"cat /tmp/u.log"}' },
    ] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  hUnarch.emit('tool/result', { turn: 1, step: 1, message: { id: 'um1', role: 'tool', source: { callId: 'u1' }, isError: false, content: [{ type: 'text', text: 'unarchived '.repeat(200) }] } }, 'append')
  hUnarch.emit('step/end', { turn: 1, step: 1 })
  hUnarch.emit('step/start', { turn: 1, step: 2 })
  await hUnarch.preStep(1, 2, sigU)
  hUnarch.stream(sigU)
  hUnarch.emit('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }, stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }] }, 'append')
  hUnarch.emit('step/end', { turn: 1, step: 2 })
  await hUnarch.listeners.get('agent/turn-stopping')({ agent: hUnarch.agent, signal: sigU, turn: 1 })
  hUnarch.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  hUnarch.emit('user/message', { turn: 2, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'next' }] }, 'append')
  hUnarch.emit('turn/start', { turn: 2 })
  hUnarch.emit('step/start', { turn: 2, step: 1 })
  await hUnarch.preStep(2, 1, new AbortController().signal)
  assert.equal(hUnarch.userFolds.length, 0, 'large unarchived output (>512 B) stays protected from L1 fold')
})

test('pure-chat turn preserves completed-turn-fold.json, enclosing shadowedRange covers replaced inner seq, turnStartUserSeq updates on Turn 2+, and already-folded turns do not re-scan', async t => {
  const h = await createHarness(t, { episode: { keepRecentClusters: 1, minSealTokens: 100, minTurnFoldSavedTokens: 500 } })
  // Turn 1: step 1 reads big1, step 2 reads big2 (seals big1 in-place so its replacement seq > step 2 assistant/result!), step 3 stops.
  const sig1 = new AbortController().signal
  h.emit('user/message', { turn: 1, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 't1' }] }, 'append')
  h.emit('turn/start', { turn: 1 })
  h.emit('step/start', { turn: 1, step: 1 })
  await h.preStep(1, 1, sig1)
  h.emit('assistant/message', {
    turn: 1, step: 1,
    message: { role: 'assistant', content: [
      { type: 'reasoning', text: 'Read one. '.repeat(350) },
      { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"file_path":"/tmp/one.log"}' },
    ] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  h.emit('tool/result', { turn: 1, step: 1, meta: { path: '/tmp/one.log' }, message: { id: 'm1', role: 'tool', source: { callId: 'c1' }, isError: false, content: [{ type: 'text', text: 'one '.repeat(1200) }] } }, 'append')
  h.emit('step/end', { turn: 1, step: 1 })

  h.emit('step/start', { turn: 1, step: 2 })
  await h.preStep(1, 2, sig1)
  h.stream(sig1)
  h.emit('assistant/message', {
    turn: 1, step: 2,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c2', name: 'edit', arguments: '{"file_path":"/tmp/other.js"}' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  h.emit('tool/result', { turn: 1, step: 2, message: { id: 'm2', role: 'tool', source: { callId: 'c2' }, isError: false, content: [{ type: 'text', text: 'edited' }] } }, 'append')
  h.emit('step/end', { turn: 1, step: 2 })

  // Step 3 pre-step seals /tmp/one.log mid-turn via B1 -> its replaced node gets a HIGHER seq than step 2's unsealed edit!
  h.emit('step/start', { turn: 1, step: 3 })
  await h.preStep(1, 3, sig1)
  assert.ok(h.replacements.length >= 1, 'mid-turn seal occurred')
  h.stream(sig1)
  h.emit('assistant/message', {
    turn: 1, step: 3,
    message: { role: 'assistant', content: [{ type: 'text', text: 'Turn 1 complete.' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }],
  }, 'append')
  h.emit('step/end', { turn: 1, step: 3 })
  await h.listeners.get('agent/turn-stopping')({ agent: h.agent, signal: sig1, turn: 1 })
  h.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const obsDir = (await readdir(h.evidenceDir)).find(f => f.endsWith('-observations'))
  const foldFile = join(h.evidenceDir, obsDir, 'completed-turn-fold.json')
  const turn1FoldRecord = await readFile(foldFile, 'utf8')

  // Turn 2: pure-chat turn (0 tool calls) where turn/start precedes user/message -> must NOT overwrite Turn 1 descriptor!
  const sig2 = new AbortController().signal
  h.emit('turn/start', { turn: 2 })
  const t2User = h.emit('user/message', { turn: 2, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'thanks' }] }, 'append')
  h.emit('step/start', { turn: 2, step: 1 })
  await h.preStep(2, 1, sig2)
  assert.equal(h.userFolds.length, 1, 'Turn 1 folded cleanly')
  const foldPrune = h.prunes.at(-1)
  const minS = Math.min(...foldPrune.shadowedSeqs)
  const maxS = Math.max(...foldPrune.shadowedSeqs)
  assert.equal(foldPrune.shadowedRange.start, minS, 'shadowedRange.start encloses min shadowedSeq')
  assert.equal(foldPrune.shadowedRange.end, maxS, 'shadowedRange.end encloses max shadowedSeq (including mid-turn replace)')
  assert.ok(maxS > h.userFolds[0].end, 'replaced inner seq exceeded endSeq')

  h.stream(sig2)
  h.emit('assistant/message', {
    turn: 2, step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: 'Welcome.' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }],
  }, 'append')
  h.emit('step/end', { turn: 2, step: 1 })
  await h.listeners.get('agent/turn-stopping')({ agent: h.agent, signal: sig2, turn: 2 })
  h.emit('turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.equal(await readFile(foldFile, 'utf8'), turn1FoldRecord, 'pure-chat turn did not overwrite Turn 1 descriptor')

  // Turn 3 step 1 must short-circuit without re-reading surface events.
  let reads = 0
  const origReadEvents = h.session.readEvents.bind(h.session)
  h.session.readEvents = async (...args) => { reads++; return origReadEvents(...args) }
  h.emit('turn/start', { turn: 3 })
  const t3User = h.emit('user/message', { turn: 3, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'more' }] }, 'append')
  h.emit('step/start', { turn: 3, step: 1 })
  await h.preStep(3, 1, new AbortController().signal)
  assert.equal(reads, 0, 'already-folded turn skipped without re-scanning')
  assert.ok(t3User.seq > t2User.seq)
  // Verify Turn 3 updates turnStartUserSeq even though turn/start preceded user/message.
  h.emit('assistant/message', {
    turn: 3, step: 1,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c4', name: 'bash', arguments: '{"command":"echo hi"}' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  h.emit('tool/result', { turn: 3, step: 1, message: { id: 'm4', role: 'tool', source: { callId: 'c4' }, isError: false, content: [{ type: 'text', text: 'hi' }] } }, 'append')
  h.emit('step/end', { turn: 3, step: 1 })
  h.emit('step/start', { turn: 3, step: 2 })
  h.emit('assistant/message', {
    turn: 3, step: 2,
    message: { role: 'assistant', content: [{ type: 'text', text: 'done 3' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }],
  }, 'append')
  h.emit('step/end', { turn: 3, step: 2 })
  await h.listeners.get('agent/turn-stopping')({ agent: h.agent, signal: new AbortController().signal, turn: 3 })
  const turn3Rec = JSON.parse(await readFile(foldFile, 'utf8'))
  assert.equal(turn3Rec.userSeq, t3User.seq, 'turnStartUserSeq updated to Turn 3 user prompt')
})

test('readAllowance fails closed for parallel conclusions/merges browse and succeeds for bounded root', async t => {
  const h = await createHarness(t, { episode: { keepRecentClusters: 1, minSealTokens: 100 } })
  const sig = new AbortController().signal
  h.emit('user/message', { turn: 1, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }, 'append')
  h.emit('turn/start', { turn: 1 })
  h.emit('step/start', { turn: 1, step: 1 })
  await h.preStep(1, 1, sig)
  h.emit('assistant/message', {
    turn: 1, step: 1,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'a1', name: 'read', arguments: '{"file_path":"/tmp/r.log"}' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  h.emit('tool/result', { turn: 1, step: 1, meta: { path: '/tmp/r.log' }, message: { id: 'am1', role: 'tool', source: { callId: 'a1' }, isError: false, content: [{ type: 'text', text: 'data '.repeat(800) }] } }, 'append')
  h.emit('step/end', { turn: 1, step: 1 })
  h.emit('step/start', { turn: 1, step: 2 })
  await h.preStep(1, 2, sig)
  h.stream(sig)
  h.emit('assistant/message', {
    turn: 1, step: 2,
    message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }],
  }, 'append')
  h.emit('step/end', { turn: 1, step: 2 })
  await h.listeners.get('agent/turn-stopping')({ agent: h.agent, signal: sig, turn: 1 })
  h.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const cardId = clientPreviewPattern.exec(h.replacements[0].message.content[0].text)[1]

  for (const [label, parent, expectInsufficient] of [
    ['conclusions', 'conclusions', true],
    ['merges', 'merges', true],
    ['root', 'root', false],
  ]) {
    h.emit('turn/start', { turn: 2 + (label === 'merges' ? 1 : label === 'root' ? 2 : 0) })
    const tn = label === 'conclusions' ? 2 : label === 'merges' ? 3 : 4
    h.emit('step/start', { turn: tn, step: 1 })
    h.emit('assistant/message', {
      turn: tn, step: 1,
      message: { role: 'assistant', content: [
        { type: 'tool-call', id: `b-${label}`, name: 'context_staging_browse', arguments: JSON.stringify({ parent }) },
        { type: 'tool-call', id: `r-${label}`, name: 'context_staging_read', arguments: JSON.stringify({ id: cardId, part: 1, selection: { maxBytes: 500 } }) },
      ] },
      stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
    }, 'append')
    const out = await h.tools.get('context_staging_read').execute({ id: cardId, part: 1, selection: { maxBytes: 500 } }, h.execCtx(`r-${label}`))
    assert.equal(out[0].text.includes('insufficient_capacity'), expectInsufficient, `${label} parent expected insufficient=${expectInsufficient}`)
    h.emit('step/end', { turn: tn, step: 1 })
  }
})

test('buildCompactionCardIndex, buildTurnFoldManifest, selectTurnFoldSpan, resolveHostCompactionPolicy, and Promise llm/stream guard edge cases', async t => {
  const id1 = 'cs-file-11111111-1111-4111-8111-111111111111'
  const id2 = 'cs-file-22222222-2222-4222-8222-222222222222'
  const id3 = 'cs-file-33333333-3333-4333-8333-333333333333'
  const fake = 'cs-file-99999999-9999-4999-8999-999999999999'

  // 1) buildCompactionCardIndex exact byte cap (including leading \n\n) and two-pass bare-UUID-first.
  const idx = buildCompactionCardIndex({
    records: [
      { id: id1, confirmed: true, observation: 10, source: '/very/long/path/alpha_detail.log' },
      { id: id2, confirmed: true, observation: 9, source: '/very/long/path/beta_detail.log' },
      { id: id3, confirmed: true, observation: 8, source: '/very/long/path/gamma_detail.log' },
    ],
    maxBytes: 220,
  })
  assert.ok(Buffer.byteLength(idx) <= 220, `bytes=${Buffer.byteLength(idx)} must be <= 220`)
  assert.ok(idx.includes(id1) && idx.includes(id2) && idx.includes(id3), 'all 3 bare UUIDs fit when details defer to pass 2')

  // 2) selectTurnFoldSpan rejects interrupted assistant/message.
  const base = [
    { seq: 1, type: 'user/message', data: { turn: 1 }, message: { role: 'user', content: [{ type: 'text', text: 'go' }] }, tokens: 10 },
    { seq: 2, type: 'assistant/message', data: { turn: 1, step: 1, interrupted: true }, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] }, tokens: 20 },
    { seq: 3, type: 'tool/result', data: { turn: 1, step: 1 }, message: { role: 'tool', source: { callId: 'c1' }, content: [{ type: 'text', text: 'x' }] }, tokens: 50 },
    { seq: 4, type: 'assistant/message', data: { turn: 1, step: 2 }, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] }, tokens: 10 },
  ]
  assert.equal(selectTurnFoldSpan({ surfaceEvents: base, turn: 1, userSeq: 1, answerSeq: 4 }), null)

  // 3) buildTurnFoldManifest caps toolsLine, ranks confirmed cards ahead of untrusted inline UUIDs, two-pass budget, and preserves staged bash notices.
  const fakes = Array.from({ length: 6 }, (_, i) => `cs-file-9999999${i}-9999-4999-8999-99999999999${i}`)
  const manyCalls = Array.from({ length: 12 }, (_, i) => ({ type: 'tool-call', id: `tc${i}`, name: `mcp__very_long_server_name__tool_${i}`, arguments: '{}' }))
  manyCalls.push({ type: 'tool-call', id: 'b1', name: 'bash', arguments: '{"command":"false"}' })
  const events = [
    { seq: 2, type: 'assistant/message', data: { turn: 1, step: 1 }, message: { role: 'assistant', content: manyCalls }, tokens: 50 },
    { seq: 3, type: 'tool/result', data: { turn: 1, step: 1 }, message: { role: 'tool', source: { callId: 'tc0' }, content: [{ type: 'text', text: `${fakes.join(' ')} then ${id1} then ${id2}` }] }, tokens: 50 },
    { seq: 4, type: 'tool/result', data: { turn: 1, step: 1 }, message: { role: 'tool', source: { callId: 'b1' }, content: [{ type: 'text', text: `err\n[exit code: 2]\n[... omitted; context_staging_read ${id1} 1/1]\n[Source "bash #1", observation 4]` }] }, tokens: 50 },
  ]
  const manifest = buildTurnFoldManifest({
    turn: 1,
    events,
    cardRecords: [
      { id: id1, confirmed: true, observation: 4, source: '/a/very_long_source_name_one.log' },
      { id: id2, confirmed: true, observation: 5, source: '/b/very_long_source_name_two.log' },
    ],
    maxBytes: 512,
  })
  assert.ok(Buffer.byteLength(manifest) <= 512, `manifest bytes=${Buffer.byteLength(manifest)}`)
  assert.ok(manifest.includes(id1) && manifest.includes(id2), 'confirmed catalog cards survive tight maxBytes')
  assert.ok(!manifest.includes(fakes[5]), 'untrusted inline UUIDs drop first and do not crowd out confirmed catalog cards')
  assert.ok(manifest.includes(id1) && (!manifest.includes(fakes[0]) || manifest.indexOf(id1) < manifest.indexOf(fakes[0])),
    'confirmed catalog cards rank ahead of untrusted inline UUIDs')
  const fullManifest = buildTurnFoldManifest({
    turn: 1, events,
    cardRecords: [{ id: id1, confirmed: true, observation: 4, source: '/a/one.log' }],
    maxBytes: 1800,
  })
  const longToolsLine = fullManifest.split('\n').find(l => l.startsWith('Tools: '))
  assert.ok(longToolsLine && Buffer.byteLength(longToolsLine) <= 180, `long toolsLine bounded <= 180 B, got ${Buffer.byteLength(longToolsLine ?? '')}`)
  assert.match(fullManifest, /Notices:\n- bash: \[exit code: 2\]/, 'staged bash failure notice preserved')
  const shortCalls = Array.from({ length: 12 }, (_, i) => ({ type: 'tool-call', id: `s${i}`, name: `t${i}`, arguments: '{}' }))
  const shortManifest = buildTurnFoldManifest({
    turn: 1,
    events: [{ seq: 2, type: 'assistant/message', data: { turn: 1, step: 1 }, message: { role: 'assistant', content: shortCalls }, tokens: 50 }],
    maxBytes: 1800,
  })
  assert.match(shortManifest, /\+4 more/, 'short-name toolsLine capped to top 8 + more')

  // 4) resolveHostCompactionPolicy accepts non-plain-object (class instance) host config.
  class CompactionCfg { constructor() { this.thresholdRatio = 0.72; this.headroomTokens = 24000 } }
  assert.deepEqual(resolveHostCompactionPolicy(new CompactionCfg(), { provider: 'a', model: 'b' }), { thresholdRatio: 0.72, headroomTokens: 24000 })

  // 5) llm/stream compaction guard handles Promise<AsyncIterable> and split-chunk UUIDs without duplicate injection.
  const h = await createHarness(t, { episode: { keepRecentClusters: 1, minSealTokens: 100 } })
  const sig = new AbortController().signal
  h.emit('user/message', { turn: 1, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }, 'append')
  h.emit('turn/start', { turn: 1 })
  h.emit('step/start', { turn: 1, step: 1 })
  await h.preStep(1, 1, sig)
  h.emit('assistant/message', {
    turn: 1, step: 1,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'p1', name: 'read', arguments: '{"file_path":"/tmp/p.log"}' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  h.emit('tool/result', { turn: 1, step: 1, meta: { path: '/tmp/p.log' }, message: { id: 'pm', role: 'tool', source: { callId: 'p1' }, isError: false, content: [{ type: 'text', text: 'p '.repeat(800) }] } }, 'append')
  h.emit('step/end', { turn: 1, step: 1 })
  h.emit('step/start', { turn: 1, step: 2 })
  await h.preStep(1, 2, sig)
  h.stream(sig)
  h.emit('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }] }, 'append')
  h.emit('step/end', { turn: 1, step: 2 })
  await h.listeners.get('agent/turn-stopping')({ agent: h.agent, signal: sig, turn: 1 })
  h.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const realCardId = clientPreviewPattern.exec(h.replacements[0].message.content[0].text)[1]

  const splitChunks = async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: `Kept ${realCardId.slice(0, 20)}` }
    yield { type: 'text-delta', index: 0, text: `${realCardId.slice(20)} ok.` }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: `Kept ${realCardId} ok.` } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const splitOut = []
  for await (const ch of await h.listeners.get('llm/stream')(
    { sessionId: h.session.id, purpose: 'compaction', messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(5000) }] }] },
    () => Promise.resolve(splitChunks()),
  )) splitOut.push(ch)
  assert.equal(splitOut.some(c => c.text?.includes('[Active Context Staging Cards')), false, 'split-chunk UUID detected via Promise<AsyncIterable>')

  const missingChunks = async function* () {
    yield { type: 'text-delta', index: 0, text: 'Summary missing id.' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const missOut = []
  for await (const ch of await h.listeners.get('llm/stream')(
    { sessionId: h.session.id, purpose: 'compaction', messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(5000) }] }] },
    () => Promise.resolve(missingChunks()),
  )) missOut.push(ch)
  assert.ok(missOut.some(c => c.text?.includes(realCardId)), 'Promise<AsyncIterable> injects missing UUID')

  // Non-iterable Promise resolves untouched, and rejected Promise rejects immediately without unhandled rejection.
  assert.deepEqual(
    await h.listeners.get('llm/stream')(
      { sessionId: h.session.id, purpose: 'compaction', messages: [] },
      () => Promise.resolve({ ok: true }),
    ),
    { ok: true },
  )
  await assert.rejects(
    () => h.listeners.get('llm/stream')(
      { sessionId: h.session.id, purpose: 'compaction', messages: [] },
      () => Promise.reject(new Error('upstream-boom')),
    ),
    /upstream-boom/,
  )
})

test('sparse card parts format explicitly as part=N or parts=[...] while contiguous stays Np', () => {
  const idSingle = 'cs-file-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const idMulti = 'cs-file-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const idContig = 'cs-file-cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const records = [
    { id: idSingle, part: 2, confirmed: true, observation: 10, source: 'mcp__termius__ssh_read #2' },
    { id: idMulti, part: 3, confirmed: true, observation: 9, source: 'mcp__termius__ssh_read #3' },
    { id: idMulti, part: 2, confirmed: true, observation: 8, source: 'mcp__termius__ssh_read #2' },
    { id: idContig, part: 1, confirmed: true, observation: 7, source: '/tmp/a.log' },
    { id: idContig, part: 2, confirmed: true, observation: 6, source: '/tmp/b.log' },
  ]
  const idx = buildCompactionCardIndex({ records, maxBytes: 1200 })
  assert.ok(idx.includes(`- ${idSingle} (part=2: mcp__termius__ssh_read #2)`), `got: ${idx}`)
  assert.ok(idx.includes(`- ${idMulti} (parts=[2,3]: mcp__termius__ssh_read #3, mcp__termius__ssh_read #2)`), `got: ${idx}`)
  assert.ok(idx.includes(`- ${idContig} (2p: a.log, b.log)`), `got: ${idx}`)

  const noSourceIdx = buildCompactionCardIndex({
    records: [{ id: idSingle, part: 2, confirmed: true, observation: 10 }],
    maxBytes: 1200,
  })
  assert.ok(noSourceIdx.includes(`- ${idSingle} (part=2)`), `got: ${noSourceIdx}`)

  const manifest = buildTurnFoldManifest({
    turn: 1,
    events: [{
      seq: 2, type: 'assistant/message', data: { turn: 1, step: 1 },
      message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] },
      tokens: 10,
    }, {
      seq: 3, type: 'tool/result', data: { turn: 1, step: 1 },
      message: { role: 'tool', source: { callId: 'c1' }, content: [{ type: 'text', text: `${idSingle} ${idMulti} ${idContig}` }] },
      tokens: 10,
    }],
    cardRecords: records,
    maxBytes: 1800,
  })
  assert.ok(manifest.includes(`- ${idSingle} (part=2: mcp__termius__ssh_read #2)`), `got: ${manifest}`)
  assert.ok(manifest.includes(`- ${idMulti} (parts=[2,3]: mcp__termius__ssh_read #3, mcp__termius__ssh_read #2)`), `got: ${manifest}`)
  assert.ok(manifest.includes(`- ${idContig} (2p: a.log, b.log)`), `got: ${manifest}`)
})

test('foldCompletedTurn protects staged PTC run_code with explicit finalAnswerRetain and folds when retain is empty', async t => {
  for (const [label, retain, expectFold] of [
    ['with explicit retain', { read: [{ block: 1, startLine: 1, endLine: 2 }] }, false],
    ['with empty retain', { read: [] }, true],
  ]) {
    const h = await createHarness(t, {
      finalAnswerTools: ['read'],
      finalAnswerRetain: retain,
      episode: { keepRecentClusters: 1, minSealTokens: 100, minTurnFoldSavedTokens: 100 },
    })
    const sig1 = new AbortController().signal
    const content = [{ type: 'text', text: 'header1\nheader2\n' + 'ptc payload '.repeat(400) }]
    h.emit('user/message', { turn: 1, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }, 'append')
    h.emit('turn/start', { turn: 1 })
    h.emit('step/start', { turn: 1, step: 1 })
    await h.preStep(1, 1, sig1)
    h.emit('assistant/message', {
      turn: 1, step: 1,
      message: { role: 'assistant', content: [
        { type: 'reasoning', text: 'Running PTC read. '.repeat(200) },
        { type: 'tool-call', id: 'rc1', name: 'run_code', arguments: '{"code":"await tools.read({ file_path: \\"/tmp/ptc.log\\" })"}' },
      ] },
      stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
    }, 'append')
    const parentToken = Symbol('ptc')
    h.emit('tool/ptc-dispatch', { rootCallId: 'rc1', parentCallId: 'rc1', subCallId: 'sub1', name: 'read', isError: false })
    await h.listeners.get('tools/post-execute')({ agent: h.agent, rootCallId: 'rc1', callId: 'sub1', name: 'read', parent: { token: parentToken } }, { content, isError: false }, async () => {})
    await h.listeners.get('tools/post-execute')({ agent: h.agent, rootCallId: 'rc1', callId: 'rc1', name: 'run_code', token: parentToken }, { content, isError: false }, async () => {})
    h.listeners.get('tools/result')({ agent: h.agent, callId: 'rc1', name: 'run_code' }, { content, isError: false })
    h.emit('tool/result', { turn: 1, step: 1, message: { id: 'pm1', role: 'tool', source: { callId: 'rc1' }, isError: false, content } }, 'append')
    h.emit('step/end', { turn: 1, step: 1 })
    h.emit('step/start', { turn: 1, step: 2 })
    await h.preStep(1, 2, sig1)
    h.stream(sig1)
    h.emit('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }, stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }] }, 'append')
    h.emit('step/end', { turn: 1, step: 2 })
    await h.listeners.get('agent/turn-stopping')({ agent: h.agent, signal: sig1, turn: 1 })
    h.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
    assert.equal(h.replacements.length, 1, `${label}: PTC run_code staged`)

    h.emit('user/message', { turn: 2, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'next' }] }, 'append')
    h.emit('turn/start', { turn: 2 })
    h.emit('step/start', { turn: 2, step: 1 })
    await h.preStep(2, 1, new AbortController().signal)
    assert.equal(h.userFolds.length, expectFold ? 1 : 0, `${label}: expected userFolds=${expectFold ? 1 : 0}`)
  }
})

test('foldCompletedTurn memoizes compacted-off answerIdx === -1 and re-reads pre-flush undefined prevNode', async t => {
  const h = await createHarness(t, { episode: { keepRecentClusters: 1, minSealTokens: 100, minTurnFoldSavedTokens: 100 } })
  const sig1 = new AbortController().signal
  h.emit('user/message', { turn: 1, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 't1' }] }, 'append')
  h.emit('turn/start', { turn: 1 })
  h.emit('step/start', { turn: 1, step: 1 })
  await h.preStep(1, 1, sig1)
  h.emit('assistant/message', {
    turn: 1, step: 1,
    message: { role: 'assistant', content: [
      { type: 'reasoning', text: 'Think. '.repeat(200) },
      { type: 'tool-call', id: 'pf1', name: 'read', arguments: '{"file_path":"/tmp/pf.log"}' },
    ] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  h.emit('tool/result', { turn: 1, step: 1, meta: { path: '/tmp/pf.log' }, message: { id: 'pfm1', role: 'tool', source: { callId: 'pf1' }, isError: false, content: [{ type: 'text', text: 'pf '.repeat(800) }] } }, 'append')
  h.emit('step/end', { turn: 1, step: 1 })
  h.emit('step/start', { turn: 1, step: 2 })
  await h.preStep(1, 2, sig1)
  h.stream(sig1)
  const ans = h.emit('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Done 1.' }] }, stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }] }, 'append')
  h.emit('step/end', { turn: 1, step: 2 })
  await h.listeners.get('agent/turn-stopping')({ agent: h.agent, signal: sig1, turn: 1 })
  h.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })

  // Simulate host without eventAt where prevNode is unavailable before flush(session) and becomes readable after flush.
  h.agent.session.eventAt = undefined
  const origReadEvents = h.session.readEvents.bind(h.session)
  let prevReads = 0
  const prevSeq = h.session.surface.nodes[h.session.surface.nodes.indexOf(ans.seq) - 1]
  h.session.readEvents = async (start, end) => {
    if (start === prevSeq) {
      prevReads++
      if (prevReads === 1) return []
    }
    return origReadEvents(start, end)
  }
  h.emit('turn/start', { turn: 2 })
  h.emit('step/start', { turn: 2, step: 1 })
  await h.preStep(2, 1, new AbortController().signal)
  assert.ok(prevReads >= 2, 're-read prevNode after flush when pre-flush read returned undefined')
  assert.equal(h.userFolds.length, 1, 'turn 1 folded cleanly after re-reading prevNode')

  // Separate harness: once answerSeq is compacted off surface (answerIdx === -1), turn 3+ must memoize and skip re-reading.
  const h2 = await createHarness(t, { episode: { keepRecentClusters: 1, minSealTokens: 100, minTurnFoldSavedTokens: 100 } })
  const s1 = new AbortController().signal
  h2.emit('user/message', { turn: 1, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 't1' }] }, 'append')
  h2.emit('turn/start', { turn: 1 })
  h2.emit('step/start', { turn: 1, step: 1 })
  await h2.preStep(1, 1, s1)
  h2.emit('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'm1', name: 'read', arguments: '{"file_path":"/tmp/m.log"}' }] }, stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }] }, 'append')
  h2.emit('tool/result', { turn: 1, step: 1, meta: { path: '/tmp/m.log' }, message: { id: 'mm1', role: 'tool', source: { callId: 'm1' }, isError: false, content: [{ type: 'text', text: 'm '.repeat(800) }] } }, 'append')
  h2.emit('step/end', { turn: 1, step: 1 })
  h2.emit('step/start', { turn: 1, step: 2 })
  await h2.preStep(1, 2, s1)
  h2.stream(s1)
  h2.emit('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }, stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }] }, 'append')
  h2.emit('step/end', { turn: 1, step: 2 })
  await h2.listeners.get('agent/turn-stopping')({ agent: h2.agent, signal: s1, turn: 1 })
  h2.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  // Remove answerSeq from surface.nodes to simulate native compaction dropping it.
  h2.session.surface.nodes = []
  let readCalls = 0
  const origR2 = h2.session.readEvents.bind(h2.session)
  h2.session.readEvents = async (...args) => { readCalls++; return origR2(...args) }
  const origIdx = h2.session.surface.nodes.indexOf.bind(h2.session.surface.nodes)
  let indexChecks = 0
  h2.session.surface.nodes.indexOf = (...args) => { indexChecks++; return origIdx(...args) }
  h2.emit('turn/start', { turn: 2 })
  h2.emit('step/start', { turn: 2, step: 1 })
  await h2.preStep(2, 1, new AbortController().signal)
  assert.equal(indexChecks, 1, 'turn 2 checks surface.nodes once and memoizes answerIdx === -1')
  h2.emit('turn/start', { turn: 3 })
  h2.emit('step/start', { turn: 3, step: 1 })
  await h2.preStep(3, 1, new AbortController().signal)
  assert.equal(indexChecks, 1, 'turn 3 short-circuits via lastFoldCheckedEndSeq without re-checking surface.nodes')
  assert.equal(readCalls, 0)
})

test('matchesSurface finds surfaceOp replace node placed earlier than append tail', () => {
  const msg = { role: 'tool', source: { callId: 'c1' }, content: [{ type: 'text', text: 'replaced body' }] }
  const replaceEv = { seq: 50, type: 'tool/result', surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 }, data: { message: msg } }
  const digest = createHash('sha256').update(JSON.stringify(msg)).digest('hex')
  const session = {
    seq: 55,
    surface: { nodes: [50, 3, 4, 5, 6, 7, 8, 9, 10] },
    deriveEventMessage: e => e.data.message,
  }
  assert.ok(session.surface.nodes.indexOf(50) < Math.max(0, session.surface.nodes.length - (session.seq - 50)),
    'sanity: replace node sits before surfacePosition search window')
  assert.equal(matchesSurface(session, [{ event: replaceEv, displayDigest: digest }]), true, 'matchesSurface located replace node via indexOf')
  assert.equal(matchesSurface(session, [{ event: replaceEv, displayDigest: '0'.repeat(64) }]), false, 'digest mismatch rejected')
  assert.equal(matchesSurface({ ...session, surface: { nodes: [3, 4, 5, 6, 7, 8, 9, 10] } }, [{ event: replaceEv, displayDigest: digest }]), false, 'absent node rejected')
})

test('npm pack allowlist includes episode-staging.js', async () => {
  const pkg = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'))
  assert.ok(pkg.files.includes('episode-staging.js'))
  const out = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: repoRoot, encoding: 'utf8' })
  const parsed = JSON.parse(out)
  const entry = Array.isArray(parsed) ? parsed[0] : (parsed.files ? parsed : Object.values(parsed)[0])
  assert.ok(entry.files.some(f => f.path === 'episode-staging.js'))
})
