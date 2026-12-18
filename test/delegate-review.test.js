import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { resolveDelegateRead } from '../index.js'
import { countLines } from '../delegate-read.js'
import { jevDefaults } from '../delegate-jev.js'
import { createDelegateReadTool } from '../delegate-read-tool.js'
import { parseReviewOutput, resolveReviewSettings, reviewDefaults } from '../delegate-review.js'

const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex')
const material = (text, source = 'notes.txt') => ({ source, version: sha256(text), textDigest: sha256(text),
  totalBytes: Buffer.byteLength(text, 'utf8'), text, lines: countLines(text), complete: true })

const SETTINGS = { enabled: true, provider: 'fixture', model: 'small', maxInputBytes: 65536,
  maxOutputTokens: 256, timeoutMs: 5000, reasoningEffort: 'low', jev: { ...jevDefaults } }
const EXEC = { agent: { session: { id: 'review-session' } } }
const settingsWith = (review, extra = {}) => ({ ...SETTINGS, review: resolveReviewSettings(review), ...extra })

function textChunks(value, extra = []) {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    ...extra,
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}
const usageChunks = usage => [{ type: 'usage', usage }]

const draft = (m, overrides = {}) => ({ status: 'confirmed', summary: 'Beta follows alpha.',
  evidence: [{ source: m.source, version: m.version, line: 2, endLine: 2, quote: 'beta' }], gaps: [], ...overrides })

// Distinguishes the internal stages by their system prompt so one scripted
// model can answer the initial read, the reviewer, a correction or the dual
// adjudication without knowing call order.
function stageOf(system = '') {
  if (system.includes('adjudicating two independent reads')) return 'adjudicate'
  if (system.includes('correcting one delegated read')) return 'correct'
  if (system.includes('independent reviewer')) return 'review'
  return 'read'
}

function routedLlm(route) {
  const calls = { prepare: [], stream: [] }
  let active = 0
  let maxActive = 0
  const llm = {
    calls,
    get maxActive() { return maxActive },
    get active() { return active },
    async prepareCall(config, signal, configure) {
      calls.prepare.push({ config, signal })
      const controls = configure ? configure({ ...config }, { id: config.model, reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }) : config
      return {
        config: { ...config, ...controls },
        async *stream(options) {
          calls.stream.push(options)
          active += 1
          maxActive = Math.max(maxActive, active)
          try {
            for (const chunk of route(options, calls.stream.length)) {
              if (chunk === 'WAIT') {
                await new Promise((_resolve, reject) => {
                  const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
                  if (options.signal?.aborted) onAbort()
                  else options.signal?.addEventListener('abort', onAbort, { once: true })
                })
              } else if (chunk?.delayMs) {
                await new Promise((resolve, reject) => {
                  const onAbort = () => { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })) }
                  const timer = setTimeout(() => { options.signal?.removeEventListener('abort', onAbort); resolve() }, chunk.delayMs)
                  options.signal?.addEventListener('abort', onAbort, { once: true })
                })
              } else yield chunk
            }
          } finally { active -= 1 }
        },
      }
    },
  }
  return llm
}

function jsonResponse(value, { status = 200 } = {}) {
  return { status, headers: { get: () => 'application/json' }, json: async () => value }
}

function toolFor({ llm, materials, settings = SETTINGS, fetchImpl, resolve }) {
  return createDelegateReadTool({
    ctx: { llm }, fetchImpl,
    sources: { resolve: resolve ?? (async () => ({ status: 'ok', materials, taskBytes: 1, totalBytes: 1 })) },
    settings,
  })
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

const BASELINE_DESCRIPTION = '将 1–8 份工作区文件或已保存的 cs-file-... 历史卡片交给辅助模型定向阅读，返回结论与经程序逐字核验的原文引用和行号，避免将大段原文加载到主上下文。适合大文件、日志或多份历史备份的事实提取；小文件或需要查看完整原文时，可直接使用现有读取工具或 context_staging_read。'
const BASELINE_PARAMETERS = {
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
}
test('review settings default to disabled and validate every field', () => {
  assert.deepEqual(resolveReviewSettings(undefined), reviewDefaults)
  assert.deepEqual(resolveReviewSettings({}), reviewDefaults)
  assert.equal(reviewDefaults.enabled, false)
  assert.equal(reviewDefaults.mode, 'jev')
  assert.equal(reviewDefaults.maxOutputTokens, 2048)
  assert.equal(reviewDefaults.timeoutMs, 300000)
  assert.equal(reviewDefaults.reasoningEffort, 'low')
  assert.equal(reviewDefaults.maxObjectionBytes, 32768)
  assert.equal(resolveReviewSettings({ enabled: true, mode: 'llm', provider: 'p', model: 'm', maxObjectionBytes: 1024 }).maxObjectionBytes, 1024)
  for (const value of [null, [], 'nope', 3]) assert.throws(() => resolveReviewSettings(value), /review must be an object/)
  // Only plain objects are accepted; class instances would smuggle extra state.
  for (const value of [new Date(), new Map(), new Set(), Object.create({}), new (class Options {})()]) {
    assert.throws(() => resolveReviewSettings(value), /review must be a plain object/, Object.prototype.toString.call(value))
  }
  assert.equal(resolveReviewSettings(Object.assign(Object.create(null), { enabled: true, mode: 'jev' })).enabled, true)
  assert.throws(() => resolveReviewSettings({ unknown: 1 }), /Unknown delegateRead\.review setting: unknown/)
  assert.throws(() => resolveReviewSettings({ enabled: 'yes' }), /enabled must be boolean/)
  assert.throws(() => resolveReviewSettings({ mode: 'both' }), /mode must be 'jev', 'llm' or 'dual'/)
  for (const key of ['maxOutputTokens', 'timeoutMs', 'maxObjectionBytes']) {
    for (const value of [0, -1, 1.5, '1', null]) assert.throws(() => resolveReviewSettings({ [key]: value }), /must be a positive integer/, `${key}=${String(value)}`)
  }
  assert.throws(() => resolveReviewSettings({ timeoutMs: 2 ** 31 }), /must not exceed/)
  assert.throws(() => resolveReviewSettings({ reasoningEffort: '' }), /reasoningEffort must be a non-empty string/)
  for (const key of ['provider', 'model']) {
    for (const value of ['', '   ', 1]) assert.throws(() => resolveReviewSettings({ [key]: value }), /must be a non-empty string/, `${key}=${String(value)}`)
  }
  assert.throws(() => resolveReviewSettings({ provider: 'p' }), /must be set together/)
  assert.throws(() => resolveReviewSettings({ model: 'm' }), /must be set together/)
  // llm and dual review need their own route; jev review reuses delegateRead.jev.
  assert.throws(() => resolveReviewSettings({ enabled: true, mode: 'llm' }), /delegateRead\.review\.provider/)
  assert.throws(() => resolveReviewSettings({ enabled: true, mode: 'dual' }), /delegateRead\.review\.provider/)
  assert.doesNotThrow(() => resolveReviewSettings({ enabled: true, mode: 'jev' }))
  assert.doesNotThrow(() => resolveReviewSettings({ enabled: false, mode: 'llm' }))
  assert.doesNotThrow(() => resolveReviewSettings({ enabled: true, mode: 'llm', provider: 'p', model: 'm' }))
})

test('review routing is never inherited from delegateRead', () => {
  assert.throws(() => resolveDelegateRead({ enabled: true, provider: 'fixture', model: 'small', review: { enabled: true, mode: 'llm' } }), /delegateRead\.review\.provider/)
  assert.throws(() => resolveDelegateRead({ enabled: true, provider: 'fixture', model: 'small', review: { enabled: true, mode: 'dual' } }), /delegateRead\.review\.provider/)
  const jev = resolveDelegateRead({ enabled: true, provider: 'fixture', model: 'small', review: { enabled: true, mode: 'jev' } })
  assert.equal(jev.review.enabled, true)
  assert.equal(jev.review.provider, undefined)
  assert.equal(jev.review.model, undefined)
  assert.deepEqual(resolveDelegateRead({}).review, reviewDefaults)
  assert.deepEqual(resolveDelegateRead({ review: {} }).review, reviewDefaults)
  assert.deepEqual(resolveDelegateRead({ review: { provider: 'p', model: 'm' } }).review, { ...reviewDefaults, provider: 'p', model: 'm' })
})

test('the main-model tool surface stays byte-identical in every review mode', () => {
  for (const review of [undefined, { enabled: false }, { enabled: true, mode: 'jev' },
    { enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' },
    { enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }]) {
    const tool = toolFor({ llm: routedLlm(() => []), materials: [], settings: settingsWith(review ?? {}) })
    assert.equal(tool.name, 'context_staging_delegate_read')
    assert.equal(tool.description, BASELINE_DESCRIPTION)
    assert.equal(JSON.stringify(tool.parameters), JSON.stringify(BASELINE_PARAMETERS), JSON.stringify(review))
    assert.equal(tool.isConcurrencySafe({ sources: ['a.log'], task: 'x' }), true)
  }
})

test('review JSON is parsed strictly', () => {
  assert.deepEqual(parseReviewOutput(JSON.stringify({ verdict: 'pass', issues: [] })).value, { verdict: 'pass', issues: [] })
  assert.deepEqual(parseReviewOutput(JSON.stringify({ verdict: 'pass' })).value.issues, [])
  assert.equal(parseReviewOutput('not json').ok, false)
  assert.equal(parseReviewOutput(JSON.stringify({ verdict: 'maybe' })).ok, false)
  assert.equal(parseReviewOutput(JSON.stringify({ verdict: 'issues_found', issues: 'no' })).ok, false)
  // A fenced object is tolerated exactly like the reading parser tolerates it.
  assert.equal(parseReviewOutput('```json\n{"verdict":"pass","issues":[]}\n```').ok, true)
})

test('jev review passes a verified read whose claims and summary are supported', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  const llm = routedLlm(() => textChunks(draft(m)))
  const { calls, fetchImpl } = systemOneFetch()
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'jev' }), fetchImpl })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Where is beta?' }, EXEC)
  assert.equal(result.status, 'confirmed')
  assert.equal(result.review.mode, 'jev')
  assert.equal(result.review.verdict, 'pass')
  assert.equal(result.review.correctionRounds, 0)
  assert.equal(result.review.calls, 1)
  assert.equal(result.review.objectionCount, 0)
  assert.ok(Number.isFinite(result.review.elapsedMs))
  assert.deepEqual(result.review.usage, { inputTokens: 7 })
  assert.deepEqual(validateSchema(result, tool.output.schema), [])
  assert.equal(calls.length, 1)
  const [body] = calls
  assert.equal(body.state.task, 'Where is beta?')
  assert.equal(body.state.summary, 'Beta follows alpha.')
  assert.equal(body.state.claims.length, 1)
  assert.match(body.state.claims[0].excerpt, /^2: beta$/m)
  assert.equal(body.questions.summary.type, 'choice')
  assert.deepEqual(Object.keys(body.questions.summary.criteria).sort(), ['supported', 'uncertain', 'unsupported'])
  // mode 'jev' reuses delegateRead.jev even while screening itself is disabled.
  assert.equal(calls[0].model, jevDefaults.model)
})

test('jev review corrects an unsupported claim exactly once', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  const llm = routedLlm(options => stageOf(options.system) === 'correct'
    ? textChunks(draft(m))
    : textChunks(draft(m, { summary: 'Gamma is missing.' })))
  const { calls, fetchImpl } = systemOneFetch({ review: id => (id === 'summary' ? 'unsupported' : 'supported') })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'jev' }), fetchImpl })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Where is beta?' }, EXEC)
  assert.equal(calls.length, 1)
  assert.equal(result.review.verdict, 'corrected')
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(result.review.objectionCount, 1)
  assert.equal(result.review.validObjectionCount, 1)
  assert.equal(result.review.calls, 2)
  assert.equal(result.summary, 'Beta follows alpha.')
  assert.equal(result.status, 'confirmed')
  const correction = llm.calls.stream.find(options => stageOf(options.system) === 'correct')
  const prompt = correction.messages.map(message => message.content.map(block => block.text).join('')).join('\n')
  assert.match(prompt, /concern/i)
  assert.match(prompt, /2: beta/m)
  assert.deepEqual(validateSchema(result, tool.output.schema), [])
})

test('jev review catches a fact that JEV screening omitted and corrects it', async () => {
  const rows = Array.from({ length: 10 }, (_, index) => `row ${index + 1} ${'z'.repeat(190)}\n`)
  const large = material(rows.join(''), 'large.txt')
  const jev = { ...jevDefaults, enabled: true, minInputBytes: 1, chunkBytes: 512, timeoutMs: 5000 }
  const { calls, fetchImpl } = systemOneFetch({
    screening: candidate => (candidate.startLine <= 4 && candidate.endLine >= 3 ? 'exclude' : 'include'),
    review: id => (id.startsWith('m') ? 'missed_fact' : 'supported'),
  })
  const llm = routedLlm(options => {
    if (stageOf(options.system) === 'correct') {
      return textChunks({ status: 'confirmed', summary: 'Row three matters.',
        evidence: [{ source: 'large.txt', version: large.version, line: 3, endLine: 3, quote: rows[2].trim() }], gaps: [] })
    }
    return textChunks({ status: 'confirmed', summary: 'Rows are present.',
      evidence: [{ source: 'large.txt', version: large.version, line: 5, endLine: 5, quote: rows[4].trim() }], gaps: [] })
  })
  const tool = toolFor({ llm, materials: [large], settings: settingsWith({ enabled: true, mode: 'jev' }, { jev }), fetchImpl })
  const result = await tool.execute({ sources: ['large.txt'], task: 'summarize the rows' }, EXEC)
  assert.equal(calls.length, 2, 'screening and JEV review each sent one request')
  assert.ok(calls[1].state.omitted.length > 0, 'The omitted range was sent to the review')
  assert.equal(result.review.verdict, 'corrected')
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(result.evidence[0].verified, true)
  assert.equal(result.evidence[0].line, 3)
  assert.equal(result.status, 'confirmed')
  const correction = llm.calls.stream.find(options => stageOf(options.system) === 'correct')
  const prompt = correction.messages.map(message => message.content.map(block => block.text).join('')).join('\n')
  assert.match(prompt, /3: row 3 /)
})

