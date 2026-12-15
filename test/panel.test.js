import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

function createRuntime() {
  const instances = new Map()
  let current = null
  let pendingEffects = null
  function h(type, props, ...children) {
    return { type, props: props || {}, children: children.flat(Infinity) }
  }
  const hooks = {
    Fragment: Symbol('Fragment'),
    createElement: h,
    useCallback: fn => fn,
    useId: () => 'panel-test-id',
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

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

async function microtasks() {
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve))
}

function createPanelClient(fetchImpl) {
  const runtime = createRuntime()
  let definition
  let panelView
  let cardDictionary
  let tabDefinition
  let opener = null
  const requests = []
  const require = name => {
    if (name !== 'react') throw new Error('Unexpected module ' + name)
    return runtime.hooks
  }
  const sandbox = {
    window: { __ModuleLoader__: { load(registered) { definition = registered } }, matchMedia: () => ({ matches: false }) },
    document: { querySelector: () => null, getElementById: () => null },
    requestAnimationFrame: () => {},
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
    Intl,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: (url, options = {}) => {
      requests.push({ url: String(url), signal: options.signal })
      return fetchImpl(String(url), options)
    },
  }
  vm.runInNewContext(clientSource, sandbox, { filename: 'client.js' })
  assert.equal(definition.id, 'dsh-context-staging')
  const client = definition.factory(require)
  const ctx = {
    effect(fn) { return fn() },
    logger: { warn() {} },
    locale: {
      register(namespace, dictionary) {
        if (namespace === 'context-staging.cards') cardDictionary = dictionary
        return () => {}
      },
    },
    slots: {
      inject(_name, fn) { return fn() },
      register(config, component) {
        if (config.name === 'sidebar.right.pane.tab' && config.key === 'dsh-context-staging/panel') panelView = component
        return () => {}
      },
    },
    inject(deps, fn) {
      const scope = {
        effect(callback) { return callback() },
        slots: ctx.slots,
      }
      if (deps.includes('uiConversation')) {
        scope.uiConversation = { events: { register() { return () => {} } } }
      }
      if (deps.includes('sidebarRightTabs')) {
        scope.sidebarRightTabs = { register(registered) { tabDefinition = registered; return () => {} } }
      }
      if (deps.includes('sidebarRight')) {
        scope.sidebarRight = { openTab(kind, options) { opener = { kind, options } } }
      }
      return fn(scope)
    },
  }
  client.apply(ctx)
  assert.equal(typeof panelView, 'function')
  const t = (key, vars) => {
    let text = cardDictionary.zh[key] ?? key
    if (vars) text = text.replace(/\{(\w+)\}/g, (_, name) => String(vars[name] ?? ''))
    return text
  }
  return { runtime, panelView, t, requests, tabDefinition, opener: () => opener }
}

function makeCard(id, seq, overrides = {}) {
  return {
    id, kind: 'output', status: 'committed', title: 'Title ' + id, conclusion: 'Conclusion for ' + id + '.',
    carry: [], children: [], childCount: 0,
    ranges: [{ startSeq: seq, endSeq: seq }], entries: [{ seq, type: 'tool/result' }],
    positions: [seq + 1], benefit: { before: 100, after: 20, saved: 80, ratio: 0.8 },
    ...overrides,
  }
}

function evidenceBody(cardId, seq, text, block = 1) {
  return {
    cardId, sourceSeq: seq, sourceType: 'tool/result', origin: 'display-snapshot',
    block, totalBlocks: 1, blockType: 'text', startLine: 1, endLine: 1, totalLines: 1,
    text, officialNotice: null,
  }
}

test('sidebar browses session cards without search or filter controls', async () => {
  const card = makeCard('browse-card', 7)
  const client = createPanelClient(async url => ({ ok: true, json: async () =>
    url.includes('/evidence?') ? evidenceBody(card.id, 7, 'saved evidence') : { cards: [card] } }))
  const render = () => client.runtime.render(client.panelView, { sessionId: 'session-A', t: client.t }, 'panel')
  render()
  await microtasks()
  let view = render()
  view = render()
  await microtasks()
  view = render()
  assert.match(textOf(view), /browse-card/)
  assert.match(textOf(view), /saved evidence/)
  assert.equal(findElements(view, node => node.type === 'input' && node.props.type === 'search').length, 0)
  assert.doesNotMatch(textOf(view), /搜索当前会话|卡片类型|本地嵌入/)
  assert.ok(client.requests.every(({ url }) => !/[?&](q|kind|task)=/.test(url)))
})

