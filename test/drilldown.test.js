import assert from 'node:assert/strict'
import test from 'node:test'

// Load the browser plugin entry under a tiny React-compatible hook runtime so
// drill-down behavior can be tested without a running DSH client.
const loaded = {}
globalThis.window = {
  __ModuleLoader__: { load(definition) { loaded.definition = definition } },
  matchMedia: () => ({ matches: true }),
}
await import('../client.js')

function createReact() {
  const Fragment = Symbol('Fragment')
  let currentFiber = null
  const fibers = new Set()
  const pendingEffects = []
  function createElement(type, props, ...children) {
    return { type, props: { ...(props || {}), children: children.flat(Infinity).filter(value => value !== null && value !== undefined && value !== false && value !== true) } }
  }
  function useState(initial) {
    const fiber = currentFiber
    const index = fiber.index++
    fiber.hooks[index] ??= { state: typeof initial === 'function' ? initial() : initial }
    const hook = fiber.hooks[index]
    const set = value => {
      const next = typeof value === 'function' ? value(hook.state) : value
      if (Object.is(next, hook.state)) return
      hook.state = next
      fiber.dirty = true
    }
    return [hook.state, set]
  }
  function useEffect(run, deps) {
    const fiber = currentFiber
    const index = fiber.index++
    const hook = fiber.hooks[index] ??= { deps: undefined, cleanup: undefined }
    const changed = !deps || !hook.deps || deps.some((value, i) => !Object.is(value, hook.deps[i]))
    if (changed) {
      hook.deps = deps
      pendingEffects.push(() => {
        hook.cleanup?.()
        const cleanup = run()
        hook.cleanup = typeof cleanup === 'function' ? cleanup : undefined
      })
    }
  }
  function useRef(initial) {
    const fiber = currentFiber
    const index = fiber.index++
    fiber.hooks[index] ??= { current: initial }
    return fiber.hooks[index]
  }
  function useCallback(fn, deps) {
    const fiber = currentFiber
    const index = fiber.index++
    const hook = fiber.hooks[index]
    if (!hook || !deps || deps.some((value, i) => !Object.is(value, hook.deps[i]))) {
      fiber.hooks[index] = { fn, deps }
    }
    return fiber.hooks[index].fn
  }
  function useId() { return 'test-id' }
  const React = { Fragment, createElement, useState, useEffect, useRef, useCallback, useId }
  function renderTree() {
    let guard = 0
    while (guard++ < 40) {
      let changed = false
      for (const fiber of fibers) {
        if (!fiber.dirty) continue
        fiber.dirty = false
        fiber.index = 0
        currentFiber = fiber
        fiber.result = fiber.Component(fiber.props)
        changed = true
      }
      while (pendingEffects.length) pendingEffects.shift()()
      if (!changed && !fibers.size) break
      if (![...fibers].some(fiber => fiber.dirty) && pendingEffects.length === 0) break
    }
    currentFiber = null
  }
  async function act(fn) {
    if (fn) await fn()
    for (let i = 0; i < 20; i++) {
      renderTree()
      await Promise.resolve()
      await new Promise(resolve => setImmediate(resolve))
      if (![...fibers].some(fiber => fiber.dirty) && pendingEffects.length === 0) {
        renderTree()
        await Promise.resolve()
        if (![...fibers].some(fiber => fiber.dirty)) break
      }
    }
    renderTree()
  }
  function mount(key, Component, props) {
    let fiber = [...fibers].find(item => item.key === key)
    if (!fiber) {
      fiber = { key, Component, props, hooks: [], index: 0, dirty: true, result: null }
      fibers.add(fiber)
    } else fiber.props = props
    return fiber
  }
  async function unmount() {
    for (const fiber of fibers) {
      for (const hook of fiber.hooks) if (hook && typeof hook.cleanup === 'function') hook.cleanup()
    }
    fibers.clear()
    pendingEffects.length = 0
  }
  return { React, Fragment, act, mount, unmount, renderTree, get fibers() { return [...fibers] } }
}

