import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { apply } from '../index.js'
import { countLines } from '../delegate-read.js'
import { createDelegateReadTool, delegateReadToolName } from '../delegate-read-tool.js'

const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex')
const material = (text, source) => ({ source, version: sha256(text), textDigest: sha256(text),
  totalBytes: Buffer.byteLength(text, 'utf8'), text, lines: countLines(text), complete: true })

const SETTINGS = { enabled: true, provider: 'fixture', model: 'small', maxInputBytes: 65536,
  maxOutputTokens: 256, timeoutMs: 5000, reasoningEffort: 'low' }
const EXEC = { agent: { session: { id: 'ptc-session' } } }

function chunksFor(value, { delayMs = 0, usage } = {}) {
  const text = JSON.stringify(value)
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    ...(delayMs > 0 ? [{ type: 'text-delta', index: 0, text: '', delayMs }] : []),
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    ...(usage ? [{ type: 'usage', usage }] : []),
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function concurrentLlm(respond) {
  let active = 0
  let maxActive = 0
  let pendingTimers = 0
  return {
    get maxActive() { return maxActive },
    get active() { return active },
    get pendingTimers() { return pendingTimers },
    async prepareCall(config, signal, configure) {
      const controls = configure ? configure({ ...config }, { id: config.model, reasoning: { efforts: [{ id: 'low' }] } }) : config
      return {
        config: { ...config, ...controls },
        async *stream(options) {
          active += 1
          maxActive = Math.max(maxActive, active)
          try {
            const chunks = respond(options)
            for (const chunk of chunks) {
              if (options.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
              if (chunk.delayMs) await new Promise((resolve, reject) => {
                pendingTimers += 1
                const done = () => { pendingTimers -= 1; options.signal?.removeEventListener('abort', onAbort) }
                const onAbort = () => { clearTimeout(t); done(); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })) }
                const t = setTimeout(() => { done(); resolve() }, chunk.delayMs)
                options.signal?.addEventListener('abort', onAbort, { once: true })
              })
              else yield chunk
            }
          } finally { active -= 1 }
        },
      }
    },
  }
}

