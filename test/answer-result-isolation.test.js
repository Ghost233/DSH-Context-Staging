import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../index.js'

async function run(t, order, interrupted = false, mismatch, { failedTool = 'failed', error: toolError, configExtra = {}, resultText } = {}) {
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
  apply(ctx, { evidenceDir: root, enabled: true, autoStage: true, finalAnswerBatch: true, finalAnswerTools: ['read', 'grep', 'glob', 'bash'], finalAnswerRetain: { read: [], grep: [], glob: [], bash: [] }, ...configExtra })
  listeners.get('session/created')?.(session)
  const signal = new AbortController().signal, agent = { session, inbox: { nextStep: [], nextTurn: [] } }
  const emit = (type, data, surfaceOp) => { const e = { seq: session.seq++, type, data: { turn: 1, step: 1, ...data }, surfaceOp }; events.set(e.seq, e);
    if (surfaceOp) { session.surface.nodes.push(e.seq); session.surface.contentGeneration++; session.messages.push(e.data.message) }
    listeners.get('session/event')(session, e); return e }
  emit('turn/start', {})
  emit('step/start', {})
  await listeners.get('agent/pre-step')({ agent, signal, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  const calls = order.map((name, i) => ({ type: 'tool-call', id: `call-${i}`, name: name === 'failed' ? failedTool : name, arguments: '{}' }))
  const prose = 'Keep this visible explanation.'
  emit('assistant/message', { message: { role: 'assistant', ...(mismatch === 'assistant-error' ? { isError: true } : {}), content: [{ type: 'text', text: prose }, ...calls] } }, 'append')
  const codes = { FsError: 'FS_NOT_FOUND', SandboxUnavailableError: 'SANDBOX_UNAVAILABLE', AbortError: 'ABORTED', 'error-only': 'FS_NOT_FOUND' }
  const results = calls.map((call, i) => {
    const failed = order[i] === 'failed'
    const error = failed ? toolError ?? (codes[mismatch] && { name: mismatch === 'error-only' ? 'FsError' : mismatch, code: codes[mismatch] }) : undefined
    return emit('tool/result', {
      ...(failed && mismatch === 'step' ? { step: 9 } : {}),
      ...(failed && mismatch === 'turn' ? { turn: 9 } : {}),
      ...(error ? { error } : {}),
      interrupted: interrupted && i === 0,
      message: { id: call.id, role: 'tool', source: { callId: failed && mismatch === 'call' ? 'unknown-call' : call.id },
        isError: failed && mismatch !== 'error-only',
        content: [{ type: 'text', text: failed ? 'Exact failure body' : (resultText?.(call, i) ?? `${call.name} unique evidence `.repeat(300)) }] },
    }, 'append')
  })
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

const invalidSearch = { name: 'SearchError', code: 'SEARCH_INVALID_PATTERN' }
for (const [failedTool, order] of [['grep', ['failed', 'read', 'glob']], ['grep', ['read', 'glob', 'failed']], ['glob', ['read', 'failed', 'grep']]]) {
  test(`invalid native ${failedTool} pattern preserves successful results: ${order.join(', ')}`, async t => {
    const { replacements, results } = await run(t, order, false, undefined, { failedTool, error: invalidSearch })
    assert.deepEqual(replacements.map(item => item.source), results.filter(event => !event.data.message.isError).map(event => event.seq))
    const failure = results.find(event => event.data.message.isError).data.message
    assert.equal(failure.content[0].text, 'Exact failure body')
    assert.equal(failure.source.callId, `call-${order.indexOf('failed')}`)
  })
}

for (const [label, failedTool, error, interrupted, mismatch] of [
  ['unrecognized owner', 'read', invalidSearch],
  ['search aborted', 'grep', { name: 'SearchError', code: 'SEARCH_ABORTED' }],
  ['indeterminate search failure', 'grep', { name: 'SearchError', code: 'SEARCH_FAILED' }],
  ['interrupted invalid pattern', 'grep', invalidSearch, true],
  ['unpaired invalid pattern', 'grep', invalidSearch, false, 'call'],
]) {
  test(`${label} prevents replacement`, async t => {
    const { replacements } = await run(t, ['failed', 'read'], interrupted, mismatch, { failedTool, error, configExtra: { stageTiming: 'turn-end' } })
    assert.deepEqual(replacements, [])
  })
}

const mcpToolError = { name: 'McpToolError', code: 'MCP_TOOL_ERROR' }
for (const [failedTool, order] of [
  ['mcp__termius__ssh_send', ['failed', 'read', 'glob']],
  ['mcp__termius__ssh_send', ['read', 'failed', 'glob']],
  ['mcp__srv-1__run_query', ['read', 'glob', 'failed']],
]) {
  test(`ordinary MCP tool error (${failedTool}) preserves successful siblings: ${order.join(', ')}`, async t => {
    const { replacements, results } = await run(t, order, false, undefined, { failedTool, error: mcpToolError })
    assert.deepEqual(replacements.map(item => item.source), results.filter(event => !event.data.message.isError).map(event => event.seq))
    assert.equal(results.find(event => event.data.message.isError).data.message.content[0].text, 'Exact failure body')
  })
}

for (const [label, failedTool, error, interrupted] of [
  ['non-MCP tool with McpToolError', 'read', mcpToolError],
  ['malformed MCP prefix (bare)', 'mcp__', mcpToolError],
  ['malformed MCP prefix (missing tool)', 'mcp__termius', mcpToolError],
  ['malformed MCP prefix (empty tool)', 'mcp__termius__', mcpToolError],
  ['malformed MCP prefix (whitespace)', 'mcp__termius__ssh send', mcpToolError],
  ['MCP timeout', 'mcp__termius__ssh_send', { name: 'McpToolError', code: 'MCP_TIMEOUT' }],
  ['MCP connection closed', 'mcp__termius__ssh_send', { name: 'McpToolError', code: 'MCP_CONNECTION_CLOSED' }],
  ['MCP server unavailable', 'mcp__termius__ssh_send', { name: 'McpToolError', code: 'MCP_SERVER_UNAVAILABLE' }],
  ['MCP local error name', 'mcp__termius__ssh_send', { name: 'McpLocalError', code: 'MCP_TOOL_ERROR' }],
  ['interrupted MCP tool error', 'mcp__termius__ssh_send', mcpToolError, true],
]) {
  test(`${label} prevents replacement`, async t => {
    const { replacements } = await run(t, ['failed', 'read'], Boolean(interrupted), undefined, { failedTool, error, configExtra: { stageTiming: 'turn-end' } })
    assert.deepEqual(replacements, [])
  })
}

for (const mismatch of ['call', 'step', 'turn', 'error-only', 'assistant-error', 'AbortError']) {
  test(`unowned failure (${mismatch}) prevents replacement`, async t => {
    const { replacements } = await run(t, ['read', 'failed'], false, mismatch, { configExtra: { stageTiming: 'turn-end' } })
    assert.deepEqual(replacements, [])
  })
}

test('default omitted stageTiming resolves to episode and isolates failed, interrupted, or mismatched tool results', async t => {
  for (const mismatch of ['call', 'step', 'turn', 'error-only', 'AbortError']) {
    const { replacements, results } = await run(t, ['read', 'failed'], false, mismatch)
    assert.deepEqual(replacements.map(x => x.source), [results[0].seq], `default omitted mismatch=${mismatch}`)
  }
  const { replacements, results } = await run(t, ['failed', 'read'], true, undefined)
  assert.deepEqual(replacements.map(x => x.source), [results[1].seq], 'default omitted interrupted failed sibling')
})

test('episode mode isolates failed, interrupted, or mismatched tool results without dropping successful siblings', async t => {
  for (const mismatch of ['call', 'step', 'turn', 'error-only', 'AbortError']) {
    const { replacements, results } = await run(t, ['read', 'failed'], false, mismatch, {
      configExtra: { stageTiming: 'episode' },
    })
    assert.deepEqual(replacements.map(x => x.source), [results[0].seq], `mismatch=${mismatch}`)
  }
  const { replacements, results } = await run(t, ['failed', 'read'], true, undefined, {
    configExtra: { stageTiming: 'episode' },
  })
  assert.deepEqual(replacements.map(x => x.source), [results[1].seq], 'interrupted failed sibling')
})

test('extractDisplay preserves trailing bash markers only for bash tool output', async t => {
  const markers = [
    '[output truncated; full output: /tmp/dsh-bash-1.log]',
    '[exit code: 2]',
    '[timed out after 5000ms]',
    '[killed by signal: SIGTERM]',
    '[stopped: user cancelled]',
    '[still running after 3000ms; moved to background job bg-1]',
  ]
  for (const marker of markers) {
    const { replacements } = await run(t, ['bash'], false, undefined, {
      resultText: () => `${'normal stdout line\n'.repeat(200)}${marker}\n`,
    })
    assert.equal(replacements.length, 1)
    assert.match(replacements[0].message.content[0].text, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  }
  // Non-bash read output containing literal [exit code: 1] must NOT be retained as a bash notice.
  const nonBash = await run(t, ['read'], false, undefined, {
    resultText: () => `${'doc line\n'.repeat(100)}[exit code: 1]\n${'doc line\n'.repeat(100)}[exit code: 2]\n`,
  })
  assert.equal(nonBash.replacements.length, 1)
  assert.equal(nonBash.replacements[0].message.content[0].text.includes('[exit code: 1]'), false)
  assert.equal(nonBash.replacements[0].message.content[0].text.includes('[exit code: 2]'), false)
})
