import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply, inject } from '../index.js'
import { delegateReadToolName } from '../delegate-read-tool.js'

const baseToolNames = [
  'context_staging_browse',
  'context_staging_merge',
  'context_staging_phase',
  'context_staging_read',
  'context_staging_retry',
]

// Records any timer scheduled by the plugin while fn runs, including async
// hook execution, and always restores the globals.
async function withTimerSpy(timers, fn) {
  const originalSetTimeout = globalThis.setTimeout
  const originalSetInterval = globalThis.setInterval
  globalThis.setTimeout = (...args) => { timers.push('setTimeout'); return originalSetTimeout(...args) }
  globalThis.setInterval = (...args) => { timers.push('setInterval'); return originalSetInterval(...args) }
  try {
    return await fn()
  } finally {
    globalThis.setTimeout = originalSetTimeout
    globalThis.setInterval = originalSetInterval
  }
}

// Records any fetch the plugin would make, so a JEV request can never hide in
// an idle mount or a main-model request.
async function withFetchSpy(fetches, fn) {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (...args) => { fetches.push(args); return Promise.reject(new Error('Unexpected fetch')) }
  try {
    return await fn()
  } finally {
    globalThis.fetch = originalFetch
  }
}

// Minimal Cordis-like context: undeclared service reads throw like the host
// proxy, and every registration surface is recorded for off/on comparison.
async function mountSurface(config, { evidenceDir }) {
  const tools = new Map()
  const listeners = []
  const injections = []
  const effects = []
  const llmCalls = []
  const timers = []
  const fetches = []
  const llm = new Proxy({}, {
    get(_target, property) {
      if (property === 'then' || property === 'toJSON') return undefined
      return (...args) => {
        llmCalls.push({ method: String(property), args })
        throw new Error(`Unexpected LLM call while delegateRead is idle: ${String(property)}`)
      }
    },
  })
  const target = {
    fiber: { entry: 'context-staging' },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    sessions: { get: () => undefined, flush: async () => true },
    tokenMeter: { estimateMessage: message => JSON.stringify(message.content).length },
    llm,
    get: () => undefined,
    inject(dependencies) { injections.push([...dependencies]) },
    on(event, handler, options) {
      const entry = { event, handler, options }
      listeners.push(entry)
      return () => {
        const index = listeners.indexOf(entry)
        if (index >= 0) listeners.splice(index, 1)
      }
    },
    effect(setup) {
      const dispose = setup()
      if (typeof dispose === 'function') effects.push(dispose)
    },
  }
  const ctx = new Proxy(target, {
    get(object, property, receiver) {
      if (typeof property === 'string' && !(property in object) && !inject.includes(property)) {
        throw new Error(`cannot get property "${property}" without inject`)
      }
      return Reflect.get(object, property, receiver)
    },
  })
  await withFetchSpy(fetches, () => withTimerSpy(timers, () => apply(ctx, { evidenceDir, ...config })))
  return {
    tools,
    listeners,
    injections,
    llmCalls,
    timers,
    fetches,
    async dispose() {
      for (const dispose of effects.splice(0).reverse()) await dispose()
    },
  }
}

async function runHook(mounted, event, args, terminal) {
  const handlers = mounted.listeners.filter(entry => entry.event === event).map(entry => entry.handler)
  const dispatch = index => (...callArgs) => {
    const currentArgs = callArgs.length ? callArgs : args
    if (index === handlers.length) return terminal(...currentArgs)
    return handlers[index](...currentArgs, dispatch(index + 1))
  }
  return dispatch(0)(...args)
}

function toolDefinition(tool) {
  return { name: tool.name, description: tool.description, parameters: tool.parameters }
}

async function mainRequestSurface(mounted, session) {
  const base = {
    sessionId: session.id,
    system: 'You are the main coding assistant.',
    messages: [{ id: 'user-1', role: 'user', content: [{ type: 'text', text: 'Summarize records.txt.' }] }],
    tools: [{ name: 'read', description: 'Read a workspace file', parameters: { type: 'object' } },
      ...[...mounted.tools.values()].map(toolDefinition)],
  }
  const preStep = await runHook(mounted, 'agent/pre-step', [{ agent: { session }, turn: 1, signal: undefined }],
    async () => ({ kind: 'enter', messages: structuredClone(base.messages) }))
  const request = await runHook(mounted, 'llm/stream', [structuredClone(base)], async outgoing => outgoing)
  return { preStep, request }
}