test('llm review passes a verified read and uses the independent review route', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  const llm = routedLlm(options => stageOf(options.system) === 'review' ? textChunks({ verdict: 'pass', issues: [] }) : textChunks(draft(m)))
  const review = { enabled: true, mode: 'llm', provider: 'reviewer', model: 'big', maxOutputTokens: 128, timeoutMs: 4000, reasoningEffort: 'high' }
  const tool = toolFor({ llm, materials: [m], settings: settingsWith(review) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Where is beta?' }, EXEC)
  assert.equal(result.review.mode, 'llm')
  assert.equal(result.review.verdict, 'pass')
  assert.equal(result.review.correctionRounds, 0)
  assert.equal(result.review.calls, 1)
  assert.deepEqual(llm.calls.prepare.map(call => call.config), [
    { provider: 'fixture', model: 'small', maxTokens: 256 },
    { provider: 'reviewer', model: 'big', maxTokens: 128 },
  ])
  const [read, reviewed] = llm.calls.stream
  assert.equal(read.reasoningEffort, 'low')
  assert.equal(reviewed.reasoningEffort, 'high')
  assert.match(reviewed.messages.map(message => message.content.map(block => block.text).join('')).join('\n'), /1: alpha\n2: beta/)
  assert.deepEqual(validateSchema(result, tool.output.schema), [])
})

test('llm review applies one correction for a valid objection', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  const issue = { kind: 'unsupported_claim', detail: 'Lines 2-3 contain beta and gamma, so the summary is wrong.',
    counterEvidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 3, quote: 'beta\ngamma' }] }
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') return textChunks({ verdict: 'issues_found', issues: [issue] })
    if (stage === 'correct') return textChunks(draft(m))
    return textChunks(draft(m, { summary: 'Beta is missing.' }))
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Where is beta?' }, EXEC)
  assert.equal(result.review.verdict, 'corrected')
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(result.review.objectionCount, 1)
  assert.equal(result.review.validObjectionCount, 1)
  assert.equal(result.review.rejectedObjectionCount, 0)
  assert.equal(result.review.calls, 2)
  assert.equal(result.summary, 'Beta follows alpha.')
  assert.equal(llm.calls.stream.length, 3)
  const correction = llm.calls.stream[2]
  const prompt = correction.messages.map(message => message.content.map(block => block.text).join('')).join('\n')
  assert.match(prompt, /Lines 2-3 contain beta and gamma/)
  assert.match(correction.system, /Never cite file wrapper or metadata lines/)
  assert.match(correction.system, /<path>/)
  assert.match(correction.system, /\(End of file\)/)
  assert.match(correction.system, /8 items in total/)
  assert.match(prompt, /2: beta/m)
})

test('llm review discards hallucinated counter-evidence without touching a correct read', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  const issue = { kind: 'wrong_citation', detail: 'The cited line says delta.',
    counterEvidence: [{ source: 'notes.txt', version: m.version, line: 3, endLine: 3, quote: 'delta' }] }
  const llm = routedLlm(options => stageOf(options.system) === 'review'
    ? textChunks({ verdict: 'issues_found', issues: [issue] })
    : textChunks(draft(m)))
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Where is beta?' }, EXEC)
  assert.equal(result.review.verdict, 'pass')
  assert.equal(result.review.correctionRounds, 0)
  assert.equal(result.review.objectionCount, 1)
  assert.equal(result.review.validObjectionCount, 0)
  assert.equal(result.review.rejectedObjectionCount, 1)
  assert.equal(result.summary, 'Beta follows alpha.')
  assert.equal(result.status, 'confirmed')
  assert.equal(llm.calls.stream.length, 2, 'A rejected objection never starts a correction')
})

test('a correction that stays wrong is capped after exactly one round', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  const issue = { kind: 'unsupported_claim', detail: 'Beta exists.',
    counterEvidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 3, quote: 'beta\ngamma' }] }
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') return textChunks({ verdict: 'issues_found', issues: [issue] })
    if (stage === 'correct') {
      return textChunks({ status: 'confirmed', summary: 'Still wrong.',
        evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'gamma' }], gaps: [] })
    }
    return textChunks(draft(m, { summary: 'Beta is missing.' }))
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Where is beta?' }, EXEC)
  assert.equal(result.review.verdict, 'downgraded')
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(result.status, 'partial')
  assert.match(result.gaps.join('\n'), /one bounded correction|capped at partial/)
  assert.equal(llm.calls.stream.length, 3, 'No second correction round')
})

test('an unusable review keeps the program-verified first read', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  const invalid = routedLlm(options => stageOf(options.system) === 'review' ? ['not json'] : textChunks(draft(m)))
  const invalidTool = toolFor({ llm: invalid, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const invalidResult = await invalidTool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  assert.equal(invalidResult.status, 'confirmed')
  assert.equal(invalidResult.summary, 'Beta follows alpha.')
  assert.equal(invalidResult.review.verdict, 'failed')
  assert.equal(invalidResult.review.correctionRounds, 0)
  const slow = routedLlm(options => stageOf(options.system) === 'review' ? ['WAIT'] : textChunks(draft(m)))
  const slowTool = toolFor({ llm: slow, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big', timeoutMs: 25 }) })
  const slowResult = await slowTool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  assert.equal(slowResult.status, 'confirmed')
  assert.equal(slowResult.review.verdict, 'failed')
  const reviewCall = slow.calls.stream.find(options => stageOf(options.system) === 'review')
  assert.equal(reviewCall.signal.aborted, true)
})

test('dual review passes two agreeing isolated reads', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  let reads = 0
  const llm = routedLlm(options => {
    if (stageOf(options.system) !== 'read') return textChunks('unexpected stage')
    reads += 1
    return textChunks(draft(m), [{ delayMs: 5 }])
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Where is beta?' }, EXEC)
  assert.equal(reads, 2)
  assert.ok(llm.maxActive >= 2, 'The two reads really ran in parallel')
  assert.equal(result.review.mode, 'dual')
  assert.equal(result.review.verdict, 'pass')
  assert.equal(result.review.correctionRounds, 0)
  assert.equal(result.review.calls, 2)
  assert.deepEqual(validateSchema(result, tool.output.schema), [])
})

test('dual review merges two confirmed reads with different evidence without adjudicating', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  let reads = 0
  const llm = routedLlm(options => {
    if (stageOf(options.system) !== 'read') return textChunks('unexpected stage')
    reads += 1
    return reads === 1
      ? textChunks({ status: 'confirmed', summary: 'Alpha is first.', evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'alpha' }], gaps: [] }, [{ delayMs: 2 }])
      : textChunks({ status: 'confirmed', summary: 'Beta is second.', evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'beta' }], gaps: [] }, [{ delayMs: 2 }])
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Order the lines' }, EXEC)
  assert.equal(reads, 2)
  // Different lines are complementary, not contradictory: merge them.
  assert.equal(result.review.verdict, 'pass')
  assert.equal(result.review.correctionRounds, 0)
  assert.equal(result.review.calls, 2)
  assert.equal(result.status, 'confirmed')
  assert.equal(result.evidence.length, 2)
  assert.equal(result.summary, 'Alpha is first.', 'A tie keeps the first read summary')
})

test('dual review degrades on one failed read and fails when both fail', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  let reads = 0
  const mixed = routedLlm(options => {
    if (stageOf(options.system) !== 'read') return textChunks('unexpected stage')
    reads += 1
    return reads === 1 ? ['not json'] : textChunks(draft(m))
  })
  const survivorTool = toolFor({ llm: mixed, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const survivor = await survivorTool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  assert.equal(survivor.status, 'confirmed')
  assert.equal(survivor.summary, 'Beta follows alpha.')
  assert.equal(survivor.review.verdict, 'downgraded')
  assert.equal(survivor.review.correctionRounds, 0)
  assert.match(survivor.gaps.join('\n'), /one of the two parallel reads|surviving/i)
  const broken = routedLlm(() => [{ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: 'slow down' } } }])
  const brokenTool = toolFor({ llm: broken, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const both = await brokenTool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  assert.equal(both.status, 'failed')
  assert.equal(both.error.kind, 'rate_limit')
  assert.equal(both.review.verdict, 'failed')
  assert.equal(both.review.calls, 2)
  assert.deepEqual(validateSchema(both, brokenTool.output.schema), [])
})

test('parallel reviewed delegates keep their own materials and results', async () => {
  const names = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight']
  const materials = names.map(name => material(`${name} alpha\n${name} beta\n`, `${name}.txt`))
  const byVersion = new Map(materials.map(m => [m.version, m]))
  const llm = routedLlm(options => {
    const text = options.messages.map(message => message.content.map(block => block.text).join('')).join('\n')
    const version = text.match(/VERSION: ([a-f0-9]{64})/)?.[1]
    const m = byVersion.get(version)
    assert.ok(m, 'Every prompt names one of the eight materials')
    if (stageOf(options.system) === 'review') return textChunks({ verdict: 'pass', issues: [] }, [{ delayMs: 10 }])
    const name = m.source.replace('.txt', '')
    return textChunks({ status: 'confirmed', summary: `summary-${name}`,
      evidence: [{ source: m.source, version: m.version, line: 2, endLine: 2, quote: `${name} beta` }], gaps: [] }, [{ delayMs: 10 }])
  })
  const tool = toolFor({ llm, materials,
    settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }),
    resolve: async sources => ({ status: 'ok', materials: sources.map(source => materials.find(m => m.source === source)) }) })
  const results = await Promise.all(names.map(name => tool.execute({ sources: [`${name}.txt`], task: `read ${name}` }, EXEC)))
  for (const [index, result] of results.entries()) {
    assert.equal(result.summary, `summary-${names[index]}`)
    assert.equal(result.evidence[0].source, `${names[index]}.txt`)
    assert.equal(result.review.verdict, 'pass')
  }
  assert.ok(llm.maxActive >= 8, `all eight reviewed delegates overlapped: ${llm.maxActive}`)
})

test('outer cancellation aborts the review request and leaves no active stream', async () => {
  const m = material('alpha\nbeta\n')
  let reviewSignal
  const llm = routedLlm(options => {
    if (stageOf(options.system) === 'review') { reviewSignal = options.signal; return ['WAIT'] }
    return textChunks(draft(m))
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const controller = new AbortController()
  const pending = tool.execute({ sources: ['notes.txt'], task: 'q' }, { ...EXEC, signal: controller.signal })
  setTimeout(() => controller.abort(), 15)
  const result = await pending
  assert.equal(result.status, 'confirmed')
  assert.equal(result.review.verdict, 'failed')
  assert.equal(reviewSignal.aborted, true)
  assert.equal(llm.active, 0)
})

test('review requests clear every deadline timer', async () => {
  const m = material('alpha\nbeta\n')
  const llm = routedLlm(options => stageOf(options.system) === 'review'
    ? textChunks({ verdict: 'pass', issues: [] })
    : textChunks(draft(m)))
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  let created = 0
  let cleared = 0
  globalThis.setTimeout = (...args) => { created += 1; return originalSetTimeout(...args) }
  globalThis.clearTimeout = (...args) => { cleared += 1; return originalClearTimeout(...args) }
  try { await tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC) } finally {
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
  }
  assert.equal(created, 2, 'one deadline per model request')
  assert.equal(cleared, created)
})

test('no review field is returned while review is disabled', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  const tool = toolFor({ llm: routedLlm(() => textChunks(draft(m))), materials: [m] })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  assert.equal(Object.hasOwn(result, 'review'), false)
})

test('delegate-review has no runtime dependencies and ships with the plugin', async () => {
  const source = await readFile(new URL('../delegate-review.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /@deepseek-ai\//)
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.ok(pkg.files.includes('delegate-review.js'))
})

test('llm review sees screened-away lines and corrects an omitted fact', async () => {
  const rows = Array.from({ length: 10 }, (_, index) => `row ${index + 1} ${'z'.repeat(190)}\n`)
  const large = material(rows.join(''), 'large.txt')
  const jev = { ...jevDefaults, enabled: true, minInputBytes: 1, chunkBytes: 512, timeoutMs: 5000 }
  const { fetchImpl } = systemOneFetch({ screening: candidate => (candidate.startLine <= 4 && candidate.endLine >= 3 ? 'exclude' : 'include') })
  const issue = { kind: 'omitted_fact', detail: 'The screened-away lines contain row 3.',
    counterEvidence: [{ source: 'large.txt', version: large.version, line: 3, endLine: 3, quote: rows[2].trim() }] }
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') return textChunks({ verdict: 'issues_found', issues: [issue] })
    if (stage === 'correct') {
      return textChunks({ status: 'confirmed', summary: 'Row three matters.',
        evidence: [{ source: 'large.txt', version: large.version, line: 3, endLine: 3, quote: rows[2].trim() }], gaps: [] })
    }
    return textChunks({ status: 'confirmed', summary: 'Rows are present.',
      evidence: [{ source: 'large.txt', version: large.version, line: 5, endLine: 5, quote: rows[4].trim() }], gaps: [] })
  })
  const tool = toolFor({ llm, materials: [large], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }, { jev }), fetchImpl })
  const result = await tool.execute({ sources: ['large.txt'], task: 'summarize the rows' }, EXEC)
  const reviewCall = llm.calls.stream.find(options => stageOf(options.system) === 'review')
  const prompt = reviewCall.messages.map(message => message.content.map(block => block.text).join('')).join('\n')
  assert.match(prompt, /OMITTED BY SCREENING/)
  // The complete material is preferred over the screened view, so the omitted
  // lines appear directly and no JEV placeholder is sent.
  assert.doesNotMatch(prompt, /excluded by JEV screening/)
  assert.match(prompt, /3: row 3 /, 'The reviewer sees the omitted original lines')
  assert.equal(result.review.verdict, 'corrected')
  assert.equal(result.review.validObjectionCount, 1)
  assert.equal(result.evidence[0].line, 3)
  assert.equal(result.evidence[0].verified, true)
})

test('a correction re-sends the complete material view, not just slices', async () => {
  const m = material('alpha\nbeta\ngamma\ndelta\n')
  const llm = routedLlm(options => stageOf(options.system) === 'correct'
    ? textChunks(draft(m))
    : textChunks(draft(m, { summary: 'Delta is missing.' })))
  const { fetchImpl } = systemOneFetch({ review: id => (id === 'summary' ? 'unsupported' : 'supported') })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'jev' }), fetchImpl })
  await tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  const correction = llm.calls.stream.find(options => stageOf(options.system) === 'correct')
  const prompt = correction.messages.map(message => message.content.map(block => block.text).join('')).join('\n')
  assert.match(prompt, /MATERIAL 1/, 'The correction sees the same complete material view as the first read')
  assert.match(prompt, /^1: alpha$/m)
  assert.match(prompt, /^4: delta$/m)
  assert.match(prompt, /^5: $/m, 'Even the final empty display line is present')
})

