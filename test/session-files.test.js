import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate as nextTick, setTimeout as delay } from 'node:timers/promises'

const config = { finalAnswerTools: ['fixture'], finalAnswerRetain: { fixture: [] }, enabled: true, autoStage: true }

async function absenceFixture(t, ids = ['missing-session']) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 1, 12).getTime() })
  const cards = await mkdtemp(join(import.meta.dirname, '.acceptance-session-files-fixture-'))
  t.after(() => rm(cards, { recursive: true, force: true }))
  const key = id => createHash('sha256').update(id).digest('hex')
  const anchor = id => join(cards, `${key(id)}-cs-file-11111111-1111-4111-8111-111111111111.json`)
  const dailyRecord = (id, day) => join(cards, `${key(id)}-daily-check-2026-01-${String(day).padStart(2, '0')}.json`)
  for (const id of ids) await writeFile(anchor(id), JSON.stringify({ sessionId: id }))
  const state = { archive: [], stat: async () => undefined, live: () => undefined, probe: async sessionId => ({
    sessionId, scope: 'fixture-storage', healthy: true, recordAbsent: true, carrierAbsent: true,
    inUse: false, archived: false, restoring: false,
  }) }
  const observations = []
  const warnings = []
  const { applyFiles } = await import('../session-files.js')
  const stop = []
  t.after(() => stop.forEach(fn => fn()))
  function mount() {
    const ctx = { sessions: { get: id => state.live(id) }, get: name => name === 'workspaceRegistry' ? { archivedSessionIds: state.archive } : undefined,
      on() {}, effect() {}, tools: { register() {} }, logger: { warn(...args) { warnings.push(args) } }, inject(services, callback) {
        if (services.includes('sessionPersistence')) callback({ sessionPersistence: { stat: (...args) => state.stat(...args) }, effect(fn) { stop.push(fn()) } })
      } }
    applyFiles(ctx, { ...config, evidenceDir: cards }, { resolveSettings: () => () => ({}), answerSettings: () => ({ finalAnswerTools: [], retainByTool: {} }) }, {
      absence: async sessionId => { observations.push(sessionId); return state.probe(sessionId) },
      receipt: state.receipt, revalidate: state.revalidate,
      withReleaseLease: async (_id, _evidence, run) => run(() => true),
    })
  }
  async function check(day, hour = 12, minute = 0, mounts = 1, expected = ids) {
    t.mock.timers.setTime(new Date(2026, 0, day, hour, minute).getTime())
    for (let index = 0; index < mounts; index++) mount()
    const records = expected.map(id => dailyRecord(id, day))
    for (let attempt = 0; attempt < 200 && records.some(path => !fs.existsSync(path)); attempt++) await nextTick()
    assert.deepEqual(warnings, [])
    stop.splice(0).forEach(fn => fn())
    return Promise.all(records.map(async path => JSON.parse(await readFile(path, 'utf8'))))
  }
  return { cards, anchor, check, dailyRecord, mount, state, observations }
}

test('delayed absence holds at 23h59 and releases on a later independent day', async t => {
  const id = 'missing-session'
  const { anchor, check, observations } = await absenceFixture(t)
  const bytes = (await stat(anchor(id))).size
  await check(1, 12, 0, 2)
  assert.equal(observations.length, 1)
  await check(2, 11, 59, 2)
  assert.equal(observations.length, 2)
  assert(fs.existsSync(anchor(id)))
  const [later] = await check(3)
  assert.deepEqual(later.release, { status: 'released', bytes })
  assert(!fs.existsSync(anchor(id)))
})

test('delayed absence revalidates after exactly 24 hours with no receipt', async t => {
  const id = 'missing-session'
  const { anchor, check, observations } = await absenceFixture(t)
  await check(1)
  const [next] = await check(2)
  assert.equal(next.release.status, 'released')
  assert.deepEqual(observations, [id, id, id])
  assert(!fs.existsSync(anchor(id)))
})

for (const [label, contradict] of [
  ['active', record => { record.status = 'active' }],
  ['archived', record => { record.archived = true }],
  ['host failure', record => { record.reason = 'host_unavailable' }],
  ['release outcome', record => { record.release = { status: 'retained', reason: 'revalidation_failed', bytes: 0 } }],
  ['wrong check day', record => { record.checkedAt = new Date(2025, 11, 31, 12).toISOString() }],
  ['check after observation', record => { record.checkedAt = new Date(2026, 0, 1, 12, 1).toISOString() }],
  ['unparseable observation', record => { record.absence.observedAt = 'invalid' }],
  ['missing first observation', record => { record.absence.firstAt = new Date(2025, 11, 31, 12).toISOString() }],
]) test(`delayed absence ignores contradictory history with ${label}`, async t => {
  const id = 'missing-session'
  const { anchor, check, dailyRecord } = await absenceFixture(t)
  const [first] = await check(1)
  contradict(first)
  await writeFile(dailyRecord(id, 1), JSON.stringify(first))
  const [next] = await check(2)
  assert.equal(next.release, undefined)
  assert(fs.existsSync(anchor(id)))
  const [confirmed] = await check(3)
  assert.equal(confirmed.release.status, 'released')
})

test('delayed absence requires 24 hours between independent observations', async t => {
  const id = 'missing-session'
  const { anchor, check, state, observations } = await absenceFixture(t)
  const probe = state.probe
  state.probe = async id => {
    if (observations.length === 2) t.mock.timers.setTime(new Date(2026, 0, 2, 12).getTime())
    return probe(id)
  }
  await check(1)
  await check(2, 11, 59)
  assert(fs.existsSync(anchor(id)))
})

test('delayed absence rechecks the original audit when a short interval carries it forward', async t => {
  const id = 'missing-session'
  const { anchor, check, dailyRecord } = await absenceFixture(t)
  const [first] = await check(1)
  const [early] = await check(2, 11, 59)
  assert.equal(early.absence.firstAt, first.absence.firstAt)
  first.archived = true
  await writeFile(dailyRecord(id, 1), JSON.stringify(first))
  await check(3)
  assert(fs.existsSync(anchor(id)))
  const [confirmed] = await check(4)
  assert.equal(confirmed.release.status, 'released')
})

test('authoritative receipt release does not await a delayed absence probe', async t => {
  const { anchor, mount, state } = await absenceFixture(t, ['deleted', 'unknown'])
  const pending = Promise.withResolvers()
  const entered = Promise.withResolvers()
  state.probe = async id => { if (id === 'unknown') { entered.resolve(); await pending.promise } }
  state.receipt = async sessionId => sessionId === 'deleted' ? { sessionId, scope: 'fixture', deletedAt: new Date(2025, 11, 31).toISOString() } : undefined
  state.revalidate = async () => {
    return { scope: 'fixture', deleted: true, healthy: true, inUse: false, archived: false, restoring: false }
  }
  mount()
  try {
    assert.equal(await Promise.race([entered.promise.then(() => true), delay(1000, false)]), true)
    assert(!fs.existsSync(anchor('deleted')) && fs.existsSync(anchor('unknown')))
  } finally { pending.resolve() }
})

for (const [label, change] of [
  ['record present', state => { state.stat = async id => ({ header: { id } }) }],
  ['carrier present', state => { const probe = state.probe; state.probe = async id => ({ ...await probe(id), carrierAbsent: false }) }],
  ['record not independently absent', state => { const probe = state.probe; state.probe = async id => ({ ...await probe(id), recordAbsent: false }) }],
  ['backend switch', state => { const probe = state.probe; state.probe = async id => ({ ...await probe(id), scope: 'other-backend' }) }],
  ['invalid header', state => { state.stat = async () => ({ header: { id: 'wrong-session' } }) }],
  ['service failure', state => { state.stat = async () => { throw new Error('offline') } }],
  ['unhealthy storage', state => { const probe = state.probe; state.probe = async id => ({ ...await probe(id), healthy: false }) }],
  ['permission denied', state => { state.probe = async () => { throw Object.assign(new Error('unreadable'), { code: 'EACCES' }) } }],
  ['archive', state => { state.archive = ['missing-session'] }],
  ['active instance', state => { state.live = id => ({ id }) }],
]) test(`delayed absence starts over after ${label}`, async t => {
  const id = 'missing-session'
  const { anchor, check, state } = await absenceFixture(t)
  await check(1)
  const baseline = { ...state }
  change(state)
  await check(2)
  Object.assign(state, baseline)
  await check(3)
  assert(fs.existsSync(anchor(id)))
  const [next] = await check(4)
  assert.equal(next.release.status, 'released')
})

test('delayed absence protects the whole round on concurrent concentrated loss', async t => {
  const ids = ['one', 'two']
  const { anchor, check, state } = await absenceFixture(t, ids)
  const oneMissing = async id => id === 'one' ? undefined : { header: { id } }
  state.stat = oneMissing
  await check(1, 12, 0, 2)
  state.stat = async () => undefined
  await check(2, 12, 0, 2)
  state.stat = oneMissing
  await check(3, 12, 0, 2)
  assert(ids.every(id => fs.existsSync(anchor(id))))
  await check(4)
  assert(!fs.existsSync(anchor('one')) && fs.existsSync(anchor('two')))
})

test('delayed absence starts over if plugin evidence is rebuilt between checks', async t => {
  const id = 'missing-session'
  const { anchor, check } = await absenceFixture(t)
  await check(1)
  await writeFile(anchor(id), JSON.stringify({ sessionId: id, restored: true }))
  await check(2)
  assert.equal(JSON.parse(await readFile(anchor(id), 'utf8')).restored, true)
  const [next] = await check(3)
  assert.equal(next.release.status, 'released')
})

test('delayed absence leaves an interrupted round out of the confirmation chain', async t => {
  const id = 'missing-session'
  const { cards, anchor, check, observations } = await absenceFixture(t)
  await check(1)
  const claim = join(cards, '.daily-check-2026-01-02', createHash('sha256').update(id).digest('hex'))
  await mkdir(claim, { recursive: true })
  const [next] = await check(3)
  assert.equal(next.release, undefined)
  assert.equal(observations.length, 2)
  assert(fs.existsSync(anchor(id)))
})

test('delayed absence blocks an incomplete cohort even when the observed candidate qualifies', async t => {
  const { cards, anchor, check, state } = await absenceFixture(t, ['one', 'two'])
  state.stat = async id => id === 'one' ? undefined : { header: { id } }
  await check(1)
  await mkdir(join(cards, '.daily-check-2026-01-02', createHash('sha256').update('two').digest('hex')), { recursive: true })
  const [next] = await check(2, 12, 0, 2, ['one'])
  assert.equal(next.release, undefined)
  assert(fs.existsSync(anchor('one')))
  await check(3)
  assert(fs.existsSync(anchor('one')))
})

test('delayed absence retains material if recovery begins under lease', async t => {
  const id = 'missing-session'
  const { anchor, check, state, observations } = await absenceFixture(t)
  const probe = state.probe
  state.probe = async id => ({ ...await probe(id), restoring: observations.length >= 3 })
  await check(1)
  const [next] = await check(2)
  assert.deepEqual(next.release, { status: 'retained', reason: 'revalidation_failed', bytes: 0 })
  assert(fs.existsSync(anchor(id)))
  state.probe = probe
  await check(3)
  assert(fs.existsSync(anchor(id)))
})

test('delayed absence accounts for partial failure and confirms again before retry', async t => {
  const id = 'missing-session'
  const { cards, anchor, check } = await absenceFixture(t)
  const copy = join(cards, `${createHash('sha256').update(id).digest('hex')}-copy-${'a'.repeat(64)}.json`)
  await writeFile(copy, 'valid contents')
  const saved = (await stat(anchor(id))).size
  await check(1)
  const originalUnlink = fs.unlinkSync
  try {
    fs.unlinkSync = path => {
      if (path === anchor(id)) throw Object.assign(new Error('fixture failure'), { code: 'EACCES' })
      return originalUnlink(path)
    }
    syncBuiltinESMExports()
    const [next] = await check(2)
    assert.deepEqual(next.release, { status: 'retained', reason: 'unlink_failed', bytes: 14 })
  } finally { fs.unlinkSync = originalUnlink; syncBuiltinESMExports() }
  assert(!fs.existsSync(copy) && fs.existsSync(anchor(id)))
  await check(3)
  assert(fs.existsSync(anchor(id)))
  const [retry] = await check(4)
  assert.deepEqual(retry.release, { status: 'released', bytes: saved })
})

test('a prior authoritative deletion receipt is independently revalidated during the next daily check', async t => {
  const root = await mkdtemp(join(import.meta.dirname, '.acceptance-session-files-fixture-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cards = join(root, 'cards')
  await mkdir(cards)
  const id = 'deleted-session'
  const key = createHash('sha256').update(id).digest('hex')
  const path = join(cards, `${key}-cs-file-11111111-1111-4111-8111-111111111111.json`)
  await writeFile(path, JSON.stringify({ sessionId: id }))
  const routes = join(cards, `${key}-observations`)
  await mkdir(routes)
  const route = join(routes, '1.json')
  await writeFile(route, JSON.stringify({ id: 'cs-file-11111111-1111-4111-8111-111111111111', part: 1, observation: 1, source: 'legacy', version: 'a'.repeat(64), sessionId: id, receiptOffset: 0 }))
  const { applyFiles } = await import('../session-files.js')
  const warnings = []
  const persistence = { stat: async () => undefined }
  const registry = { archivedSessionIds: [] }
  const ctx = {
    sessions: { get: () => undefined }, get: name => name === 'workspaceRegistry' ? registry : undefined,
    on() {}, effect(fn) { t.after(fn()) }, tools: { register() {} }, inject(services, callback) {
      if (services.includes('sessionPersistence')) callback({ sessionPersistence: persistence, effect(fn) { t.after(fn()) } })
    }, logger: { warn(...args) { warnings.push(args) } },
  }
  applyFiles(ctx, { ...config, evidenceDir: cards }, { resolveSettings: () => () => ({}), answerSettings: () => ({ finalAnswerTools: [], retainByTool: {} }) }, {
    receipt: async () => ({ sessionId: id, scope: 'host-fixture', deletedAt: new Date(Date.now() - 3600000).toISOString() }),
    withReleaseLease: async (_id, _receipt, run) => run(() => true),
    revalidate: async () => ({ scope: 'host-fixture', deleted: true, healthy: true, inUse: false, archived: false, restoring: false }),
  })
  for (let i = 0; i < 100 && !(await readdir(cards)).some(name => name.startsWith(`${key}-daily-check-`)); i++) await nextTick()
  assert.deepEqual(warnings, [])
  assert.equal(fs.existsSync(path), false)
  assert.equal(fs.existsSync(route), false)
})

test('failed release retains its anchor and a new daily mount revalidates before retrying', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 1, 12).getTime() })
  const root = await mkdtemp(join(import.meta.dirname, '.acceptance-session-files-fixture-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cards = join(root, 'cards')
  await mkdir(cards)
  const id = 'retry-session', key = createHash('sha256').update(id).digest('hex')
  const anchor = join(cards, `${key}-cs-file-11111111-1111-4111-8111-111111111111.json`)
  const first = join(cards, `${key}-copy-${'a'.repeat(64)}.json`)
  const second = join(cards, `${key}-copy-${'b'.repeat(64)}.json`)
  await writeFile(anchor, JSON.stringify({ sessionId: id }))
  await writeFile(first, 'first')
  await writeFile(second, 'other')
  const { applyFiles } = await import('../session-files.js')
  let receiptAvailable = true, validations = 0
  const adapter = {
    receipt: async () => receiptAvailable ? { sessionId: id, scope: 'fixture', deletedAt: new Date(2025, 11, 31, 12).toISOString() } : undefined,
    withReleaseLease: async (_id, _receipt, run) => run(() => true),
    revalidate: async () => { validations++; return { scope: 'fixture', deleted: true, healthy: true, inUse: false, archived: false, restoring: false } },
  }
  const mount = async day => {
    let stop
    const persistence = { stat: async () => undefined }
    const ctx = { sessions: { get() {} }, get: name => name === 'workspaceRegistry' ? { archivedSessionIds: [] } : undefined,
      on() {}, effect() {}, tools: { register() {} }, inject(services, callback) {
        if (services.includes('sessionPersistence')) callback({ sessionPersistence: persistence, effect(fn) { stop = fn() } })
      } }
    applyFiles(ctx, { ...config, evidenceDir: cards }, { resolveSettings: () => () => ({}), answerSettings: () => ({ finalAnswerTools: [], retainByTool: {} }) }, adapter)
    const result = join(cards, `${key}-daily-check-${day}.json`)
    for (let i = 0; i < 100 && !fs.existsSync(result); i++) await nextTick()
    assert(fs.existsSync(result))
    stop()
    return JSON.parse(await readFile(result, 'utf8'))
  }
  const originalUnlink = fs.unlinkSync
  let copyUnlinks = 0, failedCopy
  try {
    fs.unlinkSync = path => {
      if ((path === first || path === second) && ++copyUnlinks === 2) { failedCopy = path; throw Object.assign(new Error('fixture failure'), { code: 'EACCES' }) }
      return originalUnlink(path)
    }
    syncBuiltinESMExports()
    const day1 = await mount('2026-01-01')
    assert.deepEqual(day1.release, { status: 'retained', reason: 'unlink_failed', bytes: 5 })
    assert(fs.existsSync(anchor) && fs.existsSync(failedCopy))
    assert.equal([first, second].filter(path => fs.existsSync(path)).length, 1)
  } finally { fs.unlinkSync = originalUnlink; syncBuiltinESMExports() }
  t.mock.timers.setTime(new Date(2026, 0, 2, 12).getTime())
  receiptAvailable = false
  const beforeRetry = validations
  await mount('2026-01-02')
  assert.equal(validations, beforeRetry)
  assert(fs.existsSync(anchor) && fs.existsSync(failedCopy))
  t.mock.timers.setTime(new Date(2026, 0, 3, 12).getTime())
  receiptAvailable = true
  const remaining = (await stat(anchor)).size + (await stat(failedCopy)).size
  const day3 = await mount('2026-01-03')
  assert.deepEqual(day3.release, { status: 'released', bytes: remaining })
  assert(validations > beforeRetry)
  assert(!fs.existsSync(anchor) && !fs.existsSync(failedCopy))
})

