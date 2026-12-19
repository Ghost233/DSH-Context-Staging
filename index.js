import { createHash } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { applyFiles } from './session-files.js'
import { bashNoticePattern, extractTrailingBashMarkers, resolveEpisodeSettings } from './episode-staging.js'
import { MAX_TIMER_DELAY_MS, createDelegateSources } from './delegate-read.js'
import { createDelegateReadTool } from './delegate-read-tool.js'
import { resolveJevSettings } from './delegate-jev.js'
import { resolveReviewSettings } from './delegate-review.js'

export const inject = ['sessions', 'tools', 'tokenMeter', 'fs', 'workingDirectory', 'llm']

const digest = text => createHash('sha256').update(text).digest('hex')
const messageDigest = message => digest(JSON.stringify(message ?? null))

const isSequence = seq => Number.isSafeInteger(seq) && seq >= 0
const isText = block => block.type === 'text'
const displayedLines = text => text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? ['']

function extractDisplay(sourceSeq, content, selections, toolName) {
  const blocks = new Map()
  function blockAt(index) {
    if (!blocks.has(index)) {
      const lines = displayedLines(content[index].text)
      blocks.set(index, { lines, ranges: [] })
    }
    return blocks.get(index)
  }
  for (const { block, startLine, endLine } of selections) {
    if (!isSequence(block) || !isText(content[block - 1] ?? {})) return
    const { lines, ranges } = blockAt(block - 1)
    if (startLine === undefined && endLine === undefined) ranges.push([1, lines.length])
    else if (isSequence(startLine) && startLine >= 1 && isSequence(endLine) && endLine >= startLine && endLine <= lines.length) {
      ranges.push([startLine, endLine])
    } else return
  }

  // Preserve notices as displayed text. A locator in a notice is never read.
  for (const [index, block] of content.entries()) {
    const checkBashTail = toolName === 'bash'
    if (!isText(block)) continue
    const hasHostNotice = /Output was truncated|Full formatted result stored at:|tool result middle pruned/.test(block.text)
    const hasBashTail = checkBashTail && extractTrailingBashMarkers(block.text).length > 0
    if (!hasHostNotice && !hasBashTail) continue
    const { lines, ranges } = blockAt(index)
    const spillNotice = hasHostNotice ? lines.findLastIndex(line =>
      /^\((?:(?:Omitted \d+ bytes\.|More bytes were omitted\.).*)? Full formatted result stored at: /.test(line)) : -1
    if (spillNotice >= 0) ranges.push([spillNotice + 1, lines.length])
    if (hasHostNotice) {
      for (const [offset, line] of lines.entries()) {
        if (/^(?:Program completed\. )?Output was truncated\b|^\[\.\.\. tool result middle pruned \.\.\.\]/.test(line) ||
          (offset < spillNotice && /^\[\.\.\.\][\r\n]*$/.test(line))) {
          ranges.push([offset + 1, offset + 1])
        }
      }
    }
    if (hasBashTail) {
      let seen = false
      let inspected = 0
      const tailStart = spillNotice >= 0 ? spillNotice - 1 : lines.length - 1
      for (let offset = tailStart; offset >= 0 && inspected < 12; offset--) {
        const trimmed = lines[offset].trim()
        if (!trimmed) { if (seen) break; continue }
        inspected++
        if (!bashNoticePattern.test(trimmed)) break
        seen = true
        ranges.push([offset + 1, offset + 1])
      }
    }
  }

  const version = digest(JSON.stringify(content))
  const excerpts = []
  for (const [index, { lines, ranges }] of [...blocks].sort(([a], [b]) => a - b)) {
    const merged = []
    for (const range of ranges.sort(([a], [b]) => a - b)) {
      const previous = merged.at(-1)
      if (previous && range[0] <= previous[1] + 1) previous[1] = Math.max(previous[1], range[1])
      else merged.push(range)
    }
    for (const [start, end] of merged) {
      excerpts.push({ type: 'text', text: `Session event ${sourceSeq}, displayed block ${index + 1}, lines ${start}–${end} of ${lines.length}; SHA-256 ${version}` })
      excerpts.push({ type: 'text', text: lines.slice(start - 1, end).join('') })
    }
  }
  return excerpts
}

function replaceAt(seq) {
  return { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] }
}