test('statistics load only on disclosure and never show stale session data', async () => {
  const pending = []
  const client = createPanelClient(url => {
    if (!url.includes('/stats?')) return Promise.resolve({ ok: true, json: async () => ({ cards: [] }) })
    const request = deferred()
    pending.push({ url, ...request })
    return request.promise
  })
  const render = sessionId => client.runtime.render(client.panelView, { sessionId, t: client.t }, 'panel')
  let view = render('session-A')
  assert.equal(pending.length, 0)
  const disclosure = tree => findElements(tree, node => node.type === 'details' && node.props.className.includes('cs-panel-stats'))[0]
  disclosure(view).props.onToggle({ currentTarget: { open: true } })
  view = render('session-A')
  assert.match(textOf(view), /正在读取会话统计/)
  assert.match(pending[0].url, /sessionId=session-A$/)
  view = render('session-B')
  assert.equal(client.requests.find(entry => entry.url === pending[0].url).signal.aborted, true)
  assert.match(pending[1].url, /sessionId=session-B$/)
  function reply(request, sum) {
    const empty = { count: 0, measured: 0, estimatedTokens: 0 }
    request.resolve({ ok: true, json: async () => ({ stats: {
      requests: 2, attempts: 1, pendingTokens: 135, metrics: { input: { count: 1, sum, peak: sum }, uncached: { count: 1, sum: 0, peak: 0 } },
      trend: [{ request: 1, input: sum }, { request: 2, input: null }],
      compression: { count: 2, measured: 2, estimatedTokens: 90 }, management: empty,
      readback: empty, readbackAdded: { count: 1, measured: 1, estimatedTokens: 48 }, recall: empty,
    } }) })
  }
  reply(pending[1], 800)
  await microtasks()
  view = render('session-B')
  assert.doesNotMatch(textOf(view), /待压缩预计可省/)
  assert.match(textOf(view), /最近一次输入 不可用/)
  assert.match(textOf(view), /总输入8008001\/2/)
  assert.match(textOf(view), /未缓存输入001\/2/)
  assert.match(textOf(view), /缓存输入不可用不可用0\/2/)
  assert.match(textOf(view), /卡片压缩2 次 · 减少 90 token/)
  assert.match(textOf(view), /回读结果新增1 次 · 新增 48 token/)
  assert.equal(findElements(view, node => node.type === 'li' && node.props.className === 'is-missing')[0].props.title, '第 2 次请求 · 不可用')
  reply(pending[0], 900)
  await microtasks()
  assert.doesNotMatch(textOf(render('session-B')), /900/)
  const refresh = findElements(disclosure(view), node => node.type === 'button')[0]
  refresh.props.onClick()
  view = render('session-B')
  assert.equal(pending.length, 3)
  assert.doesNotMatch(textOf(view), /800/)
  disclosure(view).props.onToggle({ currentTarget: { open: false } })
  render('session-B')
  assert.equal(client.requests.filter(entry => entry.url.includes('/stats?')).at(-1).signal.aborted, true)
})

test('both notice formats are unverified and never offer retrieval actions', async () => {
  for (const notice of [{ officialNotice: 'read /untrusted-locator now' }, { hasUnverifiedNotice: true }]) {
    const card = makeCard('cs-unverified', 17)
    const locator = '/untrusted-locator'
    const client = createPanelClient(async url => ({
      ok: true,
      json: async () => url.includes('/evidence?')
        ? { ...evidenceBody(card.id, 17, 'Saved display text'), ...notice }
        : { cards: [card] },
    }))
    const render = () => client.runtime.render(client.panelView, { sessionId: 'session-notice', t: client.t }, 'panel')
    render()
    await microtasks()
    render()
    render()
    await microtasks()
    const view = render()
    assert.match(textOf(view), /来源未核实/)
    assert.match(textOf(view), /Saved display text/)
    assert.ok(!textOf(view).includes(locator))
    assert.ok(!textOf(view).includes('复制官方提示'))
    assert.equal(client.requests.length, 2)
  }
})