for (const scenario of ['replacement', 'lease loss', 'lease unavailable']) test(`a ${scenario} during release retains all files`, { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(import.meta.dirname, '.acceptance-session-files-fixture-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cards = join(root, 'cards'); await mkdir(cards)
  const id = 'recreated-session', key = createHash('sha256').update(id).digest('hex')
  const anchor = join(cards, `${key}-cs-file-11111111-1111-4111-8111-111111111111.json`)
  const copy = join(cards, `${key}-copy-${'a'.repeat(64)}.json`)
  await writeFile(anchor, JSON.stringify({ sessionId: id })); await writeFile(copy, 'copy')
  const { applyFiles } = await import('../session-files.js')
  const persistence = { stat: async () => undefined }
  const isRecord = name => name.startsWith(`${key}-daily-check-`) && name.endsWith('.json')
  const receiptWritten = new Promise((resolve, reject) => {
    const watcher = fs.watch(cards, () => {
      if (fs.readdirSync(cards).some(isRecord)) resolve()
    })
    watcher.once('error', reject)
    t.after(() => watcher.close())
  })
  let stop, leaseValid = true
  const ctx = { sessions: { get() {} }, get: name => name === 'workspaceRegistry' ? { archivedSessionIds: [] } : undefined, on() {}, effect() {}, tools: { register() {} },
    inject(services, callback) { if (services.includes('sessionPersistence')) callback({ sessionPersistence: persistence, effect(fn) { stop = fn() } }) } }
  applyFiles(ctx, { ...config, evidenceDir: cards }, { resolveSettings: () => () => ({}), answerSettings: () => ({ finalAnswerTools: [], retainByTool: {} }) }, {
    receipt: async () => ({ sessionId: id, scope: 'fixture', deletedAt: new Date(Date.now() - 3600000).toISOString() }),
    withReleaseLease: async (_id, _receipt, run) => {
      if (scenario === 'replacement') { await unlink(anchor); await writeFile(anchor, JSON.stringify({ sessionId: id, replacement: true })) }
      if (scenario === 'lease unavailable') return
      return run(() => leaseValid)
    },
    revalidate: async () => { if (scenario === 'lease loss') leaseValid = false; return { scope: 'fixture', deleted: true, healthy: true, inUse: false, archived: false, restoring: false } },
  })
  t.after(() => stop?.())
  await receiptWritten
  const record = (await readdir(cards)).find(isRecord)
  assert(record)
  if (scenario === 'lease unavailable') assert.equal(JSON.parse(await readFile(join(cards, record), 'utf8')).release.reason, 'lease_unavailable')
  assert(fs.existsSync(copy))
  assert.equal(JSON.parse(await readFile(anchor, 'utf8')).replacement, scenario === 'replacement' ? true : undefined)
})
test('daily check queries only known plugin owners and records uncertain results without removing evidence', async t => {
  const { root, mount, ranges } = await fixture(t)
  const cards = join(root, 'cards')
  await mkdir(cards)
  const key = id => createHash('sha256').update(id).digest('hex')
  const cardId = 'cs-file-11111111-1111-4111-8111-111111111111'
  const sample = ['fixture-session', 'archive', 'released', 'missing', 'corrupt', 'wrong-id']
  const owners = [...sample, 'more-1', 'more-2', 'more-3', 'more-4']
  for (const id of owners) {
    await writeFile(join(cards, `${key(id)}-${cardId}.json`), JSON.stringify({ version: 2, id: cardId, sessionId: id, results: [{ seq: 1 }] }))
  }
  // A prior process claimed an individual check and exited before publishing its result.
  const today = new Date()
  const day = [today.getFullYear(), String(today.getMonth() + 1).padStart(2, '0'), String(today.getDate()).padStart(2, '0')].join('-')
  await mkdir(join(cards, `.daily-check-${day}`, key('interrupted')), { recursive: true })
  await writeFile(join(cards, `${key('interrupted')}-${cardId}.json`), JSON.stringify({ sessionId: 'interrupted' }))
  // A readable identity header suffices. The check never needs to parse the historical body.
  await writeFile(join(cards, `${key('released')}-${cardId}.json`), `{"sessionId":"released","results":${' '.repeat(2048)}[incomplete`)
  const orphan = `${key('unidentified')}-copy-${'a'.repeat(64)}.json`
  await writeFile(join(cards, orphan), 'preserved copy')
  const queried = []
  let inFlight = 0, peak = 0
  let forbiddenCalls = 0
  const forbidden = () => { forbiddenCalls++; assert.fail('The daily check must not list or open host sessions') }
  const registry = { archivedSessionIds: ['archive', 'no-plugin-material'], list: forbidden }
  const dailyPersistence = { list: forbidden, open: forbidden, async stat(id, { signal }) {
    assert.equal(signal.aborted, false)
    queried.push(id)
    peak = Math.max(peak, ++inFlight)
    await nextTick()
    inFlight--
    if (id === 'corrupt') throw new Error('host metadata damaged')
    if (id === 'missing') return undefined
    return { header: { id: id === 'wrong-id' ? 'different' : id }, revision: 'fixture' }
  } }
  const before = await readdir(cards)
  const first = mount(undefined, {}, { registry, dailyPersistence })
  mount(undefined, {}, { registry, dailyPersistence })
  const checks = async () => (await readdir(cards)).filter(name => name.includes('-daily-check-'))
  for (let attempt = 0; attempt < 30 && (await checks()).length < owners.length + 1; attempt++) await nextTick()
  assert.deepEqual(queried.sort(), owners.toSorted())
  assert(peak > 1 && peak <= 8, 'The host metadata calls must be batched')
  const records = new Map()
  for (const name of await checks()) records.set(name.slice(0, 64), JSON.parse(await readFile(join(cards, name), 'utf8')))
  assert.equal(records.size, owners.length + 1)
  assert.deepEqual(sample.map(id => records.get(key(id))?.status), ['active', 'released', 'released', 'uncertain', 'uncertain', 'uncertain'])
  assert.equal(records.get(key('archive')).archived, true)
  assert.equal(records.get(key('released')).archived, false)
  assert.equal(records.get(key('missing')).reason, 'not_found')
  assert.equal(records.get(key('unidentified')).reason, 'owner_unknown')
  first.unmount()
  const reopened = mount(undefined, {}, { registry, dailyPersistence })
  await nextTick()
  assert.equal(queried.length, owners.length, 'A new instance must respect the durable day claim')
  assert.equal(forbiddenCalls, 0)
  assert.deepEqual(ranges, [])
  assert.deepEqual((await readdir(cards)).filter(name => before.includes(name)), before)
  assert.equal(await readFile(join(cards, orphan), 'utf8'), 'preserved copy')
  const { storageRoute } = reopened
  let details
  await storageRoute.handler({ method: 'GET', url: `${storageRoute.path}?sessionId=fixture-session&detail=1` },
    { writeHead() {}, end(body) { details = JSON.parse(body) } })
  const currentPaths = [...before, ...await checks()].filter(name => name.startsWith(key('fixture-session')))
  const bytes = await Promise.all(currentPaths.map(async name => (await stat(join(cards, name))).size))
  assert.equal(details.current.metadataBytes, bytes.reduce((sum, size) => sum + size, 0))
})

test('daily check abandons in-flight results if the plugin storage directory was replaced', async t => {
  const { root, mount } = await fixture(t)
  const cards = join(root, 'cards')
  await mkdir(cards)
  const id = 'fixture-session'
  const key = createHash('sha256').update(id).digest('hex')
  const cardId = 'cs-file-11111111-1111-4111-8111-111111111111'
  const cardPath = `${key}-${cardId}.json`
  await writeFile(join(cards, cardPath), JSON.stringify({ sessionId: id }))
  const entered = Promise.withResolvers()
  const replacement = Promise.withResolvers()
  mount(undefined, {}, { dailyPersistence: { async stat() {
    entered.resolve()
    await replacement.promise
    return { header: { id } }
  } } })
  await entered.promise
  const oldCards = join(root, 'removed-cards')
  await rename(cards, oldCards)
  await mkdir(cards)
  replacement.resolve()
  await nextTick()
  assert.deepEqual(await readdir(cards), [])
  assert.equal((await readdir(oldCards)).filter(name => name.endsWith('.json')).join(), cardPath)
})

test('storage detail preserves unknown ownership and archive totals', async t => {
  const { root, mount } = await fixture(t)
  const registry = { archivedSessionIds: ['archived'], list: () => [{ sessionIds: ['fixture-session', 'archived'] }] }
  const current = mount(undefined, {}, { registry })
  const cards = join(root, 'cards')
  await mkdir(cards)
  const key = id => createHash('sha256').update(id).digest('hex')
  await writeFile(join(cards, `${key('fixture-session')}-copy-${'a'.repeat(64)}.json`), 'copy')
  await chmod(join(cards, `${key('fixture-session')}-copy-${'a'.repeat(64)}.json`), 0o400)
  await writeFile(join(cards, `${key('archived')}-copy-${'b'.repeat(64)}.json`), 'archive')
  await writeFile(join(cards, `${key('unknown')}-copy-${'c'.repeat(64)}.json`), 'unknown')
  const request = async () => {
    let body
    await current.storageRoute.handler({ method: 'GET', url: `${current.storageRoute.path}?sessionId=fixture-session&detail=1` }, { writeHead() {}, end(value) { body = JSON.parse(value) } })
    return body
  }
  assert.deepEqual(await request(), { totalBytes: 18, unarchivedBytes: 4, archivedBytes: 7, unclassifiedBytes: 7, current: { bytes: 4, conclusionBytes: 0, snapshotBytes: 0, copyBytes: 4, metadataBytes: 0 }, complete: false })
  registry.archivedSessionIds.push('fixture-session')
  const archived = await request()
  assert.equal(archived.totalBytes, 18)
  assert.equal(archived.archivedBytes, 11)
  assert.equal(archived.unarchivedBytes, 0)
})

test('storage detail classifies owned files and reports unavailable scope', async t => {
  const { root, mount } = await fixture(t)
  const registry = { archivedSessionIds: [], list: () => [{ sessionIds: ['fixture-session'] }] }
  const mounted = mount(undefined, {}, { registry })
  const request = async () => {
    let result
    await mounted.storageRoute.handler({ method: 'GET', url: `${mounted.storageRoute.path}?sessionId=fixture-session&detail=1` }, { writeHead() {}, end(body) { result = JSON.parse(body) } })
    return result
  }
  assert.equal((await request()).totalBytes, null)
  const cards = join(root, 'cards')
  const key = createHash('sha256').update('fixture-session').digest('hex')
  const observations = join(cards, `${key}-observations`)
  await mkdir(observations, { recursive: true })
  await writeFile(join(cards, `${key}-copy-${'a'.repeat(64)}.json`), 'snapshot')
  await writeFile(join(observations, 'conclusion-1.json'), 'done')
  await writeFile(join(observations, '1.json'), 'meta')
  await writeFile(join(cards, 'old.sqlite'), 'excluded')
  assert.deepEqual(await request(), { totalBytes: 16, unarchivedBytes: 16, archivedBytes: 0, unclassifiedBytes: 0, current: { bytes: 16, conclusionBytes: 4, snapshotBytes: 8, copyBytes: 0, metadataBytes: 4 }, complete: true })
  registry.list = () => { throw new Error('unavailable') }
  const unknown = await request()
  assert.equal(unknown.totalBytes, 16)
  assert.equal(unknown.unarchivedBytes, 16)
  assert.equal(unknown.unclassifiedBytes, 0)
  assert.equal(unknown.complete, true)
})

test('storage detail retains known totals with partial registry and damaged categories', async t => {
  const { root, mount } = await fixture(t)
  const registry = { archivedSessionIds: [], list: () => [] }
  const mounted = mount(undefined, {}, { registry })
  const cards = join(root, 'cards')
  const key = id => createHash('sha256').update(id).digest('hex')
  await mkdir(cards)
  const card = join(cards, `${key('fixture-session')}-cs-file-11111111-1111-4111-8111-111111111111.json`)
  await writeFile(card, 'broken')
  const request = async () => {
    let result
    await mounted.storageRoute.handler({ method: 'GET', url: `${mounted.storageRoute.path}?sessionId=fixture-session&detail=1` }, { writeHead() {}, end(body) { result = JSON.parse(body) } })
    return result
  }
  let result = await request()
  assert.equal(result.current.bytes, 6)
  assert.equal(result.current.metadataBytes, null)
  assert.equal(result.unarchivedBytes, 6)
  assert.equal(result.complete, false)
  Object.defineProperty(registry, 'archivedSessionIds', { configurable: true, get() { throw new Error('unavailable') } })
  result = await request()
  assert.equal(result.totalBytes, 6)
  assert.equal(result.unclassifiedBytes, 6)
  assert.equal(result.archivedBytes, null)
  assert.equal(result.unarchivedBytes, null)
  Object.defineProperty(registry, 'archivedSessionIds', { configurable: true, value: ['fixture-session'] })
  registry.list = () => { throw new Error('unavailable') }
  result = await request()
  assert.equal(result.archivedBytes, 6)
  assert.equal(result.unclassifiedBytes, 0)
  await unlink(card)
  await writeFile(join(cards, `${key('unknown')}-copy-${'b'.repeat(64)}.json`), '')
  result = await request()
  assert.equal(result.unclassifiedBytes, 0)
  assert.equal(result.complete, false)
})

test('cross-category hard links preserve current bytes', async t => {
  const { root, mount } = await fixture(t)
  const registry = { archivedSessionIds: [], list: () => [] }
  const mounted = mount(undefined, {}, { registry })
  const key = createHash('sha256').update('fixture-session').digest('hex')
  const cards = join(root, 'cards')
  const observations = join(cards, `${key}-observations`)
  await mkdir(observations, { recursive: true })
  const copy = join(cards, `${key}-copy-${'a'.repeat(64)}.json`)
  await writeFile(copy, 'shared')
  await link(copy, join(observations, 'conclusion-1.json'))
  let result
  await mounted.storageRoute.handler({ method: 'GET', url: `${mounted.storageRoute.path}?sessionId=fixture-session&detail=1` }, { writeHead() {}, end(body) { result = JSON.parse(body) } })
  assert.equal(result.current.bytes, 6)
  assert.equal(result.current.snapshotBytes, null)
  assert.equal(result.complete, false)
})

test('read-only copy referenced by a card remains a necessary snapshot', async t => {
  const { root, mount } = await fixture(t)
  const registry = { archivedSessionIds: [], list: () => [{ sessionIds: ['fixture-session'] }] }
  const mounted = mount(undefined, {}, { registry })
  const cards = join(root, 'cards')
  const key = createHash('sha256').update('fixture-session').digest('hex')
  const digest = 'a'.repeat(64)
  await mkdir(cards)
  const copy = join(cards, `${key}-copy-${digest}.json`)
  await writeFile(copy, 'saved')
  await chmod(copy, 0o400)
  await writeFile(join(cards, `${key}-cs-file-11111111-1111-4111-8111-111111111111.json`), JSON.stringify({ sessionId: 'fixture-session', results: [{ copy: true, digest }] }))
  let result
  await mounted.storageRoute.handler({ method: 'GET', url: `${mounted.storageRoute.path}?sessionId=fixture-session&detail=1` }, { writeHead() {}, end(body) { result = JSON.parse(body) } })
  assert.equal(result.current.snapshotBytes, 5)
  assert.equal(result.current.copyBytes, 0)
  assert.equal(result.complete, true)
})

test('unverified hard links are excluded with an incomplete storage report', async t => {
  const { root, mount } = await fixture(t)
  const mounted = mount(undefined, {}, { registry: { archivedSessionIds: [], list: () => [] } })
  const cards = join(root, 'cards')
  const key = createHash('sha256').update(mounted.session.id).digest('hex')
  await mkdir(cards)
  await writeFile(join(cards, `${key}-copy-${'a'.repeat(64)}.json`), 'own')
  const external = join(root, 'old.sqlite')
  await writeFile(external, 'excluded')
  await link(external, join(cards, `${key}-copy-${'b'.repeat(64)}.json`))
  let result
  await mounted.storageRoute.handler({ method: 'GET', url: `${mounted.storageRoute.path}?sessionId=${mounted.session.id}&detail=1` }, { writeHead() {}, end(body) { result = JSON.parse(body) } })
  assert.equal(result.totalBytes, 3)
  assert.equal(result.current.bytes, 3)
  assert.equal(result.complete, false)
})

test('session storage counts owned logical files across mutations and reopen without reading messages', async t => {
  const { root, mount } = await fixture(t)
  const current = mount()
  const route = current.storageRoute
  assert.equal(route.auth, 'required')
  async function request(target, id = current.session.id, method = 'GET', refresh = false) {
    let status, payload
    const params = new URLSearchParams({ sessionId: id })
    if (refresh) params.set('refresh', '1')
    await target.handler({ method, url: `${target.path}?${params}` }, {
      writeHead(code, headers) { status = code; assert.equal(headers['Cache-Control'], 'no-store') },
      end(body) { payload = JSON.parse(body) },
    })
    return [status, payload]
  }
  const readUsage = async (target = route, refresh = false) => (await request(target, current.session.id, 'GET', refresh))[1].bytes
  const expectUsage = async expected => {
    const limit = Date.now() + 3000
    let actual
    do {
      actual = await readUsage()
      if (actual === expected) return
      await delay(30)
    } while (Date.now() < limit)
    assert.equal(actual, expected)
  }
  const cards = join(root, 'cards')
  const key = createHash('sha256').update(current.session.id).digest('hex')
  const observations = join(cards, `${key}-observations`)
  const card = join(cards, `${key}-cs-file-11111111-1111-4111-8111-111111111111.json`)
  const copy = join(cards, `${key}-copy-${'a'.repeat(64)}.json`)
  const external = join(root, 'old.sqlite')
  const refsBefore = [...current.session.messages]
  assert.equal(await readUsage(), null)
  await mkdir(cards)
  assert.equal(await readUsage(), 0)
  assert.equal((await request(route, 'unloaded-session'))[1].bytes, null)
  assert.equal((await request(route, current.session.id, 'POST'))[0], 405)
  await mkdir(observations, { recursive: true })
  await writeFile(card, '🌱')
  await writeFile(copy, 'abc')
  await writeFile(join(observations, `directory-${'f'.repeat(64)}.json`), 'dir')
  await writeFile(join(observations, 'conclusion-4.json'), 'done')
  await writeFile(join(observations, 'merge-11111111-1111-4111-8111-111111111111.json'), 'merge')
  await writeFile(join(cards, 'official.json'), 'excluded')
  await writeFile(join(cards, `${'b'.repeat(64)}-copy-${'a'.repeat(64)}.json`), 'excluded')
  await writeFile(external, 'excluded')
  await symlink(external, join(cards, `${key}-copy-${'c'.repeat(64)}.json`))
  await expectUsage(19)
  const alias = join(cards, `${key}-copy-${'d'.repeat(64)}.json`)
  const independent = join(cards, `${key}-copy-${'e'.repeat(64)}.json`)
  await link(copy, alias)
  await link(external, join(cards, `${key}-copy-${'f'.repeat(64)}.json`))
  await writeFile(independent, 'abc')
  await expectUsage(22)
  await unlink(alias)
  await unlink(independent)
  const index = join(observations, `source-${'f'.repeat(64)}`)
  await mkdir(index)
  await writeFile(join(index, '4.json'), '4')
  await writeFile(join(observations, 'cs-file-11111111-1111-4111-8111-111111111111-submit-0.json'), 'receipt')
  await expectUsage(27)
  await writeFile(copy, 'ABCDEF')
  await expectUsage(30)
  await unlink(card)
  await expectUsage(26)
  await writeFile(card, '恢复')
  assert.equal(await readUsage(mount().storageRoute, true), 32)
  const historyOnly = mount(undefined, {}, { id: 'other-session', storedId: current.session.id })
  assert.equal((await request(historyOnly.storageRoute))[1].bytes, 32)
  const originalStat = fs.lstatSync
  let childStats = 0
  try {
    fs.lstatSync = (path, ...args) => {
      if (typeof path === 'string' && path.startsWith(cards + '/')) childStats++
      return originalStat(path, ...args)
    }
    syncBuiltinESMExports()
    assert.equal((await request(historyOnly.storageRoute))[1].bytes, 32)
    assert.equal(childStats, 0, 'unchanged usage must not stat individual session files')
  } finally {
    fs.lstatSync = originalStat
    syncBuiltinESMExports()
  }
  assert.deepEqual(current.session.messages, refsBefore)
  await rm(observations, { recursive: true })
  await expectUsage(12)
  await symlink(root, observations)
  await expectUsage(null)
  await rm(cards, { recursive: true })
  assert.equal(await readUsage(mount().storageRoute), null)
})

const displayed = [
  { type: 'text', text: `first block\r\n${'visible text '.repeat(80)}🌱  \r\n` },
  { type: 'text', text: '第二块   \n' },
]

async function fixture(t, { projected = false, multiple = false, flushed = true, shortFirst = false, text, blocks, named = false, chinese = false, emptyBlock = false, advancedTools } = {}) {
  const root = await mkdtemp(join(import.meta.dirname, '.acceptance-session-files-fixture-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let databaseResolutions = 0
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (['node:sqlite', 'sqlite-vec'].includes(specifier)) {
      databaseResolutions++
      throw new Error('Plugin databases unavailable')
    }
    return next(specifier, context)
  } })
  t.after(() => { hooks.deregister(); assert.equal(databaseResolutions, 0) })
  const { apply } = await import('../index.js')
  const options = { ...config, evidenceDir: join(root, 'cards'), snapshotPath: join(root, 'old.sqlite'), ...(advancedTools !== undefined ? { advancedTools } : {}) }
  const ranges = []
  const content = emptyBlock ? [...displayed, { type: 'text', text: '' }] : displayed
  const result = { role: 'tool', source: { callId: 'fixture-call' }, content: blocks ?? (text !== undefined ? [{ type: 'text', text }] : shortFirst ? [{ type: 'text', text: 'short' }] : content), isError: false }
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: {
      role: 'assistant', content: [{ type: 'tool-call', id: 'fixture-call', name: 'fixture' }],
    } } },
    { seq: 3, type: 'tool/result', surfaceOp: 'append', data: { turn: 1, step: 1, message: result } },
    { seq: 4, type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 2,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Complete.' }] },
      stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }],
    } },
  ]
  if (multiple) {
    const resultCount = typeof multiple === 'number' ? multiple : 2
    const reply = events.pop()
    reply.seq += resultCount - 1
    for (let part = 2; part <= resultCount; part++) {
      const id = `fixture-call-${part}`
      events[1].data.message.content.push({ type: 'tool-call', id, name: 'fixture', arguments: '{"title":"inferred name"}' })
      events.push({ ...events[2], seq: part + 2, data: { ...events[2].data, message: {
        ...result, source: { callId: id }, content: [{ type: 'text', text: 'second result '.repeat(80) }],
      } } })
    }
    events.push(reply)
  }
  if (named) {
    for (const call of events[1].data.message.content) {
      call.name = 'read'
      call.arguments = JSON.stringify({ file_path: join(root, chinese ? '中文资料.txt' : 'observed.txt') })
    }
  }
  function mount(previous, overrides = {}, { id = 'fixture-session', offset = 0, storedId, registry, dailyPersistence, estimateMessage } = {}) {
    const listeners = new Map()
    const listenerOptions = new Map()
    const tools = new Map()
    const warnings = []
    const mountedEvents = events.map(event => ({ ...event, seq: event.seq + offset }))
    const receipts = previous?.receipts ?? new Map()
    const session = {
      id,
      receipts,
      navigationEvents: previous?.navigationEvents,
      seq: previous?.seq ?? 0,
      surface: previous ? structuredClone(previous.surface) : { contentGeneration: 0, replaceGeneration: 0, nodes: [] },
      messages: previous ? structuredClone(previous.messages) : [],
      requestContext() { return { provider: 'fixture', model: 'fixture', contextWindow: 32_768 } },
      requestHeader() { return { config: { provider: 'fixture', model: 'fixture', maxTokens: 1024 } } },
      deriveMessages() { return this.messages },
      async readEvents(start, end) {
        ranges.push([start, end])
        assert.equal(end, start + 1, 'History reads must address only the original result event')
        if (receipts.has(start)) return [receipts.get(start)]
        if (this.navigationEvents?.has(start)) return [this.navigationEvents.get(start)]
        if (start >= this.seq) return []
        const event = mountedEvents.find(event => event.seq === start && event.type === 'tool/result')
        assert(event)
        if (this.sourceDenied) throw Object.assign(new Error('Revoked access'), { code: 'EACCES' })
        if (this.missingSource) return []
        if (!projected) return [event]
        return [{ ...event, data: { ...event.data, message: { ...result,
          content: [{ type: 'text', text: 'This text was never part of the host display.' }],
        } } }]
      },
      replacements: [],
      deriveEventMessage: event => event.data.message,
      append(batch, data, intent) {
        if (batch === 'user/message') {
          assert.equal(intent.surfaceOp, 'append')
          this.messages.push(data)
          const event = { type: batch, data, ...intent, seq: this.seq++ }
          listeners.get('session/event')(this, event)
          return event
        }
        const published = batch.map(([type, data, options], index) => ({ type, data, ...options, seq: this.seq + index }))
        for (const { type, data, surfaceOp, sourceEventSeqs, seq } of published) {
          if (type !== 'tool/result') continue
          receipts.set(seq, { seq, type, data, surfaceOp, sourceEventSeqs })
          const [source] = sourceEventSeqs
          assert.deepEqual(surfaceOp, { op: 'replace', startSeq: source, endSeq: source })
          const position = this.surface.nodes.indexOf(source)
          assert(position >= 0)
          this.surface.nodes[position] = seq
          this.replacements.push(data.message)
        }
        this.seq += batch.length
        this.surface.contentGeneration++
        this.surface.replaceGeneration++
        return published
      },
    }
    const routes = new Map()
    const disposers = []
    const ctx = {
      effect(fn) { fn() },
      get(name) { return name === 'workspaceRegistry' ? registry : name === 'sessionPersistence' && (dailyPersistence ?? { stat: async id => id === storedId ? { id } : undefined }) },
      inject(services, callback) {
        if (services.includes('sessionPersistence') && !dailyPersistence) return
        callback({
          effect(fn) { disposers.push(fn()) },
          webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
          sessionPersistence: dailyPersistence,
        })
      },
      logger: { warn(...args) { warnings.push(args) } },
      on(name, listener, opts) { listeners.set(name, listener); listenerOptions.set(name, opts) },
      tools: { register(tool) { tools.set(tool.name, tool) } },
      sessions: { get: queryId => !dailyPersistence || queryId === session.id ? session : undefined, flush: async () => session.flush ? session.flush() : flushed },
      tokenMeter: { measure: () => ({ totalTokens: 2048 }), estimateMessage: estimateMessage ?? (message => JSON.stringify(message.content).length) },
    }
    apply(ctx, { ...options, ...(named ? { finalAnswerTools: ['read'], finalAnswerRetain: { read: [] } } : {}), ...overrides })
    const unmount = () => { for (const dispose of disposers.splice(0)) dispose() }
    t.after(unmount)
    listeners.get('session/created')?.(session)
    const agent = { session, inbox: { nextStep: [], nextTurn: [] } }
    const controller = new AbortController()
    const { signal } = controller
    return {
      session, tools, listeners, listenerOptions, warnings, unmount, storageRoute: routes.get('/api/context-staging/session-storage'),
      settingsRoute: routes.get('/api/context-staging/settings'), stop: () => controller.abort(),
      stats() {
        const route = routes.get('/api/context-staging/stats')
        let payload
        route.handler({ method: 'GET', url: `${route.path}?${new URLSearchParams({ sessionId: id })}` }, {
          writeHead(status) { assert.equal(status, 200) },
          end(body) { payload = JSON.parse(body).stats },
        })
        return payload
      },
      async enter(messages = [], kind = 'enter', boundary = {}) {
        const next = async () => ({ kind, messages })
        return (listeners.get('agent/pre-step') ?? ((_payload, proceed) => proceed()))({ agent, signal, ...boundary }, next)
      },
      async browseStep(step, args, { error, interrupted, close = true, start = step === 1, callId = `browse-${step}` } = {}) {
        const turn = 2
        const liveResults = session.navigationEvents ??= new Map()
        const record = (type, data, surfaceOp) => {
          const event = { type, data: { turn, step, ...data }, seq: session.seq++, surfaceOp }
          if (surfaceOp) {
            session.surface.nodes.push(event.seq)
            session.surface.contentGeneration++
            session.messages.push(data.message)
          }
          if (type === 'tool/result') liveResults.set(event.seq, event)
          listeners.get('session/event')(session, event)
          return event
        }
        if (start) record('turn/start', {})
        const call = () => ({ type: 'tool-call', id: callId, name: 'context_staging_browse', arguments: JSON.stringify(args) })
        record('assistant/message', { message: { role: 'assistant', content: [
          { type: 'text', text: 'Preserve this comparison constraint and open question.' }, call(),
        ] } }, 'append')
        const tool = tools.get('context_staging_browse')
        const page = error ? undefined : await tool.execute(args, { agent, signal, callId })
        const content = page ? tool.output.render(args, page) : [{ type: 'text', text: error }]
        record('tool/result', { interrupted, message: { role: 'tool', source: { callId }, content, isError: Boolean(error) } }, 'append')
        if (close) record('step/end', {})
        return page
      },
      admit(messages) {
        session.messages.push(...messages)
        for (const data of messages) listeners.get('session/event')(session, { seq: session.seq++, type: 'user/message', data, surfaceOp: 'append' })
      },
      compact(messages) {
        const emit = type => listeners.get('session/event')(session, { seq: session.seq++, type, data: { compactionId: 'fixture-compaction' } })
        emit('compaction/start')
        session.messages = messages
        session.surface.contentGeneration++
        session.surface.replaceGeneration++
        emit('compaction/end')
      },
      async onRequestError(code, next) {
        const handler = listeners.get('agent/request-error') ?? ((_payload, proceed) => proceed())
        return handler({ agent, signal, failure: { code } }, next)
      },
      async publish({ delivered = true, beforeReply } = {}) {
        for (const event of mountedEvents) {
          if (event === mountedEvents.at(-1)) {
            await this.enter([], 'enter', { turn: 1, step: 2 })
            const messages = mountedEvents.filter(item => item.type === 'tool/result').map(item => item.data.message)
            const sent = typeof delivered === 'function' ? delivered(messages) : delivered ? messages : []
            await listeners.get('llm/stream')({ sessionId: session.id, signal, messages: sent }, () => ({}))
            await beforeReply?.(session, (type, data, surfaceOp) => listeners.get('session/event')(session, { type, data, surfaceOp, seq: session.seq++ }))
          }
          session.seq = event.seq + 1
          if (event.surfaceOp) { session.surface.nodes.push(event.seq); session.surface.contentGeneration++ }
          listeners.get('session/event')(session, event)
        }
        await listeners.get('agent/turn-stopping')({ agent, signal, turn: 1 })
        return session.replacements[0]?.content[0].text.match(/context_staging_read (cs-file-[a-f0-9-]+) \d+\/\d+/)?.[1]
      },
      read(input) {
        const args = typeof input === 'string' ? { id: input, part: 1 } : input
        return tools.get('context_staging_read').execute(args, { agent, signal })
      },
      async readTurn(input, { delivered = true, outcome = 'completed', interrupted = false, steering = false, sibling = false, failure = {} } = {}) {
        const live = session.navigationEvents ??= new Map()
        let step = 1
        const emit = (type, data, surfaceOp) => {
          const event = { seq: session.seq++, type, data: { turn: 2, step, ...data }, surfaceOp }
          live.set(event.seq, event)
          if (surfaceOp) {
            session.surface.nodes.push(event.seq)
            session.surface.contentGeneration++
            session.messages.push(data.message)
          }
          listeners.get('session/event')(session, event)
          return event
        }
        emit('turn/start', {})
        emit('step/start', {})
        await this.enter([], 'enter', { turn: 2, step })
        const fail = () => emit('tool/result', { ...failure.data, message: { id: 'sibling', role: 'tool', source: { callId: 'sibling' }, content: [{ type: 'text', text: 'failed' }], isError: true, ...failure.message } }, 'append')
        const separateFailure = () => {
          emit('assistant/message', { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'sibling', name: failure.name ?? 'fixture', arguments: '{}' }] } }, 'append')
          if (!failure.missing) fail()
          if (failure.duplicate) fail()
          emit('step/end', {})
          step++
          emit('step/start', {})
        }
        if (sibling === 'before') separateFailure()
        const callId = 'historical-call'
        emit('assistant/message', { message: { role: 'assistant', content: [
          { type: 'text', text: 'Explain the source before comparison.' },
          { type: 'tool-call', id: callId, name: 'context_staging_read', arguments: JSON.stringify(input) },
          ...(sibling === 'parallel' ? [{ type: 'tool-call', id: 'sibling', name: 'fixture', arguments: '{}' }] : []),
        ] } }, 'append')
        if (sibling === 'parallel') fail()
        const content = await tools.get('context_staging_read').execute(input, { agent, signal, callId })
        const result = emit('tool/result', { interrupted, message: { id: callId, role: 'tool', source: { callId }, content, isError: false } }, 'append')
        emit('step/end', {})
        step++
        emit('step/start', {})
        listeners.get('llm/stream')?.({ sessionId: session.id, signal, messages: delivered ? session.messages : [] }, () => ({}))
        if (sibling === 'after') separateFailure()
        emit('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'New conclusion.' }] },
          stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }],
        }, 'append')
        emit('step/end', {})
        await listeners.get('agent/turn-stopping')({ agent, signal, turn: 2 })
        if (steering) emit('agent/inbox/spliced', { inserted: [{ id: 'new-user-request' }] })
        emit('turn/end', { reason: { kind: outcome } })
        return result
      },
      investigation() {
        const owner = this
        const turn = 2
        let step = 1
        const events = session.navigationEvents ??= new Map()
        const send = async (type, data = {}, surfaceOp) => {
          const event = { seq: session.seq++, type, data: { turn, step, ...data }, surfaceOp }
          events.set(event.seq, event)
          if (surfaceOp) {
            const message = type === 'user/message' ? data : data.message
            session.surface.nodes.push(event.seq)
            session.surface.contentGeneration++
            session.messages.push(message)
          }
          await listeners.get('session/event')(session, event)
          return event.seq
        }
        const toolStep = async (calls, { delivered = true } = {}) => {
          await send('step/start')
          await listeners.get('llm/stream')({ sessionId: session.id, signal, messages: delivered ? session.messages : [] }, () => ({}))
          const batch = calls.map(([name, args], index) => ({ type: 'tool-call', id: `investigation-${step}-${index}`, name: `context_staging_${name}`, arguments: JSON.stringify(args) }))
          await send('assistant/message', { message: { role: 'assistant', content: batch } }, 'append')
          const outputs = await Promise.all(batch.map(async ({ id, name }, index) => {
          const tool = tools.get(name)
          if (name === 'context_staging_fixture') return { id, result: 'Further investigation.', content: [{ type: 'text', text: 'Further investigation.' }] }
          assert(tool, `${name} must be available in file mode`)
            const args = calls[index][1]
            const result = await tool.execute(args, { agent, signal, callId: id, rootCallId: id })
            return { id, result, content: tool.output.render(args, result) }
          }))
          for (const { id, content } of outputs) await send('tool/result', {
            message: { id, role: 'tool', source: { callId: id }, content, isError: false },
          }, 'append')
          await send('step/end')
          step++
          return outputs.map(({ result }) => result)
        }
        return {
          async start({ runtimeContext = false } = {}) {
            const requirement = await send('user/message', { role: 'user', source: { kind: 'user' },
              content: [{ type: 'text', text: 'Compare earlier observations.' }],
            }, 'append')
            await send('turn/start')
            if (runtimeContext) await this.addRuntimeContext()
            await owner.enter([], 'enter', { turn, step })
            return requirement
          },
          addRuntimeContext() {
            return send('user/message', { role: 'user', source: { kind: 'runtime-context' },
              content: [{ type: 'text', text: 'Runtime reminder.' }],
            }, 'append')
          },
          toolStep,
          async steer() {
            const message = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Start a different investigation.' }] }
            await send('agent/inbox/spliced', { inserted: [message] })
            return send('user/message', message, 'append')
          },
          async incomplete(reason) {
            await send('step/start')
            await send('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Partial finding.' }] },
              stream: [{ chunk: { type: 'finish', reason: { kind: reason } } }],
            }, 'append')
            await send('step/end')
            step++
          },
          async requestError() {
            await listeners.get('agent/request-error')({ agent, signal, failure: { code: 'TEST_FAILURE' } }, () => ({}))
          },
          async finish(text, { outcome = 'completed', steering = false } = {}) {
            await send('step/start')
            await listeners.get('llm/stream')({ sessionId: session.id, signal, messages: session.messages }, () => ({}))
            const answer = await send('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text }] },
              stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }],
            }, 'append')
            await send('step/end')
            await listeners.get('agent/turn-stopping')({ agent, signal, turn })
            if (steering) await send('agent/inbox/spliced', { inserted: [{ id: 'new-user-request', role: 'user' }] })
            await send('turn/end', { reason: { kind: outcome } })
            return answer
          },
        }
      },
      async readBatch(calls, queued = []) {
        agent.inbox.nextStep = queued
        const step = 3
        const emit = (type, data) => listeners.get('session/event')(session, {
          seq: session.seq++, type, data: { turn: 2, step, ...data }, surfaceOp: 'append',
        })
        emit('assistant/message', { message: { role: 'assistant', content: calls.map(({ args, name }, index) => ({
          type: 'tool-call', id: `batch-${index}`, name: name ?? 'context_staging_read', arguments: JSON.stringify(args),
        })) } })
        const outputs = []
        for (const [index, { args, content, prompts }] of calls.entries()) {
          const callId = `batch-${index}`
          const output = content ?? await tools.get('context_staging_read').execute(args, { agent, signal, callId })
          listeners.get('tools/result')?.({ agent, callId }, { additionalContexts: prompts })
          const message = { role: 'tool', source: { callId }, content: output }
          session.messages.push(message)
          emit('tool/result', { message })
          outputs.push(output)
        }
        emit('step/end', {})
        agent.inbox.nextStep = []
        return outputs
      },
      meter: ctx.tokenMeter,
      browse(input = {}) {
        return tools.get('context_staging_browse').execute(input, { agent, signal })
      },
      retry(id) {
        return tools.get('context_staging_retry').execute({ id }, { agent, signal })
      },
    }
  }
  return { mount, ranges, root }
}

