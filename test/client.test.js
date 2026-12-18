import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const ids = {
  child: 'cs-file-11111111-1111-4111-8111-111111111111',
  middle: 'cs-file-22222222-2222-4222-8222-222222222222',
  root: 'cs-file-33333333-3333-4333-8333-333333333333',
  other: 'cs-file-44444444-4444-4444-8444-444444444444',
}

function createRuntime() {
  const instances = new Map()
  let current = null
  let pendingEffects = null
  function h(type, props, ...children) {
    return { type, props: props || {}, children: children.flat(Infinity) }
  }
  const Fragment = Symbol('Fragment')
  const hooks = {
    Fragment,
    createElement: h,
    useCallback: fn => fn,
    useId: () => 'test-id',
    useState(initial) {
      const instance = current
      const index = instance.index++
      if (!(index in instance.hooks)) instance.hooks[index] = { value: typeof initial === 'function' ? initial() : initial }
      const hook = instance.hooks[index]
      return [hook.value, value => { hook.value = typeof value === 'function' ? value(hook.value) : value }]
    },
    useRef(initial) {
      const instance = current
      const index = instance.index++
      if (!(index in instance.hooks)) instance.hooks[index] = { current: initial }
      return instance.hooks[index]
    },
    useEffect(effect, deps) {
      const instance = current
      const index = instance.index++
      const previous = instance.hooks[index]
      const changed = !previous || !deps || !previous.deps || deps.length !== previous.deps.length ||
        deps.some((dep, i) => !Object.is(dep, previous.deps[i]))
      if (!changed) return
      const hook = { deps, cleanup: previous?.cleanup ?? null }
      instance.hooks[index] = hook
      pendingEffects.push(() => {
        if (typeof hook.cleanup === 'function') hook.cleanup()
        const cleanup = effect()
        hook.cleanup = typeof cleanup === 'function' ? cleanup : null
      })
    },
  }
  return {
    h,
    hooks,
    unmount(key) {
      for (const hook of instances.get(key)?.hooks || []) hook?.cleanup?.()
      instances.delete(key)
    },
    render(Component, props, key) {
      let instance = instances.get(key)
      if (!instance) {
        instance = { hooks: [], index: 0 }
        instances.set(key, instance)
      }
      const previousCurrent = current
      const previousEffects = pendingEffects
      current = instance
      pendingEffects = []
      instance.index = 0
      let tree
      try {
        tree = Component(props)
      } finally {
        current = previousCurrent
      }
      const effects = pendingEffects
      pendingEffects = previousEffects
      for (const run of effects) run()
      return tree
    },
  }
}

function createClient(cards, options = {}) {
  const runtime = createRuntime()
  let definition
  let cardView
  let recallView
  let dockView
  let storageView
  let cardDefinition
  let cardDictionary
  let storageDictionary
  const requests = []
  const openedPanels = []
  const require = name => {
    if (name !== 'react') throw new Error('Unexpected module ' + name)
    return runtime.hooks
  }
  const sandbox = {
    window: { __ModuleLoader__: { load(registered) { definition = registered } }, matchMedia: () => ({ matches: false }), addEventListener: options.windowAdd ?? (() => {}), removeEventListener: options.windowRemove ?? (() => {}) },
    setInterval: options.setInterval ?? (() => 1), clearInterval: options.clearInterval ?? (() => {}),
    document: {
      get visibilityState() { return options.visibility?.() ?? 'visible' }, addEventListener: options.documentAdd ?? (() => {}), removeEventListener: options.documentRemove ?? (() => {}),
      querySelector() { throw new Error('Native transcript DOM is private') },
      getElementById: options.getElementById ?? (id => options.elements?.get(id) ?? null),
    },
    requestAnimationFrame: options.requestAnimationFrame ?? (() => {}),
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
    Intl,
    AbortController,
    fetch: async (url, init) => {
      requests.push(String(url))
      if (options.fetch) return options.fetch(url, init)
      return { ok: true, json: async () => ({ cards }) }
    },
  }
  vm.runInNewContext(clientSource, sandbox, { filename: 'client.js' })
  assert.equal(definition.id, 'dsh-context-staging')
  const client = definition.factory(require)
  const ctx = {
    effect(fn) { return fn() },
    locale: {
      register(namespace, dictionary) {
        if (namespace === 'context-staging.cards') cardDictionary = dictionary
        if (namespace === 'context-staging.storage') storageDictionary = dictionary
        return () => {}
      },
    },
    slots: {
      inject(_name, fn) { return fn() },
      register(config, component) {
        if (config.name === 'conversation.chat.node' && config.key === 'context-staging-card') cardView = component
        if (config.name === 'conversation.chat.node' && config.key === 'context-staging-recall') recallView = component
        if (config.name === 'conversation.composer.dock' && config.id === 'context-staging-session-storage') dockView = component
        if (config.id === 'context-staging-storage') storageView = component
        return () => {}
      },
    },
    inject(deps, fn) {
      if (deps.includes('sidebarRight')) return fn({
        effect(callback) { return callback() },
        sidebarRight: { openTab(kind, { params }) { openedPanels.push({ kind, cardId: params.cardId }) } },
      })
      if (!deps.includes('uiConversation')) return
      return fn({
        effect(callback) { return callback() },
        uiConversation: { events: { register(def) { cardDefinition = def; return () => {} } } },
      })
    },
  }
  client.apply(ctx)
  assert.equal(typeof cardView, 'function')
  assert.equal(typeof cardDefinition?.start, 'function')
  const t = (key, vars) => {
    let text = cardDictionary.zh[key] ?? key
    if (vars) text = text.replace(/\{(\w+)\}/g, (_, name) => String(vars[name] ?? ''))
    return text
  }
  return { runtime, cardView, recallView, dockView, storageView, cardDefinition, storageDictionary, t, requests, openedPanels }
}

