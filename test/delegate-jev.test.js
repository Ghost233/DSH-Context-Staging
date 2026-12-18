import assert from 'node:assert/strict'
import test from 'node:test'
import { splitDisplayLines } from '../delegate-read.js'
import {
  chunkMaterials, filterDelegateMaterials, findAnchorChunks, jevDefaults, mergeUsage, requestJevScreening, resolveJevSettings,
} from '../delegate-jev.js'

const material = (text, source = 'notes.txt', overrides = {}) => ({
  source, version: 'a'.repeat(64), textDigest: 'a'.repeat(64), totalBytes: Buffer.byteLength(text, 'utf8'),
  text, lines: splitDisplayLines(text).length, complete: true, ...overrides,
})

const jevSettings = (overrides = {}) => ({ ...jevDefaults, enabled: true, minInputBytes: 1, chunkBytes: 512, ...overrides })
const settings = (overrides = {}) => ({ jev: jevSettings(overrides) })

// Six ~188-byte lines: with 512-byte chunks that is three chunks of two lines.
const SIX_LINES = [1, 2, 3, 4, 5, 6].map(index => `line-${index} ${'x'.repeat(180)}\n`).join('')

function jsonResponse(value, { status = 200, contentType = 'application/json' } = {}) {
  return { status, headers: { get: name => (String(name).toLowerCase() === 'content-type' ? contentType : null) },
    json: async () => value }
}

function recordingFetch(handler) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return handler(url, init, calls.length)
  }
  return { calls, fetchImpl }
}

const answersFor = (choices, extra = {}) => jsonResponse({ answers: Object.fromEntries(
  Object.entries(choices).map(([id, choice]) => [id, { choice }])), ...extra })

test('jev settings default to disabled and validate every field', () => {
  assert.deepEqual(resolveJevSettings(undefined), jevDefaults)
  assert.deepEqual(resolveJevSettings({}), jevDefaults)
  assert.equal(jevDefaults.enabled, false)
  assert.equal(jevDefaults.endpoint, 'http://127.0.0.1:3425/v1/systemone')
  assert.equal(jevDefaults.model, 'group/jev')
  assert.equal(jevDefaults.apiKeyEnv, 'MAGPIE_GATEWAY_KEY')
  assert.equal(resolveJevSettings({ enabled: true, chunkBytes: 1024 }).chunkBytes, 1024)
  for (const value of [null, [], 'nope', 3]) assert.throws(() => resolveJevSettings(value), /jev must be an object/)
  // Only plain objects are accepted; class instances would smuggle extra state.
  for (const value of [new Date(), new Map(), new Set(), Object.create({}), new (class Options {})()]) {
    assert.throws(() => resolveJevSettings(value), /jev must be a plain object/, Object.prototype.toString.call(value))
  }
  assert.equal(resolveJevSettings(Object.assign(Object.create(null), { enabled: true })).enabled, true)
  assert.throws(() => resolveJevSettings({ unknown: 1 }), /Unknown delegateRead\.jev setting: unknown/)
  assert.throws(() => resolveJevSettings({ enabled: 'yes' }), /enabled must be boolean/)
  for (const endpoint of ['http://example.com/v1/systemone', 'http://user:pass@127.0.0.1:3425/x',
    'http://127.0.0.1:3425/x?q=1', 'http://127.0.0.1:3425/x#frag', 'ftp://127.0.0.1/x', 'not a url']) {
    assert.throws(() => resolveJevSettings({ endpoint }), /endpoint must be a loopback HTTP\(S\) URL/, endpoint)
  }
  for (const endpoint of ['http://127.0.0.1:3425/v1/systemone', 'https://localhost:8443/v1/systemone', 'http://[::1]:3425/v1/systemone']) {
    assert.equal(resolveJevSettings({ endpoint }).endpoint, endpoint)
  }
  for (const key of ['model', 'apiKeyEnv']) {
    for (const value of ['', '   ', 1]) assert.throws(() => resolveJevSettings({ [key]: value }), /must be a non-empty string/)
  }
  for (const key of ['timeoutMs', 'minInputBytes', 'chunkBytes', 'maxCandidates']) {
    for (const value of [0, -1, 1.5, '1', null]) assert.throws(() => resolveJevSettings({ [key]: value }), /must be a positive integer/, `${key}=${String(value)}`)
  }
  assert.throws(() => resolveJevSettings({ timeoutMs: 2 ** 31 }), /must not exceed/)
  assert.throws(() => resolveJevSettings({ chunkBytes: 511 }), /at least 512/)
  assert.throws(() => resolveJevSettings({ maxCandidates: 65 }), /must not exceed 64/)
})