// Minimal recursive validator for the keywords used by delegateOutputSchema.
function validateSchema(value, schema, path = '$') {
  const errors = []
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${path}: not in enum`)
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [`${path}: expected object`]
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) errors.push(`${path}.${key}: missing required`)
    for (const [key, val] of Object.entries(value)) {
      if (schema.properties?.[key]) errors.push(...validateSchema(val, schema.properties[key], `${path}.${key}`))
      else if (schema.additionalProperties === false) errors.push(`${path}.${key}: unexpected property`)
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) return [`${path}: expected array`]
    if (schema.items) value.forEach((item, i) => errors.push(...validateSchema(item, schema.items, `${path}[${i}]`)))
  } else if (schema.type === 'integer') {
    if (!Number.isSafeInteger(value)) errors.push(`${path}: expected integer`)
  } else if (schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) errors.push(`${path}: expected number`)
  } else if (schema.type === 'string') {
    if (typeof value !== 'string') errors.push(`${path}: expected string`)
  } else if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') errors.push(`${path}: expected boolean`)
  }
  return errors
}

test('delegate read tool opts into host concurrency safety', () => {
  const llm = concurrentLlm(() => [])
  const tool = createDelegateReadTool({ ctx: { llm }, sources: { resolve: async () => ({ status: 'ok', materials: [] }) }, settings: SETTINGS })
  assert.equal(typeof tool.isConcurrencySafe, 'function', 'isConcurrencySafe must be declared for PTC parallel dispatch')
  assert.equal(tool.isConcurrencySafe({ sources: ['a.log'], task: 'x' }), true)
})

test('output.schema validates every canonical success, failure and JEV return shape', async () => {
  const probe = createDelegateReadTool({ ctx: { llm: concurrentLlm(() => []) }, sources: { resolve: async () => ({}) }, settings: SETTINGS })
  assert.deepEqual(probe.output.schema.properties?.status?.enum, ['confirmed', 'partial', 'unconfirmed', 'failed'], 'PTC SDK needs a typed status enum, not a loose object')
  const m1 = material('alpha\nbeta\n', 'notes.txt')
  const jevMetrics = { called: true, requestedModel: 'group/jev', candidateCount: 4, anchorCount: 1,
    includedCount: 3, uncertainCount: 0, excludedCount: 1, inputBytesBefore: 20000, inputBytesAfter: 12000,
    elapsedMs: 280, responseModel: 'gpt-6-luna', usage: { inputTokens: 4000, outputTokens: 0 }, fallbackReason: undefined }
  delete jevMetrics.fallbackReason
  const outputs = [
    { status: 'confirmed', summary: 'ok', evidence: [{ source: 'notes.txt', version: m1.version, line: 2, endLine: 2, quote: 'beta', verified: true }],
      coverage: [{ source: 'notes.txt', totalBytes: m1.totalBytes, includedBytes: m1.totalBytes, complete: true }], gaps: [], finish: 'stop',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cacheReadTokens: 4, cacheWriteTokens: 0, reasoningTokens: 1 } },
    { status: 'partial', summary: 'part', evidence: [], coverage: [{ source: 'a.log', totalBytes: 20000, includedBytes: 12000, complete: true, filtered: true, omittedRanges: [[3, 8], [12, 20]] }],
      gaps: ['missing'], jev: jevMetrics, finish: 'max-tokens' },
    { status: 'unconfirmed', summary: 'no', evidence: [], coverage: [], gaps: [] },
    { status: 'failed', summary: '', evidence: [], coverage: [], gaps: [], error: { kind: 'window_exceeded', message: 'too big' } },
    { status: 'failed', summary: '', evidence: [], coverage: [], gaps: ['jev timeout'], error: { kind: 'rate_limit', message: '429', retryAfterMs: 1000 }, jev: { ...jevMetrics, fallbackReason: 'http_429' } },
    // jev.usage is an unmodified pass-through of the upstream SystemOne usage
    // payload (see delegate-jev.js and delegate-jev.test.js), not host TokenUsage.
    { status: 'confirmed', summary: 'jev partial usage', evidence: [], coverage: [], gaps: [], jev: { ...jevMetrics, usage: { inputTokens: 3 } } },
    { status: 'confirmed', summary: 'jev snake_case usage', evidence: [], coverage: [], gaps: [], jev: { ...jevMetrics, usage: { input_tokens: 120, output_tokens: 0, total_tokens: 120 } } },
  ]
  let idx = 0
  const llm = concurrentLlm(() => chunksFor(outputs[idx++]))
  const tool = createDelegateReadTool({ ctx: { llm }, sources: { resolve: async () => ({ status: 'ok', materials: [m1] }) }, settings: SETTINGS })
  for (const expected of outputs) {
    assert.deepEqual(validateSchema(expected, tool.output.schema), [], 'schema rejected producer shape: ' + JSON.stringify(expected))
    const actual = await tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
    assert.deepEqual(validateSchema(actual, tool.output.schema), [], 'schema rejected canonical output: ' + JSON.stringify(actual))
    const rendered = tool.output.render({}, actual)
    assert.deepEqual(JSON.parse(rendered[0].text), actual)
  }
  // End-to-end with JEV enabled and a SystemOne payload whose usage is a
  // partial pass-through object ({ inputTokens: 3 }, as in delegate-jev.test.js).
  const m6 = material('alpha\nbeta\ngamma\ndelta\nepsilon\nzeta\n', 'notes.txt')
  const jevLlm = concurrentLlm(() => chunksFor({ status: 'confirmed', summary: 'ok', evidence: [{ source: 'notes.txt', version: m6.version, line: 2, endLine: 2, quote: 'beta' }], gaps: [] }))
  const prevKey = process.env.PTC_TEST_JEV_KEY
  process.env.PTC_TEST_JEV_KEY = 'test-key'
  let jevActual
  try {
    const jevTool = createDelegateReadTool({
      ctx: { llm: jevLlm }, settings: { ...SETTINGS, jev: { enabled: true, endpoint: 'http://127.0.0.1:9/v1/systemone', model: 'group/jev', apiKeyEnv: 'PTC_TEST_JEV_KEY', timeoutMs: 5000, minInputBytes: 1, chunkBytes: 4, maxCandidates: 8 } },
      sources: { resolve: async () => ({ status: 'ok', materials: [m6] }) },
      fetchImpl: async (_url, init) => {
        const req = JSON.parse(init.body)
        const answers = Object.fromEntries(Object.keys(req.questions).map(id => [id, { choice: 'include' }]))
        return new Response(JSON.stringify({ model: 'group/jev', answers, usage: { inputTokens: 3 } }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })
    jevActual = await jevTool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
    assert.deepEqual(validateSchema(jevActual, jevTool.output.schema), [], 'host would reject jev.usage pass-through')
  } finally {
    if (prevKey === undefined) delete process.env.PTC_TEST_JEV_KEY
    else process.env.PTC_TEST_JEV_KEY = prevKey
  }
  assert.deepEqual(jevActual.jev?.usage, { inputTokens: 3 })
})

test('rate_limit and window_exceeded failures from real execute paths match output.schema', async () => {
  const m = material('alpha\nbeta\n', 'notes.txt')
  const rateLimited = concurrentLlm(() => [
    { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: 'slow down', providerRetryAfterMs: 1500 } } },
  ])
  const rateTool = createDelegateReadTool({ ctx: { llm: rateLimited }, sources: { resolve: async () => ({ status: 'ok', materials: [m] }) }, settings: SETTINGS })
  const rateResult = await rateTool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  assert.equal(rateResult.status, 'failed')
  assert.deepEqual(rateResult.error, { kind: 'rate_limit', message: 'slow down', retryAfterMs: 1500 })
  assert.deepEqual(validateSchema(rateResult, rateTool.output.schema), [])

  const overWindow = createDelegateReadTool({
    ctx: { llm: concurrentLlm(() => []) }, settings: SETTINGS,
    sources: { resolve: async () => ({ status: 'error', error: { kind: 'window_exceeded', message: 'Sources exceed 131072 bytes' } }) },
  })
  const windowResult = await overWindow.execute({ sources: ['big.log'], task: 'q' }, EXEC)
  assert.equal(windowResult.status, 'failed')
  assert.equal(windowResult.error.kind, 'window_exceeded')
  assert.deepEqual(validateSchema(windowResult, overWindow.output.schema), [])
})

test('concurrent delegates keep same-name versions, evidence and partial failures isolated', async () => {
  const v1Text = 'line1\nWARN token=ONE\nline3\n'
  const v2Text = 'line1\nINFO changed\nWARN token=TWO\n'
  const card1 = material(v1Text, 'read #1')
  const card2 = material(v2Text, 'read #1')
  const fileA = material('a1\na2\n', 'a.log')
  const byId = { 'cs-file-1': card1, 'cs-file-2': card2, 'a.log': fileA }
  const llm = concurrentLlm(options => {
    const user = options.messages.map(m => m.content.map(b => b.text).join('')).join('\n')
    const ver = user.match(/VERSION: ([a-f0-9]{64})/)[1]
    if (ver === card1.version) return chunksFor({ status: 'confirmed', summary: 'one', evidence: [{ source: 'read #1', version: ver, line: 2, endLine: 2, quote: 'WARN token=ONE' }], gaps: [] }, { delayMs: 25 })
    if (ver === card2.version) return chunksFor({ status: 'confirmed', summary: 'two', evidence: [{ source: 'read #1', version: ver, line: 3, endLine: 3, quote: 'WARN token=TWO' }], gaps: [] }, { delayMs: 5 })
    return chunksFor({ status: 'confirmed', summary: 'a', evidence: [{ source: 'a.log', version: ver, line: 2, endLine: 2, quote: 'a2' }], gaps: [] }, { delayMs: 10 })
  })
  const tool = createDelegateReadTool({
    ctx: { llm }, settings: SETTINGS,
    sources: { resolve: async sources => {
      if (sources[0] === 'missing.log') return { status: 'error', error: { kind: 'material_unavailable', message: 'not found' } }
      const materials = sources.map(s => byId[s])
      return { status: 'ok', materials, taskBytes: 1, totalBytes: 1 }
    } },
  })
  const settled = await Promise.allSettled([
    tool.execute({ sources: ['cs-file-1'], task: 'find ONE' }, EXEC),
    tool.execute({ sources: ['missing.log'], task: 'x' }, EXEC),
    tool.execute({ sources: ['cs-file-2'], task: 'find TWO' }, EXEC),
    tool.execute({ sources: ['cs-file-1'], task: '' }, EXEC),
    tool.execute({ sources: ['a.log'], task: 'find a2' }, EXEC),
  ])
  assert(llm.maxActive >= 3, 'independent delegates must actually overlap, maxActive=' + llm.maxActive)
  assert.equal(settled[0].status, 'fulfilled')
  assert.equal(settled[0].value.evidence[0].quote, 'WARN token=ONE')
  assert.equal(settled[0].value.evidence[0].version, card1.version)
  assert.equal(settled[1].value.status, 'failed')
  assert.equal(settled[1].value.error.kind, 'material_unavailable')
  assert.equal(settled[2].value.evidence[0].quote, 'WARN token=TWO')
  assert.equal(settled[2].value.evidence[0].line, 3)
  assert.equal(settled[2].value.evidence[0].version, card2.version)
  assert.equal(settled[3].status, 'rejected')
  assert.equal(settled[4].value.evidence[0].quote, 'a2')
  for (const r of settled) if (r.status === 'fulfilled') assert.deepEqual(validateSchema(r.value, tool.output.schema), [])
})

test('concurrent cancellation aborts all in-flight delegates and releases listeners', async () => {
  const m = material('alpha\nbeta\n', 'notes.txt')
  const llm = concurrentLlm(() => [{ type: 'text-delta', index: 0, text: '' }, { delayMs: 60000 }])
  const tool = createDelegateReadTool({ ctx: { llm }, sources: { resolve: async () => ({ status: 'ok', materials: [m] }) }, settings: SETTINGS })
  const controller = new AbortController()
  const exec = { ...EXEC, signal: controller.signal }
  const pending = [1, 2, 3].map(() => tool.execute({ sources: ['notes.txt'], task: 'wait' }, exec))
  await new Promise(r => setTimeout(r, 20))
  controller.abort(new Error('user cancelled'))
  const settled = await Promise.all(pending)
  assert(settled.every(r => r.status === 'failed' && r.error.kind === 'aborted'), JSON.stringify(settled))
  assert.equal(controller.signal.aborted, true)
  assert.equal(controller.signal.reason?.message, 'user cancelled')
  assert.equal(llm.active, 0)
  assert.equal(llm.pendingTimers, 0)
})

test('concurrent delegates time out independently as timeout (not aborted) and release timers', async () => {
  const m = material('alpha\nbeta\n', 'notes.txt')
  const llm = concurrentLlm(() => [{ type: 'text-delta', index: 0, text: '' }, { delayMs: 60000 }])
  const tool = createDelegateReadTool({ ctx: { llm }, sources: { resolve: async () => ({ status: 'ok', materials: [m] }) }, settings: { ...SETTINGS, timeoutMs: 40 } })
  const settled = await Promise.all([1, 2, 3].map(() => tool.execute({ sources: ['notes.txt'], task: 'wait' }, EXEC)))
  assert.equal(llm.maxActive, 3, 'timed-out delegates ran concurrently')
  assert(settled.every(r => r.status === 'failed' && r.error.kind === 'timeout'), JSON.stringify(settled))
  for (const r of settled) assert.deepEqual(validateSchema(r, tool.output.schema), [])
  assert.equal(llm.active, 0)
  assert.equal(llm.pendingTimers, 0)
})

// Intentional contract snapshot (#141 acceptance): any wording or parameter
// drift in the model-facing native schema must fail review explicitly.
test('native tool schema stays byte-identical and registration follows delegateRead.enabled', () => {
  const tool = createDelegateReadTool({ ctx: { llm: concurrentLlm(() => []) }, sources: { resolve: async () => ({}) }, settings: SETTINGS })
  assert.equal(tool.name, 'context_staging_delegate_read')
  assert.equal(tool.description, '将 1–8 份工作区文件或已保存的 cs-file-... 历史卡片交给辅助模型定向阅读，返回结论与经程序逐字核验的原文引用和行号，避免将大段原文加载到主上下文。适合大文件、日志或多份历史备份的事实提取；小文件或需要查看完整原文时，可直接使用现有读取工具或 context_staging_read。')
  assert.equal(JSON.stringify(tool.parameters), JSON.stringify({
    type: 'object', additionalProperties: false, required: ['sources', 'task'],
    properties: {
      sources: { type: 'array', description: 'Workspace files, saved output cards, or history locators to read together (1 to 8 items).',
        items: { oneOf: [
          { type: 'string', description: 'A workspace-relative file path or a saved output ID.' },
          { type: 'object', additionalProperties: false, required: ['id', 'part'], properties: { id: { type: 'string', description: 'Saved output ID, cs-file-...' }, part: { type: 'integer', description: '1-based part number (positive integer).' } } },
          { type: 'object', additionalProperties: false, required: ['source', 'version', 'observation'], properties: { source: { type: 'string' }, version: { type: 'string', description: 'SHA-256 display version.' }, observation: { type: 'integer', description: 'Non-negative observation sequence number.' }, part: { type: 'integer', description: 'Optional 1-based part number (positive integer).' } } },
        ] } },
      task: { type: 'string', description: 'Non-empty concrete question or extraction goal for the auxiliary model.' },
    },
  }))
  for (const enabled of [false, true]) {
    const registered = new Map()
    const ctx = {
      fiber: { entry: 'context-staging' }, logger: { debug() {}, info() {}, warn() {}, error() {} },
      tools: { register(t) { registered.set(t.name, t); return () => registered.delete(t.name) } },
      sessions: { get: () => undefined, flush: async () => true }, tokenMeter: { estimateMessage: () => 1 },
      llm: {}, fs: {}, workingDirectory: {}, get: () => undefined, inject() {}, on: () => () => {}, effect: fn => fn(),
    }
    apply(ctx, { enabled: false, delegateRead: enabled ? { enabled: true, provider: 'fixture', model: 'small' } : { enabled: false } })
    assert.equal(registered.has(delegateReadToolName), enabled)
  }
})

// DSH's unified JSON Schema subset (dsh-tools/json-schema). Keywords outside
// this set cause dsh-tool-registry-ptc's jsonSchemaToTs() to silently degrade
// the tool's parameter type to `unknown` in the PTC SDK prompt (#148).
const SUPPORTED_SCHEMA_KEYWORDS = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
  'description', 'title', 'default', 'examples',
])

function findUnsupportedKeywords(schema, path = '$', found = []) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return found
  for (const key of Object.keys(schema)) {
    if (!SUPPORTED_SCHEMA_KEYWORDS.has(key)) found.push(`${path}.${key}`)
  }
  if (schema.properties && typeof schema.properties === 'object') {
    for (const [name, child] of Object.entries(schema.properties)) {
      findUnsupportedKeywords(child, `${path}.properties.${name}`, found)
    }
  }
  if (schema.items && typeof schema.items === 'object') {
    findUnsupportedKeywords(schema.items, `${path}.items`, found)
  }
  if (Array.isArray(schema.oneOf)) {
    schema.oneOf.forEach((child, index) => findUnsupportedKeywords(child, `${path}.oneOf[${index}]`, found))
  }
  return found
}

function mountAllTools(evidenceDir, llm = concurrentLlm(() => [])) {
  const registered = new Map()
  const ctx = {
    fiber: { entry: 'context-staging' },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    tools: { register(t) { registered.set(t.name, t); return () => registered.delete(t.name) } },
    sessions: { get: () => undefined, flush: async () => true },
    tokenMeter: { estimateMessage: () => 1 },
    llm, fs: {}, workingDirectory: {},
    get: () => undefined, inject() {}, on: () => () => {}, effect: fn => fn(),
  }
  apply(ctx, { enabled: true, evidenceDir, delegateRead: { enabled: true, provider: 'fixture', model: 'small' } })
  return registered
}

test('all registered tool parameter and output schemas stay within DSH supported JSON Schema subset (#148)', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cs-ptc-schema-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const tools = mountAllTools(dir)
  assert.equal(tools.size, 6)
  for (const tool of tools.values()) {
    assert.deepEqual(findUnsupportedKeywords(tool.parameters), [], `${tool.name}.parameters has unsupported keywords`)
    assert.deepEqual(findUnsupportedKeywords(tool.output?.schema), [], `${tool.name}.output.schema has unsupported keywords`)
  }
})

test('installed DSH PTC codegen emits concrete TypeScript types (never unknown) for all 6 tools (#148)', {
  skip: !process.env.DSH_INSTALL_DIR && 'Set DSH_INSTALL_DIR to verify against installed DSH schema codegen',
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cs-ptc-host-schema-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const scopeDir = resolve(process.env.DSH_INSTALL_DIR, '..')
  const { assertSupportedJsonSchema } = await import(pathToFileURL(join(scopeDir, 'dsh-tools', 'lib', 'index.js')).href)
  const { jsonSchemaToTs } = await import(pathToFileURL(join(scopeDir, 'dsh-tool-registry-ptc', 'lib', 'index.js')).href)
  const tools = mountAllTools(dir)
  assert.equal(tools.size, 6)
  for (const tool of tools.values()) {
    assertSupportedJsonSchema(tool.parameters)
    const paramTs = jsonSchemaToTs(tool.parameters)
    assert.notEqual(paramTs, 'unknown', `${tool.name}.parameters degraded to unknown`)
    if (tool.output?.schema) {
      assertSupportedJsonSchema(tool.output.schema)
      assert.notEqual(jsonSchemaToTs(tool.output.schema), 'unknown', `${tool.name}.output.schema degraded to unknown`)
    }
  }
  const delTs = jsonSchemaToTs(tools.get(delegateReadToolName).parameters)
  assert.match(delTs, /\bsources:/)
  assert.match(delTs, /\btask:\s*string/)
})

test('runtime validation still enforces every bound removed from tool JSON schemas (#148)', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cs-ptc-bounds-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const tools = mountAllTools(dir)
  const session = { id: 'ptc-bounds-session' }
  const exec = { agent: { session } }

  const del = tools.get(delegateReadToolName)
  for (const badSources of [
    [],
    Array.from({ length: 9 }, (_, i) => `f${i}.txt`),
    [{ id: 'cs-file-00000000-0000-4000-8000-000000000000', part: 0 }],
    [{ source: 'a.txt', version: 'a'.repeat(64), observation: -1 }],
    [{ source: 'a.txt', version: 'a'.repeat(64), observation: 0, part: 0 }],
  ]) {
    const res = await del.execute({ sources: badSources, task: 'check' }, exec)
    assert.equal(res.status, 'failed', JSON.stringify(badSources))
    assert.match(res.error.message, /invalid_sources/)
  }
  for (const badTask of ['', '   ']) {
    await assert.rejects(del.execute({ sources: ['a.txt'], task: badTask }, exec), /non-empty task/)
  }

  const browse = tools.get('context_staging_browse')
  assert.throws(() => browse.execute({ limit: 0 }, exec), /Invalid directory page/)
  assert.throws(() => browse.execute({ limit: 21 }, exec), /Invalid directory page/)

  const read = tools.get('context_staging_read')
  const dummyId = 'cs-file-00000000-0000-4000-8000-000000000000'
  await assert.rejects(() => read.execute({ id: dummyId, part: 0 }, exec), /Unknown evidence part/)
  await assert.rejects(() => read.execute({ source: 'a.txt', observation: -1 }, exec), /Invalid historical selector/)
  await assert.rejects(() => read.execute({ id: dummyId, part: 1, selection: { block: 1 }, pageBytes: 0 }, exec), /Invalid replay page size/)
  await assert.rejects(() => read.execute({ id: dummyId, part: 1, selection: { block: 1 }, pageBytes: 8193 }, exec), /Invalid replay page size/)
  await assert.rejects(
    () => read.execute({ id: dummyId, part: 1, selection: { block: 1 }, pageBytes: 8192 }, exec),
    err => !/Invalid replay page size|Invalid display selection/.test(err.message),
  )
  const validSelection = { block: 1, startLine: 1, endLine: 1, startColumn: 1, endColumn: 2, maxBytes: 8192 }
  for (const patch of [
    { block: 0 }, { startLine: 0 }, { endLine: 0 }, { startColumn: 0 }, { endColumn: 0 },
    { maxBytes: 0 }, { maxBytes: 8193 },
  ]) {
    await assert.rejects(
      () => read.execute({ id: dummyId, part: 1, selection: { ...validSelection, ...patch } }, exec),
      /Invalid display selection/,
      JSON.stringify(patch),
    )
  }
  // context_staging_phase citation bounds are verified under a live turn with
  // an active registrationCall and published citation in test/session-files.test.js.
})