test('a correction falls back to bounded excerpts when the full view cannot fit', async () => {
  const m = material(`${'noise line\n'.repeat(45)}alpha\nbeta\ngamma\ndelta\n`)
  const quoteDraft = overrides => ({ status: 'confirmed', summary: 'Beta follows alpha.',
    evidence: [{ source: m.source, version: m.version, line: 47, endLine: 47, quote: 'beta' }], gaps: [], ...overrides })
  const llm = routedLlm(options => stageOf(options.system) === 'correct'
    ? textChunks(quoteDraft())
    : textChunks(quoteDraft({ summary: 'Delta is missing.' })))
  const { fetchImpl } = systemOneFetch({ review: id => (id === 'summary' ? 'unsupported' : 'supported') })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'jev' }, { maxInputBytes: 2000 }), fetchImpl })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  const correction = llm.calls.stream.find(options => stageOf(options.system) === 'correct')
  const prompt = correction.messages.map(message => message.content.map(block => block.text).join('')).join('\n')
  assert.doesNotMatch(prompt, /MATERIAL 1/)
  assert.match(prompt, /EXCERPTS \(original 1-based display line numbers\):/)
  assert.match(result.gaps.join('\n'), /byte budget/)
})

test('jev review judges a universal negative conclusion by direct contradiction only', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  const negative = draft(m, { summary: 'The material contains no NOTICE lines.' })
  const llm = routedLlm(() => textChunks(negative))
  const supported = systemOneFetch({ review: () => 'supported' })
  const supportedTool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'jev' }), fetchImpl: supported.fetchImpl })
  const supportedResult = await supportedTool.execute({ sources: ['notes.txt'], task: 'List NOTICE lines' }, EXEC)
  assert.equal(supportedResult.status, 'confirmed')
  assert.equal(supportedResult.review.verdict, 'pass')
  assert.equal(supportedResult.review.correctionRounds, 0)
  const instructions = supported.calls[0].questions.summary.instructions
  assert.match(instructions, /directly contradicts/)
  assert.match(instructions, /never choose unsupported merely because/i)
  assert.match(instructions, /uncertain/)
  // uncertain never overturns verified evidence either.
  const uncertain = systemOneFetch({ review: () => 'uncertain' })
  const uncertainTool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'jev' }), fetchImpl: uncertain.fetchImpl })
  const uncertainResult = await uncertainTool.execute({ sources: ['notes.txt'], task: 'List NOTICE lines' }, EXEC)
  assert.equal(uncertainResult.review.verdict, 'pass')
  assert.equal(uncertainResult.review.correctionRounds, 0)
})

test('review usage is normalized to camelCase TokenUsage', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  const llm = routedLlm(options => stageOf(options.system) === 'correct'
    ? textChunks(draft(m), usageChunks({ inputTokens: 7, outputTokens: 3, totalTokens: 10 }))
    : textChunks(draft(m, { summary: 'Gamma is missing.' })))
  // One upstream object carries both spellings: camelCase wins, no double count.
  const { fetchImpl } = systemOneFetch({ review: id => (id === 'summary' ? 'unsupported' : 'supported'),
    usage: { input_tokens: 9, inputTokens: 5, total_tokens: 5, cost: 0.001, is_byok: false, cost_details: { x: 1 } } })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'jev' }), fetchImpl })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  assert.deepEqual(result.review.usage, { inputTokens: 12, outputTokens: 3, totalTokens: 15 })
  assert.equal(Object.keys(result.review.usage).some(key => key.includes('_')), false)
})

test('llm review rejects counter-evidence quotes that are too short to prove anything', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  const issue = { kind: 'wrong_citation', detail: 'A single letter coincidentally matches.',
    counterEvidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'a' }] }
  const llm = routedLlm(options => stageOf(options.system) === 'review'
    ? textChunks({ verdict: 'issues_found', issues: [issue] })
    : textChunks(draft(m)))
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  assert.equal(result.review.rejectedObjectionCount, 1)
  assert.equal(result.review.validObjectionCount, 0)
  assert.equal(result.review.verdict, 'pass')
  assert.equal(result.review.correctionRounds, 0)
  assert.equal(llm.calls.stream.length, 2)
})

test('the JEV review caps omitted input and declares what was not checked', async () => {
  const rows = Array.from({ length: 10 }, (_, index) => `row ${index + 1} ${'z'.repeat(190)}\n`)
  const large = material(rows.join(''), 'large.txt')
  const jev = { ...jevDefaults, enabled: true, minInputBytes: 1, chunkBytes: 512, timeoutMs: 5000 }
  const { calls, fetchImpl } = systemOneFetch({
    screening: candidate => ((candidate.startLine <= 4 && candidate.endLine >= 3) || (candidate.startLine <= 8 && candidate.endLine >= 7) ? 'exclude' : 'include'),
  })
  const llm = routedLlm(() => textChunks({ status: 'confirmed', summary: 'Rows are present.',
    evidence: [{ source: 'large.txt', version: large.version, line: 5, endLine: 5, quote: rows[4].trim() }], gaps: [] }))
  const tool = toolFor({ llm, materials: [large],
    settings: settingsWith({ enabled: true, mode: 'jev', maxObjectionBytes: 450 }, { jev }), fetchImpl })
  const result = await tool.execute({ sources: ['large.txt'], task: 'summarize the rows' }, EXEC)
  assert.ok(calls[1], 'The review request was sent')
  assert.ok(calls[1].state.omitted.length >= 1)
  assert.ok(calls[1].state.omitted.length < 2, 'Only the omitted chunks that fit the byte cap were sent')
  assert.match(result.gaps.join('\n'), /omitted chunks/)
  assert.equal(result.review.verdict, 'pass')
})

test('a failed first read still reports review metadata when review is enabled', async () => {
  const m = material('alpha\nbeta\n')
  const llm = routedLlm(() => [{ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: 'slow down' } } }])
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'jev' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  assert.equal(result.status, 'failed')
  assert.equal(result.error.kind, 'rate_limit')
  assert.equal(result.review.mode, 'jev')
  assert.equal(result.review.verdict, 'failed')
  assert.equal(result.review.correctionRounds, 0)
  assert.equal(result.review.calls, 0)
  assert.deepEqual(validateSchema(result, tool.output.schema), [])
})

test('dual review runs both reads and the adjudication on the review route', async () => {
  const m = material('alpha\nbeta gamma\ndelta\n')
  let reads = 0
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'read') {
      reads += 1
      const word = reads === 1 ? 'beta' : 'gamma'
      return textChunks({ status: 'confirmed', summary: `Line two says ${word}.`,
        evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: word }], gaps: [] }, [{ delayMs: 2 }])
    }
    if (stage === 'adjudicate') {
      return textChunks({ status: 'confirmed', summary: 'Line two says beta gamma.',
        evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'beta gamma' }], gaps: [] })
    }
    return textChunks('unexpected stage')
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Order the lines' }, EXEC)
  assert.equal(result.review.verdict, 'corrected')
  assert.deepEqual(llm.calls.prepare.map(call => [call.config.provider, call.config.model]),
    [['reviewer', 'big'], ['reviewer', 'big'], ['reviewer', 'big']], 'Both reads and the adjudication use review.provider/model')
})

test('jev review timeout aborts the SystemOne request', async () => {
  const m = material('alpha\nbeta\n')
  let fetchSignal
  const hanging = (_url, init) => new Promise((_resolve, reject) => {
    fetchSignal = init.signal
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
  })
  const llm = routedLlm(() => textChunks(draft(m)))
  const jev = { ...jevDefaults, timeoutMs: 25 }
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'jev' }, { jev }), fetchImpl: hanging })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  assert.equal(result.review.verdict, 'failed')
  assert.equal(result.status, 'confirmed')
  assert.equal(fetchSignal.aborted, true)
})

test('dual review cancellation settles both reads without leaking streams', async () => {
  const m = material('alpha\nbeta\n')
  const llm = routedLlm(() => ['WAIT'])
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const controller = new AbortController()
  const pending = tool.execute({ sources: ['notes.txt'], task: 'q' }, { ...EXEC, signal: controller.signal })
  setTimeout(() => controller.abort(), 15)
  const result = await pending
  assert.equal(result.review.verdict, 'failed')
  assert.equal(result.review.calls, 2)
  assert.equal(llm.active, 0)
  for (const call of llm.calls.stream) assert.equal(call.signal.aborted, true)
})

test('maxObjectionBytes trims an overlong correction header instead of sending it whole', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  const issues = [1, 2, 3].map(n => ({ kind: 'unsupported_claim',
    detail: `Concern ${n}: line ${n} was overlooked by the reader's summary`,
    counterEvidence: [{ source: 'notes.txt', version: m.version, line: n, endLine: n, quote: ['alpha', 'beta', 'gamma'][n - 1] }] }))
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') return textChunks({ verdict: 'issues_found', issues })
    if (stage === 'correct') return textChunks(draft(m))
    return textChunks(draft(m, { summary: 'Wrong.' }))
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big', maxObjectionBytes: 200 }), fetchImpl: undefined })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  const correction = llm.calls.stream.find(options => stageOf(options.system) === 'correct')
  const prompt = correction.messages.map(message => message.content.map(block => block.text).join('')).join('\n')
  assert.match(prompt, /Concern 1:/)
  assert.doesNotMatch(prompt, /Concern 3:/)
  assert.match(result.gaps.join('\n'), /byte budget/)
  assert.equal(result.review.verdict, 'corrected')
})

test('a failed correction still spends the single round', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  const issue = { kind: 'unsupported_claim', detail: 'Beta exists.',
    counterEvidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 3, quote: 'beta\ngamma' }] }
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') return textChunks({ verdict: 'issues_found', issues: [issue] })
    if (stage === 'correct') return textChunks('not json')
    return textChunks(draft(m, { summary: 'Beta is missing.' }))
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  assert.equal(result.status, 'confirmed')
  assert.equal(result.summary, 'Beta is missing.')
  assert.equal(result.review.verdict, 'failed')
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(llm.calls.stream.length, 3)
})

test('jev review cancellation aborts the SystemOne request', async () => {
  const m = material('alpha\nbeta\n')
  let fetchSignal
  const hanging = (_url, init) => new Promise((_resolve, reject) => {
    fetchSignal = init.signal
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
  })
  const llm = routedLlm(() => textChunks(draft(m)))
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'jev' }), fetchImpl: hanging })
  const controller = new AbortController()
  const pending = tool.execute({ sources: ['notes.txt'], task: 'q' }, { ...EXEC, signal: controller.signal })
  setTimeout(() => controller.abort(), 15)
  const result = await pending
  assert.equal(result.review.verdict, 'failed')
  assert.equal(result.status, 'confirmed')
  assert.equal(fetchSignal.aborted, true)
})

test('dual review timeout ends both reads and reports a timeout failure', async () => {
  const m = material('alpha\nbeta\n')
  const llm = routedLlm(() => ['WAIT'])
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big', timeoutMs: 25 }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  assert.equal(result.status, 'failed')
  assert.equal(result.error.kind, 'timeout')
  assert.equal(result.review.verdict, 'failed')
  assert.equal(result.review.calls, 2)
  assert.equal(llm.active, 0)
  for (const call of llm.calls.stream) assert.equal(call.signal.aborted, true)
})

test('a confirmed read that fails program verification is corrected even when the review passes', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') return textChunks({ verdict: 'pass', issues: [] })
    if (stage === 'correct') return textChunks(draft(m))
    return textChunks({ status: 'confirmed', summary: 'Beta follows alpha.', evidence: [], gaps: [] })
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Where is beta?' }, EXEC)
  assert.equal(result.status, 'confirmed')
  assert.equal(result.evidence[0]?.verified, true)
  assert.equal(result.review.verdict, 'corrected')
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(result.review.objectionCount, 1, 'The program evidence objection is counted')
  assert.equal(result.review.validObjectionCount, 1)
  assert.equal(llm.calls.stream.length, 3, 'read, review, one correction')
  const prompt = llm.calls.stream[2].messages.map(message => message.content.map(block => block.text).join('')).join('\n')
  assert.match(prompt, /No evidence was provided for the confirmed conclusion/)
})

test('jev review also forces a correction for a program-downgraded confirmed read', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  const llm = routedLlm(options => stageOf(options.system) === 'correct'
    ? textChunks(draft(m))
    : textChunks({ status: 'confirmed', summary: 'Beta follows alpha.', evidence: [], gaps: [] }))
  const { fetchImpl } = systemOneFetch({ review: () => 'supported' })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'jev' }), fetchImpl })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Where is beta?' }, EXEC)
  assert.equal(result.status, 'confirmed')
  assert.equal(result.review.verdict, 'corrected')
  assert.equal(result.review.correctionRounds, 1)
})

test('an unverifiable confirmed read stays partial after the single correction', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') return textChunks({ verdict: 'pass', issues: [] })
    if (stage === 'correct') return textChunks({ status: 'confirmed', summary: 'Still unsupported.', evidence: [], gaps: [] })
    return textChunks({ status: 'confirmed', summary: 'Beta follows alpha.', evidence: [], gaps: [] })
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Where is beta?' }, EXEC)
  assert.equal(result.status, 'partial')
  assert.equal(result.review.objectionCount, 1)
  assert.equal(result.review.verdict, 'downgraded')
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(llm.calls.stream.length, 3, 'Never a second correction')
  assert.match(result.gaps.join('\n'), /capped at partial/)
})

test('a read that never claimed confirmed is not force-corrected', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  const llm = routedLlm(options => stageOf(options.system) === 'review'
    ? textChunks({ verdict: 'pass', issues: [] })
    : textChunks({ status: 'partial', summary: 'Only part is known.', evidence: [], gaps: ['Some lines could not be read.'] }))
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  assert.equal(result.status, 'partial')
  assert.equal(result.review.verdict, 'pass')
  assert.equal(result.review.correctionRounds, 0)
  assert.equal(llm.calls.stream.length, 2)
})