test('publishes only selected delivered leaf ranges after completion and keeps one final answer', async t => {
  const { mount, ranges, root: workspace } = await fixture(t, { multiple: true, named: true, advancedTools: true })
  const owner = mount(undefined, { finalAnswerBatch: true })
  const id = await owner.publish()
  assert(id)
  const investigation = owner.investigation()
  const requirement = await investigation.start({ runtimeContext: true })
  const source = join(workspace, 'observed.txt')
  const [lookup] = await investigation.toolStep([['read', { source }]])
  assert.equal(JSON.parse(lookup[0].text).candidates.length, 2)
  const [entry] = await investigation.toolStep([['browse', {}]])
  const [page] = await investigation.toolStep([['browse', { snapshot: entry.snapshot, parent: 'recent' }]])
  const selected = page.entries.find(item => item.part === 1)
  const excluded = page.entries.find(item => item.part === 2)
  const selection = { block: 1, startLine: 1, endLine: 1 }
  await investigation.toolStep([
    ['read', { id, part: 1, selection, retain: true }],
    ['read', { id, part: 2 }],
  ])
  const { observation, version } = selected
  const citations = [{ id, part: 1, observation, version, selection }]
  const openItems = ['Check the effective date independently.']
  const [receipt] = await investigation.toolStep([['phase', { action: 'record', citations, openItems }]])
  assert.equal(receipt.status, 'registered')
  await investigation.addRuntimeContext()
  assert(!owner.browse().entries.some(item => item.path === 'conclusions'))
  const text = `Final finding. Excluded observation ${excluded.observation}.`
  const answer = await investigation.finish(text)
  assert.equal(owner.session.messages.filter(message => message.content.some(block => block.text === text)).length, 1)
  const before = ranges.length
  const reopened = mount(owner.session)
  const root = reopened.browse()
  assert(root.entries.some(item => item.path === 'conclusions'))
  const conclusions = reopened.browse({ snapshot: root.snapshot, parent: 'conclusions' })
  assert.equal(conclusions.entries.length, 1)
  assert.equal(ranges.length, before, 'Browsing conclusions must not read host history')
  const [conclusion] = conclusions.entries
  assert.equal(conclusion.requirement, requirement)
  assert.equal(conclusion.answer.seq, answer)
  assert.deepEqual(conclusion.openItems, openItems)
  assert.equal(conclusion.citations.length, 1)
  assert.equal(conclusion.citations[0].observation, observation)
  assert.deepEqual(conclusion.citations[0].selection, selection)
  assert.deepEqual(conclusion.trace[0].lookup, { source })
  assert.equal(conclusion.entry, conclusion.trace[0].seq)
  assert.equal(conclusion.trace[0].delivery, 'served')
  assert(conclusion.trace.some(item => item.origin?.observation === excluded.observation))
  assert(!JSON.stringify(conclusion).includes(text))
  const evidence = await reopened.read({ id, part: 1, selection })
  assert.equal(JSON.parse(evidence[0].text).pieces[0].text, 'first block\r\n')
})

test('file corrections require a prior same-session conclusion, delivered evidence and normal completion', async t => {
  const { mount, ranges } = await fixture(t, { advancedTools: true })
  const owner = mount()
  const id = await owner.publish()
  const [leaf] = owner.browse({ snapshot: owner.browse().snapshot, parent: 'recent' }).entries
  const selection = { block: 1, startLine: 1, endLine: 1 }
  const citations = [{ id, part: 1, observation: leaf.observation, version: leaf.version, selection }]
  const read = ['read', { id, part: 1, selection }]
  const record = correction => ['phase', { action: 'record', citations, correction }]
  const cards = studio => studio.browse({ snapshot: studio.browse().snapshot, parent: 'conclusions' }).entries

  const prior = owner.investigation()
  await prior.start()
  await prior.toolStep([read])
  await prior.toolStep([record()])
  const oldAnswer = await prior.finish('Original finding.')
  const [oldCard] = cards(owner)
  const correction = { corrects: oldCard.id, change: 'The historical display clarifies the finding.' }
  const foreignKey = createHash('sha256').update('different-session').digest('hex')
  const cases = [
    { label: 'cross-session target', correction: { ...correction, corrects: `conclusion-${oldAnswer}-${foreignKey}` } },
    { label: 'missing target', correction: { ...correction, corrects: oldCard.id.replace(`-${oldAnswer}-`, '-0-') } },
    { label: 'missing explanation', correction: { ...correction, change: '  ' } },
    { label: 'undelivered range', delivered: false },
    { label: 'cancelled turn', outcome: 'cancelled' },
    { label: 'output limit', incomplete: true },
    { label: 'continued investigation', continued: true },
    { label: 'original answer unavailable', missing: true },
  ]
  for (const options of cases) {
    const update = owner.investigation()
    await update.start()
    await update.toolStep([read])
    const outcome = await update.toolStep([record(options.correction ?? correction)], { delivered: options.delivered })
    assert.equal(outcome[0].status, options.correction || options.delivered === false ? 'skipped' : 'registered', options.label)
    assert.deepEqual(cards(owner), [oldCard], options.label)
    if (options.incomplete) await update.incomplete('max-tokens')
    if (options.continued) await update.toolStep([read])
    const readEvents = owner.session.readEvents
    if (options.missing) owner.session.readEvents = function (start, end) {
      return start === oldAnswer ? [] : readEvents.call(this, start, end)
    }
    await update.finish(options.label, { outcome: options.outcome })
    owner.session.readEvents = readEvents
    assert.deepEqual(cards(owner), [oldCard], options.label)
  }

  const update = owner.investigation()
  const requirement = await update.start()
  await update.toolStep([read])
  assert.deepEqual(await update.toolStep([record(correction)]), [{ status: 'registered' }])
  assert.deepEqual(cards(owner), [oldCard])
  const newAnswer = await update.finish('Updated finding.')
  const before = ranges.length
  const [newCard, unchanged] = cards(mount(owner.session))
  assert.equal(ranges.length, before)
  assert.deepEqual(unchanged, oldCard)
  assert.deepEqual(newCard.correction, correction)
  assert.deepEqual(newCard.citations, citations)
  assert.equal(newCard.requirement, requirement)
  assert.equal(newCard.answer.seq, newAnswer)
  assert(oldAnswer < requirement)
})

test('file merges preserve nested conclusions and their exact evidence', async t => {
  const { mount, root: workspace } = await fixture(t, { advancedTools: true })
  const owner = mount()
  const id = await owner.publish()
  const root = owner.browse()
  const [leaf] = owner.browse({ snapshot: root.snapshot, parent: 'recent' }).entries
  const answers = []
  for (let i = 0; i < 3; i++) {
    const investigation = owner.investigation()
    await investigation.start()
    await investigation.toolStep([['read', { id, part: 1 }]])
    await investigation.toolStep([['phase', { action: 'record', citations: [{ id, part: 1, observation: leaf.observation, version: leaf.version }], openItems: [`open ${i}`] }]])
    answers.push(await investigation.finish(`Answer ${i}`))
  }
  const merge = owner.tools.get('context_staging_merge')
  assert(merge)
  const exec = { agent: { session: owner.session, inbox: { nextStep: [], nextTurn: [] } }, signal: new AbortController().signal }
  const key = createHash('sha256').update(owner.session.id).digest('hex')
  const conclusionId = seq => `conclusion-${seq}-${key}`
  const childIds = answers.slice(0, 2).map(conclusionId)
  const first = await merge.execute({ action: 'submit', childIds, conclusion: 'First grouping' }, exec)
  assert.deepEqual(Object.keys(first).sort(), ['childCount', 'id'])
  assert.equal(first.childCount, 2)
  const second = await merge.execute({ action: 'submit', childIds: [first.id, conclusionId(answers[2])], conclusion: 'Outer grouping' }, exec)
  const reopened = mount(owner.session)
  const directory = reopened.browse()
  const routes = join(workspace, 'cards', `${key}-observations`)
  const currentSnapshot = JSON.parse(await readFile(join(routes, `directory-${directory.snapshot}.json`), 'utf8'))
  const legacy = { ...currentSnapshot, conclusions: currentSnapshot.conclusions.map(({ id, ...card }) => card) }
  delete legacy.merges
  const legacyId = createHash('sha256').update(JSON.stringify(legacy)).digest('hex')
  await writeFile(join(routes, `directory-${legacyId}.json`), JSON.stringify(legacy))
  const oldPage = reopened.browse({ snapshot: legacyId, parent: 'conclusions', limit: 1 })
  assert.deepEqual(oldPage.entries[0], legacy.conclusions[0])
  assert(oldPage.next)
  assert.deepEqual(reopened.browse(oldPage.next).entries[0], legacy.conclusions[1])
  const children = reopened.browse({ snapshot: directory.snapshot, parent: `merges/${second.id}`, limit: 1 })
  assert.equal(children.entries[0].id, first.id)
  assert.equal(children.entries[0].childCount, 2)
  assert.equal(children.entries[0].children, undefined)
  assert(children.next)
  assert.equal(reopened.browse(children.next).entries[0].id, conclusionId(answers[2]))
  const nested = reopened.browse({ snapshot: directory.snapshot, parent: `merges/${first.id}` })
  assert.deepEqual(nested.entries.map(card => card.openItemCount), [1, 1])
  assert.deepEqual(await reopened.read({ id, part: 1 }), displayed)
  await assert.rejects(() => merge.execute({ action: 'submit', childIds: [first.id, first.id], conclusion: 'duplicate' }, exec), /distinct|duplicate/i)
  await assert.rejects(() => merge.execute({ action: 'submit', childIds: [first.id, conclusionId(999999)], conclusion: 'missing' }, exec), /missing|unavailable|not found/i)
  const foreign = mount(undefined, {}, { id: 'foreign-session' })
  await assert.rejects(() => foreign.tools.get('context_staging_merge').execute({ action: 'submit', childIds, conclusion: 'foreign' }, { agent: { session: foreign.session }, signal: exec.signal }), /invalid|missing|unavailable/i)
  const foreignId = await foreign.publish()
  const foreignRoot = foreign.browse()
  const [foreignLeaf] = foreign.browse({ snapshot: foreignRoot.snapshot, parent: 'recent' }).entries
  const foreignInvestigation = foreign.investigation()
  await foreignInvestigation.start()
  await foreignInvestigation.toolStep([['read', { id: foreignId, part: 1 }]])
  await foreignInvestigation.toolStep([['phase', { action: 'record', citations: [{ id: foreignId, part: 1, observation: foreignLeaf.observation, version: foreignLeaf.version }] }]])
  const foreignAnswer = await foreignInvestigation.finish('Foreign answer')
  assert.equal(foreignAnswer, answers[0])
  const foreignDirectory = foreign.browse()
  const [foreignConclusion] = foreign.browse({ snapshot: foreignDirectory.snapshot, parent: 'conclusions' }).entries
  await assert.rejects(() => merge.execute({ action: 'submit', childIds: [foreignConclusion.id, childIds[1]], conclusion: 'foreign collision' }, exec), /invalid/i)
  const disabled = mount(owner.session, { enabled: false })
  await assert.rejects(() => disabled.tools.get('context_staging_merge').execute({ action: 'submit', childIds, conclusion: 'disabled' }, { agent: { session: disabled.session }, signal: exec.signal }), /enabled|stable/i)
  const file = join(routes, `${first.id}.json`)
  const outerFile = join(routes, `${second.id}.json`)
  const outer = JSON.parse(await readFile(outerFile, 'utf8'))
  const outerChildren = outer.card.children
  outer.card.children = [first.id, childIds[0]]
  await writeFile(outerFile, JSON.stringify(outer))
  const duplicateRoot = reopened.browse()
  assert.equal(duplicateRoot.missingRecords, 1)
  const duplicateList = reopened.browse({ snapshot: duplicateRoot.snapshot, parent: 'merges' })
  assert(!duplicateList.entries.some(entry => entry.id === second.id))
  assert(duplicateList.entries.some(entry => entry.id === first.id))
  assert.deepEqual(reopened.browse({ snapshot: duplicateRoot.snapshot, parent: `merges/${first.id}` }).entries.map(card => card.id), childIds)
  await assert.rejects(() => merge.execute({ action: 'submit', childIds: [second.id, conclusionId(answers[2])], conclusion: 'duplicate descendant' }, exec), /duplicate/i)
  outer.card.children = outerChildren
  await writeFile(outerFile, JSON.stringify(outer))
  const saved = JSON.parse(await readFile(file, 'utf8'))
  saved.card.children = [first.id, childIds[0]]
  await writeFile(file, JSON.stringify(saved))
  await assert.rejects(() => merge.execute({ action: 'submit', childIds: [first.id, conclusionId(answers[2])], conclusion: 'cycle' }, exec), /cyclic/i)
  const damaged = reopened.browse()
  assert(damaged.missingRecords >= 2)
  assert(!damaged.entries.some(entry => entry.path === 'merges'))
  assert.equal(reopened.browse({ snapshot: directory.snapshot, parent: `merges/${first.id}` }).entries.length, 2)
  saved.card.children = [foreignConclusion.id, childIds[0]]
  await writeFile(file, JSON.stringify(saved))
  const foreignDamage = reopened.browse()
  assert(foreignDamage.missingRecords >= 2)
  assert(!foreignDamage.entries.some(entry => entry.path === 'merges'))
  saved.card.children = childIds
  const summary = saved.card.conclusion
  for (const conclusion of [{ invalid: true }, '  ', '🌱'.repeat(200)]) {
    saved.card.conclusion = conclusion
    await writeFile(file, JSON.stringify(saved))
    const unavailable = reopened.browse()
    assert.equal(unavailable.missingRecords, 2)
    assert(!unavailable.entries.some(entry => entry.path === 'merges'))
    assert.equal(reopened.browse({ snapshot: unavailable.snapshot, parent: 'conclusions' }).entries.length, 3)
    await assert.rejects(() => merge.execute({ action: 'submit', childIds: [first.id, conclusionId(answers[2])], conclusion: 'New group' }, exec), /merge.*unavailable/i)
  }
  saved.card.conclusion = summary
  await writeFile(file, JSON.stringify(saved))
  await assert.rejects(() => merge.execute({ action: 'submit', childIds, conclusion: '🌱'.repeat(200) }, exec), /conclusion.*512/i)
  const template = JSON.parse(await readFile(join(routes, `conclusion-${answers[0]}.json`), 'utf8'))
  const wideIds = []
  for (let seq = 10000; seq < 10021; seq++) {
    const record = structuredClone(template)
    record.card.answer.seq = seq
    record.card.trace = Array.from({ length: 100 }, (_, index) => ({ text: `long trace ${index} `.repeat(40) }))
    await writeFile(join(routes, `conclusion-${seq}.json`), JSON.stringify(record))
    wideIds.push(conclusionId(seq))
  }
  const wide = await merge.execute({ action: 'submit', childIds: wideIds, conclusion: 'Wide group' }, exec)
  const wideRoot = reopened.browse()
  const wideList = reopened.browse({ snapshot: wideRoot.snapshot, parent: 'merges' })
  const wideSummary = wideList.entries.find(entry => entry.id === wide.id)
  assert.equal(wideSummary.childCount, 21)
  assert.equal(wideSummary.children, undefined)
  const widePage = reopened.browse({ snapshot: wideRoot.snapshot, parent: wideSummary.path, limit: 20 })
  assert.equal(widePage.entries.length, 20)
  assert(Buffer.byteLength(JSON.stringify(widePage)) < 12000)
  assert(widePage.entries.every(entry => entry.kind === 'branch' && !entry.trace && !entry.citations))
  const [detail] = reopened.browse({ snapshot: wideRoot.snapshot, parent: widePage.entries[0].path }).entries
  const original = JSON.parse(await readFile(join(routes, 'conclusion-10000.json'), 'utf8')).card
  assert.deepEqual(detail, { ...original, id: widePage.entries[0].id })
  assert.equal(detail.trace.length, 100)
  assert.equal(reopened.browse(widePage.next).entries.length, 1)
  delete original.citations
  delete original.openItems
  await writeFile(join(routes, 'conclusion-10000.json'), JSON.stringify({ sessionId: owner.session.id, card: original }))
  const legacyRoot = reopened.browse()
  const legacyChild = reopened.browse({ snapshot: legacyRoot.snapshot, parent: wideSummary.path }).entries[0]
  assert.equal(legacyChild.citationCount, null)
  assert.equal(legacyChild.openItemCount, null)
})