function makeReplacementEvent(cardId, seq, { archive = false } = {}) {
  const part = archive ? 1 : 2
  const text = `[... omitted; context_staging_read ${cardId} ${part}/2]\n[Source "/tmp/example.txt", observation ${seq}]`
  return { seq, type: 'tool/result', surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
    sourceEventSeqs: [seq], data: { message: { content: [{ type: 'text', text }] } } }
}

function makeCard(id, seq, overrides = {}) {
  return {
    id, kind: 'output', status: 'committed', title: `Title ${id.slice(-4)}`, conclusion: `Conclusion for ${id}.`,
    carry: [], children: [], childCount: 0,
    ranges: [{ startSeq: seq, endSeq: seq }], entries: [{ seq, type: 'tool/result' }],
    positions: [seq + 1], benefit: { before: 100, after: 20, saved: 80, ratio: 0.8 },
    ...overrides,
  }
}

function buildChat(client, cardNodes, nativeSeqs = []) {
  const items = []
  for (const spec of cardNodes) {
    const event = makeReplacementEvent(spec.cardId, spec.seq, spec)
    const match = client.cardDefinition.match(event)
    assert.ok(match, 'replacement event is claimed by the card node definition')
    assert.equal(match.exclusive, true)
    const state = client.cardDefinition.start({}, { event })
    const key = spec.key || `card-${spec.seq}`
    const node = client.cardDefinition.buildViewNode({ key, id: String(spec.seq), state })
    node.key = key
    items.push({ sort: spec.seq, key, node })
  }
  for (const seq of nativeSeqs) {
    const key = `native-${seq}`
    items.push({ sort: seq - 0.5, key, node: { key, kind: 'tool-call', data: { root: { seq } } } })
  }
  items.sort((left, right) => left.sort - right.sort)
  return {
    order: items.map(item => item.key),
    nodes: new Map(items.map(item => [item.key, item.node])),
    byKey: new Map(items.map(item => [item.key, item.node])),
  }
}

function renderCard(client, chat, nodeKey) {
  const node = chat.byKey.get(nodeKey)
  assert.ok(node, 'timeline node exists for requested render')
  return client.runtime.render(client.cardView, {
    node,
    sessionId: 'session-client-test',
    useChat: selector => selector(chat),
    t: client.t,
  }, nodeKey)
}

function findElements(tree, predicate, found = []) {
  if (!tree || typeof tree !== 'object') return found
  if (Array.isArray(tree)) {
    for (const child of tree) findElements(child, predicate, found)
    return found
  }
  if (predicate(tree)) found.push(tree)
  if (tree.children) for (const child of tree.children) findElements(child, predicate, found)
  return found
}

function textOf(tree) {
  if (typeof tree === 'string') return tree
  if (typeof tree === 'number') return String(tree)
  if (!tree || typeof tree !== 'object') return ''
  if (Array.isArray(tree)) return tree.map(textOf).join('')
  return (tree.children || []).map(textOf).join('')
}

function styles(tree) {
  return findElements(tree, element => element.type === 'style').map(textOf).join('\n')
}

function buttons(tree) {
  return findElements(tree, element => element.type === 'button').map(textOf)
}

async function settle() {
  await new Promise(resolve => setTimeout(resolve, 0))
  await new Promise(resolve => setTimeout(resolve, 0))
}

async function openSettings(client) {
  const t = key => client.storageDictionary.zh[key] ?? key
  const shell = () => client.runtime.render(client.storageView, { t }, 'storage')
  shell()
  const inner = findElements(shell(), item => typeof item.type === 'function')[0]
  assert.ok(inner, 'The settings panel renders a behavior settings component')
  const renderBody = () => client.runtime.render(inner.type, inner.props, 'storage-body')
  renderBody()
  findElements(renderBody(), item => item.type === 'details')[0].props.onToggle({ currentTarget: { open: true } })
  renderBody()
  await settle()
  return { renderBody, t }
}

const labeled = (tree, label) => findElements(tree, item => item.type === 'label' && item.children[0] === label)[0]