const react = createReact()
const plugin = loaded.definition.factory(() => react.React)
const dictionaries = {}
const registered = {}
plugin.apply({
  effect(fn) { fn() },
  locale: { register(name, dictionary) { dictionaries[name] = dictionary } },
  slots: {
    inject(name, fn) { fn() },
    register(meta, component) { registered[meta.key] = component },
  },
  inject() {},
})
const CardView = registered['context-staging-card']
const dictionary = dictionaries['context-staging.cards']
const tr = (key, values = {}) => String(dictionary.zh[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => values[name] ?? '')
const en = (key, values = {}) => String(dictionary.en[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => values[name] ?? '')

function findAll(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const item of node) findAll(item, predicate, out); return out }
  if (predicate(node)) out.push(node)
  const children = node.props?.children
  if (Array.isArray(children)) for (const child of children) findAll(child, predicate, out)
  else if (children && typeof children === 'object') findAll(children, predicate, out)
  return out
}
function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node.type === 'style') return ''
  return textOf(node.props?.children)
}
function styleText(node) {
  return findAll(node, item => item.type === 'style').map(item => textOf(item.props.children)).join('\n')
}
function button(root, label) {
  const match = findAll(root, item => item.type === 'button' && textOf(item).trim() === label)[0]
  assert.ok(match, 'Expected button ' + label + ' in: ' + textOf(root).slice(0, 600))
  return match
}
function maybeButton(root, label) {
  return findAll(root, item => item.type === 'button' && textOf(item).trim() === label)[0]
}
function hasButton(root, label) { return Boolean(maybeButton(root, label)) }
function cardSections(root) {
  return findAll(root, item => item.type === 'section' && item.props?.['data-context-staging-card'])
}

function benefit(before, saved) {
  return { before, after: before - saved, saved, ratio: saved / before }
}

function sceneCards() {
  return [
    { id: 'cs-root-0000', kind: 'parent', title: '最高层结论', task: 'shared', conclusion: '根卡片结论正文。', carry: ['根约束：保持单位。', '根未决：生产校准。'],
      children: ['cs-parent-0000', 'cs-branch-0000'], childCount: 2,
      ranges: [{ startSeq: 5, endSeq: 9 }, { startSeq: 20, endSeq: 25 }],
      entries: [10, 11, 20, 21, 30, 31, 40, 41].map(seq => ({ seq, type: 'tool/result' })),
      positions: [95, 96], benefit: benefit(400, 272) },
    { id: 'cs-parent-0000', kind: 'parent', title: '中间父卡片', task: 'shared', conclusion: '中间父卡片结论正文。', carry: ['中间未决：重启行为。'],
      children: ['cs-g-child1', 'cs-g-child2'], childCount: 2,
      ranges: [{ startSeq: 10, endSeq: 11 }, { startSeq: 20, endSeq: 21 }],
      entries: [10, 11, 20, 21].map(seq => ({ seq, type: 'tool/result' })),
      positions: [80, 81], benefit: benefit(300, 120) },
    { id: 'cs-branch-0000', kind: 'phase', title: '独立分支', task: 'shared', conclusion: '独立分支结论正文。', carry: ['独立分支约束。'],
      children: [], childCount: 0,
      ranges: [{ startSeq: 30, endSeq: 31 }], entries: [30, 31].map(seq => ({ seq, type: 'tool/result' })),
      positions: [90], benefit: benefit(200, 40) },
    { id: 'cs-g-child1', kind: 'phase', title: '孙卡片一', task: 'shared', conclusion: '孙卡片一结论正文。', carry: ['孙一未决。'],
      children: [], childCount: 0,
      ranges: [{ startSeq: 40, endSeq: 41 }], entries: [40, 41].map(seq => ({ seq, type: 'tool/result' })),
      positions: [70], benefit: benefit(150, 50) },
    { id: 'cs-g-child2', kind: 'phase', title: '孙卡片二', task: 'shared', conclusion: '孙卡片二结论正文。', carry: [],
      children: [], childCount: 0,
      ranges: [{ startSeq: 40, endSeq: 41 }], entries: [40, 41].map(seq => ({ seq, type: 'tool/result' })),
      positions: [75], benefit: benefit(180, 60) },
  ]
}

function cardNode(card, position, index) {
  const full = index === card.positions.length - 1
  return {
    key: 'card:' + card.id + ':' + position,
    cardId: card.id,
    full,
    parent: full && card.kind === 'parent',
    replacement: position,
    targetSeq: card.kind === 'parent' ? (index === 0 ? 80 : 81) : card.ranges.at(-1)?.startSeq ?? position,
    messageType: card.kind === 'parent' ? 'user/message' : 'tool/result',
  }
}