test('program evidence objections are counted per reason', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') return textChunks({ verdict: 'pass', issues: [] })
    if (stage === 'correct') return textChunks(draft(m))
    return textChunks({ status: 'confirmed', summary: 'Two facts.', evidence: [
      { source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'not-one' },
      { source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'not-two' },
    ], gaps: [] })
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  assert.equal(result.status, 'confirmed')
  assert.equal(result.review.objectionCount, 2, 'One objection per failed verification reason')
  assert.equal(result.review.validObjectionCount, 2)
  assert.equal(result.review.correctionRounds, 1)
})

test('only program verification reasons are labelled as program objections', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') return textChunks({ verdict: 'pass', issues: [] })
    if (stage === 'correct') return textChunks(draft(m))
    return textChunks({ status: 'confirmed', summary: 'Beta is elsewhere.', evidence: [
      { source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'not-alpha' },
    ], gaps: ['The model is unsure about row 9.'] })
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  assert.equal(result.review.verdict, 'corrected')
  const prompt = llm.calls.stream[2].messages.map(message => message.content.map(block => block.text).join('')).join('\n')
  assert.match(prompt, /Program verification: Evidence 1 \(notes\.txt lines 1-1\)/)
  assert.doesNotMatch(prompt, /Program verification: The model is unsure/)
})

test('dual review adjudicates two agreeing reads that both failed program verification', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  let reads = 0
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'read') {
      reads += 1
      return textChunks({ status: 'confirmed', summary: 'Beta follows alpha.', evidence: [], gaps: [] }, [{ delayMs: 2 }])
    }
    if (stage === 'adjudicate') return textChunks(draft(m))
    return textChunks('unexpected stage')
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Where is beta?' }, EXEC)
  assert.equal(reads, 2)
  // Both claimed confirmed without evidence: merging cannot invent it, so the
  // one adjudication tries to recover it, exactly like jev/llm review.
  assert.equal(result.status, 'confirmed')
  assert.equal(result.evidence[0]?.verified, true)
  assert.equal(result.review.verdict, 'corrected')
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(result.review.calls, 3, 'Two reads plus one adjudication')
})

test('dual review adjudicates when one read has unverified evidence', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  let reads = 0
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'read') {
      reads += 1
      return reads === 1
        ? textChunks({ status: 'confirmed', summary: 'Alpha beta gamma.', evidence: [
          { source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'alpha' },
          { source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'beta' },
          { source: 'notes.txt', version: m.version, line: 3, endLine: 3, quote: 'gamma' },
        ], gaps: [] }, [{ delayMs: 2 }])
        : textChunks({ status: 'confirmed', summary: 'Alpha beta gamma.', evidence: [
          { source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'alpha' },
          { source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'not-there' },
        ], gaps: [] }, [{ delayMs: 2 }])
    }
    if (stage === 'adjudicate') return textChunks(draft(m))
    return textChunks('unexpected stage')
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'List the lines' }, EXEC)
  assert.equal(reads, 2)
  // One unverified quote blocks the merged confirmation, so the adjudicator
  // gets the single bounded chance to fix it.
  assert.equal(result.status, 'confirmed')
  assert.equal(result.review.verdict, 'corrected')
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(result.review.calls, 3)
})

test('dual review keeps partial when the adjudication cannot restore evidence', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'read') {
      return textChunks({ status: 'confirmed', summary: 'Beta follows alpha.', evidence: [], gaps: [] }, [{ delayMs: 2 }])
    }
    if (stage === 'adjudicate') {
      return textChunks({ status: 'confirmed', summary: 'Still unsupported.', evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'nope' }], gaps: [] })
    }
    return textChunks('unexpected stage')
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Where is beta?' }, EXEC)
  assert.equal(result.status, 'partial')
  assert.equal(result.review.verdict, 'downgraded')
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(llm.calls.stream.length, 3, 'Never a second adjudication')
})

test('dual review merges compatible reads without adjudicating', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  let reads = 0
  const llm = routedLlm(options => {
    if (stageOf(options.system) !== 'read') return textChunks('unexpected stage')
    reads += 1
    return textChunks({ status: 'confirmed',
      summary: reads === 1 ? 'Beta 在 alpha 之后。' : 'Beta follows alpha.',
      evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'beta' }], gaps: [] }, [{ delayMs: 2 }])
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Where is beta?' }, EXEC)
  assert.equal(reads, 2)
  assert.equal(llm.calls.stream.length, 2, 'No adjudication for compatible evidence')
  assert.equal(result.review.verdict, 'pass')
  assert.equal(result.review.correctionRounds, 0)
  assert.equal(result.status, 'confirmed')
  assert.equal(result.summary, 'Beta 在 alpha 之后。', 'A tie keeps the first read summary')
  assert.equal(result.evidence.length, 1)
  assert.equal(result.evidence[0].verified, true)
})

test('dual review restores confirmed by merging a partial read without counter-evidence', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  let reads = 0
  const llm = routedLlm(options => {
    if (stageOf(options.system) !== 'read') return textChunks('unexpected stage')
    reads += 1
    return reads === 1
      ? textChunks({ status: 'confirmed', summary: 'Beta follows alpha.',
        evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'beta' }], gaps: [] }, [{ delayMs: 2 }])
      : textChunks({ status: 'partial', summary: 'Beta follows alpha and gamma follows.',
        evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'beta' },
          { source: 'notes.txt', version: m.version, line: 3, endLine: 3, quote: 'gamma' }],
        gaps: ['The last line might be missing.'] }, [{ delayMs: 2 }])
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Where is beta?' }, EXEC)
  assert.equal(llm.calls.stream.length, 2, 'Compatible evidence merges without adjudication')
  assert.equal(result.review.verdict, 'pass')
  assert.equal(result.status, 'confirmed', 'Merged verified evidence restores the confirmation')
  assert.equal(result.evidence.length, 2)
  assert.equal(result.summary, 'Beta follows alpha and gamma follows.', 'The richer read supplies the summary')
  assert.equal(result.gaps.includes('The last line might be missing.'), true)
})

test('dual review adjudicates a same-line quote contradiction', async () => {
  const m = material('alpha\nbeta gamma\ndelta\n')
  let reads = 0
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'read') {
      reads += 1
      const quote = reads === 1 ? 'beta' : 'gamma'
      return textChunks({ status: 'confirmed', summary: `Line two says ${quote}.`,
        evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote }], gaps: [] }, [{ delayMs: 2 }])
    }
    if (stage === 'adjudicate') {
      return textChunks({ status: 'confirmed', summary: 'Line two says beta gamma.',
        evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'beta gamma' }], gaps: [] })
    }
    return textChunks('unexpected stage')
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'What does line two say?' }, EXEC)
  assert.equal(reads, 2)
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(result.review.verdict, 'corrected')
  assert.equal(llm.calls.stream.length, 3)
  const adjudication = llm.calls.stream[2]
  assert.match(adjudication.system, /Never cite file wrapper or metadata lines/)
  assert.match(adjudication.system, /<path>/)
  assert.match(adjudication.system, /\(End of file\)/)
  assert.match(adjudication.system, /8 items in total/)
})

test('dual review adjudicates an unconfirmed read against a supported one', async () => {
  const m = material('alpha\nbeta\ngamma\n')
  let reads = 0
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'read') {
      reads += 1
      return reads === 1
        ? textChunks({ status: 'unconfirmed', summary: 'No conclusion.', evidence: [], gaps: [] }, [{ delayMs: 2 }])
        : textChunks(draft(m), [{ delayMs: 2 }])
    }
    if (stage === 'adjudicate') return textChunks(draft(m))
    return textChunks('unexpected stage')
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Where is beta?' }, EXEC)
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(result.review.verdict, 'corrected')
  assert.equal(llm.calls.stream.length, 3)
})

test('dual review treats different summary values for the same line as a substantive conflict', async () => {
  const m = material('current port=80\ncurrent port=443\n')
  let reads = 0
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'read') {
      reads += 1
      const line = reads === 1 ? 1 : 2
      return textChunks({ status: 'confirmed', summary: reads === 1 ? 'The port is 80.' : 'The port is 443.',
        evidence: [{ source: 'notes.txt', version: m.version, line, endLine: line, quote: reads === 1 ? 'current port=80' : 'current port=443' }], gaps: [] }, [{ delayMs: 2 }])
    }
    if (stage === 'adjudicate') {
      return textChunks({ status: 'confirmed', summary: 'The port is 443.',
        evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'current port=443' }], gaps: [] })
    }
    return textChunks('unexpected stage')
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'What port?' }, EXEC)
  assert.equal(result.review.correctionRounds, 1, '80 vs 443 must be adjudicated')
  assert.equal(result.review.verdict, 'corrected')
  assert.equal(result.summary, 'The port is 443.')
})

test('dual review adjudicates 80 vs 443 even when both cite the same current port=443 line', async () => {
  const m = material('current port=443\n')
  let reads = 0
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'read') {
      reads += 1
      return textChunks({ status: 'confirmed', summary: `The port is ${reads === 1 ? 80 : 443}.`,
        evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'current port=443' }], gaps: [] }, [{ delayMs: 2 }])
    }
    if (stage === 'adjudicate') {
      return textChunks({ status: 'confirmed', summary: 'The port is 443.',
        evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'current port=443' }], gaps: [] })
    }
    return textChunks('unexpected stage')
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'What port?' }, EXEC)
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(result.summary, 'The port is 443.')
})

test('dual review adjudicates opposite negative claims on the same topic', async () => {
  const m = material('NOTICE level=info\n')
  let reads = 0
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'read') {
      reads += 1
      return textChunks({ status: 'confirmed', summary: reads === 1 ? 'There is no NOTICE in the log.' : 'The log has a NOTICE line.',
        evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'NOTICE level=info' }], gaps: [] }, [{ delayMs: 2 }])
    }
    if (stage === 'adjudicate') {
      return textChunks({ status: 'confirmed', summary: 'The log has a NOTICE line.',
        evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'NOTICE level=info' }], gaps: [] })
    }
    return textChunks('unexpected stage')
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Any NOTICE?' }, EXEC)
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(result.summary, 'The log has a NOTICE line.')
})

test('a single read whose summary contradicts its own quote cannot be confirmed by merging', async () => {
  const m = material('current port=443\n')
  let reads = 0
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'read') {
      reads += 1
      return textChunks({ status: 'confirmed', summary: reads === 1 ? 'The port is 80.' : 'The port is 443.',
        evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'current port=443' }], gaps: [] }, [{ delayMs: 2 }])
    }
    if (stage === 'adjudicate') {
      return textChunks({ status: 'confirmed', summary: 'The port is 443.',
        evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'current port=443' }], gaps: [] })
    }
    return textChunks('unexpected stage')
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'What port?' }, EXEC)
  assert.equal(result.status, 'confirmed')
  assert.equal(result.summary, 'The port is 443.')
  assert.equal(result.review.correctionRounds, 1)
})

test('a correction that repeats the refuted value despite citing counter-evidence is downgraded', async () => {
  const m = material('current port=443\n')
  const issue = { kind: 'wrong_citation', detail: 'The log says port=443, not 80.',
    counterEvidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'current port=443' }] }
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') return textChunks({ verdict: 'issues_found', issues: [issue] })
    if (stage === 'correct') {
      return textChunks({ status: 'confirmed', summary: 'The port is 80.',
        evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'current port=443' }], gaps: [] })
    }
    return textChunks({ status: 'confirmed', summary: 'The port is 80.', evidence: [], gaps: [] })
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'What port?' }, EXEC)
  assert.equal(result.status, 'partial', 'Unchanged wrong value is not corrected')
  assert.equal(result.review.verdict, 'downgraded')
  assert.equal(result.review.correctionRounds, 1)
  assert.match(result.gaps.join('\n'), /Unresolved review objection/)
})

test('a dual adjudication that still contradicts verified evidence cannot be corrected', async () => {
  const m = material('current port=443\n')
  let reads = 0
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'read') {
      reads += 1
      return textChunks({ status: 'confirmed', summary: reads === 1 ? 'The port is 80.' : 'The port is 443.',
        evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'current port=443' }], gaps: [] }, [{ delayMs: 2 }])
    }
    if (stage === 'adjudicate') {
      return textChunks({ status: 'confirmed', summary: 'The port is 80.',
        evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'current port=443' }], gaps: [] })
    }
    return textChunks('unexpected stage')
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'What port?' }, EXEC)
  assert.equal(result.status, 'partial')
  assert.equal(result.review.verdict, 'downgraded')
  assert.match(result.gaps.join('\n'), /Unresolved review objection/)
})

test('a 7-character whole-line counter-evidence quote like port=80 is valid', async () => {
  const m = material('port=80\nport=443\n')
  const issue = { kind: 'unsupported_claim', detail: 'Line 2 is port=443.',
    counterEvidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'port=80' }] }
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') return textChunks({ verdict: 'issues_found', issues: [issue] })
    if (stage === 'correct') {
      return textChunks({ status: 'confirmed', summary: 'Line 1 is port=80.',
        evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'port=80' }], gaps: [] })
    }
    return textChunks({ status: 'confirmed', summary: 'Line 1 is port=80.', evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'port=80' }], gaps: [] })
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'What is line 1?' }, EXEC)
  assert.equal(result.review.validObjectionCount, 1)
  assert.equal(result.review.rejectedObjectionCount, 0)
  assert.equal(result.review.verdict, 'corrected')
  assert.equal(result.status, 'confirmed')
})

test('round2 P1-1: bare boolean true vs false triggers adjudication instead of merging', async () => {
  const m = material('first enabled=true\ncurrent enabled=false\n')
  let reads = 0
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'read') {
      reads += 1
      return textChunks({ status: 'confirmed', summary: reads === 1 ? 'true' : 'false',
        evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'current enabled=false' }], gaps: [] }, [{ delayMs: 2 }])
    }
    if (stage === 'adjudicate') {
      return textChunks({ status: 'confirmed', summary: 'false',
        evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'current enabled=false' }], gaps: [] })
    }
    return textChunks('unexpected')
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Is it currently enabled?' }, EXEC)
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(result.summary, 'false')
  assert.equal(result.status, 'confirmed')
})