const hiddenDelegateFields = ['enabled', 'provider', 'model', 'maxInputBytes', 'maxOutputTokens', 'timeoutMs', 'reasoningEffort']
const hiddenJevFields = ['enabled', 'endpoint', 'model', 'apiKeyEnv', 'timeoutMs', 'minInputBytes', 'chunkBytes', 'maxCandidates']
const hiddenReviewFields = ['enabled', 'mode', 'provider', 'model', 'maxOutputTokens', 'timeoutMs', 'reasoningEffort', 'maxObjectionBytes']
const hiddenCopyKeys = ['delegateReadSettings', 'delegateReadScopeHint', 'delegateReadValidationHint',
  'jevSettings', 'jevHint', 'reviewSettings', 'reviewHint']

function assertNonBSettingsHidden(tree, t, phase) {
  const fieldsets = findElements(tree, item => item.type === 'fieldset').map(item => item.props.key)
  assert.deepEqual(fieldsets, ['compressionSettings'], `${phase}: only compressionSettings fieldset renders`)
  const text = textOf(tree)
  for (const key of hiddenCopyKeys) {
    assert.ok(!text.includes(t(key)), `${phase}: hidden copy ${key} must not render`)
  }
  for (const field of hiddenDelegateFields) assert.equal(labeled(tree, t(`delegateRead.${field}`)), undefined, `${phase}: delegateRead.${field}`)
  for (const field of hiddenJevFields) assert.equal(labeled(tree, t(`delegateRead.jev.${field}`)), undefined, `${phase}: delegateRead.jev.${field}`)
  for (const field of hiddenReviewFields) assert.equal(labeled(tree, t(`delegateRead.review.${field}`)), undefined, `${phase}: delegateRead.review.${field}`)
}

test('assisted reading, JEV, and review settings UI stay hidden while preserving dictionaries and core compression saves (#156)', async () => {
  const { en, zh } = createClient([]).storageDictionary
  for (const key of [
    ...hiddenCopyKeys,
    ...hiddenDelegateFields.map(field => `delegateRead.${field}`),
    ...hiddenJevFields.map(field => `delegateRead.jev.${field}`),
    ...hiddenReviewFields.map(field => `delegateRead.review.${field}`),
  ]) {
    assert.ok(typeof en[key] === 'string' && en[key].length > 0, `en.${key}`)
    assert.ok(typeof zh[key] === 'string' && zh[key].length > 0, `zh.${key}`)
  }
  assert.match(zh.jevSettings, /智能材料筛选/)
  assert.match(zh.jevHint, /默认关闭/)
  assert.match(en.jevSettings, /JEV/)
  assert.match(zh.reviewSettings, /内部审查/)
  assert.match(zh.reviewHint, /默认关闭/)
  assert.match(en.reviewSettings, /review/i)
  assert.match(zh.delegateReadScopeHint, /仅全局生效/)
  assert.match(zh.delegateReadScopeHint, /重载/)
  assert.match(en.delegateReadScopeHint, /Global only/)

  const jev = { enabled: false, endpoint: 'http://127.0.0.1:3425/v1/systemone', model: 'group/jev',
    apiKeyEnv: 'MAGPIE_GATEWAY_KEY', timeoutMs: 30000, minInputBytes: 16384, chunkBytes: 4096, maxCandidates: 32 }
  const review = { enabled: false, mode: 'jev', maxOutputTokens: 2048, timeoutMs: 300000, reasoningEffort: 'low', maxObjectionBytes: 32768 }
  const cases = [
    ['absent', undefined],
    ['empty', {}],
    ['disabled', { enabled: false, maxInputBytes: 131072, maxOutputTokens: 2048, timeoutMs: 900000, reasoningEffort: 'low', jev, review }],
    ['enabled', { enabled: true, provider: 'fixture', model: 'small', maxInputBytes: 131072, maxOutputTokens: 2048, timeoutMs: 900000, reasoningEffort: 'low',
      jev: { ...jev, enabled: true }, review: { ...review, enabled: true, mode: 'llm', provider: 'fixture', model: 'small' } }],
  ]

  for (const [label, delegateRead] of cases) {
    const puts = []
    const global = delegateRead === undefined ? { enabled: true, autoStage: true } : { enabled: true, autoStage: true, delegateRead }
    const workspaces = [{ path: '/fixture', title: 'Fixture', overrides: {} }]
    const client = createClient([], { fetch: async (_url, init) => {
      if (init?.method === 'PUT') {
        const body = JSON.parse(init.body)
        puts.push(body)
        if (body.workspace) {
          for (const [key, value] of Object.entries(body.values)) {
            if (value === null) delete workspaces[0].overrides[key]
            else workspaces[0].overrides[key] = value
          }
        } else Object.assign(global, body.values)
        return { ok: true, json: async () => ({ saved: true }) }
      }
      return { ok: true, json: async () => ({ canSave: true, global: structuredClone(global), workspaces: structuredClone(workspaces) }) }
    } })

    const tag = `delegateRead=${label}`
    const { renderBody, t } = await openSettings(client)
    let tree = renderBody()
    assertNonBSettingsHidden(tree, t, `${tag} global`)
    assert.equal(labeled(tree, t('enabledLabel')).children[1].props.value, 'true')
    assert.equal(labeled(tree, t('autoStage')).children[1].props.value, 'true')
    assert.equal(findElements(tree, item => item.type === 'button' && item.props.type === 'submit')[0].props.disabled, true, `${tag}: submit starts disabled`)

    // Saving core compression switches never emits delegateRead in the PUT payload.
    labeled(tree, t('autoStage')).children[1].props.onChange({ target: { value: 'false' } })
    tree = renderBody()
    assert.equal(findElements(tree, item => item.type === 'button' && item.props.type === 'submit')[0].props.disabled, false, `${tag}: submit enables on edit`)
    await findElements(tree, item => item.type === 'form')[0].props.onSubmit({ preventDefault() {} })
    await settle()
    assert.deepEqual(puts, [{ values: { autoStage: false } }], tag)
    assertNonBSettingsHidden(renderBody(), t, `${tag} global after save`)

    // Workspace scope still allows setting and clearing core overrides without emitting delegateRead.
    const scope = findElements(renderBody(), item => item.type === 'label' && item.props.className === 'settings-scope')[0].children[1]
    scope.props.onChange({ target: { value: '/fixture' } })
    tree = renderBody()
    assertNonBSettingsHidden(tree, t, `${tag} workspace`)
    assert.equal(labeled(tree, t('enabledLabel')).children[1].props.disabled, true)
    const findOverrideBox = current => findElements(current, item => item.type === 'input' && item.props.type === 'checkbox' &&
      item.props['aria-label'] === `${t('useWorkspaceValue')} · ${t('enabledLabel')}`)[0]
    findOverrideBox(tree).props.onChange({ target: { checked: true } })
    labeled(renderBody(), t('enabledLabel')).children[1].props.onChange({ target: { value: 'false' } })
    await findElements(renderBody(), item => item.type === 'form')[0].props.onSubmit({ preventDefault() {} })
    await settle()
    assert.deepEqual(puts[1], { workspace: '/fixture', values: { enabled: false } }, tag)
    assertNonBSettingsHidden(renderBody(), t, `${tag} workspace after save`)

    findOverrideBox(renderBody()).props.onChange({ target: { checked: false } })
    await findElements(renderBody(), item => item.type === 'form')[0].props.onSubmit({ preventDefault() {} })
    await settle()
    assert.deepEqual(puts[2], { workspace: '/fixture', values: { enabled: null } }, `${tag}: clearing override omits delegateRead`)
    assert.deepEqual(workspaces[0].overrides, {}, tag)
    assertNonBSettingsHidden(renderBody(), t, `${tag} workspace after clear`)
  }
})

