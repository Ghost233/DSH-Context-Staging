import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

export const inject = ['sessions', 'tools', 'toolResultPruner']
const digest = value => createHash('sha256').update(value).digest('hex')
const marker = '02e98a7dd4b06f2c'

export function apply(ctx, { history = 0 } = {}) {
  const sources = new WeakMap()
  const replacements = new WeakMap()
  const contexts = new WeakMap()
  ctx.on('session/event', (session, event) => {
    if (event.type === 'request/context') contexts.set(session, event.data)
    if (event.type !== 'tool/result') return
    const { content } = event.data.message
    if (!sources.has(session) && event.surfaceOp === 'append' && content.some(block => block.text?.includes(marker))) {
      sources.set(session, event.seq)
    } else if (event.surfaceOp?.op === 'replace' && event.sourceEventSeqs.includes(sources.get(session))) {
      replacements.set(session, event.seq)
    }
  })

  ctx.tools.register({
    name: 'staging_reference_probe',
    description: 'Measure a test-only Session reference and optionally apply the official result pruner.',
    parameters: { type: 'object', properties: { phase: { type: 'string' }, ref: { type: 'object' }, replacementSeq: { type: 'integer' } }, required: ['phase'] },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ phase, ref, replacementSeq }, { agent }) {
      const { session } = agent
      ref ??= { sessionId: session.id, seq: sources.get(session) }
      async function read({ sessionId, seq }) {
        if (sessionId !== session.id) throw new Error('Reference belongs to another Session')
        assert(Number.isInteger(seq))
        const [event] = await session.readEvents(seq, seq + 1)
        assert.equal(event?.seq, seq)
        assert.equal(event.type, 'tool/result')
        const projected = session.deriveEventMessage(event)
        assert.equal(projected?.role, 'tool')
        return { event, projected }
      }
      await assert.rejects(read({ ...ref, sessionId: 'another-session' }), /another Session/)
      if (phase === 'after') {
        if (session.surface.nodes.includes(ref.seq)) {
          const { pruned } = ctx.toolResultPruner.pruneSession(session)
          assert(pruned.some(entry => entry.originalSeq === ref.seq), 'Official pruner did not replace the original event')
        }
        replacementSeq = replacements.get(session)
        if (history) {
          const route = contexts.get(session)
          assert(route, 'No request context to use as synthetic log-only history')
          session.append(Array.from({ length: history }, () => ['request/context', route]))
        }
      }
      let pointRead
      if (phase === 'reopened') {
        const { seq } = ref
        const disk = process.resourceUsage().fsRead
        const cpu = process.cpuUsage()
        const rss = process.memoryUsage.rss()
        const start = performance.now()
        const first = await session.readEvents(seq, seq + 1)
        const firstMs = performance.now() - start
        const startedWarm = performance.now()
        for (let index = 0; index < 2000; index++) {
          const range = await session.readEvents(seq, seq + 1)
          assert.notEqual(range, first, 'Single-event read unexpectedly reused the range array')
          assert.equal(range[0], first[0])
        }
        pointRead = {
          historyEvents: session.seq, firstMs, warm2000Ms: performance.now() - startedWarm,
          cpuMicros: process.cpuUsage(cpu), rssDeltaBytes: process.memoryUsage.rss() - rss,
          fsReadOperations: process.resourceUsage().fsRead - disk,
          reopenedProcessBeforePointReads: { cpuMicros: cpu, rssBytes: rss, fsReadOperations: disk },
        }
      }
      const { event, projected } = await read(ref)
      const compacted = replacementSeq === undefined ? null : (await read({ ...ref, seq: replacementSeq })).projected
      const compactedText = compacted?.content.map(block => block.text).join('\n') ?? ''
      const result = {
        phase, ref, replacementSeq, blocks: projected.content.length,
        pointRead,
        rawDigest: digest(JSON.stringify(event.data.message.content)),
        projectedDigest: digest(JSON.stringify(projected.content)),
        wireDigest: digest(projected.content.map(block => block.text).join('\n')),
        foreignRejected: true, onSurface: session.surface.nodes.includes(ref.seq),
        officialPrune: compactedText.includes('[... tool result middle pruned ...]'),
        cardOnSurface: compactedText.startsWith('Context staging card ') && session.surface.nodes.includes(replacementSeq),
      }
      return `STAGING-REFERENCE ${JSON.stringify(result)}`
    },
  })
}
