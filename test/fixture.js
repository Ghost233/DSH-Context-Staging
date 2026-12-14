export const inject = ['tools']

export function apply(ctx, { splitBlocks = false, phase = false, multiRange = false, nativePrune = false, nativeHandoff = false, pressureCheck = false, autoStage = false, interleave = false } = {}) {
  if (nativeHandoff || pressureCheck) {
    ctx.inject(['tokenMeter', 'toolResultPruner'], scope => registerPressureFixture(scope, nativeHandoff))
  }
  if (nativePrune) ctx.inject(['toolResultPruner'], scope => registerRangeFixture(scope, true))
  else if (multiRange || autoStage) registerRangeFixture(ctx, false, autoStage)
  if (phase) ctx.tools.register({
    name: 'staging_plain_fixture',
    description: 'Return a plain text marker for nested PTC acceptance.',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute() { return 'fixture-nested-plain' },
  })
  ctx.tools.register({
    name: 'staging_fixture',
    description: 'Return synthetic fixture data for the context staging test.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', required: ['visible', 'hidden'], properties: { visible: { type: 'string' }, hidden: { type: 'string' } } },
      render: (_args, value) => {
        const [, ...records] = value.visible.split('\n')
        records[103] = 'record 103 temperature stable checksum 02e98a7dd4b06f2c'
        const text = records.join('\n').slice(0, 7300)
        const notice = 'Output was truncated by the fixture.  \n'
        return splitBlocks ? [{ type: 'text', text }, { type: 'text', text: notice }] : [{ type: 'text', text: `${text}\n${notice}` }]
      },
    },
    async execute() {
      const lines = Array.from({ length: 1100 }, (_, index) => `record ${index} temperature stable checksum ${index * 127}\n`)
      return { visible: `fixture-display-7c643ea1\n${lines.join('')}`, hidden: 'fixture-uninspected-dc90af03'.repeat(1000) }
    },
  })
  if (interleave) ctx.tools.register({
    name: 'staging_interleave_fixture',
    description: 'Append a synthetic user instruction between staged child cards.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute(_args, { agent: { session } }) {
      session.append('user/message', {
        id: `staging-interleave-${session.seq}`, role: 'user', source: { kind: 'user' },
        content: [{ type: 'text', text: 'Interleaved user instruction for drilldown.' }],
      }, { surfaceOp: 'append' })
      return 'Interleaved user instruction recorded.'
    },
  })
}

function registerPressureFixture(ctx, nativeHandoff) {
  const raised = new WeakSet()
  ctx.on('session/event', (session, event) => {
    if (event.type.startsWith('compaction/')) {
      process.stderr.write(JSON.stringify({ event: event.type, failed: Boolean(event.data.error) }) + '\n')
    }
    if (event.type !== 'tool/result' || event.surfaceOp !== 'append' || !raised.delete(session)) return
    queueMicrotask(() => {
      const before = ctx.tokenMeter.measure(session).totalTokens
      const target = nativeHandoff ? 30_100 : 26_500
      const message = { id: 'staging-pressure-ballast', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '' }] }
      let low = 0
      let high = target
      while (low < high) {
        const mid = Math.floor((low + high) / 2)
        message.content[0].text = ' fixture'.repeat(mid)
        if (before + ctx.tokenMeter.estimateMessage(message) < target) low = mid + 1
        else high = mid
      }
      message.content[0].text = ' fixture'.repeat(low)
      session.append('user/message', message, { surfaceOp: 'append' })
      if (nativeHandoff) {
        const tail = { ...message, id: 'staging-pressure-tail', content: [{ type: 'text', text: ' fixture tail'.repeat(100) }] }
        session.append('user/message', tail, { surfaceOp: 'append' })
      }
    })
  })
  ctx.tools.register({
    name: 'staging_pressure_fixture',
    description: 'Raise pressure with synthetic text to trigger native compaction.',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute(_args, { agent: { session } }) {
      if (nativeHandoff) ctx.toolResultPruner.pruneSession(session)
      raised.add(session)
      return 'Synthetic pressure scheduled'
    },
  })
}

function registerRangeFixture(ctx, nativePrune, autoStage = false) {
  const histories = new WeakMap()
  ctx.on('session/event', (session, event) => {
    if (event.surfaceOp !== 'append') return
    let history = histories.get(session)
    if (!history) histories.set(session, history = { ranges: {} })
    if (event.type === 'assistant/message') history.assistant = event
    if (event.type !== 'tool/result' || !history.assistant) return
    const assistant = history.assistant
    if (event.data.turn !== assistant.data.turn || event.data.step !== assistant.data.step) return
    const segment = event.data.message.content.map(block => block.text ?? '').join(' ').match(/staging-segment:([AB])/)?.[1]
    if (!segment) return
    history.ranges[segment] = { startSeq: assistant.seq, endSeq: event.seq }
    if (segment === 'A' && !autoStage) queueMicrotask(() => {
      session.append([['user/message', {
        id: 'staging-inserted-user', role: 'user', source: { kind: 'user' },
        content: [{ type: 'text', text: 'Check Git before resuming the investigation.' }],
      }, { surfaceOp: 'append' }]])
    })
  })
  ctx.tools.register({
    name: 'staging_range_fixture',
    description: 'Provide observed synthetic investigation ranges and optionally run the official tool-result pruner.',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'array', items: { type: 'object' } }, render: (_args, ranges) => [{ type: 'text', text: JSON.stringify(ranges) }] },
    async execute(_args, { agent: { session } }) {
      const { A, B } = histories.get(session)?.ranges ?? {}
      if (!A || !B) throw new Error('Missing an investigation range')
      if (nativePrune) {
        const { pruned } = ctx.toolResultPruner.pruneSession(session)
        if (!pruned.some(entry => entry.originalSeq === A.endSeq) || pruned.some(entry => entry.originalSeq === B.endSeq)) {
          throw new Error('Official pruning must only replace investigation A')
        }
      }
      return [A, B]
    },
  })
}
