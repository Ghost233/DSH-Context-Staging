import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isDelegateReadEnabled, resolveDelegateRead, resolveSettings } from '../index.js'
import { jevDefaults } from '../delegate-jev.js'
import { reviewDefaults } from '../delegate-review.js'

const defaults = {
  enabled: false,
  maxInputBytes: 131072,
  maxOutputTokens: 2048,
  timeoutMs: 900000,
  reasoningEffort: 'low',
  jev: jevDefaults,
  review: reviewDefaults,
}

test('assisted reading is disabled by default and for legacy configuration', () => {
  const legacy = resolveSettings({})()
  assert.deepEqual(legacy.delegateRead, defaults)
  assert.equal(legacy.delegateRead.enabled, false)
  assert.equal(legacy.delegateRead.jev.enabled, false, 'JEV screening defaults to off')
  assert.equal(legacy.delegateRead.review.enabled, false, 'Internal review defaults to off')
  assert.equal(isDelegateReadEnabled(legacy), false)
  assert.equal(isDelegateReadEnabled(undefined), false)
  assert.equal(isDelegateReadEnabled({ delegateRead: { enabled: 'yes' } }), false)
  const configured = resolveSettings({ delegateRead: { enabled: true, provider: 'fixture', model: 'small' } })()
  assert.equal(configured.delegateRead.enabled, true)
  assert.equal(isDelegateReadEnabled(configured), true)
})

test('assisted reading requires a complete route when enabled and rejects bad limits', () => {
  assert.throws(() => resolveDelegateRead({ enabled: true }), /provider and delegateRead\.model are required/)
  assert.throws(() => resolveDelegateRead({ enabled: true, provider: 'fixture' }), /must be set together/)
  assert.throws(() => resolveDelegateRead({ enabled: true, model: 'small' }), /must be set together/)
  assert.throws(() => resolveDelegateRead({ provider: 'fixture' }), /must be set together/)
  assert.throws(() => resolveDelegateRead({ provider: '', model: 'small' }), /provider must be a non-empty string/)
  assert.throws(() => resolveDelegateRead({ enabled: 'yes' }), /enabled must be boolean/)
  assert.throws(() => resolveDelegateRead('nope'), /must be an object/)
  assert.throws(() => resolveDelegateRead({ unknown: 1 }), /Unknown delegateRead setting/)
  for (const key of ['maxInputBytes', 'maxOutputTokens', 'timeoutMs']) {
    for (const value of [0, -1, 1.5, '1', null]) {
      assert.throws(() => resolveDelegateRead({ [key]: value }), /positive integer/, `${key}=${String(value)}`)
    }
  }
  assert.throws(() => resolveDelegateRead({ timeoutMs: 2 ** 31 }), /must not exceed/)
  assert.throws(() => resolveDelegateRead({ reasoningEffort: '' }), /reasoningEffort must be a non-empty string/)
  assert.doesNotThrow(() => resolveDelegateRead({ enabled: false, provider: 'fixture', model: 'small' }))
})

test('jev screening settings are validated as a nested delegateRead group', () => {
  assert.equal(resolveDelegateRead({ jev: { enabled: true } }).jev.enabled, true)
  assert.deepEqual(resolveDelegateRead({}).jev, jevDefaults)
  for (const jev of [null, [], 'yes', 1, { unknown: 1 }, { enabled: 'yes' }, { endpoint: 'http://example.com/x' },
    { endpoint: 'http://user:pass@127.0.0.1:3425/x' }, { model: '' }, { apiKeyEnv: '' }, { timeoutMs: 0 },
    { minInputBytes: -1 }, { chunkBytes: 511 }, { maxCandidates: 65 }, { timeoutMs: 2 ** 31 }]) {
    assert.throws(() => resolveDelegateRead({ jev }), /jev/, JSON.stringify(jev))
  }
})

test('workspace overrides cannot change assisted reading because it is global only', () => {
  assert.throws(() => resolveSettings({ workspaceOverrides: { '/workspace': { delegateRead: { enabled: true } } } }),
    /delegateRead applies globally and cannot be overridden per workspace/)
  assert.throws(() => resolveSettings({ workspaceOverrides: { relative: { delegateRead: {} } } }),
    /delegateRead applies globally and cannot be overridden per workspace/)
})