test('file conclusion rejects undelivered, out-of-range and mismatched evidence', async t => {
  const { mount } = await fixture(t, { advancedTools: true })
  const owner = mount()
  const id = await owner.publish()
  assert(id)
  const investigation = owner.investigation()
  await investigation.start()
  const root = owner.browse()
  const [{ observation, version }] = owner.browse({ snapshot: root.snapshot, parent: 'recent' }).entries
  const selection = { block: 1, startLine: 2, endLine: 2, startColumn: 1, endColumn: 20 }
  const chosen = { id, part: 1, observation, version, selection }
  const phase = citations => ['phase', { action: 'record', citations }]
  const read = ['read', { id, part: 1, selection: { ...selection, maxBytes: 8 } }]
  const [, parallel] = await investigation.toolStep([read, phase([chosen])])
  assert.equal(parallel.status, 'skipped')
  const [partial] = await investigation.toolStep([read])
  const [unserved] = await investigation.toolStep([phase([chosen])], { delivered: false })
  assert.equal(unserved.status, 'skipped')
  const [tail] = await investigation.toolStep([phase([chosen])])
  assert.equal(tail.status, 'skipped')
  const unseenPoint = { ...chosen, selection: { ...selection, startColumn: 100, endColumn: 100 } }
  const [empty] = await investigation.toolStep([phase([unseenPoint])])
  assert.equal(empty.status, 'skipped', 'An empty selection outside the delivered prefix is not evidence')
  const prefix = { ...chosen, selection: { ...selection, endColumn: 9 } }
  const other = mount(undefined, {}, { id: 'foreign-session' })
  const foreignId = await other.publish()
  assert(foreignId && foreignId !== id)
  for (const citation of [{ ...prefix, id: foreignId }, { ...prefix, observation: observation + 1 }, { ...prefix, version: '0'.repeat(64) }]) {
    const [receipt] = await investigation.toolStep([phase([citation])])
    assert.equal(receipt.status, 'skipped')
  }
  const [receipt] = await investigation.toolStep([phase([prefix])])
  assert.equal(receipt.status, 'registered')
  const next = JSON.parse(partial[0].text).unread.next
  assert(next, 'The delivered prefix must expose a continuation')
  await investigation.toolStep([['read', next]])
  const combined = { ...chosen, selection: { ...selection, endColumn: 17 } }
  const [combinedReceipt] = await investigation.toolStep([phase([combined])])
  assert.equal(combinedReceipt.status, 'registered', combinedReceipt.reason)
  await investigation.finish('The confirmed display sections support the comparison.')
  const saved = owner.browse()
  assert(saved.entries.some(item => item.path === 'conclusions'))
  const [published] = owner.browse({ snapshot: saved.snapshot, parent: 'conclusions' }).entries
  assert.deepEqual(published.citations[0].selection, combined.selection)
})

test('file conclusion accepts a retained full display and retires only the other delivered read', async t => {
  const { mount } = await fixture(t, { multiple: true, emptyBlock: true, advancedTools: true })
  const owner = mount(undefined, { finalAnswerBatch: true })
  const id = await owner.publish()
  assert(id)
  const investigation = owner.investigation()
  await investigation.start()
  const root = owner.browse()
  const { observation, version } = owner.browse({ snapshot: root.snapshot, parent: 'recent' }).entries.find(item => item.part === 1)
  await investigation.toolStep([['read', { id, part: 1, retain: true }], ['read', { id, part: 2 }]])
  const [receipt] = await investigation.toolStep([['phase', { action: 'record', citations: [{ id, part: 1, observation, version }] }]])
  assert.equal(receipt.status, 'registered')
  await investigation.finish('The retained display establishes the result.')
  const reopened = mount(owner.session)
  await reopened.enter(reopened.session.messages, 'enter', { turn: 3, step: 1 })
  assert.equal(reopened.session.replacements.length, 1)
  assert.equal(reopened.session.replacements[0].source.callId, 'investigation-1-1')
  const retained = reopened.session.messages.find(message => message.source?.callId === 'investigation-1-0')
  assert.deepEqual(retained.content, [...displayed, { type: 'text', text: '' }])
})

test('file conclusion stays unpublished for browsing, no explicit selection, disabled mode, and failed completion', async t => {
  const scenarios = [
    ['browse only'], ['no citations'], ['disabled'], ['cancelled', { outcome: 'cancelled' }],
    ['steered', { steering: true }], ['flush failed'], ['source denied'], ['investigation continued'],
  ]
  for (const [scenario, finish] of scenarios) await t.test(scenario, async t => {
    const { mount } = await fixture(t, { advancedTools: true })
    const original = mount()
    const id = await original.publish()
    assert(id)
    const owner = mount(original.session, { enabled: scenario !== 'disabled' })
    const investigation = owner.investigation()
    await investigation.start()
    const [root] = await investigation.toolStep([['browse', {}]])
    const [page] = await investigation.toolStep([['browse', { snapshot: root.snapshot, parent: 'recent' }]])
    if (scenario !== 'browse only') {
      const [{ observation, version }] = page.entries
      const read = ['read', { id, part: 1 }]
      await investigation.toolStep([read])
      const citations = scenario === 'no citations' ? [] : [{ id, part: 1, observation, version }]
      const [receipt] = await investigation.toolStep([['phase', { action: 'record', citations }]])
      assert.equal(receipt.status, ['disabled', 'no citations'].includes(scenario) ? 'skipped' : 'registered')
      if (scenario === 'flush failed') owner.session.flush = () => false
      if (scenario === 'source denied') owner.session.sourceDenied = true
      if (scenario === 'investigation continued') await investigation.toolStep([read])
    }
    await investigation.finish('The earlier display was consulted.', finish)
    assert(!mount(owner.session).browse().entries.some(item => item.path === 'conclusions'))
  })
})

test('continued tool work pauses the old registration and preserves its reads until reselection', async t => {
  for (const mode of ['later step', 'same batch', 'reselected']) await t.test(mode, async t => {
    const { mount } = await fixture(t, { advancedTools: true })
    const owner = mount()
    const id = await owner.publish()
    const investigation = owner.investigation()
    await investigation.start()
    const root = owner.browse()
    const [{ observation, version }] = owner.browse({ snapshot: root.snapshot, parent: 'recent' }).entries
    const evidence = await investigation.toolStep([['read', { id, part: 1 }]])
    const openItems = ['Check the effective date independently.']
    const record = ['phase', { action: 'record', citations: [{ id, part: 1, observation, version }], openItems }]
    const other = ['fixture', {}]
    const [receipt] = await investigation.toolStep(mode === 'same batch' ? [record, other] : [record])
    assert.equal(receipt.status, mode === 'same batch' ? 'skipped' : 'registered')
    if (mode !== 'same batch') await investigation.toolStep([other])
    if (mode === 'reselected') assert.equal((await investigation.toolStep([record]))[0].status, 'registered')
    const text = 'The comparison is complete.'
    await investigation.finish(text)
    const reopened = mount(owner.session)
    const saved = reopened.browse()
    assert.equal(saved.entries.some(item => item.path === 'conclusions'), mode === 'reselected')
    if (mode === 'reselected') {
      const [published] = reopened.browse({ snapshot: saved.snapshot, parent: 'conclusions' }).entries
      assert.deepEqual(published.openItems, openItems)
    } else {
      await reopened.enter(owner.session.messages, 'enter', { turn: 3, step: 1 })
      assert.equal(owner.session.replacements.length, 1, 'Only the original evidence staging may replace a message')
      assert(owner.session.messages.some(message => message.content.some(block => block.text === evidence[0][0].text)))
      assert(owner.session.messages.some(message => message.content.some(block => block.arguments?.includes(openItems[0]))))
    }
    assert.equal(owner.session.messages.filter(message => message.content.some(block => block.text === text)).length, 1)
  })
})

test('output limits, request errors and steering invalidate registered citations before completion', async t => {
  for (const mode of ['length', 'error', 'steering']) await t.test(mode, async t => {
    const { mount, ranges } = await fixture(t, { advancedTools: true })
    const owner = mount()
    const id = await owner.publish()
    const investigation = owner.investigation()
    await investigation.start()
    const root = owner.browse()
    const [{ observation, version }] = owner.browse({ snapshot: root.snapshot, parent: 'recent' }).entries
    const read = ['read', { id, part: 1 }]
    const record = ['phase', { action: 'record', citations: [{ id, part: 1, observation, version }] }]
    await investigation.toolStep([read])
    assert.equal((await investigation.toolStep([record]))[0].status, 'registered')
    if (mode === 'length') await investigation.incomplete('max-tokens')
    if (mode === 'error') await investigation.requestError()
    const updatedRequirement = mode === 'steering' ? await investigation.steer() : undefined
    if (updatedRequirement) {
      assert.equal((await investigation.toolStep([record]))[0].status, 'skipped', 'The new request cannot select a page from the old request')
      await investigation.toolStep([read])
      assert.equal((await investigation.toolStep([record]))[0].status, 'registered')
    }
    const answer = await investigation.finish('The report is complete.')
    const before = ranges.length
    const reopened = mount(owner.session)
    const saved = reopened.browse()
    assert.equal(saved.entries.some(item => item.path === 'conclusions'), Boolean(updatedRequirement))
    if (updatedRequirement) {
      const [published] = reopened.browse({ snapshot: saved.snapshot, parent: 'conclusions' }).entries
      assert.equal(published.requirement, updatedRequirement)
      assert.equal(published.answer.seq, answer)
      assert.equal(published.trace.length, 1)
      assert(published.entry > updatedRequirement)
    }
    assert.equal(ranges.length, before, 'Reopen must not scan host events')
  })
})

test('retires served history only after a completed turn and replays the same page after reopen', async t => {
  const { mount } = await fixture(t)
  const first = mount()
  const id = await first.publish()
  const original = await first.readTurn({ id, part: 1, selection: { maxBytes: 400 } })
  assert.equal(first.session.replacements.length, 1, 'the previous turn must settle before retirement')
  const reopened = mount(first.session)
  await reopened.enter([], 'enter', { turn: 3, step: 1 })
  assert.equal(reopened.session.replacements.length, 1)
  const receipt = JSON.parse(reopened.session.replacements[0].content[0].text)
  assert.equal(receipt.retired, true)
  assert.equal(reopened.session.replacements[0].source.callId, 'historical-call')
  assert.equal(reopened.stats().readback.count, 1)
  assert(reopened.stats().readback.estimatedTokens > 0)
  assert.deepEqual(await reopened.read(receipt.reopen), original.data.message.content)
})

test('retires a delivered read despite an ordinary tool failure', async t => {
  for (const [sibling, name, code, tool] of [
    ['before', 'FsError', 'FS_NOT_FOUND'],
    ['parallel', 'SandboxUnavailableError', 'SANDBOX_UNAVAILABLE'],
    ['after', 'ToolArgsError', 'INVALID_ARGS'],
    ['before', 'SearchError', 'SEARCH_INVALID_PATTERN', 'grep'],
    ['after', 'SearchError', 'SEARCH_INVALID_PATTERN', 'grep'],
    ['before', 'McpToolError', 'MCP_TOOL_ERROR', 'mcp__termius__ssh_send'],
    ['after', 'McpToolError', 'MCP_TOOL_ERROR', 'mcp__termius__ssh_send'],
  ]) await t.test(`${sibling}: ${code}`, async t => {
    const { mount } = await fixture(t)
    const first = mount()
    const id = await first.publish()
    await first.readTurn({ id, part: 1, selection: { maxBytes: 400 } }, { sibling, failure: { name: tool, data: { error: { name, code } } } })
    const reopened = mount(first.session)
    await reopened.enter([], 'enter', { turn: 3, step: 1 })
    assert.equal(reopened.session.replacements.length, 1)
  })
})

test('unverified failures and phase failures retain delivered reads', async t => {
  for (const [label, failure] of [
    ['interrupted', { data: { interrupted: true } }],
    ['abort error', { data: { error: { name: 'AbortError', code: 'ABORT_ERR' } } }],
    ['unknown error', { data: { error: { name: 'UnknownError', code: 'UNKNOWN' } } }],
    ['aborted grep', { name: 'grep', data: { error: { name: 'SearchError', code: 'SEARCH_ABORTED' } } }],
    ['search error returned by non-search tool', { name: 'read', data: { error: { name: 'SearchError', code: 'SEARCH_INVALID_PATTERN' } } }],
    ['MCP tool error returned by non-MCP tool', { name: 'read', data: { error: { name: 'McpToolError', code: 'MCP_TOOL_ERROR' } } }],
    ['MCP tool error with malformed prefix', { name: 'mcp__onlyserver', data: { error: { name: 'McpToolError', code: 'MCP_TOOL_ERROR' } } }],
    ['MCP tool error with empty tool', { name: 'mcp__termius__', data: { error: { name: 'McpToolError', code: 'MCP_TOOL_ERROR' } } }],
    ['MCP timeout error', { name: 'mcp__termius__ssh_send', data: { error: { name: 'McpToolError', code: 'MCP_TIMEOUT' } } }],
    ['independent error', { data: { error: 'host failure' }, message: { isError: false } }],
    ['wrong call', { message: { source: { callId: 'other' } } }],
    ['wrong step', { data: { step: 99 } }],
    ['duplicate result', { duplicate: true }],
    ['malformed content', { message: { content: [] } }],
    ['phase registration', { name: 'context_staging_phase' }],
  ]) await t.test(label, async t => {
    const { mount } = await fixture(t)
    const first = mount(undefined, { stageTiming: 'turn-end' })
    const id = await first.publish()
    await first.readTurn({ id, part: 1, selection: { maxBytes: 400 } }, { sibling: 'after', failure })
    const reopened = mount(first.session, { stageTiming: 'turn-end' })
    await reopened.enter([], 'enter', { turn: 3, step: 1 })
    assert.equal(reopened.session.replacements.length, 0)
  })
})

test('keeps a delivered read when a sibling call has no result despite a completed turn', async t => {
  const { mount } = await fixture(t)
  const first = mount()
  const id = await first.publish()
  const readback = await first.readTurn({ id, part: 1, selection: { maxBytes: 400 } }, {
    sibling: 'after', failure: { missing: true },
  })
  assert(JSON.parse(readback.data.message.content[0].text).pieces.length > 0)
  const reopened = mount(first.session)
  await reopened.enter([], 'enter', { turn: 3, step: 1 })
  assert.deepEqual(reopened.session.replacements, [])
  assert(reopened.session.surface.nodes.includes(readback.seq))
})

test('keeps history when the readback is unserved, retained, interrupted, or cannot be safely replayed', async t => {
  for (const [label, options] of [
    ['not sent', { delivered: false }],
    ['explicit retention', { retain: true }],
    ['retained continuation', { retain: true, continueRead: true }],
    ['interrupted result', { interrupted: true }],
    ['steering after the stop hook', { steering: true }],
    ['failed completion', { outcome: 'error' }],
    ['cancelled completion', { outcome: 'aborted' }],
    ['sticky token ceiling', { outcome: 'max-tokens' }],
    ['source unavailable', { missingSource: true }],
    ['source permission revoked', { sourceDenied: true }],
  ]) await t.test(label, async t => {
    const { mount } = await fixture(t)
    const first = mount()
    const id = await first.publish()
    let args = { id, part: 1, selection: { maxBytes: 400 }, ...(options.retain ? { retain: true } : {}) }
    if (options.continueRead) {
      const [page] = await first.read(args)
      args = JSON.parse(page.text).unread.next
      assert.equal(args.retain, true)
    }
    const readback = await first.readTurn(args, options)
    const reopened = mount(first.session)
    reopened.session.missingSource = options.missingSource
    reopened.session.sourceDenied = options.sourceDenied
    await reopened.enter([], 'enter', { turn: 3, step: 1 })
    assert.deepEqual(reopened.session.replacements, [])
    assert(reopened.session.surface.nodes.includes(readback.seq))
  })
})

test('does not inject a history entry after publication, compaction or reopen', async t => {
  const { mount, ranges } = await fixture(t, { projected: true })
  const first = mount()
  assert.deepEqual((await first.enter()).messages, [])
  assert(await first.publish())
  const before = ranges.length
  const marker = 'Session history is available. Use context_staging_browse with no arguments to open the directory.'
  const user = { id: 'user-verbatim', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: marker }] }
  first.admit([user])
  assert.deepEqual((await first.enter([], 'reject')).messages, [])
  assert.deepEqual((await first.enter()).messages, [], 'a verbatim user marker must not trigger an entry')
  const legacy = { id: 'legacy-entry', role: 'user', source: { kind: 'context-staging', entry: 'history' }, content: [{ type: 'text', text: marker }] }
  first.admit([legacy])
  assert.deepEqual((await first.enter()).messages, [])
  first.compact([legacy])
  assert.deepEqual((await first.enter()).messages, [], 'a retained legacy entry is left untouched')
  first.compact([user])
  assert.deepEqual((await first.enter()).messages, [])
  first.compact([])
  first.stop()
  assert.deepEqual((await first.enter()).messages, [])
  const reopened = mount(first.session, { enabled: false, autoStage: false })
  assert.deepEqual((await reopened.enter()).messages, [])
  assert.deepEqual((await mount(reopened.session).enter()).messages, [])
  assert.equal(ranges.length, before, 'silent entry must not read host history')
})

test('two requested ranges share one native request allowance and both have a continuation', async t => {
  const { mount } = await fixture(t, { multiple: true })
  const owner = mount(undefined, { finalAnswerBatch: true })
  const id = await owner.publish()
  assert(id)
  const price = content => JSON.stringify(content).length
  owner.meter.measure = () => ({ totalTokens: 2048 + owner.session.messages.reduce((sum, message) => sum + price(message.content), 0) })
  owner.session.requestContext = () => ({ provider: 'fixture', model: 'fixture', contextWindow: 4_872 })
  const selection = { block: 1, maxBytes: 8192 }
  const outputs = await owner.readBatch([1, 2].map(part => ({ args: { id, part, selection } })))
  assert(outputs.reduce((sum, content) => sum + price(content), 0) <= 1800)
  for (const [index, output] of outputs.entries()) {
    const page = JSON.parse(output[0].text)
    assert.equal(page.origin?.part, index + 1, output[0].text)
    assert(page.pieces[0].text.length > 0)
    assert.equal(page.unread.next.selection.block, 1)
  }
})

test('a narrow explicit range and a smaller whole result both fit in either order', async t => {
  const { mount } = await fixture(t, { multiple: true })
  const baseline = mount(undefined, { finalAnswerBatch: true })
  const id = await baseline.publish()
  assert(id)
  for (const order of [[1, 2], [2, 1]]) {
    const owner = mount(baseline.session)
    owner.session.requestContext = () => ({ provider: 'fixture', model: 'fixture', contextWindow: 4_872 })
    owner.meter.measure = () => ({
      totalTokens: 2048 + owner.session.messages.reduce((sum, message) => sum + JSON.stringify(message.content).length, 0),
    })
    const outputs = await owner.readBatch(order.map(part => ({ args: { id, part, ...(part === 2 ? {
      selection: { block: 1, startLine: 1, endLine: 1, endColumn: 13, maxBytes: 100 },
    } : {}) } })))
    assert.deepEqual(outputs[order.indexOf(1)], displayed)
    const narrow = JSON.parse(outputs[order.indexOf(2)][0].text)
    assert.equal(narrow.pieces[0].text, 'second resul')
    assert.equal(narrow.unread.next, null)
  }
})

test('a bounded short interval leaves room for a larger explicit range in either order', async t => {
  const { mount } = await fixture(t, { multiple: true })
  const baseline = mount(undefined, { finalAnswerBatch: true })
  const id = await baseline.publish()
  assert(id)
  const narrow = { block: 1, startLine: 1, endLine: 1, startColumn: 1, endColumn: 13, maxBytes: 100 }
  const long = { block: 1, startLine: 2, endLine: 2 }
  for (const order of [[1, 2], [2, 1]]) {
    const owner = mount(baseline.session)
    owner.session.requestContext = () => ({ provider: 'fixture', model: 'fixture', contextWindow: 5_432 })
    owner.meter.measure = () => ({
      totalTokens: 2048 + owner.session.messages.reduce((sum, message) => sum + JSON.stringify(message.content).length, 0),
    })
    const outputs = await owner.readBatch(order.map(part => ({ args: { id, part, selection: part === 1 ? long : narrow } })))
    const expected = [displayed[0].text.slice('first block\r\n'.length), 'second resul']
    for (const [index, output] of outputs.entries()) {
      const page = JSON.parse(output[0].text)
      assert.equal(page.pieces[0].text, expected[order[index] - 1])
      assert.equal(page.unread.next, null)
    }
  }
})

test('queued prompts, deferred context and unknown siblings leave only a compact read notice', async t => {
  const { mount } = await fixture(t)
  const baseline = mount()
  const id = await baseline.publish()
  assert(id)
  const read = { args: { id, part: 1, selection: { block: 1 } } }
  const sibling = { name: 'other_tool', args: {}, content: [{ type: 'text', text: 'settled' }] }
  const prompt = { role: 'user', content: [{ type: 'text', text: 'pending prompt '.repeat(110) }] }
  const setup = () => {
    const owner = mount(baseline.session)
    owner.meter.measure = () => ({
      totalTokens: 2048 + owner.session.messages.reduce((sum, message) => sum + JSON.stringify(message.content).length, 0),
    })
    owner.session.requestContext = () => ({ provider: 'fixture', model: 'fixture', contextWindow: 4800 })
    return owner
  }
  const [, withRoom] = await setup().readBatch([sibling, read])
  assert.equal(JSON.parse(withRoom[0].text).pieces[0].text, displayed[0].text)
  for (const [index, calls, queued] of [
    [0, [read, sibling], []],
    [1, [{ ...sibling, prompts: [prompt] }, read], []],
    [1, [sibling, read], [prompt]],
  ]) {
    const outputs = await setup().readBatch(calls, queued)
    assert.equal(JSON.parse(outputs[index][0].text).status, 'insufficient_capacity')
  }
})