test('core compression settings are read-only without a config editor while assisted reading stays hidden (#156)', async () => {
  const client = createClient([], { fetch: async () => ({ ok: true, json: async () => ({
    canSave: false,
    global: { enabled: true, autoStage: true, delegateRead: {
      enabled: true, provider: 'fixture', model: 'small', maxInputBytes: 131072, maxOutputTokens: 2048, timeoutMs: 900000, reasoningEffort: 'low',
    } },
    workspaces: [{ path: '/fixture', title: 'Fixture', overrides: { enabled: false } }],
  }) }) })
  const { renderBody, t } = await openSettings(client)
  const tree = renderBody()
  assertNonBSettingsHidden(tree, t, 'read-only global')
  assert.equal(labeled(tree, t('enabledLabel')).children[1].props.disabled, true)
  assert.equal(labeled(tree, t('autoStage')).children[1].props.disabled, true)
  assert.equal(findElements(tree, item => item.type === 'button' && item.props.type === 'submit').length, 0)
  const statusNodes = findElements(tree, item => item.props.role === 'status').map(textOf).join('\n')
  assert.match(statusNodes, /此配置仅支持读取设置/)

  const scope = findElements(tree, item => item.type === 'label' && item.props.className === 'settings-scope')[0].children[1]
  scope.props.onChange({ target: { value: '/fixture' } })
  const workspaceTree = renderBody()
  assertNonBSettingsHidden(workspaceTree, t, 'read-only workspace')
  const overrideBox = findElements(workspaceTree, item => item.type === 'input' && item.props.type === 'checkbox' &&
    item.props['aria-label'] === `${t('useWorkspaceValue')} · ${t('enabledLabel')}`)[0]
  assert.equal(overrideBox.props.disabled, true)
})