test('chunks keep 1-based display lines, UTF-8 byte budgets and never split a line', () => {
  const text = '第一行\nsecond line\n'
  const chunks = chunkMaterials([material(text)], { chunkBytes: 12 })
  assert.deepEqual(chunks.map(({ id, startLine, endLine, text: chunkText, bytes }) => ({ id, startLine, endLine, text: chunkText, bytes })), [
    { id: 'm1-c1', startLine: 1, endLine: 1, text: '第一行', bytes: Buffer.byteLength('第一行') },
    { id: 'm1-c2', startLine: 2, endLine: 3, text: 'second line\n', bytes: Buffer.byteLength('second line\n') },
  ])
  const display = splitDisplayLines(text)
  for (const chunk of chunks) {
    assert.equal(chunk.text, display.slice(chunk.startLine - 1, chunk.endLine).join('\n'), 'Chunk text is exactly its display lines')
    assert.equal(chunk.bytes, Buffer.byteLength(chunk.text))
  }
  // A line longer than the budget is its own chunk instead of being split.
  const long = `${'x'.repeat(600)}\na\n`
  const longChunks = chunkMaterials([material(long)], { chunkBytes: 512 })
  assert.deepEqual(longChunks.map(chunk => [chunk.startLine, chunk.endLine, chunk.bytes]), [[1, 1, 600], [2, 3, 2]])
  // Every material restarts at line 1 and gets a unique id.
  const two = chunkMaterials([material('a\n', 'a.txt'), material('b\n', 'b.txt')], { chunkBytes: 512 })
  assert.deepEqual(two.map(chunk => [chunk.id, chunk.source, chunk.startLine, chunk.endLine]),
    [['m1-c1', 'a.txt', 1, 2], ['m2-c1', 'b.txt', 1, 2]])
})

test('anchors keep log markers, hidden markers, quoted literals and technical identifiers', () => {
  const chunks = [
    { id: 'warn', source: 'a', version: 'v', startLine: 1, endLine: 1, text: '2026 WARN disk low\n', bytes: 18 },
    { id: 'hidden', source: 'a', version: 'v', startLine: 2, endLine: 2, text: 'hidden field\n', bytes: 13 },
    { id: 'error-code', source: 'a', version: 'v', startLine: 3, endLine: 3, text: 'failed with E1234\n', bytes: 16 },
    { id: 'quoted', source: 'a', version: 'v', startLine: 4, endLine: 4, text: 'the exact marker phrase\n', bytes: 23 },
    { id: 'identifier', source: 'a', version: 'v', startLine: 5, endLine: 5, text: 'see src/index.js and foo_bar\n', bytes: 26 },
    { id: 'plain', source: 'a', version: 'v', startLine: 6, endLine: 6, text: 'ordinary prose only\n', bytes: 21 },
  ]
  const anchors = findAnchorChunks(chunks, 'check "exact marker" in src/index.js and foo_bar; source version JSON')
  assert.deepEqual([...anchors].sort(), ['error-code', 'hidden', 'identifier', 'quoted', 'warn'])
  // Schema words and plain words never anchor a chunk.
  const plain = chunks.filter(chunk => chunk.id === 'plain')
  assert.equal(findAnchorChunks(plain, 'summarize source version line quote status summary evidence gaps JSON true false').size, 0)
  assert.equal(findAnchorChunks(chunks, 'a token abc1234').has('plain'), false)
})

