import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply, inject } from '../index.js'
import {
  assembleDelegateResult, createDelegateReadTool, delegateReadPurpose,
  delegateReadToolName, parseDelegateOutput, runDelegateInference, verifyEvidence,
} from '../delegate-read-tool.js'

const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex')
const TEXT = 'alpha\nbeta\ngamma\n'
const VERSION = sha256(TEXT)
const MATERIAL = { source: 'notes.txt', version: VERSION, textDigest: VERSION, totalBytes: Buffer.byteLength(TEXT),
  text: TEXT, lines: 4, complete: true }
const MATERIALS = [MATERIAL]
const SETTINGS = { enabled: true, provider: 'fixture', model: 'small', maxInputBytes: 4096,
  maxOutputTokens: 256, timeoutMs: 5000, reasoningEffort: 'low' }
const EXEC = { agent: { session: { id: 'fixture-session' } } }

const output = (overrides = {}) => ({ status: 'confirmed', summary: 'Beta follows alpha.',
  evidence: [{ source: 'notes.txt', version: VERSION, line: 2, endLine: 2, quote: 'beta' }], gaps: [], ...overrides })

function chunksFor(value, extra = []) {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    ...extra,
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

// Mirrors the host LlmRuntime surface this tool uses: prepareCall(config,
// signal, configure) then one stream(options). WAIT hangs until aborted.
function scriptedLlm(chunks, { prepareError, streamError } = {}) {
  const calls = { prepare: [], stream: [] }
  return {
    calls,
    async prepareCall(config, signal, configure) {
      calls.prepare.push({ config, signal })
      if (prepareError) throw prepareError
      const controls = configure ? configure({ ...config }, { id: config.model, reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } }) : config
      const resolved = { ...config, ...controls }
      return {
        config: resolved,
        async *stream(options) {
          calls.stream.push(options)
          if (streamError) throw streamError
          for (const chunk of typeof chunks === 'function' ? chunks(options) : chunks) {
            if (chunk === 'WAIT') {
              await new Promise((_resolve, reject) => options.signal.addEventListener('abort',
                () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }))
            } else yield chunk
          }
        },
      }
    },
  }
}

function toolFor({ llm, resolve, settings = SETTINGS, materials = MATERIALS }) {
  const reads = []
  const tool = createDelegateReadTool({
    ctx: { llm },
    sources: { resolve: resolve ?? (async (sources, options) => {
      reads.push({ sources, options })
      return { status: 'ok', materials, taskBytes: Buffer.byteLength(options.task), totalBytes: 0 }
    }) },
    settings,
  })
  return { tool, reads }
}

test('a confirmed answer cites verified evidence and sends one tool-less request', async () => {
  const llm = scriptedLlm(chunksFor(output(), [{ type: 'usage', usage: { inputTokens: 11, outputTokens: 7 } }]))
  const { tool, reads } = toolFor({ llm })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'Where is beta?' }, EXEC)
  assert.deepEqual(result, {
    status: 'confirmed', summary: 'Beta follows alpha.',
    evidence: [{ source: 'notes.txt', version: VERSION, line: 2, endLine: 2, quote: 'beta', verified: true }],
    coverage: [{ source: 'notes.txt', totalBytes: MATERIAL.totalBytes, includedBytes: MATERIAL.totalBytes, complete: true }],
    gaps: [],
  })
  assert.equal(reads.length, 1)
  assert.deepEqual(reads[0].sources, ['notes.txt'])
  assert.equal(reads[0].options.task, 'Where is beta?')
  assert.equal(reads[0].options.maxInputBytes, SETTINGS.maxInputBytes)
  assert.equal(llm.calls.prepare.length, 1)
  assert.deepEqual(llm.calls.prepare[0].config, { provider: 'fixture', model: 'small', maxTokens: 256 })
  const [request] = llm.calls.stream
  assert.equal(request.provider, 'fixture')
  assert.equal(request.model, 'small')
  assert.equal(request.maxTokens, 256)
  assert.equal(request.reasoningEffort, 'low')
  assert.equal(request.tools, undefined, 'The auxiliary request must carry no tools')
  assert.equal(request.purpose, delegateReadPurpose)
  assert.equal(request.sessionId, 'fixture-session')
  assert.ok(request.signal)
  assert.match(request.system, /auxiliary reading model/)
  assert.match(request.system, /JSON object/)
  assert.equal(request.messages.length, 2)
  const [material, task] = request.messages
  assert.equal(material.role, 'user')
  assert.match(material.id, /^[0-9a-f-]{36}$/)
  assert.deepEqual(material.source, { kind: 'context-staging-delegate-read' })
  assert.match(material.content[0].text, /^MATERIAL 1\nSOURCE: notes\.txt\nVERSION: [a-f0-9]{64}/)
  assert.match(material.content[0].text, /1: alpha\n2: beta\n3: gamma\n4: \n$/)
  assert.match(task.content[0].text, /^TASK:\nWhere is beta\?/)
})

