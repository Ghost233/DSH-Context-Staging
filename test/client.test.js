import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const ids = {
  child: 'cs-11111111-1111-4111-8111-111111111111',
  middle: 'cs-22222222-2222-4222-8222-222222222222',
  root: 'cs-33333333-3333-4333-8333-333333333333',
  other: 'cs-44444444-4444-4444-8444-444444444444',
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
  return { runtime, cardView, recallView, dockView, storageView, cardDefinition, t, requests, openedPanels }
}

function makeReplacementEvent(cardId, seq, { parent = false, archive = false, children = [] } = {}) {
  const text = archive
    ? `PTC evidence archived with ${cardId}.`
    : [
      `Context staging card ${cardId}`,
      `Conclusion for ${cardId}.`,
      ...(parent ? [`Child cards: ${children.join(', ')}. Read individually with context_staging_read.`] : ['Read original with context_staging_read.']),
    ].join('\n')
  return {
    seq, type: 'user/message', surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq],
    data: { id: `card-message-${seq}`, role: 'user', source: { kind: 'context-staging' }, content: [{ type: 'text', text }] },
  }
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

test('shortened tool results use the final locator, even if the output contains a card title', () => {
  const id = 'cs-11111111-1111-4111-8111-111111111111'
  const client = createClient([makeCard(id, 10)])
  for (const part of [1, 2]) {
    const text = `Context staging card cs-22222222-2222-4222-8222-222222222222\nChild cards: 2\n[... omitted; context_staging_read ${id} ${part}/2]`
    const event = { seq: 18, type: 'tool/result', surfaceOp: { op: 'replace', startSeq: 10, endSeq: 10 },
      data: { message: { content: [{ type: 'text', text }] } } }
    const state = client.cardDefinition.start({}, { event })
    assert.equal(state.cardId, id)
    assert.equal(state.full, part === 2)
    assert.equal(state.parent, false)
  }
})

test('card rendering never traverses unrelated native rows in a long conversation', async () => {
  const cards = Array.from({ length: 60 }, (_, index) => makeCard(`cs-11111111-1111-4111-8111-${String(index).padStart(12, '0')}`, index + 1))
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
  const { cardDefinition, recallView, runtime, t } = createClient([])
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
})

test('only a confirmed parent with a full timeline node folds its child, including legacy cards', async () => {
  for (const status of ['committed', undefined]) {
    const parentCard = makeCard(ids.middle, 20, { status, kind: 'parent', children: [ids.child], childCount: 1, entries: [{ seq: 20, type: 'tool/result' }] })
    if (status === undefined) delete parentCard.status
    const cards = [
      parentCard,
      makeCard(ids.child, 20, { status: 'committed', kind: 'output' }),
    ]
    const client = createClient(cards)
    const chat = buildChat(client, [
      { cardId: ids.middle, seq: 30, parent: true, children: [ids.child] },
      { cardId: ids.child, seq: 20 },
    ], [20])
    renderCard(client, chat, 'card-30')
    await settle()
    const parentRendered = renderCard(client, chat, 'card-30')
    assert.ok(parentRendered, 'confirmed parent renders')
    assert.match(textOf(parentRendered), new RegExp(ids.middle))
    assert.doesNotMatch(styles(parentRendered), /native-20/)
    assert.equal(renderCard(client, chat, 'card-20'), null, 'confirmed parent folds child when its full node is in the timeline')
  }

  const cardsWithoutParentNode = [
    makeCard(ids.middle, 20, { status: 'committed', kind: 'parent', children: [ids.child], childCount: 1 }),
    makeCard(ids.child, 20, { status: 'committed' }),
  ]
  const orphanClient = createClient(cardsWithoutParentNode)
  const orphanChat = buildChat(orphanClient, [{ cardId: ids.child, seq: 20 }], [20])
  renderCard(orphanClient, orphanChat, 'card-20')
  await settle()
  const orphanRendered = renderCard(orphanClient, orphanChat, 'card-20')
  assert.ok(orphanRendered, 'child stays visible when the listed parent has no full timeline node')
  assert.match(textOf(orphanRendered), new RegExp(ids.child))
})