test('round2 P1-1: different numeric conclusions on disjoint citations are adjudicated, not merged as complementary', async () => {
  const m = material('first port=80\ncurrent port=443\n')
  let reads = 0
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'read') {
      reads += 1
      const line = reads
      const quote = reads === 1 ? 'first port=80' : 'current port=443'
      return textChunks({ status: 'confirmed', summary: `Value ${reads === 1 ? 80 : 443}`,
        evidence: [{ source: 'notes.txt', version: m.version, line, endLine: line, quote }], gaps: [] }, [{ delayMs: 2 }])
    }
    if (stage === 'adjudicate') {
      return textChunks({ status: 'confirmed', summary: 'Value 443',
        evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'current port=443' }], gaps: [] })
    }
    return textChunks('unexpected')
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'What is the current port?' }, EXEC)
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(result.summary, 'Value 443')
  assert.equal(result.status, 'confirmed')
})

test('round2 H1: reviewer catches a penultimate match reported as the last repeated row and corrects it', async () => {
  const rows = [
    '1: INFO start',
    '2: WARN drift turn=13 n=0',
    '3: INFO ok',
    '4: WARN drift turn=13 n=5',
    '5: INFO ok',
    '6: WARN drift turn=13 n=6',
    '7: INFO end',
  ]
  const m = material(rows.join('\n'))
  // The reviewer copies the outer display prefix on the real last WARN (line 6).
  const issue = { kind: 'omitted_fact', detail: 'Line 6 is also a WARN after the claimed last WARN on line 4.',
    counterEvidence: [{ source: 'notes.txt', version: m.version, line: 6, endLine: 6, quote: '6: 6: WARN drift turn=13 n=6' }] }
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') return textChunks({ verdict: 'issues_found', issues: [issue] })
    if (stage === 'correct') return textChunks({ status: 'confirmed', summary: '共 3 条 WARN，首条展示行 2，末条展示行 6（n=6）。',
      evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: '2: WARN drift turn=13 n=0' },
        { source: 'notes.txt', version: m.version, line: 6, endLine: 6, quote: '6: WARN drift turn=13 n=6' }], gaps: [] })
    return textChunks({ status: 'confirmed', summary: '共 3 条 WARN，首条展示行 2，末条展示行 4（n=5）。',
      evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: '2: WARN drift turn=13 n=0' },
        { source: 'notes.txt', version: m.version, line: 4, endLine: 4, quote: '4: WARN drift turn=13 n=5' }], gaps: [] })
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: '统计 WARN 总数、首条和末条 WARN 的展示行号' }, EXEC)
  assert.equal(result.review.validObjectionCount, 1)
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(result.review.verdict, 'corrected')
  assert.equal(result.status, 'confirmed')
  assert.match(result.summary, /末条展示行 6/)
  const reviewCall = llm.calls.stream.find(call => stageOf(call.system) === 'review')
  assert.match(reviewCall.system, /first\/last match, or a boundary/)
  const readCall = llm.calls.stream.find(call => stageOf(call.system) === 'read')
  assert.match(readCall.system, /scan every line to the end/)
})

test('round2 P1-3: timeout, upstream failure, budget refusal and cancellation paths never leak internal markers', async () => {
  const marker = 'REVIEWER_PRIVATE_MARKER'
  const m = material('first port=80\ncurrent port=443\n')
  const issue = { kind: 'unsupported_claim', detail: `${marker} must not escape`,
    counterEvidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'first port=80' }] }
  for (const failureMode of ['timeout', 'upstream', 'budget', 'abort']) {
    const controller = new AbortController()
    let reads = 0
    const llm = routedLlm(options => {
      const stage = stageOf(options.system)
      if (stage === 'read') {
        reads += 1
        return textChunks({ status: 'confirmed', summary: reads === 1 ? '443' : '443',
          evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'current port=443' }], gaps: [] })
      }
      if (stage === 'review') {
        if (failureMode === 'abort') return [textChunks(issue)[0], 'WAIT']
        if (failureMode === 'timeout') return [{ delayMs: 50 }]
        return textChunks({ verdict: 'issues_found', issues: [issue] })
      }
      if (failureMode === 'upstream') return textChunks('not json')
      return textChunks({ status: 'confirmed', summary: '443', evidence: [], gaps: [] })
    })
    const settings = settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big',
      timeoutMs: failureMode === 'timeout' ? 10 : 5000,
      ...(failureMode === 'budget' ? { maxObjectionBytes: 8 } : {}) })
    const tool = toolFor({ llm, materials: [m], settings })
    const exec = { ...EXEC, signal: controller.signal }
    const pending = tool.execute({ sources: ['notes.txt'], task: 'What is the first port?' }, exec)
    if (failureMode === 'abort') setTimeout(() => controller.abort(), 5)
    const result = await pending
    assert.equal(JSON.stringify(result).includes(marker), false, `${failureMode} path leaked internal marker`)
    assert.equal(llm.active, 0)
  }
})

test('spec-r2 P1-1: polarity opposites (failed vs succeeded, 请求成功 vs 请求失败) are adjudicated on same or different lines', async () => {
  for (const [text, sumA, sumB, quoteA, quoteB, lineA, lineB, answer] of [
    ['deployment succeeded\nother line\n', 'The deployment failed', 'The deployment succeeded', 'deployment succeeded', 'deployment succeeded', 1, 1, 'The deployment succeeded'],
    ['Request succeeded\nRequest failed\n', 'Request succeeded', 'Request failed', 'Request succeeded', 'Request failed', 1, 2, 'Request failed'],
    ['请求成功\n请求失败\n', '请求成功', '请求失败', '请求成功', '请求失败', 1, 2, '请求失败'],
    ['服务已开启\n服务已关闭\n', '服务已开启', '服务已关闭', '服务已开启', '服务已关闭', 1, 2, '服务已关闭'],
    ['请求成功\n', '请求未成功', '请求成功', '请求成功', '请求成功', 1, 1, '请求成功'],
    ['The request succeeded\n', 'The request did not succeed', 'The request succeeded', 'The request succeeded', 'The request succeeded', 1, 1, 'The request succeeded'],
    ['The request has an error\n', 'The request has no errors', 'The request has an error', 'The request has an error', 'The request has an error', 1, 1, 'The request has an error'],
  ]) {
    const m = material(text)
    let reads = 0
    const llm = routedLlm(options => {
      const stage = stageOf(options.system)
      if (stage === 'read') {
        reads += 1
        const first = reads === 1
        return textChunks({ status: 'confirmed', summary: first ? sumA : sumB,
          evidence: [{ source: 'notes.txt', version: m.version, line: first ? lineA : lineB, endLine: first ? lineA : lineB, quote: first ? quoteA : quoteB }], gaps: [] }, [{ delayMs: 2 }])
      }
      if (stage === 'adjudicate') {
        return textChunks({ status: 'confirmed', summary: answer,
          evidence: [{ source: 'notes.txt', version: m.version, line: lineB, endLine: lineB, quote: quoteB }], gaps: [] })
      }
      return textChunks('unexpected')
    })
    const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
    const result = await tool.execute({ sources: ['notes.txt'], task: 'Did it succeed?' }, EXEC)
    assert.equal(result.review.correctionRounds, 1, `${sumA} vs ${sumB} must be adjudicated`)
    assert.equal(result.review.verdict, 'corrected', `${sumA} vs ${sumB}: valid adjudication must be corrected, not downgraded`)
    assert.equal(result.status, 'confirmed', `${sumA} vs ${sumB}: valid adjudication on mixed-polarity lines must stay confirmed`)
    assert.equal(result.summary, answer)
  }
})

test('spec-r2 P1-2 (dual): a valid adjudication on mixed-polarity lines is confirmed, not false-downgraded', async () => {
  const m = material('Request succeeded\nRequest failed\n')
  let reads = 0
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'read') {
      reads += 1
      return textChunks({ status: 'confirmed', summary: reads === 1 ? 'Request succeeded' : 'Request failed',
        evidence: [{ source: 'notes.txt', version: m.version, line: reads, endLine: reads, quote: reads === 1 ? 'Request succeeded' : 'Request failed' }], gaps: [] }, [{ delayMs: 2 }])
    }
    if (stage === 'adjudicate') {
      return textChunks({ status: 'confirmed', summary: 'Request failed',
        evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'Request failed' }], gaps: [] })
    }
    return textChunks('unexpected')
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'What happened to the request?' }, EXEC)
  assert.equal(result.review.verdict, 'corrected')
  assert.equal(result.status, 'confirmed')
  assert.equal(result.summary, 'Request failed')
})

test('spec-r2 self-consistency: a read citing both mixed-polarity lines with a matching conclusion is not self-contradictory', async () => {
  const m = material('Request succeeded\nRequest failed\n')
  const llm = routedLlm(options => textChunks({ status: 'confirmed', summary: 'Request failed',
    evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'Request succeeded' },
      { source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'Request failed' }], gaps: [] }))
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'What happened to the request?' }, EXEC)
  assert.equal(result.review.correctionRounds, 0)
  assert.equal(result.status, 'confirmed')
  assert.equal(result.summary, 'Request failed')
})

test('spec-r2 P1-1: sentence-level uncertainty (Not sure whether...) is never promoted to confirmed by merging', async () => {
  const m = material('first port=80\ncurrent port=443\n')
  let reads = 0
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'read') {
      reads += 1
      return reads === 1
        ? textChunks({ status: 'partial', summary: 'Not sure whether the port is 80',
          evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'first port=80' },
            { source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'current port=443' }], gaps: [] }, [{ delayMs: 2 }])
        : textChunks({ status: 'confirmed', summary: 'Port is 80',
          evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'first port=80' }], gaps: [] }, [{ delayMs: 2 }])
    }
    if (stage === 'adjudicate') {
      return textChunks({ status: 'confirmed', summary: '443',
        evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'current port=443' }], gaps: [] })
    }
    return textChunks('unexpected')
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'What is the current port?' }, EXEC)
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(result.status, 'confirmed')
  assert.equal(result.summary, '443')
})

test('spec-r2 P1-2 (jev): returning the exact JEV-rejected draft unchanged is not a correction', async () => {
  const m = material('deployment succeeded\n')
  const rejected = { status: 'confirmed', summary: 'The deployment failed',
    evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'deployment succeeded' }], gaps: [] }
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body)
    return jsonResponse({ answers: Object.fromEntries(Object.keys(body.questions).map(id => [id, { choice: id === 'summary' ? 'unsupported' : 'supported' }])) })
  }
  const llm = routedLlm(options => stageOf(options.system) === 'correct' ? textChunks(rejected) : textChunks(rejected))
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'jev' }), fetchImpl })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Did it succeed?' }, EXEC)
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(result.status, 'partial')
  assert.equal(result.review.verdict, 'downgraded')
})

test('spec-r2 P1-2 (llm): keeping a refuted polarity conclusion while citing the opposite quote is downgraded', async () => {
  const m = material('deployment succeeded\n')
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') return textChunks({ verdict: 'issues_found', issues: [{ kind: 'unsupported_claim', detail: 'Line 1 says deployment succeeded.',
      counterEvidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'deployment succeeded' }] }] })
    if (stage === 'correct') return textChunks({ status: 'confirmed', summary: 'The deployment failed',
      evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'deployment succeeded' }], gaps: [] })
    return textChunks({ status: 'confirmed', summary: 'The deployment failed',
      evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'deployment succeeded' }], gaps: [] })
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Did it succeed?' }, EXEC)
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(result.status, 'partial')
  assert.equal(result.review.verdict, 'downgraded')
})

test('spec-r2 review input: screened-away ranges are delivered to the reviewer or explicitly reported as truncated', async () => {
  const rows = Array.from({ length: 30 }, (_, index) => `row ${index + 1} ${'z'.repeat(80)}\n`)
  const m = material(rows.join(''), 'large.txt')
  const jev = { ...jevDefaults, enabled: true, minInputBytes: 1, chunkBytes: 512, timeoutMs: 5000 }
  const { fetchImpl } = systemOneFetch({ screening: candidate => candidate.startLine <= 2 && candidate.endLine >= 1 ? 'exclude' : 'include' })
  let reviewPrompt = ''
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') {
      reviewPrompt = options.messages.map(msg => msg.content.map(b => b.text).join('')).join('\n')
      return textChunks({ verdict: 'pass', issues: [] })
    }
    return textChunks({ status: 'confirmed', summary: 'Row 3 matters.',
      evidence: [{ source: 'large.txt', version: m.version, line: 3, endLine: 3, quote: rows[2].trim() }], gaps: [] })
  })
  const base = renderTestMaterials([m])
  // Pick a budget where the screened view fits but fullFits (with its 4096 reserve) is false.
  const fullBytes = Buffer.byteLength(base) + 200 + 4096
  const screenedBytes = Buffer.byteLength(base) - 2 * 90 + 1500
  const maxInputBytes = Math.max(screenedBytes, fullBytes - 1024)
  const tool = toolFor({ llm, materials: [m], settings: { ...SETTINGS, maxInputBytes, jev,
    review: resolveReviewSettings({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) }, fetchImpl })
  const result = await tool.execute({ sources: ['large.txt'], task: 'summarize rows' }, EXEC)
  const delivered = /EXCERPTS \(original 1-based display line numbers\):[\s\S]*1: row 1/.test(reviewPrompt)
  const declared = result.gaps.some(gap => /omitted ranges sent to the independent review were limited/.test(gap))
  assert.equal(delivered || declared, true, 'omitted ranges must reach the reviewer or be declared truncated in gaps')
})

function renderTestMaterials(materials) {
  return materials.map((m, i) => [`MATERIAL ${i + 1}`, `SOURCE: ${JSON.stringify(m.source)}`, `VERSION: ${m.version}`,
    `BYTES: ${m.totalBytes}`, `COMPLETE: ${m.complete}`, `LINES: ${m.lines}`,
    ...m.text.split('\n').map((line, idx) => `${idx + 1}: ${line}`), ''].join('\n')).join('\n')
}