test('does not advertise a pending submission or another session’s evidence', async t => {
  const { mount } = await fixture(t, { projected: true, flushed: false })
  const first = mount()
  assert(await first.publish())
  const reopened = mount(first.session, { enabled: false })
  assert.deepEqual((await reopened.enter()).messages, [])
  reopened.session.flush = async () => true
  assert.deepEqual((await reopened.enter()).messages, [], 'a temporarily unavailable receipt must not advertise an entry')
  const foreign = mount(undefined, {}, { id: 'foreign-session' })
  assert.deepEqual((await foreign.enter()).messages, [])
})

test('one corrupt observation does not hide valid history in the same session', async t => {
  const { mount, root, ranges } = await fixture(t, { projected: true })
  const first = mount()
  assert(await first.publish())
  const before = ranges.length
  const routes = join(root, 'cards', `${createHash('sha256').update(first.session.id).digest('hex')}-observations`)
  await writeFile(join(routes, '0.json'), '{')
  const reopened = mount(first.session)
  assert.deepEqual((await reopened.enter()).messages, [])
  await rm(join(routes, '3.json'))
  assert.deepEqual((await mount(first.session).enter()).messages, [])
  assert.equal(ranges.length, before)
})

test('a native overflow retry does not inject a history entry', async t => {
  const { mount } = await fixture(t, { projected: true })
  const first = mount()
  assert(await first.publish())
  assert.deepEqual((await first.enter()).messages, [])
  const retry = { kind: 'retry' }
  const overflow = 'CONTEXT_WINDOW_EXCEEDED'
  assert.equal(await first.onRequestError(overflow, async () => { first.compact([]); return retry }), retry)
  assert.deepEqual(first.session.messages, [])
  assert.equal(await first.onRequestError(overflow, async () => undefined), undefined)
  assert.deepEqual(first.session.messages, [])
  assert.equal(await first.onRequestError(overflow, async () => retry), retry)
  assert.deepEqual(first.session.messages, [])
  assert.equal(await first.onRequestError('UNKNOWN', async () => retry), retry)
  assert.deepEqual(first.session.messages, [])
  assert.deepEqual((await first.enter()).messages, [])
})

test('file browse exposes root branches without scanning history', async t => {
  const { mount, ranges } = await fixture(t)
  const first = mount()
  const browse = first.tools.get('context_staging_browse')
  assert(browse, 'file mode registers the browse tool')
  const root = await browse.execute({}, { agent: { session: first.session }, signal: new AbortController().signal })
  assert.deepEqual(root.entries.map(entry => [entry.kind, entry.path]), [
    ['branch', 'tasks'], ['branch', 'versions'], ['branch', 'recent'],
  ])
  assert(root.snapshot)
  assert.equal(root.parent, 'root')
  assert.deepEqual(ranges, [])
})

test('browse pages distinct observations of identical versions and persists snapshots across reopen', async t => {
  const { mount, ranges } = await fixture(t, { projected: true })
  const first = mount()
  const firstId = await first.publish()
  const second = mount(first.session, {}, { offset: 10 })
  const secondId = await second.publish()
  assert(firstId && secondId && firstId !== secondId)
  const before = ranges.length
  const root = await second.browse()
  const page = await second.browse({ snapshot: root.snapshot, parent: 'recent', limit: 1 })
  assert.equal(page.entries.length, 1)
  assert(page.next)
  assert.equal(page.entries[0].observation, 13)
  assert.throws(() => second.browse({ ...page.next, parent: 'versions' }), /cursor|parent|invalid/i)
  const third = mount(second.session, {}, { offset: 20 })
  const thirdId = await third.publish()
  assert(thirdId)
  const reopened = mount(third.session, { enabled: false })
  const next = await reopened.browse(page.next)
  assert.deepEqual(next.entries.map(entry => entry.observation), [3])
  assert.equal(next.next, undefined)
  const newer = await reopened.browse()
  const recent = await reopened.browse({ snapshot: newer.snapshot, parent: 'recent' })
  assert.deepEqual(recent.entries.map(entry => entry.observation), [23, 13, 3])
  for (const entry of recent.entries) {
    assert.equal(entry.kind, 'observation')
    assert.equal(entry.status, 'readable')
    assert.equal(entry.versionKind, 'display-digest')
    assert.equal(entry.range.displayBlocks, 2)
    assert.deepEqual(entry.gaps, ['source_extent_unknown'])
    assert.deepEqual(await reopened.read({ id: entry.id, part: entry.part }), displayed)
  }
  assert.equal(new Set(recent.entries.map(entry => entry.version)).size, 1)
  const versions = await reopened.browse({ snapshot: newer.snapshot, parent: 'versions' })
  assert.equal(versions.entries.length, 1)
  const group = await reopened.browse({ snapshot: newer.snapshot, parent: versions.entries[0].path })
  assert.deepEqual(group.entries.map(entry => entry.observation), [23, 13, 3])
  const tasks = await reopened.browse({ snapshot: newer.snapshot, parent: 'tasks' })
  assert(tasks.entries.some(entry => entry.path === `tasks/${firstId}`))
  const task = await reopened.browse({ snapshot: newer.snapshot, parent: `tasks/${firstId}` })
  assert.deepEqual(task.entries.map(entry => entry.observation), [3])
  assert(ranges.slice(before).every(([start, end]) => end === start + 1))
})

test('browse reports pending when a required display copy is missing', async t => {
  const { mount, root: directory, ranges } = await fixture(t, { projected: true })
  const first = mount()
  assert(await first.publish())
  const before = ranges.length
  const root = await first.browse()
  const recent = await first.browse({ snapshot: root.snapshot, parent: 'recent' })
  assert.equal(recent.entries[0].status, 'readable')
  const [copy] = (await readdir(join(directory, 'cards'))).filter(name => name.includes('-copy-'))
  await rm(join(directory, 'cards', copy))
  const newer = await first.browse()
  const missing = await first.browse({ snapshot: newer.snapshot, parent: 'recent' })
  assert.equal(missing.entries[0].status, 'pending')
  assert.equal(ranges.length, before)
})

test('browse isolates sessions and reports unconfirmed observations', async t => {
  const { mount, ranges } = await fixture(t, { flushed: false })
  const first = mount()
  const id = await first.publish()
  assert(id)
  const before = ranges.length
  const root = await first.browse()
  const recent = await first.browse({ snapshot: root.snapshot, parent: 'recent' })
  assert.equal(recent.entries.length, 1)
  assert.equal(recent.entries[0].id, id)
  assert.equal(recent.entries[0].status, 'unconfirmed')
  const foreign = mount(undefined, {}, { id: 'foreign-session' })
  assert.throws(() => foreign.browse({ snapshot: root.snapshot, parent: 'recent' }), /snapshot|session|not found|invalid/i)
  const foreignRoot = await foreign.browse()
  const foreignRecent = await foreign.browse({ snapshot: foreignRoot.snapshot, parent: 'recent' })
  assert.deepEqual(foreignRecent.entries, [])
  assert.equal(ranges.length, before, 'Browsing must not scan host history')
})

test('an explicitly finished directory page is shortened after a successful native child step', async t => {
  const { mount } = await fixture(t)
  const run = mount()
  const root = await run.browseStep(1, {})
  await run.browseStep(2, { snapshot: root.snapshot, parent: 'tasks', retirePrevious: true })
  assert.equal(run.session.replacements.length, 0)
  await run.enter([], 'enter', { turn: 2, step: 3 })
  assert.equal(run.session.replacements.length, 1)
  const [replacement] = run.session.replacements
  assert.equal(replacement.source.callId, 'browse-1')
  assert.equal(run.stats().management.count, 1)
  assert(run.stats().management.estimatedTokens > 0)
  const marker = JSON.parse(replacement.content[0].text)
  assert.equal(marker.retired, true)
  assert.deepEqual(run.browse(marker.reopen), root)
})

test('an unverified or interrupted follow-up leaves the preceding directory visible', async t => {
  const { mount, root: workspace } = await fixture(t)
  const cases = [
    ['no confirmation', { retirePrevious: false }],
    ['unrelated same-snapshot page', { parent: 'recent' }, {}, 'unrelated'],
    ['continuation changes the returned limit', { limit: 2 }, {}, 'next'],
    ['tool failed', {}, { error: 'Browse failed' }],
    ['tool interrupted despite a normal-looking message', {}, { interrupted: true }],
    ['step still open', {}, { close: false }],
    ['indistinguishable call IDs', {}, { callId: 'browse-1' }],
    ['new turn', {}, { start: true }],
    ['queued change in user intent', {}, {}, 'steer'],
    ['storage flush failed', {}, {}, 'flush-failed'],
    ['snapshot disappeared', {}, {}, 'lost-snapshot'],
    ['snapshot was changed', {}, {}, 'corrupt-snapshot'],
    ['cancelled during storage confirmation', {}, {}, 'cancel'],
  ]
  for (const [label, args, options, fault] of cases) {
    await t.test(label, async () => {
      const run = mount(undefined, {}, { id: label })
      const root = await run.browseStep(1, ['unrelated', 'next'].includes(fault) ? { limit: 1 } : {})
      const follow = fault === 'next' ? root.next : { snapshot: root.snapshot, parent: 'tasks' }
      await run.browseStep(2, { ...follow, retirePrevious: true, ...args }, options)
      if (fault === 'steer') run.admit([{ role: 'user', content: [{ type: 'text', text: 'Keep that page.' }] }])
      if (fault === 'flush-failed') run.session.flush = async () => false
      if (fault === 'cancel') {
        run.session.flush = async () => {
          run.stop()
          return true
        }
      }
      const key = createHash('sha256').update(label).digest('hex')
      const file = join(workspace, 'cards', `${key}-observations`, `directory-${root.snapshot}.json`)
      if (fault === 'lost-snapshot') await unlink(file)
      if (fault === 'corrupt-snapshot') await writeFile(file, JSON.stringify({ sessionId: label, records: [], missingRecords: 1 }))
      await run.enter([], 'enter', { turn: 2, step: 3 })
      assert.deepEqual(run.session.replacements, [])
      assert.deepEqual(JSON.parse(run.session.messages.find(message => message.source?.callId === 'browse-1').content[0].text), root)
    })
  }
})

test('browse traverses a wide page of Chinese sources without losing observations', async t => {
  const { mount, ranges, root: directory } = await fixture(t, { multiple: 30, named: true, chinese: true })
  const first = mount(undefined, { finalAnswerBatch: true })
  const id = await first.publish()
  assert(id)
  const before = ranges.length
  const root = await first.browse()
  let query = { snapshot: root.snapshot, parent: 'recent', limit: 7 }
  const entries = []
  do {
    const page = await first.browse(query)
    entries.push(...page.entries)
    query = page.next
  } while (query)
  assert.equal(entries.length, 30)
  assert.deepEqual(entries.map(entry => entry.observation), Array.from({ length: 30 }, (_, i) => 32 - i))
  assert(entries.every(entry => entry.source === join(directory, '中文资料.txt')))
  assert.equal(new Set(entries.map(entry => entry.part)).size, 30)
  assert.equal(ranges.length, before)
})

test('browse marks legacy observation display range as unknown', async t => {
  const { mount, root: directory } = await fixture(t)
  const first = mount()
  assert(await first.publish())
  const key = createHash('sha256').update(first.session.id).digest('hex')
  const routePath = join(directory, 'cards', `${key}-observations`, '3.json')
  const route = JSON.parse(await readFile(routePath, 'utf8'))
  delete route.displayBlocks
  await writeFile(routePath, JSON.stringify(route))
  const reopened = mount(first.session, { enabled: false })
  const root = await reopened.browse()
  const recent = await reopened.browse({ snapshot: root.snapshot, parent: 'recent' })
  assert.equal(recent.entries[0].status, 'pending')
  assert.equal(recent.entries[0].range.displayBlocks, null)
  assert(recent.entries[0].gaps.includes('source_extent_unknown'))
  assert(recent.entries[0].gaps.includes('display_range_unknown'))
})

test('file mode opens without plugin SQLite and resolves only the addressed session event', async t => {
  const { mount, ranges } = await fixture(t)
  const first = mount()
  assert.deepEqual([...first.tools.keys()].sort(), ['context_staging_browse', 'context_staging_read'])
  const id = await first.publish()
  assert(id)
  assert.deepEqual(first.warnings, [], 'Successful replacement should verify against the host append receipt')
  const beforeReopen = ranges.length
  assert(beforeReopen > 0)
  const reopened = mount(first.session, { enabled: false })
  assert.equal(ranges.length, beforeReopen, 'Mount and reopen must not query history')
  assert.deepEqual(await reopened.read(id), displayed)
  assert.deepEqual(ranges.slice(beforeReopen), [[3, 4]])
  reopened.session.missingSource = true
  await assert.rejects(() => reopened.read(id), /missing|unavailable|could not|cannot/i)
})

test('a default install writes only to the file evidence directory under the DSH home', async t => {
  const { mount, root } = await fixture(t)
  const home = join(root, 'dsh-home')
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => { if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous })
  const legacy = join(root, 'legacy.sqlite')
  const owner = mount(undefined, { evidenceDir: undefined, snapshotPath: legacy })
  const id = await owner.publish()
  assert.match(id, /^cs-file-/)
  const evidence = join(home, 'storages', 'context-staging', 'evidence')
  assert.equal(owner.stats().compression.count, 1)
  assert(owner.stats().compression.estimatedTokens > 0)
  const files = await readdir(evidence)
  assert.equal(files.filter(name => /^[a-f0-9]{64}-cs-file-.*[.]json$/.test(name)).length, 1)
  assert.equal(fs.existsSync(legacy), false, 'The retired snapshot path must not be created, read, or migrated')
  assert.deepEqual(await mount(owner.session, { evidenceDir: undefined, snapshotPath: legacy }).read(id), displayed)
})

test('an explicit files configuration still wins over the DSH home default', async t => {
  const { mount, root } = await fixture(t)
  const home = join(root, 'other-home')
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => { if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous })
  const owner = mount(undefined, { storageMode: 'files' })
  const id = await owner.publish()
  assert.match(id, /^cs-file-/)
  assert.equal(fs.existsSync(join(home, 'storages')), false, 'An explicit directory must not also write the default root')
})

test('the file runtime serves compression settings without a plugin database', async t => {
  const { mount } = await fixture(t)
  const owner = mount()
  const route = owner.settingsRoute
  assert(route, 'File mode must keep the compression settings form working')
  assert.equal(route.auth, 'required')
  const response = () => ({
    status: undefined,
    writeHead(status, headers) { Object.assign(this, { status, headers }) },
    end(body) { this.body = JSON.parse(body) },
  })
  const get = response()
  await route.handler({ method: 'GET', url: '/api/context-staging/settings' }, get)
  assert.equal(get.status, 200)
  assert.deepEqual(Object.keys(get.body.global).sort(), ['autoStage', 'delegateRead', 'enabled'])
  assert.equal(get.body.global.enabled, true)
  assert.equal(get.body.global.delegateRead.enabled, false)
  assert.equal(get.body.canSave, false, 'A profile without a config editor is read-only')
  const put = response()
  await route.handler({ method: 'PUT', url: '/api/context-staging/settings' }, put)
  assert.equal(put.status, 503)
  const rejected = response()
  await route.handler({ method: 'DELETE', url: '/api/context-staging/settings' }, rejected)
  assert.equal(rejected.status, 405)
  assert.equal(rejected.headers['Cache-Control'], 'no-store')
})

test('selected display lines retain their exact line endings', async t => {
  const { mount } = await fixture(t)
  const first = mount()
  const id = await first.publish()
  const [page] = await first.read({ id, part: 1, selection: { block: 1, startLine: 1, endLine: 1, maxBytes: 4096 } })
  const result = JSON.parse(page.text)
  assert.equal(result.pieces[0].text, 'first block\r\n')
  assert.equal(result.origin.sourceCoordinates, 'unknown')
  const selection = { block: 1, startLine: 2, endLine: 2, startColumn: 1041, endColumn: 1042 }
  const [segment] = await first.read({ id, part: 1, selection })
  assert.deepEqual(JSON.parse(segment.text).pieces, [{ block: 1, start: { line: 2, column: 1041 },
    end: { line: 2, column: 1042 }, text: '🌱' }])
  await assert.rejects(() => first.read({ id, part: 1, selection: { ...selection, endColumn: 1050 } }), /column.*range/i)
})

test('implicit line block requires one actual text block', async t => {
  const { mount } = await fixture(t, { multiple: true })
  const owner = mount(undefined, { finalAnswerBatch: true })
  const id = await owner.publish()
  const selection = { startLine: 1, endLine: 1 }
  const page = JSON.parse((await owner.read({ id, part: 2, selection }))[0].text)
  assert.deepEqual(page.requested, { block: 1, ...selection })
  assert.match(page.pieces[0].text, /^second result/)
  await assert.rejects(() => owner.read({ id, part: 1, selection }), /block/i)
})

test('abbreviated continuations reuse the exact delivered next in the current turn only', async t => {
  const { mount } = await fixture(t)
  const owner = mount()
  const id = await owner.publish()
  const steps = owner.investigation()
  await steps.start()
  const [initial] = await steps.toolStep([['read', { id, part: 1, selection: { maxBytes: 12 }, retain: true }]])
  const next = JSON.parse(initial[0].text).unread.next
  assert(next?.retain)
  await assert.rejects(() => owner.read({ cursor: next.cursor }), /continuation/i)
  const [page1, page2, page3] = await steps.toolStep([
    ['read', { cursor: next.cursor }],
    ['read', { id, part: 1, cursor: next.cursor }],
    ['read', { cursor: JSON.stringify(next) }],
  ])
  assert.deepEqual(page1, await owner.read(next))
  assert.deepEqual(page1, page2)
  assert.deepEqual(page1, page3)
  assert.equal(JSON.parse(page1[0].text).unread.next.retain, true)
  const foreign = mount(undefined, {}, { id: 'foreign' }).investigation()
  await foreign.start()
  await assert.rejects(() => foreign.toolStep([['read', { cursor: next.cursor }]]), /continuation/i)
  await steps.finish('Done.')
  const nextTurn = owner.investigation()
  await nextTurn.start()
  await assert.rejects(() => nextTurn.toolStep([['read', { cursor: next.cursor }]]), /continuation/i)
  assert.deepEqual(await owner.read(next), page1, 'Full continuation stays compatible')
})

test('paging shorthand rejects undelivered and conflicting locators', async t => {
  for (const [label, override, delivered = true] of [
    ['undelivered', next => ({ cursor: next.cursor }), false],
    ['conflicting part', next => ({ id: next.id, part: 2, cursor: next.cursor })],
    ['conflicting selector', next => ({ cursor: next.cursor, observation: 1 })],
    ['conflicting retention', next => ({ cursor: next.cursor, retain: false })],
    ['modified serialized object', next => ({ cursor: JSON.stringify({ ...next, retain: false }) })],
    ['changed cursor signature', next => ({ cursor: `${next.cursor.slice(0, -1)}x` })],
  ]) await t.test(label, async t => {
    const { mount } = await fixture(t)
    const owner = mount()
    const id = await owner.publish()
    const turns = owner.investigation()
    await turns.start()
    const [initial] = await turns.toolStep([['read', { id, part: 1, selection: { maxBytes: 12 }, retain: true }]])
    const next = JSON.parse(initial[0].text).unread.next
    assert(next)
    await assert.rejects(() => turns.toolStep([['read', override(next)]], { delivered }), /continuation/i)
  })
})

test('a shared cursor cannot infer which delivered retention was intended', async t => {
  const { mount } = await fixture(t)
  const owner = mount()
  const id = await owner.publish()
  const turns = owner.investigation()
  await turns.start()
  const args = { id, part: 1, selection: { maxBytes: 12 } }
  const first = await turns.toolStep([['read', args], ['read', { ...args, retain: true }]])
  const [temporary, retained] = first.map(output => JSON.parse(output[0].text).unread.next)
  assert.equal(temporary.cursor, retained.cursor)
  assert.equal(retained.retain, true)
  const [exact] = await turns.toolStep([['read', { cursor: JSON.stringify(retained) }]])
  assert.equal(JSON.parse(exact[0].text).unread.next.retain, true)
  await assert.rejects(() => turns.toolStep([['read', { cursor: temporary.cursor }]]), /continuation/i)
})

test('paging shorthand still verifies access to the historical display', async t => {
  const { mount } = await fixture(t)
  const owner = mount()
  const id = await owner.publish()
  const turns = owner.investigation()
  await turns.start()
  const [initial] = await turns.toolStep([['read', { id, part: 1, selection: { maxBytes: 12 } }]])
  owner.session.sourceDenied = true
  const { next } = JSON.parse(initial[0].text).unread
  await assert.rejects(() => turns.toolStep([['read', { cursor: next.cursor }]]), /access denied/i)
})

test('display continuations bind the observation and reconstruct every block through copy invalidation', async t => {
  const { mount, root } = await fixture(t, { multiple: true })
  const owner = mount(undefined, { finalAnswerBatch: true })
  const id = await owner.publish()
  assert(id)
  const dir = join(root, 'cards')
  const copies = async () => (await readdir(dir)).filter(name => name.includes('-copy-'))
  const page = async (reader, args) => JSON.parse((await reader.read(args))[0].text)
  const selection = { maxBytes: 17 }
  assert.deepEqual(await copies(), [])
  const initial = await page(owner, { id, part: 1, selection })
  assert.equal(initial.delivery, 'prepared')
  assert.equal(initial.sourceCoverage, 'unknown')
  const [name] = await copies()
  const file = join(dir, name)
  const initialStat = await stat(file)
  assert.equal(initialStat.mode & 0o222, 0)
  assert.deepEqual(await page(owner, { id, part: 1, selection }), initial)
  assert.equal((await stat(file)).ino, initialStat.ino)
  const next = initial.unread.next
  await assert.rejects(() => owner.read({ ...next, part: 2 }), /continuation/i)
  await assert.rejects(() => owner.read({ ...next, selection: { maxBytes: 16 } }), /continuation/i)
  const other = mount(undefined, {}, { id: 'another-session' })
  await assert.rejects(() => other.read(next), /not found/i)
  await unlink(file)
  await symlink(join(root, 'outside-the-copy'), file)
  await assert.rejects(() => owner.read(next), /unavailable/i)
  await unlink(file)
  const reopened = mount(owner.session, { enabled: false })
  const recovered = displayed.map(() => '')
  let current = initial, count = 0
  while (true) {
    assert(++count < 100, 'The continuation must keep making progress')
    for (const piece of current.pieces) {
      assert(Buffer.byteLength(piece.text) <= selection.maxBytes)
      assert(piece.text.isWellFormed(), 'A page must not split a surrogate pair')
      recovered[piece.block - 1] += piece.text
    }
    if (!current.unread.next) break
    current = await page(reopened, current.unread.next)
  }
  assert.deepEqual(recovered, displayed.map(block => block.text))
  assert.equal((await stat(file)).mode & 0o222, 0)
  reopened.session.readEvents = async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) }
  await assert.rejects(() => reopened.read(next), /access denied/i)
})