function surfacePosition(session, surface, seq) {
  // A node can have at most one later surface node per later log event.
  return surface.indexOf(seq, Math.max(0, surface.length - (session.seq - seq)))
}

export function matchesSurface(session, entries) {
  const surface = session.surface.nodes
  const first = entries[0].event
  // A replace node sits in its replaced ancestor's earlier surface slot, not near the append tail.
  const start = first.surfaceOp?.op === 'replace'
    ? surface.indexOf(first.seq)
    : surfacePosition(session, surface, first.seq)
  return start >= 0 && entries.every(({ event, displayDigest }, index) =>
    surface[start + index] === event.seq && messageDigest(session.deriveEventMessage(event)) === displayDigest)
}

function previewHead(first, keep, source, toolName) {
  // When a read result starts with dsh-tool-fs's exact XML envelope naming the
  // same source already appended as [Source "..."], skip the 3-line wrapper
  // (unless block 1 lines 1–3 overlap an explicit retain) and keep one bounded line.
  const retainsWrapper = keep.some((block, index) => index % 2 === 0 && /displayed block 1, lines [123]–/.test(block.text))
  if (!retainsWrapper && toolName === 'read' && typeof source === 'string' && source && !/[\r\n]/.test(source)) {
    const prefix = `<path>${source}</path>\n<type>file</type>\n<content>\n`
    if (first.startsWith(prefix)) {
      const body = first.slice(prefix.length)
      return displayedLines(body.slice(0, 120)).slice(0, 1).join('').replace(/[\uD800-\uDBFF]$/, '')
    }
  }
  return displayedLines(first.slice(0, 240)).slice(0, 4).join('').replace(/[\uD800-\uDBFF]$/, '')
}

// Keep each tool's own display next to its call. The full card and exact coordinates
// stay in storage for explicit reads and later merges.
function shortenedOutput(content, keep, id, part, total, source, toolName) {
  const head = previewHead(content[0].text, keep, source, toolName)
  const pieces = [head]
  for (let i = 0; i < keep.length; i += 2) {
    const text = keep[i + 1].text
    if (keep[i].text.includes('displayed block 1,') && head.includes(text)) continue
    if (keep[i].text.includes('displayed block 1, lines 1–') && text.startsWith(head)) pieces[0] = text
    else pieces.push(text)
  }
  return `${pieces.join('\n[...]\n')}\n[... omitted; context_staging_read ${id} ${part}/${total}]`
}

const defaults = { enabled: true, autoStage: true }

const retiredSettings = new Set([
  'autoRecall', 'recallTimeoutMs', 'recallMaxResults', 'recallTokenBudget', 'recallMinScore',
  'recallCooldownMs', 'recallFailureThreshold', 'recallSilent',
  'toolSet', 'searchPageSize', 'searchTokenBudget', 'embeddingBaseUrl', 'embeddingModel', 'embeddingTimeoutMs',
  'sqliteVecPath', 'backfillBatchSize', 'backfillConcurrency',
  'batchRatio', 'batchMinTokens', 'batchMaxTokens', 'nativePressureRatio',
]);

const delegateReadDefaults = {
  enabled: false,
  maxInputBytes: 131_072,
  maxOutputTokens: 2_048,
  timeoutMs: 900_000,
  reasoningEffort: 'low',
}

const delegateReadKeys = new Set(['enabled', 'provider', 'model', 'maxInputBytes', 'maxOutputTokens', 'timeoutMs', 'reasoningEffort', 'jev', 'review'])
const delegateReadLimits = ['maxInputBytes', 'maxOutputTokens', 'timeoutMs']