/* Temporarily commented out while delegateRead/jev/review settings UI is hidden (#156).
 * Restore together with the delegateRead fieldset in client.js when revisiting assisted reading.
test('assisted reading settings render bilingually, save globally, and stay out of workspace overrides', async () => {
  const puts = []
  const global = { enabled: true, autoStage: true, delegateRead: {
    enabled: false, maxInputBytes: 131072, maxOutputTokens: 2048, timeoutMs: 900000, reasoningEffort: 'low',
  } }
  const client = createClient([], { fetch: async (url, init) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(init.body)
      puts.push(body)
      const read = body.values.delegateRead
      const invalid = read && (read.enabled && (!read.provider || !read.model))
      return invalid ? { ok: false, status: 400 } : { ok: true, json: async () => ({ saved: true }) }
    }
    return { ok: true, json: async () => ({ canSave: true, global, workspaces: [{ path: '/fixture', title: 'Fixture', overrides: {} }] }) }
  } })
  const { en, zh } = client.storageDictionary
  for (const field of ['enabled', 'provider', 'model', 'maxInputBytes', 'maxOutputTokens', 'timeoutMs', 'reasoningEffort']) {
    assert.equal(typeof en[`delegateRead.${field}`], 'string', field)
    assert.equal(typeof zh[`delegateRead.${field}`], 'string', field)
  }
  for (const field of ['enabled', 'endpoint', 'model', 'apiKeyEnv', 'timeoutMs', 'minInputBytes', 'chunkBytes', 'maxCandidates']) {
    assert.equal(typeof en[`delegateRead.jev.${field}`], 'string', field)
    assert.equal(typeof zh[`delegateRead.jev.${field}`], 'string', field)
  }
  for (const field of ['enabled', 'mode', 'provider', 'model', 'maxOutputTokens', 'timeoutMs', 'reasoningEffort', 'maxObjectionBytes']) {
    assert.equal(typeof en[`delegateRead.review.${field}`], 'string', field)
    assert.equal(typeof zh[`delegateRead.review.${field}`], 'string', field)
  }
  assert.match(zh.jevSettings, /智能材料筛选/)
  assert.match(zh.jevHint, /默认关闭/)
  assert.match(en.jevSettings, /JEV/)
  assert.match(zh.reviewSettings, /内部审查/)
  assert.match(zh.reviewHint, /默认关闭/)
  assert.match(en.reviewSettings, /review/i)
  assert.match(zh.delegateReadScopeHint, /仅全局生效/)
  assert.match(zh.delegateReadScopeHint, /重载/)
  assert.match(en.delegateReadScopeHint, /Global only/)
  const { renderBody, t } = await openSettings(client)
  let tree = renderBody()
  assert.match(textOf(tree), /辅助模型阅读/)
  assert.match(textOf(tree), /仅全局生效/)
  assert.equal(labeled(tree, t('delegateRead.maxInputBytes')).children[1].props.value, 131072)
  // Enabling without a complete route is rejected by the server and reported.
  labeled(tree, t('delegateRead.enabled')).children[1].props.onChange({ target: { value: 'true' } })
  tree = renderBody()
  await findElements(tree, item => item.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await settle()
  assert.deepEqual(puts[0].values.delegateRead, {
    enabled: true, maxInputBytes: 131072, maxOutputTokens: 2048, timeoutMs: 900000, reasoningEffort: 'low',
  })
  assert.match(textOf(renderBody()), /请检查设置值与参数范围/)
  // A complete route saves the whole object instead of a partial patch.
  labeled(renderBody(), t('delegateRead.provider')).children[1].props.onChange({ target: { value: 'fixture' } })
  labeled(renderBody(), t('delegateRead.model')).children[1].props.onChange({ target: { value: 'small' } })
  tree = renderBody()
  await findElements(tree, item => item.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await settle()
  assert.equal(puts[1].values.delegateRead.provider, 'fixture')
  assert.equal(puts[1].values.delegateRead.model, 'small')
  assert.match(textOf(renderBody()), /已保存偏好/)
  // Workspace scope never edits the global-only group.
  const scope = findElements(renderBody(), item => item.type === 'label' && item.props.className === 'settings-scope')[0].children[1]
  scope.props.onChange({ target: { value: '/fixture' } })
  tree = renderBody()
  assert.equal(labeled(tree, t('delegateRead.enabled')).children[1].props.disabled, true)
  assert.equal(labeled(tree, t('delegateRead.provider')).children[1].props.disabled, true)
})

test('nested JEV screening edits are detected and saved with numeric fields', async () => {
  const puts = []
  const jev = { enabled: false, endpoint: 'http://127.0.0.1:3425/v1/systemone', model: 'group/jev',
    apiKeyEnv: 'MAGPIE_GATEWAY_KEY', timeoutMs: 30000, minInputBytes: 16384, chunkBytes: 4096, maxCandidates: 32 }
  const review = { enabled: false, mode: 'jev', maxOutputTokens: 2048, timeoutMs: 300000, reasoningEffort: 'low', maxObjectionBytes: 32768 }
  const global = { enabled: true, autoStage: true, delegateRead: {
    enabled: false, maxInputBytes: 131072, maxOutputTokens: 2048, timeoutMs: 900000, reasoningEffort: 'low', jev, review,
  } }
  const client = createClient([], { fetch: async (url, init) => {
    if (init?.method === 'PUT') { puts.push(JSON.parse(init.body)); return { ok: true, json: async () => ({ saved: true }) } }
    return { ok: true, json: async () => ({ canSave: true, global, workspaces: [] }) }
  } })
  const { renderBody, t } = await openSettings(client)
  // Only a nested field changes: comparing String(object) would report nothing.
  labeled(renderBody(), t('delegateRead.jev.maxCandidates')).children[1].props.onChange({ target: { value: '40' } })
  let tree = renderBody()
  await findElements(tree, item => item.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await settle()
  assert.equal(puts.length, 1, 'A JEV-only edit is a real change')
  assert.equal(puts[0].values.delegateRead.jev.maxCandidates, 40)
  assert.equal(typeof puts[0].values.delegateRead.jev.maxCandidates, 'number')
  assert.equal(puts[0].values.delegateRead.jev.chunkBytes, 4096)
  // The nested boolean is detected and stays a boolean.
  labeled(renderBody(), t('delegateRead.jev.enabled')).children[1].props.onChange({ target: { value: 'true' } })
  tree = renderBody()
  await findElements(tree, item => item.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await settle()
  assert.equal(puts[1].values.delegateRead.jev.enabled, true)
  // Review is the second nested group: its edits are detected the same way,
  // its numeric limits are converted, and the untouched JEV group rides along.
  labeled(renderBody(), t('delegateRead.review.mode')).children[1].props.onChange({ target: { value: 'dual' } })
  tree = renderBody()
  await findElements(tree, item => item.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await settle()
  assert.equal(puts[2].values.delegateRead.review.mode, 'dual')
  assert.equal(puts[2].values.delegateRead.jev.maxCandidates, 32, 'The unchanged sibling group is sent complete')
  labeled(renderBody(), t('delegateRead.review.maxObjectionBytes')).children[1].props.onChange({ target: { value: '4096' } })
  tree = renderBody()
  await findElements(tree, item => item.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await settle()
  assert.equal(puts[3].values.delegateRead.review.maxObjectionBytes, 4096)
  assert.equal(typeof puts[3].values.delegateRead.review.maxObjectionBytes, 'number')
})

test('assisted reading settings are read-only without a config editor', async () => {
  const client = createClient([], { fetch: async () => ({ ok: true, json: async () => ({
    canSave: false,
    global: { enabled: true, autoStage: true, delegateRead: {
      enabled: false, maxInputBytes: 131072, maxOutputTokens: 2048, timeoutMs: 900000, reasoningEffort: 'low',
    } },
    workspaces: [],
  }) }) })
  const { renderBody, t } = await openSettings(client)
  const tree = renderBody()
  assert.equal(labeled(tree, t('delegateRead.enabled')).children[1].props.disabled, true)
  assert.equal(labeled(tree, t('delegateRead.provider')).children[1].props.disabled, true)
  assert.match(textOf(tree), /此配置仅支持读取设置/)
})
*/