test('host capacity failure omits evidence and does not create an access copy', async t => {
  const { mount, root } = await fixture(t)
  const owner = mount()
  const id = await owner.publish()
  for (const contextWindow of [undefined, 3074]) {
    owner.session.requestContext = () => ({ provider: 'fixture', model: 'fixture', contextWindow })
    for (const args of [{ id }, { id, selection: { block: 1 } }]) {
      const blocks = await owner.read(args)
      assert.equal(JSON.parse(blocks[0].text).status, 'insufficient_capacity')
      assert.doesNotMatch(blocks[0].text, /visible text/)
    }
  }
  assert(!(await readdir(join(root, 'cards'))).some(name => name.includes('-copy-')))
})

test('when the host original cannot prove the exact display, files retain only the authorized blocks', async t => {
  const { mount, ranges, root } = await fixture(t, { projected: true })
  const first = mount()
  const id = await first.publish()
  assert(id)
  const reopened = mount(first.session)
  reopened.session.missingSource = true
  const checked = ranges.length
  assert.deepEqual(await reopened.read(id), displayed)
  assert.deepEqual(ranges.slice(checked), [[3, 4]])
  const dir = join(root, 'cards')
  const before = (await readdir(dir)).sort()
  const [copy] = before.filter(name => name.includes('-copy-'))
  assert(copy)
  assert.equal(JSON.parse((await reopened.read({ id, selection: { block: 2 } }))[0].text).pieces[0].text, displayed[1].text)
  assert.deepEqual((await readdir(dir)).sort(), before, 'Paged reads reuse the necessary copy filename')
  assert.equal((await stat(join(dir, copy))).mode & 0o222, 0)
})

test('source access denial never creates or reveals a fallback', async t => {
  const { mount } = await fixture(t, { projected: true })
  const denied = mount()
  denied.session.readEvents = async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) }
  assert.equal(await denied.publish(), undefined)
  const first = mount()
  const id = await first.publish()
  assert(id)
  first.session.readEvents = denied.session.readEvents
  await assert.rejects(() => first.read(id), /denied|unavailable/i)
})


test('access revoked after fallback verification prevents replacement', async t => {
  const { mount, ranges } = await fixture(t, { projected: true })
  const first = mount()
  const readEvents = first.session.readEvents.bind(first.session)
  first.session.readEvents = (...args) => {
    if (ranges.length) throw Object.assign(new Error('source revoked'), { code: 'EACCES' })
    return readEvents(...args)
  }
  assert.equal(await first.publish(), undefined)
  assert.deepEqual(first.session.surface.nodes, [2, 3, 4])
})

test('card and fallback access denial is reported without filesystem paths', async t => {
  const { mount } = await fixture(t, { projected: true })
  const first = mount()
  const id = await first.publish()
  assert(id)
  const open = fs.openSync
  try {
    for (const suffix of [`-${id}.json`, '-copy-']) {
      fs.openSync = (path, ...args) => {
        if (String(path).includes(suffix)) throw Object.assign(new Error('private path'), { code: 'EPERM' })
        return open(path, ...args)
      }
      syncBuiltinESMExports()
      await assert.rejects(() => first.read(id), { message: 'Historical evidence access denied' })
    }
  } finally { fs.openSync = open; syncBuiltinESMExports() }
})

test('a changed raw source uses the authorized fallback and checks identity on recall', async t => {
  const { mount } = await fixture(t)
  const first = mount()
  const original = first.session.readEvents.bind(first.session)
  first.session.readEvents = async (...args) => {
    const [event] = await original(...args)
    if (!event) return []
    return [{ ...event, projectedForTest: true, data: { ...event.data, message: { ...event.data.message, source: { callId: 'other' } } } }]
  }
  first.session.deriveEventMessage = event => event.projectedForTest ? { ...event.data.message, source: { callId: 'fixture-call' } } : event.data.message
  const id = await first.publish()
  assert(id)
  first.session.missingSource = true
  assert.deepEqual(await first.read(id), displayed)
})

test('identical fallback displays share bytes only within the same session', async t => {
  const { mount, root } = await fixture(t, { projected: true })
  const first = mount()
  const firstId = await first.publish()
  const same = mount(first.session, {}, { offset: 10 })
  const secondId = await same.publish()
  const foreign = mount(undefined, {}, { id: 'foreign-session' })
  const foreignId = await foreign.publish()
  assert(firstId && secondId && foreignId)
  assert.notEqual(firstId, secondId)
  assert.deepEqual(await same.read(firstId), displayed)
  assert.deepEqual(await same.read(secondId), displayed)
  assert.deepEqual(await foreign.read(foreignId), displayed)
  await assert.rejects(() => foreign.read(firstId), /not found/i)
  const directory = join(root, 'cards')
  const names = await readdir(directory, { withFileTypes: true })
  const persisted = await Promise.all(names.filter(entry => entry.isFile()).map(entry => readFile(join(directory, entry.name), 'utf8')))
  assert.equal(persisted.filter(body => body.includes('visible text')).length, 2, 'One exact copy per session')
})

test('an existing damaged fallback cannot be reused for a replacement', async t => {
  const { mount, root } = await fixture(t, { projected: true })
  const first = mount()
  const id = await first.publish()
  assert(id)
  const key = createHash('sha256').update(first.session.id).digest('hex')
  const digest = createHash('sha256').update(JSON.stringify(displayed)).digest('hex')
  await writeFile(join(root, 'cards', `${key}-copy-${digest}.json`), '[]')
  const same = mount(first.session, {}, { offset: 10 })
  assert.equal(await same.publish(), undefined)
  assert(same.session.surface.nodes.includes(13))
  await assert.rejects(() => same.read(id), /missing|unavailable/i)
})

test('a stop while verifying the source preserves the original result', async t => {
  const { mount } = await fixture(t)
  const first = mount()
  const readEvents = first.session.readEvents.bind(first.session)
  first.session.readEvents = async (...args) => {
    const events = await readEvents(...args)
    first.stop()
    return events
  }
  assert.equal(await first.publish(), undefined)
  assert.deepEqual(first.session.surface.nodes, [2, 3, 4])
})

test('a saved reference whose source disappears before replacement preserves the original result', async t => {
  const { mount, ranges } = await fixture(t)
  const first = mount()
  const readEvents = first.session.readEvents.bind(first.session)
  first.session.readEvents = (...args) => {
    first.session.missingSource = ranges.length > 0
    return readEvents(...args)
  }
  assert.equal(await first.publish(), undefined)
  assert.deepEqual(first.session.surface.nodes, [2, 3, 4])
})

test('a symlink in the evidence path cannot create files or directories in its target', async t => {
  const { mount, root } = await fixture(t)
  const destination = join(root, 'other-store')
  const alias = join(root, 'alias')
  await mkdir(destination)
  await symlink(destination, alias, 'dir')
  const first = mount(undefined, { evidenceDir: join(alias, 'nested') })
  assert.equal(await first.publish(), undefined)
  assert.deepEqual(await readdir(destination), [])
  assert.deepEqual(first.session.surface.nodes, [2, 3, 4])
})

test('first save keeps the original if the evidence directory cannot be made durable', async t => {
  const { mount, root } = await fixture(t)
  const options = { evidenceDir: join(root, 'level-one', 'cards') }
  const parent = fs.statSync(root)
  const sync = fs.fsyncSync
  let failedSyncs = 0
  fs.fsyncSync = fd => {
    const current = fs.fstatSync(fd)
    if (current.dev === parent.dev && current.ino === parent.ino) {
      failedSyncs++
      throw new Error('Synthetic parent directory sync failure')
    }
    return sync(fd)
  }
  syncBuiltinESMExports()
  try {
    for (const attempt of [1, 2]) {
      const mounted = mount(undefined, options)
      assert.equal(await mounted.publish(), undefined)
      assert.equal(failedSyncs, attempt, 'Each save must make ancestor directory entries durable before replacement')
      assert.deepEqual(mounted.session.surface.nodes, [2, 3, 4])
    }
  } finally {
    fs.fsyncSync = sync
    syncBuiltinESMExports()
  }
  assert(await mount(undefined, options).publish())
})

