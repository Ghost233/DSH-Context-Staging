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

function createClient(cards) {
  const runtime = createRuntime()
  let definition
  let cardView
  let cardDefinition
  let cardDictionary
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
    fetch: async url => {
      requests.push(String(url))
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
        return () => {}
      },
    },
    inject(deps, fn) {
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
  return { runtime, cardView, cardDefinition, t, requests }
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
    assert.match(styles(parentRendered), /native-20/)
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
    assert.ok(buttons(parentRendered).some(text => text === '原记录 + 卡片'))
    assert.ok(buttons(parentRendered).some(text => text === '原位展开'))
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
    await settle()
    const rootRendered = renderCard(client, chat, 'card-40')
    assert.ok(rootRendered, 'root parent renders')
    assert.match(styles(rootRendered), /native-20/)
    assert.equal(renderCard(client, chat, 'card-30'), null, 'committed middle parent folds under committed root')
    assert.equal(renderCard(client, chat, 'card-20'), null, 'committed child folds under committed middle parent')
  }
  {
    const client = createClient(makeChainCards({ rootStatus: 'unsubmitted' }))
    const chat = buildChat(client, fullNodes, [20, 25])
    renderCard(client, chat, 'card-40')
    await settle()
    const middleRendered = renderCard(client, chat, 'card-30')
    assert.ok(middleRendered, 'unsubmitted root does not hide the committed middle parent')
    assert.match(styles(middleRendered), /native-20/)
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