test('PanelView never renders cards or evidence from a previous session after switching sessions', async () => {
  const pending = []
  const client = createPanelClient((url) => {
    const request = deferred()
    pending.push({ url, request })
    return request.promise
  })
  let tree = client.runtime.render(client.panelView, { sessionId: 'session-A', t: client.t, useTabInfo: () => null }, 'panel')
  assert.match(textOf(tree), /正在读取卡片/)
  assert.equal(pending.length, 1)
  assert.match(pending[0].url, /^\/api\/context-staging\/cards\?sessionId=session-A$/)

  const cardsA = [makeCard('card-a1', 11), makeCard('card-a2', 21)]
  pending[0].request.resolve({ ok: true, status: 200, json: async () => ({ cards: cardsA }) })
  await microtasks()
  tree = client.runtime.render(client.panelView, { sessionId: 'session-A', t: client.t, useTabInfo: () => null }, 'panel')
  tree = client.runtime.render(client.panelView, { sessionId: 'session-A', t: client.t, useTabInfo: () => null }, 'panel')
  assert.equal(pending.length, 2)
  assert.match(pending[1].url, /^\/api\/context-staging\/evidence\?sessionId=session-A&id=card-a1/)
  pending[1].request.resolve({ ok: true, status: 200, json: async () => evidenceBody('card-a1', 11, 'A-one-secret-evidence') })
  await microtasks()
  tree = client.runtime.render(client.panelView, { sessionId: 'session-A', t: client.t, useTabInfo: () => null }, 'panel')
  assert.match(textOf(tree), /A-one-secret-evidence/)

  // Select the second card; its evidence remains pending while the session changes.
  const secondButton = findElements(tree, element => element.type === 'button' && textOf(element).includes('card-a2'))[0]
  assert.ok(secondButton, 'second card has a selection button')
  secondButton.props.onClick()
  tree = client.runtime.render(client.panelView, { sessionId: 'session-A', t: client.t, useTabInfo: () => null }, 'panel')
  assert.equal(pending.length, 3)
  assert.match(pending[2].url, /id=card-a2/)
  const pendingA2 = pending[2]
  assert.equal(client.requests[2].signal.aborted, false)

  // Switch to session B before any B response arrives: no A card or A evidence may be shown.
  tree = client.runtime.render(client.panelView, { sessionId: 'session-B', t: client.t, useTabInfo: () => null }, 'panel')
  const duringSwitch = textOf(tree)
  assert.doesNotMatch(duringSwitch, /card-a1|card-a2|A-one-secret-evidence|Conclusion for card-a/)
  assert.match(duringSwitch, /正在读取卡片|正在读取已选卡片/)
  assert.equal(client.requests[2].signal.aborted, true)
  assert.equal(pending.length, 4)
  assert.match(pending[3].url, /^\/api\/context-staging\/cards\?sessionId=session-B$/)

  const cardsB = [makeCard('card-b1', 31)]
  pending[3].request.resolve({ ok: true, status: 200, json: async () => ({ cards: cardsB }) })
  await microtasks()
  tree = client.runtime.render(client.panelView, { sessionId: 'session-B', t: client.t, useTabInfo: () => null }, 'panel')
  tree = client.runtime.render(client.panelView, { sessionId: 'session-B', t: client.t, useTabInfo: () => null }, 'panel')
  assert.equal(pending.length, 5)
  assert.match(pending[4].url, /^\/api\/context-staging\/evidence\?sessionId=session-B&id=card-b1/)
  pending[4].request.resolve({ ok: true, status: 200, json: async () => evidenceBody('card-b1', 31, 'B-one-secret-evidence') })
  await microtasks()
  tree = client.runtime.render(client.panelView, { sessionId: 'session-B', t: client.t, useTabInfo: () => null }, 'panel')
  assert.match(textOf(tree), /B-one-secret-evidence/)
  assert.doesNotMatch(textOf(tree), /card-a1|card-a2|A-one-secret-evidence/)

  // A late response from the old session must not overwrite session B.
  pendingA2.request.resolve({ ok: true, status: 200, json: async () => evidenceBody('card-a2', 21, 'A-late-secret-evidence') })
  await microtasks()
  tree = client.runtime.render(client.panelView, { sessionId: 'session-B', t: client.t, useTabInfo: () => null }, 'panel')
  assert.match(textOf(tree), /B-one-secret-evidence/)
  assert.doesNotMatch(textOf(tree), /A-late-secret-evidence|card-a1|card-a2/)
  assert.ok(client.requests.every(entry => /^\/api\/context-staging\/(cards|evidence)\?/.test(entry.url)))
  assert.ok(client.requests.every(entry => !/embedding|model|completion/i.test(entry.url)))
})