test('a file card preserves each result and unnamed observations use the approved tool name', async t => {
  const { mount } = await fixture(t, { multiple: true })
  const first = mount(undefined, { finalAnswerBatch: true })
  const id = await first.publish()
  assert(id)
  const [one, two] = first.session.replacements.map(message => message.content[0].text)
  assert.match(one, /fixture #1/)
  assert.match(two, new RegExp(`context_staging_read ${id} 2/2`))
  assert.match(two, /fixture #2/)
  const reopened = mount(first.session, { enabled: false })
  assert.deepEqual(await reopened.read({ id, part: 1 }), displayed)
  const second = [{ type: 'text', text: 'second result '.repeat(80) }]
  assert.deepEqual(await reopened.read({ id, part: 2 }), second)
  assert.deepEqual(await reopened.read({ observation: 4 }), second)
  assert.deepEqual(await reopened.read({ source: 'fixture #2' }), second)
  await assert.rejects(() => reopened.read({ source: 'inferred name' }), /not found/i)
})

test('an unconfirmed submission is unavailable by source and observation', async t => {
  const { mount } = await fixture(t, { flushed: false })
  const first = mount()
  const id = await first.publish()
  assert(id)
  const reopened = mount(first.session, { enabled: false })
  await assert.rejects(() => reopened.read({ source: 'fixture #1' }), /not found/i)
  await assert.rejects(() => reopened.read({ observation: 3 }), /not found/i)
  await assert.rejects(() => reopened.read({ id, part: 2 }), {
    message: 'Unknown evidence part. Use the P in the shown ID P/N. Numbers can have gaps.',
  })
  assert.deepEqual(await reopened.read(id), displayed)
})

test('concurrent mounts of the same observation publish only one replacement', async t => {
  const { mount } = await fixture(t, { projected: true })
  const first = mount()
  const second = mount()
  const results = await Promise.all([first.publish(), second.publish()])
  assert.equal(results.filter(Boolean).length, 1)
  const winner = results[0] ? first : second
  assert.deepEqual(await winner.read({ observation: 3 }), displayed)
})

test('an interrupted submission preserves its evidence and requires explicit retry after reopen', async t => {
  const { mount, root } = await fixture(t, { advancedTools: true })
  const first = mount()
  const link = fs.linkSync
  fs.linkSync = (from, to) => {
    if (String(to).includes('-submit-')) throw Object.assign(new Error('Injected full disk'), { code: 'ENOSPC' })
    return link(from, to)
  }
  syncBuiltinESMExports()
  try { assert.equal(await first.publish(), undefined) } finally {
    fs.linkSync = link
    syncBuiltinESMExports()
  }
  const [card] = (await readdir(join(root, 'cards'))).filter(name => name.endsWith('.json'))
  const id = card.match(/(cs-file-.*)\.json$/)[1]
  const undeclared = mount(first.session, { finalAnswerRetain: {} })
  assert.equal((await undeclared.retry(id)).status, 'unknown')
  assert.equal(undeclared.session.replacements.length, 0)
  assert.deepEqual(await undeclared.read(id), displayed)
  const reopened = mount(first.session)
  assert.deepEqual(await reopened.read(id), displayed)
  const [pending] = await reopened.read({ observation: 3 })
  assert.deepEqual(JSON.parse(pending.text).pending.map(card => card.id), [id])
  assert.equal(reopened.session.replacements.length, 0)
  assert.equal((await reopened.retry(id)).status, 'committed')
  assert.equal((await reopened.retry(id)).status, 'committed')
  assert.equal(reopened.session.replacements.length, 1)
  assert.deepEqual(await reopened.read({ observation: 3 }), displayed)
})

test('a live submission cannot be retried from a stale host view', async t => {
  const { mount } = await fixture(t, { advancedTools: true })
  const writer = mount()
  const stale = mount()
  const reachedFlush = Promise.withResolvers()
  const allowFlush = Promise.withResolvers()
  writer.session.flush = () => { reachedFlush.resolve(); return allowFlush.promise }
  const submitted = writer.publish()
  try {
    await reachedFlush.promise
    const id = writer.session.replacements[0].content[0].text.match(/context_staging_read (cs-file-[a-f0-9-]+)/)[1]
    assert.equal(await stale.publish(), undefined)
    assert.equal((await stale.retry(id)).status, 'unknown')
    assert.deepEqual(await stale.read(id), displayed)
    assert.equal(stale.session.replacements.length, 0)
  } finally { allowFlush.resolve(true) }
  assert(await submitted)
})

test('late cancellation after arming leaves the original until an explicit retry', async t => {
  const { mount, root } = await fixture(t, { advancedTools: true })
  const first = mount()
  const link = fs.linkSync
  fs.linkSync = (from, to) => {
    link(from, to)
    if (String(to).includes('-submit-')) first.stop()
  }
  syncBuiltinESMExports()
  try { assert.equal(await first.publish(), undefined) } finally {
    fs.linkSync = link
    syncBuiltinESMExports()
  }
  const [card] = (await readdir(join(root, 'cards'))).filter(name => name.endsWith('.json'))
  const id = card.match(/(cs-file-.*)\.json$/)[1]
  assert.deepEqual(first.session.surface.nodes, [2, 3, 4])
  const denied = mount(first.session)
  denied.session.readEvents = async () => { throw Object.assign(new Error('permission revoked'), { code: 'EACCES' }) }
  assert.equal((await denied.retry(id)).status, 'unknown')
  assert.equal(denied.session.replacements.length, 0)
  const reopened = mount(first.session, { autoStage: false })
  assert.equal((await reopened.retry(id)).status, 'committed')
  assert.equal(reopened.session.replacements.length, 1)
})

test('explicit retry verifies the live projection against its authorized fallback copy', async t => {
  const { mount, root } = await fixture(t, { advancedTools: true })
  const useRawVariant = mounted => {
    const readEvents = mounted.session.readEvents.bind(mounted.session)
    mounted.session.readEvents = async (...args) => {
      const [event] = await readEvents(...args)
      if (!event) return []
      if (event.surfaceOp !== 'append') return [event]
      return [{ ...event, projection: event.data.message, data: { ...event.data, message: {
        ...event.data.message, content: [{ type: 'text', text: 'Different raw storage' }],
      } } }]
    }
    mounted.session.deriveEventMessage = event => event.projection ?? event.data.message
  }
  const first = mount()
  useRawVariant(first)
  const link = fs.linkSync
  fs.linkSync = (from, to) => {
    link(from, to)
    if (String(to).includes('-submit-')) first.stop()
  }
  syncBuiltinESMExports()
  try { assert.equal(await first.publish(), undefined) } finally {
    fs.linkSync = link
    syncBuiltinESMExports()
  }
  const [card] = (await readdir(join(root, 'cards'))).filter(name => name.includes('-cs-file-'))
  const id = card.match(/(cs-file-.*)\.json$/)[1]
  const reopened = mount(first.session)
  useRawVariant(reopened)
  const [pending] = await reopened.read({ observation: 3 })
  assert.deepEqual(JSON.parse(pending.text).pending.map(candidate => candidate.id), [id])
  const [copy] = (await readdir(join(root, 'cards'))).filter(name => name.includes('-copy-'))
  const path = join(root, 'cards', copy)
  const bytes = await readFile(path)
  await writeFile(path, '[]')
  assert.equal((await reopened.retry(id)).status, 'unknown')
  assert.equal(reopened.session.replacements.length, 0)
  await writeFile(path, bytes)
  assert.equal((await reopened.retry(id)).status, 'committed')
  assert.equal(reopened.session.replacements.length, 1)
  assert.deepEqual(await reopened.read({ observation: 3 }), displayed)
})

test('explicit retry can finish preparation after a card was saved but an observation route was not', async t => {
  const { mount, root } = await fixture(t, { multiple: true, advancedTools: true })
  const first = mount(undefined, { finalAnswerBatch: true })
  const link = fs.linkSync
  fs.linkSync = (from, to) => {
    if (String(to).endsWith('-observations/4.json')) throw Object.assign(new Error('Injected full disk'), { code: 'ENOSPC' })
    return link(from, to)
  }
  syncBuiltinESMExports()
  try { assert.equal(await first.publish(), undefined) } finally {
    fs.linkSync = link
    syncBuiltinESMExports()
  }
  const [card] = (await readdir(join(root, 'cards'))).filter(name => name.endsWith('.json'))
  const id = card.match(/(cs-file-.*)\.json$/)[1]
  const reopened = mount(first.session, { finalAnswerBatch: true })
  assert.deepEqual(await reopened.read(id), displayed)
  assert.equal((await reopened.retry(id)).status, 'committed')
  assert.equal(reopened.session.replacements.length, 2)
  assert.deepEqual(await reopened.read({ observation: 4 }), [{ type: 'text', text: 'second result '.repeat(80) }])
})

test('a durable replacement remains discoverable when final route confirmation cannot be written', async t => {
  const { mount, ranges } = await fixture(t)
  const first = mount()
  const rename = fs.renameSync
  fs.renameSync = (from, to) => {
    if (first.session.replacements.length) throw new Error('Synthetic route confirmation failure')
    return rename(from, to)
  }
  syncBuiltinESMExports()
  try { assert(await first.publish()) } finally {
    fs.renameSync = rename
    syncBuiltinESMExports()
  }
  const reopened = mount(first.session, { enabled: false })
  const before = ranges.length
  assert.deepEqual((await reopened.enter()).messages, [])
  assert.deepEqual(ranges.slice(before), [], 'silent entry must not recheck the host receipt')
  assert.deepEqual(await reopened.read({ observation: 3 }), displayed)
  assert.deepEqual(await reopened.read({ source: 'fixture #1' }), displayed)
})

test('an identical replacement body with a conflicting host receipt does not authorize replay', async t => {
  const { mount } = await fixture(t, { flushed: false, advancedTools: true })
  const first = mount()
  const id = await first.publish()
  const [[seq, receipt]] = first.session.receipts
  first.session.receipts.set(seq, { ...receipt, sourceEventSeqs: [2] })
  const reopened = mount(first.session)
  reopened.session.flush = async () => true
  await assert.rejects(() => reopened.read({ observation: 3 }), /not found/i)
  assert.equal((await reopened.retry(id)).status, 'unknown')
  assert.equal(reopened.session.replacements.length, 0)
  assert.deepEqual(await reopened.read(id), displayed)
})

test('an unavailable receipt cannot silently drop a matching observation', async t => {
  const { mount, root } = await fixture(t, { multiple: 3, named: true })
  const first = mount(undefined, { finalAnswerBatch: true })
  assert(await first.publish())
  const key = createHash('sha256').update(first.session.id).digest('hex')
  const routePath = join(root, 'cards', `${key}-observations`, '3.json')
  const { confirmed, ...pending } = JSON.parse(await readFile(routePath, 'utf8'))
  assert.equal(confirmed, true)
  await writeFile(routePath, JSON.stringify(pending))
  first.session.receipts.set(Math.min(...first.session.receipts.keys()), undefined)
  const reopened = mount(first.session, { enabled: false })
  await assert.rejects(() => reopened.read({ source: join(root, 'observed.txt') }), /Cannot confirm all matching observations/)
})

test('a single-result card saved by the first file format remains readable', async t => {
  const { root, mount } = await fixture(t)
  const reopened = mount(undefined, { enabled: false })
  const id = 'cs-file-36aa0932-2690-4399-841d-416384b1a4f5'
  const sessionId = reopened.session.id
  const sha256 = value => createHash('sha256').update(value).digest('hex')
  const directory = join(root, 'cards')
  await mkdir(directory)
  await writeFile(join(directory, `${sha256(sessionId)}-${id}.json`), JSON.stringify({
    version: 1, id, sessionId, seq: 3, digest: sha256(JSON.stringify(displayed)), content: displayed,
  }))
  assert.deepEqual(await reopened.read(id), displayed)
  assert.deepEqual(await reopened.read({ id }), displayed)
})

test('a short result left in place does not renumber later retained results', async t => {
  const { mount, ranges } = await fixture(t, { multiple: true, shortFirst: true })
  const first = mount(undefined, { finalAnswerBatch: true })
  const id = await first.publish()
  assert(id)
  assert.equal(first.session.replacements.length, 1)
  assert.match(first.session.replacements[0].content[0].text, /2\/2/)
  const message = 'Unknown evidence part. Use the P in the shown ID P/N. Numbers can have gaps.'
  const reads = ranges.length
  await assert.rejects(() => first.read({ id, part: 1 }), { message })
  first.session.sourceDenied = true
  await assert.rejects(() => first.read({ id, part: 1 }), { message })
  assert.equal(ranges.length, reads, 'The hint does not read any other historical part')
  first.session.sourceDenied = false
  const foreign = mount(undefined, {}, { id: 'other-session' })
  await assert.rejects(() => foreign.read({ id, part: 1 }), { message: 'Saved output ID not found in this session' })
  assert.deepEqual(await first.read({ id, part: 2 }), [{ type: 'text', text: 'second result '.repeat(80) }])
})

test('file staging requires exact delivery and an explicit retention declaration', async t => {
  const { mount } = await fixture(t)
  for (const [label, overrides, delivered] of [
    ['undeclared ranges', { finalAnswerRetain: {} }, true],
    ['unserved result', {}, false],
    ['different result on wire', {}, ([message]) => [{ ...message, content: [{ type: 'text', text: 'Host preview' }] }]],
    ['globally disabled', { enabled: false }, true],
    ['workspace disabled', { workspaceOverrides: { '/fixture-workspace': { enabled: false } } }, true],
  ]) {
    const owner = mount(undefined, overrides, { id: label })
    owner.session.header = { cwd: '/fixture-workspace' }
    assert.equal(await owner.publish({ delivered }), undefined, label)
    assert.deepEqual(owner.session.surface.nodes, [2, 3, 4])
  }
  const authorized = mount(undefined, {}, { id: 'explicitly no retained ranges' })
  assert.deepEqual(await authorized.read(await authorized.publish()), displayed)
})

test('host commit takes precedence and a pruned sibling stays in place', async t => {
  const { mount } = await fixture(t, { multiple: true })
  const config = { finalAnswerBatch: true }
  const busy = mount(undefined, config, { id: 'host-committing' })
  assert.equal(await busy.publish({ beforeReply(_session, emit) { emit('compaction/start', {}) } }), undefined)
  assert.deepEqual(busy.session.surface.nodes, [2, 3, 4, 5])

  const owner = mount(undefined, config, { id: 'host-pruned-one' })
  const id = await owner.publish({ beforeReply(session, emit) {
    emit('compaction/prune', { shadowedSeqs: [3] })
    session.surface.nodes[1] = 0
    session.surface.contentGeneration++
    emit('tool/result', {}, { op: 'replace', startSeq: 3, endSeq: 3 })
  } })
  assert(id)
  assert.equal(owner.session.surface.nodes[1], 0)
  assert.equal(owner.session.replacements.length, 1)
  assert(owner.session.replacements[0].content[0].text.includes(`${id} 2/2`))
  await assert.rejects(() => owner.read({ id, part: 1 }), /Unknown evidence part/i)
})

test('modest delivered results can share one card with exact retained ranges', async t => {
  const { mount } = await fixture(t, { multiple: 3 })
  const retained = [{ block: 1, startLine: 1, endLine: 1 }]
  const owner = mount(undefined, { finalAnswerBatch: true, finalAnswerRetain: { fixture: retained } })
  const id = await owner.publish()
  assert(id)
  assert.equal(owner.session.replacements.length, 1, 'Whole-line retention can consume the result’s entire savings')
  assert(owner.session.replacements[0].content[0].text.startsWith(displayed[0].text.slice(0, 13)))
  assert.deepEqual(await owner.read({ id, part: 1 }), displayed)
  const together = mount(undefined, { finalAnswerBatch: true }, { id: 'modest-results' })
  const batch = await together.publish()
  assert(batch)
  assert.equal(together.session.replacements.length, 3)
  for (const [index, replacement] of together.session.replacements.entries()) {
    assert(replacement.content[0].text.includes(`${batch} ${index + 1}/3`))
  }
})

test('context_staging_phase rejects out-of-bound citation and selection integers in an active turn (#148)', async t => {
  const { mount } = await fixture(t, { advancedTools: true })
  const owner = mount()
  const id = await owner.publish()
  assert(id)
  const investigation = owner.investigation()
  await investigation.start()
  const root = owner.browse()
  const [{ observation, version }] = owner.browse({ snapshot: root.snapshot, parent: 'recent' }).entries
  const selection = { block: 1, startLine: 2, endLine: 2, startColumn: 1, endColumn: 9 }
  await investigation.toolStep([['read', { id, part: 1, selection }]])
  const valid = { id, part: 1, observation, version, selection }
  const record = citation => ['phase', { action: 'record', citations: [citation] }]

  for (const patch of [{ part: 0 }, { observation: -1 }]) {
    const [receipt] = await investigation.toolStep([record({ ...valid, ...patch })])
    assert.deepEqual(receipt, { status: 'skipped', reason: 'invalid citation' }, JSON.stringify(patch))
  }
  for (const field of ['block', 'startLine', 'endLine', 'startColumn', 'endColumn']) {
    const [receipt] = await investigation.toolStep([record({ ...valid, selection: { ...selection, [field]: 0 } })])
    assert.deepEqual(receipt, { status: 'skipped', reason: 'citation unavailable' }, field)
  }
  const [ok] = await investigation.toolStep([record(valid)])
  assert.deepEqual(ok, { status: 'registered' })
})

test('stageFreshResults skips micro-savings below 512 UTF-8 bytes and stages at the boundary (#150)', async t => {
  const head = 'L1\nL2\nL3\nL4\n'
  const markerBytes = Buffer.byteLength(`${head}\n[... omitted; context_staging_read cs-file-00000000-0000-4000-8000-000000000000 1/1]\n[Source "fixture #1", observation 3]`)
  const grepText = 'Found 5 matches\n\npart2.log\nLine 181: WARN ledger drift turn=2 n=0\nLine 188: WARN ledger drift turn=2 n=1\nLine 195: WARN ledger drift turn=2 n=2\nLine 202: WARN ledger drift turn=2 n=3\nLine 209: WARN ledger drift turn=2 n=4'

  for (const [label, text] of [
    ['grep-like micro output', grepText],
    ['511 saved UTF-8 bytes', head + 'x'.repeat(markerBytes - Buffer.byteLength(head) + 511)],
  ]) {
    const { mount, root } = await fixture(t, { text })
    const owner = mount()
    assert.equal(await owner.publish(), undefined, label)
    assert.deepEqual(owner.session.replacements, [], label)
    await assert.rejects(stat(join(root, 'cards')), { code: 'ENOENT' }, label)
  }

  for (const [label, text] of [
    ['512 saved UTF-8 bytes', head + 'x'.repeat(markerBytes - Buffer.byteLength(head) + 512)],
    ['multibyte UTF-8 >= 512 bytes (< 512 UTF-16 code units)', head + 'x'.repeat(markerBytes - Buffer.byteLength(head)) + '🌱'.repeat(128)],
  ]) {
    const { mount } = await fixture(t, { text })
    const owner = mount()
    const id = await owner.publish()
    assert(id, label)
    assert.equal(owner.session.replacements.length, 1, label)
    assert.deepEqual(await owner.read({ id, part: 1 }), [{ type: 'text', text }], label)
  }

  // Multi-block UTF-8 boundary: savings sum across all displayed text blocks.
  const padBase = markerBytes - Buffer.byteLength(head)
  for (const [label, secondLen, expectedStaged] of [
    ['multi-block 511 saved UTF-8 bytes', 111, false],
    ['multi-block 512 saved UTF-8 bytes', 112, true],
  ]) {
    const blocks = [{ type: 'text', text: head + 'x'.repeat(padBase + 400) }, { type: 'text', text: 'y'.repeat(secondLen) }]
    const { mount, root } = await fixture(t, { blocks })
    const owner = mount()
    const id = await owner.publish()
    if (expectedStaged) {
      assert(id, label)
      assert.equal(owner.session.replacements.length, 1, label)
      assert.deepEqual(await owner.read({ id, part: 1 }), blocks, label)
    } else {
      assert.equal(id, undefined, label)
      assert.deepEqual(owner.session.replacements, [], label)
      await assert.rejects(stat(join(root, 'cards')), { code: 'ENOENT' }, label)
    }
  }

  // Still requires `after < before` (both equal and greater) even when UTF-8 bytes drop by >= 512.
  const large = head + 'x'.repeat(padBase + 600)
  for (const [label, estimator] of [
    ['equal token estimate', () => 100],
    ['larger replacement token estimate', m => JSON.stringify(m.content).length < 400 ? 999 : 100],
  ]) {
    const { mount: mountFlat, root: flatRoot } = await fixture(t, { text: large })
    const flat = mountFlat(undefined, {}, { estimateMessage: estimator })
    assert.equal(await flat.publish(), undefined, label)
    await assert.rejects(stat(join(flatRoot, 'cards')), { code: 'ENOENT' }, label)
  }

  // Explicit retry preserves `after < before` for already-saved sub-512B legacy cards.
  const { mount: mountLegacy, root: legacyRoot } = await fixture(t, { text: grepText })
  const legacy = mountLegacy()
  assert.equal(await legacy.publish(), undefined)
  const legacyId = 'cs-file-22222222-2222-4222-8222-222222222222'
  const origMsg = [{ type: 'text', text: grepText }]
  const origMsgObj = { role: 'tool', source: { callId: 'fixture-call' }, content: origMsg, isError: false }
  const grepHead = grepText.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g).slice(0, 4).join('')
  const replText = `${grepHead}\n[... omitted; context_staging_read ${legacyId} 1/1]\n[Source "fixture #1", observation 3]`
  const replMsg = { ...origMsgObj, content: [{ type: 'text', text: replText }] }
  const sha = value => createHash('sha256').update(value).digest('hex')
  const key = sha('fixture-session')
  const version = sha(JSON.stringify(origMsg))
  const replacementDigest = sha(JSON.stringify(replMsg))
  await mkdir(join(legacyRoot, 'cards', `${key}-observations`), { recursive: true })
  await writeFile(join(legacyRoot, 'cards', `${key}-${legacyId}.json`), JSON.stringify({
    version: 2, id: legacyId, sessionId: 'fixture-session',
    results: [{ part: 1, total: 1, tool: 'fixture', source: 'fixture #1', seq: 3, digest: version, messageDigest: sha(JSON.stringify(origMsgObj)), displayBlocks: 1, sourceKind: 'tool', replacementDigest }],
  }))
  await writeFile(join(legacyRoot, 'cards', `${key}-observations`, '3.json'), JSON.stringify({
    sessionId: 'fixture-session', id: legacyId, part: 1, observation: 3, source: 'fixture #1', version, receiptOffset: 0, replacementDigest,
  }))
  const reopened = mountLegacy(legacy.session, { advancedTools: true })
  assert.equal((await reopened.retry(legacyId)).status, 'committed')
  assert.equal(reopened.session.replacements.length, 1)
  assert.deepEqual(await reopened.read({ id: legacyId, part: 1 }), origMsg)
})

test('native read sourceName prefers canonical host meta.path and falls back safely (#154)', async t => {
  const { apply } = await import('../index.js')
  const digest = value => createHash('sha256').update(value).digest('hex')
  const largeBody = label => `${label}\n${'payload line for staging coverage '.repeat(40)}\n`

  async function mountHarness(overrides = {}) {
    const root = await mkdtemp(join(import.meta.dirname, '.acceptance-session-files-meta-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const listeners = new Map()
    const tools = new Map()
    const stored = new Map()
    const receipts = new Map()
    const session = {
      id: 'meta-source-session',
      seq: 1,
      surface: { contentGeneration: 0, replaceGeneration: 0, nodes: [] },
      messages: [],
      replacements: [],
      requestContext() { return { provider: 'fixture', model: 'fixture', contextWindow: 32_768 } },
      requestHeader() { return { config: { provider: 'fixture', model: 'fixture', maxTokens: 1024 } } },
      deriveMessages() { return this.messages },
      deriveEventMessage: event => event.data.message,
      async readEvents(start, end) {
        assert.equal(end, start + 1)
        if (receipts.has(start)) return [receipts.get(start)]
        return stored.has(start) ? [stored.get(start)] : []
      },
      append(batch) {
        const published = batch.map(([type, data, options], index) => ({ type, data, ...options, seq: this.seq + index }))
        for (const { type, data, surfaceOp, sourceEventSeqs, seq } of published) {
          if (type !== 'tool/result') continue
          receipts.set(seq, { seq, type, data, surfaceOp, sourceEventSeqs })
          const [source] = sourceEventSeqs
          assert.deepEqual(surfaceOp, { op: 'replace', startSeq: source, endSeq: source })
          // Mirror DSH assertToolResultRewrite: only message.content may change on replacement.
          const original = stored.get(source)
          assert(original, `missing original event ${source}`)
          assert.deepEqual(
            { ...data, message: { ...data.message, content: null } },
            { ...original.data, message: { ...original.data.message, content: null } },
          )
          const pos = this.surface.nodes.indexOf(source)
          assert(pos >= 0)
          this.surface.nodes[pos] = seq
          this.replacements.push(data.message)
        }
        this.seq += batch.length
        this.surface.contentGeneration++
        this.surface.replaceGeneration++
        return published
      },
    }
    const ctx = {
      effect(fn) { fn() },
      get() { return undefined },
      inject() {},
      logger: { warn() {}, debug() {} },
      on(name, fn) { listeners.set(name, fn) },
      tools: { register(tool) { tools.set(tool.name, tool) } },
      sessions: { get: id => id === session.id ? session : undefined, flush: async () => true },
      tokenMeter: { measure: () => ({ totalTokens: 2048 }), estimateMessage: message => JSON.stringify(message.content).length },
    }
    apply(ctx, {
      enabled: true, autoStage: true, evidenceDir: join(root, 'cards'),
      finalAnswerTools: ['read', 'grep', 'fixture'],
      finalAnswerRetain: { read: [], grep: [], fixture: [] },
      ...overrides,
    })
    listeners.get('session/created')?.(session)
    const agent = { session, inbox: { nextStep: [], nextTurn: [] } }
    const signal = new AbortController().signal
    const emit = (type, data, surfaceOp) => {
      const event = { seq: session.seq++, type, data, ...(surfaceOp ? { surfaceOp } : {}) }
      if (surfaceOp) { session.surface.nodes.push(event.seq); session.surface.contentGeneration++ }
      if (type === 'tool/result') stored.set(event.seq, event)
      listeners.get('session/event')(session, event)
      return event
    }
    const preStep = (turn, step) => listeners.get('agent/pre-step')({ agent, signal, turn, step }, async () => ({ kind: 'enter', messages: [] }))
    const read = args => tools.get('context_staging_read').execute(args, { agent, signal })
    const browseRecent = async () => {
      const top = await tools.get('context_staging_browse').execute({}, { agent, signal })
      return (await tools.get('context_staging_browse').execute({ snapshot: top.snapshot, parent: 'recent' }, { agent, signal })).entries
    }
    let turn = 0
    async function runToolTurn({ name, args, text, meta, ptcDispatch }) {
      turn += 1
      const beforeRepl = session.replacements.length
      const callId = `call-${turn}`
      const content = [{ type: 'text', text }]
      const resultMsg = { role: 'tool', source: { callId }, content, isError: false }
      emit('turn/start', { turn })
      const block = { type: 'tool-call', id: callId, name, ...(args !== undefined ? { arguments: args } : {}) }
      emit('assistant/message', { turn, step: 1, message: { role: 'assistant', content: [block] } }, 'append')
      if (ptcDispatch) {
        const subCallId = `sub-${turn}`
        const parentToken = Symbol('ptc')
        emit('tool/ptc-dispatch', { rootCallId: callId, parentCallId: callId, subCallId, name: ptcDispatch, isError: false })
        await listeners.get('tools/post-execute')({ agent, rootCallId: callId, callId: subCallId, name: ptcDispatch, parent: { token: parentToken } }, { content, isError: false }, async () => {})
        await listeners.get('tools/post-execute')({ agent, rootCallId: callId, callId, name, token: parentToken }, { content, isError: false }, async () => {})
        listeners.get('tools/result')({ agent, callId, name }, { content, isError: false })
      }
      const data = { turn, step: 1, message: resultMsg, ...(meta !== undefined ? { meta } : {}) }
      const resultEvent = emit('tool/result', data, 'append')
      await preStep(turn, 2)
      await listeners.get('llm/stream')({ sessionId: session.id, signal, messages: [resultMsg] }, () => ({}))
      emit('assistant/message', {
        turn, step: 2,
        message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
        stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }],
      }, 'append')
      await listeners.get('agent/turn-stopping')({ agent, signal, turn })
      assert.equal(session.replacements.length, beforeRepl + 1, `turn ${turn} should stage`)
      const replacementText = session.replacements.at(-1).content[0].text
      const id = replacementText.match(/context_staging_read (cs-file-[a-f0-9-]+) 1\/1/)?.[1]
      assert(id, `missing card id in ${replacementText}`)
      const card = JSON.parse(await readFile(join(root, 'cards', `${digest(session.id)}-${id}.json`), 'utf8'))
      const route = JSON.parse(await readFile(join(root, 'cards', `${digest(session.id)}-observations`, `${resultEvent.seq}.json`), 'utf8'))
      return { id, observation: resultEvent.seq, replacementText, card, route, content }
    }
    return { runToolTurn, read, browseRecent, root }
  }

  // 1. Native read with relative path + valid meta.path (ASCII and Chinese).
  for (const rel of ['part2.log', '中文日志.log']) {
    const h = await mountHarness()
    const abs = join(h.root, rel)
    const staged = await h.runToolTurn({
      name: 'read', args: JSON.stringify({ file_path: `./${rel}` }),
      text: largeBody(rel), meta: { path: abs, offset: 1, lines: [], totalLines: 2 },
    })
    assert.equal(staged.card.results[0].source, abs)
    assert.equal(staged.card.results[0].sourceKind, 'path')
    assert.equal(staged.route.source, abs)
    assert.equal(staged.route.sourceKind, 'path')
    assert(staged.replacementText.includes(`[Source ${JSON.stringify(abs)}, observation ${staged.observation}]`))
    assert.deepEqual(await h.read({ source: abs }), staged.content)
  }

  // 2. Native read with both valid meta.path and absolute file_path prefers canonical meta.path.
  {
    const h = await mountHarness()
    const canonical = join(h.root, 'canonical.log')
    const rawArg = join(h.root, 'sub', '..', 'canonical.log')
    const staged = await h.runToolTurn({
      name: 'read', args: JSON.stringify({ file_path: rawArg }),
      text: largeBody('canonical'), meta: { path: canonical },
    })
    assert.equal(staged.card.results[0].source, canonical)
    assert.equal(staged.card.results[0].sourceKind, 'path')

    // Null-prototype meta object with own valid path is accepted.
    const nullProtoMeta = Object.assign(Object.create(null), { path: canonical })
    const nullProtoStaged = await h.runToolTurn({
      name: 'read', args: JSON.stringify({ file_path: './canonical.log' }),
      text: largeBody('null-proto'), meta: nullProtoMeta,
    })
    assert.equal(nullProtoStaged.card.results[0].source, canonical)
    assert.equal(nullProtoStaged.card.results[0].sourceKind, 'path')
  }

  // 3. Invalid meta / meta.path falls back to absolute file_path, else "read #1".
  const arrMeta = []
  arrMeta.path = '/abs/array-spoof.log'
  const badMetas = [
    ['relative meta.path', { path: 'relative/path.log' }],
    ['dot-relative meta.path', { path: './rel.log' }],
    ['NUL in meta.path', { path: '/abs/bad\0.log' }],
    ['empty meta.path', { path: '' }],
    ['numeric meta.path', { path: 123 }],
    ['null meta.path', { path: null }],
    ['missing meta.path', {}],
    ['inherited meta.path', Object.create({ path: '/abs/inherited.log' })],
    ['null meta', null],
    ['primitive meta', '/abs/primitive.log'],
    ['array meta with path property', arrMeta],
  ]
  for (const [label, meta] of badMetas) {
    const h = await mountHarness()
    const fallbackAbs = join(h.root, 'fallback.log')
    const withAbsArg = await h.runToolTurn({
      name: 'read', args: JSON.stringify({ file_path: fallbackAbs }),
      text: largeBody(`abs-${label}`), meta,
    })
    assert.equal(withAbsArg.card.results[0].source, fallbackAbs, `${label} -> abs arg`)
    assert.equal(withAbsArg.card.results[0].sourceKind, 'path', `${label} -> path`)

    const withRelArg = await h.runToolTurn({
      name: 'read', args: JSON.stringify({ file_path: './rel.log' }),
      text: largeBody(`rel-${label}`), meta,
    })
    assert.equal(withRelArg.card.results[0].source, 'read #1', `${label} -> read #1`)
    assert.equal(withRelArg.card.results[0].sourceKind, 'tool', `${label} -> tool`)
  }

  // 4. Native read with absolute file_path and no meta keeps existing behavior; NUL/malformed args without valid meta -> read #1.
  {
    const h = await mountHarness()
    const onlyAbs = join(h.root, 'only-arg.log')
    const staged = await h.runToolTurn({
      name: 'read', args: JSON.stringify({ file_path: onlyAbs }),
      text: largeBody('only-abs'),
    })
    assert.equal(staged.card.results[0].source, onlyAbs)
    assert.equal(staged.card.results[0].sourceKind, 'path')

    const nulArg = await h.runToolTurn({
      name: 'read', args: JSON.stringify({ file_path: '/abs/bad\0arg.log' }),
      text: largeBody('nul-arg'),
    })
    assert.equal(nulArg.card.results[0].source, 'read #1')
    assert.equal(nulArg.card.results[0].sourceKind, 'tool')

    const badJsonNoMeta = await h.runToolTurn({
      name: 'read', args: '{bad',
      text: largeBody('bad-json'),
    })
    assert.equal(badJsonNoMeta.card.results[0].source, 'read #1')
    assert.equal(badJsonNoMeta.card.results[0].sourceKind, 'tool')

    const badJsonWithMeta = await h.runToolTurn({
      name: 'read', args: '{bad',
      text: largeBody('bad-json-meta'), meta: { path: onlyAbs },
    })
    assert.equal(badJsonWithMeta.card.results[0].source, onlyAbs)
    assert.equal(badJsonWithMeta.card.results[0].sourceKind, 'path')

    const nullJsonNoMeta = await h.runToolTurn({
      name: 'read', args: 'null',
      text: largeBody('null-json'),
    })
    assert.equal(nullJsonNoMeta.card.results[0].source, 'read #1')
    assert.equal(nullJsonNoMeta.card.results[0].sourceKind, 'tool')

    const missingArgsWithMeta = await h.runToolTurn({
      name: 'read', args: undefined,
      text: largeBody('missing-args-meta'), meta: { path: onlyAbs },
    })
    assert.equal(missingArgsWithMeta.card.results[0].source, 'read #1')
    assert.equal(missingArgsWithMeta.card.results[0].sourceKind, 'tool')
  }

  // 5. Non-read tools ignore meta.path and file_path.
  for (const tool of ['grep', 'fixture']) {
    const h = await mountHarness()
    const staged = await h.runToolTurn({
      name: tool, args: JSON.stringify({ file_path: '/abs/spoof-arg.log' }),
      text: largeBody(tool), meta: { path: '/abs/spoof-meta.log' },
    })
    assert.equal(staged.card.results[0].source, `${tool} #1`)
    assert.equal(staged.card.results[0].sourceKind, 'tool')
  }

  // 6. PTC-wrapped read (readArguments === undefined) ignores outer meta.path.
  {
    const h = await mountHarness({ finalAnswerBatch: true })
    const staged = await h.runToolTurn({
      name: 'run_code', args: JSON.stringify({ code: 'await tools.read({ file_path: "./x.log" })' }),
      text: largeBody('ptc-read'), meta: { path: '/abs/ptc-outer.log' }, ptcDispatch: 'read',
    })
    assert.equal(staged.card.results[0].tool, 'read')
    assert.equal(staged.card.results[0].source, 'read #1')
    assert.equal(staged.card.results[0].sourceKind, 'tool')
  }

  // 7. Two observations of the same canonical meta.path with different contents stay distinct and version-bound.
  {
    const h = await mountHarness()
    const shared = join(h.root, 'shared.log')
    const v1 = await h.runToolTurn({
      name: 'read', args: JSON.stringify({ file_path: './shared.log' }),
      text: largeBody('shared-v1'), meta: { path: shared },
    })
    const v2 = await h.runToolTurn({
      name: 'read', args: JSON.stringify({ file_path: './shared.log' }),
      text: largeBody('shared-v2'), meta: { path: shared },
    })
    assert.equal(v1.route.source, shared)
    assert.equal(v2.route.source, shared)
    assert.notEqual(v1.route.version, v2.route.version)
    assert.notEqual(v1.observation, v2.observation)
    const lookup = JSON.parse((await h.read({ source: shared }))[0].text)
    assert.equal(lookup.candidates.length, 2)
    assert.deepEqual(
      lookup.candidates.map(({ id, part, source, observation, version }) => ({ id, part, source, observation, version }))
        .sort((a, b) => a.observation - b.observation),
      [
        { id: v1.id, part: 1, source: shared, observation: v1.observation, version: v1.route.version },
        { id: v2.id, part: 1, source: shared, observation: v2.observation, version: v2.route.version },
      ],
    )
    assert.deepEqual(await h.read({ id: v1.id, part: 1 }), v1.content)
    assert.deepEqual(await h.read({ id: v2.id, part: 1 }), v2.content)
    assert.deepEqual(await h.read({ observation: v1.observation }), v1.content)
    assert.deepEqual(await h.read({ observation: v2.observation }), v2.content)
    assert.deepEqual(await h.read({ source: shared, observation: v1.observation }), v1.content)
    assert.deepEqual(await h.read({ source: shared, observation: v2.observation }), v2.content)
    const recent = await h.browseRecent()
    assert.equal(recent.filter(e => e.source === shared && e.sourceKind === 'path').length, 2)
  }
})

test('read placeholder strips duplicate host <path> wrapper when matching source and preserves safety boundaries (#158)', async t => {
  const { apply } = await import('../index.js')
  const { default: vm } = await import('node:vm')
  // Verify produced replacement text is still recognized by client.js parseReplacement.
  let cardDefinition
  const sandbox = {
    window: { __ModuleLoader__: { load(def) {
      def.factory(() => ({ Fragment: Symbol('F'), createElement: () => null, useCallback: f => f, useEffect() {}, useId: () => '1', useRef: () => ({}), useState: () => [null, () => {}] }))
        .apply({ effect: f => f(), locale: { register: () => () => {} }, slots: { inject() {}, register() {} },
          inject(deps, fn) { if (deps.includes('uiConversation')) fn({ effect: f => f(), uiConversation: { events: { register(d) { cardDefinition = d; return () => {} } } } }) } })
    } } },
  }
  vm.runInNewContext(await readFile(new URL('../client.js', import.meta.url), 'utf8'), sandbox)
  assert(cardDefinition, 'loaded client.js cardDefinition')

  async function stage({ name = 'read', args, text, extraBlocks = [], meta, retain = [] }) {
    const root = await mkdtemp(join(import.meta.dirname, '.acceptance-session-files-head-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const listeners = new Map(), tools = new Map(), stored = new Map(), receipts = new Map()
    const warnings = []
    let replacementEvent
    const session = {
      id: 'head-dedup-session', seq: 1,
      surface: { contentGeneration: 0, replaceGeneration: 0, nodes: [] },
      requestContext() { return { provider: 'fixture', model: 'fixture', contextWindow: 32_768 } },
      requestHeader() { return { config: { provider: 'fixture', model: 'fixture', maxTokens: 1024 } } },
      deriveEventMessage: event => event.data.message,
      async readEvents(start, end) {
        assert.equal(end, start + 1)
        if (receipts.has(start)) return [receipts.get(start)]
        return stored.has(start) ? [stored.get(start)] : []
      },
      append(batch) {
        const out = batch.map(([type, data, opts], i) => ({ type, data, ...opts, seq: this.seq + i }))
        for (const ev of out) {
          if (ev.type !== 'tool/result') continue
          receipts.set(ev.seq, ev)
          const [sourceSeq] = ev.sourceEventSeqs
          assert.deepEqual(ev.surfaceOp, { op: 'replace', startSeq: sourceSeq, endSeq: sourceSeq })
          const original = stored.get(sourceSeq)
          assert(original, `missing original event ${sourceSeq}`)
          // Mirror DSH assertToolResultRewrite: only message.content may change on replacement.
          assert.deepEqual(
            { ...ev.data, message: { ...ev.data.message, content: null } },
            { ...original.data, message: { ...original.data.message, content: null } },
          )
          const pos = this.surface.nodes.indexOf(sourceSeq)
          assert(pos >= 0)
          this.surface.nodes[pos] = ev.seq
          replacementEvent = ev
        }
        this.seq += batch.length; this.surface.contentGeneration++; this.surface.replaceGeneration++
        return out
      },
    }
    apply({
      effect: fn => fn(), get: () => undefined, inject() {},
      logger: { warn: (...items) => warnings.push(items), debug() {} },
      on: (k, fn) => listeners.set(k, fn), tools: { register: tool => tools.set(tool.name, tool) },
      sessions: { get: id => id === session.id ? session : undefined, flush: async () => true },
      tokenMeter: { measure: () => ({ totalTokens: 2048 }), estimateMessage: m => JSON.stringify(m.content).length },
    }, {
      enabled: true, autoStage: true, evidenceDir: join(root, 'cards'),
      finalAnswerTools: ['read', 'grep'], finalAnswerRetain: { read: retain, grep: retain },
    })
    listeners.get('session/created')?.(session)
    const agent = { session, inbox: { nextStep: [], nextTurn: [] } }, signal = new AbortController().signal
    const emit = (type, data, surfaceOp) => {
      const ev = { seq: session.seq++, type, data, ...(surfaceOp ? { surfaceOp } : {}) }
      if (surfaceOp) { session.surface.nodes.push(ev.seq); session.surface.contentGeneration++ }
      if (type === 'tool/result') stored.set(ev.seq, ev)
      listeners.get('session/event')(session, ev)
      return ev
    }
    const content = [{ type: 'text', text }, ...extraBlocks.map(block => ({ type: 'text', text: block }))]
    const resultMsg = { role: 'tool', source: { callId: 'c1' }, content, isError: false }
    emit('turn/start', { turn: 1 })
    emit('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name, arguments: args }] } }, 'append')
    const resultEv = emit('tool/result', { turn: 1, step: 1, message: resultMsg, ...(meta ? { meta } : {}) }, 'append')
    await listeners.get('agent/pre-step')({ agent, signal, turn: 1, step: 2 }, async () => ({ kind: 'enter', messages: [] }))
    await listeners.get('llm/stream')({ sessionId: session.id, signal, messages: [resultMsg] }, () => ({}))
    emit('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
      stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }] }, 'append')
    await listeners.get('agent/turn-stopping')({ agent, signal, turn: 1 })
    assert.deepEqual(warnings, [], 'staging replacement should verify cleanly without warnings')
    assert(replacementEvent, 'expected staged replacement')
    assert.ok(cardDefinition.match(replacementEvent), 'client.js must still claim replacement')
    const id = replacementEvent.data.message.content[0].text.match(/context_staging_read (cs-file-[a-f0-9-]+) 1\/1/)[1]
    const recalled = await tools.get('context_staging_read').execute({ id, part: 1 }, { agent, signal })
    return { replaced: replacementEvent.data.message.content[0].text, recalled, observation: resultEv.seq }
  }

  const deepPath = '/fixture/中文目录/nested/workspace/project/part2.log'
  const filler = Array.from({ length: 40 }, (_, i) => `${i + 2}: INFO heartbeat seq=${i} payload padding text`).join('\n')
  const envelope = (p, line1 = '1: INFO first business line') =>
    `<path>${p}</path>\n<type>file</type>\n<content>\n${line1}\n${filler}\n</content>`
  const readArgs = JSON.stringify({ file_path: deepPath })

  // 1. Matching read envelope strips the 3-line wrapper, keeps 1 preview line, keeps [Source ...], recalls full envelope.
  const matched = await stage({
    args: JSON.stringify({ file_path: './part2.log' }), meta: { path: deepPath }, text: envelope(deepPath),
  })
  assert.ok(!matched.replaced.includes('<path>'), matched.replaced)
  assert.ok(!matched.replaced.includes('<type>file</type>'), matched.replaced)
  assert.ok(!matched.replaced.includes('<content>'), matched.replaced)
  assert.ok(matched.replaced.startsWith('1: INFO first business line\n\n[... omitted; context_staging_read '), matched.replaced)
  assert.ok(matched.replaced.endsWith(`[Source ${JSON.stringify(deepPath)}, observation ${matched.observation}]`))
  assert.equal(matched.recalled[0].text, envelope(deepPath), 'full original display including wrapper recalls losslessly')

  // 2. Surrogate-pair boundaries at 120 UTF-16 code units: 119+emoji drops lone high surrogate; 118+emoji keeps it.
  const splitEmoji = '1: ' + 'a'.repeat(116) + '😀' + 'tail'
  const capped = await stage({ args: readArgs, meta: { path: deepPath }, text: envelope(deepPath, splitEmoji) })
  const headPart = capped.replaced.split('\n[... omitted;')[0]
  assert.equal(headPart, '1: ' + 'a'.repeat(116))
  assert.equal(/[\uD800-\uDBFF]$/.test(headPart), false)

  const exactEmoji = '1: ' + 'a'.repeat(115) + '😀' + 'tail'
  const exactCapped = await stage({ args: readArgs, meta: { path: deepPath }, text: envelope(deepPath, exactEmoji) })
  assert.equal(exactCapped.replaced.split('\n[... omitted;')[0], '1: ' + 'a'.repeat(115) + '😀')

  // 3. Real spill-policy notice appended after truncated envelope (no closing </content>) is preserved verbatim.
  const spilledText = `<path>${deepPath}</path>\n<type>file</type>\n<content>\n1: head\n${filler}\n\n(Omitted 999 bytes. Full formatted result stored at: /fixture/spill/part2.txt)`
  const spilled = await stage({ args: readArgs, meta: { path: deepPath }, text: spilledText })
  assert.ok(!spilled.replaced.includes('<path>'))
  assert.ok(spilled.replaced.includes('Full formatted result stored at: /fixture/spill/part2.txt'))

  // 4. Empty body and newline-leading body after matching prefix stay safe and valid.
  const emptyBody = await stage({
    args: readArgs, meta: { path: deepPath },
    text: `<path>${deepPath}</path>\n<type>file</type>\n<content>\n`,
    extraBlocks: ['padding '.repeat(200)],
  })
  assert.ok(!emptyBody.replaced.includes('<path>'))
  assert.ok(emptyBody.replaced.startsWith('\n[... omitted; context_staging_read '))

  const blankFirst = await stage({
    args: readArgs, meta: { path: deepPath },
    text: `<path>${deepPath}</path>\n<type>file</type>\n<content>\n\n2: after blank\n${filler}`,
  })
  assert.ok(!blankFirst.replaced.includes('<path>'))
  assert.ok(blankFirst.replaced.startsWith('\n\n[... omitted; context_staging_read '))

  // 5. Mismatched <path> vs source (relative read without meta.path -> "read #1") keeps original wrapper.
  const mismatch = await stage({ args: JSON.stringify({ file_path: './part2.log' }), text: envelope(deepPath) })
  assert.ok(mismatch.replaced.startsWith(`<path>${deepPath}</path>\n`))

  // 6. Non-read tool (grep) starting with matching wrapper is never stripped.
  const grepRes = await stage({ name: 'grep', args: JSON.stringify({ pattern: 'x' }), text: envelope('grep #1') })
  assert.ok(grepRes.replaced.startsWith('<path>grep #1</path>\n'))

  // 7. Explicit finalAnswerRetain overlapping block 1 lines 1–3 preserves original wrapper; lines 4+ still strip cleanly.
  const retain1 = await stage({ args: readArgs, meta: { path: deepPath }, text: envelope(deepPath), retain: [{ block: 1, startLine: 1, endLine: 1 }] })
  assert.ok(retain1.replaced.startsWith(`<path>${deepPath}</path>\n`))
  const retain2 = await stage({ args: readArgs, meta: { path: deepPath }, text: envelope(deepPath), retain: [{ block: 1, startLine: 2, endLine: 5 }] })
  assert.ok(retain2.replaced.startsWith(`<path>${deepPath}</path>\n`), 'retaining line 2 must not move line 4 ahead of line 2')
  const retain4Short = await stage({ args: readArgs, meta: { path: deepPath }, text: envelope(deepPath), retain: [{ block: 1, startLine: 4, endLine: 4 }] })
  assert.ok(!retain4Short.replaced.includes('<path>'))
  assert.equal(retain4Short.replaced.split('1: INFO first business line').length - 1, 1, 'retained short line 4 is not duplicated')
  const longLine4 = '1: ' + 'z'.repeat(160)
  const retain4Long = await stage({ args: readArgs, meta: { path: deepPath }, text: envelope(deepPath, longLine4), retain: [{ block: 1, startLine: 4, endLine: 4 }] })
  assert.ok(!retain4Long.replaced.includes('<path>'))
  assert.ok(retain4Long.replaced.includes(longLine4))
  const retain10 = await stage({ args: readArgs, meta: { path: deepPath }, text: envelope(deepPath), retain: [{ block: 1, startLine: 10, endLine: 12 }] })
  assert.ok(!retain10.replaced.includes('<path>'), 'lines 10–12 must not false-match 1–')

  // 8. Source containing LF or CR never matches the single-line <path>...</path> envelope check.
  for (const badPath of ['/fixture/dir\npart2.log', '/fixture/dir\rpart2.log']) {
    const res = await stage({
      args: JSON.stringify({ file_path: badPath }), meta: { path: badPath },
      text: `<path>${badPath}</path>\n<type>file</type>\n<content>\n1: INFO line\n${filler}\n</content>`,
    })
    assert.ok(res.replaced.startsWith(`<path>${badPath}</path>\n`))
  }
})

test('paged read caps rendered output at 8192 Unicode code points while preserving full payload and replay', async t => {
  const chunk = '{"line":"quote \\"here\\" \\\\ slash","msg":"中文日志🌱"}\n'
  const payload = chunk.repeat(400)
  const { mount } = await fixture(t, { text: payload })
  const owner = mount(undefined, {}, { estimateMessage: m => Math.ceil(JSON.stringify(m.content).length / 4) })
  const id = await owner.publish()
  assert(id)
  for (const initial of [{ id, part: 1 }, { id, part: 1, selection: { maxBytes: 8192 } }]) {
    let args = initial, assembled = '', pages = 0, firstBytes = 0
    while (args) {
      const output = await owner.read(args)
      const raw = output[0].text
      assert(Array.from(raw).length <= 8192, `rendered page ${pages + 1} exceeded 8192 code points: ${Array.from(raw).length}`)
      const parsed = JSON.parse(raw)
      const piece = parsed.pieces[0].text
      assert(Buffer.byteLength(piece) <= 8192)
      if (pages === 0) firstBytes = Buffer.byteLength(piece)
      assembled += piece
      args = parsed.unread.next
      pages++
      assert(pages < 20, 'pagination must terminate')
    }
    assert.equal(assembled, payload)
    assert(firstBytes > 4096, `binary search should keep >4096 UTF-8 bytes per page, got ${firstBytes}`)
  }
  const replay = await owner.read({ id, part: 1, selection: {}, pageBytes: 8192 })
  const replayText = JSON.parse(replay[0].text).pieces[0].text
  assert(Buffer.byteLength(replayText) > 8100 && Buffer.byteLength(replayText) <= 8192)
  assert(payload.startsWith(replayText))
  const emoji = await fixture(t, { text: '🌱'.repeat(1000) })
  const emojiOwner = emoji.mount()
  const emojiId = await emojiOwner.publish()
  const tiny = JSON.parse((await emojiOwner.read({ id: emojiId, part: 1, selection: { maxBytes: 2 } }))[0].text)
  assert.equal(tiny.status, 'insufficient_capacity')
})

test('agent/pre-step prepends readback retirement before downstream compaction hooks and skips archived sessions', async t => {
  const { mount } = await fixture(t)
  const first = mount()
  const id = await first.publish()
  await first.readTurn({ id, part: 1, selection: { maxBytes: 400 } })
  const reopened = mount(first.session)
  assert.equal(reopened.listenerOptions.get('agent/pre-step')?.prepend, true)
  const agent = { session: reopened.session, inbox: { nextStep: [], nextTurn: [] } }
  let seenInsideNext = -1
  await reopened.listeners.get('agent/pre-step')({ agent, signal: new AbortController().signal, turn: 3, step: 1 }, async () => {
    seenInsideNext = reopened.session.replacements.length
    return { kind: 'enter', messages: [] }
  })
  assert.equal(seenInsideNext, 1, 'previous-turn readback must retire before next() runs compaction-basic')

  const archived = await fixture(t)
  const a1 = archived.mount()
  const aId = await a1.publish()
  await a1.readTurn({ id: aId, part: 1, selection: { maxBytes: 400 } })
  const a2 = archived.mount(a1.session, {}, { registry: { archivedSessionIds: [a1.session.id] } })
  await a2.enter([], 'enter', { turn: 3, step: 1 })
  assert.equal(a2.session.replacements.length, 0, 'pre-archived session in registry must not retire readbacks')

  const child = archived.mount(a1.session, {}, { registry: { archivedSessionIds: ['parent-session'] } })
  child.session.header = { id: child.session.id, origin: 'subagent', parentSession: 'parent-session' }
  await child.enter([], 'enter', { turn: 3, step: 1 })
  assert.equal(child.session.replacements.length, 0, 'subagent of archived parent must not retire readbacks')

  const midAwait = archived.mount(a1.session)
  midAwait.session.flush = async () => {
    midAwait.listeners.get('workspace/session-archived')({ sessionId: midAwait.session.id })
    return true
  }
  await midAwait.enter([], 'enter', { turn: 3, step: 1 })
  assert.equal(midAwait.session.replacements.length, 0, 'session archived during flush must not retire readbacks')
})

test('mid-turn compaction/start retires surviving and post-compaction readbacks while skipping shadowed ones', async t => {
  const { mount } = await fixture(t, { multiple: 3 })
  const first = mount(undefined, { finalAnswerBatch: true })
  const id = await first.publish()
  assert(id)
  const { session, listeners, tools } = first
  const live = session.navigationEvents ??= new Map()
  const signal = new AbortController().signal
  const agent = { session, inbox: { nextStep: [], nextTurn: [] } }
  let step = 1
  const emit = (type, data = {}, surfaceOp) => {
    const event = { seq: session.seq++, type, data: { turn: 2, step, ...data }, surfaceOp }
    live.set(event.seq, event)
    if (surfaceOp === 'append') {
      session.surface.nodes.push(event.seq)
      session.surface.contentGeneration++
      session.messages.push(data.message)
    }
    listeners.get('session/event')(session, event)
    return event
  }
  const doRead = async (callId, part) => {
    const args = { id, part, selection: { maxBytes: 400 } }
    emit('assistant/message', { message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'context_staging_read', arguments: JSON.stringify(args) }] } }, 'append')
    const content = await tools.get('context_staging_read').execute(args, { agent, signal, callId })
    const res = emit('tool/result', { message: { id: callId, role: 'tool', source: { callId }, content, isError: false } }, 'append')
    emit('step/end')
    step++
    emit('step/start')
    await listeners.get('agent/pre-step')({ agent, signal, turn: 2, step }, async () => ({ kind: 'enter', messages: [] }))
    listeners.get('llm/stream')({ sessionId: session.id, signal, messages: session.messages }, () => ({}))
    return res
  }
  emit('turn/start')
  emit('step/start')
  await listeners.get('agent/pre-step')({ agent, signal, turn: 2, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  const readA = await doRead('read-a', 1)
  const readB = await doRead('read-b', 2)
  emit('compaction/start', { compactionId: 'mid-turn' })
  session.surface.nodes = session.surface.nodes.filter(seq => seq !== readA.seq)
  session.messages = session.messages.filter(m => m.id !== 'read-a')
  session.surface.contentGeneration++
  session.surface.replaceGeneration++
  emit('compaction/end', { compactionId: 'mid-turn' })
  const readC = await doRead('read-c', 3)
  emit('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }, stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }] }, 'append')
  emit('step/end')
  await listeners.get('agent/turn-stopping')({ agent, signal, turn: 2 })
  emit('turn/end', { reason: { kind: 'completed' } })

  const reopened = mount(session, { finalAnswerBatch: true })
  await reopened.enter([], 'enter', { turn: 3, step: 1 })
  assert.deepEqual(reopened.session.replacements.map(m => m.source.callId), ['read-b', 'read-c'])
  assert.equal(reopened.warnings.length, 0)
  assert(!reopened.session.surface.nodes.includes(readB.seq))
  assert(!reopened.session.surface.nodes.includes(readC.seq))

  // An unclosed compaction/start keeps state.compacting true and must not retire readbacks.
  const open = await fixture(t)
  const o1 = open.mount()
  const oId = await o1.publish()
  const oLive = o1.session.navigationEvents ??= new Map()
  const oSig = new AbortController().signal
  const oAgent = { session: o1.session, inbox: { nextStep: [], nextTurn: [] } }
  const oEmit = (type, data = {}, surfaceOp) => {
    const event = { seq: o1.session.seq++, type, data: { turn: 2, ...data }, surfaceOp }
    oLive.set(event.seq, event)
    if (surfaceOp === 'append') { o1.session.surface.nodes.push(event.seq); o1.session.surface.contentGeneration++; o1.session.messages.push(data.message) }
    o1.listeners.get('session/event')(o1.session, event)
  }
  oEmit('turn/start')
  oEmit('step/start', { step: 1 })
  await o1.listeners.get('agent/pre-step')({ agent: oAgent, signal: oSig, turn: 2, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  const oArgs = { id: oId, part: 1, selection: { maxBytes: 400 } }
  oEmit('assistant/message', { step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'oc', name: 'context_staging_read', arguments: JSON.stringify(oArgs) }] } }, 'append')
  const oContent = await o1.tools.get('context_staging_read').execute(oArgs, { agent: oAgent, signal: oSig, callId: 'oc' })
  oEmit('tool/result', { step: 1, message: { id: 'oc', role: 'tool', source: { callId: 'oc' }, content: oContent, isError: false } }, 'append')
  oEmit('step/end', { step: 1 })
  oEmit('step/start', { step: 2 })
  await o1.listeners.get('agent/pre-step')({ agent: oAgent, signal: oSig, turn: 2, step: 2 }, async () => ({ kind: 'enter', messages: [] }))
  o1.listeners.get('llm/stream')({ sessionId: o1.session.id, signal: oSig, messages: o1.session.messages }, () => ({}))
  oEmit('compaction/start', { step: 2, compactionId: 'unclosed' })
  oEmit('assistant/message', { step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }, stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }] }, 'append')
  oEmit('step/end', { step: 2 })
  await o1.listeners.get('agent/turn-stopping')({ agent: oAgent, signal: oSig, turn: 2 })
  oEmit('turn/end', { step: 2, reason: { kind: 'completed' } })
  const o2 = open.mount(o1.session)
  await o2.enter([], 'enter', { turn: 3, step: 1 })
  assert.equal(o2.session.replacements.length, 0)
})