function buildChat(cards) {
  const sequence = [
    ['msg', '穿插消息一'],
    ['card', 'cs-g-child1', 70],
    ['msg', '穿插消息二'],
    ['card', 'cs-g-child2', 75],
    ['card', 'cs-parent-0000', 80],
    ['card', 'cs-parent-0000', 81],
    ['msg', '穿插消息三'],
    ['card', 'cs-branch-0000', 90],
    ['msg', '穿插消息四'],
    ['card', 'cs-root-0000', 95],
    ['card', 'cs-root-0000', 96],
  ]
  const entries = []
  for (const item of sequence) {
    if (item[0] === 'msg') entries.push({ kind: 'message', key: 'msg:' + entries.length, text: item[1] ?? '' })
    else {
      const card = cards.find(entry => entry.id === item[1])
      const index = card.positions.indexOf(item[2])
      entries.push({ kind: 'card', key: 'node:' + item[1] + ':' + item[2], data: cardNode(card, item[2], index) })
    }
  }
  const order = []
  const nodes = new Map()
  for (const card of cards) for (const entry of card.entries) {
    const key = 'orig-' + entry.seq
    order.push(key)
    nodes.set(key, { key, kind: 'tool-call', anchorSeq: entry.seq, data: { seq: entry.seq }, location: { kind: 'session' } })
  }
  for (const entry of entries) {
    if (entry.kind !== 'card') continue
    order.push(entry.key)
    nodes.set(entry.key, { key: entry.key, kind: 'context-staging-card', data: entry.data })
  }
  return { entries, snapshot: { order, nodes } }
}

async function setup(cards = sceneCards()) {
  const sid = 'session-' + Math.random().toString(16).slice(2)
  const fetchCalls = []
  globalThis.fetch = async url => {
    fetchCalls.push(String(url))
    return { ok: true, status: 200, json: async () => ({ cards: JSON.parse(JSON.stringify(cards)) }) }
  }
  const dom = { cardElements: new Map(), originElements: new Map(), focused: [], scrolled: [] }
  for (const card of cards) {
    const element = {
      id: 'dsh-context-staging-card-' + encodeURIComponent(sid) + '-' + encodeURIComponent(card.id),
      focus() { dom.focused.push(this.id) },
      scrollIntoView(options) { dom.scrolled.push(this.id) },
    }
    dom.cardElements.set(element.id, element)
  }
  for (const card of cards) for (const entry of card.entries) {
    const key = 'orig-' + entry.seq
    dom.originElements.set(key, { key, focus() {}, scrollIntoView() { dom.scrolled.push('orig:' + key) } })
  }
  globalThis.document = {
    querySelector(selector) {
      assert.match(selector, /^\[data-conversation-session=/)
      return {
        querySelector(inner) {
          const match = /\[data-chat-node-key="([^"]+)"\]/.exec(inner)
          return match ? dom.originElements.get(match[1].replace(/\\/g, '')) ?? null : null
        },
      }
    },
    getElementById(id) { return dom.cardElements.get(id) ?? null },
  }
  globalThis.requestAnimationFrame = callback => { callback(); return 1 }
  const chat = buildChat(cards)
  await react.act()
  for (const entry of chat.entries) {
    if (entry.kind !== 'card') continue
    react.mount(entry.key, CardView, {
      node: { key: entry.key, data: entry.data }, sessionId: sid, t: tr,
      useChat: selector => selector(chat.snapshot),
    })
  }
  await react.act()
  const cardFiber = id => react.fibers.find(fiber => fiber.props?.node?.data?.cardId === id && fiber.props?.node?.data?.full)
  const rendered = id => cardFiber(id)?.result ?? null
  return { sid, cards, fetchCalls, dom, chat, rendered, cardFiber }
}

test('top parent is shown by default and direct children are not rendered until requested', async t => {
  t.after(() => react.unmount())
  const ctx = await setup()
  const root = ctx.rendered('cs-root-0000')
  assert.ok(root, 'The top parent card is visible by default')
  assert.equal(ctx.rendered('cs-parent-0000'), null)
  assert.equal(ctx.rendered('cs-branch-0000'), null)
  assert.equal(ctx.rendered('cs-g-child1'), null)
  assert.equal(ctx.rendered('cs-g-child2'), null)
  assert.match(textOf(root), /最高层结论/)
  assert.match(textOf(root), /根卡片结论正文/)
  assert.match(textOf(root), /272/)
  assert.match(textOf(root), /子项 2/)
  assert.doesNotMatch(textOf(root), /中间父卡片结论正文|独立分支结论正文|孙卡片一结论正文|孙卡片二结论正文/)
  const expand = button(root, tr('drillChildren', { count: 2 }))
  assert.equal(expand.props['aria-expanded'], false)
  assert.equal(ctx.fetchCalls.length, 1)
  assert.match(ctx.fetchCalls[0], /^\/api\/context-staging\/cards\?sessionId=/)
})