test('only valid file replacement locators are claimed', () => {
  const id = 'cs-file-11111111-1111-4111-8111-111111111111'
  const client = createClient([])
  const event = text => ({ seq: 18, type: 'tool/result', surfaceOp: { op: 'replace', startSeq: 10, endSeq: 10 },
    data: { message: { content: [{ type: 'text', text }] } } })
  const marker = (part = 1) => `[... omitted; context_staging_read ${id} ${part}/2]\n[Source "/tmp/a.txt", observation 10]`
  for (const part of [1, 2]) {
    const input = event(`Displayed content\n${marker(part)}`)
    assert.ok(client.cardDefinition.match(input))
    const state = client.cardDefinition.start({}, { event: input })
    assert.equal(state.cardId, id)
    assert.equal(state.full, part === 2)
  }
  for (const text of [
    '[... omitted; context_staging_read cs-11111111-1111-4111-8111-111111111111 1/2]\n[Source "/tmp/a.txt", observation 10]',
    marker().replace('[Source', '[BadSource'),
    marker().replace('observation 10', 'observation nope'),
    marker().replace('"/tmp/a.txt"', 'unquoted'),
    marker() + ' extra',
    marker().split('\n')[0],
  ]) assert.equal(client.cardDefinition.match(event(text)), null, text)
})

test('card rendering never traverses unrelated native rows in a long conversation', async () => {
  const cards = Array.from({ length: 60 }, (_, index) => makeCard(`cs-file-11111111-1111-4111-8111-${String(index).padStart(12, '0')}`, index + 1))
  const client = createClient(cards)
  const chat = buildChat(client, cards.map((card, index) => ({ cardId: card.id, seq: index + 1 })),
    Array.from({ length: 4500 }, (_, index) => index + 1))
  const nodes = chat.nodes
  let nativeReads = 0
  chat.nodes = { get(key) { if (key.startsWith('native-')) nativeReads++; return nodes.get(key) } }
  for (let i = 1; i <= cards.length; i++) renderCard(client, chat, `card-${i}`)
  await settle()
  for (let i = 1; i <= cards.length; i++) assert.ok(renderCard(client, chat, `card-${i}`))
  assert.equal(nativeReads, 0)
  assert.equal(client.requests.length, 1)
})