test('screening is skipped without a request for disabled, small and fully anchored material', async () => {
  const { calls, fetchImpl } = recordingFetch(() => answersFor({}))
  const disabled = await filterDelegateMaterials([material(SIX_LINES)], { task: 'q', settings: settings({ enabled: false }), fetchImpl })
  assert.equal(disabled.mode, 'disabled')
  assert.equal(disabled.metrics.called, false)
  const small = await filterDelegateMaterials([material('short\n')], { task: 'q', settings: settings({ minInputBytes: 16384 }), fetchImpl })
  assert.equal(small.mode, 'skipped')
  assert.equal(small.reason, 'small_material')
  const twoChunks = await filterDelegateMaterials([material(`${'a'.repeat(600)}\n${'b'.repeat(600)}`)],
    { task: 'q', settings: settings({ chunkBytes: 512 }), fetchImpl })
  assert.equal(twoChunks.mode, 'skipped')
  assert.equal(twoChunks.reason, 'small_material')
  const anchoredText = ['ERROR one', 'ERROR two', 'ERROR three', 'ERROR four'].map(line => `${line}\n`).join('')
  const anchored = await filterDelegateMaterials([material(anchoredText)], { task: 'q', settings: settings({ chunkBytes: 16 }), fetchImpl })
  assert.equal(anchored.mode, 'skipped')
  assert.equal(anchored.reason, 'all_anchored')
  assert.equal(calls.length, 0, 'No JEV request for any skipped mode')
})

test('too many candidates falls back without a request', async () => {
  const { calls, fetchImpl } = recordingFetch(() => answersFor({}))
  const result = await filterDelegateMaterials([material(SIX_LINES)], { task: 'q', settings: settings({ maxCandidates: 2 }), fetchImpl })
  assert.equal(result.mode, 'fallback')
  assert.equal(result.fallbackReason, 'too_many_candidates')
  assert.equal(result.metrics.called, false)
  assert.equal(calls.length, 0)
  assert.equal(result.materials[0].text, SIX_LINES, 'Fallback keeps the full material')
})

test('one SystemOne request carries the task, candidates, questions and bearer key', async () => {
  const { calls, fetchImpl } = recordingFetch((_url, _init, call) => call === 1
    ? answersFor({ 'm1-c1': 'include', 'm1-c2': 'include', 'm1-c3': 'include' }, { model: 'group/jev-2026', usage: { inputTokens: 3 } })
    : assert.fail('exactly one JEV request'))
  const result = await filterDelegateMaterials([material(SIX_LINES)], {
    task: 'Which lines matter?', settings: settings(), fetchImpl, env: { MAGPIE_GATEWAY_KEY: 'secret-key' },
  })
  assert.equal(result.mode, 'skipped')
  assert.equal(result.reason, 'no_omissions')
  assert.equal(result.metrics.called, true)
  assert.equal(calls.length, 1)
  const [{ url, init }] = calls
  assert.equal(url, jevDefaults.endpoint)
  assert.equal(init.method, 'POST')
  assert.equal(init.redirect, 'error')
  assert.equal(init.headers['content-type'], 'application/json')
  assert.equal(init.headers.authorization, 'Bearer secret-key')
  assert.ok(init.signal)
  const body = JSON.parse(init.body)
  assert.equal(body.model, 'group/jev')
  assert.deepEqual(body.state.task, 'Which lines matter?')
  assert.deepEqual(body.state.candidates.map(candidate => candidate.id), ['m1-c1', 'm1-c2', 'm1-c3'])
  assert.equal(body.state.alreadyKeptAnchors, 0)
  assert.match(body.questions['m1-c1'].instructions, /already kept/i)
  assert.match(body.questions['m1-c1'].instructions, /exclude/i)
  for (const candidate of body.state.candidates) {
    assert.equal(typeof candidate.text, 'string')
    assert.ok(Number.isSafeInteger(candidate.startLine) && Number.isSafeInteger(candidate.endLine))
  }
  for (const id of ['m1-c1', 'm1-c2', 'm1-c3']) {
    assert.equal(body.questions[id].type, 'choice')
    assert.equal(typeof body.questions[id].instructions, 'string')
    for (const key of ['include', 'exclude', 'uncertain']) assert.equal(typeof body.questions[id].criteria[key], 'string')
  }
  assert.equal(result.metrics.responseModel, 'group/jev-2026')
  assert.deepEqual(result.metrics.usage, { inputTokens: 3 })
  // Without an environment key the gateway default is used.
  const fallbackKey = recordingFetch(() => answersFor({ 'm1-c1': 'include', 'm1-c2': 'include', 'm1-c3': 'include' }))
  await filterDelegateMaterials([material(SIX_LINES)], { task: 'q', settings: settings(), fetchImpl: fallbackKey.fetchImpl, env: {} })
  assert.equal(fallbackKey.calls[0].init.headers.authorization, 'Bearer magpie')
})

