import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const inject = ['sessions', 'tools', 'tokenMeter']

const textBlock = {
  type: 'object', required: ['type', 'text'],
  properties: { type: { const: 'text', type: 'string' }, text: { type: 'string' } },
}
const digest = text => createHash('sha256').update(text).digest('hex')

export function apply(ctx, { enabled = true, snapshotPath } = {}) {
  const sessions = new WeakMap()
  let database
  function db() {
    if (database) return database
    if (typeof snapshotPath !== 'string' || !isAbsolute(snapshotPath)) {
      throw new Error('Configure an absolute context staging snapshotPath')
    }
    mkdirSync(dirname(snapshotPath), { recursive: true, mode: 0o700 })
    const connection = new DatabaseSync(snapshotPath)
    try {
      connection.exec(`
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS snapshots (
          session_id TEXT NOT NULL, id TEXT NOT NULL, source_seq INTEGER NOT NULL,
          content TEXT NOT NULL, card TEXT NOT NULL,
          PRIMARY KEY (session_id, id)
        ) STRICT;
      `)
    } catch (error) {
      connection.close()
      throw error
    }
    database = connection
    return connection
  }
  ctx.effect(() => () => database?.close())

  if (enabled) ctx.on('session/event', (session, event) => {
    if (event.type === 'tool/result' && event.surfaceOp === 'append') {
      const { message } = event.data
      if (message.isError || !message.content.length || message.content.some(block => block.type !== 'text')) return
      let state = sessions.get(session)
      if (!state) {
        state = { candidates: new Set(), readSeq: -1, latest: undefined }
        sessions.set(session, state)
      }
      state.candidates.add(event.seq)
      state.latest = event.seq
    } else if (event.type === 'assistant/message' && !event.data.interrupted) {
      const state = sessions.get(session)
      if (state) state.readSeq = event.seq
    } else if (event.surfaceOp?.op === 'replace') {
      const state = sessions.get(session)
      if (state) for (const seq of event.sourceEventSeqs) state.candidates.delete(seq)
    }
  })

  ctx.tools.register({
    name: 'context_staging_stage',
    description: 'Save and replace one successful text tool output after reaching a conclusion about it. Use only for the intended result.',
    parameters: {
      type: 'object', required: ['conclusion'], additionalProperties: false,
      properties: {
        conclusion: { type: 'string', description: 'Short conclusion that should remain in context.' },
        sourceSeq: { type: 'integer', description: 'Session event sequence of the intended result. Omit only to select the most recent observed successful text tool result.' },
      },
    },
    output: {
      schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      render: (_args, { id }) => [{ type: 'text', text: `Saved output ${id}.` }],
    },
    async execute({ conclusion, sourceSeq }, exec) {
      if (!enabled) throw new Error('Context staging is disabled')
      if (typeof conclusion !== 'string' || !conclusion.trim()) throw new Error('A conclusion is required')
      const session = exec.agent?.session
      const state = session && sessions.get(session)
      const seq = sourceSeq ?? state?.latest
      if (!state?.candidates.has(seq) || seq >= state.readSeq) throw new Error('No eligible tool output has been read')
      const [event] = await session.readEvents(seq, seq + 1)
      exec.signal.throwIfAborted()
      if (!state.candidates.has(seq) || event?.seq !== seq || event.type !== 'tool/result') {
        throw new Error('Tool output is no longer on the current surface')
      }
      const original = session.deriveEventMessage(event)
      if (original?.role !== 'tool' || !original.content.length || original.content.some(block => block.type !== 'text')) {
        throw new Error('Tool output cannot be restored as text')
      }
      const id = `cs-${randomUUID()}`
      const content = [{ type: 'text', text: `Context staging card ${id}\n${conclusion}\nRead original with context_staging_read.` }]
      const replacement = { ...original, content }
      const shadowedTokenCount = ctx.tokenMeter.estimateMessage(original)
      if (ctx.tokenMeter.estimateMessage(replacement) >= shadowedTokenCount) {
        throw new Error('The card must use less context than the original output')
      }
      const displayed = JSON.stringify(original.content)
      // Raw-equivalent results are recoverable from their immutable Session event.
      // A projection can change later, so preserve its displayed blocks when they differ.
      const saved = displayed === JSON.stringify(event.data.message.content)
        ? JSON.stringify({ sha256: digest(displayed) }) : displayed
      try {
        db().prepare('INSERT INTO snapshots (session_id, id, source_seq, content, card) VALUES (?, ?, ?, ?, ?)')
          .run(session.id, id, seq, saved, content[0].text)
      } catch (error) {
        ctx.logger?.warn('Context staging snapshot save failed', error)
        throw new Error('Could not save the snapshot. The original output remains in context.')
      }
      session.append([
        ['compaction/prune', { shadowedRange: { start: seq, end: seq }, shadowedSeqs: [seq], shadowedTokenCount }],
        ['tool/result', { ...event.data, message: replacement }, {
          surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq],
        }],
      ])
      return { id }
    },
  })

  ctx.tools.register({
    name: 'context_staging_read',
    description: 'Read the exact displayed text of a saved output ID from this session.',
    parameters: {
      type: 'object', required: ['id'], additionalProperties: false, properties: { id: { type: 'string' } },
    },
    output: { schema: { type: 'array', items: textBlock }, render: (_args, content) => content },
    async execute({ id }, exec) {
      const session = exec.agent?.session
      if (!session) throw new Error('A session is required')
      const row = db().prepare('SELECT source_seq, content FROM snapshots WHERE session_id = ? AND id = ?').get(session.id, id)
      if (!row) throw new Error('Saved output ID not found in this session')
      const saved = JSON.parse(row.content)
      if (Array.isArray(saved)) return saved
      const [event] = await session.readEvents(row.source_seq, row.source_seq + 1)
      if (event?.seq === row.source_seq && event.type === 'tool/result' && event.surfaceOp === 'append') {
        const { content } = event.data.message
        if (digest(JSON.stringify(content)) === saved.sha256) return content
      }
      throw new Error('The original Session output is unavailable for this saved ID')
    },
  })
}