test('live-r2: synonymous negative NOTICE findings with 有/未统计 wording do not trigger false polarity conflicts', async () => {
  const m = material('301: INFO hidden shard expected 9f2c71ab\n302: INFO heartbeat ok\n')
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage !== 'read') return textChunks('unexpected adjudication for synonymous negatives')
    return textChunks({ status: 'confirmed',
      summary: '日志有且仅有一条 INFO hidden（展示行 2）：301: INFO hidden shard expected 9f2c71ab。逐行检查全部展示行后，没有任何 NOTICE 级别记录，故 NOTICE 原文行为无。WARN 行未统计。',
      evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: '301: INFO hidden shard expected 9f2c71ab' }], gaps: [] })
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: '找出 INFO hidden 行并注明是否有 NOTICE' }, EXEC)
  assert.equal(result.review.correctionRounds, 0)
  assert.equal(result.review.verdict, 'pass')
  assert.equal(result.status, 'confirmed')
})

test('live-r2: initial/adjudicated evidence quotes that repeat the outer display prefix verify against the original line', async () => {
  const m = material('301: INFO hidden shard expected 9f2c71ab\n302: INFO ok\n')
  const llm = routedLlm(options => textChunks({ status: 'confirmed', summary: 'The hidden shard is 9f2c71ab at display line 1.',
    evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: '1: 301: INFO hidden shard expected 9f2c71ab' }], gaps: [] }))
  const tool = toolFor({ llm, materials: [m], settings: SETTINGS })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'What is the hidden shard?' }, EXEC)
  assert.equal(result.status, 'confirmed')
  assert.equal(result.evidence[0].verified, true)
  assert.equal(result.evidence[0].quote, '301: INFO hidden shard expected 9f2c71ab')
})

test('live-r2: unresolved dual objections never expose the internal counterEvidence kind name in gaps', async () => {
  const m = material('first port=80\ncurrent port=443\n')
  let reads = 0
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'read') {
      reads += 1
      return textChunks({ status: 'confirmed', summary: reads === 1 ? '80' : '443',
        evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'current port=443' }], gaps: [] }, [{ delayMs: 2 }])
    }
    return textChunks({ status: 'partial', summary: 'unresolved', evidence: [], gaps: [] })
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'What is the current port?' }, EXEC)
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(JSON.stringify(result).includes('counterEvidence'), false, 'internal counterEvidence kind must not leak to main model')
})

test('r4-view: full-material reviewer is told which ranges screening omitted from the reader view', async () => {
  const rows = Array.from({ length: 20 }, (_, i) => `row ${i + 1} ${'z'.repeat(80)}\n`)
  const m = material(rows.join(''), 'large.txt')
  const jev = { ...jevDefaults, enabled: true, minInputBytes: 1, chunkBytes: 512, timeoutMs: 5000 }
  const { fetchImpl } = systemOneFetch({ screening: c => c.startLine <= 1 && c.endLine >= 1 ? 'exclude' : 'include' })
  let reviewPrompt = ''
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') {
      reviewPrompt = options.messages.map(msg => msg.content.map(b => b.text).join('')).join('\n')
      return textChunks({ verdict: 'pass', issues: [] })
    }
    return textChunks({ status: 'partial', summary: 'Visible rows checked.',
      evidence: [{ source: 'large.txt', version: m.version, line: 6, endLine: 6, quote: rows[5].trim() }], gaps: ['rows 1-5 omitted'] })
  })
  const tool = toolFor({ llm, materials: [m], settings: { ...SETTINGS, maxInputBytes: 65536, jev,
    review: resolveReviewSettings({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) }, fetchImpl })
  await tool.execute({ sources: ['large.txt'], task: 'check rows' }, EXEC)
  assert.match(reviewPrompt, /VIEW NOTE:/, 'reviewer must be told it sees the complete view while the reader saw a filtered view')
  assert.match(reviewPrompt, /1-5/, 'the exact omitted display-line ranges must be listed for the reviewer')
})

test('r4-gate: file wrapper / (End of file) metadata lines alone are rejected as business counter-evidence', async () => {
  const m = material('alpha\nbeta\n')
  const issue = { kind: 'unsupported_claim', detail: 'The file is complete because it ends with (End of file).',
    counterEvidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: '(End of file - total 2 lines)' }] }
  const mWithEnd = material('alpha\n(End of file - total 2 lines)\n')
  issue.counterEvidence[0].version = mWithEnd.version
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') return textChunks({ verdict: 'issues_found', issues: [issue] })
    return textChunks({ status: 'confirmed', summary: 'Beta follows alpha.',
      evidence: [{ source: 'notes.txt', version: mWithEnd.version, line: 1, endLine: 1, quote: 'alpha' }], gaps: [] })
  })
  const tool = toolFor({ llm, materials: [mWithEnd], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Where is beta?' }, EXEC)
  assert.equal(result.review.validObjectionCount, 0)
  assert.equal(result.review.rejectedObjectionCount, 1)
  assert.equal(result.review.correctionRounds, 0)
  assert.equal(result.status, 'confirmed')
})

test('r4-settle: a correction that drops the reader verified fact evidence in favor of metadata lines is downgraded', async () => {
  const m = material('301: INFO hidden shard expected 9f2c71ab\n(End of file - total 1 lines)\n')
  const issue = { kind: 'status_overstated', detail: 'The status is too conservative; the file is complete.',
    counterEvidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: '(End of file - total 1 lines)' },
      { source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: '301: INFO hidden shard expected 9f2c71ab' }] }
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') return textChunks({ verdict: 'issues_found', issues: [issue] })
    if (stage === 'correct') return textChunks({ status: 'partial', summary: 'The file is complete.',
      evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: '(End of file - total 1 lines)' }], gaps: [] })
    return textChunks({ status: 'partial', summary: 'The hidden shard is 9f2c71ab; visible range has no NOTICE.',
      evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: '301: INFO hidden shard expected 9f2c71ab' }], gaps: ['tail omitted'] })
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Find the hidden shard and any NOTICE' }, EXEC)
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(result.status, 'partial')
  assert.equal(result.review.verdict, 'downgraded')
})

test('short meaningless or bare-value counter-evidence quotes stay rejected', async () => {
  const m = material('The port number is currently 443\n')
  const bad = ['x', '===', '443', 'ports']
  for (const quote of bad) {
    const issue = { kind: 'wrong_citation', detail: 'bad quote',
      counterEvidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote }] }
    const llm = routedLlm(options => stageOf(options.system) === 'review'
      ? textChunks({ verdict: 'issues_found', issues: [issue] })
      : textChunks({ status: 'confirmed', summary: 'The port is 443.', evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: '443' }], gaps: [] }))
    const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
    const result = await tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
    assert.equal(result.review.rejectedObjectionCount, 1, `quote=${JSON.stringify(quote)}`)
    assert.equal(result.review.correctionRounds, 0, `quote=${JSON.stringify(quote)}`)
  }
})

test('oversized review and correction inputs are refused or fitted within maxInputBytes', async () => {
  const big = material(`${'noise line\n'.repeat(120)}port=80\nport=443\n`)
  const line = 123
  const small = { ...SETTINGS, maxInputBytes: 1024 }
  for (const mode of ['jev', 'llm', 'dual']) {
    const review = mode === 'jev'
      ? { enabled: true, mode, maxObjectionBytes: 512 }
      : { enabled: true, mode, provider: 'reviewer', model: 'big', maxObjectionBytes: 512 }
    const llm = routedLlm(() => textChunks({ status: 'confirmed', summary: 'The port is 80.',
      evidence: [{ source: 'notes.txt', version: big.version, line, endLine: line, quote: 'port=80' }], gaps: [] }))
    const { calls, fetchImpl } = systemOneFetch()
    const tool = toolFor({ llm, materials: [big], settings: { ...small, review }, fetchImpl })
    const result = await tool.execute({ sources: ['notes.txt'], task: 'What port?' }, EXEC)
    for (const call of llm.calls.stream.filter(option => stageOf(option.system) !== 'read')) {
      const bytes = Buffer.byteLength(call.system ?? '') + call.messages.reduce((sum, m) => sum + m.content.reduce((a, b) => a + Buffer.byteLength(b.text), 0), 0)
      assert.ok(bytes <= 1024, `${mode} sent ${bytes} bytes > 1024`)
    }
    for (const body of calls) {
      const bytes = Buffer.byteLength(JSON.stringify(body))
      assert.ok(bytes <= 1024, `${mode} JEV sent ${bytes} bytes > 1024`)
    }
    assert.notEqual(result.status, 'failed', `${mode} must degrade conservatively, not crash`)
    assert.ok(result.review.correctionRounds <= 1, `${mode} never runs a second correction`)
  }
})

test('JEV screening accounts for per-candidate question bytes before sending', async () => {
  const rows = Array.from({ length: 6 }, (_, index) => `row ${index + 1} ${'x'.repeat(380)}\n`)
  const big = material(rows.join(''), 'large.txt')
  const jev = { ...jevDefaults, enabled: true, minInputBytes: 1, chunkBytes: 512, maxCandidates: 32 }
  const { calls, fetchImpl } = recordingSystemOne({ screening: () => 'exclude' })
  const { filterDelegateMaterials } = await import('../delegate-jev.js')
  const result = await filterDelegateMaterials([big], { task: 'summarize', settings: { jev, maxInputBytes: 4096 }, fetchImpl })
  for (const body of calls) {
    const bytes = Buffer.byteLength(JSON.stringify(body))
    assert.ok(bytes <= 4096, `Screening payload was ${bytes} bytes, over the 4096 budget`)
  }
  assert.equal(result.mode, 'filtered')
  // Candidates that did not fit are conservatively kept, not dropped.
  assert.ok(result.metrics.excludedCount < 6, 'At most the candidates that actually fit were screened')
  assert.ok(result.metrics.excludedCount >= 1, 'The candidates that fit were screened')
})

test('JEV screening refuses to send even a single candidate that exceeds maxInputBytes', async () => {
  const rows = Array.from({ length: 4 }, (_, index) => `row ${index + 1} ${'x'.repeat(900)}\n`)
  const big = material(rows.join(''), 'large.txt')
  const jev = { ...jevDefaults, enabled: true, minInputBytes: 1, chunkBytes: 1024, maxCandidates: 32 }
  const { calls, fetchImpl } = recordingSystemOne({ screening: () => 'include' })
  const { filterDelegateMaterials, requestJevScreening } = await import('../delegate-jev.js')
  const result = await filterDelegateMaterials([big], { task: 'summarize', settings: { jev, maxInputBytes: 1000 }, fetchImpl })
  assert.equal(calls.length, 0, 'No over-budget screening request is sent')
  assert.equal(result.mode, 'fallback')
  assert.equal(result.fallbackReason, 'window_exceeded')
  // Transport-level guard also refuses an oversized direct request.
  const direct = await requestJevScreening({ chunks: [{ id: 'c1', source: 'a', version: 'v', startLine: 1, endLine: 1, text: 'x'.repeat(2000), bytes: 2000 }],
    task: 'q', settings: jev, maxInputBytes: 1000, fetchImpl })
  assert.equal(direct.ok, false)
  assert.equal(direct.reason, 'window_exceeded')
  assert.equal(calls.length, 0)
})

test('Chinese negations in summaries do not self-conflict with their own quotes', async () => {
  for (const text of ['日志里没有 NOTICE', '不存在 ERROR', '三份日志均无 NOTICE 行']) {
    const m = material(`${text}\n`)
    let reads = 0
    const llm = routedLlm(options => {
      if (stageOf(options.system) !== 'read') return textChunks('unexpected adjudication')
      reads += 1
      return textChunks({ status: 'confirmed', summary: text,
        evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: text }], gaps: [] }, [{ delayMs: 2 }])
    })
    const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
    const result = await tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
    assert.equal(llm.calls.stream.length, 2, `${text} must not trigger adjudication`)
    assert.equal(result.status, 'confirmed', text)
    assert.equal(result.review.verdict, 'pass', text)
    assert.equal(reads, 2)
  }
})

test('Chinese negation versus positive presence is still a substantive conflict', async () => {
  const m = material('NOTICE\n')
  let reads = 0
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'read') {
      reads += 1
      return textChunks({ status: 'confirmed', summary: reads === 1 ? '日志里没有 NOTICE' : '日志里有 NOTICE',
        evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'NOTICE' }], gaps: [] }, [{ delayMs: 2 }])
    }
    if (stage === 'adjudicate') {
      return textChunks({ status: 'confirmed', summary: '日志里有 NOTICE',
        evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'NOTICE' }], gaps: [] })
    }
    return textChunks('unexpected stage')
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  assert.equal(result.review.correctionRounds, 1)
})

test('key canonicalization, Chinese keys, multi-segment values and same-key multi-values work', async () => {
  const { extractFacts, substantiveConflicts } = await import('../delegate-review.js')
  // Canonical key order: leading clauses are stripped before articles.
  const a = extractFacts('Line 1 shows the port is 80.')
  const b = extractFacts('The port is 443.')
  assert.deepEqual([...a.pairs.keys()], [...b.pairs.keys()], 'Both normalize to port')
  // Chinese keys and 是 as a separator.
  assert.equal(extractFacts('端口是 80').pairs.get('端口').has('80'), true)
  assert.equal(extractFacts('当前端口: 443').pairs.get('端口').has('443'), true)
  // Multi-segment values stay whole.
  assert.equal(extractFacts('version: 1.2.3').pairs.get('version').has('1.2.3'), true)
  assert.equal(extractFacts('time: 10:30').pairs.get('time').has('10:30'), true)
  // Same key with two values keeps both.
  const both = extractFacts('current port=80\ncurrent port=443')
  assert.deepEqual([...both.pairs.get('port')].sort(), ['443', '80'])
  // 80 vs 443 on differently phrased lines conflicts.
  const conflict = substantiveConflicts({ status: 'confirmed', summary: 'Line 1 shows the port is 80.', evidence: [] },
    { status: 'confirmed', summary: 'The port is 443.', evidence: [] })
  assert.ok(conflict.length > 0)
})

test('a dual adjudication selecting 80 from two cited ports resolves instead of false-downgrading', async () => {
  const m = material('current port=80\ncurrent port=443\n')
  let reads = 0
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'read') {
      reads += 1
      return textChunks({ status: 'confirmed', summary: reads === 1 ? 'The port is 80.' : 'The port is 443.',
        evidence: [{ source: 'notes.txt', version: m.version, line: reads, endLine: reads, quote: reads === 1 ? 'current port=80' : 'current port=443' }], gaps: [] }, [{ delayMs: 2 }])
    }
    if (stage === 'adjudicate') {
      return textChunks({ status: 'confirmed', summary: 'The configured port is 80 (line 2 lists an alternative 443).',
        evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'current port=80' },
          { source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'current port=443' }], gaps: [] })
    }
    return textChunks('unexpected stage')
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'What port is configured on line 1?' }, EXEC)
  assert.equal(result.status, 'confirmed')
  assert.equal(result.review.verdict, 'corrected')
})