test('excluded chunks are omitted, include and uncertain chunks are kept', async () => {
  const { fetchImpl } = recordingFetch(() => answersFor({ 'm1-c1': 'include', 'm1-c2': 'uncertain', 'm1-c3': 'exclude' }))
  const source = material(SIX_LINES)
  const result = await filterDelegateMaterials([source], { task: 'summarize', settings: settings(), fetchImpl })
  assert.equal(result.mode, 'filtered')
  const [filtered] = result.materials
  assert.deepEqual(filtered.includedRanges, [[1, 4]])
  assert.deepEqual(filtered.omittedRanges, [[5, 7]])
  const chunks = chunkMaterials([source], { chunkBytes: 512 })
  // Kept display lines are joined with \n, so the separator between adjacent
  // kept chunks also counts.
  const expectedIncluded = Buffer.byteLength([chunks[0].text, chunks[1].text].join('\n'), 'utf8')
  assert.equal(filtered.includedBytes, expectedIncluded)
  assert.equal(expectedIncluded, chunks[0].bytes + chunks[1].bytes + 1)
  assert.ok(filtered.includedBytes < source.totalBytes)
  assert.deepEqual(result.metrics.includedCount, 2)
  assert.equal(result.metrics.uncertainCount, 1)
  assert.equal(result.metrics.excludedCount, 1)
  assert.equal(result.metrics.inputBytesBefore, source.totalBytes)
  assert.equal(result.metrics.inputBytesAfter, filtered.includedBytes)
  assert.match(result.gaps.join('\n'), /JEV screening omitted unselected lines 5-7 of "notes\.txt"; those lines were not read by the auxiliary model\./)
})

test('anchored chunks are always kept even without a JEV answer', async () => {
  const { calls, fetchImpl } = recordingFetch(() => answersFor({ 'm1-c1': 'exclude', 'm1-c3': 'uncertain' }))
  const result = await filterDelegateMaterials([material(SIX_LINES)], { task: 'inspect "line-3"', settings: settings(), fetchImpl })
  assert.equal(JSON.parse(calls[0].init.body).state.alreadyKeptAnchors, 1, 'Anchors are reported as already kept')
  assert.equal(result.mode, 'filtered')
  assert.deepEqual(result.materials[0].includedRanges, [[3, 7]])
  assert.deepEqual(result.materials[0].omittedRanges, [[1, 2]])
  assert.equal(result.metrics.anchorCount, 1)
})

test('anchors alone justify omitting every non-anchor candidate', async () => {
  const { fetchImpl } = recordingFetch(() => answersFor({ 'm1-c2': 'exclude' }))
  const source = material(SIX_LINES)
  const result = await filterDelegateMaterials([source], { task: 'check "line-1" and "line-5"', settings: settings(), fetchImpl })
  // Excluding every candidate is the ideal outcome when anchors already kept
  // the relevant lines: only a completely empty selection falls back.
  assert.equal(result.mode, 'filtered')
  assert.deepEqual(result.materials[0].includedRanges, [[1, 2], [5, 7]])
  assert.deepEqual(result.materials[0].omittedRanges, [[3, 4]])
  const lines = splitDisplayLines(SIX_LINES)
  const expected = Buffer.byteLength(lines.slice(0, 2).join('\n'), 'utf8') +
    Buffer.byteLength(lines.slice(4, 7).join('\n'), 'utf8')
  assert.equal(result.materials[0].includedBytes, expected)
  // One separator at the omitted boundary must not be counted between ranges.
  const chunks = chunkMaterials([source], { chunkBytes: 512 })
  const keptChunks = [chunks[0], chunks[2]]
  assert.equal(Buffer.byteLength(keptChunks.map(chunk => chunk.text).join('\n'), 'utf8'), expected + 1)
  assert.equal(result.metrics.inputBytesAfter, expected)
  assert.match(result.gaps.join('\n'), /JEV screening omitted unselected lines 3-4 of "notes\.txt"/)
})