// Assisted reading is optional and global. A partial route is never repaired
// from another source: enabling it requires both provider and model.
export function resolveDelegateRead(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('delegateRead must be an object')
  }
  const unknown = Object.keys(value).find(key => !delegateReadKeys.has(key))
  if (unknown) throw new Error(`Unknown delegateRead setting: ${unknown}`)
  // jev and review are nested optional groups: each always resolves to complete
  // defaults so every consumer reads one shape, whether or not it was configured.
  const settings = { ...delegateReadDefaults, ...value, jev: resolveJevSettings(value.jev), review: resolveReviewSettings(value.review) }
  if (typeof settings.enabled !== 'boolean') throw new Error('delegateRead.enabled must be boolean')
  for (const key of ['provider', 'model']) {
    if (settings[key] !== undefined && (typeof settings[key] !== 'string' || !settings[key].trim())) {
      throw new Error(`delegateRead.${key} must be a non-empty string`)
    }
  }
  if ((settings.provider === undefined) !== (settings.model === undefined)) {
    throw new Error('delegateRead.provider and delegateRead.model must be set together')
  }
  if (settings.enabled && settings.provider === undefined) {
    throw new Error('delegateRead.provider and delegateRead.model are required when enabled')
  }
  for (const key of delegateReadLimits) {
    if (!Number.isSafeInteger(settings[key]) || settings[key] <= 0) {
      throw new Error(`delegateRead.${key} must be a positive integer`)
    }
  }
  if (settings.timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`delegateRead.timeoutMs must not exceed ${MAX_TIMER_DELAY_MS}`)
  }
  if (typeof settings.reasoningEffort !== 'string' || !settings.reasoningEffort.trim()) {
    throw new Error('delegateRead.reasoningEffort must be a non-empty string')
  }
  return settings
}

// The single switch every assisted-reading consumer reads (#129).
export function isDelegateReadEnabled(settings) {
  return settings?.delegateRead?.enabled === true
}

function compressionSettings(config) {
  return Object.fromEntries(Object.entries(config).filter(([key]) => Object.hasOwn(defaults, key)))
}

function validateSettings({ enabled, autoStage }) {
  if (typeof enabled !== 'boolean' || typeof autoStage !== 'boolean') {
    throw new Error('Context staging switches must be boolean')
  }
}

export function resolveSettings(config = {}) {
  const { workspaceOverrides = {} } = config
  const inherited = { ...defaults, ...compressionSettings(config), delegateRead: resolveDelegateRead(config.delegateRead) }
  validateSettings(inherited)
  if (!workspaceOverrides || typeof workspaceOverrides !== 'object' || Array.isArray(workspaceOverrides)) {
    throw new Error('Configure context staging workspaceOverrides as a map of absolute paths')
  }
  const workspaces = new Map()
  for (const [path, override] of Object.entries(workspaceOverrides)) {
    if (!override || typeof override !== 'object' || Array.isArray(override)) {
      throw new Error('Invalid context staging workspace override')
    }
    // Assisted reading is global in v1, so a workspace entry would silently
    // fail to turn it off (or on) and is rejected instead.
    if (Object.hasOwn(override, 'delegateRead')) {
      throw new Error('delegateRead applies globally and cannot be overridden per workspace')
    }
    if (Object.hasOwn(override, 'advancedTools')) {
      throw new Error('advancedTools applies globally and cannot be overridden per workspace')
    }
    if (Object.hasOwn(override, 'stageTiming') || Object.hasOwn(override, 'episode')) {
      throw new Error('stageTiming and episode apply globally and cannot be overridden per workspace')
    }
    if (!isAbsolute(path) || Object.keys(override).some(key => !Object.hasOwn(defaults, key) && !retiredSettings.has(key))) {
      throw new Error('Invalid context staging workspace override')
    }
    const settings = { ...inherited, ...compressionSettings(override) }
    validateSettings(settings)
    workspaces.set(path, settings)
  }
  return session => workspaces.get(session?.header?.cwd) ?? inherited
}