test('assembleBoundedInput preserves a fitting CURRENT RESULT and at least the first objection', async () => {
  const { assembleBoundedInput } = await import('../delegate-review.js')
  const m = material('current port=443\n')
  // room = 1024 - systemBytes; keep system small so room ~500.
  const system = 's'.repeat(524)
  const concern = `counterEvidence port=443: ${'detail '.repeat(24)}`
  const built = assembleBoundedInput({
    system, task: 'What port?',
    sections: ['CURRENT RESULT:', JSON.stringify({ status: 'partial', summary: '80' })],
    concerns: [concern], materials: [m], ranges: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1 }],
    maxObjectionBytes: 512, maxInputBytes: 1024,
  })
  assert.equal(built.ok, true)
  assert.match(built.text, /REVIEW CONCERNS:\n- counterEvidence port=443/, 'The first valid objection is never dropped')
  assert.match(built.text, /CURRENT RESULT:/, 'Fitting sections are still included at room ~500')
  assert.ok(Buffer.byteLength(built.text) <= 1024 - system.length)
})

test('assembleBoundedInput refuses when even task plus the first objection cannot fit', async () => {
  const { assembleBoundedInput } = await import('../delegate-review.js')
  const built = assembleBoundedInput({
    system: 's'.repeat(900), task: 'Summarize everything in this huge log file and every anomaly',
    concerns: [`critical objection: ${'x'.repeat(200)}`], materials: [], ranges: [],
    maxObjectionBytes: 512, maxInputBytes: 1024,
  })
  assert.equal(built.ok, false)
})

test('sliceSummary, whole-line numeric counter-evidence and JEV unsupported resolution', async () => {
  // Whole line is just a number: valid counter-evidence.
  const numeric = material('443\n')
  const issue = { kind: 'unsupported_claim', detail: 'Line 1 is 443.',
    counterEvidence: [{ source: 'notes.txt', version: numeric.version, line: 1, endLine: 1, quote: '443' }] }
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') return textChunks({ verdict: 'issues_found', issues: [issue] })
    if (stage === 'correct') {
      return textChunks({ status: 'confirmed', summary: 'Line 1 is 443.',
        evidence: [{ source: 'notes.txt', version: numeric.version, line: 1, endLine: 1, quote: '443' }], gaps: [] })
    }
    return textChunks({ status: 'confirmed', summary: 'Line 1 is 80.',
      evidence: [{ source: 'notes.txt', version: numeric.version, line: 1, endLine: 1, quote: '443' }], gaps: [] })
  })
  const tool = toolFor({ llm, materials: [numeric], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  assert.equal(result.review.validObjectionCount, 1)
  assert.equal(result.review.verdict, 'corrected')
  assert.equal(result.status, 'confirmed')
})

function recordingSystemOne({ screening, review, usage = { inputTokens: 7 } } = {}) {
  const calls = []
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body)
    calls.push(body)
    if (body.state.candidates) {
      return jsonResponse({ answers: Object.fromEntries(body.state.candidates.map(candidate => [candidate.id, { choice: screening?.(candidate) ?? 'include' }])) })
    }
    const answers = Object.fromEntries(Object.keys(body.questions).map(id => [id, { choice: review?.(id, body) ??
      (id === 'summary' || id.startsWith('evidence-') ? 'supported' : 'covered') }]))
    return jsonResponse({ answers, model: 'group/jev', usage })
  }
  return { calls, fetchImpl }
}

test('a reviewer objection that contradicts program-verified display-line coordinates is rejected', async () => {
  const m = material('184: 181: WARN ledger drift turn=2 n=0\n185: 182: INFO ok\n')
  const issue = { kind: 'wrong_citation', detail: 'The task asks for N; it should report 181 rather than 184.',
    counterEvidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: '181: WARN ledger drift turn=2 n=0' }] }
  const llm = routedLlm(options => stageOf(options.system) === 'review'
    ? textChunks({ verdict: 'issues_found', issues: [issue] })
    : textChunks({ status: 'confirmed', summary: 'The WARN row is at display line 1 (internal line 181).',
      evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: '181: WARN ledger drift turn=2 n=0' }], gaps: [] }))
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Give the display line N' }, EXEC)
  assert.equal(result.review.rejectedObjectionCount, 1)
  assert.equal(result.review.validObjectionCount, 0)
  assert.equal(result.review.correctionRounds, 0)
  assert.equal(llm.calls.stream.length, 2, 'No correction for a program-verified coordinate pair')
  assert.equal(result.status, 'confirmed')
  assert.match(result.summary, /display line 1/)
  assert.equal(result.evidence[0].verified, true)
  const reviewCall = llm.calls.stream[1]
  assert.match(reviewCall.system, /Display line numbers are the outer 1-based "N: " prefixes/)
  assert.match(reviewCall.system, /NOT the display line number/)
  assert.match(reviewCall.system, /Never object to a verified citation merely because the original text carries its own internal line numbers/)
  assert.match(reviewCall.system, /at most 8 issues/)
})

test('a genuine wrong_citation on a different line still triggers one correction', async () => {
  const m = material('184: 181: WARN ledger drift turn=2 n=0\n185: 182: INFO ok\n')
  // The read cites the WARN quote at the wrong display line (line 2), so
  // program verification marks it unverified and the reviewer supplies line 1.
  const issue = { kind: 'wrong_citation', detail: 'The WARN text is on display line 1, not line 2.',
    counterEvidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: '181: WARN ledger drift turn=2 n=0' }] }
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') return textChunks({ verdict: 'issues_found', issues: [issue] })
    if (stage === 'correct') {
      return textChunks({ status: 'confirmed', summary: 'The WARN row is at display line 1.',
        evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: '181: WARN ledger drift turn=2 n=0' }], gaps: [] })
    }
    return textChunks({ status: 'confirmed', summary: 'The WARN row is at display line 2.',
      evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: '181: WARN ledger drift turn=2 n=0' }], gaps: [] })
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Give the display line N' }, EXEC)
  assert.equal(result.review.validObjectionCount >= 1, true)
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(result.review.verdict, 'corrected')
  assert.equal(result.evidence[0].line, 1)
})

function systemOneFetch({ screening, review, usage = { inputTokens: 7 } } = {}) {
  const calls = []
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body)
    calls.push(body)
    if (body.state.candidates) {
      return jsonResponse({ answers: Object.fromEntries(body.state.candidates.map(candidate => [candidate.id, { choice: screening?.(candidate) ?? 'include' }])) })
    }
    const answers = Object.fromEntries(Object.keys(body.questions).map(id => [id, { choice: review?.(id, body) ??
      (id === 'summary' || id.startsWith('evidence-') ? 'supported' : 'covered') }]))
    return jsonResponse({ answers, model: 'group/jev', usage })
  }
  return { calls, fetchImpl }
}
// --- Round-2 independent review reproductions (#144 / PR #146) ---

test('round2 P1-1: dual review adjudicates bare numeric 80 vs 443 citing the same current port=443 line', async () => {
  const m = material('first port=80\ncurrent port=443\n')
  let reads = 0
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'read') {
      reads += 1
      return textChunks({ status: 'confirmed', summary: reads === 1 ? '80' : '443',
        evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'current port=443' }], gaps: [] }, [{ delayMs: 2 }])
    }
    if (stage === 'adjudicate') {
      return textChunks({ status: 'confirmed', summary: '443',
        evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'current port=443' }], gaps: [] })
    }
    return textChunks('unexpected stage')
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'What is the current port?' }, EXEC)
  assert.equal(result.review.correctionRounds, 1, 'bare 80 vs 443 must trigger the single adjudication')
  assert.equal(result.summary, '443')
  assert.equal(result.status, 'confirmed')
})

test('round2 P1-1: dual review never promotes an uncertain partial summary over a confirmed read', async () => {
  const m = material('first port=80\ncurrent port=443\n')
  let reads = 0
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'read') {
      reads += 1
      return textChunks({ status: reads === 1 ? 'partial' : 'confirmed', summary: reads === 1 ? 'not sure' : '443',
        evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'current port=443' }], gaps: [] }, [{ delayMs: 2 }])
    }
    if (stage === 'adjudicate') {
      return textChunks({ status: 'confirmed', summary: '443',
        evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'current port=443' }], gaps: [] })
    }
    return textChunks('unexpected stage')
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'What is the current port?' }, EXEC)
  assert.equal(result.review.correctionRounds, 1, 'uncertain vs confirmed must be adjudicated, never auto-merged')
  assert.equal(result.summary, '443')
  assert.equal(result.status, 'confirmed')
})

test('round2 P1-1: dual review still merges identical or provably compatible conclusions without adjudication', async () => {
  const m = material('first port=80\ncurrent port=443\n')
  const llm = routedLlm(options => textChunks({ status: 'confirmed', summary: '443',
    evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'current port=443' }], gaps: [] }))
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'What is the current port?' }, EXEC)
  assert.equal(result.review.correctionRounds, 0)
  assert.equal(result.review.verdict, 'pass')
  assert.equal(result.status, 'confirmed')
  assert.equal(result.summary, '443')
})

for (const mode of ['llm', 'jev', 'dual']) {
  test(`round2 P1-2 (${mode}): swapping the citation to the counter-evidence line while keeping the refuted bare value is downgraded`, async () => {
    const m = material('first port=80\ncurrent port=443\n')
    let reads = 0
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body)
      return jsonResponse({ answers: Object.fromEntries(Object.keys(body.questions).map(id => [id, { choice: id === 'summary' ? 'unsupported' : 'supported' }])) })
    }
    const llm = routedLlm(options => {
      const stage = stageOf(options.system)
      if (stage === 'read') {
        reads += 1
        return textChunks({ status: 'confirmed', summary: mode === 'dual' && reads === 1 ? '80' : '443',
          evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'current port=443' }], gaps: [] })
      }
      if (stage === 'review') {
        return textChunks({ verdict: 'issues_found', issues: [{ kind: 'unsupported_claim', detail: 'The first port is 80 on line 1.',
          counterEvidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'first port=80' }] }] })
      }
      if (stage === 'correct' || stage === 'adjudicate') {
        return textChunks({ status: 'confirmed', summary: '443',
          evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'first port=80' }], gaps: [] })
      }
      return textChunks('unexpected')
    })
    const settings = mode === 'jev'
      ? settingsWith({ enabled: true, mode: 'jev' })
      : settingsWith({ enabled: true, mode, provider: 'reviewer', model: 'big' })
    const tool = toolFor({ llm, materials: [m], settings, fetchImpl })
    const result = await tool.execute({ sources: ['notes.txt'], task: 'What is the first port?' }, EXEC)
    assert.equal(result.review.correctionRounds, 1)
    assert.equal(result.status, 'partial', `${mode}: citing first port=80 while answering 443 must not count as corrected`)
    assert.equal(result.review.verdict, 'downgraded')
  })
}

test('round2 P1-2 (llm): adopting the counter-evidence value 80 with its quote is corrected', async () => {
  const m = material('first port=80\ncurrent port=443\n')
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') return textChunks({ verdict: 'issues_found', issues: [{ kind: 'unsupported_claim', detail: 'Line 1 is first port=80.',
      counterEvidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'first port=80' }] }] })
    if (stage === 'correct') return textChunks({ status: 'confirmed', summary: '80',
      evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'first port=80' }], gaps: [] })
    return textChunks({ status: 'confirmed', summary: '443',
      evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'current port=443' }], gaps: [] })
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'What is the first port?' }, EXEC)
  assert.equal(result.status, 'confirmed')
  assert.equal(result.summary, '80')
  assert.equal(result.review.verdict, 'corrected')
})

test('round2 P1-3: internal reviewer free text and rejected draft summaries never leak into the tool result', async () => {
  const marker = 'REVIEWER_PRIVATE_MARKER'
  const m = material('first port=80\ncurrent port=443\n')
  for (const mode of ['llm', 'jev', 'dual']) {
    let reads = 0
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body)
      return jsonResponse({ answers: Object.fromEntries(Object.keys(body.questions).map(id => [id, { choice: id === 'summary' ? 'unsupported' : 'supported' }])) })
    }
    const llm = routedLlm(options => {
      const stage = stageOf(options.system)
      if (stage === 'read') {
        reads += 1
        return textChunks({ status: 'confirmed', summary: mode === 'dual' && reads === 1 ? `${marker} 80` : '443',
          evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'current port=443' }], gaps: [] })
      }
      if (stage === 'review') return textChunks({ verdict: 'issues_found', issues: [{ kind: 'unsupported_claim', detail: `${marker} private reasoning`,
        counterEvidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'first port=80' }] }] })
      // Correction/adjudication fails to resolve the objection, forcing downgraded gaps.
      return textChunks({ status: 'partial', summary: 'unresolved', evidence: [], gaps: [] })
    })
    const settings = mode === 'jev'
      ? settingsWith({ enabled: true, mode: 'jev' })
      : settingsWith({ enabled: true, mode, provider: 'reviewer', model: 'big' })
    const tool = toolFor({ llm, materials: [m], settings, fetchImpl })
    const result = await tool.execute({ sources: ['notes.txt'], task: 'What is the first port?' }, EXEC)
    assert.equal(result.review.correctionRounds, 1)
    assert.equal(JSON.stringify(result).includes(marker), false, `${mode} leaked the internal marker to the main model`)
  }
})