test('timeouts, cancellation, HTTP, JSON and protocol failures fall back to the full material', async () => {
  const hanging = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
  })
  const timeout = await filterDelegateMaterials([material(SIX_LINES)], { task: 'q', settings: settings({ timeoutMs: 20 }), fetchImpl: hanging })
  assert.equal(timeout.mode, 'fallback')
  assert.equal(timeout.fallbackReason, 'timeout')
  assert.equal(timeout.materials[0].text, SIX_LINES)
  const controller = new AbortController()
  const pending = filterDelegateMaterials([material(SIX_LINES)], { task: 'q', settings: settings({ timeoutMs: 5000 }), fetchImpl: hanging, signal: controller.signal })
  setTimeout(() => controller.abort(), 10)
  const aborted = await pending
  assert.equal(aborted.mode, 'fallback')
  assert.equal(aborted.fallbackReason, 'aborted')
  const cases = [
    [() => jsonResponse({}, { status: 500 }), 'http'],
    [() => ({ status: 200, headers: { get: () => 'application/json' }, json: async () => { throw new Error('bad json') } }), 'protocol'],
    [() => jsonResponse({ answers: {} }), 'protocol'],
    [() => answersFor({ 'm1-c1': 'maybe', 'm1-c2': 'include', 'm1-c3': 'include' }), 'protocol'],
    [() => jsonResponse({ answers: { 'm1-c1': { choice: 'include' } } }), 'protocol'],
    [() => jsonResponse({ answers: { 'm1-c1': { choice: 'exclude' }, 'm1-c2': { choice: 'exclude' }, 'm1-c3': { choice: 'exclude' } } }), 'all_excluded'],
  ]
  for (const [handler, reason] of cases) {
    const result = await filterDelegateMaterials([material(SIX_LINES)], { task: 'q', settings: settings(), fetchImpl: handler })
    assert.equal(result.mode, 'fallback', reason)
    assert.equal(result.fallbackReason, reason)
    assert.equal(result.materials[0].text, SIX_LINES)
  }
  // An SSE body is rejected even with a 200 status.
  const sse = await filterDelegateMaterials([material(SIX_LINES)], { task: 'q', settings: settings(),
    fetchImpl: () => jsonResponse({ answers: {} }, { contentType: 'text/event-stream' }) })
  assert.equal(sse.mode, 'fallback')
  assert.equal(sse.fallbackReason, 'protocol')
})

test('the request deadline timer is always cleared', async () => {
  const originalClear = globalThis.clearTimeout
  let cleared = 0
  globalThis.clearTimeout = (...args) => { cleared += 1; return originalClear(...args) }
  try {
    const { fetchImpl } = recordingFetch(() => answersFor({ 'm1-c1': 'include', 'm1-c2': 'include', 'm1-c3': 'include' }))
    await filterDelegateMaterials([material(SIX_LINES)], { task: 'q', settings: settings({ timeoutMs: 60000 }), fetchImpl })
  } finally {
    globalThis.clearTimeout = originalClear
  }
  assert.equal(cleared, 1)
})

test('requestJevScreening reports a structured failure instead of throwing', async () => {
  const chunks = chunkMaterials([material(SIX_LINES)], { chunkBytes: 512 })
  const failure = await requestJevScreening({ chunks, task: 'q', settings: jevSettings(),
    fetchImpl: async () => { throw new Error('connection refused') } })
  assert.equal(failure.ok, false)
  assert.equal(failure.reason, 'network')
  assert.match(failure.message, /connection refused/)
  const success = await requestJevScreening({ chunks, task: 'q', settings: jevSettings(),
    fetchImpl: async () => answersFor({ 'm1-c1': 'include', 'm1-c2': 'exclude', 'm1-c3': 'uncertain' }) })
  assert.equal(success.ok, true)
  assert.deepEqual(success.choices, { 'm1-c1': 'include', 'm1-c2': 'exclude', 'm1-c3': 'uncertain' })
})

