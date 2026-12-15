import { createHash, randomUUID } from 'node:crypto'
import { constants, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync, realpathSync, renameSync, unlinkSync, lstatSync, readdirSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { setImmediate as yieldToHost } from 'node:timers/promises'

const hash = value => createHash('sha256').update(value).digest('hex')
const digestPattern = /^[a-f0-9]{64}$/
const isObservation = value => Number.isSafeInteger(value) && value >= 0
const isPart = value => Number.isSafeInteger(value) && value > 0
const isAccessDenied = error => error?.code === 'EACCES' || error?.code === 'EPERM'
const idPattern = /^cs-file-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export function applyFiles(ctx, config, helpers) {
  const { resolveSettings, answerSettings, observeAnswer, matchesSurface, replaceAt, shortenedOutput, extractDisplay, messageDigest } = helpers
  if (!isAbsolute(config.evidenceDir ?? '')) throw new Error('An absolute evidenceDir is required for files mode')
  const evidenceDir = resolve(config.evidenceDir)
  const { finalAnswerTools: approved, retainByTool } = answerSettings(config)
  if (config.finalAnswerKeepLatest) throw new Error('File mode does not defer current results to later turns')
  const settingsFor = resolveSettings(config)
  const states = new WeakMap()
  let active = true
  const keyFor = session => {
    if (typeof session?.id !== 'string' || !session.id) throw new Error('A session is required')
    return hash(session.id)
  }
  const cardPath = (session, id) => {
    if (typeof id !== 'string' || !idPattern.test(id)) throw new Error('Saved output ID not found in this session')
    return join(evidenceDir, `${keyFor(session)}-${id}.json`)
  }
  const routesPath = session => join(evidenceDir, `${keyFor(session)}-observations`)
  const routePath = (session, seq) => join(routesPath(session), `${seq}.json`)
  const candidatePath = (session, key, value) => join(routesPath(session), `${key}-${hash(value)}`)
  const copyPath = (session, digest) => join(evidenceDir, `${keyFor(session)}-copy-${digest}.json`)
  const checkedDir = path => {
    if (realpathSync(path) !== path) throw new Error('Evidence directory must not contain symlinks')
    return path
  }
  function readBytes(path) {
    checkedDir(dirname(path))
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try { return readFileSync(fd) } finally { closeSync(fd) }
  }
  const readRecord = path => JSON.parse(readBytes(path).toString('utf8'))
  function load(session, id) {
    const record = readRecord(cardPath(session, id))
    if (record.sessionId !== session.id || record.id !== id) throw new Error('Invalid evidence')
    const results = record.version === 1 ? [{ ...record, part: 1 }] : record.version === 2 && record.results
    if (!Array.isArray(results) || !results.length || results.some((result, index) =>
      !isObservation(result?.seq) || !digestPattern.test(result.digest) || !isPart(result.part) || (index > 0 && result.part <= results[index - 1].part) ||
      (record.version === 2 && typeof result.source !== 'string') ||
      (result.messageDigest !== undefined && !digestPattern.test(result.messageDigest)) ||
      (result.copy !== undefined && (result.copy !== true || result.content !== undefined)) ||
      (result.content !== undefined && (!Array.isArray(result.content) || result.content.some(block =>
        block?.type !== 'text' || typeof block.text !== 'string'))))) throw new Error('Invalid evidence')
    return results
  }
  async function readPoint(session, seq) {
    try {
      const [event] = await session.readEvents(seq, seq + 1)
      if (event?.seq === seq && event.type === 'tool/result' && event.surfaceOp === 'append') {
        return { raw: event.data.message, projected: session.deriveEventMessage(event) }
      }
    } catch (error) {
      if (isAccessDenied(error)) throw error
    }
  }
  const matchesPoint = (original, digest) =>
    messageDigest(original?.raw) === digest && messageDigest(original?.projected) === digest
  function save(path, record) {
    const directory = dirname(path)
    let parent = directory
    while (true) {
      try { lstatSync(parent); break } catch (error) {
        if (error.code !== 'ENOENT') throw error
        const next = dirname(parent)
        if (next === parent) throw error
        parent = next
      }
    }
    checkedDir(parent)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    checkedDir(directory)
    const temporary = `${path}.${randomUUID()}.tmp`
    let fd
    try {
      fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      writeFileSync(fd, JSON.stringify(record))
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      renameSync(temporary, path)
    } finally {
      if (fd !== undefined) closeSync(fd)
      try { unlinkSync(temporary) } catch {}
    }
    // A prior failed save can leave directories present with unsynced parent entries.
    for (let path = directory; ; path = dirname(path)) {
      const dir = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      try { fsyncSync(dir) } finally { closeSync(dir) }
      if (dirname(path) === path) break
    }
  }
  function sourceName(call, part) {
    if (typeof call.readArguments === 'string') {
      try {
        const { file_path: path } = JSON.parse(call.readArguments)
        if (typeof path === 'string' && isAbsolute(path) && !path.includes('\0')) return path
      } catch {}
    }
    return `${call.name} #${part}`
  }
  function locator(id, { part, seq, source, digest }) {
    return { id, part, observation: seq, source, version: digest }
  }
  function indexObservation(session, route) {
    for (const key of ['source', 'version']) {
      save(join(candidatePath(session, key, route[key]), `${route.observation}.json`), route.observation)
    }
  }
  function matchesReceipt(session, receipt, observation, digest) {
    return receipt?.type === 'tool/result' && receipt.surfaceOp?.op === 'replace' &&
      receipt.surfaceOp.startSeq === observation && receipt.surfaceOp.endSeq === observation &&
      receipt.sourceEventSeqs?.length === 1 && receipt.sourceEventSeqs[0] === observation &&
      messageDigest(session.deriveEventMessage(receipt)) === digest
  }
  async function findRoutes(session, query) {
    const { observation, source, version, part } = query
    let observations = [observation]
    if (observation === undefined) {
      const key = source === undefined ? 'version' : 'source'
      try {
        observations = readdirSync(checkedDir(candidatePath(session, key, query[key])))
          .filter(name => /^\d+\.json$/.test(name)).map(name => Number.parseInt(name, 10)).sort((a, b) => a - b)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        return []
      }
    }
    const routes = []
    let unconfirmed = false
    for (const seq of observations) {
      let route
      try { route = readRecord(routePath(session, seq)) } catch (error) {
        if (error.code === 'ENOENT') continue
        throw error
      }
      if (route.sessionId !== session.id || route.observation !== seq || !idPattern.test(route.id) ||
        !isPart(route.part) || !digestPattern.test(route.version) || typeof route.source !== 'string') throw new Error('Invalid observation')
      if ((source === undefined || route.source === source) && (version === undefined || route.version === version) &&
        (part === undefined || route.part === part)) {
        const { sessionId, confirmed, replacementSeq, replacementDigest, ...candidate } = route
        if (confirmed !== true) {
          if (!isObservation(replacementSeq) || !digestPattern.test(replacementDigest)) throw new Error('Invalid observation receipt')
          const [receipt] = await session.readEvents(replacementSeq, replacementSeq + 1)
          if (receipt && (receipt.seq !== replacementSeq || !matchesReceipt(session, receipt, seq, replacementDigest))) continue
          if (!receipt || !await ctx.sessions.flush(session)) {
            unconfirmed = true
            continue
          }
        }
        routes.push(candidate)
      }
    }
    if (unconfirmed && routes.length) throw new Error('Cannot confirm all matching observations; narrow the lookup by observation or use a card ID and part')
    return routes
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
    if (settings.enabled && settings.autoStage) observeAnswer(state.turn, event, config, approved, ctx)
    if (event.type === 'turn/end' && state.turn?.id === event.data.turn) state.turn.ended = true
  })
  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    const session = agent?.session, state = session && states.get(session), pending = state?.turn
    const settings = settingsFor(session)
    if (!settings.enabled || !settings.autoStage || !pending || pending.id !== turn || !pending.reply || pending.ineligible || !pending.sources?.length) return
    const userSeq = state.userSeq, seq = session.seq, generation = session.surface.contentGeneration
    const current = () => active && states.get(session) === state && state.turn === pending && !pending.ended && !pending.ineligible && !signal?.aborted && !state.compacting && state.userSeq === userSeq && !agent.inbox?.nextStep?.length && !agent.inbox?.nextTurn?.length && settingsFor(session).enabled && settingsFor(session).autoStage && session.seq === seq && Number.isSafeInteger(generation) && session.surface.contentGeneration === generation
    const valid = () => current() && matchesSurface(session, pending.observed)
    try {
      if (!valid()) return
      const id = `cs-file-${randomUUID()}`
      const outputs = []
      for (const [index, call] of pending.sources.entries()) {
        const { event, name } = call
        const message = session.deriveEventMessage(event)
        if (!message || message.role !== 'tool' || !message.content?.length || message.content.some(block => block.type !== 'text')) return
        const keep = extractDisplay(event.seq, message.content, retainByTool.get(name) ?? [])
        if (!keep) return
        const part = index + 1
        const source = sourceName(call, part)
        const label = `
[Source ${JSON.stringify(source)}, observation ${event.seq}]`
        const text = shortenedOutput(message.content, keep, id, part, pending.sources.length) + label
        const replacement = { ...message, content: [{ type: 'text', text }] }
        const before = ctx.tokenMeter.estimateMessage(message)
        if (ctx.tokenMeter.estimateMessage(replacement) >= before) continue
        const displayDigest = messageDigest(message)
        const point = matchesPoint(await readPoint(session, event.seq), displayDigest)
        if (!current()) return
        const bytes = Buffer.from(JSON.stringify(message.content))
        const digest = hash(bytes)
        if (!point) {
          const path = copyPath(session, digest)
          try {
            if (!readBytes(path).equals(bytes)) throw new Error('Fallback copy differs')
          } catch (error) {
            if (error.code !== 'ENOENT') throw error
            save(path, message.content)
          }
        }
        const result = { part, source, seq: event.seq, digest, messageDigest: displayDigest, ...(point ? {} : { copy: true }) }
        outputs.push({ event, replacement, before, result, copyBytes: point ? undefined : bytes })
      }
      if (!outputs.length) return
      const results = outputs.map(output => output.result)
      save(cardPath(session, id), { version: 2, id, sessionId: session.id, results })
      const routes = outputs.map(({ result, replacement }, index) => ({ ...locator(id, result), sessionId: session.id,
        replacementSeq: seq + index * 2 + 1, replacementDigest: messageDigest(replacement),
      }))
      for (const route of routes) {
        indexObservation(session, route)
        save(routePath(session, route.observation), route)
      }
      await yieldToHost()
      if (!valid() || JSON.stringify(load(session, id)) !== JSON.stringify(results)) return
      for (const { result, copyBytes } of outputs) {
        // The host can deny access after the first read, even when we have an exact copy.
        const original = await readPoint(session, result.seq)
        if (!current()) return
        if (copyBytes ? !readBytes(copyPath(session, result.digest)).equals(copyBytes) : !matchesPoint(original, result.messageDigest)) return
      }
      if (!valid()) return
      const appended = session.append(outputs.flatMap(({ event, replacement, before }) => [
        ['compaction/prune', { shadowedRange: { start: event.seq, end: event.seq }, shadowedSeqs: [event.seq], shadowedTokenCount: before }],
        ['tool/result', { ...event.data, message: replacement }, replaceAt(event.seq)],
      ]))
      const surface = session.surface.nodes
      const verified = routes.filter((route, index) => {
        const result = Array.isArray(appended) ? appended[index * 2 + 1] : undefined
        return Number.isSafeInteger(result?.seq) && matchesReceipt(session, result, route.observation, route.replacementDigest) &&
          surface.includes(result.seq) && !surface.includes(route.observation) &&
          session.surface.contentGeneration !== generation
      })
      if (verified.length !== outputs.length) ctx.logger?.warn('Context staging could not verify replacement; evidence retained')
      if (!verified.length) return
      if (!await ctx.sessions.flush(session)) {
        ctx.logger?.warn('Context staging could not verify durable host submission; evidence retained')
        return
      }
      // A crash before confirmation leaves a route that can verify its exact host receipt on demand.
      for (const route of verified) {
        save(routePath(session, route.observation), { ...route, confirmed: true })
      }
    } catch (error) { ctx.logger?.warn('Context staging retained the original result or saved evidence', error) }
  })
  ctx.tools.register({
    name: 'context_staging_read',
    description: 'Recover only previously displayed content from one historical result by card ID and part, exact source name, displayed-content SHA-256, or historical observation number. Ambiguous lookups return candidate locators.',
    parameters: { type: 'object', additionalProperties: false, properties: {
      id: { type: 'string' }, part: { type: 'integer', minimum: 1 }, source: { type: 'string' },
      version: { type: 'string' }, observation: { type: 'integer', minimum: 0 },
    } },
    output: { schema: { type: 'array', items: { type: 'object', required: ['type', 'text'], properties: { type: { type: 'string', const: 'text' }, text: { type: 'string' } } } }, render: (_args, content) => content },
    async execute({ id, part, source, version, observation }, exec) {
      try {
        const session = exec.agent?.session
        if (!session) throw new Error('A session is required')
        if (part !== undefined && !isPart(part)) throw new Error('Unknown evidence part')
        if ((version !== undefined && (typeof version !== 'string' || !digestPattern.test(version))) ||
          (source !== undefined && (typeof source !== 'string' || !source)) ||
          (observation !== undefined && !isObservation(observation))) throw new Error('Invalid historical selector')
        let candidates, results
        if (id !== undefined) {
          if (source !== undefined || version !== undefined || observation !== undefined) throw new Error('Use a card ID or a historical selector')
          try { results = load(session, id) } catch (error) {
            if (isAccessDenied(error)) throw error
            throw new Error('Saved output ID not found in this session')
          }
          candidates = results.filter(result => part === undefined || result.part === part).map(result => locator(id, result))
          if (!candidates.length) throw new Error('Unknown evidence part')
        } else {
          if (source === undefined && version === undefined && observation === undefined) throw new Error('A card ID or historical selector is required')
          candidates = await findRoutes(session, { source, version, observation, part })
          if (!candidates.length) throw new Error('Historical observation not found in this session')
        }
        if (candidates.length > 1) return [{ type: 'text', text: JSON.stringify({ candidates }) }]
        const selected = candidates[0]
        results ??= load(session, selected.id)
        const result = results.find(result => result.part === selected.part)
        if (!result || result.seq !== selected.observation || result.digest !== selected.version || result.source !== selected.source) {
          throw new Error('Historical evidence is missing or unavailable')
        }
        const original = await readPoint(session, result.seq)
        const message = result.messageDigest
          ? [original?.projected, original?.raw].find(value => messageDigest(value) === result.messageDigest)
          : original?.projected
        let content = result.content ?? message?.content
        if (!content && result.copy) {
          try {
            const bytes = readBytes(copyPath(session, result.digest))
            if (hash(bytes) === result.digest) content = JSON.parse(bytes.toString('utf8'))
          } catch (error) {
            if (isAccessDenied(error)) throw error
          }
        }
        if (!Array.isArray(content) || hash(JSON.stringify(content)) !== result.digest) throw new Error('Historical evidence is missing or unavailable')
        return content
      } catch (error) {
        if (isAccessDenied(error)) throw new Error('Historical evidence access denied')
        throw error
      }
    },
  })
}