test('partial and unconfirmed answers keep their status and calculate coverage', () => {
  const partial = assembleDelegateResult(MATERIALS, output({ status: 'partial',
    evidence: [{ source: 'notes.txt', version: VERSION, line: 2, endLine: 2, quote: 'beta' }] }))
  assert.equal(partial.status, 'partial')
  assert.deepEqual(partial.gaps, [])
  const unconfirmed = assembleDelegateResult(MATERIALS, output({ status: 'unconfirmed', summary: 'Not in the material.', evidence: [] }))
  assert.equal(unconfirmed.status, 'unconfirmed')
  assert.deepEqual(unconfirmed.evidence, [])
  assert.deepEqual(unconfirmed.coverage, [{ source: 'notes.txt', totalBytes: MATERIAL.totalBytes,
    includedBytes: MATERIAL.totalBytes, complete: true }])
})

test('fabricated excerpts and wrong line numbers are unverified and downgrade confirmed', () => {
  const fabricated = assembleDelegateResult(MATERIALS, output({
    evidence: [{ source: 'notes.txt', version: VERSION, line: 2, endLine: 2, quote: 'delta' }] }))
  assert.equal(fabricated.status, 'partial')
  assert.equal(fabricated.evidence[0].verified, false)
  assert.match(fabricated.gaps[0], /does not match the material verbatim/)
  const wrongLine = assembleDelegateResult(MATERIALS, output({
    evidence: [{ source: 'notes.txt', version: VERSION, line: 3, endLine: 3, quote: 'beta' }] }))
  assert.equal(wrongLine.status, 'partial')
  assert.equal(wrongLine.evidence[0].verified, false)
  const wrongVersion = assembleDelegateResult(MATERIALS, output({
    evidence: [{ source: 'notes.txt', version: 'f'.repeat(64), line: 2, endLine: 2, quote: 'beta' }] }))
  assert.equal(wrongVersion.evidence[0].verified, false)
  assert.match(wrongVersion.gaps[0], /version/)
  const unknownSource = assembleDelegateResult(MATERIALS, output({
    evidence: [{ source: 'other.txt', version: VERSION, line: 1, endLine: 1, quote: 'alpha' }] }))
  assert.equal(unknownSource.evidence[0].verified, false)
  const outOfRange = assembleDelegateResult(MATERIALS, output({
    evidence: [{ source: 'notes.txt', version: VERSION, line: 9, endLine: 9, quote: 'alpha' }] }))
  assert.equal(outOfRange.evidence[0].verified, false)
  const noEvidence = assembleDelegateResult(MATERIALS, output({ evidence: [] }))
  assert.equal(noEvidence.status, 'partial')
  assert.match(noEvidence.gaps[0], /No evidence/)
  // A quote spanning several lines matches the joined line range.
  assert.equal(verifyEvidence(MATERIALS, [{ source: 'notes.txt', version: VERSION, line: 1, endLine: 2, quote: 'alpha\nbeta' }])
    .evidence[0].verified, true)
})

