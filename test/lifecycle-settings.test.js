import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply, resolveSettings } from '../index.js'
import { jevDefaults } from '../delegate-jev.js'
import { reviewDefaults } from '../delegate-review.js'

// Settings resolution is shared by both storage modes, so these checks stay
// valid after the SQLite runtime is removed. Storage-specific cleanup, orphan
// checks and reopen behaviour live in session-files.test.js.

const delegateRead = { enabled: false, maxInputBytes: 131072, maxOutputTokens: 2048, timeoutMs: 900000, reasoningEffort: 'low', jev: jevDefaults, review: reviewDefaults }

test('defaults enable automatic staging and keep assisted reading off', () => {
  assert.deepEqual(resolveSettings({})(), { enabled: true, autoStage: true, delegateRead })
})

test('workspace overrides inherit switches while retired thresholds remain inert', () => {
  const retired = { batchRatio: -1, batchMinTokens: 0, batchMaxTokens: 0, nativePressureRatio: 0, autoRecall: true }
  const settingsFor = resolveSettings({ enabled: true, ...retired, workspaceOverrides: {
    '/compression-off': { enabled: false, ...retired },
    '/manual-only': { autoStage: false, ...retired },
  } })
  const settings = cwd => settingsFor({ header: { cwd } })
  assert.deepEqual(settings(), { enabled: true, autoStage: true, delegateRead })
  assert.deepEqual(settings('/compression-off'), { enabled: false, autoStage: true, delegateRead })
  assert.deepEqual(settings('/manual-only'), { enabled: true, autoStage: false, delegateRead })
})

test('invalid switches and workspace overrides are rejected', () => {
  assert.throws(() => resolveSettings({ enabled: 'yes' }), /boolean/)
  assert.throws(() => resolveSettings({ workspaceOverrides: { relative: { enabled: false } } }), /workspace override/)
  assert.throws(() => resolveSettings({ workspaceOverrides: { '/invalid': { autoStag: false } } }), /workspace override/)
})

function mount(config, t) {
  const root = mkdtempSync(join(tmpdir(), 'cs-lifecycle-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const tools = new Map()
  const ctx = {
    fiber: { entry: 'context-staging' },
    get: () => undefined,
    tools: { register(tool) { tools.set(tool.name, tool) } },
    sessions: { get: () => undefined, flush: async () => true },
    tokenMeter: { estimateMessage: message => JSON.stringify(message.content).length },
    agents: {},
    inject() {},
    on() {},
    effect(fn) { fn() },
  }
  apply(ctx, config)
  return { root, evidenceDir: join(root, 'evidence'), tools: [...tools.keys()] }
}

test('file mode mounts from its own evidence directory and never creates a plugin database', t => {
  const root = mkdtempSync(join(tmpdir(), 'cs-lifecycle-files-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const evidenceDir = join(root, 'evidence')
  const { tools } = mount({ storageMode: 'files', evidenceDir, snapshotPath: root }, t)
  assert.deepEqual(tools.sort(), ['context_staging_browse', 'context_staging_merge', 'context_staging_phase', 'context_staging_read', 'context_staging_retry'])
  assert.equal(existsSync(join(root, 'snapshots.sqlite')), false, 'A stale snapshotPath is inert in file mode')
})

test('file mode requires an absolute evidence directory and rejects deferred answers', t => {
  const root = mkdtempSync(join(tmpdir(), 'cs-lifecycle-files-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const evidenceDir = join(root, 'evidence')
  assert.throws(() => mount({ storageMode: 'files', evidenceDir: 'relative/evidence' }, t),
    /absolute evidenceDir is required/)
  assert.throws(() => mount({ storageMode: 'files', evidenceDir, finalAnswerKeepLatest: true }, t),
    /does not defer current results/)
  assert.throws(() => mount({ storageMode: 'files', evidenceDir, finalAnswerRetain: { read: [] } }, t),
    /requires approved tool names/)
  assert.throws(() => mount({ storageMode: 'files', evidenceDir,
    finalAnswerTools: ['context_staging_read'] }, t), /exact native source tool names/)
  assert.throws(() => mount({ storageMode: 'files', evidenceDir,
    finalAnswerTools: ['read'], finalAnswerRetain: { read: [{ block: 0 }] } }, t),
    /approved tool names and valid displayed ranges/)
})
