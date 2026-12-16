import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { dirname, join, resolve, sep } from 'node:path'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import test from 'node:test'
import { countLines, createDelegateSources, resolveSources, splitDisplayLines } from '../delegate-read.js'
import { inject } from '../index.js'

const CARD = 'cs-file-11111111-1111-4111-8111-111111111111'
const CARD_TWO = 'cs-file-22222222-2222-4222-8222-222222222222'
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex')
const bytes = text => Buffer.byteLength(text, 'utf8')
const exec = () => ({ agent: { session: { id: 'fixture-session' } } })

// Mirrors the Cordis context proxy: an undeclared service access is a hard error.
function injectContext(declared, services) {
  return new Proxy({}, {
    get(_target, property) {
      if (typeof property !== 'string' || property === 'then' || property === 'toJSON') return undefined
      if (!declared.includes(property)) throw new Error(`cannot get property "${property}" without inject`)
      return services[property]
    },
  })
}

async function workspace(t, files = {}) {
  const root = await mkdtemp(join(import.meta.dirname, '.delegate-read-fixture-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, content)
  }
  const fs = {
    async resolve(path, { cwd } = {}) {
      return { targetKey: resolve(cwd ?? root, path), displayPath: path }
    },
    contains(parent, child) {
      return child.targetKey === parent.targetKey || child.targetKey.startsWith(parent.targetKey + sep)
    },
    async stat(target) {
      try {
        const info = await lstat(target.targetKey)
        return { type: info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other', size: info.size }
      } catch (error) {
        if (error.code === 'ENOENT') return undefined
        throw error
      }
    },
    async readText(target, signal) {
      // The host backend waits for cancellation on an in-flight read.
      if (target.targetKey.endsWith('slow.log')) {
        await new Promise((_resolve, reject) => {
          const fail = () => reject(Object.assign(new Error('aborted'), { code: 'FS_ABORTED' }))
          if (signal?.aborted) return fail()
          signal?.addEventListener('abort', fail, { once: true })
        })
      }
      const raw = await readFile(target.targetKey)
      try { return new TextDecoder('utf-8', { fatal: true }).decode(raw) } catch {
        throw Object.assign(new Error('not text'), { code: 'FS_NOT_TEXT' })
      }
    },
  }
  const workingDirectory = { ensure: async () => root }
  return { root, fs, workingDirectory, ctx: { fs, workingDirectory } }
}

const ok = result => {
  assert.equal(result.status, 'ok', JSON.stringify(result.error))
  return result
}
const failure = result => {
  assert.equal(result.status, 'failed')
  return result.error
}

test('line counting and splitting follow the plugin display rule exactly', () => {
  assert.equal(countLines(''), 1)
  assert.equal(countLines('one'), 1)
  assert.equal(countLines('one\ntwo'), 2)
  assert.equal(countLines('one\ntwo\n'), 3)
  assert.equal(countLines('one\r\ntwo\r\n'), 3)
  assert.equal(countLines('\n'), 2)
  assert.deepEqual(splitDisplayLines('one\ntwo\n'), ['one', 'two', ''])
  assert.deepEqual(splitDisplayLines(''), [''])
  assert.deepEqual(splitDisplayLines('one\r\ntwo'), ['one', 'two'])
})

test('resolves one workspace file with stable SHA-256, byte count and line count', async t => {
  const { ctx } = await workspace(t, { 'build.log': 'line one\nline two\n' })
  const result = ok(await resolveSources(['build.log'], { ctx, exec: exec(), maxInputBytes: 1024, task: 'why?' }))
  assert.equal(result.materials.length, 1)
  const [material] = result.materials
  assert.deepEqual(material, {
    source: 'build.log',
    version: sha256('line one\nline two\n'),
    textDigest: sha256('line one\nline two\n'),
    totalBytes: bytes('line one\nline two\n'),
    text: 'line one\nline two\n',
    lines: 3,
    complete: true,
  })
  assert.equal(result.taskBytes, 4)
  assert.equal(result.totalBytes, bytes('line one\nline two\n') + 4)
})

test('file sources require fs and workingDirectory in the plugin inject list', async t => {
  const { fs, workingDirectory } = await workspace(t, { 'build.log': 'text\n' })
  assert.ok(inject.includes('fs'), 'ctx.fs must be declared in inject')
  assert.ok(inject.includes('workingDirectory'), 'ctx.workingDirectory must be declared in inject')
  const declared = injectContext(inject, { fs, workingDirectory })
  const result = ok(await resolveSources(['build.log'], { ctx: declared, exec: exec(), maxInputBytes: 100, task: '' }))
  assert.equal(result.materials[0].text, 'text\n')
  const withoutFs = injectContext(inject.filter(name => name !== 'fs'), { fs, workingDirectory })
  assert.equal(failure(await resolveSources(['build.log'], { ctx: withoutFs, exec: exec(), maxInputBytes: 100, task: '' })).kind, 'material_unavailable')
  const withoutWorkingDirectory = injectContext(inject.filter(name => name !== 'workingDirectory'), { fs, workingDirectory })
  assert.equal(failure(await resolveSources(['build.log'], { ctx: withoutWorkingDirectory, exec: exec(), maxInputBytes: 100, task: '' })).kind, 'material_unavailable')
})

test('resolves multiple files in order, including UTF-8 text and an absolute in-workspace path', async t => {
  const { root, ctx } = await workspace(t, { 'a.txt': 'alpha\n', 'nested/b.txt': '错误：证书加载失败\n' })
  const result = ok(await resolveSources(['a.txt', join(root, 'nested/b.txt')], { ctx, exec: exec(), maxInputBytes: 4096, task: '' }))
  assert.deepEqual(result.materials.map(material => material.text), ['alpha\n', '错误：证书加载失败\n'])
  assert.equal(result.materials[1].totalBytes, bytes('错误：证书加载失败\n'))
  assert.equal(result.materials[1].lines, 2)
  assert.equal(result.totalBytes, bytes('alpha\n') + bytes('错误：证书加载失败\n'))
})

test('rejects malformed source lists and entries', async () => {
  const ctx = {}
  const base = { ctx, exec: exec(), maxInputBytes: 100, task: '' }
  for (const sources of [undefined, 'file.txt', [], Array.from({ length: 9 }, () => 'a.txt'), [42], [''],
    ['cs-file-not-a-card'], [{ id: CARD }], [{ id: CARD, part: 0 }], [{ id: CARD, part: 1, extra: true }],
    [{ source: 'read #1', version: 'not-a-digest', observation: 1 }],
    [{ source: 'read #1', version: 'a'.repeat(64), observation: -1 }],
    [{ source: 'read #1', version: 'a'.repeat(64), observation: 1, part: 0 }],
    [{ source: 'read #1', version: 'a'.repeat(64) }]]) {
    assert.equal(failure(await resolveSources(sources, base)).kind, 'invalid_sources', JSON.stringify(sources))
  }
  assert.equal(failure(await resolveSources(['a.txt'], { ...base, task: 7 })).kind, 'invalid_task')
  for (const maxInputBytes of [undefined, 0, -1, 1.5, '10']) {
    assert.equal(failure(await resolveSources(['a.txt'], { ...base, maxInputBytes })).kind, 'invalid_limit')
  }
})

test('rejects paths that escape the workspace by absolute path or dot-dot', async t => {
  const { ctx } = await workspace(t, { 'inside.txt': 'inside' })
  for (const path of ['../outside.txt', '/etc/hosts', 'nested/../../outside.txt']) {
    const error = failure(await resolveSources([path], { ctx, exec: exec(), maxInputBytes: 100, task: '' }))
    assert.equal(error.kind, 'path_outside_workspace', path)
  }
})

test('rejects directories, missing files and non-regular entries', async t => {
  const { ctx } = await workspace(t, { 'dir/keep.txt': 'x', 'file.txt': 'x' })
  assert.equal(failure(await resolveSources(['dir'], { ctx, exec: exec(), maxInputBytes: 100, task: '' })).kind, 'not_regular_file')
  assert.equal(failure(await resolveSources(['missing.txt'], { ctx, exec: exec(), maxInputBytes: 100, task: '' })).kind, 'not_found')
})

test('rejects binary content: NUL bytes and non-UTF-8 bytes', async t => {
  const { ctx } = await workspace(t, { 'nul.log': Buffer.from([0x61, 0x00, 0x62]), 'latin1.log': Buffer.from([0xff, 0xfe, 0x61]) })
  assert.equal(failure(await resolveSources(['nul.log'], { ctx, exec: exec(), maxInputBytes: 100, task: '' })).kind, 'binary_content')
  assert.equal(failure(await resolveSources(['latin1.log'], { ctx, exec: exec(), maxInputBytes: 100, task: '' })).kind, 'binary_content')
})

test('reports material_unavailable when the host filesystem capability is missing', async () => {
  for (const ctx of [{}, { fs: {} }, { workingDirectory: {} }]) {
    const error = failure(await resolveSources(['build.log'], { ctx, exec: exec(), maxInputBytes: 100, task: '' }))
    assert.equal(error.kind, 'material_unavailable')
  }
})

test('aggregates materials and task against maxInputBytes without truncating', async t => {
  const { ctx } = await workspace(t, { 'a.txt': 'abc', 'b.txt': 'defg' })
  const options = { ctx, exec: exec(), task: 'de' }
  const exact = ok(await resolveSources(['a.txt', 'b.txt'], { ...options, maxInputBytes: 3 + 4 + 2 }))
  assert.equal(exact.totalBytes, 9)
  const error = failure(await resolveSources(['a.txt', 'b.txt'], { ...options, maxInputBytes: 8 }))
  assert.equal(error.kind, 'window_exceeded')
  assert.equal(error.maxInputBytes, 8)
  assert.equal(error.totalBytes, 9)
  assert.equal(error.taskBytes, 2)
  assert.equal(error.index, 1)
  assert.equal(error.source, 'b.txt')
})

test('stops reading later sources once the accumulated window is exceeded', async t => {
  // c.bin would fail as binary if it were read; the budget must stop before that.
  const { ctx } = await workspace(t, { 'a.txt': 'abc', 'b.txt': 'defg', 'c.bin': Buffer.from([0x61, 0x00]) })
  const error = failure(await resolveSources(['a.txt', 'b.txt', 'c.bin'], { ctx, exec: exec(), maxInputBytes: 8, task: '' }))
  assert.equal(error.kind, 'window_exceeded')
  assert.equal(error.totalBytes, 9)
  assert.equal(error.remaining, 0)
})

test('responds to an AbortSignal before and during material reads', async t => {
  const { ctx } = await workspace(t, { 'slow.log': 'never read', 'a.txt': 'a' })
  const early = new AbortController()
  early.abort()
  assert.equal(failure(await resolveSources(['a.txt'], { ctx, exec: exec(), maxInputBytes: 100, task: '', signal: early.signal })).kind, 'aborted')
  const during = new AbortController()
  const pending = resolveSources(['slow.log'], { ctx, exec: exec(), maxInputBytes: 100, task: '', signal: during.signal })
  during.abort()
  assert.equal(failure(await pending).kind, 'aborted')
})

test('history resolution responds to an AbortSignal before and during the resolver', async () => {
  const base = { exec: exec(), maxInputBytes: 100, task: '' }
  const material = { source: 'saved', version: 'a'.repeat(64), text: 'saved\n', complete: true }
  const before = new AbortController()
  before.abort()
  const early = await resolveSources([CARD], { ...base, signal: before.signal, resolveHistorySource: async () => material })
  assert.equal(early.status, 'failed')
  assert.equal(early.error.kind, 'aborted')
  const during = new AbortController()
  const late = await resolveSources([CARD], { ...base, signal: during.signal, resolveHistorySource: async () => {
    during.abort()
    return material
  } })
  assert.equal(late.status, 'failed')
  assert.equal(late.error.kind, 'aborted')
})

test('history stubs receive normalized locators and materials carry a uniform shape', async () => {
  const seen = []
  const callExec = exec()
  const resolveHistorySource = async (session, entry) => {
    seen.push([session, entry])
    return { source: 'saved source', version: 'c'.repeat(64), text: 'alpha\nbeta\n', complete: true }
  }
  const result = ok(await resolveSources([CARD, { id: CARD, part: 2 }, { source: 'read #2', version: 'a'.repeat(64), observation: 42 },
    { source: 'read #2', version: 'b'.repeat(64), observation: 43, part: 1 }],
  { exec: callExec, maxInputBytes: 10_000, task: 'task', resolveHistorySource }))
  assert.deepEqual(seen.map(([, entry]) => entry), [
    { kind: 'card', id: CARD },
    { kind: 'card', id: CARD, part: 2 },
    { kind: 'selector', source: 'read #2', version: 'a'.repeat(64), observation: 42 },
    { kind: 'selector', source: 'read #2', version: 'b'.repeat(64), observation: 43, part: 1 },
  ])
  assert(seen.every(([session]) => session === callExec.agent.session))
  for (const material of result.materials) {
    assert.deepEqual(Object.keys(material).sort(), ['complete', 'lines', 'source', 'text', 'textDigest', 'totalBytes', 'version'])
    assert.equal(material.version, 'c'.repeat(64))
    assert.equal(material.textDigest, sha256(material.text))
    assert.equal(material.totalBytes, bytes(material.text))
    assert.equal(material.lines, countLines(material.text))
    assert.equal(material.complete, true)
  }
})

test('history failures map to explicit classifications', async () => {
  const base = { exec: exec(), maxInputBytes: 100, task: '' }
  const run = resolveHistorySource => resolveSources([CARD], { ...base, resolveHistorySource })
  assert.equal(failure(await run(undefined)).reason, 'resolver_missing')
  assert.equal(failure(await resolveSources([CARD], { maxInputBytes: 100, task: '', resolveHistorySource: async () => ({}) })).reason, 'no_session')
  for (const [reason, error] of [
    ['not_in_session', Object.assign(new Error('not here'), { reason: 'not_in_session' })],
    ['version_mismatch', Object.assign(new Error('different version'), { reason: 'version_mismatch' })],
    ['ambiguous', Object.assign(new Error('many'), { reason: 'ambiguous' })],
  ]) {
    const failureInfo = failure(await run(async () => { throw error }))
    assert.equal(failureInfo.kind, 'history_unavailable')
    assert.equal(failureInfo.reason, reason)
    assert.ok(failureInfo.message.includes(error.message))
  }
  const plain = failure(await run(async () => { throw new Error('disk on fire') }))
  assert.equal(plain.reason, 'unavailable')
  assert.match(plain.message, /disk on fire/)
  assert.equal(failure(await run(async () => ({ source: 'x' }))).reason, 'invalid_material')
  assert.equal(failure(await run(async () => ({ text: 'x' }))).reason, 'invalid_material')
})

test('the delegate source slot carries the registered history resolver', async () => {
  const slot = createDelegateSources()
  assert.throws(() => slot.registerHistoryResolver('nope'), /must be a function/)
  slot.registerHistoryResolver(async (_session, entry) => ({ source: entry.id, version: 'd'.repeat(64), text: 'saved\n', complete: true }))
  const result = ok(await slot.resolve([CARD], { exec: exec(), maxInputBytes: 100, task: '' }))
  assert.equal(result.materials[0].source, CARD)
  assert.equal(result.materials[0].text, 'saved\n')
})

async function historySeam(t) {
  const root = await mkdtemp(join(import.meta.dirname, '.delegate-read-seam-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const evidenceDir = join(root, 'cards')
  await mkdir(evidenceDir)
  const { applyFiles } = await import('../session-files.js')
  let resolver
  applyFiles({
    sessions: { get: () => undefined }, get: () => undefined, on() {}, effect() {},
    tools: { register() {} }, inject() {}, logger: { warn() {} },
  }, { finalAnswerTools: [], finalAnswerRetain: {}, enabled: true, autoStage: true, evidenceDir }, {
    resolveSettings: () => () => ({}),
    answerSettings: () => ({ finalAnswerTools: [], retainByTool: {} }),
    registerDelegateHistoryResolver: value => { resolver = value },
  })
  assert.equal(typeof resolver, 'function')
  const sessionId = 'seam-session'
  const key = createHash('sha256').update(sessionId).digest('hex')
  const SINGLE = 'cs-file-55555555-5555-4555-8555-555555555555'
  const LEGACY = 'cs-file-66666666-6666-4666-8666-666666666666'
  const MISMATCH = 'cs-file-77777777-7777-4777-8777-777777777777'
  const contents = {
    [CARD]: [{ type: 'text', text: 'first historical line\nsecond historical line\n' }],
    [CARD_TWO]: [{ type: 'text', text: 'other card\n' }],
    [SINGLE]: [{ type: 'text', text: 'single card\n' }],
    [LEGACY]: [{ type: 'text', text: 'legacy card\n' }],
    [MISMATCH]: [{ type: 'text', text: 'mismatch one\n' }],
    [`${MISMATCH}-two`]: [{ type: 'text', text: 'mismatch two\n' }],
  }
  const digests = Object.fromEntries(Object.entries(contents).map(([id, content]) => [id, sha256(JSON.stringify(content))]))
  const events = new Map([[3, contents[CARD]], [4, contents[CARD_TWO]], [5, contents[SINGLE]], [6, contents[LEGACY]], [7, contents[MISMATCH]], [8, contents[`${MISMATCH}-two`]]])
  const session = {
    id: sessionId,
    seq: 10,
    surface: { nodes: [3, 4, 5, 6, 7, 8] },
    async readEvents(seq) {
      const content = events.get(seq)
      if (!content) return []
      return [{ seq, type: 'tool/result', surfaceOp: 'append', data: { message: { role: 'tool', content } } }]
    },
    deriveEventMessage(event) { return event.data.message },
  }
  await writeFile(join(evidenceDir, `${key}-${CARD}.json`), JSON.stringify({ version: 2, id: CARD, sessionId, results: [
    { seq: 3, part: 1, total: 2, digest: digests[CARD], source: 'fixture #1', content: contents[CARD] },
    { seq: 4, part: 2, total: 2, digest: digests[CARD_TWO], source: 'fixture #1', content: contents[CARD_TWO] },
  ] }))
  await writeFile(join(evidenceDir, `${key}-${SINGLE}.json`), JSON.stringify({ version: 2, id: SINGLE, sessionId, results: [
    { seq: 5, part: 1, total: 1, digest: digests[SINGLE], source: 'single #1', content: contents[SINGLE] },
  ] }))
  await writeFile(join(evidenceDir, `${key}-${LEGACY}.json`), JSON.stringify({
    version: 1, id: LEGACY, sessionId, seq: 6, digest: digests[LEGACY], content: contents[LEGACY],
  }))
  await writeFile(join(evidenceDir, `${key}-${MISMATCH}.json`), JSON.stringify({ version: 2, id: MISMATCH, sessionId, results: [
    { seq: 7, part: 1, total: 1, digest: digests[MISMATCH], source: 'mismatch #1', content: contents[MISMATCH] },
    { seq: 8, part: 2, total: 1, digest: digests[`${MISMATCH}-two`], source: 'mismatch #1', content: contents[`${MISMATCH}-two`] },
  ] }))
  await mkdir(join(evidenceDir, `${key}-observations`), { recursive: true })
  await writeFile(join(evidenceDir, `${key}-observations`, '3.json'), JSON.stringify({
    sessionId, id: CARD, part: 1, observation: 3, source: 'fixture #1', version: digests[CARD],
    confirmed: true, receiptOffset: 0, replacementDigest: 'a'.repeat(64),
  }))
  return { resolver, session, evidenceDir, key, digests, SINGLE, LEGACY, MISMATCH }
}

test('the session-files seam resolves card parts and validates multi-part materials', async t => {
  const { resolver, session, digests, SINGLE } = await historySeam(t)
  const run = entry => resolver(session, entry)
  const ambiguous = await run({ kind: 'card', id: CARD }).then(() => undefined, error => error)
  assert.equal(ambiguous.reason, 'ambiguous')
  const first = await run({ kind: 'card', id: CARD, part: 1 })
  assert.equal(first.source, 'fixture #1')
  assert.equal(first.text, 'first historical line\nsecond historical line\n')
  assert.equal(first.version, digests[CARD], 'history keeps the verified display version')
  assert.equal(first.complete, false, 'one part of a multi-part display is not complete')
  const second = await run({ kind: 'card', id: CARD, part: 2 })
  assert.equal(second.version, digests[CARD_TWO])
  assert.notEqual(first.version, second.version)
  assert.equal(sha256(second.text), sha256('other card\n'))
  const single = await run({ kind: 'card', id: SINGLE })
  assert.equal(single.complete, true, 'a one-part display is complete')
  assert.equal(single.version, digests[SINGLE])
  const missingPart = await run({ kind: 'card', id: CARD, part: 3 }).then(() => undefined, error => error)
  assert.equal(missingPart.reason, 'part_not_found')
})

test('v1 cards are complete and inconsistent part totals stay conservative', async t => {
  const { resolver, session, digests, LEGACY, MISMATCH } = await historySeam(t)
  const legacy = await resolver(session, { kind: 'card', id: LEGACY })
  assert.equal(legacy.complete, true, 'a v1 single-part card has no total field but is complete')
  assert.equal(legacy.version, digests[LEGACY])
  assert.equal(legacy.source, LEGACY)
  const mismatch = await resolver(session, { kind: 'card', id: MISMATCH, part: 1 })
  assert.equal(mismatch.complete, false, 'one result claiming total 1 while another part exists is not complete')
})

test('the session-files seam resolves selectors and rejects version mismatches', async t => {
  const { resolver, session, digests } = await historySeam(t)
  const route = { kind: 'selector', source: 'fixture #1', version: digests[CARD], observation: 3, part: 1 }
  const material = await resolver(session, route)
  assert.equal(material.source, 'fixture #1')
  assert.equal(material.text, 'first historical line\nsecond historical line\n')
  assert.equal(material.version, digests[CARD])
  const mismatch = await resolver(session, { ...route, version: 'b'.repeat(64) }).then(() => undefined, error => error)
  assert.equal(mismatch.reason, 'version_mismatch')
})

test('the session-files seam refuses cards outside this session and damaged cards', async t => {
  const { resolver, session, evidenceDir, key } = await historySeam(t)
  const foreign = await resolver(session, { kind: 'card', id: 'cs-file-33333333-3333-4333-8333-333333333333' }).then(() => undefined, error => error)
  assert.equal(foreign.reason, 'not_in_session')
  await writeFile(join(evidenceDir, `${key}-${CARD_TWO}.json`), JSON.stringify({ version: 2, id: CARD_TWO, sessionId: 'another-session', results: [] }))
  const invalid = await resolver(session, { kind: 'card', id: CARD_TWO }).then(() => undefined, error => error)
  assert.equal(invalid.reason, 'invalid')
  const damaged = 'cs-file-44444444-4444-4444-8444-444444444444'
  await writeFile(join(evidenceDir, `${key}-${damaged}.json`), JSON.stringify({ version: 2, id: damaged, sessionId: session.id, results: [
    { seq: 3, part: 1, digest: 'c'.repeat(64), source: 'fixture #1', content: [{ type: 'text', text: 'tampered' }] },
  ] }))
  const unavailable = await resolver(session, { kind: 'card', id: damaged }).then(() => undefined, error => error)
  assert.equal(unavailable.reason, 'unavailable')
})

test('delegate materials over the real seam are stable across repeated resolution', async t => {
  const { resolver, session, digests } = await historySeam(t)
  const run = async part => ok(await resolveSources([{ id: CARD, part }], { exec: { agent: { session } }, maxInputBytes: 4096, task: 'summarize', resolveHistorySource: resolver }))
  const first = await run(1)
  const second = await run(1)
  assert.deepEqual(first.materials, second.materials)
  assert.equal(first.materials[0].version, digests[CARD])
  assert.equal(first.materials[0].textDigest, sha256(first.materials[0].text))
  const other = await run(2)
  assert.equal(other.materials[0].source, first.materials[0].source)
  assert.equal(other.materials[0].version, digests[CARD_TWO])
  assert.notEqual(other.materials[0].version, first.materials[0].version)
})

test('a sandbox denial is classified as a denied path', async t => {
  const { ctx } = await workspace(t, { 'secret.txt': 'x' })
  const denied = { ...ctx, fs: { ...ctx.fs, async resolve() { throw Object.assign(new Error('denied'), { code: 'FS_SANDBOX_DENIED' }) } } }
  const error = failure(await resolveSources(['secret.txt'], { ctx: denied, exec: exec(), maxInputBytes: 100, task: '' }))
  assert.equal(error.kind, 'path_denied')
})