test('malformed model output fails as invalid_output without a confirmed status', async () => {
  for (const text of ['not json', '[]', JSON.stringify({ status: 'confirmed' }),
    JSON.stringify({ status: 'done', summary: 'x' }), JSON.stringify({ status: 'confirmed', summary: 'x', evidence: 'yes' })]) {
    const llm = scriptedLlm(chunksFor(text))
    const { tool } = toolFor({ llm })
    const result = await tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
    assert.equal(result.status, 'failed', text)
    assert.equal(result.error.kind, 'invalid_output', text)
    assert.deepEqual(result.evidence, [])
    assert.equal(llm.calls.stream.length, 1, 'A malformed answer is never retried')
  }
  const truncated = scriptedLlm([{ type: 'text-delta', index: 0, text: '{"status":"confirmed"' },
    { type: 'finish', reason: { kind: 'max-tokens' } }])
  assert.equal((await toolFor({ llm: truncated }).tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)).error.kind, 'invalid_output')
  const noFinish = scriptedLlm([{ type: 'text-delta', index: 0, text: '{}' }])
  assert.equal((await toolFor({ llm: noFinish }).tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)).error.kind, 'no_model')
})

test('a rate-limited request keeps retryAfterMs and is not retried', async () => {
  const limited = Object.assign(new Error('Too many requests'), { code: 'RATE_LIMIT',
    failure: { code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 1500, message: 'Too many requests' } })
  const llm = scriptedLlm([], { prepareError: limited })
  const result = await toolFor({ llm }).tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  assert.equal(result.status, 'failed')
  assert.deepEqual(result.error, { kind: 'rate_limit', message: 'Too many requests', retryAfterMs: 1500 })
  assert.equal(llm.calls.prepare.length, 1)
  assert.equal(llm.calls.stream.length, 0)
  const inBand = scriptedLlm([{ type: 'finish', reason: { kind: 'error',
    failure: { code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 2500, message: 'slow down' } } }])
  const second = await toolFor({ llm: inBand }).tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  assert.deepEqual(second.error, { kind: 'rate_limit', message: 'slow down', retryAfterMs: 2500 })
  assert.equal(inBand.calls.stream.length, 1)
})

test('a request past its deadline fails as timeout', async () => {
  const llm = scriptedLlm(['WAIT'])
  const { tool } = toolFor({ llm, settings: { ...SETTINGS, timeoutMs: 25 } })
  const result = await tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  assert.equal(result.status, 'failed')
  assert.equal(result.error.kind, 'timeout')
  assert.doesNotMatch(result.error.message, /cancelled/)
})

test('cancellation is reported as aborted, not timeout', async () => {
  const controller = new AbortController()
  const llm = scriptedLlm(['WAIT'])
  const { tool } = toolFor({ llm })
  const pending = tool.execute({ sources: ['notes.txt'], task: 'q' }, { ...EXEC, signal: controller.signal })
  setTimeout(() => controller.abort(), 10)
  const result = await pending
  assert.equal(result.status, 'failed')
  assert.equal(result.error.kind, 'aborted')
})

test('material resolution before any model call reports its own classification', async () => {
  const llm = scriptedLlm([])
  const windowTool = toolFor({ llm, resolve: async () => ({ status: 'failed', error: { kind: 'window_exceeded', message: 'too big' } }) }).tool
  const window = await windowTool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  assert.deepEqual(window.error, { kind: 'window_exceeded', message: 'too big' })
  assert.equal(llm.calls.prepare.length, 0)
  const missingTool = toolFor({ llm, resolve: async () => ({ status: 'failed', error: { kind: 'not_found', message: 'gone' } }) }).tool
  const missing = await missingTool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
  assert.equal(missing.status, 'failed')
  assert.equal(missing.error.kind, 'material_unavailable')
  assert.match(missing.error.message, /not_found: gone/)
  const abortedTool = toolFor({ llm, resolve: async () => ({ status: 'failed', error: { kind: 'aborted', message: 'cancelled' } }) }).tool
  assert.equal((await abortedTool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)).error.kind, 'aborted')
})