test('round2 P2-1: tiny maxObjectionBytes refuses to send a correction without a usable objection', async () => {
  const { assembleBoundedInput } = await import('../delegate-review.js')
  const m = material('port=80\ncurrent port=443\n')
  const built = assembleBoundedInput({
    system: 'You are correcting one delegated read.', task: 'current port?',
    sections: ['CURRENT RESULT:', '{"status":"confirmed","summary":"80"}'],
    concerns: ['unsupported_claim: current port is 443 on line 2'],
    materials: [m], ranges: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2 }],
    maxObjectionBytes: 8, maxInputBytes: 1024,
  })
  assert.equal(built.ok, false, 'an 8-byte objection cap cannot carry a usable objection and must refuse')

  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') return textChunks({ verdict: 'issues_found', issues: [{ kind: 'unsupported_claim', detail: 'current port is 443 on line 2',
      counterEvidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'current port=443' }] }] })
    if (stage === 'correct') return textChunks({ status: 'confirmed', summary: '443',
      evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'current port=443' }], gaps: [] })
    return textChunks({ status: 'confirmed', summary: '80', evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'port=80' }], gaps: [] })
  })
  const tool = toolFor({ llm, materials: [m], settings: { ...SETTINGS, maxInputBytes: 8192,
    review: resolveReviewSettings({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big', maxObjectionBytes: 8 }) } })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'current port?' }, EXEC)
  assert.equal(llm.calls.stream.some(call => stageOf(call.system) === 'correct'), false, 'no objection-less correction request may be sent')
  assert.equal(result.status, 'partial')
})

test('round2 H1: a valid reviewer counter-quote that accidentally repeats the outer display prefix is accepted', async () => {
  const m = material('221: INFO ok\n222: INFO ok\n223: WARN ledger drift turn=13 n=6\n')
  const issue = { kind: 'omitted_fact', detail: 'The last WARN is on display line 3, not line 1.',
    counterEvidence: [{ source: 'notes.txt', version: m.version, line: 3, endLine: 3, quote: '3: 223: WARN ledger drift turn=13 n=6' }] }
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') return textChunks({ verdict: 'issues_found', issues: [issue] })
    if (stage === 'correct') return textChunks({ status: 'confirmed', summary: 'The last WARN is at display line 3.',
      evidence: [{ source: 'notes.txt', version: m.version, line: 3, endLine: 3, quote: '223: WARN ledger drift turn=13 n=6' }], gaps: [] })
    return textChunks({ status: 'confirmed', summary: 'The last WARN is at display line 1.',
      evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: '221: INFO ok' }], gaps: [] })
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'What is the display line of the last WARN?' }, EXEC)
  assert.equal(result.review.validObjectionCount, 1)
  assert.equal(result.review.rejectedObjectionCount, 0)
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(result.review.verdict, 'corrected')
  assert.equal(result.status, 'confirmed')
})

// --- Plan A subtraction fixes (#144 / PR #146) ---

test('planA-1: numeric summary compatibility is order independent', async () => {
  const { substantiveConflicts } = await import('../delegate-review.js')
  const m = material('line a\nline b\n')
  const read = (summary, line, quote) => ({ status: 'confirmed', summary, coverage: [], gaps: [],
    evidence: [{ source: 'notes.txt', version: m.version, line, endLine: line, quote, verified: true }] })
  const a = read('There are 5 warnings', 1, 'line a')
  const b = read('There are 5 warnings, last at line 212', 2, 'line b')
  assert.ok(substantiveConflicts(a, b).length > 0, 'A,B must not auto-merge')
  assert.ok(substantiveConflicts(b, a).length > 0, 'B,A must not auto-merge')
})

test('planA-2: disjoint prose conclusions that merely share a word are adjudicated', async () => {
  const m = material('Alpha failed\nBeta failed\n')
  let reads = 0
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'read') {
      reads += 1
      return textChunks({ status: 'confirmed', summary: reads === 1 ? 'Alpha failed.' : 'Beta failed.',
        evidence: [{ source: 'notes.txt', version: m.version, line: reads, endLine: reads, quote: reads === 1 ? 'Alpha failed' : 'Beta failed' }], gaps: [] }, [{ delayMs: 2 }])
    }
    if (stage === 'adjudicate') return textChunks({ status: 'confirmed', summary: 'Beta failed.',
      evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: 'Beta failed' }], gaps: [] })
    return textChunks('unexpected')
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Which component failed?' }, EXEC)
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(result.review.verdict, 'corrected')
  assert.equal(result.summary, 'Beta failed.')
})

test('planA-3: a dual adjudication citing a third line neither read cited is accepted', async () => {
  const m = material('status=pending\nstatus=retrying\nstatus=completed\n')
  let reads = 0
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'read') {
      reads += 1
      return textChunks({ status: 'confirmed', summary: reads === 1 ? 'status is pending' : 'status is retrying',
        evidence: [{ source: 'notes.txt', version: m.version, line: reads, endLine: reads, quote: reads === 1 ? 'status=pending' : 'status=retrying' }], gaps: [] }, [{ delayMs: 2 }])
    }
    if (stage === 'adjudicate') return textChunks({ status: 'confirmed', summary: 'status is completed',
      evidence: [{ source: 'notes.txt', version: m.version, line: 3, endLine: 3, quote: 'status=completed' }], gaps: [] })
    return textChunks('unexpected')
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'What is the final status?' }, EXEC)
  assert.equal(result.review.correctionRounds, 1)
  assert.equal(result.review.verdict, 'corrected')
  assert.equal(result.status, 'confirmed')
  assert.equal(result.summary, 'status is completed')
  assert.equal(result.evidence[0].line, 3)
})

test('planA-4: full unscreened view is labelled as such and omitted ranges are not appended twice', async () => {
  const rows = Array.from({ length: 20 }, (_, i) => `row ${i + 1} ${'z'.repeat(80)}\n`)
  const m = material(rows.join(''), 'large.txt')
  const jev = { ...jevDefaults, enabled: true, minInputBytes: 1, chunkBytes: 512, timeoutMs: 5000 }
  const { fetchImpl } = systemOneFetch({ screening: c => c.startLine <= 1 && c.endLine >= 1 ? 'exclude' : 'include' })
  let reviewPrompt = ''
  const llm = routedLlm(options => {
    if (stageOf(options.system) === 'review') {
      reviewPrompt = options.messages.map(msg => msg.content.map(b => b.text).join('')).join('\n')
      return textChunks({ verdict: 'pass', issues: [] })
    }
    return textChunks({ status: 'partial', summary: 'Visible rows checked.',
      evidence: [{ source: 'large.txt', version: m.version, line: 6, endLine: 6, quote: rows[5].trim() }], gaps: ['rows 1-5 omitted'] })
  })
  const tool = toolFor({ llm, materials: [m], settings: { ...SETTINGS, maxInputBytes: 65536, jev,
    review: resolveReviewSettings({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) }, fetchImpl })
  await tool.execute({ sources: ['large.txt'], task: 'check rows' }, EXEC)
  assert.match(reviewPrompt, /VIEW NOTE:/)
  assert.match(reviewPrompt, /OMITTED BY SCREENING/)
  assert.match(reviewPrompt, /MATERIAL \(complete unscreened material\):/)
  assert.doesNotMatch(reviewPrompt, /MATERIAL \(same view as the first read\):/)
  assert.doesNotMatch(reviewPrompt, /EXCERPTS \(original 1-based display line numbers\):/)
})

test('planA-5: a reviewer quote whose text itself starts with the display number is kept whole', async () => {
  const m = material('1: ok\n2: other\n')
  const issue = { kind: 'omitted_fact', detail: 'Line 1 matters.',
    counterEvidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: '1: ok' }] }
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') return textChunks({ verdict: 'issues_found', issues: [issue] })
    if (stage === 'correct') return textChunks({ status: 'confirmed', summary: 'Line 1 is ok.',
      evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: '1: ok' }], gaps: [] })
    return textChunks({ status: 'confirmed', summary: 'Line 2 is other.',
      evidence: [{ source: 'notes.txt', version: m.version, line: 2, endLine: 2, quote: '2: other' }], gaps: [] })
  })
  const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big' }) })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'What matters?' }, EXEC)
  assert.equal(result.review.validObjectionCount, 1)
  assert.equal(result.review.rejectedObjectionCount, 0)
  assert.equal(result.review.verdict, 'corrected')
  assert.equal(result.status, 'confirmed')
})

test('planA-6: samePairs checks full set equality symmetrically and does not fall through to word overlap', async () => {
  const { substantiveConflicts } = await import('../delegate-review.js')
  const m = material('mode=fast mode=slow\nenv=prod debug=on\n')
  const read = (summary, line, quote) => ({ status: 'confirmed', summary, coverage: [], gaps: [],
    evidence: [{ source: 'notes.txt', version: m.version, line, endLine: line, quote, verified: true }] })
  const a1 = read('mode=fast', 1, 'mode=fast mode=slow')
  const b1 = read('mode=fast, mode=slow', 1, 'mode=fast mode=slow')
  assert.ok(substantiveConflicts(a1, b1).length > 0, 'subset pair must not auto-merge')
  assert.ok(substantiveConflicts(b1, a1).length > 0, 'superset pair must not auto-merge')
  const a2 = read('env=prod', 2, 'env=prod debug=on')
  const b2 = read('env=prod and debug=on', 2, 'env=prod debug=on')
  assert.ok(substantiveConflicts(a2, b2).length > 0, 'extra key on same line must not fall through to word overlap')
  assert.ok(substantiveConflicts(b2, a2).length > 0, 'reverse extra key must not fall through')
})

test('planA-7: dual adjudication citing unrelated, bare-mismatched, or uncertain evidence is downgraded', async () => {
  const m = material('first port=80\nhello world\n80\nenv=prod\n')
  const cases = [
    ['unrelated line for bare answer', '443', 2, 'hello world'],
    ['truncated quote for bare answer', '443', 1, 'first port'],
    ['bare numeric line mismatch', '443', 3, '80'],
    ['unrelated key=value for prose answer', 'port is 443', 4, 'env=prod'],
    ['uncertain summary after adjudication', 'not sure', 1, 'first port=80'],
  ]
  for (const [label, summary, line, quote] of cases) {
    let reads = 0
    const llm = routedLlm(options => {
      const stage = stageOf(options.system)
      if (stage === 'read') {
        reads += 1
        return textChunks({ status: 'confirmed', summary: reads === 1 ? '80' : '443',
          evidence: [{ source: 'notes.txt', version: m.version, line: 1, endLine: 1, quote: 'first port=80' }], gaps: [] }, [{ delayMs: 2 }])
      }
      if (stage === 'adjudicate') {
        return textChunks({ status: 'confirmed', summary,
          evidence: [{ source: 'notes.txt', version: m.version, line, endLine: line, quote }], gaps: [] })
      }
      return textChunks('unexpected')
    })
    const tool = toolFor({ llm, materials: [m], settings: settingsWith({ enabled: true, mode: 'dual', provider: 'reviewer', model: 'big' }) })
    const result = await tool.execute({ sources: ['notes.txt'], task: 'What is the port?' }, EXEC)
    assert.equal(result.status, 'partial', `${label}: must be capped at partial`)
    assert.equal(result.review.verdict, 'downgraded', `${label}: must be downgraded`)
  }
})

test('planA-8: tight budget never emits VIEW NOTE without full material, drops truncation gaps, or drops counter-evidence excerpts first', async () => {
  const rows = Array.from({ length: 12 }, (_, i) => `row ${i + 1} ${i === 1 ? 'old=aaa' : i === 10 ? 'new=bbb' : 'z'.repeat(80)}\n`)
  const m = material(rows.join(''), 'large.txt')
  const base = renderTestMaterials([m])
  const jev = { ...jevDefaults, enabled: true, minInputBytes: 1, chunkBytes: 256, timeoutMs: 5000 }
  const { fetchImpl } = systemOneFetch({ screening: c => (c.startLine <= 1 && c.endLine >= 1 ? 'exclude' : 'include') })
  const longSummary = 'summary '.repeat(350)
  let reviewPrompt = ''
  let correctionPrompt = ''
  const llm = routedLlm(options => {
    const stage = stageOf(options.system)
    if (stage === 'review') {
      reviewPrompt = options.messages.map(msg => msg.content.map(b => b.text).join('')).join('\n')
      return textChunks({ verdict: 'issues_found', issues: [{ kind: 'unsupported_claim', detail: 'Line 11 has new=bbb.',
        counterEvidence: [{ source: 'large.txt', version: m.version, line: 11, endLine: 11, quote: rows[10].trim() }] }] })
    }
    if (stage === 'correct') {
      correctionPrompt = options.messages.map(msg => msg.content.map(b => b.text).join('')).join('\n')
      return textChunks({ status: 'confirmed', summary: 'new=bbb',
        evidence: [{ source: 'large.txt', version: m.version, line: 11, endLine: 11, quote: rows[10].trim() }], gaps: [] })
    }
    return textChunks({ status: 'partial', summary: longSummary,
      evidence: [{ source: 'large.txt', version: m.version, line: 2, endLine: 2, quote: rows[1].trim() }], gaps: [] })
  })
  // Just above base + task + 4096, so the naive 4096 reserve thinks fullFits=true
  // even though system prompt + long reader summary + full material exceed maxInputBytes.
  const maxInputBytes = Buffer.byteLength(base) + 4200
  const tool = toolFor({ llm, materials: [m], settings: { ...SETTINGS, maxInputBytes, jev,
    review: resolveReviewSettings({ enabled: true, mode: 'llm', provider: 'reviewer', model: 'big', maxObjectionBytes: 240 }) }, fetchImpl })
  const result = await tool.execute({ sources: ['large.txt'], task: 'check rows' }, EXEC)
  if (reviewPrompt.includes('VIEW NOTE:')) {
    assert.match(reviewPrompt, /MATERIAL \(complete unscreened material\):/, 'VIEW NOTE must only appear when complete material is included')
  }
  assert.doesNotMatch(reviewPrompt, /READER RESULT:\s*\n\nMATERIAL/, 'READER RESULT heading must never be left dangling without its JSON')
  if (!reviewPrompt.includes('MATERIAL (complete unscreened material):') && !reviewPrompt.includes('1: row 1 ')) {
    assert.ok(result.gaps.some(g => /limited by the input budget/.test(g)), 'dropped omitted ranges must be declared in gaps')
  }
  assert.match(correctionPrompt, /new=bbb/, 'tight-budget correction fallback must keep counter-evidence excerpts ahead of old reader evidence')
})

test('planA-9: assembleBoundedInput reports truncated when dropping a middle section to keep the view', async () => {
  const { assembleBoundedInput } = await import('../delegate-review.js')
  const built = assembleBoundedInput({
    system: 'sys', task: 'q',
    sections: [`READER RESULT:\n${'x'.repeat(200)}`],
    concerns: [], ranges: [], materials: [],
    materialView: 'short body',
    maxInputBytes: 120,
  })
  assert.equal(built.ok, true)
  assert.equal(built.truncated, true)
})