test('expanding one level reveals direct children collapsed in original slots and never auto-expands deeper branches', async t => {
  t.after(() => react.unmount())
  const ctx = await setup()
  let root = ctx.rendered('cs-root-0000')
  await react.act(() => button(root, tr('drillChildren', { count: 2 })).props.onClick())
  root = ctx.rendered('cs-root-0000')
  assert.equal(button(root, tr('collapseChildren')).props['aria-expanded'], true)

  const parent = ctx.rendered('cs-parent-0000')
  const branch = ctx.rendered('cs-branch-0000')
  assert.ok(parent, 'The direct child parent card is visible')
  assert.ok(branch, 'The direct child leaf card is visible')
  assert.equal(ctx.rendered('cs-g-child1'), null, 'Grandchildren stay hidden until their parent is expanded')
  assert.equal(ctx.rendered('cs-g-child2'), null, 'Grandchildren stay hidden until their parent is expanded')

  const parentSection = cardSections(parent)[0]
  assert.equal(parentSection.props['data-context-staging-node'], 'child')
  assert.equal(parentSection.props['data-context-staging-collapsed'], 'true')
  assert.match(textOf(parent), /中间父卡片/)
  assert.match(textOf(parent), /120/)
  assert.doesNotMatch(textOf(parent), /272/)
  assert.doesNotMatch(textOf(parent), /根约束/)
  const branchSection = cardSections(branch)[0]
  assert.equal(branchSection.props['data-context-staging-node'], 'child')
  assert.equal(branchSection.props['data-context-staging-collapsed'], 'true')
  assert.match(textOf(branch), /独立分支/)
  assert.match(textOf(branch), /40/)
  assert.doesNotMatch(textOf(branch), /120|272/)
  assert.ok(hasButton(parent, tr('expandDetails')))
  assert.ok(hasButton(parent, tr('drillChildren', { count: 2 })))
  assert.ok(hasButton(parent, tr('jumpOriginal')))
  assert.ok(hasButton(parent, tr('backParent')))
  assert.ok(hasButton(branch, tr('backParent')))

  // Expanding the middle card reveals only its own two children.
  await react.act(() => button(parent, tr('drillChildren', { count: 2 })).props.onClick())
  const parentAgain = ctx.rendered('cs-parent-0000')
  const g1 = ctx.rendered('cs-g-child1')
  const g2 = ctx.rendered('cs-g-child2')
  assert.ok(g1 && g2, 'Grandchildren appear one level at a time')
  assert.equal(cardSections(g1)[0].props['data-context-staging-collapsed'], 'true')
  assert.equal(cardSections(g2)[0].props['data-context-staging-collapsed'], 'true')
  assert.match(textOf(g1), /50/)
  assert.match(textOf(g2), /60/)
  assert.ok(hasButton(parentAgain, tr('collapseChildren')))
  assert.ok(hasButton(ctx.rendered('cs-branch-0000'), tr('backParent')))

  // Child details are opt-in and can be collapsed again.
  await react.act(() => button(parentAgain, tr('expandDetails')).props.onClick())
  const parentFull = ctx.rendered('cs-parent-0000')
  assert.equal(cardSections(parentFull)[0].props['data-context-staging-node'], 'full')
  assert.match(textOf(parentFull), /中间未决：重启行为/)
  assert.match(textOf(parentFull), /120/)
  assert.ok(hasButton(parentFull, tr('collapseDetails')))
  await react.act(() => button(parentFull, tr('collapseDetails')).props.onClick())
  assert.equal(cardSections(ctx.rendered('cs-parent-0000'))[0].props['data-context-staging-node'], 'child')

  // Collapsing the middle card hides its children again.
  await react.act(() => button(ctx.rendered('cs-parent-0000'), tr('collapseChildren')).props.onClick())
  assert.equal(ctx.rendered('cs-g-child1'), null)
  assert.equal(ctx.rendered('cs-g-child2'), null)
  assert.ok(ctx.rendered('cs-parent-0000'))

  // Reopen details then collapse the root: children return collapsed by default.
  await react.act(() => button(ctx.rendered('cs-parent-0000'), tr('expandDetails')).props.onClick())
  assert.ok(hasButton(ctx.rendered('cs-parent-0000'), tr('collapseDetails')))
  await react.act(() => button(ctx.rendered('cs-root-0000'), tr('collapseChildren')).props.onClick())
  assert.equal(ctx.rendered('cs-parent-0000'), null)
  assert.equal(ctx.rendered('cs-branch-0000'), null)
  await react.act(() => button(ctx.rendered('cs-root-0000'), tr('drillChildren', { count: 2 })).props.onClick())
  assert.equal(cardSections(ctx.rendered('cs-parent-0000'))[0].props['data-context-staging-collapsed'], 'true')
  assert.equal(ctx.rendered('cs-g-child1'), null)
  assert.equal(ctx.fetchCalls.length, 1, 'Drill-down reads only the already loaded card summaries')
})