test('an incomplete route makes no model call at all', async () => {
  const llm = scriptedLlm([])
  for (const settings of [{ ...SETTINGS, provider: undefined }, { ...SETTINGS, model: undefined }]) {
    const { tool } = toolFor({ llm, settings })
    const result = await tool.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)
    assert.equal(result.status, 'failed')
    assert.equal(result.error.kind, 'no_model')
  }
  assert.equal(llm.calls.prepare.length, 0)
  assert.equal(llm.calls.stream.length, 0)
  const noService = toolFor({ llm: undefined }).tool
  assert.equal((await noService.execute({ sources: ['notes.txt'], task: 'q' }, EXEC)).error.kind, 'no_model')
})

test('the tool is registered only while assisted reading is enabled and is disposed on unload', async t => {
  assert.ok(inject.includes('llm'), 'ctx.llm must be declared in inject')
  const root = await mkdtemp(join(tmpdir(), 'cs-delegate-register-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const mount = config => {
    const tools = new Map()
    const disposers = []
    const ctx = {
      fiber: { entry: 'context-staging' },
      get: () => undefined,
      tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
      sessions: { get: () => undefined, flush: async () => true },
      tokenMeter: { estimateMessage: message => JSON.stringify(message.content).length },
      agents: {},
      llm: scriptedLlm([]),
      inject() {},
      on() {},
      effect(setup) { const dispose = setup(); if (dispose) disposers.push(dispose) },
    }
    apply(ctx, config)
    return { tools, disposers }
  }
  const base = { evidenceDir: root, enabled: true, autoStage: true }
  const disabled = mount(base)
  assert.equal(disabled.tools.has(delegateReadToolName), false)
  for (const dispose of disabled.disposers) dispose()
  assert.equal(disabled.tools.has(delegateReadToolName), false, 'Disabled settings register nothing')
  const enabled = mount({ ...base, delegateRead: { enabled: true, provider: 'fixture', model: 'small' } })
  assert.equal(enabled.tools.has(delegateReadToolName), true)
  assert.ok(enabled.disposers.length >= 1)
  for (const dispose of enabled.disposers) dispose()
  assert.equal(enabled.tools.has(delegateReadToolName), false, 'Unload disposes the tool registration')
})

test('the published tool schema accepts 1-8 sources and a non-empty task', async () => {
  const { tool } = toolFor({ llm: scriptedLlm([]) })
  assert.equal(tool.name, delegateReadToolName)
  assert.equal(tool.description, '将指定文件或已保存的历史材料交给辅助模型，根据具体问题提取结论和原文证据。适用于大型材料的定向阅读和分析。需要逐字原文或精确定位时，可直接使用现有读取工具。')
  assert.deepEqual(tool.parameters.required, ['sources', 'task'])
  assert.equal(tool.parameters.additionalProperties, false)
  assert.equal(tool.parameters.properties.sources.minItems, 1)
  assert.equal(tool.parameters.properties.sources.maxItems, 8)
  assert.equal(tool.parameters.properties.sources.items.oneOf.length, 3)
  assert.equal(tool.parameters.properties.task.minLength, 1)
  assert.equal(tool.guidance, undefined)
  const rendered = tool.output.render({}, { status: 'unconfirmed', summary: 's', evidence: [], coverage: [], gaps: [] })
  assert.deepEqual(rendered, [{ type: 'text', text: '{"status":"unconfirmed","summary":"s","evidence":[],"coverage":[],"gaps":[]}' }])
  await assert.rejects(tool.execute({ sources: ['notes.txt'], task: '  ' }, EXEC), /non-empty task/)
})

test('one-shot inference returns usage and finish facts', async () => {
  const llm = scriptedLlm(chunksFor(output(), [{ type: 'usage', usage: { inputTokens: 3, outputTokens: 4 } }]))
  const inference = await runDelegateInference({ llm, settings: SETTINGS, materials: MATERIALS, task: 'q', sessionId: 's', signal: undefined })
  assert.equal(inference.ok, true)
  assert.equal(inference.finish, 'stop')
  assert.deepEqual(inference.usage, { inputTokens: 3, outputTokens: 4 })
  assert.equal(parseDelegateOutput(JSON.stringify(output())).value.evidence.length, 1)
})