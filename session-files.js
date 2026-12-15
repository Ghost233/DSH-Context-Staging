import { createHash, randomUUID } from 'node:crypto'
import { constants, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync, realpathSync, renameSync, unlinkSync, lstatSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { setImmediate as yieldToHost } from 'node:timers/promises'

const hash = value => createHash('sha256').update(value).digest('hex')
const idPattern = /^cs-file-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export function applyFiles(ctx, config, helpers) {
  const { resolveSettings, answerSettings, observeAnswer, matchesSurface, replaceAt, shortenedOutput, extractDisplay, messageDigest } = helpers
  if (!isAbsolute(config.evidenceDir ?? '')) throw new Error('An absolute evidenceDir is required for files mode')
  const evidenceDir = resolve(config.evidenceDir)
  const answerConfig = { ...config, finalAnswerBatch: false }
  const { finalAnswerTools: approved, retainByTool } = answerSettings(config)
  if (config.finalAnswerBatch || config.finalAnswerKeepLatest) throw new Error('File mode supports one current result only')
  const settingsFor = resolveSettings(config)
  const states = new WeakMap()
  let active = true
  const root = () => {
    const actual = realpathSync(evidenceDir)
    if (actual !== evidenceDir) throw new Error('Evidence directory must not contain symlinks')
    return actual
  }
  const pathFor = (session, id) => {
    if (typeof session?.id !== 'string' || !session.id || !idPattern.test(id)) throw new Error('Saved output ID not found in this session')
    return join(root(), `${hash(session.id)}-${id}.json`)
  }
  const load = (session, id) => {
    let fd
    try {
      fd = openSync(pathFor(session, id), constants.O_RDONLY | constants.O_NOFOLLOW)
      const record = JSON.parse(readFileSync(fd, 'utf8'))
      if (record.version !== 1 || record.sessionId !== session.id || record.id !== id || !Number.isSafeInteger(record.seq) || record.seq < 0 || !/^[a-f0-9]{64}$/.test(record.digest) || (record.content !== undefined && (!Array.isArray(record.content) || record.content.some(block => block?.type !== 'text' || typeof block.text !== 'string')))) throw new Error('Invalid evidence')
      return record
    } finally { if (fd !== undefined) closeSync(fd) }
  }
  function save(session, record) {
    let parent = evidenceDir
    while (true) {
      try { lstatSync(parent); break } catch (error) {
        if (error.code !== 'ENOENT') throw error
        const next = dirname(parent)
        if (next === parent) throw error
        parent = next
      }
    }
    if (realpathSync(parent) !== parent) throw new Error('Evidence directory must not contain symlinks')
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 })
    const finalPath = pathFor(session, record.id)
    const temporary = `${finalPath}.${randomUUID()}.tmp`
    let fd
    try {
      fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      writeFileSync(fd, JSON.stringify(record))
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      renameSync(temporary, finalPath)
    } finally {
      if (fd !== undefined) closeSync(fd)
      try { unlinkSync(temporary) } catch {}
    }
    // A prior failed save can leave directories present with unsynced parent entries.
    for (let path = evidenceDir; ; path = dirname(path)) {
      const dir = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      try { fsyncSync(dir) } finally { closeSync(dir) }
      if (dirname(path) === path) break
    }
  }
  ctx.effect(() => () => { active = false })
  ctx.on('session/disposed', session => states.delete(session))
  ctx.on('session/event', (session, event) => {
    if (!active) return
    let state = states.get(session)
    if (!state) { state = {}; states.set(session, state) }
    if (event.type === 'user/message' && event.surfaceOp === 'append' || event.type === 'agent/inbox/spliced' && event.data.inserted?.length) state.userSeq = event.seq
    if (event.type === 'compaction/start') state.compacting = true
    if (event.type === 'compaction/end' || event.type === 'session/end-seed') state.compacting = false
    const settings = settingsFor(session)
    if (event.type === 'turn/start') state.turn = settings.enabled && settings.autoStage ? { id: event.data.turn } : undefined
    if (settings.enabled && settings.autoStage) observeAnswer(state.turn, event, answerConfig, approved, ctx)
    if (event.type === 'turn/end' && state.turn?.id === event.data.turn) state.turn.ended = true
  })
  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    const session = agent?.session, state = session && states.get(session), pending = state?.turn
    const settings = settingsFor(session)
    if (!settings.enabled || !settings.autoStage || !pending || pending.id !== turn || !pending.reply || pending.ineligible || pending.sources?.length !== 1) return
    const userSeq = state.userSeq, seq = session.seq, generation = session.surface.contentGeneration
    const valid = () => active && states.get(session) === state && state.turn === pending && !pending.ended && !pending.ineligible && !signal?.aborted && !state.compacting && state.userSeq === userSeq && !agent.inbox?.nextStep?.length && !agent.inbox?.nextTurn?.length && settingsFor(session).enabled && settingsFor(session).autoStage && session.seq === seq && Number.isSafeInteger(generation) && session.surface.contentGeneration === generation && matchesSurface(session, pending.observed)
    try {
      if (!valid()) return
      const { event, name } = pending.sources[0]
      const message = session.deriveEventMessage(event)
      if (!message || message.role !== 'tool' || !message.content?.length || message.content.some(block => block.type !== 'text')) return
      const keep = extractDisplay(event.seq, message.content, retainByTool.get(name) ?? [])
      if (!keep) return
      const id = `cs-file-${randomUUID()}`
      const text = shortenedOutput(message.content, keep, id, 1, 1)
      const replacement = { ...message, content: [{ type: 'text', text }] }
      const before = ctx.tokenMeter.estimateMessage(message)
      if (ctx.tokenMeter.estimateMessage(replacement) >= before) return
      let point = false
      try {
        const [source] = await session.readEvents(event.seq, event.seq + 1)
        point = source?.seq === event.seq && source.type === 'tool/result' && source.surfaceOp === 'append' && messageDigest(session.deriveEventMessage(source)) === messageDigest(message)
      } catch {}
      if (!valid()) return
      const record = { version: 1, id, sessionId: session.id, seq: event.seq, digest: hash(JSON.stringify(message.content)), ...(point ? {} : { content: message.content }) }
      save(session, record)
      await yieldToHost()
      if (!valid()) return
      const check = load(session, id)
      if (JSON.stringify(check) !== JSON.stringify(record)) return
      if (point) {
        let source
        try { [source] = await session.readEvents(event.seq, event.seq + 1) } catch { return }
        if (!valid() || source?.seq !== event.seq || source.type !== 'tool/result' || source.surfaceOp !== 'append' || messageDigest(session.deriveEventMessage(source)) !== messageDigest(message)) return
      }
      if (!valid()) return
      const appended = session.append([
        ['compaction/prune', { shadowedRange: { start: event.seq, end: event.seq }, shadowedSeqs: [event.seq], shadowedTokenCount: before }],
        ['tool/result', { ...event.data, message: replacement }, replaceAt(event.seq)],
      ])
      const result = Array.isArray(appended) ? appended.at(-1) : undefined
      const verified = Number.isSafeInteger(result?.seq) && result.type === 'tool/result' && result.surfaceOp?.op === 'replace' && result.surfaceOp.startSeq === event.seq && result.surfaceOp.endSeq === event.seq && result.sourceEventSeqs?.length === 1 && result.sourceEventSeqs[0] === event.seq && messageDigest(session.deriveEventMessage(result)) === messageDigest(replacement) && session.surface.nodes.includes(result.seq) && !session.surface.nodes.includes(event.seq) && session.surface.contentGeneration !== generation
      if (!verified) ctx.logger?.warn('Context staging could not verify replacement; evidence retained')
      else if (!await ctx.sessions.flush(session)) ctx.logger?.warn('Context staging could not verify durable host submission; evidence retained')
    } catch (error) { ctx.logger?.warn('Context staging retained the original result or saved evidence', error) }
  })
  ctx.tools.register({
    name: 'context_staging_read',
    description: 'Read omitted historical text by ID and result number from its marker.',
    parameters: { type: 'object', required: ['id'], additionalProperties: false, properties: { id: { type: 'string' }, part: { type: 'integer' } } },
    output: { schema: { type: 'array', items: { type: 'object', required: ['type', 'text'], properties: { type: { type: 'string', const: 'text' }, text: { type: 'string' } } } }, render: (_args, content) => content },
    async execute({ id, part }, exec) {
      if (part !== undefined && part !== 1) throw new Error('Unknown evidence part')
      const session = exec.agent?.session
      if (!session) throw new Error('A session is required')
      let record
      try { record = load(session, id) } catch { throw new Error('Saved output ID not found in this session') }
      let content = record.content
      if (!content) {
        try {
          const [event] = await session.readEvents(record.seq, record.seq + 1)
          if (event?.seq === record.seq && event.type === 'tool/result' && event.surfaceOp === 'append') content = session.deriveEventMessage(event)?.content
        } catch {}
      }
      if (!Array.isArray(content) || hash(JSON.stringify(content)) !== record.digest) throw new Error('Historical evidence is missing or unavailable')
      return content
    },
  })
}