test('PanelView discards late evidence for a previous card and rejects mismatched response bodies', async () => {
  const pending = []
  const client = createPanelClient((url) => {
    const request = deferred()
    pending.push({ url, request })
    return request.promise
  })
  const cards = [makeCard('card-one', 41), makeCard('card-two', 51)]
  let tree = client.runtime.render(client.panelView, { sessionId: 'session-A', t: client.t, useTabInfo: () => null }, 'panel')
  pending[0].request.resolve({ ok: true, status: 200, json: async () => ({ cards }) })
  await microtasks()
  tree = client.runtime.render(client.panelView, { sessionId: 'session-A', t: client.t, useTabInfo: () => null }, 'panel')
  tree = client.runtime.render(client.panelView, { sessionId: 'session-A', t: client.t, useTabInfo: () => null }, 'panel')
  assert.equal(pending.length, 2)
  const pendingOne = pending[1]
  const secondButton = findElements(tree, element => element.type === 'button' && textOf(element).includes('card-two'))[0]
  secondButton.props.onClick()
  tree = client.runtime.render(client.panelView, { sessionId: 'session-A', t: client.t, useTabInfo: () => null }, 'panel')
  assert.equal(pending.length, 3)
  assert.equal(client.requests[1].signal.aborted, true)
  // Card one responded after card two was selected: must be ignored.
  pendingOne.request.resolve({ ok: true, status: 200, json: async () => evidenceBody('card-one', 41, 'ONE-LATE-SECRET') })
  await microtasks()
  tree = client.runtime.render(client.panelView, { sessionId: 'session-A', t: client.t, useTabInfo: () => null }, 'panel')
  assert.doesNotMatch(textOf(tree), /ONE-LATE-SECRET/)
  // A response claiming a different card ID is rejected rather than displayed.
  pending[2].request.resolve({ ok: true, status: 200, json: async () => evidenceBody('card-one', 41, 'WRONG-CARD-BODY') })
  await microtasks()
  tree = client.runtime.render(client.panelView, { sessionId: 'session-A', t: client.t, useTabInfo: () => null }, 'panel')
  assert.doesNotMatch(textOf(tree), /WRONG-CARD-BODY|ONE-LATE-SECRET/)
  assert.match(textOf(tree), /无法加载这段证据|这段证据暂时无法加载/)
})

test('PanelView reports missing snapshots, unavailable references and missing cards without substituting text', async () => {
  const pending = []
  const client = createPanelClient((url) => {
    const request = deferred()
    pending.push({ url, request })
    return request.promise
  })
  const cards = [makeCard('card-missing', 61)]
  let tree = client.runtime.render(client.panelView, { sessionId: 'session-A', t: client.t, useTabInfo: () => null }, 'panel')
  pending[0].request.resolve({ ok: true, status: 200, json: async () => ({ cards }) })
  await microtasks()
  tree = client.runtime.render(client.panelView, { sessionId: 'session-A', t: client.t, useTabInfo: () => null }, 'panel')
  tree = client.runtime.render(client.panelView, { sessionId: 'session-A', t: client.t, useTabInfo: () => null }, 'panel')
  assert.equal(pending.length, 2)
  pending[1].request.resolve({ ok: false, status: 410, json: async () => ({ error: 'snapshot-missing' }) })
  await microtasks()
  tree = client.runtime.render(client.panelView, { sessionId: 'session-A', t: client.t, useTabInfo: () => null }, 'panel')
  assert.match(textOf(tree), /保存的展示快照已缺失/)
  assert.match(textOf(tree), /重试/)
  // Retry button requests the same card again; a card-missing response now updates the message.
  const retry = findElements(tree, element => element.type === 'button' && textOf(element) === '重试')[0]
  assert.ok(retry)
  retry.props.onClick()
  tree = client.runtime.render(client.panelView, { sessionId: 'session-A', t: client.t, useTabInfo: () => null }, 'panel')
  assert.equal(pending.length, 3)
  pending[2].request.resolve({ ok: false, status: 404, json: async () => ({ error: 'card-missing' }) })
  await microtasks()
  tree = client.runtime.render(client.panelView, { sessionId: 'session-A', t: client.t, useTabInfo: () => null }, 'panel')
  assert.match(textOf(tree), /卡片不存在、已被回收或不属于当前会话/)
  assert.doesNotMatch(textOf(tree), /WRONG|SECRET|original output/)
})
