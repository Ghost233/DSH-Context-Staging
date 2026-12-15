import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { Host, Probe } from './file-recovery-probe.js'

test('save failure leaves the authorized display untouched', async t => {
  const dir = mkdtempSync(join(fileURLToPath(new URL('.', import.meta.url)), '.acceptance-recovery-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const host = new Host('session', 'obs-1', 'visible only')
  const probe = new Probe(dir, host)
  await assert.rejects(probe.stage({ failSave: true }), /ENOSPC/)
  assert.equal(host.display, 'visible only')
  assert.equal(host.events.length, 0)
})

function setup(t) {
  const dir = mkdtempSync(join(fileURLToPath(new URL('.', import.meta.url)), '.acceptance-recovery-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const host = new Host('session-A', 'observation-7', 'authorized preview\n')
  return { dir, host, probe: new Probe(dir, host) }
}

test('cancel after file save, reopen, and explicit retry preserve exact display', async t => {
  const { dir, host, probe } = setup(t)
  const controller = new AbortController()
  assert.equal(await probe.stage({ signal: controller.signal, afterSave: () => controller.abort() }), 'unsubmitted')
  const bytes = readFileSync(join(dir, 'record.json'))
  assert.equal(JSON.parse(bytes).display, 'authorized preview\n')
  const reopened = new Probe(dir, host)
  assert.deepEqual(await reopened.recover(), { status: 'unsubmitted', display: 'authorized preview\n' })
  assert.equal(await reopened.stage(), 'unsubmitted')
  assert.equal(await reopened.stage({ disabled: true, retry: true }), 'disabled')
  assert.equal(host.display, 'authorized preview\n')
  assert.equal(host.events.length, 0)
  assert.deepEqual(readFileSync(join(dir, 'record.json')), bytes)
  assert.equal(await reopened.stage({ retry: true }), 'committed')
  assert.equal(host.display, '[saved observation-7]')
  assert.equal(host.events.length, 1)
  assert.equal(JSON.parse(readFileSync(join(dir, 'record.json'))).registered, true)
  assert.equal(await new Probe(dir, host).stage({ retry: true }), 'committed')
  assert.equal(host.events.length, 1)
  t.diagnostic('unsubmitted → explicit retry → registered → deduplicated; replacements=1')
})

test('cancellation while awaiting replacement preserves saved evidence', async t => {
  const { dir, host, probe } = setup(t)
  const controller = new AbortController()
  let release, entered
  const gate = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { entered = resolve })
  const pending = probe.stage({ signal: controller.signal, beforeReplace: async () => { entered(); await gate } })
  await started
  const bytes = readFileSync(join(dir, 'record.json'))
  controller.abort()
  release()
  assert.equal(await pending, 'unsubmitted')
  assert.equal(host.display, 'authorized preview\n')
  assert.equal(host.events.length, 0)
  assert.deepEqual(readFileSync(join(dir, 'record.json')), bytes)
  assert.deepEqual(await new Probe(dir, host).recover(), { status: 'unsubmitted', display: 'authorized preview\n' })
})

test('replacement before registration is reconciled from the host without replay', async t => {
  const { dir, host, probe } = setup(t)
  assert.equal(await probe.stage({ interruptAfterReplace: true }), 'interrupted')
  const before = readFileSync(join(dir, 'record.json'))
  assert.equal(JSON.parse(before).registered, false)
  const reopened = new Probe(dir, host)
  assert.deepEqual(await reopened.recover(), { status: 'committed', display: 'authorized preview\n' })
  assert.equal(await reopened.stage({ retry: true }), 'committed')
  assert.equal(host.display, '[saved observation-7]')
  assert.equal(host.events.length, 1)
  assert.equal(JSON.parse(readFileSync(join(dir, 'record.json'))).registered, true)
  const registered = readFileSync(join(dir, 'record.json'))
  host.events.length = 0 // authoritative point observation is no longer available
  assert.equal((await reopened.recover()).status, 'unknown')
  assert.equal(await reopened.stage({ retry: true }), 'unknown')
  assert.equal(host.display, '[saved observation-7]')
  assert.deepEqual(readFileSync(join(dir, 'record.json')), registered)
  t.diagnostic('unregistered replacement → committed from exact event; missing event → unknown, no replay')
})

test('unknown or conflicting host state retains bytes and never forces a replacement', async t => {
  for (const change of [host => { host.events.push({ observation: 'unrelated', hash: 'mismatch' }) }, host => { host.display = 'changed current file' }]) {
    const { dir, host, probe } = setup(t)
    const controller = new AbortController()
    await probe.stage({ signal: controller.signal, afterSave: () => controller.abort() })
    const before = readFileSync(join(dir, 'record.json'))
    change(host)
    const eventCount = host.events.length
    const display = host.display
    const reopened = new Probe(dir, host)
    assert.deepEqual(await reopened.recover(), { status: 'unknown', display: 'authorized preview\n' })
    assert.equal(await reopened.stage({ retry: true }), 'unknown')
    assert.equal(host.display, display)
    assert.equal(host.events.length, eventCount)
    assert.deepEqual(readFileSync(join(dir, 'record.json')), before)
  }
})

test('another operation with identical content is not our commit', async t => {
  const { dir, host, probe } = setup(t)
  const controller = new AbortController()
  await probe.stage({ signal: controller.signal, afterSave: () => controller.abort() })
  const path = join(dir, 'record.json')
  const before = readFileSync(path)
  const record = JSON.parse(before)
  host.display = '[saved observation-7]'
  host.events.push({ session: record.session, observation: record.observation, hash: record.hash, operation: 'other-operation' })
  assert.equal((await probe.recover()).status, 'unknown')
  assert.equal(await probe.stage({ retry: true }), 'unknown')
  assert.equal(host.events.length, 1)
  assert.deepEqual(readFileSync(path), before)
})

test('another store with the same observation cannot claim this record', async t => {
  const first = setup(t)
  const second = setup(t)
  assert.equal(await first.probe.stage({ interruptAfterReplace: true }), 'interrupted')
  const before = readFileSync(join(first.dir, 'record.json'))
  assert.equal(await second.probe.stage(), 'committed')
  const foreign = new Probe(first.dir, second.host)
  assert.equal((await foreign.recover()).status, 'unknown')
  assert.equal(await foreign.stage({ retry: true }), 'unknown')
  assert.deepEqual(readFileSync(join(first.dir, 'record.json')), before)
  assert.equal(second.host.events.length, 1)
})

test('unavailable authoritative events protect the original surface', async t => {
  const { dir, host, probe } = setup(t)
  const controller = new AbortController()
  await probe.stage({ signal: controller.signal, afterSave: () => controller.abort() })
  const before = readFileSync(join(dir, 'record.json'))
  host.events = null
  assert.equal((await probe.recover()).status, 'unknown')
  assert.equal(await probe.stage({ retry: true }), 'unknown')
  assert.equal(host.display, 'authorized preview\n')
  assert.deepEqual(readFileSync(join(dir, 'record.json')), before)
})

test('overlapping and late retries produce a single host replacement', async t => {
  const { dir, host, probe } = setup(t)
  let release
  const gate = new Promise(resolve => { release = resolve })
  let entered
  const started = new Promise(resolve => { entered = resolve })
  const first = probe.stage({ beforeReplace: async () => { entered(); await gate } })
  await started
  const second = new Probe(dir, host).stage({ retry: true })
  await new Promise(resolve => setImmediate(resolve))
  release()
  assert.deepEqual(await Promise.all([first, second]), ['committed', 'committed'])
  assert.equal(await new Probe(dir, host).stage({ retry: true }), 'committed')
  assert.equal(host.display, '[saved observation-7]')
  assert.equal(host.events.length, 1)
  const record = JSON.parse(readFileSync(join(dir, 'record.json')))
  assert.equal(record.display, 'authorized preview\n')
  assert.equal(record.registered, true)
  assert.equal(record.operation, host.events[0].operation)
})

test('same store serializes separate host instances', async t => {
  const { dir, host, probe } = setup(t)
  const other = new Host(host.session, host.observation, host.display)
  let release, entered
  const gate = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { entered = resolve })
  const first = probe.stage({ beforeReplace: async () => { entered(); await gate } })
  await started
  const second = new Probe(dir, other).stage({ retry: true })
  await new Promise(resolve => setImmediate(resolve))
  release()
  assert.deepEqual(await Promise.all([first, second]), ['committed', 'unknown'])
  assert.equal(host.events.length, 1)
  assert.equal(other.events.length, 0)
  assert.equal(JSON.parse(readFileSync(join(dir, 'record.json'))).registered, true)
})

test('real filesystem write failure leaves no completed record or replacement', async t => {
  const { dir, host, probe } = setup(t)
  mkdirSync(join(dir, 'record.tmp'))
  await assert.rejects(probe.stage(), { code: 'EISDIR' })
  assert.throws(() => readFileSync(join(dir, 'record.json')), { code: 'ENOENT' })
  assert.equal(host.display, 'authorized preview\n')
  assert.equal(host.events.length, 0)
})

test('wrong session or observation cannot read or alter stored evidence', async t => {
  const { dir, host, probe } = setup(t)
  const controller = new AbortController()
  await probe.stage({ signal: controller.signal, afterSave: () => controller.abort() })
  const bytes = readFileSync(join(dir, 'record.json'))
  for (const otherHost of [new Host('session-B', host.observation, 'different'), new Host(host.session, 'other', 'different')]) {
    const other = new Probe(dir, otherHost)
    await assert.rejects(other.recover(), /scope denied/)
    await assert.rejects(other.stage({ retry: true }), /scope denied/)
    assert.deepEqual(readFileSync(join(dir, 'record.json')), bytes)
    assert.equal(otherHost.events.length, 0)
  }
})

test('missing record cannot turn a replacement into historical evidence', async t => {
  const { dir, host, probe } = setup(t)
  host.replace(host.session, host.observation, (await import('node:crypto')).createHash('sha256').update(host.display).digest('hex'))
  assert.equal(await probe.stage(), 'unknown')
  assert.equal(host.events.length, 1)
  assert.equal(host.display, '[saved observation-7]')
  assert.throws(() => readFileSync(join(dir, 'record.json')), { code: 'ENOENT' })
})

test('corrupt stored evidence and pre-replacement surface changes are protected', async t => {
  const { dir, host, probe } = setup(t)
  await assert.rejects(probe.stage({ beforeReplace: () => { host.display = 'host changed' } }), /surface conflict/)
  assert.equal(host.events.length, 0)
  assert.equal(host.display, 'host changed')
  const path = join(dir, 'record.json')
  const record = JSON.parse(readFileSync(path))
  record.display = 'tampered'
  writeFileSync(path, JSON.stringify(record))
  const bytes = readFileSync(path)
  await assert.rejects(new Probe(dir, host).recover(), /corrupt/)
  await assert.rejects(new Probe(dir, host).stage({ retry: true }), /corrupt/)
  assert.deepEqual(readFileSync(path), bytes)
  assert.equal(host.events.length, 0)
})
