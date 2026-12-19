import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { apply } from '../index.js'
import {
  alignPageEnd,
  buildC2Digest,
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
  selectEntriesToSeal,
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
  assert.match(digest, /deterministic summary only/)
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
    const session = {
      id: 'ep-session-1',
      seq: 1,
      header: { id: 'ep-session-1' },
      surface: { nodes: [], contentGeneration: 0, replaceGeneration: 0 },
      messages: [],
      requestContext: () => ({ provider: 'local', model: 'summarymodel', contextWindow: 131072 }),
      requestHeader: () => ({ config: { provider: 'local', model: 'summarymodel', maxTokens: 16384 } }),
      deriveMessages() { return this.messages },
      deriveEventMessage: e => e.data.message,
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
      get: () => undefined,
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
        session.messages.push(e.data.message)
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
      evidenceDir, session, agent, listeners, tools, routes, events, replacements, prunes,
      emit, preStep, stream, execCtx,
      setMeasured: v => { measuredTotal = v },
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

test('episode integration: browse auto-retire, in-turn readback retirement with C2 digest, request-error and compaction resilience', async t => {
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

  // Step 4 (soft pressure): context_staging_read stays verbatim on B2 switch to avoid dropping cross-page quotes mid-turn.
  h.emit('step/start', { turn: 2, step: 4 })
  await h.preStep(2, 4, sig2)
  assert.equal(h.replacements.find(r => r.source === r1Evt.seq), undefined, 'readback stays verbatim outside hardPressure')

  // Step 5 (hard pressure): first append several extra tool-call/result surface nodes so r1's replace node sits well
  // before the append-tail scan window, verifying cross-turn folding never misses an earlier-slot replace node.
  for (let pad = 0; pad < 6; pad++) {
    const cid = `pad-${pad}`
    const st = 5 + pad
    h.emit('step/start', { turn: 2, step: st })
    await h.preStep(2, st, sig2)
    h.stream(sig2)
    h.emit('assistant/message', {
      turn: 2, step: st,
      message: { role: 'assistant', content: [{ type: 'tool-call', id: cid, name: 'bash', arguments: '{"command":"true"}' }] },
      stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
    }, 'append')
    h.emit('tool/result', { turn: 2, step: st, message: { id: `pm-${pad}`, role: 'tool', source: { callId: cid }, isError: false, content: [{ type: 'text', text: 'ok' }] } }, 'append')
    h.emit('step/end', { turn: 2, step: st })
  }
  h.setMeasured(42000)
  h.emit('step/start', { turn: 2, step: 11 })
  await h.preStep(2, 11, sig2)
  const r1Retired = h.replacements.find(r => r.source === r1Evt.seq)
  assert.ok(r1Retired, 'part 1 readback retired in-turn under hardPressure')
  const r1Body = JSON.parse(r1Retired.message.content[0].text)
  assert.equal(r1Body.retired, true)
  assert.ok(typeof r1Body.summary === 'string' && r1Body.summary.includes('ALPHA_ANCHOR_TOKEN'), 'C2 summary preserves inner unwrapped ssh_read anchor')
  assert.match(r1Body.summary, /emerg=1/, 'truncated JSON ssh_read page chunk is unwrapped into logical lines')
  assert.match(r1Body.summary, /already archived/, 'footer clarifies full output is already archived')
  assert.equal(r1Body.reopen.id, cardId)
  assert.equal(r1Body.reopen.part, 1)

  // Finish turn 2 and enter turn 3 step 1 -> C2-retired readback folds down to bare { retired: true, reopen }.
  h.stream(sig2)
  h.emit('assistant/message', {
    turn: 2, step: 11,
    message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }],
  }, 'append')
  h.emit('step/end', { turn: 2, step: 11 })
  await h.listeners.get('agent/turn-stopping')({ agent: h.agent, signal: sig2, turn: 2 })
  h.emit('turn/end', { turn: 2, reason: { kind: 'completed' } })
  const sig3 = new AbortController().signal
  h.emit('turn/start', { turn: 3 })
  h.emit('step/start', { turn: 3, step: 1 })
  await h.preStep(3, 1, sig3)
  const folded = h.replacements.find(r => r.source === r1Retired.event.seq)
  assert.ok(folded, 'next turn step 1 folds in-turn C2 readback summary down to bare reopen locator')
  const foldedBody = JSON.parse(folded.message.content[0].text)
  assert.deepEqual(foldedBody, { retired: true, reopen: r1Body.reopen })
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

  // Step 4: switch to /tmp/third.log (native read) -> pinned readback rrEvt MUST stay unretired despite keepRecentClusters=1!
  h.emit('step/start', { turn: 1, step: 4 })
  await h.preStep(1, 4, sig)
  h.stream(sig)
  h.emit('assistant/message', {
    turn: 1, step: 4,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c5', name: 'read', arguments: '{"file_path":"/tmp/third.log"}' }] },
    stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }],
  }, 'append')
  h.emit('tool/result', { turn: 1, step: 4, meta: { path: '/tmp/third.log' }, message: { id: 'm5', role: 'tool', source: { callId: 'c5' }, isError: false, content: [{ type: 'text', text: 'third '.repeat(1000) }] } }, 'append')
  h.emit('step/end', { turn: 1, step: 4 })

  h.emit('step/start', { turn: 1, step: 5 })
  await h.preStep(1, 5, sig)
  assert.equal(h.replacements.some(r => r.source === rrEvt.seq), false, 'sparse single-part card readback pinned by bare id')
})

test('npm pack allowlist includes episode-staging.js', async () => {
  const pkg = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'))
  assert.ok(pkg.files.includes('episode-staging.js'))
  const out = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: repoRoot, encoding: 'utf8' })
  const parsed = JSON.parse(out)
  const entry = Array.isArray(parsed) ? parsed[0] : (parsed.files ? parsed : Object.values(parsed)[0])
  assert.ok(entry.files.some(f => f.path === 'episode-staging.js'))
})