test('filterDelegateMaterials joins multiple omitted ranges per material and normalizes jev usage (#151)', async () => {
  const { fetchImpl } = recordingFetch(() => answersFor(
    { 'm1-c1': 'exclude', 'm1-c2': 'include', 'm1-c3': 'exclude', 'm2-c1': 'include', 'm2-c2': 'exclude', 'm2-c3': 'include' },
    {
      model: 'group/jev-2026',
      usage: {
        input_tokens: 558, output_tokens: 41, cache_read_tokens: 100,
        cost: 0.0000117, is_byok: false, cost_details: { upstream_inference_cost: 0.0000234 },
      },
    },
  ))
  const first = material(SIX_LINES, 'a.log')
  const second = material(SIX_LINES, 'b.log')
  const result = await filterDelegateMaterials([first, second], { task: 'summarize', settings: settings(), fetchImpl })
  assert.equal(result.mode, 'filtered')
  assert.deepEqual(result.materials[0].omittedRanges, [[1, 2], [5, 7]])
  assert.deepEqual(result.materials[1].omittedRanges, [[3, 4]])
  assert.deepEqual(result.gaps, [
    'JEV screening omitted unselected lines 1-2, 5-7 of "a.log"; those lines were not read by the auxiliary model.',
    'JEV screening omitted unselected lines 3-4 of "b.log"; those lines were not read by the auxiliary model.',
  ])
  assert.deepEqual(result.metrics.usage, { inputTokens: 558, outputTokens: 41, cacheReadTokens: 100, totalTokens: 599 })
  assert.equal(Object.keys(result.metrics.usage).some(k => k.includes('_')), false)

  // Single material with multiple omitted ranges emits exactly one joined gap.
  const single = await filterDelegateMaterials([first], {
    task: 'summarize', settings: settings(),
    fetchImpl: () => answersFor({ 'm1-c1': 'exclude', 'm1-c2': 'include', 'm1-c3': 'exclude' }),
  })
  assert.deepEqual(single.gaps, [
    'JEV screening omitted unselected lines 1-2, 5-7 of "a.log"; those lines were not read by the auxiliary model.',
  ])

  // Distinct values for both spellings: camelCase wins without double counting.
  const both = await filterDelegateMaterials([first], {
    task: 'q', settings: settings(),
    fetchImpl: () => answersFor({ 'm1-c1': 'include', 'm1-c2': 'include', 'm1-c3': 'include' },
      { usage: { input_tokens: 9, inputTokens: 5, total_tokens: 5, cost: 0.01 } }),
  })
  assert.deepEqual(both.metrics.usage, { inputTokens: 5, totalTokens: 5 })

  const empty = await filterDelegateMaterials([first], {
    task: 'q', settings: settings(),
    fetchImpl: () => answersFor({ 'm1-c1': 'include', 'm1-c2': 'include', 'm1-c3': 'include' },
      { usage: { cost: 0.01, is_byok: false, cost_details: { x: 1 }, input_tokens: 'bad' } }),
  })
  assert.equal(Object.hasOwn(empty.metrics, 'usage'), false)

  // Direct mergeUsage edge cases: fallback on null/undefined/NaN camelCase, non-empty target preservation, empty target -> undefined.
  assert.deepEqual(mergeUsage(undefined, { inputTokens: null, input_tokens: 5 }), { inputTokens: 5 })
  assert.deepEqual(mergeUsage(undefined, { inputTokens: undefined, input_tokens: 5 }), { inputTokens: 5 })
  assert.deepEqual(mergeUsage(undefined, { inputTokens: NaN, input_tokens: 5, outputTokens: Infinity }), { inputTokens: 5 })
  assert.equal(mergeUsage(undefined, { inputTokens: NaN, outputTokens: Infinity }), undefined)
  assert.equal(mergeUsage({}, { cost: 0.1 }), undefined)
  assert.equal(mergeUsage(null, null), undefined)
  assert.deepEqual(mergeUsage({ inputTokens: 5 }, { cost: 0.1, is_byok: false }), { inputTokens: 5 })
  assert.deepEqual(mergeUsage(undefined, { inputTokens: 5, outputTokens: 0 }), { inputTokens: 5, outputTokens: 0, totalTokens: 5 })
})