test('delegateRead off vs enabled-uncalled adds only one tool definition and no prompt or LLM side effects', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cs-delegate-surface-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const session = { id: 'surface-session', header: { cwd: root } }
  const off = await mountSurface({ enabled: true, autoStage: true, delegateRead: { enabled: false } }, { evidenceDir: join(root, 'off') })
  const legacy = await mountSurface({ enabled: true, autoStage: true }, { evidenceDir: join(root, 'legacy') })
  const on = await mountSurface({
    enabled: true,
    autoStage: true,
    delegateRead: { enabled: true, provider: 'opencode-go', model: 'subq-savant-1.4-free' },
  }, { evidenceDir: join(root, 'on') })
  // The JEV switch is nested under delegateRead; it must not change anything the
  // main model sees, and it must not register without assisted reading.
  const jevOn = await mountSurface({
    enabled: true,
    autoStage: true,
    delegateRead: { enabled: true, provider: 'opencode-go', model: 'subq-savant-1.4-free', jev: { enabled: true } },
  }, { evidenceDir: join(root, 'jev-on') })
  const disabledWithJev = await mountSurface({
    enabled: true,
    autoStage: true,
    delegateRead: { enabled: false, jev: { enabled: true } },
  }, { evidenceDir: join(root, 'disabled-jev') })
  t.after(async () => {
    await off.dispose()
    await legacy.dispose()
    await on.dispose()
    await jevOn.dispose()
    await disabledWithJev.dispose()
  })

  // Omitted config and explicit enabled:false expose the exact same base tools.
  assert.deepEqual([...off.tools.keys()].sort(), baseToolNames)
  assert.deepEqual([...legacy.tools.keys()].sort(), baseToolNames)
  assert.equal(off.tools.has(delegateReadToolName), false)
  assert.deepEqual([...on.tools.keys()].sort(), [...baseToolNames, delegateReadToolName].sort())
  for (const tool of on.tools.values()) {
    assert.equal(tool.guidance, undefined, `${tool.name} must not register tool guidance`)
  }

  // JEV on/off is invisible to the main model and disabled assisted reading
  // registers no tool even when JEV itself is enabled.
  assert.deepEqual([...disabledWithJev.tools.keys()].sort(), baseToolNames)
  assert.equal(disabledWithJev.tools.has(delegateReadToolName), false)
  assert.deepEqual(toolDefinition(jevOn.tools.get(delegateReadToolName)), toolDefinition(on.tools.get(delegateReadToolName)))

  // Registration surface: identical hooks, injections and zero timers, LLM or JEV calls.
  const hookShape = mounted => mounted.listeners.map(({ event, options }) => ({ event, prepend: options?.prepend === true }))
  for (const mounted of [on, off, jevOn, disabledWithJev]) {
    assert.deepEqual(hookShape(mounted), hookShape(off))
    assert.deepEqual(mounted.injections, off.injections)
    assert.deepEqual(mounted.timers, [], 'No timers while idle')
    assert.deepEqual(mounted.llmCalls, [], 'No LLM calls while idle')
    assert.deepEqual(mounted.fetches, [], 'No JEV calls while idle')
  }

  // Simulated main-model request: system, user messages and pre-step output
  // stay identical; tools gain exactly the one delegateRead definition.
  // The timer spy also covers hook execution, not just the synchronous mount.
  const offSurface = await withFetchSpy(off.fetches, () => withTimerSpy(off.timers, () => mainRequestSurface(off, session)))
  const onSurface = await withFetchSpy(on.fetches, () => withTimerSpy(on.timers, () => mainRequestSurface(on, session)))
  const jevOnSurface = await withFetchSpy(jevOn.fetches, () => withTimerSpy(jevOn.timers, () => mainRequestSurface(jevOn, session)))
  assert.deepEqual(onSurface.preStep, offSurface.preStep)
  assert.deepEqual(onSurface.request.system, offSurface.request.system)
  assert.deepEqual(onSurface.request.messages, offSurface.request.messages)
  const added = onSurface.request.tools.filter(tool => tool.name === delegateReadToolName)
  assert.equal(added.length, 1)
  assert.deepEqual(onSurface.request.tools.filter(tool => tool.name !== delegateReadToolName), offSurface.request.tools)
  assert.equal(onSurface.request.tools.length, offSurface.request.tools.length + 1)
  assert.equal(added[0].parameters.properties.sources.type, 'array')
  assert.equal(added[0].parameters.properties.sources.maxItems, undefined)
  assert.match(added[0].parameters.properties.sources.description, /1 to 8/)
  // JEV on/off produces byte-identical main-model surfaces.
  assert.deepEqual(jevOnSurface.preStep, onSurface.preStep)
  assert.deepEqual(jevOnSurface.request, onSurface.request)
  assert.equal(JSON.stringify(jevOnSurface.request), JSON.stringify(onSurface.request))
  for (const mounted of [on, off, jevOn, disabledWithJev]) {
    assert.deepEqual(mounted.llmCalls, [])
    assert.deepEqual(mounted.fetches, [], 'No JEV request during hooks')
    assert.deepEqual(mounted.timers, [], 'Idle hooks schedule no timers')
  }

  // Reload/unload runs the effect disposer and removes the delegate tool.
  await on.dispose()
  assert.equal(on.tools.has(delegateReadToolName), false)
  assert.deepEqual([...on.tools.keys()].sort(), baseToolNames)
})