test('pending, unsubmitted and unknown cards never inject folding CSS and keep status and native controls', async () => {
  for (const [status, notice] of [['pending', '尚未确认'], ['unsubmitted', '未提交'], ['unknown', '结果未知']]) {
    const cards = [
      makeCard(ids.middle, 20, { status, kind: 'parent', children: [ids.child], childCount: 1, entries: [{ seq: 20, type: 'tool/result' }] }),
      makeCard(ids.child, 20, { status: 'committed' }),
    ]
    const client = createClient(cards)
    const chat = buildChat(client, [
      { cardId: ids.middle, seq: 30, parent: true, children: [ids.child] },
      { cardId: ids.child, seq: 20 },
    ], [20])
    renderCard(client, chat, 'card-30')
    await settle()
    const parentRendered = renderCard(client, chat, 'card-30')
    assert.ok(parentRendered, `${status} parent still renders its saved card`)
    assert.match(textOf(parentRendered), new RegExp(ids.middle))
    assert.match(textOf(parentRendered), new RegExp(notice))
    assert.doesNotMatch(styles(parentRendered), /\[data-chat-node-key/, `${status} parent must not hide native rows`)
    assert.ok(buttons(parentRendered).some(text => text === '极简'))
    const childRendered = renderCard(client, chat, 'card-20')
    assert.ok(childRendered, `${status} parent must not fold child cards`)
    assert.match(textOf(childRendered), new RegExp(ids.child))
  }

  for (const [status, notice] of [['pending', '尚未确认'], ['unsubmitted', '未提交'], ['unknown', '结果未知']]) {
    const id = ids.other
    const client = createClient([makeCard(id, 50, { status })])
    const chat = buildChat(client, [{ cardId: id, seq: 50 }], [50])
    renderCard(client, chat, 'card-50')
    await settle()
    const rendered = renderCard(client, chat, 'card-50')
    assert.ok(rendered)
    assert.match(textOf(rendered), new RegExp(notice))
    assert.doesNotMatch(styles(rendered), /\[data-chat-node-key/, `${status} card must not inject folding CSS`)
    assert.doesNotMatch(styles(rendered), /display:none/)
    const archivedChat = buildChat(client, [{ cardId: id, seq: 50, archive: true }], [50])
    renderCard(client, archivedChat, 'card-50')
    await settle()
    const barRendered = renderCard(client, archivedChat, 'card-50')
    assert.ok(barRendered, `${status} bar renders for a retained multi-range reference`)
    assert.match(textOf(barRendered), new RegExp(notice))
    assert.doesNotMatch(styles(barRendered), /\[data-chat-node-key/, `${status} bar must not inject folding CSS`)
  }
})

test('multiple parent relationships only suppress children through a qualifying committed parent', async () => {
  const scenarios = [
    {
      name: 'unsubmitted full parent and committed parent without node stays visible',
      parents: [
        makeCard(ids.root, 30, { status: 'unsubmitted', kind: 'parent', children: [ids.child], childCount: 1 }),
        makeCard(ids.middle, 32, { status: 'committed', kind: 'parent', children: [ids.child], childCount: 1 }),
      ],
      nodes: [{ cardId: ids.root, seq: 30, parent: true, children: [ids.child] }, { cardId: ids.child, seq: 20 }],
      hidden: false,
    },
    {
      name: 'qualifying committed parent hides child even after non-qualifying parent',
      parents: [
        makeCard(ids.root, 30, { status: 'unknown', kind: 'parent', children: [ids.child], childCount: 1 }),
        makeCard(ids.middle, 32, { status: 'committed', kind: 'parent', children: [ids.child], childCount: 1 }),
      ],
      nodes: [{ cardId: ids.root, seq: 30, parent: true, children: [ids.child] }, { cardId: ids.middle, seq: 32, parent: true, children: [ids.child] }, { cardId: ids.child, seq: 20 }],
      hidden: true,
    },
    {
      name: 'two committed parents with full nodes both fold the child',
      parents: [
        makeCard(ids.root, 30, { status: 'committed', kind: 'parent', children: [ids.child], childCount: 1 }),
        makeCard(ids.middle, 32, { status: 'committed', kind: 'parent', children: [ids.child], childCount: 1 }),
      ],
      nodes: [{ cardId: ids.root, seq: 30, parent: true, children: [ids.child] }, { cardId: ids.middle, seq: 32, parent: true, children: [ids.child] }, { cardId: ids.child, seq: 20 }],
      hidden: true,
    },
    {
      name: 'legacy parent without status qualifies alongside another parent',
      parents: [
        makeCard(ids.child, 20, { status: 'committed' }),
        makeCard(ids.root, 30, { status: 'unsubmitted', kind: 'parent', children: [ids.child], childCount: 1 }),
        makeCard(ids.middle, 32, { status: undefined, kind: 'parent', children: [ids.child], childCount: 1 }),
      ],
      nodes: [{ cardId: ids.root, seq: 30, parent: true, children: [ids.child] }, { cardId: ids.middle, seq: 32, parent: true, children: [ids.child] }, { cardId: ids.child, seq: 20 }],
      hidden: true,
    },
  ]
  for (const scenario of scenarios) {
    const cards = scenario.parents.some(card => card.id === ids.child) ? scenario.parents : [...scenario.parents, makeCard(ids.child, 20)]
    const client = createClient(cards)
    const chat = buildChat(client, scenario.nodes, [20])
    for (const spec of scenario.nodes) {
      if (spec.cardId !== ids.child) renderCard(client, chat, `card-${spec.seq}`)
    }
    await settle()
    const childRendered = renderCard(client, chat, 'card-20')
    if (scenario.hidden) assert.equal(childRendered, null, scenario.name)
    else assert.ok(childRendered, scenario.name)
  }
})

test('committed multi-layer parent paths fold through each qualifying immediate parent', async () => {
  const makeChainCards = ({ rootStatus = 'committed', middleStatus = 'committed' } = {}) => [
    makeCard(ids.root, 40, { status: rootStatus, kind: 'parent', children: [ids.middle], childCount: 1, entries: [{ seq: 20, type: 'tool/result' }, { seq: 25, type: 'tool/result' }] }),
    makeCard(ids.middle, 30, { status: middleStatus, kind: 'parent', children: [ids.child], childCount: 1, entries: [{ seq: 20, type: 'tool/result' }] }),
    makeCard(ids.child, 20, { status: 'committed', kind: 'output' }),
  ]
  const fullNodes = [
    { cardId: ids.root, seq: 40, parent: true, children: [ids.middle] },
    { cardId: ids.middle, seq: 30, parent: true, children: [ids.child] },
    { cardId: ids.child, seq: 20 },
  ]
  {
    const client = createClient(makeChainCards())
    const chat = buildChat(client, fullNodes, [20, 25])
    renderCard(client, chat, 'card-40')
    renderCard(client, chat, 'card-30')
    await settle()
    const rootRendered = renderCard(client, chat, 'card-40')
    assert.ok(rootRendered, 'root parent renders')
    assert.doesNotMatch(styles(rootRendered), /native-20/)
    assert.equal(renderCard(client, chat, 'card-30'), null, 'committed middle parent folds under committed root')
    assert.equal(renderCard(client, chat, 'card-20'), null, 'committed child folds under committed middle parent')
  }
  {
    const client = createClient(makeChainCards({ rootStatus: 'unsubmitted' }))
    const chat = buildChat(client, fullNodes, [20, 25])
    renderCard(client, chat, 'card-40')
    renderCard(client, chat, 'card-30')
    await settle()
    const middleRendered = renderCard(client, chat, 'card-30')
    assert.ok(middleRendered, 'unsubmitted root does not hide the committed middle parent')
    assert.doesNotMatch(styles(middleRendered), /native-20/)
    assert.equal(renderCard(client, chat, 'card-20'), null, 'middle parent still folds its child')
  }
  {
    const client = createClient(makeChainCards())
    const chat = buildChat(client, [
      { cardId: ids.root, seq: 40, parent: true, children: [ids.middle] },
      { cardId: ids.child, seq: 20 },
    ], [20, 25])
    renderCard(client, chat, 'card-40')
    await settle()
    const childRendered = renderCard(client, chat, 'card-20')
    assert.ok(childRendered, 'child is not folded by a committed middle parent whose full node is absent from the timeline')
  }
})

function buttonElement(tree, label) {
  return findElements(tree, element => element.type === 'button' && textOf(element) === label)[0]
}

function cardDomId(sessionId, id) {
  return `dsh-context-staging-card-${encodeURIComponent(sessionId)}-${encodeURIComponent(id)}`
}

function clickButton(client, chat, key, label) {
  const rendered = renderCard(client, chat, key)
  assert.ok(rendered, 'Expected rendered card for ' + key)
  const button = buttonElement(rendered, label)
  assert.ok(button, 'Expected button ' + label + ' in: ' + textOf(rendered).slice(0, 400))
  button.props.onClick()
}

test('drilldown honors multiple qualifying parents, preserves another open branch, and focuses the active parent', async () => {
  const sid = 'session-client-test'
  const cards = [
    makeCard(ids.root, 40, { status: 'committed', kind: 'parent', children: [ids.child], childCount: 1, entries: [{ seq: 20, type: 'tool/result' }] }),
    makeCard(ids.middle, 50, { status: 'committed', kind: 'parent', children: [ids.child], childCount: 1, entries: [{ seq: 20, type: 'tool/result' }] }),
    makeCard(ids.child, 20, { status: 'committed', kind: 'parent', children: [ids.other], childCount: 1, entries: [{ seq: 20, type: 'tool/result' }] }),
    makeCard(ids.other, 10, { status: 'committed', kind: 'output', entries: [{ seq: 10, type: 'tool/result' }] }),
  ]
  const elements = new Map()
  const focused = []
  const scrolled = []
  for (const id of [ids.root, ids.middle, ids.child, ids.other]) {
    const domId = cardDomId(sid, id)
    elements.set(domId, { id: domId, focus() { focused.push(this.id) }, scrollIntoView() { scrolled.push(this.id) } })
  }
  const client = createClient(cards, { elements, requestAnimationFrame: callback => { callback(); return 1 } })
  const chat = buildChat(client, [
    { cardId: ids.root, seq: 40, parent: true, children: [ids.child] },
    { cardId: ids.middle, seq: 50, parent: true, children: [ids.child] },
    { cardId: ids.child, seq: 20, parent: true, children: [ids.other] },
    { cardId: ids.other, seq: 10 },
  ], [10, 20])
  for (const key of ['card-40', 'card-50', 'card-20', 'card-10']) renderCard(client, chat, key)
  await settle()
  assert.ok(renderCard(client, chat, 'card-40'), 'first qualifying parent renders')
  assert.ok(renderCard(client, chat, 'card-50'), 'second qualifying parent renders')
  assert.equal(renderCard(client, chat, 'card-20'), null, 'shared child is folded until at least one qualifying parent opens')
  assert.equal(renderCard(client, chat, 'card-10'), null, 'grandchild is folded behind its own parent')

  clickButton(client, chat, 'card-40', client.t('drillChildren', { count: 1 }))
  let child = renderCard(client, chat, 'card-20')
  assert.ok(child, 'opening one qualifying parent reveals the shared child')
  assert.equal(findElements(child, element => element.type === 'section')[0].props['data-context-staging-node'], 'child')
  assert.equal(renderCard(client, chat, 'card-10'), null, 'opening an ancestor does not auto-open the grandchild branch')
  clickButton(client, chat, 'card-20', client.t('backParent'))
  assert.equal(focused.at(-1), cardDomId(sid, ids.root), 'back navigation focuses the parent that revealed the child')

  clickButton(client, chat, 'card-50', client.t('drillChildren', { count: 1 }))
  clickButton(client, chat, 'card-20', client.t('drillChildren', { count: 1 }))
  assert.ok(renderCard(client, chat, 'card-10'), 'grandchild becomes available after its parent opens')

  clickButton(client, chat, 'card-40', client.t('collapseChildren'))
  assert.ok(renderCard(client, chat, 'card-20'), 'collapsing one parent keeps the child visible through another open parent')
  assert.ok(renderCard(client, chat, 'card-10'), 'state for a branch still reachable through another parent is preserved')
  clickButton(client, chat, 'card-20', client.t('backParent'))
  assert.equal(focused.at(-1), cardDomId(sid, ids.middle), 'back navigation targets the still-open qualifying parent')

  clickButton(client, chat, 'card-50', client.t('collapseChildren'))
  assert.equal(renderCard(client, chat, 'card-20'), null, 'collapsing the last open parent hides the shared child')
  assert.equal(renderCard(client, chat, 'card-10'), null, 'hidden descendants are cleared with the closed branch')
  clickButton(client, chat, 'card-50', client.t('drillChildren', { count: 1 }))
  child = renderCard(client, chat, 'card-20')
  assert.ok(child, 'reopening the parent restores the direct child')
  assert.equal(renderCard(client, chat, 'card-10'), null, 'reopened child starts collapsed again')
  assert.equal(client.requests.length, 1, 'all drilldown interactions reuse the loaded card summaries')
})

test('unconfirmed and cleaned parents stay natively visible and never fold children through drilldown', async () => {
  for (const [status, notice] of [['pending', '尚未确认'], ['unsubmitted', '未提交'], ['unknown', '结果未知']]) {
    const cards = [
      makeCard(ids.root, 30, { status, kind: 'parent', children: [ids.child], childCount: 1, entries: [{ seq: 20, type: 'tool/result' }] }),
      makeCard(ids.child, 20, { status: 'committed', kind: 'output' }),
    ]
    const client = createClient(cards)
    const chat = buildChat(client, [
      { cardId: ids.root, seq: 30, parent: true, children: [ids.child] },
      { cardId: ids.child, seq: 20 },
    ], [20])
    renderCard(client, chat, 'card-30')
    renderCard(client, chat, 'card-20')
    await settle()
    const root = renderCard(client, chat, 'card-30')
    const child = renderCard(client, chat, 'card-20')
    assert.ok(root, status + ' parent stays visible')
    assert.match(textOf(root), new RegExp(notice))
    assert.doesNotMatch(styles(root), /data-chat-node-key/, status + ' parent injects no folding CSS')
    assert.ok(buttons(root).includes('在侧栏查看'))
    assert.ok(!buttons(root).includes(client.t('drillChildren', { count: 1 })), status + ' parent offers no drill action')
    assert.ok(child, status + ' parent does not fold native child')
    assert.equal(findElements(child, element => element.type === 'section')[0].props['data-context-staging-node'], 'full')
  }

  const childOnly = [makeCard(ids.child, 20, { status: 'committed', kind: 'output' })]
  const client = createClient(childOnly)
  const chat = buildChat(client, [
    { cardId: ids.root, seq: 30, parent: true, children: [ids.child] },
    { cardId: ids.child, seq: 20 },
  ], [20])
  renderCard(client, chat, 'card-30')
  renderCard(client, chat, 'card-20')
  await settle()
  const missing = renderCard(client, chat, 'card-30')
  assert.ok(missing, 'cleaned parent still explains that its saved summary is unavailable')
  assert.match(textOf(missing), /这张卡片的摘要已清理或暂不可用/)
  assert.doesNotMatch(styles(missing), /data-chat-node-key/)
  await settle()
  const nativeChild = renderCard(client, chat, 'card-20')
  assert.ok(nativeChild, 'child of a cleaned parent remains reachable')
  assert.equal(findElements(nativeChild, element => element.type === 'section')[0].props['data-context-staging-node'], 'full')
})

test('drilldown keeps each benefit local and opens archived evidence through the sidebar', async () => {
  const sid = 'session-client-test'
  const cards = [
    makeCard(ids.root, 40, {
      status: 'committed', kind: 'parent', title: '根卡片', conclusion: '根结论正文。', carry: ['根未决。'],
      children: [ids.child], childCount: 1,
      entries: [{ seq: 20, type: 'tool/result' }, { seq: 30, type: 'tool/result' }],
      benefit: { before: 400, after: 128, saved: 272, ratio: 0.68 },
    }),
    makeCard(ids.child, 20, {
      status: 'committed', kind: 'output', title: '子卡片', conclusion: '子结论正文。', carry: ['子风险。'],
      entries: [{ seq: 20, type: 'tool/result' }],
      benefit: { before: 300, after: 180, saved: 120, ratio: 0.4 },
    }),
  ]
  const elements = new Map()
  const focused = []
  for (const id of [ids.root, ids.child]) {
    const domId = cardDomId(sid, id)
    elements.set(domId, { id: domId, focus() { focused.push(this.id) }, scrollIntoView() {} })
  }
  const client = createClient(cards, { elements, requestAnimationFrame: callback => { callback(); return 1 } })
  const chat = buildChat(client, [
    { cardId: ids.root, seq: 40, parent: true, children: [ids.child] },
    { cardId: ids.child, seq: 20 },
  ], [20, 30])
  renderCard(client, chat, 'card-40')
  renderCard(client, chat, 'card-20')
  await settle()
  let root = renderCard(client, chat, 'card-40')
  assert.ok(root)
  assert.doesNotMatch(styles(root), /native-20/)
  assert.doesNotMatch(styles(root), /native-30/)
  assert.match(textOf(root), /400 → 128 Token · 节省 272（68%）/)
  assert.equal(renderCard(client, chat, 'card-20'), null)

  clickButton(client, chat, 'card-40', client.t('drillChildren', { count: 1 }))
  let child = renderCard(client, chat, 'card-20')
  root = renderCard(client, chat, 'card-40')
  assert.ok(child)
  assert.match(textOf(child), /子结论正文/)
  assert.match(textOf(child), /120/)
  assert.doesNotMatch(textOf(child), /272|68%|根结论正文/)
  assert.doesNotMatch(styles(root), /native-20/)
  assert.equal(client.requests.length, 1)

  clickButton(client, chat, 'card-20', client.t('expandDetails'))
  child = renderCard(client, chat, 'card-20')
  assert.equal(findElements(child, element => element.type === 'section')[0].props['data-context-staging-node'], 'full')
  assert.match(textOf(child), /300 → 180 Token · 节省 120（40%）/)
  assert.match(textOf(child), /子风险/)
  assert.doesNotMatch(textOf(child), /根未决|272|68%/)
  const fetchesBefore = client.requests.length

  clickButton(client, chat, 'card-20', client.t('openPanel'))
  assert.deepEqual(client.openedPanels, [{ kind: 'context-staging-panel', cardId: ids.child }])
  assert.match(textOf(root), /原始记录按 DSH 的显示设置呈现/)
  assert.doesNotMatch(styles(root), /data-chat-node-key/)
  clickButton(client, chat, 'card-20', client.t('backParent'))
  assert.equal(focused.at(-1), cardDomId(sid, ids.root), 'back navigation focuses the visible parent card')
  clickButton(client, chat, 'card-40', client.t('minimal'))
  assert.ok(buttons(renderCard(client, chat, 'card-40')).includes(client.t('standard')))
  assert.equal(client.requests.length, fetchesBefore, 'using card controls does not fetch evidence in Chat')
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

test('storage settings never request or display retired quota controls', async () => {
  const client = createClient([], { fetch: async () => ({ ok: true, json: async () => ({ totalBytes: 0, sessions: [] }) }) })
  const render = () => client.runtime.render(client.storageView, { t: key => key }, 'storage')
  render()
  await settle()
  render()
  await settle()
  const tree = render()
  assert.ok(client.requests.length > 0)
  assert.ok(client.requests.every(url => url === '/api/context-staging/storage'))
  assert.doesNotMatch(textOf(tree), /quotaTitle|quotaLimit|warningLow|reclaimTitle/)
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