// Only explicitly designated tools. Observe the current turn in order, never scan history.
function observeAnswer(turn, event, config, finalAnswerTools, ctx, ordinaryFailure = false, episodeMode = (config.stageTiming ?? 'episode') === 'episode') {
  if (!turn || turn.ended || turn.ineligible || !finalAnswerTools.size ||
    (config.finalAnswerKeepFirst && turn.id === 1)) return
  const { type, data, surfaceOp } = event
  const reject = reason => {
    turn.ineligible = true
    ctx.logger?.debug?.(`Context staging kept the original answer evidence: ${reason}`)
    turn.calls = turn.sources = turn.reply = undefined
  }
  if (type === 'compaction/start') {
    if (episodeMode) return
    return reject('interrupted or native compaction')
  }
  if (type === 'agent/inbox/spliced' && turn.calls) return reject('interrupted or native compaction')
  if (type === 'tool/ptc-dispatch' && turn.calls) {
    const root = turn.calls.get(data.rootCallId)
    const call = turn.calls.get(data.parentCallId)
    if (!root?.ptc) return
    if (root !== call || root.dispatch || data.isError !== false || data.error || !finalAnswerTools.has(data.name)) root.unverified = true
    else root.dispatch = { name: data.name, subCallId: data.subCallId }
    return
  }
  if (!surfaceOp) return
  // A host replacement can shadow one result without invalidating its siblings.
  if (surfaceOp.op === 'replace') return
  if (!turn.calls && type !== 'assistant/message') return
  const { message, interrupted, step } = data
  if (surfaceOp !== 'append' || interrupted || ((data.error || message?.isError) && !(type === 'tool/result' && ordinaryFailure)) || data.turn !== turn.id || turn.reply) {
    if (episodeMode && type === 'tool/result' && surfaceOp === 'append' && !turn.reply) {
      if (data.turn === turn.id) {
        const id = message?.source?.callId
        if (typeof id === 'string') turn.calls?.delete(id)
      }
      ctx.logger?.debug?.('Context staging isolated a failed or mismatched tool result in episode mode')
      return
    }
    return reject('interrupted, failed or unowned event')
  }
  if (type === 'assistant/message') {
    if (episodeMode && turn.calls?.size && Number.isSafeInteger(step)) {
      for (const [pendingId, pendingCall] of turn.calls.entries()) {
        if (Number.isSafeInteger(pendingCall.step) && pendingCall.step < step) turn.calls.delete(pendingId)
      }
    }
    if (message?.role !== 'assistant' || turn.calls?.size) return reject('assistant message or call ownership cannot be verified')
    const blocks = message.content.filter(block => block.type !== 'reasoning')
    const finish = data.stream?.at(-1)?.chunk
    if (turn.sources?.length && blocks.length === 1 && isText(blocks[0]) && blocks[0].text.trim() &&
      finish?.type === 'finish' && finish.reason?.kind === 'stop') {
      turn.reply = event
    } else {
      const calls = blocks.filter(block => block.type === 'tool-call')
      if (!calls.length || blocks.some(block => block.type !== 'tool-call' && !isText(block)) ||
        (!config.finalAnswerBatch && (turn.calls || calls.length !== 1))) return reject('unsupported assistant content or call group')
      turn.calls = new Map()
      for (const block of calls) {
        const ptc = config.finalAnswerBatch && block.name === 'run_code'
        if (typeof block.id !== 'string' || turn.calls.has(block.id)) return reject('unsupported or duplicate call')
        turn.calls.set(block.id, { name: block.name, step, ptc, owner: event,
          readArguments: block.name === 'read' ? block.arguments : undefined,
          ...(episodeMode ? { batchId: event.seq } : {}) })
      }
    }
  } else if (type === 'tool/result') {
    const id = message.source?.callId
    const call = turn.calls.get(id)
    if (!call || step !== call.step || message.role !== 'tool') {
      if (episodeMode) { if (typeof id === 'string') turn.calls?.delete(id); return }
      return reject('result ownership cannot be verified')
    }
    if (message.isError) {
      if (!ordinaryFailure || message.isError !== true || call.ptc || !Array.isArray(message.content) || !message.content.length || !message.content.every(isText)) {
        if (episodeMode) { turn.calls.delete(id); return }
        return reject('failed result cannot be verified')
      }
      turn.calls.delete(id)
      return
    }
    turn.calls.delete(id)
    const bound = call.ptcDisplay && call.ptcDisplay === digest(JSON.stringify(message.content))
    const name = call.ptc && (call.unverified || !bound) ? undefined : call.dispatch?.name ?? call.name
    if (!finalAnswerTools.has(name) || !message.content.length || !message.content.every(isText)) {
      ctx.logger?.debug?.('Context staging kept an unverified or ineligible tool result')
      return
    }
    turn.sources ??= []
    turn.sources.push({ event, name, owner: call.owner, readArguments: call.readArguments, displayDigest: messageDigest(message),
      ...(episodeMode ? { step: call.step, batchId: call.batchId } : {}) })
  } else return reject('unexpected surface event')
}