test('only structured plugin recall uses a collapsed or silent Chat presentation', () => {
  const { cardDefinition, recallView, runtime, t, requests } = createClient([])
  const recallEvent = {
    seq: 60, type: 'user/message', surfaceOp: 'append',
    data: {
      id: 'cs-recall-11111111-1111-4111-8111-111111111111',
      source: { kind: 'context-staging', recall: { collapsed: true, silent: false, count: 1, usedTokens: 42 } },
      content: [{ type: 'text', text: 'Saved clue from this session' }],
    },
  }
  const project = event => {
    const match = cardDefinition.match(event)
    assert.equal(match?.exclusive, true)
    return cardDefinition.buildViewNode({ key: 'recall', id: match.id, state: cardDefinition.start({}, { event }) })
  }
  const node = project(recallEvent)
  const view = runtime.render(recallView, { node, t }, 'recall')
  const details = findElements(view, item => item.type === 'details')[0]
  assert.ok(details)
  assert.ok(!details.props.open)
  assert.match(textOf(details), /1 条线索.*42 Token/)
  assert.match(textOf(details), /Saved clue from this session/)
  recallEvent.data.source.recall.silent = true
  assert.equal(project(recallEvent), null)
  recallEvent.data.source = { kind: 'user', recall: { collapsed: true, silent: true, count: 1, usedTokens: 42 } }
  assert.equal(cardDefinition.match(recallEvent), null)
  assert.deepEqual(requests, [], 'Historical recall rendering performs no fetch')
})

test('closing the final card releases the request and reloads on reopen', async () => {
  const card = makeCard(ids.child, 20)
  const requests = []
  const client = createClient([], { fetch(_url, { signal }) {
    return new Promise(resolve => requests.push({ signal, resolve }))
  } })
  const chat = buildChat(client, [
    { cardId: card.id, seq: 10, archive: true },
    { cardId: card.id, seq: 20 },
  ])
  renderCard(client, chat, 'card-10')
  renderCard(client, chat, 'card-20')
  await settle()
  assert.equal(requests.length, 1)
  client.runtime.unmount('card-10')
  assert.equal(requests[0].signal.aborted, false)
  client.runtime.unmount('card-20')
  assert.equal(requests[0].signal.aborted, true)
  renderCard(client, chat, 'card-20')
  await settle()
  assert.equal(requests.length, 2)
  requests[0].resolve({ ok: true, json: async () => ({ cards: [{ ...card, title: 'Retired load' }] }) })
  await settle()
  assert.equal(renderCard(client, chat, 'card-20'), null)
  requests[1].resolve({ ok: true, json: async () => ({ cards: [card] }) })
  await settle()
  assert.match(textOf(renderCard(client, chat, 'card-20')), /Title 1111/)
  client.runtime.unmount('card-20')
})

function cardDomId(sessionId, id) {
  return `dsh-context-staging-card-${encodeURIComponent(sessionId)}-${encodeURIComponent(id)}`
}

function clickButton(client, chat, key, label) {
  const rendered = renderCard(client, chat, key)
  const button = findElements(rendered, item => item.type === 'button' && textOf(item) === label)[0]
  assert.ok(button, `Expected button ${label}`)
  button.props.onClick()
}

test('archive marker jumps to a mounted full card and explains an unloaded target', async () => {
  const card = makeCard(ids.child, 20)
  const elements = new Map()
  const actions = []
  const client = createClient([card], { elements })
  const chat = buildChat(client, [
    { cardId: card.id, seq: 10, archive: true },
    { cardId: card.id, seq: 20 },
  ], [10, 20])
  renderCard(client, chat, 'card-10')
  renderCard(client, chat, 'card-20')
  await settle()
  clickButton(client, chat, 'card-10', client.t('jump'))
  assert.match(textOf(renderCard(client, chat, 'card-10')), /完整卡片尚未加载/)
  elements.set(cardDomId('session-client-test', card.id), {
    focus() { actions.push('focus') },
    scrollIntoView() { actions.push('scroll') },
  })
  clickButton(client, chat, 'card-10', client.t('jump'))
  assert.deepEqual(actions, ['focus', 'scroll'])
  assert.doesNotMatch(textOf(renderCard(client, chat, 'card-10')), /完整卡片尚未加载/)
})

test('the settings panel is the only storage surface and loads settings only when opened', async () => {
  const client = createClient([], { fetch: async () => ({ ok: true, json: async () => ({
    canSave: true, global: { enabled: true, autoStage: true }, workspaces: [],
  }) }) })
  const t = key => ({ runtimeSettings: '压缩设置', globalSettings: '全局', loading: '读取中' })[key] ?? key
  const render = () => client.runtime.render(client.storageView, { t }, 'storage')
  render()
  await settle()
  const tree = render()
  assert.equal(client.requests.length, 0, 'An unopened settings panel must not fetch anything')
  assert.doesNotMatch(textOf(tree), /quotaTitle|quotaLimit|warningLow|reclaimTitle/)
  assert.equal(findElements(tree, item => item.type === 'table').length, 0, 'The retired per-session storage table is gone')
  // The settings body is its own component node; render it to reach the details element.
  const inner = findElements(tree, item => typeof item.type === 'function')[0]
  assert.ok(inner, 'The settings panel renders a behavior settings component')
  const body = client.runtime.render(inner.type, inner.props, 'storage-body')
  const details = findElements(body, item => item.type === 'details')[0]
  assert.ok(details, 'The behavior settings live behind a details element')
  assert.equal(details.props.open, undefined, 'Collapsed by default')
  details.props.onToggle({ currentTarget: { open: true } })
  // Re-render the same hook instance so the open effect runs.
  client.runtime.render(inner.type, inner.props, 'storage-body')
  await settle()
  assert.deepEqual([...new Set(client.requests)], ['/api/context-staging/settings'])
  const opened = client.runtime.render(inner.type, inner.props, 'storage-body')
  assert.match(textOf(opened), /enabled|autoStage/, 'The opened panel renders the compression settings')
  assert.equal(client.requests.some(url => url.includes('/api/context-staging/storage')), false)
  client.runtime.unmount('storage')
})

