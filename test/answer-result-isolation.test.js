import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../index.js'

async function run(t, order, interrupted = false, mismatch) {
  const root = await mkdtemp(join(import.meta.dirname, '.answer-isolation-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const listeners = new Map(), events = new Map(), replacements = []
  const session = { id: 'answer-isolation', seq: 1, surface: { nodes: [], contentGeneration: 0, replaceGeneration: 0 }, messages: [],
    requestContext: () => ({ provider: 'fixture', model: 'fixture', contextWindow: 32768 }),
    requestHeader: () => ({ config: { provider: 'fixture', model: 'fixture', maxTokens: 1024 } }),
    deriveMessages() { return this.messages }, deriveEventMessage: e => e.data.message,
    async readEvents(start) { return events.has(start) ? [events.get(start)] : [] },
    append(batch, data, options) { if (batch === 'user/message') { const e = { seq: this.seq++, type: batch, data, ...options }; events.set(e.seq, e); this.messages.push(data); return e } const published = batch.map(([type, data, options]) => {
      const e = { seq: this.seq++, type, data, ...options }; events.set(e.seq, e)
      if (type === 'tool/result') { const pos = this.surface.nodes.indexOf(options.surfaceOp.startSeq); assert(pos >= 0)
        this.surface.nodes[pos] = e.seq; replacements.push({ source: options.surfaceOp.startSeq, message: data.message }) } return e
    }); this.surface.contentGeneration++; this.surface.replaceGeneration++; return published },
  }
  const ctx = { on: (name, fn) => listeners.set(name, fn), effect: fn => fn(), get: () => undefined, inject() {},
    tools: { register() {} }, logger: { warn(...args) { throw new Error(args.map(String).join(' ')) } },
    sessions: { get: () => session, flush: async () => true },
    tokenMeter: { measure: () => ({ totalTokens: 2048 }), estimateMessage: m => JSON.stringify(m.content).length } }
  apply(ctx, { evidenceDir: root, enabled: true, autoStage: true, finalAnswerBatch: true, finalAnswerTools: ['read', 'grep', 'glob'], finalAnswerRetain: { read: [], grep: [], glob: [] } })
  listeners.get('session/created')?.(session)
  const signal = new AbortController().signal, agent = { session, inbox: { nextStep: [], nextTurn: [] } }
  const emit = (type, data, surfaceOp) => { const e = { seq: session.seq++, type, data: { turn: 1, step: 1, ...data }, surfaceOp }; events.set(e.seq, e);
    if (surfaceOp) { session.surface.nodes.push(e.seq); session.surface.contentGeneration++; session.messages.push(e.data.message) }
    listeners.get('session/event')(session, e); return e }
  emit('turn/start', {})
  emit('step/start', {})
  await listeners.get('agent/pre-step')({ agent, signal, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  const calls = order.map((name, i) => ({ type: 'tool-call', id: `call-${i}`, name, arguments: '{}' }))
  const prose = 'Keep this visible explanation.'
  emit('assistant/message', { message: { role: 'assistant', ...(mismatch === 'assistant-error' ? { isError: true } : {}), content: [{ type: 'text', text: prose }, ...calls] } }, 'append')
  const results = calls.map((call, i) => emit('tool/result', { ...(call.name === 'failed' && mismatch === 'step' ? { step: 9 } : {}), ...(call.name === 'failed' && mismatch === 'turn' ? { turn: 9 } : {}), ...(call.name === 'failed' && ['FsError', 'SandboxUnavailableError', 'AbortError', 'error-only'].includes(mismatch) ? { error: { name: mismatch === 'error-only' ? 'FsError' : mismatch, code: ({ FsError: 'FS_NOT_FOUND', SandboxUnavailableError: 'SANDBOX_UNAVAILABLE', ToolArgsError: 'INVALID_ARGS', 'error-only': 'FS_NOT_FOUND' })[mismatch] ?? 'ABORTED' } } : {}), interrupted: interrupted && i === 0, message: { id: call.id, role: 'tool', source: { callId: call.name === 'failed' && mismatch === 'call' ? 'unknown-call' : call.id }, isError: call.name === 'failed' && mismatch !== 'error-only', content: [{ type: 'text', text: call.name === 'failed' ? 'Exact failure body' : `${call.name} unique evidence `.repeat(300) }] } }, 'append'))
  await listeners.get('agent/pre-step')({ agent, signal, turn: 1, step: 2 }, async () => ({ kind: 'enter', messages: [] }))
  listeners.get('llm/stream')({ sessionId: session.id, signal, messages: session.messages }, () => ({}))
  emit('assistant/message', { step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Final answer.' }] }, stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }] }, 'append')
  await listeners.get('agent/turn-stopping')({ agent, signal, turn: 1 })
  return { replacements, results, session, prose }
}

for (const order of [['failed', 'read', 'grep', 'glob'], ['read', 'grep', 'glob', 'failed'], ['read', 'failed', 'glob']]) {
  test(`ordinary failure preserves native siblings: ${order.join(', ')}`, async t => {
    const { replacements, results, session, prose } = await run(t, order)
    assert.deepEqual(replacements.map(x => x.source), results.filter(e => !e.data.message.isError).map(e => e.seq))
    assert.equal(results.find(e => e.data.message.isError).data.message.content[0].text, 'Exact failure body')
    assert(session.messages.some(m => m.content.some(b => b.text === prose)))
  })
}

test('an interrupted result prevents replacement of the entire turn', async t => {
  const { replacements } = await run(t, ['read', 'failed'], true)
  assert.deepEqual(replacements, [])
})

for (const name of ['FsError', 'SandboxUnavailableError']) {
  test(`verified ${name} metadata preserves successful siblings`, async t => {
    const { replacements, results } = await run(t, ['failed', 'read'], false, name)
    assert.deepEqual(replacements.map(x => x.source), [results[1].seq])
    assert.equal(results[0].data.message.content[0].text, 'Exact failure body')
  })
}

for (const mismatch of ['call', 'step', 'turn', 'error-only', 'assistant-error', 'AbortError']) {
  test(`unowned failure (${mismatch}) prevents replacement`, async t => {
    const { replacements } = await run(t, ['read', 'failed'], false, mismatch)
    assert.deepEqual(replacements, [])
  })
}