function answerSettings(config) {
  const names = config.finalAnswerTools ?? []
  if (!Array.isArray(names) || names.some(name => typeof name !== 'string' || !name.trim() ||
    name !== name.trim() || /[\r\n]/.test(name) || name === 'run_code' || name.startsWith('context_staging_'))) {
    throw new Error('Specify exact native source tool names for finalAnswerTools')
  }
  const finalAnswerTools = new Set(names)
  const retention = config.finalAnswerRetain ?? {}
  if (typeof retention !== 'object' || Array.isArray(retention)) throw new Error('finalAnswerRetain must map tools to ranges')
  const retainByTool = new Map(Object.entries(retention))
  for (const key of ['finalAnswerBatch', 'finalAnswerKeepFirst', 'finalAnswerKeepLatest', 'advancedTools']) {
    if (config[key] !== undefined && typeof config[key] !== 'boolean') throw new Error(`${key} must be boolean`)
  }
  for (const [name, selections] of retainByTool) {
    if (!finalAnswerTools.has(name) || !Array.isArray(selections) || selections.some(s => !s ||
      Object.keys(s).some(k => !['block', 'startLine', 'endLine'].includes(k)) || !isSequence(s.block) || s.block < 1 ||
      ((s.startLine !== undefined || s.endLine !== undefined) &&
        (!isSequence(s.startLine) || s.startLine < 1 || !isSequence(s.endLine) || s.endLine < s.startLine)))) {
      throw new Error('finalAnswerRetain requires approved tool names and valid displayed ranges')
    }
  }
  const stageTiming = config.stageTiming === undefined ? 'episode' : config.stageTiming
  if (stageTiming !== 'turn-end' && stageTiming !== 'episode') {
    throw new Error("stageTiming must be 'turn-end' or 'episode'")
  }
  const episode = resolveEpisodeSettings(config.episode)
  return { finalAnswerTools, retainByTool, advancedTools: config.advancedTools === true, stageTiming, episode }
}

// The file evidence directory is the only storage location. A legacy
// snapshotPath is accepted but never read, created, migrated, or cleaned.
export function resolveEvidenceDir(config = {}) {
  const configured = config.evidenceDir
  if (configured !== undefined) {
    if (typeof configured !== 'string' || !isAbsolute(configured)) {
      throw new Error('An absolute evidenceDir is required for files mode')
    }
    return resolve(configured)
  }
  let home = process.env.DSH_HOME
  if (!home?.trim()) home = join(homedir(), '.dsh')
  else if (home === '~' || home.startsWith('~/') || home.startsWith('~\\')) home = join(homedir(), home.slice(2))
  return resolve(home, 'storages', 'context-staging', 'evidence')
}

function settingsView(ctx, config, canSave) {
  const registry = ctx.get?.('workspaceRegistry')
  const workspaces = new Map((registry?.list?.() ?? []).map(({ path, title }) => [path, { path, title, overrides: {} }]))
  for (const [path, overrides] of Object.entries(config.workspaceOverrides ?? {})) {
    workspaces.set(path, { path, title: workspaces.get(path)?.title ?? path, overrides: compressionSettings(overrides) })
  }
  const global = {
    ...Object.fromEntries(Object.entries(defaults).map(([key, value]) => [key, config[key] ?? value])),
    delegateRead: resolveDelegateRead(config.delegateRead),
  }
  return { global, workspaces: [...workspaces.values()], canSave }
}