test('actionable error messages for browse, mixed read selectors, and continuation mismatch keep foreign cursors opaque', async t => {
  const { mount } = await fixture(t, { text: 'SECRET_TOKEN_LINE\n' + 'x'.repeat(2000) })
  const owner = mount()
  const id = await owner.publish()
  const { session, listeners, tools } = owner
  const signal = new AbortController().signal
  const agent = { session, inbox: { nextStep: [], nextTurn: [] } }
  assert.throws(
    () => tools.get('context_staging_browse').execute({ parent: 'recent' }, { agent, signal }),
    { message: 'Open the directory root first: call context_staging_browse({}) and pass its returned snapshot with parent or cursor' },
  )
  await assert.rejects(
    () => owner.read({ id, observation: 3 }),
    { message: 'Use a card ID or a historical selector: pass id (with optional part) alone, without source, version, or observation' },
  )
  // Deliver one paged read so paging.delivered holds its cursor in turn 2.
  const emit = (type, data = {}, surfaceOp) => {
    const event = { seq: session.seq++, type, data: { turn: 2, ...data }, surfaceOp }
    if (surfaceOp === 'append') { session.surface.nodes.push(event.seq); session.messages.push(data.message) }
    listeners.get('session/event')(session, event)
  }
  const initial = { id, part: 1, selection: { maxBytes: 400 } }
  emit('turn/start')
  emit('step/start', { step: 1 })
  await listeners.get('agent/pre-step')({ agent, signal, turn: 2, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  emit('assistant/message', { step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'p1', name: 'context_staging_read', arguments: JSON.stringify(initial) }] } }, 'append')
  const firstPage = await tools.get('context_staging_read').execute(initial, { agent, signal, callId: 'p1' })
  const next = JSON.parse(firstPage[0].text).unread.next
  emit('tool/result', { step: 1, message: { id: 'p1', role: 'tool', source: { callId: 'p1' }, content: firstPage, isError: false } }, 'append')
  emit('step/end', { step: 1 })
  emit('step/start', { step: 2 })
  listeners.get('llm/stream')({ sessionId: session.id, signal, messages: session.messages }, () => ({}))
  const badArgs = { id, observation: 3, cursor: next.cursor }
  emit('assistant/message', { step: 2, message: { role: 'assistant', content: [
    { type: 'tool-call', id: 'p2', name: 'context_staging_read', arguments: JSON.stringify(badArgs) },
    { type: 'tool-call', id: 'p3', name: 'context_staging_read', arguments: JSON.stringify({ id, selection: {}, cursor: next.cursor }) },
    { type: 'tool-call', id: 'p4', name: 'context_staging_read', arguments: JSON.stringify({ id, part: 2, cursor: next.cursor }) },
  ] } }, 'append')
  await assert.rejects(
    () => tools.get('context_staging_read').execute(badArgs, { agent, signal, callId: 'p2' }),
    err => err.message === 'Invalid display continuation: pass unread.next unchanged without source, version, or observation' &&
      !err.message.includes('SECRET_TOKEN_LINE') && !err.message.includes(id),
  )
  await assert.rejects(
    () => tools.get('context_staging_read').execute({ id, selection: {}, cursor: next.cursor }, { agent, signal, callId: 'p3' }),
    { message: 'Invalid display continuation: pass unread.next unchanged with id, part, and selection' },
  )
  await assert.rejects(
    () => tools.get('context_staging_read').execute({ id, part: 2, cursor: next.cursor }, { agent, signal, callId: 'p4' }),
    { message: 'Invalid display continuation: id, part, and retain must match unread.next' },
  )
  const foreign = mount(undefined, {}, { id: 'other-session' })
  await assert.rejects(() => foreign.read({ cursor: next.cursor }), { message: 'Invalid display continuation' })
  await assert.rejects(() => foreign.read({ cursor: JSON.stringify(next) }), { message: 'Invalid display continuation' })
})
