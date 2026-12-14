import { writeFileSync } from 'node:fs'
import { setTimeout } from 'node:timers/promises'

export const inject = ['tools']

export function apply(ctx, { tracePath, historyBytes }) {
  const trace = []
  const ranges = new Map()
  let assistant
  function record(type, extra = {}) {
    const { userCPUTime, systemCPUTime, fsRead, fsWrite } = process.resourceUsage()
    trace.push({ type, at: Date.now(), userCPUTime, systemCPUTime, fsRead, fsWrite, ...extra })
  }
  process.once('exit', () => writeFileSync(tracePath, JSON.stringify(trace)))
  ctx.on('session/event', (_session, event) => {
    if (event.surfaceOp?.op === 'replace') {
      record('replacement', { seq: event.seq, ...event.surfaceOp })
      return
    }
    if (event.type === 'assistant/message') assistant = event
    if (['assistant/message', 'tool/result', 'request/context'].includes(event.type)) record(event.type, { seq: event.seq })
    if (event.type !== 'tool/result' || event.surfaceOp !== 'append' || !assistant || event.data.message.isError) return
    if (event.data.turn !== assistant.data.turn || event.data.step !== assistant.data.step) return
    const text = event.data.message.content.map(block => block.text ?? '').join('')
    const chunk = text.match(/^BENCH-CHUNK-(\d+) /)?.[1]
    if (chunk !== undefined) ranges.set(Number(chunk), { startSeq: assistant.seq, endSeq: event.seq })
  })
  ctx.tools.register({
    name: 'cost_benchmark_ranges',
    description: 'Return public Session event ranges for the synthetic benchmark fixture.',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'array', items: { type: 'object' } }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute() { return [...ranges.values()] },
  })
  ctx.tools.register({
    name: 'cost_benchmark_idle',
    description: 'Wait a fixed interval inside the isolated host to sample idle resources.',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(_args, { agent: { session } }) {
      record('idle-start')
      await setTimeout(300)
      record('idle-end')
      if (historyBytes) {
        const unit = 'Archive background relay audit without release decisions.\n';
        const text = unit.repeat(Math.ceil(historyBytes / unit.length)).slice(0, historyBytes)
        session.append([['user/message', {
          id: 'cost-benchmark-history', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }],
        }, { surfaceOp: 'append' }]])
      }
      return 'idle complete'
    },
  })
}