test('session storage dock displays the selected session usage', async () => {
  const client = createClient([], { fetch: async () => ({ ok: true, json: async () => ({ bytes: 1024 }) }) })
  assert.equal(typeof client.dockView, 'function')
  const props = { sessionId: 'session one', t: key => ({ dockStorage: '会话存储', dockUnknown: '未知' })[key] }
  client.runtime.render(client.dockView, props, 'dock')
  await settle()
  const dock = client.runtime.render(client.dockView, props, 'dock')
  const trigger = findElements(dock, element => element.props['data-context-staging-storage'] === '')[0]
  assert.equal(trigger.type, 'button')
  assert.equal(trigger.props['aria-haspopup'], 'dialog')
  assert.match(textOf(trigger), /会话存储.*1.*KiB/)
  assert.match(client.requests[0], /sessionId=session[+]one&refresh=1/)
  assert.equal(client.requests.some(url => url.includes('detail=1')), false)
  client.runtime.unmount('dock')
})

test('dock cancels stale requests, pauses while hidden, and refreshes on return', async () => {
  let visibility = 'hidden'
  const listeners = new Map(), requests = [], timers = new Map()
  const client = createClient([], {
    visibility: () => visibility,
    documentAdd: (name, fn) => listeners.set(name, fn), documentRemove: name => listeners.delete(name),
    windowAdd: (name, fn) => listeners.set(name, fn), windowRemove: name => listeners.delete(name),
    setInterval: fn => { timers.set(1, fn); return 1 }, clearInterval: id => timers.delete(id),
    fetch: (url, init) => new Promise(resolve => requests.push({ url, init, resolve })),
  })
  const props = id => ({ sessionId: id, t: key => ({ dockStorage: '存储', dockUnknown: '未知' })[key] })
  const render = id => client.runtime.render(client.dockView, props(id), 'dock')
  render('a')
  assert.equal(timers.size, 0)
  assert.equal(requests.length, 1)
  visibility = 'visible'; listeners.get('visibilitychange')()
  timers.get(1)()
  assert.equal(requests.length, 1, 'slow reads must remain in flight across polling ticks')
  render('b')
  assert.equal(requests[0].init.signal.aborted, true)
  requests[0].resolve({ ok: true, json: async () => ({ bytes: 999 }) })
  requests[1].resolve({ ok: true, json: async () => ({ bytes: null }) })
  await settle()
  assert.match(textOf(render('b')), /未知/)
  assert.doesNotMatch(textOf(render('b')), /999/)
  visibility = 'hidden'; listeners.get('visibilitychange')()
  assert.equal(timers.size, 0)
  assert.equal(requests.length, 2)
  visibility = 'visible'; listeners.get('visibilitychange')()
  assert.equal(requests.length, 3)
  requests[2].resolve({ ok: false, status: 404 }); await settle()
  assert.equal(render('b'), null)
  listeners.get('focus')(); assert.equal(requests.length, 3)
  client.runtime.unmount('dock')
  assert.equal(timers.size, 0); assert.equal(listeners.size, 0)
  render('b'); assert.equal(requests.length, 4)
  assert.equal(requests[3].init.cache, 'no-store')
  client.runtime.unmount('dock')
  assert.equal(requests[3].init.signal.aborted, true)
})

test('dock distinguishes zero usage from unavailable or invalid readings', async () => {
  for (const [response, expected] of [
    [{ ok: true, json: async () => ({ bytes: 0 }) }, /0 B/],
    [{ ok: true, json: async () => ({ bytes: -1 }) }, /未知/],
    [{ ok: false, status: 500 }, /未知/],
  ]) {
    const client = createClient([], { fetch: async () => response })
    const props = { sessionId: 's', t: key => ({ dockStorage: '存储', dockUnknown: '未知' })[key] }
    client.runtime.render(client.dockView, props, 'dock'); await settle()
    const tree = client.runtime.render(client.dockView, props, 'dock')
    assert.match(textOf(tree), expected)
    assert.equal(findElements(tree, element => element.props?.['aria-live'] || element.props?.role === 'status').length, 0)
    client.runtime.unmount('dock')
  }
})