function updateSettings(current, { workspace, values }) {
  const next = { ...current }
  if (workspace === undefined) Object.assign(next, values)
  else {
    const overrides = { ...current.workspaceOverrides?.[workspace] }
    for (const [key, value] of Object.entries(values)) {
      if (value === null) delete overrides[key]
      else overrides[key] = value
    }
    next.workspaceOverrides = { ...current.workspaceOverrides, [workspace]: overrides }
    if (!Object.keys(overrides).length) delete next.workspaceOverrides[workspace]
  }
  resolveSettings(next)
  return next
}

async function readSettingsBody(req) {
  let raw = ''
  for await (const chunk of req) {
    raw += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    if (raw.length > 65_536) throw new Error('Storage settings request is too large')
  }
  if (!raw) return {}
  const value = JSON.parse(raw)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Storage settings body must be an object')
  return value
}

function registerSettings(ctx, config) {
  ctx.inject?.(['webServer'], child => child.effect(() => {
    const unregister = child.webServer.register({
      kind: 'exact', path: '/api/context-staging/settings', auth: 'required',
      async handler(req, res) {
        const reply = (status, body) => {
          res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(body))
        }
        const editor = ctx.get?.('configEditor')
        const entry = ctx.fiber?.entry
        const canSave = Boolean(entry && typeof editor?.edit === 'function')
        if (req.method === 'GET') return reply(200, settingsView(ctx, config, canSave))
        if (req.method !== 'PUT') return reply(405, { error: 'method' })
        if (!canSave) return reply(503, { error: 'settings-unavailable' })
        let patch
        try {
          patch = await readSettingsBody(req)
          const { workspace, values } = patch
          if (Object.keys(patch).some(key => key !== 'values' && key !== 'workspace') ||
            !values || typeof values !== 'object' || Array.isArray(values) || !Object.keys(values).length ||
            (workspace !== undefined && (typeof workspace !== 'string' || !isAbsolute(workspace)))) {
            return reply(400, { error: 'settings-invalid' })
          }
          for (const [key, value] of Object.entries(values)) {
            if (key === 'delegateRead') {
              if (workspace !== undefined) return reply(400, { error: 'settings-invalid' })
              try { resolveDelegateRead(value) } catch { return reply(400, { error: 'settings-invalid' }) }
              continue
            }
            const defaultValue = Object.hasOwn(defaults, key) ? defaults[key] : undefined
            if (defaultValue === undefined || (typeof value !== typeof defaultValue && !(workspace !== undefined && value === null))) {
              return reply(400, { error: 'settings-invalid' })
            }
          }
          updateSettings(config, patch)
        } catch { return reply(400, { error: 'settings-invalid' }) }
        try {
          await editor.edit(entry, current => updateSettings(current, patch))
          return reply(200, { saved: true })
        } catch (error) {
          ctx.logger?.warn('Context staging settings could not be saved', error)
          return reply(409, { error: 'settings-rejected' })
        }
      },
    })
    return unregister
  }))
}

export function apply(ctx, config = {}) {
  // Saved history is resolved by session-files.js; delegate-read.js only consumes
  // the registered resolver, so card, copy and digest checks stay in one place.
  const delegateSources = createDelegateSources()
  applyFiles(ctx, { ...config, evidenceDir: resolveEvidenceDir(config) }, {
    resolveSettings, answerSettings, observeAnswer, matchesSurface, replaceAt,
    shortenedOutput, extractDisplay, messageDigest,
    registerDelegateHistoryResolver: resolver => delegateSources.registerHistoryResolver(resolver),
  })
  // Assisted reading is global and optional: no registration, guidance or
  // message is added unless it is enabled. The effect owns the disposer, so a
  // config reload that disables it or a plugin unload unregisters the tool.
  const delegateSettings = resolveDelegateRead(config.delegateRead)
  if (delegateSettings.enabled) {
    ctx.effect(() => ctx.tools.register(createDelegateReadTool({ ctx, sources: delegateSources, settings: delegateSettings })))
  }
  registerSettings(ctx, config)
}