test('child original reveal, detail expansion, and returning to the parent are browser-only', async t => {
  t.after(() => react.unmount())
  const ctx = await setup()
  await react.act(() => button(ctx.rendered('cs-root-0000'), tr('drillChildren', { count: 2 })).props.onClick())
  const rootBefore = ctx.rendered('cs-root-0000')
  const hiddenBefore = styleText(rootBefore)
  assert.match(hiddenBefore, /orig-10/)
  assert.match(hiddenBefore, /orig-20/)
  assert.match(hiddenBefore, /orig-30/)
  assert.match(hiddenBefore, /orig-40/)
  const fetchesBefore = ctx.fetchCalls.length

  const branch = ctx.rendered('cs-branch-0000')
  await react.act(() => button(branch, tr('jumpOriginal')).props.onClick())
  assert.ok(ctx.rendered('cs-branch-0000'))
  const hiddenAfter = styleText(ctx.rendered('cs-root-0000'))
  assert.doesNotMatch(hiddenAfter, /orig-30|orig-31/, 'Revealing one child original stops hiding that child process')
  assert.match(hiddenAfter, /orig-10/)
  assert.match(hiddenAfter, /orig-40/)
  const branchRevealed = ctx.rendered('cs-branch-0000')
  assert.ok(hasButton(branchRevealed, tr('hideOriginal')), 'The reveal control reflects the revealed original process')
  assert.ok(ctx.dom.scrolled.some(value => value === 'orig:orig-30'), 'Jumping to the original process scrolls to its first row')
  assert.equal(ctx.dom.focused.includes('dsh-context-staging-card-' + encodeURIComponent(ctx.sid) + '-cs-root-0000'), false)
  assert.ok(hasButton(branchRevealed, tr('backParent')))
  await react.act(() => button(branchRevealed, tr('backParent')).props.onClick())
  assert.ok(ctx.dom.focused.includes('dsh-context-staging-card-' + encodeURIComponent(ctx.sid) + '-cs-root-0000'))

  await react.act(() => button(ctx.rendered('cs-branch-0000'), tr('hideOriginal')).props.onClick())
  assert.match(styleText(ctx.rendered('cs-root-0000')), /orig-30/)
  assert.ok(hasButton(ctx.rendered('cs-branch-0000'), tr('jumpOriginal')))
  assert.equal(ctx.fetchCalls.length, fetchesBefore, 'Revealing and folding originals never fetches or calls a model')
  const parent = ctx.rendered('cs-parent-0000')
  await react.act(() => button(parent, tr('expandDetails')).props.onClick())
  assert.match(textOf(ctx.rendered('cs-parent-0000')), /当次净收益/)
  assert.match(textOf(ctx.rendered('cs-parent-0000')), /120/)
  assert.doesNotMatch(textOf(ctx.rendered('cs-parent-0000')), /272/)
  assert.equal(ctx.fetchCalls.length, fetchesBefore)
})

test('English locale exposes the same drill-down controls', async t => {
  const keys = ['drillChildren', 'collapseChildren', 'expandDetails', 'collapseDetails', 'jumpOriginal', 'hideOriginal', 'backParent']
  for (const key of keys) {
    assert.ok(dictionary.en[key], 'Missing English label ' + key)
    assert.ok(dictionary.zh[key], 'Missing Chinese label ' + key)
  }
  assert.match(en('drillChildren', { count: 3 }), /3/)
})
