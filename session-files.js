import { createHash, randomUUID } from 'node:crypto'
import { constants, closeSync, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync, realpathSync, renameSync, unlinkSync, lstatSync, readdirSync, watch } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { localCheckDay, scheduleDailyCheck } from './session-daily-check.js'
import {
  alignPageEnd, bashNoticePattern, buildC2Digest, buildCompactionCardIndex, buildTurnFoldManifest,
  diffTimelineDone, diffTodoCompleted, estimateThresholdTokens,
  extractEditedPaths, extractSshCommand, isBashVerificationSuccess, isSubstantialSummary,
  isWrapperTool, isWriteTool, parseReadTarget, rangesSupersede, resolveEpisodeSettings, resolveHostCompactionPolicy,
  selectEntriesToSeal, selectTurnFoldSpan, sliceSafe,
} from './episode-staging.js'

const hash = value => createHash('sha256').update(value).digest('hex')
const digestPattern = /^[a-f0-9]{64}$/
const isObservation = value => Number.isSafeInteger(value) && value >= 0
const isPart = value => Number.isSafeInteger(value) && value > 0
const isSafeAbsolutePath = value => typeof value === 'string' && isAbsolute(value) && !value.includes('\0')
const isAccessDenied = error => error?.code === 'EACCES' || error?.code === 'EPERM'
const idPattern = /^cs-file-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const activeSubmissions = new Set()
const historyEntryText = 'Session history is available. Use context_staging_browse with no arguments to open the directory.'
const isHistoryEntry = message => message?.role === 'user' && message.source?.kind === 'context-staging' &&
  message.source.entry === 'history' && message.content?.some(block => block.type === 'text' && block.text === historyEntryText)
const isRequirement = message => message?.role === 'user' && (message.source === undefined || message.source?.kind === 'user')
const maxPageBytes = 8192
const maxRenderedPageChars = 8192
// Matches @deepseek-ai/dsh-mcp-client publicToolName (`mcp__<serverName>__<rawName>`).
const mcpToolPattern = /^mcp__[A-Za-z0-9_-]{1,32}__[A-Za-z0-9_-]+$/
const maxMergeConclusionBytes = 512
const minStageSavedBytes = 512
const contentTextBytes = content => content.reduce((sum, block) => sum + (typeof block?.text === 'string' ? Buffer.byteLength(block.text) : 0), 0)
const renderedChars = content => content.reduce((sum, block) => sum + (block?.type === 'text' && typeof block.text === 'string' ? Array.from(block.text).length : 0), 0)
const validMergeConclusion = value => typeof value === 'string' && Boolean(value.trim()) &&
  Buffer.byteLength(JSON.stringify(value)) <= maxMergeConclusionBytes
const ptcTruncation = 'Program completed. Output was truncated; read current state for missing information without repeating completed actions.'
const spillGap = '\n\n[...]\n\n'
const readToolName = 'context_staging_read'
const browseToolName = 'context_staging_browse'
const phaseToolName = 'context_staging_phase'
const selectionFields = ['block', 'startLine', 'endLine', 'startColumn', 'endColumn', 'maxBytes']
const asText = text => [{ type: 'text', text }]
const pageOutput = page => asText(JSON.stringify(page))
const capacityNotice = () => pageOutput({ status: 'insufficient_capacity', delivery: 'none',
  hint: 'Retry separately when the context has room, or narrow the request.' })

function ptcDisplayMatches(original, blocks) {
  if (JSON.stringify(original) === JSON.stringify(blocks)) return true
  if (blocks.length !== 1 || blocks[0].type !== 'text') return false
  const text = original.map(block => block.text).join('')
  const [preview, head, tail, omitted] = blocks[0].text.match(/^([\s\S]*?)\n\n\[\.\.\.\]\n\n([\s\S]*?)\n\n\(Omitted (\d+) bytes\. Full formatted result stored at: [^\r\n]+\)$/) ?? []
  return Boolean(preview && text.startsWith(head) && text.endsWith(tail) &&
    Buffer.byteLength(text) - Buffer.byteLength(head) - Buffer.byteLength(tail) === Number(omitted))
}

function pauseBinding(turn, keepReads = true) {
  turn.registrationCall = undefined
  turn.selection = undefined
  turn.conclusion = undefined
  if (keepReads) turn.keepReads = true
}

function validateSelection(selection = {}) {
  if (!selection || typeof selection !== 'object' || Array.isArray(selection) ||
      Object.entries(selection).some(([key, value]) => !selectionFields.includes(key) || !isPart(value)) ||
      (selection.maxBytes ?? maxPageBytes) > maxPageBytes) throw new Error('Invalid display selection')
  const { block, startLine, endLine, startColumn, endColumn } = selection
  if ((startLine !== undefined || endLine !== undefined || startColumn !== undefined || endColumn !== undefined) &&
      (block === undefined || startLine === undefined || endLine === undefined || startLine > endLine)) {
    throw new Error('Display range requires a block and ordered start and end lines')
  }
  // Canonical field order keeps continuation arguments stable after JSON replay.
  return Object.fromEntries(selectionFields.filter(key => selection[key] !== undefined).map(key => [key, selection[key]]))
}

export function displayLines(text) {
  const lines = []
  let start = 0
  for (const match of text.matchAll(/\r\n|\r|\n/g)) {
    const next = match.index + match[0].length
    lines.push({ start, end: match.index, next })
    start = next
  }
  lines.push({ start, end: text.length, next: text.length })
  return lines
}

function columnOffset(text, line, column) {
  let offset = line.start, remaining = column - 1
  while (remaining > 0 && offset < line.end) {
    offset += text.codePointAt(offset) > 0xffff ? 2 : 1
    remaining--
  }
  if (remaining) throw new Error('Display column is out of range')
  return offset
}

function displayPosition(text, lines, offset) {
  const index = lines.findLastIndex(line => line.start <= offset)
  let column = 1
  for (const character of text.slice(lines[index].start, offset)) column++
  return { line: index + 1, column }
}

function pageEnd(text, start, end, maxBytes) {
  let offset = start, bytes = 0
  while (offset < end) {
    const point = text.codePointAt(offset)
    const crlf = point === 13 && text.charCodeAt(offset + 1) === 10
    const width = crlf || point > 0xffff ? 2 : 1
    bytes += Buffer.byteLength(text.slice(offset, offset + width))
    if (bytes > maxBytes) break
    offset += width
  }
  return offset
}

function implicitLineBlock(selection) {
  return selection?.block === undefined && selection?.startLine !== undefined && selection?.endLine !== undefined
}

function requestedRange(args) {
  return args?.cursor !== undefined || args?.selection?.block !== undefined || implicitLineBlock(args?.selection)
}

function recordContinuation(paging, next) {
  const delivered = paging.delivered ??= new Map()
  const serialized = JSON.stringify(next)
  const previous = delivered.get(next.cursor)
  // The cursor signs the location and range, while retain is carried separately.
  delivered.set(next.cursor, previous === undefined || JSON.stringify(previous) === serialized ? next : null)
  delivered.set(serialized, next)
}

function boundedInterval(args) {
  if (typeof args?.id !== 'string' || !isPart(args.part) || args.cursor !== undefined ||
      [args.source, args.version, args.observation].some(value => value !== undefined)) return
  const selection = validateSelection(args.selection)
  const { block, startLine, endLine, startColumn = 1, endColumn, maxBytes = maxPageBytes } = selection
  if (block === undefined || startLine === undefined || startLine !== endLine || endColumn === undefined) return
  const columns = endColumn - startColumn
  // A full interval is known to fit the page byte limit even with four-byte code points.
  if (columns < 0 || columns * 4 > maxBytes) return
  return { id: args.id, part: args.part, selection, columns,
    start: { line: startLine, column: startColumn }, end: { line: endLine, column: endColumn } }
}

function readBatch({ turn, step, message }) {
  if (!message.content.some(call => call.type === 'tool-call' && call.name === readToolName)) return
  const pending = new Map()
  for (const call of message.content) {
    if (call.type !== 'tool-call') continue
    const sibling = { read: call.name === readToolName, browse: call.name === browseToolName, weight: 1 }
    if (sibling.read) {
      try {
        const args = JSON.parse(call.arguments)
        sibling.weight = requestedRange(args) ? 2 : 1
        sibling.interval = boundedInterval(args)
      } catch { /* Invalid arguments cannot supply a reliable interval. */ }
    } else if (sibling.browse) {
      sibling.browseBounded = false
      try {
        const args = JSON.parse(call.arguments)
        const parent = args?.parent
        const boundedParent = parent === undefined || parent === 'root' || parent === 'tasks' ||
          parent === 'versions' || parent === 'recent' ||
          (typeof parent === 'string' && (parent.startsWith('tasks/') || parent.startsWith('versions/')))
        if (args && typeof args === 'object' && !Array.isArray(args) && boundedParent) {
          sibling.browseBounded = true
          sibling.browseLimit = args.limit === undefined ? 10 : isPart(args.limit) && args.limit <= 20 ? args.limit : 20
        }
      } catch { /* Unparseable browse args cannot be safely bounded. */ }
    }
    pending.set(call.id, sibling)
  }
  return { turn, step, pending, deferredTokens: 0 }
}

function toolMessage(callId, content) {
  return { role: 'tool', content, source: { callId }, isError: false }
}

function promptTokens(tokenMeter, prompt) {
  // Attachments can require adapter-specific pricing once admitted to the surface.
  if (!prompt.content.every(block => block.type === 'text')) return NaN
  const tokens = tokenMeter.estimateMessage(prompt)
  return isObservation(tokens) ? tokens : NaN
}

function worstCaseBrowsePage(limit) {
  const count = Math.min(20, Math.max(1, limit))
  const entries = Array.from({ length: count }, (_, i) => {
    const hex = i.toString(16).padStart(2, '0')
    const id = `cs-file-a1b2c3d4-e5f6-4789-9abc-def0123456${hex}`
    const version = `${hex}9f3c7e1a5b8d2f4e6a0c9b7d5f3e1a8c6b4d2f0e9a7c5b3d1f8e6a4c2b0d${hex}`
    const source = `/workspace/deep/nested/service-${hex}/module-${i}/logs/runtime-instance-${hex}/application-events-${hex}-archive.log`.padEnd(280, `_${hex}a9`)
    return {
      kind: 'observation', id, part: 1, observation: 10000 + i, source,
      sourceKind: 'tool-result-meta', version, versionKind: 'display-digest',
      range: { displayBlocks: 1 }, status: 'readable', gaps: ['source_extent_unknown'],
    }
  })
  return JSON.stringify({
    snapshot: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    parent: 'recent', entries, missingRecords: 0,
    next: { snapshot: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', parent: 'recent', cursor: '20.fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210' },
  })
}

function readAllowance(exec, batch, tokenMeter, explicit, knownLocator) {
  const { agent, callId, parent } = exec
  const { session } = agent
  // A PTC program can aggregate or duplicate inner return values arbitrarily.
  if (parent || (callId !== undefined && !batch?.pending.get(callId)?.read)) return
  try {
    const route = session.requestContext?.()
    const header = session.requestHeader?.()
    const selected = agent.model?.current?.()
    const reserved = header?.config?.maxTokens
    if (!isPart(route?.contextWindow) || !isPart(reserved) ||
        route.provider !== header.config.provider || route.model !== header.config.model ||
        (selected && (selected.provider !== route.provider || selected.model !== route.model))) return
    // Give explicitly selected ranges more of the remaining space. Unused space
    // stays available to later reads once the host settles the current result.
    const weight = explicit ? 2 : 1
    let reservedForPeers = 0, totalWeight = weight
    const bounded = []
    for (const [id, sibling] of batch?.pending ?? []) {
      if (id === callId) continue
      // The host commits native serial results before starting the next call.
      // Until a foreign result settles, its model-visible size has no safe bound here.
      if (!sibling.read) {
        if (!sibling.browse || !sibling.browseBounded) return
        const bound = tokenMeter.estimateMessage(toolMessage(id, asText(worstCaseBrowsePage(sibling.browseLimit ?? 20))))
        if (!isObservation(bound)) return
        reservedForPeers += bound
        continue
      }
      const notice = tokenMeter.estimateMessage(toolMessage(id, capacityNotice()))
      if (!isObservation(notice)) return
      reservedForPeers += notice
      totalWeight += sibling.weight
      const interval = sibling.interval
      const origin = interval && knownLocator?.(interval)
      if (origin) {
        // Price the actual response shape with worst-case JSON escaping per code point.
        const page = displayOutput(origin, interval.selection, {
          block: interval.selection.block, start: interval.start, end: interval.end, text: '\0'.repeat(interval.columns),
        }, null)
        const estimate = tokenMeter.estimateMessage(toolMessage(id, page))
        if (isObservation(estimate)) bounded.push({ weight: sibling.weight, extra: Math.max(0, estimate - notice) })
      }
    }
    const used = tokenMeter.measure?.(session, header)?.totalTokens
    const deferred = batch?.deferredTokens ?? 0
    if (!isObservation(used) || !isObservation(deferred)) return
    let queued = 0
    for (const prompt of agent.inbox?.nextStep ?? []) queued += promptTokens(tokenMeter, prompt)
    if (!isObservation(queued)) return
    const notice = tokenMeter.estimateMessage(toolMessage(callId ?? readToolName, capacityNotice()))
    if (!isObservation(notice)) return
    let remaining = route.contextWindow - reserved - used - deferred - queued - reservedForPeers - notice
    if (remaining <= 0) return remaining + notice
    // If a short interval costs less than its share, reserve only what it can use.
    for (const peer of bounded.sort((a, b) => a.extra / a.weight - b.extra / b.weight)) {
      if (peer.extra / peer.weight > remaining / totalWeight) break
      remaining -= peer.extra
      totalWeight -= peer.weight
    }
    return notice + Math.floor(remaining * (weight / totalWeight))
  } catch { /* Missing reliable measurements leave only the capacity notice. */ }
}

function displayOutput(selected, selection, piece, next) {
  return pageOutput({ origin: { ...selected, sourceCoordinates: 'unknown' }, requested: selection, pieces: [piece],
    unread: { next }, sourceCoverage: 'unknown', delivery: 'prepared' })
}

function displayPage(sessionKey, selected, content, selection, cursor, fits, { pageBytes, retain } = {}) {
  const first = selection.block ?? 1
  const last = selection.block ?? content.length
  const checkpoint = (block, offset) => `${block}.${offset}.${hash(JSON.stringify([sessionKey, selected, selection, block, offset]))}`
  const [block, offset] = cursor === undefined ? [first, undefined] : cursor.split('.', 2).map(Number)
  if (!isPart(block) || block < first || block > last || block > content.length) throw new Error('Display block is out of range')
  const text = content[block - 1].text
  const lines = displayLines(text)
  const from = lines[(selection.startLine ?? 1) - 1]
  const to = lines[(selection.endLine ?? lines.length) - 1]
  if (!from || !to) throw new Error('Display line is out of range')
  const start = columnOffset(text, from, selection.startColumn ?? 1)
  const end = selection.endColumn === undefined ? to.next : columnOffset(text, to, selection.endColumn)
  if (end < start) throw new Error('Display columns are out of order')
  if (cursor !== undefined && (!isObservation(offset) || offset < start || offset > end || cursor !== checkpoint(block, offset))) {
    throw new Error('Display continuation does not match this observation and range')
  }
  const begin = offset ?? start
  const fromPosition = displayPosition(text, lines, begin)
  const cap = pageBytes ?? selection.maxBytes ?? maxPageBytes
  if (cap <= 0) return
  const build = (bytes, align) => {
    const rawStop = pageEnd(text, begin, end, bytes)
    const stop = align && pageBytes === undefined && Buffer.byteLength(text.slice(begin, rawStop)) > 512
      ? alignPageEnd(text, begin, rawStop, end) : rawStop
    if (stop === begin && begin < end) return
    const next = stop < end ? checkpoint(block, stop) : block < last ? checkpoint(block + 1, 0) : null
    return displayOutput(selected, selection, {
      block, start: fromPosition, end: displayPosition(text, lines, stop), text: text.slice(begin, stop),
    }, next && { id: selected.id, part: selected.part, selection, cursor: next, ...(retain ? { retain: true } : {}) })
  }
  const full = build(cap, true)
  if (!full) return
  if (fits(full)) return full
  if (pageBytes !== undefined || begin === end) return
  let low = 1, high = cap - 1, best, bestMid
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const reply = build(mid, false)
    if (reply && fits(reply)) { best = reply; bestMid = mid; low = mid + 1 }
    else if (!reply) low = mid + 1
    else high = mid - 1
  }
  if (bestMid !== undefined) {
    const aligned = build(bestMid, true)
    if (aligned && fits(aligned)) return aligned
  }
  return best
}

export function applyFiles(ctx, config, helpers, deletionEvidence) {
  const { resolveSettings, answerSettings, observeAnswer, matchesSurface, replaceAt, shortenedOutput, extractDisplay, messageDigest } = helpers
  if (!isAbsolute(config.evidenceDir ?? '')) throw new Error('An absolute evidenceDir is required for files mode')
  const evidenceDir = resolve(config.evidenceDir)
  const { finalAnswerTools: approved, retainByTool, advancedTools = false, stageTiming = 'episode', episode: configuredEpisode } = answerSettings(config)
  const episode = configuredEpisode ?? resolveEpisodeSettings()
  const episodeMode = stageTiming === 'episode'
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
  const submissionPath = (session, id, attempt) => join(routesPath(session), `${id}-submit-${attempt}.json`)
  const candidatePath = (session, key, value) => join(routesPath(session), `${key}-${hash(value)}`)
  const snapshotPath = (session, id) => join(routesPath(session), `directory-${id}.json`)
  const copyPath = (session, digest) => join(evidenceDir, `${keyFor(session)}-copy-${digest}.json`)
  const retirementPath = session => join(routesPath(session), 'completed-readbacks.json')
  const turnFoldPath = session => join(routesPath(session), 'completed-turn-fold.json')
  const conclusionPath = (session, seq) => join(routesPath(session), `conclusion-${seq}.json`)
  const conclusionId = (session, seq) => `conclusion-${seq}-${keyFor(session)}`
  const mergeIdPattern = /^merge-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  const mergePath = (session, id) => join(routesPath(session), `${id}.json`)
  const checkedDir = path => {
    if (realpathSync(path) !== path) throw new Error('Evidence directory must not contain symlinks')
    return path
  }
  const usageBySession = new Map()
  const sequenceFile = /^(0|[1-9]\d*)\.json$/
  const indexDirectory = /^(source|version)-[a-f0-9]{64}$/
  const dailyCheckFile = /^daily-check-\d{4}-\d{2}-\d{2}$/
  let usageWatcher, evidenceIdentity, usageIdle

  function fileStat(path) {
    try { return lstatSync(path, { bigint: true }) } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }

  function directoryStat(path) {
    const info = fileStat(path)
    if (!info) return
    if (!info.isDirectory()) throw new Error('Invalid storage directory')
    checkedDir(path)
    return info
  }
  const directoryRevision = info => info && `${info.dev}:${info.ino}:${info.ctimeNs}:${info.mtimeNs}`
  const directoryIdentity = info => info && `${info.dev}:${info.ino}`
  const fileRevision = info => info && `${info.dev}:${info.ino}:${info.size}:${info.ctimeNs}:${info.mtimeNs}`
  const ownsUsageInode = (names, nlink) => BigInt(names) === nlink

  function usageEntry(key, path) {
    const [base, name, index, extra] = path.split(sep)
    if (base === `${key}-observations`) {
      if (name === undefined) return 'directory'
      if (indexDirectory.test(name)) {
        if (index === undefined) return 'directory'
        if (extra === undefined && sequenceFile.test(index)) return 'file'
      }
      if (index !== undefined) return
      if (sequenceFile.test(name) || /^conclusion-(0|[1-9]\d*)\.json$/.test(name) ||
          /^directory-[a-f0-9]{64}\.json$/.test(name) || name === 'completed-readbacks.json' ||
          name === 'completed-turn-fold.json' ||
          (name.endsWith('.json') && mergeIdPattern.test(name.slice(0, -5)))) return 'file'
      const submission = /^(cs-file-[a-f0-9-]+)-submit-(0|[1-9]\d*)\.json$/.exec(name)
      if (submission && idPattern.test(submission[1])) return 'file'
    } else if (name === undefined && base.startsWith(`${key}-`) && base.endsWith('.json')) {
      const id = base.slice(key.length + 1, -5)
      if (idPattern.test(id) || dailyCheckFile.test(id) || (id.startsWith('copy-') && digestPattern.test(id.slice(5)))) return 'file'
    }
  }

  function stopUsageTracking() {
    clearTimeout(usageIdle)
    usageWatcher?.close()
    usageWatcher = undefined
    evidenceIdentity = undefined
    usageBySession.clear()
  }

  function markUsageChange(path) {
    if (!path) { usageBySession.clear(); return }
    const key = path.slice(0, 64)
    const usage = usageBySession.get(key)
    if (!usage || !usageEntry(key, path)) return
    usage.changed.add(path)
    // A watcher backlog is reconciled in one pass on the next request.
    if (usage.changed.size > 512) usageBySession.delete(key)
  }

  function refreshUsageFile(usage, path) {
    const fullPath = join(evidenceDir, path)
    const previous = usage.files.get(path)
    const file = directoryStat(dirname(fullPath)) && fileStat(fullPath)
    const identity = file?.isFile() ? `${file.dev}:${file.ino}` : undefined
    const contribution = group => group && ownsUsageInode(group.paths.size, group.nlink) ? group.size : 0n
    if (previous !== undefined && previous !== identity) {
      const group = usage.inodes.get(previous)
      usage.bytes -= contribution(group)
      group.paths.delete(path)
      usage.files.delete(path)
      if (group.paths.size) {
        // The surviving name determines the inode's live size and link count.
        group.nlink = 0n
        const remaining = group.paths.values().next().value
        refreshUsageFile(usage, remaining)
      } else usage.inodes.delete(previous)
    }
    if (identity !== undefined) {
      const group = usage.inodes.get(identity) ?? { paths: new Set(), nlink: file.nlink, size: file.size }
      usage.bytes -= contribution(group)
      group.paths.add(path)
      group.nlink = file.nlink
      group.size = file.size
      usage.inodes.set(identity, group)
      usage.files.set(path, identity)
      usage.bytes += contribution(group)
    }
  }

  function refreshUsageDirectory(key, usage, path) {
    const directory = join(evidenceDir, path)
    const before = directoryStat(directory)
    const names = before ? new Set(readdirSync(directory)) : new Set()
    if (path) {
      const prefix = path + sep
      for (const file of usage.files.keys()) {
        if (file.startsWith(prefix) && !names.has(file.slice(prefix.length).split(sep, 1)[0])) refreshUsageFile(usage, file)
      }
    }
    for (const name of names) {
      const entry = path ? join(path, name) : name
      const kind = usageEntry(key, entry)
      if (kind === 'directory') refreshUsageDirectory(key, usage, entry)
      if (kind === 'file') refreshUsageFile(usage, entry)
    }
    const after = directoryStat(directory)
    if (directoryRevision(before) !== directoryRevision(after)) {
      throw new Error('Storage directory changed while measuring')
    }
  }

  function refreshUsageRoot(key, usage, before) {
    const entries = new Set(readdirSync(evidenceDir).filter(path => usageEntry(key, path)))
    const changed = new Set(usage.rootEntries)
    for (const path of entries) {
      if (changed.has(path)) changed.delete(path)
      else changed.add(path)
    }
    for (const path of changed) {
      if (usageEntry(key, path) === 'directory') refreshUsageDirectory(key, usage, path)
      else refreshUsageFile(usage, path)
    }
    const revision = directoryRevision(before)
    if (revision !== directoryRevision(directoryStat(evidenceDir))) throw new Error('Storage root changed while measuring')
    usage.rootEntries = entries
    usage.rootRevision = revision
  }

  function sessionStorageBytes(session, reconcile) {
    const key = keyFor(session)
    try {
      const info = directoryStat(evidenceDir)
      if (!info) { stopUsageTracking(); return null }
      const identity = `${info.dev}:${info.ino}`
      if (evidenceIdentity !== identity) {
        stopUsageTracking()
        try {
          const watcher = watch(evidenceDir, { recursive: true, persistent: false }, (_event, path) => {
            if (usageWatcher === watcher) markUsageChange(path)
          })
          watcher.on('error', () => { if (usageWatcher === watcher) stopUsageTracking() })
          usageWatcher = watcher
          evidenceIdentity = identity
        } catch { /* Reconcile directly on platforms where watching this storage is unavailable. */ }
      }
      let usage = !reconcile && usageWatcher && usageBySession.get(key)
      if (!usage) {
        usage = { files: new Map(), inodes: new Map(), changed: new Set(), bytes: 0n }
      }
      // Reconcile name additions/removals even when the OS coalesces individual events.
      if (usage.rootRevision !== directoryRevision(info)) refreshUsageRoot(key, usage, info)
      for (const path of usage.changed) {
        const kind = usageEntry(key, path)
        if (kind === 'directory') refreshUsageDirectory(key, usage, path)
        if (kind === 'file') refreshUsageFile(usage, path)
      }
      usage.changed.clear()
      if (usageWatcher) {
        clearTimeout(usageIdle)
        usageIdle = setTimeout(stopUsageTracking, 30_000)
        usageIdle.unref()
        usageBySession.delete(key)
        usageBySession.set(key, usage)
        if (usageBySession.size > 16) usageBySession.delete(usageBySession.keys().next().value)
      }
      return usage.bytes <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(usage.bytes) : null
    } catch {
      usageBySession.delete(key)
      return null
    }
  }

  function storageDetail(session, saved) {
    const unknownCurrent = () => ({ bytes: null, conclusionBytes: null, snapshotBytes: null, copyBytes: null, metadataBytes: null })
    const unknown = () => ({ totalBytes: null, unarchivedBytes: null, archivedBytes: null, unclassifiedBytes: null, current: unknownCurrent(), complete: false })
    try {
      const root = directoryStat(evidenceDir)
      if (!root) return unknown()
      const currentKey = saved ? keyFor(session) : undefined
      const groups = new Map()
      const visit = (key, path) => {
        const kind = usageEntry(key, path)
        if (kind === 'directory') {
          const before = directoryStat(join(evidenceDir, path))
          if (!before) return
          for (const name of readdirSync(join(evidenceDir, path))) visit(key, join(path, name))
          if (directoryRevision(before) !== directoryRevision(directoryStat(join(evidenceDir, path)))) throw new Error('Storage changed')
        } else if (kind === 'file') {
          const info = fileStat(join(evidenceDir, path))
          if (!info?.isFile()) return
          const inode = `${info.dev}:${info.ino}`
          const group = groups.get(inode) ?? { size: info.size, nlink: info.nlink, paths: [] }
          if (group.size !== info.size || group.nlink !== info.nlink) throw new Error('Storage changed')
          group.paths.push({ key, path, mode: info.mode })
          groups.set(inode, group)
        }
      }
      for (const name of readdirSync(evidenceDir)) {
        const key = name.slice(0, 64)
        if (digestPattern.test(key) && usageEntry(key, name)) visit(key, name)
      }
      if (directoryRevision(root) !== directoryRevision(directoryStat(evidenceDir))) throw new Error('Storage changed')
      const states = new Map()
      const archivedIds = archiveSet()
      if (archivedIds) {
        if (saved) states.set(currentKey, 'unarchived')
        try {
          const workspaces = ctx.get?.('workspaceRegistry')?.list()
          if (!Array.isArray(workspaces)) throw new Error('Registry unavailable')
          const members = []
          for (const workspace of workspaces) {
            if (!Array.isArray(workspace.sessionIds)) throw new Error('Registry unavailable')
            for (const id of workspace.sessionIds) { if (typeof id !== 'string' || !id) throw new Error('Invalid session'); members.push(id) }
          }
          for (const id of members) states.set(hash(id), 'unarchived')
        } catch { /* Keep independently confirmed archive and current-session facts. */ }
        for (const id of archivedIds) states.set(hash(id), 'archived')
      }
      const totals = { totalBytes: 0n, unarchivedBytes: 0n, archivedBytes: 0n, unclassifiedBytes: 0n }
      const current = { bytes: 0n, conclusionBytes: 0n, snapshotBytes: 0n, copyBytes: 0n, metadataBytes: 0n }
      let currentAmbiguous = false
      let currentOwnershipAmbiguous = false, hasUnclassified = false, hasUnverifiedLinks = false
      const fallbackDigests = new Set()
      for (const group of groups.values()) for (const { key, path } of group.paths) {
        if (key !== currentKey || !path.startsWith(`${key}-cs-file-`)) continue
        try {
          const card = readRecord(join(evidenceDir, path))
          if (card.sessionId !== session.id || !Array.isArray(card.results)) throw new Error('Invalid card')
          for (const result of card.results) if (result.copy === true && digestPattern.test(result.digest)) fallbackDigests.add(result.digest)
        } catch { currentAmbiguous = true }
      }
      for (const group of groups.values()) {
        if (!ownsUsageInode(group.paths.length, group.nlink)) {
          // A name outside the scanned plugin files may belong to other storage.
          hasUnverifiedLinks = true
          continue
        }
        totals.totalBytes += group.size
        const statuses = new Set(group.paths.map(({ key }) => states.get(key) ?? 'unclassified'))
        const status = statuses.size === 1 ? [...statuses][0] : 'unclassified'
        if (status === 'unclassified') hasUnclassified = true
        totals[`${status}Bytes`] += group.size
        const own = group.paths.filter(({ key }) => key === currentKey)
        if (!own.length) continue
        if (own.length !== group.paths.length) { currentOwnershipAmbiguous = true; continue }
        current.bytes += group.size
        const categories = new Set(own.map(({ path, mode }) => {
          const name = path.split(sep).at(-1)
          if (/^(conclusion-|merge-)/.test(name)) return 'conclusionBytes'
          if (name.startsWith(`${currentKey}-copy-`)) {
            const digest = name.slice(currentKey.length + 6, -5)
            return fallbackDigests.has(digest) || (mode & 0o222n) !== 0n ? 'snapshotBytes' : 'copyBytes'
          }
          return 'metadataBytes'
        }))
        if (categories.size === 1) current[[...categories][0]] += group.size
        else currentAmbiguous = true
      }
      const number = value => value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null
      const result = Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, number(value)]))
      if (!archivedIds) result.archivedBytes = result.unarchivedBytes = null
      result.current = saved ? Object.fromEntries(Object.entries(current).map(([key, value]) =>
        [key, currentOwnershipAmbiguous || (key !== 'bytes' && currentAmbiguous) ? null : number(value)])) : unknownCurrent()
      result.complete = !hasUnclassified && !hasUnverifiedLinks && Object.values(result).every(value => value !== null) && Object.values(result.current).every(value => value !== null)
      return result
    } catch { return unknown() }
  }

  ctx.inject?.(['webServer'], child => child.effect(() => {
    const unregister = child.webServer.register({
      kind: 'exact', path: '/api/context-staging/session-storage', auth: 'required',
      async handler(req, res) {
        const reply = (status, body) => {
          res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(body))
        }
        if (req.method !== 'GET') return reply(405, { error: 'method' })
        const params = new URL(req.url, 'http://localhost').searchParams
        const ids = params.getAll('sessionId')
        const refresh = params.getAll('refresh')
        const detail = params.getAll('detail')
        if (ids.length !== 1 || !ids[0] || refresh.length > 1 || (refresh.length && refresh[0] !== '1') ||
            detail.length > 1 || (detail.length && detail[0] !== '1') ||
            params.size !== ids.length + refresh.length + detail.length) return reply(400, { error: 'session' })
        const id = ids[0]
        try {
          const live = ctx.sessions.get(id)
          const saved = live?.id === id || await ctx.get?.('sessionPersistence')?.stat?.(id)
          return reply(200, detail.length ? storageDetail({ id }, Boolean(saved)) : { bytes: saved ? sessionStorageBytes({ id }, refresh.length === 1) : null })
        } catch { return reply(200, detail.length ? storageDetail({ id }, false) : { bytes: null }) }
      },
    })
    return () => { stopUsageTracking(); unregister() }
  }))
  ctx.inject?.(['webServer'], child => child.effect(() => child.webServer.register({
    kind: 'exact', path: '/api/context-staging/stats', auth: 'required',
    handler(req, res) {
      const reply = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(body))
      }
      if (req.method !== 'GET') return reply(405, { error: 'method' })
      const ids = new URL(req.url, 'http://localhost').searchParams.getAll('sessionId')
      if (ids.length !== 1 || !ids[0]) return reply(400, { error: 'session' })
      const session = ctx.sessions.get(ids[0])
      return reply(200, { stats: session ? statsSnapshot(session) : null })
    },
  })))

  function webCards(session) {
    const directory = captureDirectory(session)
    const groups = new Map()
    for (const route of directory.records) {
      const group = groups.get(route.id) ?? []
      group.push(route)
      groups.set(route.id, group)
    }
    const cards = []
    for (const [id, routes] of groups) {
      let results, episodeMeta
      try { ({ results, episode: episodeMeta } = loadCard(session, id)) } catch { continue }
      const entries = results.map(result => ({ seq: result.seq, type: 'tool/result' })).sort((a, b) => a.seq - b.seq)
      cards.push({ id, kind: entries.length > 1 ? 'phase' : 'output',
        title: typeof episodeMeta?.label === 'string' ? episodeMeta.label : null, task: null,
        conclusion: typeof episodeMeta?.reason === 'string' ? episodeMeta.reason : null,
        carry: [], children: [], entries, ranges: entries.map(({ seq }) => ({ startSeq: seq, endSeq: seq })),
        benefit: null, childCount: 0, status: results.every(result => routes.some(route => route.confirmed && route.observation === result.seq && route.part === result.part && route.version === result.digest)) ? 'committed' : 'unknown' })
    }
    for (const card of [...directory.conclusions, ...(directory.merges ?? [])]) {
      const observations = [...new Set((card.citations ?? []).map(item => item?.observation).filter(isObservation))]
      const entries = observations.sort((a, b) => a - b).map(seq => ({ seq, type: 'tool/result' }))
      const children = card.kind === 'merge' ? card.children : []
      cards.push({ id: card.id, kind: card.kind === 'merge' ? 'parent' : 'phase', title: null, task: null,
        conclusion: typeof card.conclusion === 'string' ? card.conclusion : null, carry: card.openItems ?? [], children, entries,
        ranges: entries.map(({ seq }) => ({ startSeq: seq, endSeq: seq })), benefit: null, childCount: children.length, status: 'committed' })
    }
    return cards.sort((a, b) => (a.ranges[0]?.startSeq ?? 0) - (b.ranges[0]?.startSeq ?? 0) || a.id.localeCompare(b.id))
  }

  ctx.inject?.(['webServer'], child => child.effect(() => child.webServer.register({
    kind: 'exact', path: '/api/context-staging/cards', auth: 'required',
    handler(req, res) {
      const reply = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(body))
      }
      if (req.method !== 'GET') return reply(405, { error: 'method' })
      const params = new URL(req.url, 'http://localhost').searchParams
      const ids = params.getAll('sessionId')
      if (ids.length !== 1 || !ids[0] || params.size !== 1) return reply(400, { error: 'session' })
      try { return reply(200, { cards: webCards({ id: ids[0] }) }) }
      catch (error) { ctx.logger?.warn('Context staging card request failed', error); return reply(500, { error: 'cards' }) }
    },
  })))

  ctx.inject?.(['webServer'], child => child.effect(() => child.webServer.register({
    kind: 'exact', path: '/api/context-staging/evidence', auth: 'required',
    async handler(req, res) {
      const reply = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(body))
      }
      if (req.method !== 'GET') return reply(405, { error: 'method' })
      const params = new URL(req.url, 'http://localhost').searchParams
      const allowed = ['sessionId', 'id', 'sourceSeq', 'block', 'startLine', 'lines']
      if ([...params.keys()].some(key => !allowed.includes(key)) || allowed.some(key => params.getAll(key).length > 1) ||
          !params.get('sessionId') || !params.get('id')) return reply(400, { error: 'request' })
      function integer(name, fallback, min, max = Number.MAX_SAFE_INTEGER) {
        const raw = params.get(name)
        if (raw === null) return fallback
        if (!/^(?:0|[1-9]\d*)$/.test(raw)) return NaN
        const value = Number(raw)
        return Number.isSafeInteger(value) && value >= min && value <= max ? value : NaN
      }
      const requestedSource = integer('sourceSeq', undefined, 0)
      const blockNumber = integer('block', 1, 1), startLine = integer('startLine', 1, 1), lineCount = integer('lines', 80, 1, 200)
      if ([requestedSource, blockNumber, startLine, lineCount].some(Number.isNaN)) return reply(400, { error: 'request' })
      const id = params.get('id'), sessionId = params.get('sessionId')
      const live = ctx.sessions.get(sessionId)
      const session = live?.id === sessionId ? live : { id: sessionId }
      let citation
      if (!idPattern.test(id)) {
        try {
          if (mergeIdPattern.test(id)) { loadMerge(session, id); return reply(404, { error: 'no-evidence' }) }
          if (id.startsWith('conclusion-')) {
            const card = loadConclusion(session, id)
            citation = requestedSource === undefined ? card.citations?.[0] : card.citations?.find(item => item.observation === requestedSource)
            if (!citation) return reply(404, { error: 'source-missing' })
          }
        } catch {}
        if (!citation) return reply(404, { error: 'card-missing' })
      }
      let results
      try { results = load(session, citation?.id ?? id) } catch (error) {
        return reply(error.code === 'ENOENT' && !citation ? 404 : 410, { error: error.code === 'ENOENT' && !citation ? 'card-missing' : 'snapshot-missing' })
      }
      const result = citation ? results.find(item => item.seq === citation.observation && item.part === citation.part && item.digest === citation.version)
        : requestedSource === undefined ? results[0] : results.find(item => item.seq === requestedSource)
      if (!result) return reply(citation ? 410 : 404, { error: citation ? 'snapshot-missing' : 'source-missing' })
      let display
      try {
        if (!live && !await ctx.get?.('sessionPersistence')?.stat?.(sessionId)) return reply(410, { error: 'reference-unavailable' })
        display = await verifiedDisplay(session, result)
      } catch (error) {
        if (isAccessDenied(error)) return reply(410, { error: 'reference-unavailable' })
        return reply(410, { error: result.copy || result.content ? 'snapshot-missing' : 'reference-unavailable' })
      }
      const { content: blocks, origin } = display
      if (blockNumber > blocks.length) return reply(400, { error: 'block' })
      const block = blocks[blockNumber - 1]
      const lines = block.text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? ['']
      if (startLine > lines.length) return reply(400, { error: 'range', totalLines: lines.length })
      const endLine = Math.min(lines.length, startLine + lineCount - 1)
      const notice = /Full (?:formatted |sorted |grep )?result stored at: .*Use read with offset\/limit, or grep this path to search within it\./
      return reply(200, { cardId: id, sourceSeq: result.seq, sourceType: 'tool/result',
        origin, block: blockNumber,
        totalBlocks: blocks.length, blockType: block.type, startLine, endLine, totalLines: lines.length,
        text: lines.slice(startLine - 1, endLine).join(''), hasUnverifiedNotice: blocks.some(item => notice.test(item.text)) })
    },
  })))

  function readBytes(path, readOnly = false) {
    checkedDir(dirname(path))
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = fstatSync(fd)
      if (!info.isFile()) throw new Error('Evidence must be a regular file')
      if (readOnly && (info.mode & 0o222)) return
      return readFileSync(fd)
    } finally { closeSync(fd) }
  }
  const readRecord = path => JSON.parse(readBytes(path).toString('utf8'))

  function dailyOwners() {
    const groups = new Map()
    const emptyTree = (key, path) => {
      if (usageEntry(key, path) !== 'directory') return false
      const directory = join(evidenceDir, path)
      const before = directoryStat(directory)
      if (!before) return false
      const empty = readdirSync(directory).every(name => emptyTree(key, join(path, name)))
      return empty && directoryRevision(before) === directoryRevision(directoryStat(directory))
    }
    for (const name of readdirSync(evidenceDir)) {
      const key = name.slice(0, 64)
      if (!digestPattern.test(key) || !usageEntry(key, name) || dailyCheckFile.test(name.slice(65, -5))) continue
      const names = groups.get(key) ?? []
      names.push(name)
      groups.set(key, names)
    }
    for (const [key, names] of groups) {
      if (names.length !== 1 || names[0] !== `${key}-observations`) continue
      try { if (emptyTree(key, names[0])) groups.delete(key) } catch { /* Unknown directories remain candidates. */ }
    }
    return groups
  }

  function readOwner(path) {
      try {
        const file = join(evidenceDir, path)
        checkedDir(dirname(file))
        const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        let id
        try {
          if (!fstatSync(fd).isFile()) return
          // New records and older cards put identity in the header. Do not load the body.
          const header = Buffer.alloc(1024)
          const bytes = readSync(fd, header)
          const text = header.toString('utf8', 0, bytes)
          const match = /^\{(?:"version":[12],"id":"cs-file-[a-f0-9-]+",)?"sessionId":("(?:[^"\\]|\\.)*")[,}]/.exec(text) ??
            /^\{"id":"cs-file-[a-f0-9-]+","part":\d+,"observation":\d+,"source":"(?:[^"\\]|\\.)*","version":"(?:[^"\\]|\\.)*","sessionId":("(?:[^"\\]|\\.)*")[,}]/.exec(text)
          if (match) id = JSON.parse(match[1])
        } finally { closeSync(fd) }
        if (typeof id === 'string' && id) return id
      } catch { /* Damaged or unavailable ownership metadata is inconclusive. */ }
  }
  function ownerId(key, names) {
    for (const name of names) {
      if (idPattern.test(name.slice(65, -5))) {
        const id = readOwner(name)
        if (id && hash(id) === key) return { id, path: name }
      }
    }
    const observations = `${key}-observations`
    if (!names.includes(observations)) return
    try {
      const directory = join(evidenceDir, observations)
      if (!directoryStat(directory)) return
      for (const name of readdirSync(directory)) {
        const path = join(observations, name)
        if (usageEntry(key, path) !== 'file' || name.includes('-submit-')) continue
        const id = readOwner(path)
        if (id && hash(id) === key) return { id, path }
      }
    } catch { /* Do not derive an ID from the directory name. */ }
  }

  function archiveSet() {
    try {
      const ids = ctx.get?.('workspaceRegistry')?.archivedSessionIds
      if (Array.isArray(ids) && ids.every(id => typeof id === 'string' && id)) return new Set(ids)
    } catch { /* The archive state can be temporarily unavailable. */ }
  }

  async function observeSession(persistence, sessionId, signal) {
    if (!sessionId) return { status: 'uncertain', reason: 'owner_unknown' }
    try {
      const snapshot = await persistence.stat(sessionId, { signal })
      if (snapshot === undefined) return { status: 'uncertain', reason: 'not_found' }
      if (snapshot?.header?.id !== sessionId) return { status: 'uncertain', reason: 'invalid_header' }
      return { status: ctx.sessions.get(sessionId)?.id === sessionId ? 'active' : 'released' }
    } catch { return { status: 'uncertain', reason: 'host_unavailable' } }
  }

  // The internal adapter is mounted only by fixtures. Production has no authoritative release proof.
  // An adapter must hold an exclusive storage lease through every revalidation and unlink.
  function captureReleaseTargets(key, names, owner) {
    const files = []
    const parents = new Map()
    const visit = path => {
      const kind = usageEntry(key, path)
      const full = join(evidenceDir, path)
      const info = fileStat(full)
      if (kind === 'directory' && info?.isDirectory()) {
        checkedDir(full)
        parents.set(path, directoryRevision(info))
        for (const name of readdirSync(full)) visit(join(path, name))
        if (parents.get(path) !== directoryRevision(directoryStat(full))) throw new Error('storage_changed')
      } else if (kind === 'file' && info?.isFile() && info.nlink === 1n) {
        const parts = path.split(sep)
        const hasOwner = idPattern.test(path.slice(65, -5)) ||
          (parts.length === 2 && parts[0] === `${key}-observations` && !parts[1].includes('-submit-'))
        if (hasOwner && readOwner(path) !== owner.id) throw new Error('owner_unknown_or_mismatch')
        files.push({ path, revision: fileRevision(info) })
      } else throw new Error('unverified_entry')
    }
    for (const name of names) visit(name)
    const anchor = files.find(file => file.path === owner.path)
    if (!anchor) throw new Error('owner_anchor_missing')
    files.splice(files.indexOf(anchor), 1)
    files.push(anchor)
    const rootNames = new Set(readdirSync(evidenceDir).filter(name => name.startsWith(`${key}-`) && !dailyCheckFile.test(name.slice(65, -5))))
    if (rootNames.size !== names.length || names.some(name => !rootNames.has(name))) throw new Error('unverified_entry')
    return { files, parents, rootNames }
  }

  const notFound = observation => observation.status === 'uncertain' && observation.reason === 'not_found'

  async function releaseEvidence(key, sessionId, current, targets, persistence, signal, evidence, verify) {
    let bytes = 0
    try {
      if (!current()) return { status: 'retained', reason: 'storage_changed', bytes: 0 }
      return (await deletionEvidence.withReleaseLease(sessionId, evidence, async valid => {
        if (typeof valid !== 'function' || valid() !== true) return { status: 'retained', reason: 'lease_unavailable', bytes }
        if (!targets) return { status: 'retained', reason: 'unverified_entry', bytes }
        const { files, parents } = targets
        let first = true
        for (const file of files) {
          const verified = await verify()
          const host = await observeSession(persistence, sessionId, signal)
          const archived = archiveSet()
          if (!current() || valid() !== true || !archived || archived.has(sessionId) || ctx.sessions.get(sessionId) ||
              !notFound(host) || !verified) {
            return { status: 'retained', reason: 'revalidation_failed', bytes }
          }
          const currentNames = readdirSync(evidenceDir).filter(name => name.startsWith(`${key}-`) && !dailyCheckFile.test(name.slice(65, -5)))
          if (currentNames.length !== targets.rootNames.size || currentNames.some(name => !targets.rootNames.has(name))) return { status: 'retained', reason: 'storage_changed', bytes }
          for (const [path, revision] of parents) {
            if (directoryRevision(directoryStat(join(evidenceDir, path))) !== revision) return { status: 'retained', reason: 'storage_changed', bytes }
          }
          if (first) {
            for (const target of files) {
              const item = fileStat(join(evidenceDir, target.path))
              if (!item?.isFile() || item.nlink !== 1n || fileRevision(item) !== target.revision) return { status: 'retained', reason: 'file_changed', bytes }
            }
            first = false
          }
          const info = fileStat(join(evidenceDir, file.path))
          if (!info?.isFile() || info.nlink !== 1n || fileRevision(info) !== file.revision) {
            return { status: 'retained', reason: 'file_changed', bytes }
          }
          if (!current() || valid() !== true) return { status: 'retained', reason: 'lease_unavailable', bytes }
          try { unlinkSync(join(evidenceDir, file.path)) } catch { return { status: 'retained', reason: 'unlink_failed', bytes } }
          bytes += Number(info.size)
          markUsageChange(file.path)
          if (!file.path.includes(sep)) targets.rootNames.delete(file.path)
          const parent = relative(evidenceDir, dirname(join(evidenceDir, file.path)))
          if (parents.has(parent)) parents.set(parent, directoryRevision(directoryStat(join(evidenceDir, parent))))
        }
        return { status: 'released', bytes }
      })) ?? { status: 'retained', reason: 'lease_unavailable', bytes }
    } catch { return { status: 'retained', reason: 'verification_failed', bytes } }
  }

  async function releaseWithReceipt(key, sessionId, checkedAt, current, targets, observation, persistence, signal) {
    if (!deletionEvidence?.receipt || !sessionId) return
    try {
      if (!notFound(observation)) return { status: 'retained', reason: 'host_contradiction', bytes: 0 }
      const receipt = await deletionEvidence.receipt(sessionId)
      if (!receipt) return
      if (receipt.sessionId !== sessionId || typeof receipt.scope !== 'string' || !receipt.scope ||
          !Number.isFinite(Date.parse(receipt.deletedAt)) || Date.parse(receipt.deletedAt) >= Date.parse(checkedAt)) {
        return { status: 'retained', reason: 'invalid_receipt', bytes: 0 }
      }
      return releaseEvidence(key, sessionId, current, targets, persistence, signal, receipt, async () => {
        const proof = await deletionEvidence.revalidate(sessionId, receipt)
        return proof?.scope === receipt.scope && proof.deleted === true && proof.healthy === true &&
          proof.inUse === false && proof.archived === false && proof.restoring === false
      })
    } catch { return { status: 'retained', reason: 'verification_failed', bytes: 0 } }
  }

  // Internal only. The scope identifies a healthy backend incarnation across mounts.
  // It must change when a store is swapped or recovers from an unobserved outage.
  async function absentScope(sessionId, signal) {
    try {
      const proof = await deletionEvidence.absence(sessionId, signal)
      if (proof?.sessionId === sessionId && typeof proof.scope === 'string' && proof.scope &&
          proof.healthy === true && proof.recordAbsent === true && proof.carrierAbsent === true &&
          proof.inUse === false && proof.archived === false && proof.restoring === false) return proof.scope
    } catch { /* Inaccessible or inconsistent storage cannot establish absence. */ }
  }

  async function confirmAbsence(item, previousDay, identity, day, current, persistence, signal) {
    const { key, sessionId, startedAt, observedAt, scope, targets } = item
    const fileIdentity = hash(targets.files.map(({ path, revision }) => `${path}\0${revision}`).sort().join('\0'))
    const timestamp = value => {
      const millis = typeof value === 'string' ? Date.parse(value) : NaN
      return Number.isFinite(millis) && new Date(millis).toISOString() === value ? millis : NaN
    }
    function readAbsence(date) {
      if (!date) return
      try {
        const record = readOptional(join(evidenceDir, `${key}-daily-check-${date}.json`))
        if (record?.sessionId !== sessionId || !notFound(record) || record.archived !== false || record.release !== undefined) return
        const proof = record.absence
        if (proof?.identity !== identity || proof.scope !== scope || proof.fileIdentity !== fileIdentity) return
        const checked = timestamp(record.checkedAt)
        const observed = timestamp(proof.observedAt)
        if (checked <= observed && localCheckDay(new Date(checked)) === date && localCheckDay(new Date(observed)) === date) return proof
      } catch { /* An unreadable result cannot establish an earlier observation. */ }
    }
    const earlier = readAbsence(previousDay)
    const first = timestamp(earlier?.firstAt)
    const last = timestamp(earlier?.observedAt)
    // A short interval can carry a timestamp forward. Confirm its original audit record as well.
    const origin = first < last ? readAbsence(localCheckDay(new Date(first))) : earlier
    const continued = first <= last && last < startedAt && origin?.firstAt === earlier?.firstAt && origin?.observedAt === earlier?.firstAt
    if (!continued || startedAt - first < 24 * 60 * 60 * 1000) {
      return { absence: { scope, identity, fileIdentity, firstAt: continued ? earlier.firstAt : observedAt, observedAt } }
    }
    return { release: await releaseEvidence(key, sessionId, () => current() && localCheckDay(new Date()) === day,
      targets, persistence, signal, { sessionId, scope }, async () => await absentScope(sessionId, signal) === scope) }
  }

  async function checkSessions(persistence, { day, checkedAt, signal }) {
    // The Web profile initializes its archive registry asynchronously. Headless has no registry.
    await ctx.get?.('loader')?.await?.()
    if (signal.aborted) return
    const identity = directoryIdentity(directoryStat(evidenceDir))
    if (!identity) return
    const current = () => !signal.aborted && directoryIdentity(directoryStat(evidenceDir)) === identity
    const owners = [...dailyOwners()]
    if (!owners.length || !current()) return
    const claims = join(evidenceDir, `.daily-check-${day}`)
    claimDirectory(claims)
    checkedDir(claims)
    syncDirectory(evidenceDir)
    const checkAbsence = typeof deletionEvidence?.absence === 'function'
    // The slow path needs the whole round before any owner can qualify.
    if (checkAbsence && !claimDirectory(join(claims, 'absence'))) return
    if (checkAbsence) syncDirectory(claims)
    const previousDay = checkAbsence && readdirSync(evidenceDir).filter(name => /^\.daily-check-\d{4}-\d{2}-\d{2}$/.test(name))
      .map(name => name.slice(-10)).filter(date => date < day).sort().at(-1)
    const samples = []
    const saveCheck = ({ path, sessionId, archived, observation }, result) =>
      save(path, { checkedAt, sessionId, archived, ...observation, ...result }, { exclusive: true })
    const batchSize = 8
    for (let offset = 0; offset < owners.length; offset += batchSize) {
      if (!current()) return
      const archived = archiveSet()
      await Promise.all(owners.slice(offset, offset + batchSize).map(async ([key, names]) => {
        const path = join(evidenceDir, `${key}-daily-check-${day}.json`)
        const claim = join(claims, key)
        if (fileStat(path) || fileStat(claim)) return
        const owner = ownerId(key, names)
        const sessionId = owner?.id
        if (!current() || !claimDirectory(claim)) return
        // A durable claim with no result is interrupted and provides no absence evidence.
        syncDirectory(claims)
        let targets
        if (deletionEvidence && sessionId) { try { targets = captureReleaseTargets(key, names, owner) } catch { /* Retain unverifiable files. */ } }
        const started = checkAbsence && new Date()
        const observation = await observeSession(persistence, sessionId, signal)
        if (!current()) return
        const release = await releaseWithReceipt(key, sessionId, checkedAt, current, targets, observation, persistence, signal)
        if (!current()) return
        const item = { key, path, sessionId, archived: sessionId && archived ? archived.has(sessionId) : null, observation, targets, started, release }
        if (checkAbsence) samples.push(item)
        if (!checkAbsence || release) saveCheck(item, release && { release })
      }))
      await yieldToHost()
    }
    if (!checkAbsence) return
    // More than one uncertain lookup in the same round can indicate a storage-wide fault.
    const uncertain = samples.filter(item => item.observation.status === 'uncertain' && item.release?.status !== 'released')
    const single = samples.length === owners.length && uncertain.length === 1 ? uncertain[0] : undefined
    for (const item of samples) {
      if (!current()) return
      if (item.release) continue
      const { sessionId, targets, observation, started } = item
      let result
      if (item === single && targets && notFound(observation) && item.archived === false &&
          archiveSet()?.has(sessionId) === false && !ctx.sessions.get(sessionId)) {
        const scope = await absentScope(sessionId, signal)
        const sampled = new Date()
        if (scope && localCheckDay(started) === day && localCheckDay(sampled) === day && sampled >= started && Date.parse(checkedAt) <= started) {
          result = await confirmAbsence({ ...item, scope, startedAt: started.getTime(), observedAt: sampled.toISOString() },
            previousDay, identity, day, current, persistence, signal)
        }
      }
      if (!current()) return
      saveCheck(item, result)
    }
  }
  function claimDirectory(path) {
    try { mkdirSync(path, { mode: 0o700 }); return true } catch (error) {
      if (error.code === 'EEXIST') return false
      throw error
    }
  }

  ctx.inject?.(['sessionPersistence'], child => child.effect(() => scheduleDailyCheck({
    check: check => checkSessions(child.sessionPersistence, check),
    onError: error => ctx.logger?.warn('Context staging daily session check could not finish', error),
  })))
  function readOptional(path) {
    try { return readRecord(path) } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  function loadConclusion(session, id) {
    const match = typeof id === 'string' && /^conclusion-(0|[1-9]\d*)-([a-f0-9]{64})$/.exec(id)
    if (!match || match[2] !== keyFor(session)) throw new Error('Invalid conclusion link')
    const seq = Number(match[1])
    if (!isObservation(seq)) throw new Error('Invalid conclusion')
    const stored = readOptional(conclusionPath(session, seq))
    if (stored?.sessionId !== session.id || stored.card?.kind !== 'conclusion' || stored.card.answer?.seq !== seq) throw new Error('Conclusion missing or unavailable')
    return stored.card
  }
  function loadMerge(session, id) {
    if (!mergeIdPattern.test(id)) throw new Error('Invalid merge ID')
    const stored = readOptional(mergePath(session, id))
    const card = stored?.card
    if (stored?.sessionId !== session.id || card?.kind !== 'merge' || card.id !== id ||
        !validMergeConclusion(card.conclusion) || !Array.isArray(card.children)) throw new Error('Merge missing or unavailable')
    return card
  }
  function loadCard(session, id) {
    const record = readRecord(cardPath(session, id))
    if (record.sessionId !== session.id || record.id !== id) throw new Error('Invalid evidence')
    const results = record.version === 1 ? [{ ...record, part: 1 }] : record.version === 2 && record.results
    if (record.episode !== undefined) {
      const ep = record.episode
      if (!ep || typeof ep !== 'object' || Array.isArray(ep) ||
          (Object.getPrototypeOf(ep) !== Object.prototype && Object.getPrototypeOf(ep) !== null) ||
          typeof ep.reason !== 'string' || typeof ep.label !== 'string' || !isObservation(ep.step)) {
        throw new Error('Invalid evidence')
      }
    }
    if (!Array.isArray(results) || !results.length || results.some((result, index) =>
      !isObservation(result?.seq) || !digestPattern.test(result.digest) || !isPart(result.part) || (index > 0 && result.part <= results[index - 1].part) ||
      (record.version === 2 && typeof result.source !== 'string') ||
      (result.messageDigest !== undefined && !digestPattern.test(result.messageDigest)) ||
      (result.summary !== undefined && (typeof result.summary !== 'string' || !result.summary)) ||
      (result.copy !== undefined && (result.copy !== true || result.content !== undefined)) ||
      (result.content !== undefined && (!Array.isArray(result.content) || result.content.some(block =>
        block?.type !== 'text' || typeof block.text !== 'string'))))) throw new Error('Invalid evidence')
    return { results, episode: record.episode }
  }
  function load(session, id) { return loadCard(session, id).results }
  async function readPoint(session, seq) {
    try {
      const [event] = await session.readEvents(seq, seq + 1)
      if (event?.seq === seq && event.type === 'tool/result' && event.surfaceOp === 'append') {
        return { event, raw: event.data.message, projected: session.deriveEventMessage(event) }
      }
    } catch (error) {
      if (isAccessDenied(error)) throw error
    }
  }
  const matchesPoint = (original, digest) =>
    messageDigest(original?.raw) === digest && messageDigest(original?.projected) === digest
  async function verifiedDisplay(session, result) {
    const original = await readPoint(session, result.seq)
    const message = result.messageDigest
      ? [original?.projected, original?.raw].find(value => messageDigest(value) === result.messageDigest)
      : original?.projected
    let content = result.content ?? message?.content
    let origin = result.content ? 'display-snapshot' : 'session-reference'
    if (!content && result.copy) {
      try {
        const bytes = readBytes(copyPath(session, result.digest))
        if (hash(bytes) === result.digest) {
          content = JSON.parse(bytes.toString('utf8'))
          origin = 'display-snapshot'
        }
      } catch (error) {
        if (isAccessDenied(error)) throw error
      }
    }
    if (!Array.isArray(content) || hash(JSON.stringify(content)) !== result.digest) throw new Error('Historical evidence is missing or unavailable')
    return { content, origin }
  }
  async function restoreDisplay(session, result) {
    return (await verifiedDisplay(session, result)).content
  }
  function matchesLivePoint(session, result, original) {
    const message = original?.projected
    if (!message || messageDigest(message) !== result.messageDigest || !session.surface.nodes.includes(result.seq)) return false
    const bytes = Buffer.from(JSON.stringify(message.content))
    if (hash(bytes) !== result.digest) return false
    if (!result.copy) return messageDigest(original.raw) === result.messageDigest
    try { return readBytes(copyPath(session, result.digest)).equals(bytes) } catch (error) {
      if (isAccessDenied(error)) throw error
      return false
    }
  }
  function save(path, record, { exclusive = false, reuse = false, mode = 0o600 } = {}) {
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
      const bytes = JSON.stringify(record)
      fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode)
      writeFileSync(fd, bytes)
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      if (exclusive) {
        try { linkSync(temporary, path) } catch (error) {
          if (!reuse || error.code !== 'EEXIST' || !readBytes(path).equals(Buffer.from(bytes))) throw error
        }
      } else renameSync(temporary, path)
      markUsageChange(relative(evidenceDir, path))
    } finally {
      if (fd !== undefined) closeSync(fd)
      try { unlinkSync(temporary) } catch {}
    }
    // A prior failed save can leave directories present with unsynced parent entries.
    for (let path = directory; ; path = dirname(path)) {
      syncDirectory(path)
      if (dirname(path) === path) break
    }
  }
  function syncDirectory(path) {
    const dir = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try { fsyncSync(dir) } finally { closeSync(dir) }
  }
  function cachedReadback(path, digest) {
    try {
      const bytes = readBytes(path, true)
      return bytes && hash(bytes) === digest
    } catch (error) {
      if (error.code !== 'ENOENT') {
        if (isAccessDenied(error)) throw error
        throw new Error('Read-only history copy is unavailable')
      }
    }
  }
  function sourceName(call, part) {
    // index.js sets readArguments strictly for native read (undefined for PTC run_code).
    // dsh-tool-fs records its canonical absolute path inside opaque data.meta.path; validate strictly and fall back.
    if (call.name === 'read' && typeof call.readArguments === 'string') {
      const meta = call.event?.data?.meta
      if (meta && typeof meta === 'object' && !Array.isArray(meta) && Object.hasOwn(meta, 'path')) {
        const path = meta.path
        if (isSafeAbsolutePath(path)) return { source: path, sourceKind: 'path' }
      }
      try {
        const { file_path: path } = JSON.parse(call.readArguments)
        if (isSafeAbsolutePath(path)) return { source: path, sourceKind: 'path' }
      } catch {}
    }
    return { source: `${call.name} #${part}`, sourceKind: 'tool' }
  }
  function locator(id, { part, seq, source, digest }) {
    return { id, part, observation: seq, source, version: digest }
  }
  function indexObservation(session, route) {
    for (const key of ['source', 'version']) {
      save(join(candidatePath(session, key, route[key]), `${route.observation}.json`), route.observation)
    }
  }
  const routeFor = (session, id, result, index) => ({ sessionId: session.id, ...locator(id, result),
    receiptOffset: index * 2, replacementDigest: result.replacementDigest,
    task: result.task, displayBlocks: result.displayBlocks, sourceKind: result.sourceKind, copy: result.copy,
  })
  function claimObservation(session, route) {
    indexObservation(session, route)
    save(routePath(session, route.observation), route, { exclusive: true })
  }
  function matchesReceipt(session, receipt, observation, digest) {
    return receipt?.type === 'tool/result' && receipt.surfaceOp?.op === 'replace' &&
      receipt.surfaceOp.startSeq === observation && receipt.surfaceOp.endSeq === observation &&
      receipt.sourceEventSeqs?.length === 1 && receipt.sourceEventSeqs[0] === observation &&
      messageDigest(session.deriveEventMessage(receipt)) === digest
  }
  function readRoute(session, seq) {
    const route = readOptional(routePath(session, seq))
    if (route !== undefined && (route?.sessionId !== session.id || route.observation !== seq || !idPattern.test(route.id) ||
        !isPart(route.part) || !digestPattern.test(route.version) || typeof route.source !== 'string' ||
        (route.receiptOffset !== undefined && !isObservation(route.receiptOffset)))) throw new Error('Invalid observation')
    return route
  }
  function routeFiles(session) {
    try { return readdirSync(checkedDir(routesPath(session))) } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return []
    }
  }
  function observationSeqs(names) {
    return names.filter(name => /^(?:0|[1-9]\d*)\.json$/.test(name))
      .map(name => Number.parseInt(name, 10)).filter(isObservation)
  }
  function verifyMergeLinks(ids, lookup) {
    const visiting = new Set(), visited = new Set()
    const stack = ids.map(id => ({ id, exit: false })).reverse()
    while (stack.length) {
      const { id, exit } = stack.pop()
      if (exit) { visiting.delete(id); visited.add(id); continue }
      if (typeof id !== 'string' || visiting.has(id)) throw new Error('Invalid or cyclic child link')
      if (visited.has(id)) throw new Error('Duplicate child link')
      const card = lookup(id)
      if (!card) throw new Error('Child missing or unavailable')
      visiting.add(id)
      stack.push({ id, exit: true })
      if (card.kind === 'merge') {
        if (!Array.isArray(card.children) || card.children.length < 2 || new Set(card.children).size !== card.children.length) throw new Error('Invalid or duplicate merge children')
        for (let i = card.children.length - 1; i >= 0; i--) stack.push({ id: card.children[i], exit: false })
      }
    }
    return visited
  }
  function captureDirectory(session) {
    const names = routeFiles(session)
    const observations = observationSeqs(names).sort((a, b) => b - a)
    const records = []
    let missingRecords = 0
    for (const seq of observations) {
      try {
        const route = readRoute(session, seq)
        if (!route) { missingRecords++; continue }
        const { id, part, observation, source, version } = route
        records.push({ id, part, observation, source, version, confirmed: route.confirmed === true,
          task: isObservation(route.task) ? route.task : null,
          displayBlocks: isPart(route.displayBlocks) ? route.displayBlocks : null,
          sourceKind: ['path', 'tool'].includes(route.sourceKind) ? route.sourceKind : 'unknown',
          copy: route.copy === true,
        })
      } catch (error) {
        if (isAccessDenied(error)) throw error
        missingRecords++
      }
    }
    const conclusions = []
    for (const name of names.filter(name => /^conclusion-\d+\.json$/.test(name))) {
      try {
        const stored = readRecord(join(routesPath(session), name))
        if (stored.sessionId !== session.id || stored.card?.kind !== 'conclusion' || name !== `conclusion-${stored.card.answer?.seq}.json`) throw new Error('Invalid conclusion')
        conclusions.push({ ...stored.card, id: conclusionId(session, stored.card.answer.seq) })
      } catch (error) { if (isAccessDenied(error)) throw error; missingRecords++ }
    }
    conclusions.sort((a, b) => b.answer.seq - a.answer.seq)
    const merges = []
    for (const name of names.filter(name => /^merge-.*\.json$/.test(name))) {
      try {
        merges.push(loadMerge(session, name.slice(0, -5)))
      } catch (error) { if (isAccessDenied(error)) throw error; missingRecords++ }
    }
    const byId = new Map([...conclusions, ...merges].map(card => [card.id, card]))
    const lookup = id => byId.get(id)
    const linked = new Set(merges.flatMap(card => card.children))
    const ordered = [...merges.filter(card => !linked.has(card.id)), ...merges.filter(card => linked.has(card.id))]
    const valid = new Set()
    for (const card of ordered) {
      if (valid.has(card.id)) continue
      try { for (const id of verifyMergeLinks([card.id], lookup)) valid.add(id) }
      catch { missingRecords++ }
    }
    const validMerges = merges.filter(card => valid.has(card.id))
    return { sessionId: session.id, records, missingRecords, conclusions, ...(validMerges.length ? { merges: validMerges } : {}) }
  }
  function directoryFileState(path) {
    try {
      checkedDir(dirname(path))
      if (!lstatSync(path).isFile()) return 'unavailable'
      closeSync(openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK))
      return 'present'
    } catch (error) {
      return error.code === 'ENOENT' ? 'missing' : 'unavailable'
    }
  }

  function directoryLeaf(session, record) {
    const { id, part, observation, source, version, sourceKind, displayBlocks, confirmed, copy } = record
    const gaps = ['source_extent_unknown']
    if (displayBlocks === null) gaps.push('display_range_unknown')
    let status = 'unconfirmed'
    if (!confirmed) gaps.push('receipt_unconfirmed')
    else {
      status = 'pending'
      const card = directoryFileState(cardPath(session, id))
      if (card !== 'present') gaps.push(`card_${card}`)
      else {
        const file = directoryFileState(copyPath(session, version))
        if (file === 'present') status = 'readable'
        else if (copy || file !== 'missing') gaps.push(`copy_${file}`)
      }
    }
    return { kind: 'observation', id, part, observation, source, sourceKind, version, versionKind: 'display-digest',
      range: { displayBlocks }, status, gaps }
  }
  const branch = (path, label) => ({ kind: 'branch', path, label })
  const directoryRoots = [branch('tasks', 'Tasks'), branch('versions', 'Display versions'), branch('recent', 'Recent observations')]
  const taskBranch = record => record.task === null
    ? branch(`tasks/${record.id}`, `Saved card ${record.id} (task unknown)`)
    : branch(`tasks/${record.task}`, `Request at event ${record.task}`)
  const versionBranch = ({ version }) => branch(`versions/${version}`, version)
  function directoryChildren(records, parent, conclusions = [], merges = []) {
    if (parent === 'root') return [...directoryRoots, ...(conclusions.length ? [branch('conclusions', 'Conclusions')] : []), ...(merges.length ? [branch('merges', 'Merges')] : [])]
    const summary = card => ({ kind: card.kind, id: card.id, path: `merges/${card.id}`, conclusion: card.conclusion, childCount: card.children.length })
    if (parent === 'conclusions') return conclusions
    if (parent.startsWith('conclusions/')) {
      const card = conclusions.find(item => item.id === parent.slice(12))
      if (!card) throw new Error('Directory entry not found in this snapshot')
      return [card]
    }
    if (parent === 'merges') return merges.map(summary)
    if (parent.startsWith('merges/')) {
      const nodes = new Map([...conclusions, ...merges].map(item => [item.id, item]))
      const node = nodes.get(parent.slice(7))
      if (node?.kind !== 'merge') throw new Error('Directory entry not found in this snapshot')
      return node.children.map(id => {
        const child = nodes.get(id)
        if (!child) throw new Error('Merge child missing from this snapshot')
        return child.kind === 'conclusion' ? { kind: 'branch', id: child.id, path: `conclusions/${child.id}`,
          label: `Conclusion at event ${child.answer.seq}`, requirement: child.requirement,
          citationCount: Array.isArray(child.citations) ? child.citations.length : null,
          openItemCount: Array.isArray(child.openItems) ? child.openItems.length : null } : summary(child)
      })
    }
    if (parent === 'recent') return records
    const [view, child, extra] = parent.split('/')
    const group = view === 'tasks' ? taskBranch : view === 'versions' ? versionBranch : undefined
    if (!group || extra !== undefined) throw new Error('Directory entry not found in this snapshot')
    if (child === undefined) return [...new Map(records.map(record => {
      const entry = group(record)
      return [entry.path, entry]
    })).values()]
    const entries = records.filter(record => group(record).path === parent)
    if (!entries.length) throw new Error('Directory entry not found in this snapshot')
    return entries
  }
  const directoryCursor = (snapshot, parent, offset) => `${offset}.${hash(JSON.stringify([snapshot, parent, offset]))}`
  function browseDirectory(session, { snapshot, parent = 'root', cursor, limit = 10 }) {
    if (typeof parent !== 'string' || !isPart(limit) || limit > 20) throw new Error('Invalid directory page')
    let directory
    if (snapshot === undefined) {
      if (parent !== 'root' || cursor !== undefined) {
        throw new Error('Open the directory root first: call context_staging_browse({}) and pass its returned snapshot with parent or cursor')
      }
      directory = captureDirectory(session)
      snapshot = hash(JSON.stringify(directory))
      save(snapshotPath(session, snapshot), directory, { exclusive: true, reuse: true })
    } else {
      if (typeof snapshot !== 'string' || !digestPattern.test(snapshot)) throw new Error('Invalid directory snapshot')
      directory = readOptional(snapshotPath(session, snapshot))
      if (directory?.sessionId !== session.id || hash(JSON.stringify(directory)) !== snapshot) {
        throw new Error('Directory snapshot not found in this session')
      }
    }
    const offset = cursor === undefined ? 0 : Number(typeof cursor === 'string' && cursor.split('.', 1)[0])
    if (!isObservation(offset) || (cursor !== undefined && cursor !== directoryCursor(snapshot, parent, offset))) {
      throw new Error('Directory cursor does not match this snapshot and parent')
    }
    const children = directoryChildren(directory.records, parent, directory.conclusions, directory.merges)
    const entries = children.slice(offset, offset + limit).map(entry => ['branch', 'conclusion', 'merge'].includes(entry.kind) ? entry : directoryLeaf(session, entry))
    const nextOffset = offset + entries.length
    const next = nextOffset < children.length ? { snapshot, parent, cursor: directoryCursor(snapshot, parent, nextOffset), limit } : undefined
    return { snapshot, parent, entries, missingRecords: directory.missingRecords, ...(next ? { next } : {}) }
  }
  function observeNavigation(state, event) {
    const { type, data, surfaceOp } = event
    if (['turn/start', 'turn/end', 'assistant/attempt', 'compaction/start', 'session/end-seed'].includes(type) ||
        (type === 'user/message' && !isHistoryEntry(data)) ||
        (type === 'agent/inbox/spliced' && data.inserted?.length)) {
      state.navigation = undefined
      return
    }
    const current = state.navigation
    if (type === 'assistant/message' && surfaceOp === 'append') {
      state.navigation = undefined
      const calls = data.message.content.filter(block => block.type === 'tool-call')
      const [call] = calls
      if (data.interrupted || calls.length !== 1 || call.name !== browseToolName ||
          typeof call.id !== 'string' || !call.id || !isPart(data.turn) || !isObservation(data.step)) return
      const previous = current?.closed && current.result && current.event.data.turn === data.turn &&
        current.event.data.step + 1 === data.step && current.call.id !== call.id ?
        { event: current.event, call: current.call, result: current.result } : undefined
      state.navigation = { event, call, previous }
      return
    }
    if (!current || current.event.data.turn !== data.turn || current.event.data.step !== data.step) return
    if (type === 'tool/result' && surfaceOp === 'append') {
      const message = data.message
      if (current.closed || current.result || data.error || data.interrupted || message?.role !== 'tool' ||
          message.source?.callId !== current.call.id || message.isError !== false) state.navigation = undefined
      else current.result = event
    }
    if (type === 'step/end') current.closed = true
  }
  function directoryDisplay(event) {
    const content = event.data.message.content
    if (content.length !== 1 || content[0].type !== 'text') return
    return JSON.parse(content[0].text)
  }
  async function retireNavigation({ agent, turn, step, signal }, messages) {
    const { session } = agent
    const state = states.get(session)
    const current = state?.navigation
    const previous = current?.previous
    if (!current?.closed || !current.result || !previous || current.event.data.turn !== turn ||
        current.event.data.step + 1 !== step) return
    current.previous = undefined
    const seq = session.seq, generation = session.surface.contentGeneration
    const stable = () => active && states.get(session) === state && state.navigation === current &&
      !state.compacting && !signal?.aborted && !messages.length && !agent.inbox?.nextStep?.length &&
      !agent.inbox?.nextTurn?.length && settingsFor(session).enabled && session.seq === seq &&
      Number.isSafeInteger(generation) && session.surface.contentGeneration === generation
    if (!stable()) return
    try {
      const args = JSON.parse(current.call.arguments)
      if (args?.retirePrevious !== true) return
      const page = directoryDisplay(previous.result)
      if (!page || page.snapshot !== args.snapshot || page.missingRecords !== 0 ||
          page.entries.some(entry => !['branch', 'merge'].includes(entry.kind) &&
            (entry.kind !== 'observation' || entry.status === 'unconfirmed' || !Array.isArray(entry.gaps) || entry.gaps.some(gap => gap !== 'source_extent_unknown')))) return
      const child = args.cursor === undefined && page.entries.some(entry => ['branch', 'merge'].includes(entry.kind) && entry.path === args.parent)
      const nextPage = page.next && page.next.parent === args.parent && page.next.cursor === args.cursor &&
        page.next.limit === (args.limit ?? 10)
      if (!child && !nextPage) return
      const earlier = JSON.parse(previous.call.arguments)
      const reopen = { snapshot: earlier.snapshot ?? page.snapshot, parent: earlier.parent ?? 'root',
        ...(earlier.cursor === undefined ? {} : { cursor: earlier.cursor }),
        ...(earlier.limit === undefined ? {} : { limit: earlier.limit }) }
      const digest = messageDigest(previous.result.data.message)
      if (!await ctx.sessions.flush(session) || !stable()) return
      const original = await readPoint(session, previous.result.seq)
      if (!stable() || !matchesPoint(original, digest)) return
      for (const item of [previous, current]) {
        const entries = [item.event, item.result].map(event => ({ event, displayDigest: messageDigest(event.data.message) }))
        if (!matchesSurface(session, entries)) return
      }
      // Both pages must match the verified snapshot and their exact native displays.
      if (JSON.stringify(pageOutput(browseDirectory(session, reopen))) !== JSON.stringify(previous.result.data.message.content) ||
          JSON.stringify(pageOutput(browseDirectory(session, args))) !== JSON.stringify(current.result.data.message.content)) return
      const replacement = { ...previous.result.data.message, content: pageOutput({ retired: true, reopen }) }
      const before = ctx.tokenMeter.estimateMessage(previous.result.data.message)
      const after = ctx.tokenMeter.estimateMessage(replacement)
      if (!stable() || !isObservation(before) || !isObservation(after) || after >= before) return
      replaceResults(session, [{ event: previous.result, replacement, before }], generation, 'navigation retirement')
    } catch (error) { ctx.logger?.warn('Context staging could not retire the previous directory page', error) }
  }
  function submission(session, id) {
    let latest
    for (let attempt = 0; ; attempt++) {
      const record = readOptional(submissionPath(session, id, attempt))
      if (record === undefined) return { ...latest, attempt }
      if (!isObservation(record?.firstSeq) || !isPart(record.pid)) throw new Error('Invalid submission receipt')
      latest = record
    }
  }
  function writerMayStillAppend(session, id, { pid, attempt }) {
    if (pid === process.pid) return activeSubmissions.has(submissionPath(session, id, attempt - 1))
    // Liveness can veto retry. The durable host log and live source establish the outcome.
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return error.code !== 'ESRCH'
    }
  }
  async function outcome(session, route, latest) {
    if (route.confirmed === true) return 'committed'
    const legacy = route.receiptOffset === undefined
    const firstSeq = latest?.firstSeq
    const seq = legacy ? route.replacementSeq : firstSeq === undefined ? undefined : firstSeq + route.receiptOffset
    if (seq === undefined && !legacy) return 'unsubmitted'
    if (!isObservation(seq) || !digestPattern.test(route.replacementDigest)) throw new Error('Invalid observation receipt')
    if (!await ctx.sessions.flush(session)) return 'unknown'
    const [receipt] = await session.readEvents(seq, seq + 1)
    if (receipt?.seq === seq && matchesReceipt(session, receipt, route.observation, route.replacementDigest)) return 'committed'
    if (latest?.pid && writerMayStillAppend(session, route.id, latest)) return 'unknown'
    // An occupied receipt position can be unrelated (for instance a new turn after reopen).
    // A gap inside the host log or a conflicting replacement leaves the result unknown.
    const op = receipt?.surfaceOp
    const conflicts = op?.op === 'replace' && op.startSeq <= route.observation && route.observation <= op.endSeq
    if (legacy || conflicts || (receipt ? receipt.seq !== seq : seq < session.seq)) return 'unknown'
    return session.surface.nodes.includes(route.observation) ? 'unsubmitted' : 'unknown'
  }
  async function findRoutes(session, query) {
    const submissions = new Map()
    const { observation, source, version, part } = query
    let observations = [observation]
    if (observation === undefined) {
      const key = source === undefined ? 'version' : 'source'
      try {
        observations = readdirSync(checkedDir(candidatePath(session, key, query[key])))
          .filter(name => /^\d+\.json$/.test(name)).map(name => Number.parseInt(name, 10)).sort((a, b) => a - b)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        return { routes: [], pending: [] }
      }
    }
    const routes = []
    const pending = []
    let unconfirmed = false
    for (const seq of observations) {
      const route = readRoute(session, seq)
      if (!route) continue
      if ((source === undefined || route.source === source) && (version === undefined || route.version === version) &&
        (part === undefined || route.part === part)) {
        if (route.confirmed !== true && route.receiptOffset !== undefined && !submissions.has(route.id)) {
          submissions.set(route.id, submission(session, route.id))
        }
        const status = await outcome(session, route, submissions.get(route.id))
        if (status === 'committed') routes.push(locator(route.id, { part: route.part, seq, source: route.source, digest: route.version }))
        if (status === 'unsubmitted' && session.surface.nodes.includes(seq)) {
          const result = load(session, route.id).find(result => result.seq === seq && result.part === route.part &&
            result.digest === route.version && result.source === route.source)
          if (result && matchesLivePoint(session, result, await readPoint(session, seq))) pending.push(locator(route.id, result))
        }
        if (status === 'unknown') unconfirmed = true
      }
    }
    if (unconfirmed && routes.length) throw new Error('Cannot confirm all matching observations; narrow the lookup by observation or use a card ID and part')
    return { routes, pending: unconfirmed ? [] : pending }
  }
  // Delegate-read materials (#128) reuse the saved-output and route validation
  // above; this resolver never re-reads cards, copies or digests on its own.
  const historyFailure = (reason, message) => Object.assign(new Error(message), { name: 'DelegateHistoryError', reason })
  // A display is complete only when it is a single part and the authoritative
  // total agrees. A v1 card has no total and is complete when it has one part.
  const displayComplete = (results, result) =>
    results.length === 1 && result.part === 1 && (result.total === undefined || result.total === 1)
  const historyText = content => {
    if (!Array.isArray(content) || content.some(block => block?.type !== 'text' || typeof block.text !== 'string')) {
      throw historyFailure('unsupported', 'Saved output contains non-text content')
    }
    return content.map(block => block.text).join('')
  }
  async function resolveHistorySource(session, entry) {
    if (!session || typeof session.id !== 'string' || !session.id) throw historyFailure('no_session', 'A session is required for history sources')
    if (entry?.kind === 'card') {
      const { id, part } = entry
      let results
      try {
        results = load(session, id)
      } catch (error) {
        if (error?.code === 'ENOENT') throw historyFailure('not_in_session', `Saved output ${id} is not in this session`)
        if (isAccessDenied(error)) throw historyFailure('unavailable', 'Saved output access was denied')
        if (typeof error?.code === 'string') throw historyFailure('unavailable', 'Saved output is unreadable')
        throw historyFailure('invalid', 'Saved output is not owned by this session or is damaged')
      }
      const matching = part === undefined ? results : results.filter(result => result.part === part)
      if (!matching.length) throw historyFailure('part_not_found', `Saved output ${id} has no part ${part}`)
      if (matching.length > 1) throw historyFailure('ambiguous', `Saved output ${id} has ${matching.length} parts; choose one part`)
      const [result] = matching
      let content
      try {
        content = await restoreDisplay(session, result)
      } catch (error) {
        if (isAccessDenied(error)) throw historyFailure('unavailable', 'Saved output access was denied')
        throw historyFailure('unavailable', 'Saved output content is missing or unavailable')
      }
      return {
        source: typeof result.source === 'string' && result.source ? result.source : id,
        version: result.digest,
        text: historyText(content),
        complete: displayComplete(results, result),
      }
    }
    if (entry?.kind === 'selector') {
      const { source, version, observation, part } = entry
      let found
      try {
        found = await findRoutes(session, { source, version, observation, part })
      } catch (error) {
        if (isAccessDenied(error)) throw historyFailure('unavailable', 'Historical observation access was denied')
        if (/^Cannot confirm/.test(error.message ?? '')) throw historyFailure('unconfirmed', error.message)
        if (/^Invalid/.test(error.message ?? '')) throw historyFailure('invalid', error.message)
        throw historyFailure('unavailable', error.message ?? 'Historical observation is unavailable')
      }
      if (found.routes.length > 1) throw historyFailure('ambiguous', 'Multiple saved outputs match; add a part')
      if (!found.routes.length) {
        if (found.pending.length) throw historyFailure('pending', 'The matching observation is not committed yet')
        // Classify from the stored route only: a second findRoutes would repeat the
        // outcome/flush pass, and its failures must not be swallowed.
        let stored
        try {
          stored = readRoute(session, observation)
        } catch (error) {
          if (isAccessDenied(error)) throw historyFailure('unavailable', 'Historical observation access was denied')
          throw historyFailure('invalid', error?.message ?? 'Historical observation is invalid')
        }
        if (stored && stored.source === source) {
          if (stored.version !== version) throw historyFailure('version_mismatch', 'No saved output matches that version')
          if (part !== undefined && stored.part !== part) throw historyFailure('part_not_found', `No saved output matches part ${part}`)
          throw historyFailure('unconfirmed', 'The matching observation is not committed yet')
        }
        throw historyFailure('not_found', 'No saved output matches the selector in this session')
      }
      const [route] = found.routes
      let results
      try {
        results = load(session, route.id)
      } catch {
        throw historyFailure('unavailable', 'Saved output is missing or unavailable')
      }
      const result = results.find(item => item.seq === route.observation && item.part === route.part && item.digest === route.version && item.source === route.source)
      if (!result) throw historyFailure('unavailable', 'Saved output no longer matches the observation')
      let content
      try {
        content = await restoreDisplay(session, result)
      } catch (error) {
        if (isAccessDenied(error)) throw historyFailure('unavailable', 'Saved output access was denied')
        throw historyFailure('unavailable', 'Saved output content is missing or unavailable')
      }
      return { source: route.source, version: route.version, text: historyText(content), complete: displayComplete(results, result) }
    }
    throw historyFailure('invalid', 'Unsupported history source')
  }
  if (typeof helpers.registerDelegateHistoryResolver === 'function') helpers.registerDelegateHistoryResolver(resolveHistorySource)
  function replacementFor(message, event, name, id, part, total, source, summary) {
    const ranges = retainByTool.get(name)
    if (!ranges) return
    const keep = extractDisplay(event.seq, message.content, ranges, name)
    if (!keep) return
    let base
    if (typeof summary === 'string' && summary) {
      const splitSummary = summary.split('\n')
      const summaryLines = new Set(splitSummary.map(line => line.trim()).filter(Boolean))
      const statusLine = splitSummary.find(line => line.startsWith('Status: '))
      const extra = []
      for (let i = 0; i < keep.length; i += 2) {
        const excerpt = keep[i + 1].text.trim()
        if (!excerpt) continue
        if (summaryLines.has(excerpt)) continue
        if (name === 'bash' && statusLine &&
            excerpt.split('\n').every(l => { const t = l.trim(); return !t || (bashNoticePattern.test(t) && statusLine.includes(t)) })) continue
        extra.push(keep[i + 1].text)
      }
      base = `${[summary, ...extra].join('\n[...]\n')}\n[... omitted; context_staging_read ${id} ${part}/${total}]`
    } else {
      base = shortenedOutput(message.content, keep, id, part, total, source, name)
    }
    const text = base + `\n[Source ${JSON.stringify(source)}, observation ${event.seq}]`
    return { ...message, content: [{ type: 'text', text }] }
  }
  async function submit(session, outputs, routes, attempt, generation, valid) {
    const firstSeq = session.seq + 1
    const path = submissionPath(session, routes[0].id, attempt)
    if (activeSubmissions.has(path)) return 'unknown'
    activeSubmissions.add(path)
    try {
      save(submissionPath(session, routes[0].id, attempt), { firstSeq, pid: process.pid }, { exclusive: true })
      // The original surface and cancellation must still agree after the durable claim.
      if (!valid()) return 'unknown'
      return await appendReplacement(session, outputs, routes, firstSeq, generation)
    } finally { activeSubmissions.delete(path) }
  }
  function replaceResults(session, outputs, generation, purpose) {
    const firstSeq = session.seq + 1
    const appended = session.append(outputs.flatMap(({ event, replacement, before }) => [
      ['compaction/prune', { shadowedRange: { start: event.seq, end: event.seq }, shadowedSeqs: [event.seq], shadowedTokenCount: before }],
      ['tool/result', { ...event.data, message: replacement }, replaceAt(event.seq)],
    ]))
    const { nodes, contentGeneration } = session.surface
    const verified = outputs.map(({ event, replacement }, index) => {
      const result = Array.isArray(appended) ? appended[index * 2 + 1] : undefined
      return result?.seq === firstSeq + index * 2 && matchesReceipt(session, result, event.seq, messageDigest(replacement)) &&
        nodes.includes(result.seq) && !nodes.includes(event.seq) && contentGeneration !== generation
    })
    if (verified.some(result => !result)) ctx.logger?.warn(`Context staging could not confirm ${purpose}; evidence retained`)
    const stats = verified.some(Boolean) ? statsFor(session, true) : undefined
    if (stats) for (const [index, { replacement, before }] of outputs.entries()) {
      if (!verified[index]) continue
      const after = statsMessageTokens(replacement)
      const effect = purpose === 'replacement' ? stats.compression : purpose === 'readback retirement' ? stats.readback : stats.management
      recordStatsEffect(effect, after === null ? null : before - after)
    }
    return verified
  }
  async function appendReplacement(session, outputs, routes, firstSeq, generation) {
    if (session.seq + 1 !== firstSeq) return 'unknown'
    const receipts = replaceResults(session, outputs, generation, 'replacement')
    const verified = routes.filter((_route, index) => receipts[index])
    if (!verified.length || !await ctx.sessions.flush(session)) return 'unknown'
    const state = states.get(session)
    if (state) state.noHistory = false
    // Recover the exact host receipt if registration is interrupted.
    for (const route of verified) {
      try { save(routePath(session, route.observation), { ...route, confirmed: true }) } catch (error) {
        ctx.logger?.warn('Context staging retained the confirmed host receipt in the session log', error)
      }
    }
    return verified.length === routes.length ? 'committed' : 'unknown'
  }
  // Session input statistics for the sidebar. Read only normalized host usage
  // events, never history, and keep at most 128 live sessions.
  const sessionStats = new Map()
  const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null
  const statsMetric = () => ({ count: 0, sum: 0, peak: null })
  const statsEffect = () => ({ count: 0, estimatedTokens: 0, measured: 0 })
  function statsFor(session, create = false) {
    const stats = sessionStats.get(session.id)
    if (stats?.owner.deref() === session) return stats
    if (!create || !active || ctx.sessions.get?.(session.id) !== session || archivedStats.has(session)) return
    const record = { owner: new WeakRef(session), requests: 0, attempts: 0, metrics: {}, trend: [], readCalls: new Map(),
      compression: statsEffect(), management: statsEffect(), readback: statsEffect(), readbackAdded: statsEffect() }
    sessionStats.delete(session.id)
    sessionStats.set(session.id, record)
    if (sessionStats.size > 128) sessionStats.delete(sessionStats.keys().next().value)
    return record
  }
  function clearStats(sessionId) { sessionStats.delete(sessionId) }
  function readStreamUsage(data) {
    if (data.usage) return data.usage
    if (Array.isArray(data.stream)) {
      for (let i = data.stream.length - 1; i >= 0; i--) {
        const record = data.stream[i]
        if (record?.type === 'chunk' && record.chunk?.type === 'usage') return record.chunk.usage
      }
    }
  }
  function modelInputUsage(data) {
    const usage = readStreamUsage(data)
    const uncached = tokenCount(usage?.inputTokens)
    const cacheRead = tokenCount(usage?.cacheReadTokens)
    const cacheWrite = tokenCount(usage?.cacheWriteTokens)
    const total = tokenCount(usage?.totalTokens)
    const output = tokenCount(usage?.outputTokens)
    const splitCache = cacheRead !== null && cacheWrite !== null ? tokenCount(cacheRead + cacheWrite) : null
    const reportedInput = total !== null && output !== null ? tokenCount(total - output) : null
    const splitInput = uncached !== null && splitCache !== null ? tokenCount(uncached + splitCache) : null
    const consistent = reportedInput === null || (splitInput === null || splitInput === reportedInput) &&
      (uncached ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) <= reportedInput
    const input = consistent ? reportedInput ?? splitInput : null
    const cached = consistent && input !== null && uncached !== null ? input - uncached : splitCache
    return { input, uncached, cached, cacheRead, cacheWrite }
  }
  function recordStatsEffect(effect, estimate) {
    effect.count++
    if (Number.isSafeInteger(estimate)) {
      effect.estimatedTokens += estimate
      effect.measured++
    }
  }
  function statsMessageTokens(message) {
    try { return tokenCount(ctx.tokenMeter.estimateMessage(message)) } catch { return null }
  }
  function observeStats(session, event) {
    if (!active || ctx.sessions.get?.(session.id) !== session || archivedStats.has(session)) return
    const { seq, type, data, surfaceOp } = event
    if (!Number.isSafeInteger(seq) || !data) return
    const request = type === 'assistant/attempt' || (type === 'assistant/message' && surfaceOp === 'append')
    let stats = statsFor(session)
    const readCall = type === 'tool/call' && data.name === readToolName && typeof data.callId === 'string'
    const resultCallId = type === 'tool/result' && surfaceOp === 'append' && data.message?.source?.callId
    const readCallEvent = resultCallId && stats?.readCalls.get(resultCallId)
    if (!request && !readCall && !readCallEvent) return
    if (stats && seq <= stats.lastSeq) return
    stats ??= statsFor(session, true)
    sessionStats.delete(session.id)
    sessionStats.set(session.id, stats)
    if (sessionStats.size > 128) sessionStats.delete(sessionStats.keys().next().value)
    stats.lastSeq = seq
    if (request) {
      const values = modelInputUsage(data)
      stats.requests++
      if (type === 'assistant/attempt') stats.attempts++
      for (const [field, value] of Object.entries(values)) {
        const metric = stats.metrics[field] ??= statsMetric()
        if (value === null) continue
        metric.count++
        metric.sum += value
        metric.peak = Math.max(metric.peak ?? 0, value)
      }
      stats.trend.push({ request: stats.requests, input: values.input })
      if (stats.trend.length > 12) stats.trend.shift()
    } else if (readCall) {
      stats.readCalls.set(data.callId, { turn: data.turn, step: data.step })
      if (stats.readCalls.size > 32) stats.readCalls.delete(stats.readCalls.keys().next().value)
    } else if (readCallEvent) {
      stats.readCalls.delete(resultCallId)
      if (!data.error && !data.message.isError && data.turn === readCallEvent.turn && data.step === readCallEvent.step) {
        recordStatsEffect(stats.readbackAdded, statsMessageTokens(data.message))
      }
    }
  }
  function statsSnapshot(session) {
    const record = statsFor(session)
    if (!record) return null
    const { requests, attempts, metrics, trend, compression, management, readback, readbackAdded } = record
    return { requests, attempts, pendingTokens: 0, metrics, trend, compression, management, readback, readbackAdded }
  }
  const archivedStats = new WeakSet()


  function stateFor(session) {
    let state = states.get(session)
    if (!state) { state = {}; states.set(session, state) }
    return state
  }
  function isArchivedSession(session) {
    if (archivedStats.has(session) || ctx.sessions.get?.(session.id) !== session) return true
    if (ctx.get?.('workspaceRegistry') === undefined) return false
    const archived = archiveSet()
    if (!archived) return true
    let id = session.id, header = session.header
    const visited = new Set()
    while (id && !visited.has(id)) {
      if (archived.has(id)) return true
      visited.add(id)
      if (header?.origin !== 'subagent' || typeof header.parentSession !== 'string') return false
      id = header.parentSession
      header = ctx.sessions.get?.(id)?.header
    }
    return false
  }
  async function readEventForSurface(session, seq) {
    const sync = session.eventAt?.(seq)
    if (sync) return sync
    const [ev] = await session.readEvents(seq, seq + 1)
    return ev
  }
  const projectSurfaceNode = (session, nodeSeq, ev) => {
    const message = ev.type === 'assistant/message' || ev.type === 'tool/result' || ev.type === 'user/message' ||
      ev.type === 'developer/message' || ev.type === 'system/message' ? session.deriveEventMessage(ev) : undefined
    const tokens = message ? ctx.tokenMeter.estimateMessage(message) : 0
    return { seq: nodeSeq, type: ev.type, data: ev.data, surfaceOp: ev.surfaceOp, message, tokens }
  }
  async function foldCompletedTurn({ agent, turn, step, signal }) {
    if (!episodeMode || !episode.turnFold || step !== 1 || !approved.size) return
    const { session } = agent
    if (!settingsFor(session).enabled || !settingsFor(session).autoStage) return
    const state = stateFor(session)
    const seq = session.seq, generation = session.surface.contentGeneration
    const current = () => active && states.get(session) === state && !isArchivedSession(session) && !state.compacting && !signal?.aborted &&
      !agent.inbox?.nextStep?.length && !agent.inbox?.nextTurn?.length && settingsFor(session).enabled &&
      settingsFor(session).autoStage && session.seq === seq && Number.isSafeInteger(generation) &&
      session.surface.contentGeneration === generation
    if (!current()) return
    try {
      const record = readOptional(turnFoldPath(session))
      if (record?.sessionId !== session.id || !isObservation(record.turn) || record.turn >= turn ||
          !isObservation(record.userSeq) || !isObservation(record.answerSeq) || !isObservation(record.endSeq) ||
          record.userSeq >= record.answerSeq || record.answerSeq >= record.endSeq ||
          !digestPattern.test(record.answerDigest)) return
      if (state.lastFoldCheckedEndSeq === record.endSeq) return
      const nodes = session.surface?.nodes
      if (!Array.isArray(nodes)) return
      const answerIdx = nodes.indexOf(record.answerSeq)
      if (answerIdx < 2) {
        state.lastFoldCheckedEndSeq = record.endSeq
        return
      }
      const prevNode = await readEventForSurface(session, nodes[answerIdx - 1])
      if (!current()) return
      if (prevNode?.type === 'user/message' && prevNode.data?.source?.kind === 'context-staging' &&
          prevNode.data?.source?.entry === 'turn-fold') {
        state.lastFoldCheckedEndSeq = record.endSeq
        return
      }
      if (!await ctx.sessions.flush(session) || !current()) return
      const [endEv] = await session.readEvents(record.endSeq, record.endSeq + 1)
      if (!current() || endEv?.seq !== record.endSeq || endEv.type !== 'turn/end' ||
          endEv.data?.turn !== record.turn || endEv.data?.reason?.kind !== 'completed') return
      const rawAnswer = await readEventForSurface(session, nodes[answerIdx])
      if (!current() || !rawAnswer) return
      const answerEv = projectSurfaceNode(session, nodes[answerIdx], rawAnswer)
      if (answerEv.type !== 'assistant/message' || messageDigest(answerEv.message) !== record.answerDigest) return
      const backward = []
      for (let i = answerIdx - 1; i >= 0; i--) {
        const nodeSeq = nodes[i]
        const ev = i === answerIdx - 1 && prevNode ? prevNode : await readEventForSurface(session, nodeSeq)
        if (!current()) return
        if (!ev) return
        const projected = projectSurfaceNode(session, nodeSeq, ev)
        backward.push(projected)
        const isBoundary = (i === 0 && ev.type === 'system/message') ||
          ev.seq <= record.userSeq ||
          ev.type === 'user/message' || ev.type === 'developer/message' || ev.type === 'system/message' ||
          (ev.data?.turn !== undefined && ev.data.turn !== record.turn) ||
          (ev.type !== 'assistant/message' && ev.type !== 'tool/result')
        if (isBoundary) break
      }
      backward.reverse()
      const windowEvents = [...backward, answerEv]
      const callNames = new Map()
      for (const ev of windowEvents) {
        if (ev.type !== 'assistant/message') continue
        for (const block of ev.message?.content ?? []) {
          if (block?.type === 'tool-call' && typeof block.id === 'string' && typeof block.name === 'string') {
            callNames.set(block.id, block.name)
          }
        }
      }
      const protectedSeqs = new Set((Array.isArray(record.retainedSeqs) ? record.retainedSeqs : []).filter(isObservation))
      for (const ev of windowEvents) {
        if (ev.type !== 'tool/result') continue
        const toolName = callNames.get(ev.message?.source?.callId ?? ev.data?.message?.source?.callId)
        let hasDeclaredRetain = Boolean(toolName && (retainByTool.get(toolName)?.length ?? 0) > 0)
        if (!hasDeclaredRetain && toolName === 'run_code' && ev.surfaceOp?.op === 'replace' && isObservation(ev.surfaceOp.startSeq)) {
          try {
            const route = readRoute(session, ev.surfaceOp.startSeq)
            const stagedTool = route && load(session, route.id).find(item => item.part === route.part)?.tool
            if (stagedTool && (retainByTool.get(stagedTool)?.length ?? 0) > 0) hasDeclaredRetain = true
          } catch { /* unreadable route/card leaves normal safety checks in force */ }
        }
        if (hasDeclaredRetain) {
          protectedSeqs.add(ev.seq)
          continue
        }
        if (ev.surfaceOp === 'append' && toolName !== readToolName && toolName !== browseToolName &&
            contentTextBytes(ev.message?.content ?? []) > minStageSavedBytes) {
          protectedSeqs.add(ev.seq)
        }
      }
      const span = selectTurnFoldSpan({ surfaceEvents: windowEvents, turn: record.turn, userSeq: record.userSeq, answerSeq: record.answerSeq, retainedSeqs: protectedSeqs })
      if (!span) {
        state.lastFoldCheckedEndSeq = record.endSeq
        return
      }
      const pendingReadSeqs = new Set()
      try {
        const pendingReads = readOptional(retirementPath(session))
        if (pendingReads?.sessionId === session.id && Array.isArray(pendingReads.reads)) {
          for (const r of pendingReads.reads) if (isObservation(r?.seq)) pendingReadSeqs.add(r.seq)
        }
      } catch { /* ignore unreadable pending readbacks during pricing */ }
      for (const item of state.pendingBrowse ?? []) {
        if (!item.retired && isObservation(item.seq)) pendingReadSeqs.add(item.seq)
      }
      const postRetirementSpanTokens = span.events.reduce((sum, ev) =>
        sum + (pendingReadSeqs.has(ev.seq) ? Math.min(ev.tokens, 60) : ev.tokens), 0)
      let cardRecords = []
      try { cardRecords = captureDirectory(session).records } catch { /* manifest still preserves inline UUIDs */ }
      const manifestText = buildTurnFoldManifest({ turn: record.turn, events: span.events, cardRecords, maxBytes: episode.maxTurnFoldBytes })
      const userCard = {
        id: `cs-turn-fold-${randomUUID()}`,
        role: 'user',
        content: asText(manifestText),
        source: { kind: 'context-staging', entry: 'turn-fold', turn: record.turn },
      }
      const cardTokens = ctx.tokenMeter.estimateMessage(userCard)
      if (!isObservation(cardTokens) || span.shadowedTokenCount <= cardTokens ||
          postRetirementSpanTokens - cardTokens < episode.minTurnFoldSavedTokens) {
        state.lastFoldCheckedEndSeq = record.endSeq
        return
      }
      if (record.turn < turn - 1) {
        let laterTurnsTokens = 0
        for (let i = answerIdx + 1; i < nodes.length; i++) {
          const ev = await readEventForSurface(session, nodes[i])
          if (!current()) return
          if (!ev) return
          if (ev.data?.turn !== undefined && ev.data.turn >= turn) continue
          if (ev.seq === state.userSeq && i === nodes.length - 1) continue
          const projected = projectSurfaceNode(session, nodes[i], ev)
          if (isObservation(projected.tokens)) laterTurnsTokens += projected.tokens
        }
        if (postRetirementSpanTokens - cardTokens < Math.ceil(2.5 * laterTurnsTokens)) {
          state.lastFoldCheckedEndSeq = record.endSeq
          return
        }
      }
      if (!current()) return
      const minSeq = Math.min(...span.shadowedSeqs)
      const maxSeq = Math.max(...span.shadowedSeqs)
      const firstSeq = session.seq + 1
      const appended = session.append([
        ['compaction/prune', { shadowedRange: { start: minSeq, end: maxSeq }, shadowedSeqs: [...span.shadowedSeqs], shadowedTokenCount: span.shadowedTokenCount }],
        ['user/message', userCard, { surfaceOp: { op: 'replace', startSeq: span.startSeq, endSeq: span.endSeq }, sourceEventSeqs: [...span.shadowedSeqs] }],
      ])
      const result = Array.isArray(appended) ? appended[1] : undefined
      const { nodes: afterNodes, contentGeneration } = session.surface
      const confirmed = result?.seq === firstSeq &&
        result.type === 'user/message' &&
        result.surfaceOp?.op === 'replace' &&
        result.surfaceOp.startSeq === span.startSeq &&
        result.surfaceOp.endSeq === span.endSeq &&
        messageDigest(session.deriveEventMessage(result)) === messageDigest(userCard) &&
        afterNodes.includes(result.seq) &&
        !span.shadowedSeqs.some(s => afterNodes.includes(s)) &&
        contentGeneration !== generation
      if (confirmed) {
        state.lastFoldCheckedEndSeq = record.endSeq
        const folded = new Set(span.shadowedSeqs)
        if (state.pendingBrowse?.length) {
          for (const item of state.pendingBrowse) if (folded.has(item.seq)) item.retired = true
          state.pendingBrowse = state.pendingBrowse.filter(item => !item.retired)
        }
        const stats = statsFor(session, true)
        if (stats) recordStatsEffect(stats.management, span.shadowedTokenCount - cardTokens)
      } else {
        ctx.logger?.warn('Context staging could not confirm turn-fold replacement; evidence retained')
      }
    } catch (error) { ctx.logger?.warn('Context staging retained the completed turn process', error) }
  }
  async function retireReadbacks({ agent, turn, step, signal }) {
    const { session } = agent
    if (step !== 1 || !settingsFor(session).enabled || !settingsFor(session).autoStage) return
    const state = stateFor(session)
    const seq = session.seq, generation = session.surface.contentGeneration
    const current = () => active && states.get(session) === state && !isArchivedSession(session) && !state.compacting && !signal?.aborted &&
      !agent.inbox?.nextStep?.length && !agent.inbox?.nextTurn?.length && settingsFor(session).enabled &&
      settingsFor(session).autoStage && session.seq === seq && Number.isSafeInteger(generation) &&
      session.surface.contentGeneration === generation
    if (!current()) return
    try {
      const pending = readOptional(retirementPath(session))
      if (pending?.sessionId !== session.id || !isObservation(pending.turn) || pending.turn >= turn || !isObservation(pending.endSeq) || !pending.reads?.length) return
      if (Array.isArray(session.surface?.nodes)) {
        const live = new Set(session.surface.nodes)
        if (!pending.reads.some(r => isObservation(r?.seq) && live.has(r.seq))) return
      }
      if (!await ctx.sessions.flush(session) || !current()) return
      const [end] = await session.readEvents(pending.endSeq, pending.endSeq + 1)
      if (!current() || end?.seq !== pending.endSeq || end.type !== 'turn/end' ||
          end.data.turn !== pending.turn || end.data.reason.kind !== 'completed') return
      const outputs = []
      for (const { seq: observation, digest, reopen, originDigest } of pending.reads) {
        if (!isObservation(observation) || observation >= pending.endSeq || !digestPattern.test(digest)) return
        const original = await readPoint(session, observation)
        if (!current()) return
        if (!matchesPoint(original, digest) || original.event.data.turn !== pending.turn ||
            !matchesSurface(session, [{ event: original.event, displayDigest: digest }])) continue
        const { event, projected: message } = original
        const result = load(session, reopen.id).find(item => item.part === reopen.part)
        if (!result) continue
        const origin = locator(reopen.id, result)
        if (hash(JSON.stringify(origin)) !== originDigest) continue
        const content = await restoreDisplay(session, result)
        if (!current()) return
        const exact = reopen.pageBytes === undefined ? content : displayPage(keyFor(session), origin,
          content, reopen.selection, reopen.cursor, () => true, { pageBytes: reopen.pageBytes })
        if (messageDigest({ ...message, content: exact }) !== digest) continue
        const replacement = { ...message, content: pageOutput({ retired: true, reopen }) }
        const before = ctx.tokenMeter.estimateMessage(message)
        const after = ctx.tokenMeter.estimateMessage(replacement)
        if (isObservation(before) && isObservation(after) && before > after) outputs.push({ event, replacement, before })
      }
      if (!outputs.length || !current()) return
      replaceResults(session, outputs, generation, 'readback retirement')
    } catch (error) { ctx.logger?.warn('Context staging retained the historical readbacks', error) }
  }

  ctx.effect(() => () => { active = false })
  ctx.on('session/disposed', session => { states.delete(session); clearStats(session.id) })
  ctx.on('workspace/session-archived', ({ sessionId }) => {
    const session = ctx.sessions.get(sessionId)
    if (session) archivedStats.add(session)
    clearStats(sessionId)
  })
  ctx.on('workspace/session-unarchiving', ({ sessionId }) => archivedStats.delete(ctx.sessions.get(sessionId)))
  // Observe the normalized output before host Spill. A sub-dispatch log alone
  // cannot prove what the program inspected or what the model received.
  ctx.on('tools/post-execute', (exec, result, next) => {
    const call = states.get(exec.agent?.session)?.turn?.calls?.get(exec.rootCallId)
    if (!call?.ptc || call.unverified || result.isError) return next()
    if (exec.parent && approved.has(exec.name) && retainByTool.has(exec.name)) {
      const [block] = result.content
      if (result.content.length === 1 && block.type === 'text') {
        call.ptcSource = { id: exec.callId, parent: exec.parent.token, text: block.text }
      }
    } else if (!exec.parent) {
      const source = call.ptcSource
      delete call.ptcSource
      const [block, notice] = result.content
      if (source && source.id === call.dispatch?.subCallId && source.parent === exec.token && block?.type === 'text') {
        const text = block.text.endsWith('\n') ? block.text.slice(0, -1) : block.text
        const exact = result.content.length === 1 && (block.text === source.text || text === source.text)
        const truncated = result.content.length === 2 && notice.type === 'text' && notice.text === ptcTruncation &&
          text.length > 0 && source.text.startsWith(text)
        if (exact || truncated) call.ptcOutput = result.content
      }
    }
    return next()
  }, { prepend: true })
  ctx.on('tools/result', (exec, result) => {
    if (!exec.parent && exec.name === 'run_code') {
      const call = states.get(exec.agent?.session)?.turn?.calls?.get(exec.callId)
      if (call?.ptcOutput && !result.isError && ptcDisplayMatches(call.ptcOutput, result.content)) {
        call.ptcDisplay = hash(JSON.stringify(result.content))
      }
      if (call) delete call.ptcOutput
    }
    if (exec.parent || !result.additionalContexts?.length) return
    const batch = states.get(exec.agent?.session)?.readBatch
    if (!batch?.pending.has(exec.callId)) return
    try {
      for (const prompt of result.additionalContexts) batch.deferredTokens += promptTokens(ctx.tokenMeter, prompt)
    } catch { batch.deferredTokens = NaN }
  })
  // Run readback retirement before next() with prepend so completed prior-turn
  // readbacks shrink the surface before compaction-basic measures step pressure.
  // retireReadbacks still verifies durable turn/end completion, live session
  // identity, and archive status (including subagent ancestors) across awaits.
  ctx.on('agent/pre-step', async (payload, next) => {
    const { agent, signal } = payload
    await foldCompletedTurn(payload)
    await retireReadbacks(payload)
    if (episodeMode) await runEpisodePreStep(payload)
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const state = states.get(agent.session)
    const turn = state?.turn
    if (turn && turn.id === payload.turn) turn.signal = signal
    const paging = state?.paging
    if (paging && paging.id === payload.turn) paging.signal = signal
    await retireNavigation(payload, decision.messages)
    return decision
  }, { prepend: true })
  // Any request error makes the turn ineligible for readback retirement; the
  // native retry proceeds without a synthetic history entry.
  ctx.on('agent/request-error', async ({ agent, signal }, next) => {
    const turn = states.get(agent.session)?.turn
    if (turn && turn.signal === signal) {
      if (!episodeMode) turn.ineligible = true
      pauseBinding(turn, !episodeMode)
    }
    return next()
  }, { prepend: true })
  ctx.on('session/event', async (session, event) => {
    if (!active) return
    observeStats(session, event)
    const state = stateFor(session)
    observeNavigation(state, event)
    if (event.type === 'turn/start') state.paging = isObservation(event.data.turn) ? { id: event.data.turn } : undefined
    if (event.type === 'turn/end' && state.paging && state.paging.id === event.data.turn) state.paging = undefined
    if (event.type === 'assistant/message' && event.surfaceOp === 'append') {
      state.readBatch = readBatch(event.data)
    }
    const batch = state.readBatch
    if (batch && batch.turn === event.data.turn && batch.step === event.data.step) {
      if (event.type === 'tool/result' && event.surfaceOp === 'append') {
        const { message, interrupted, error } = event.data
        const callId = message.source.callId
        const prepared = batch.pending.get(callId)?.prepared
        const turn = state.turn?.id === batch.turn ? state.turn : undefined
        const paging = state.paging?.id === batch.turn ? state.paging : undefined
        if (prepared && (turn || (paging && prepared.next)) && typeof message.id === 'string' && !interrupted && !error &&
            message.isError === false && hash(JSON.stringify(message.content)) === prepared.display) {
          const digest = messageDigest(message)
          if (paging && prepared.next) {
            paging.unserved ??= new Map()
            paging.unserved.set(message.id, { digest, next: prepared.next })
          }
          if (turn) {
            if (prepared.retain) {
              turn.retainedSeqs ??= new Set()
              turn.retainedSeqs.add(event.seq)
            }
            turn.unserved ??= new Map()
            const { trace: details, reopen, originDigest } = prepared
            const trace = { ...details, seq: event.seq, delivery: 'unserved' }
            turn.trace ??= []
            turn.trace.push(trace)
            turn.unserved.set(message.id, { seq: event.seq, digest, trace, reopen, originDigest,
              ...(episodeMode ? { step: batch.step,
                cardKey: reopen?.id ? `card:${reopen.id}#${reopen.part}` : undefined,
                estimatedTokens: ctx.tokenMeter.estimateMessage(message) } : {}) })
          }
        }
        batch.pending.delete(callId)
      }
      if (event.type === 'step/end') state.readBatch = undefined
    }
    const admitsRequirement = event.type === 'user/message' && event.surfaceOp === 'append' && isRequirement(event.data)
    if (event.type === 'user/message' && event.surfaceOp === 'append') {
      if (isHistoryEntry(event.data)) {
        state.entryGeneration = session.surface.contentGeneration
        state.entryPresent = true
        return
      }
      if (admitsRequirement) state.userSeq = event.seq
    }
    if (event.type === 'compaction/start') state.compacting = true
    if (event.type === 'compaction/end' || event.type === 'session/end-seed') {
      state.compacting = false
      state.noHistory = false
    }
    const settings = settingsFor(session)
    if (event.type === 'turn/start') state.turn = settings.enabled && settings.autoStage ? { id: event.data.turn, turnStartUserSeq: state.userSeq } : undefined
    if (admitsRequirement && state.turn &&
        !state.turn.sources?.length && !state.turn.answer && state.turn.step === undefined) {
      state.turn.turnStartUserSeq = event.seq
    }
    const turn = state.turn
    let ordinaryFailure = false
    if (turn) {
      const { type, data, surfaceOp } = event
      if (type === 'tool/result' && surfaceOp === 'append') {
        const id = data.message?.source?.callId
        const call = turn.retirementCalls?.get(id)
        const owned = typeof id === 'string' && id.length > 0 && Number.isSafeInteger(data.step) &&
          data.turn === turn.id && data.step === turn.step && call?.step === data.step
        ordinaryFailure = owned && call.name !== 'run_code' && call.name !== phaseToolName &&
          !turn.selection && !turn.registrationCall && data.message?.role === 'tool' &&
          data.message.isError === true && !data.interrupted &&
          (!data.error || (typeof data.error === 'object' &&
            ((data.error.name === 'FsError' && data.error.code === 'FS_NOT_FOUND') ||
             (data.error.name === 'SandboxUnavailableError' && data.error.code === 'SANDBOX_UNAVAILABLE') ||
             (data.error.name === 'ToolArgsError' && data.error.code === 'INVALID_ARGS') ||
             ((call.name === 'grep' || call.name === 'glob') && data.error.name === 'SearchError' &&
              data.error.code === 'SEARCH_INVALID_PATTERN') ||
             (mcpToolPattern.test(call.name) && data.error.name === 'McpToolError' &&
              data.error.code === 'MCP_TOOL_ERROR')))) &&
          Array.isArray(data.message.content) && data.message.content.length > 0 &&
          data.message.content.every(block => block?.type === 'text' && typeof block.text === 'string')
        if (!owned || data.message?.role !== 'tool') {
          if (!episodeMode || call?.name === readToolName || data.message?.role !== 'tool') turn.keepReads = true
        }
        if (call !== undefined) turn.retirementCalls.set(id, null)
      }
      if (type === 'compaction/start') {
        pauseBinding(turn, false)
        if (episodeMode) { turn.epCalls?.clear(); turn.browseArgs?.clear() }
      } else if (type === 'assistant/attempt' ||
          (type === 'agent/inbox/spliced' && data.inserted?.some(isRequirement)) ||
          (admitsRequirement && (turn.trace?.length || turn.registrationCall)) ||
          ((type === 'tool/result' || type === 'assistant/message') && surfaceOp === 'append' &&
            (data.interrupted || data.error || data.message?.isError))) {
        const keepOnEpisode = episodeMode && (type === 'assistant/attempt' ||
          (type === 'tool/result' && surfaceOp === 'append'))
        pauseBinding(turn, !ordinaryFailure && !keepOnEpisode)
      }
      if (type === 'step/start') {
        turn.step = data.step
        turn.registrationCall = undefined
        if (turn.conclusion) pauseBinding(turn)
      }
      if (type === 'assistant/message' && surfaceOp === 'append') {
        const calls = data.message.content.filter(block => block.type === 'tool-call')
        if (data.turn === turn.id && calls.length > 0) turn.hadToolCalls = true
        const finishChunk = data.stream?.at(-1)?.chunk
        const okMsg = data.turn === turn.id && data.message.role === 'assistant' &&
          !data.interrupted && !data.error && !data.message.isError &&
          finishChunk?.type === 'finish' && (finishChunk.reason?.kind === 'stop' || finishChunk.reason?.kind === 'tool-calls')
        turn.retirementCalls ??= new Map()
        for (const call of calls) {
          if (data.message.role !== 'assistant' || data.interrupted || data.error || data.message.isError ||
              typeof call.id !== 'string' || !call.id || typeof call.name !== 'string' || !call.name ||
              !Number.isSafeInteger(data.step) || turn.retirementCalls.has(call.id) || data.turn !== turn.id || data.step !== turn.step) {
            turn.keepReads = true
            if (typeof call.id === 'string') turn.retirementCalls.set(call.id, null)
          } else turn.retirementCalls.set(call.id, { step: data.step, name: call.name })
        }
        const registration = calls.length === 1 && calls[0].name === phaseToolName
        if (calls.length && (turn.selection || (!registration && calls.some(call => call.name === phaseToolName)))) pauseBinding(turn)
        if (registration && !data.interrupted && !data.error && !data.message.isError) turn.registrationCall = calls[0].id
        turn.browseCalls ??= new Set()
        for (const call of calls) {
          const validCall = typeof call.id === 'string' && call.id && typeof call.name === 'string' && call.name
          if (call.name === browseToolName) {
            turn.browseCalls.add(call.id)
            if (episodeMode && validCall && okMsg) { turn.browseArgs ??= new Map(); turn.browseArgs.set(call.id, call.arguments) }
          } else if (episodeMode && validCall && okMsg) {
            state.leftBrowseStep = { turn: turn.id, step: data.step }
          }
          if (episodeMode && validCall && !data.interrupted && !data.error && !data.message.isError && data.turn === turn.id) {
            turn.epCalls ??= new Map()
            turn.epCalls.set(call.id, { name: call.name, arguments: call.arguments, step: data.step })
          }
        }
      }
      if (episodeMode && type === 'tool/result' && surfaceOp === 'append') {
        const resCallId = data.message?.source?.callId
        if (typeof resCallId === 'string' && data.turn === turn.id && (data.error || data.interrupted || data.message?.isError)) {
          turn.epCalls?.delete(resCallId)
          turn.browseArgs?.delete(resCallId)
        }
      }
      if (type === 'tool/result' && surfaceOp === 'append' && !data.error && !data.interrupted && !data.message?.isError && turn.browseCalls?.delete(data.message.source?.callId)) {
        turn.trace ??= []
        const trace = { kind: 'browse', seq: event.seq, delivery: 'unserved' }
        turn.trace.push(trace)
        const browseDigest = messageDigest(data.message)
        turn.browseUnserved ??= new Map()
        turn.browseUnserved.set(data.message.id ?? data.message.source.callId, { trace, digest: browseDigest })
        const browseCallId = data.message.source?.callId
        if (episodeMode && turn.browseArgs?.has(browseCallId)) {
          const rawArgs = turn.browseArgs.get(browseCallId)
          turn.browseArgs.delete(browseCallId)
          try {
            const parsedArgs = rawArgs ? JSON.parse(rawArgs) : {}
            const page = directoryDisplay(event)
            const cleanEntries = Array.isArray(page?.entries) && page.entries.every(entry =>
              ['branch', 'merge'].includes(entry.kind) ||
              (entry.kind === 'observation' && entry.status !== 'unconfirmed' &&
                Array.isArray(entry.gaps) && entry.gaps.every(gap => gap === 'source_extent_unknown')))
            if (page?.snapshot && page.missingRecords === 0 && cleanEntries) {
              state.pendingBrowse ??= []
              state.pendingBrowse.push({
                seq: event.seq, digest: browseDigest, turn: turn.id, step: data.step,
                delivered: false, consumed: false, retired: false,
                reopen: { snapshot: parsedArgs.snapshot ?? page.snapshot, parent: parsedArgs.parent ?? 'root',
                  ...(parsedArgs.cursor === undefined ? {} : { cursor: parsedArgs.cursor }),
                  ...(parsedArgs.limit === undefined ? {} : { limit: parsedArgs.limit }) },
              })
              if (state.pendingBrowse.length > 100) state.pendingBrowse.splice(0, state.pendingBrowse.length - 100)
            }
          } catch {}
        }
      }
      if (type === 'assistant/message' && surfaceOp === 'append') {
        const blocks = data.message.content.filter(block => block.type !== 'reasoning')
        const finish = data.stream?.at(-1)?.chunk
        const okFinish = data.turn === turn.id && data.message.role === 'assistant' &&
          !data.interrupted && !data.error && !data.message.isError &&
          finish?.type === 'finish' && (finish.reason?.kind === 'stop' || finish.reason?.kind === 'tool-calls')
        if (finish?.type === 'finish' && finish.reason?.kind === 'max-tokens') pauseBinding(turn)
        turn.readReply = blocks.length > 0 && blocks.every(block => block.type === 'text') &&
          blocks.some(block => block.text.trim()) && finish?.type === 'finish' && finish.reason?.kind === 'stop' ? data.step : undefined
        if (turn.readReply !== undefined) turn.answer = event
        if (episodeMode && okFinish) {
          for (const source of turn.sources ?? []) if (source.delivered && !source.consumed) source.consumed = true
          for (const browse of state.pendingBrowse ?? []) if (browse.delivered && !browse.consumed) browse.consumed = true
          const hasCalls = blocks.some(block => block.type === 'tool-call')
          if (hasCalls) {
            const visibleText = blocks.filter(block => block.type === 'text').map(block => block.text).join('\n')
            if (isSubstantialSummary(visibleText, episode.minSummaryTextChars)) {
              turn.epTriggers ??= {}
              turn.epTriggers.substantialText = true
              turn.epTriggers.b3Step = data.step
            }
          }
          const usage = modelInputUsage(data)
          if (usage.input !== null && turn.prevInputTokens !== undefined &&
              (turn.stepAddedHeuristic ?? 0) >= 500 && (turn.stepRemovedHeuristic ?? 0) === 0) {
            const delta = usage.input - turn.prevInputTokens - (turn.prevOutputTokens ?? 0)
            if (delta > 0) {
              const observed = Math.min(3, Math.max(1, delta / turn.stepAddedHeuristic))
              turn.densityRatio = turn.densityRatio === undefined ? observed : 0.5 * turn.densityRatio + 0.5 * observed
            }
          }
          if (usage.input !== null) {
            turn.prevInputTokens = usage.input
            turn.prevOutputTokens = tokenCount(readStreamUsage(data)?.outputTokens) ?? 0
            turn.stepAddedHeuristic = 0
            turn.stepRemovedHeuristic = 0
          }
        }
      }
      if (type === 'step/end') {
        turn.closedStep = data.step
        if (episodeMode) { turn.epCalls?.clear(); turn.browseArgs?.clear() }
      }
    }
    if (settings.enabled && settings.autoStage) observeAnswer(state.turn, event, config, approved, ctx, ordinaryFailure, episodeMode)
    else state.turn = undefined
    if (episodeMode && settings.enabled && settings.autoStage) observeEpisodeEvent(session, state, state.turn, event)
    if (event.type === 'turn/end' && state.turn?.id === event.data.turn) {
      const pending = state.turn
      pending.ended = true
      const candidate = pending.conclusion
      if (candidate && event.data.reason?.kind === 'completed' &&
          pending.selection === candidate.selection && state.userSeq === candidate.card.requirement && !candidate.signal?.aborted) {
        try {
          const generation = session.surface.contentGeneration
          if (!await ctx.sessions.flush(session)) throw new Error('Session flush failed')
          const [end] = await session.readEvents(event.seq, event.seq + 1)
          const [answer] = await session.readEvents(candidate.card.answer.seq, candidate.card.answer.seq + 1)
          if (candidate.card.correction) {
            const { seq, digest } = candidate.selection.previousAnswer
            const [previous] = await session.readEvents(seq, seq + 1)
            const target = loadConclusion(session, candidate.card.correction.corrects)
            if (previous?.seq !== seq || previous.type !== 'assistant/message' ||
                messageDigest(previous.data.message) !== digest || target.answer.digest !== digest) {
              throw new Error('Original conclusion receipt changed')
            }
          }
          if (!active || states.get(session) !== state || state.turn !== pending || pending.selection !== candidate.selection ||
              state.userSeq !== candidate.card.requirement || candidate.signal?.aborted ||
              session.surface.contentGeneration !== generation || end?.seq !== event.seq || end.type !== 'turn/end' || end.data.turn !== pending.id ||
              end.data.reason?.kind !== 'completed' || answer?.seq !== candidate.card.answer.seq || answer.type !== 'assistant/message' || answer.data.turn !== pending.id ||
              messageDigest(answer.data.message) !== candidate.card.answer.digest ||
              !matchesSurface(session, [{ event: pending.answer, displayDigest: candidate.card.answer.digest }])) throw new Error('Conclusion receipt changed')
          save(conclusionPath(session, candidate.card.answer.seq), { sessionId: session.id, card: candidate.card }, { exclusive: true, reuse: true })
        } catch (error) { ctx.logger?.warn('Context staging could not publish the conclusion', error) }
      }
    }
  })
  const cardUuidScanPattern = /\bcs-file-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/g
  async function* wrapCompactionStream(iter, session, requestTextChars) {
    let maxIndex = -1
    let hasNonWhitespace = false
    let injected = false
    const seenIds = new Set()
    const seenDeltaBlocks = new Set()
    const tails = new Map()
    const scanText = (text, idx, isDelta) => {
      if (typeof text !== 'string' || !text) return
      if (!hasNonWhitespace && /\S/.test(text)) hasNonWhitespace = true
      if (isDelta) {
        const prev = tails.get(idx) ?? ''
        const window = prev + text
        if (window.includes('cs-file-')) {
          for (const match of window.matchAll(cardUuidScanPattern)) seenIds.add(match[0])
        }
        tails.set(idx, window.length > 64 ? window.slice(-64) : window)
      } else if (text.includes('cs-file-')) {
        for (const match of text.matchAll(cardUuidScanPattern)) seenIds.add(match[0])
      }
    }
    for await (const chunk of iter) {
      if (typeof chunk?.index === 'number' && chunk.index > maxIndex) maxIndex = chunk.index
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
        seenDeltaBlocks.add(chunk.index)
        scanText(chunk.text, chunk.index, true)
      } else if (chunk?.type === 'block-end') {
        tails.delete(chunk.index)
        if (chunk.block?.type === 'text' && typeof chunk.block.text === 'string' && !seenDeltaBlocks.has(chunk.index)) {
          scanText(chunk.block.text, chunk.index, false)
        }
      } else if (chunk?.type === 'finish' && !injected && chunk.reason?.kind !== 'error' && chunk.reason?.kind !== 'aborted' && hasNonWhitespace) {
        try {
          const suffix = buildCompactionCardIndex({ records: captureDirectory(session).records, seenIds })
          if (suffix && requestTextChars > 4 * Buffer.byteLength(suffix)) {
            const nextIdx = maxIndex + 1
            yield { type: 'block-start', index: nextIdx, blockType: 'text' }
            yield { type: 'text-delta', index: nextIdx, text: suffix }
            yield { type: 'block-end', index: nextIdx, block: { type: 'text', text: suffix } }
            injected = true
          }
        } catch { /* never break host compaction on UUID guard errors */ }
      }
      yield chunk
    }
  }
  ctx.on('llm/stream', (request, next) => {
    const session = request.sessionId && ctx.sessions.get(request.sessionId)
    if (request?.purpose === 'compaction') {
      const upstream = next()
      if (!session || !settingsFor(session).enabled) return upstream
      const requestTextChars = (request.messages ?? []).reduce((sum, msg) =>
        sum + (Array.isArray(msg?.content) ? msg.content.reduce((s, b) => s + (typeof b?.text === 'string' ? b.text.length : 0), 0)
          : typeof msg?.content === 'string' ? msg.content.length : 0), 0)
      if (typeof upstream?.[Symbol.asyncIterator] === 'function') {
        return wrapCompactionStream(upstream, session, requestTextChars)
      }
      if (typeof upstream?.then === 'function') {
        return upstream.then(resolved =>
          typeof resolved?.[Symbol.asyncIterator] === 'function'
            ? wrapCompactionStream(resolved, session, requestTextChars)
            : resolved)
      }
      return upstream
    }
    const state = session && states.get(session)
    const paging = state?.paging
    if (paging?.unserved?.size && request.signal && request.signal === paging.signal && !request.signal.aborted) {
      for (const message of request.messages) {
        const expected = paging.unserved.get(message.id)
        if (expected && message.role === 'tool' && messageDigest(message) === expected.digest) {
          recordContinuation(paging, expected.next)
          paging.unserved.delete(message.id)
        }
        if (!paging.unserved.size) break
      }
    }
    const turn = state?.turn
    const outstanding = turn?.unserved
    if (turn && !turn.ended && request.signal && request.signal === turn.signal && !request.signal.aborted) {
      if (turn.browseUnserved?.size) for (const message of request.messages) {
        const key = message.id ?? message.source?.callId
        const browse = turn.browseUnserved?.get(key)
        if (browse && messageDigest(message) === browse.digest) {
          browse.trace.delivery = 'served'
          turn.browseUnserved.delete(key)
          if (episodeMode) {
            const pending = state.pendingBrowse?.find(item => item.seq === browse.trace.seq)
            if (pending) pending.delivered = true
          }
        }
      }
      if (!turn.ineligible && turn.sources?.some(source => !source.delivered)) {
        const messages = new Map(request.messages.filter(message => message.role === 'tool').map(message => [message.source?.callId, message]))
        for (const source of turn.sources) {
          const callId = source.event.data.message.source.callId
          if (messageDigest(messages.get(callId)) === source.displayDigest) source.delivered = true
        }
      }
      if (!outstanding?.size) return next()
      for (let index = request.messages.length - 1; index >= 0 && outstanding.size; index--) {
        const message = request.messages[index]
        const expected = outstanding.get(message.id)
        if (expected && message.role === 'tool' && messageDigest(message) === expected.digest) {
          expected.trace.delivery = 'served'
          if (expected.reopen && !turn.keepReads) {
            const { seq, digest, reopen, originDigest, step, cardKey, estimatedTokens } = expected
            turn.reads ??= []
            turn.reads.push({ seq, digest, reopen, originDigest,
              ...(episodeMode ? { step: step ?? turn.step, cardKey, estimatedTokens } : {}) })
          }
          outstanding.delete(message.id)
        }
      }
    }
    return next()
  })
  ctx.on('agent/turn-stopping', async payload => {
    const { agent, turn, signal } = payload
    const session = agent?.session, state = session && states.get(session), pending = state?.turn
    const settings = settingsFor(session)
    if (pending?.id === turn && pending.selection && pending.answer && pending.readReply === pending.closedStep &&
        !pending.ended && !state.compacting && !signal?.aborted &&
        !agent.inbox?.nextStep?.length && !agent.inbox?.nextTurn?.length && state.userSeq === pending.selection.requirement) {
      const selection = pending.selection, seq = session.seq, generation = session.surface.contentGeneration
      const stable = () => state.turn === pending && pending.selection === selection && !pending.ended &&
        !state.compacting && !signal?.aborted && !agent.inbox?.nextStep?.length && !agent.inbox?.nextTurn?.length &&
        state.userSeq === selection.requirement && session.seq === seq && session.surface.contentGeneration === generation
      try {
        if (await ctx.sessions.flush(session) && stable()) {
          for (const citation of selection.citations) {
            const result = load(session, citation.id).find(item => item.part === citation.part && item.seq === citation.observation && item.digest === citation.version)
            if (!result) throw new Error('Citation unavailable')
            await restoreDisplay(session, result)
            if (!stable()) throw new Error('Investigation changed')
          }
          const trace = pending.trace.filter(item => item.seq > selection.requirement)
          pending.conclusion = { selection, signal, card: { kind: 'conclusion',
            requirement: selection.requirement, entry: trace[0].seq, trace, citations: selection.citations,
            openItems: selection.openItems, answer: { seq: pending.answer.seq, digest: messageDigest(pending.answer.data.message) },
            ...(selection.correction ? { correction: selection.correction } : {}) } }
        }
      } catch (error) { ctx.logger?.warn('Context staging could not verify the conclusion', error) }
    }
    await stageFreshResults(payload, state, pending, settings)
    if (active && settings.enabled && settings.autoStage && states.get(session) === state && state?.turn === pending &&
        pending?.id === turn && !pending.keepReads && !pending.ended &&
        !Array.from(pending.retirementCalls?.values() ?? []).some(Boolean) &&
        !state.compacting && !signal?.aborted && !agent.inbox?.nextStep?.length && !agent.inbox?.nextTurn?.length &&
        pending.readReply !== undefined && pending.readReply === pending.closedStep && pending.reads?.length) {
      // The stop hook can still be followed by steering or cancellation. The
      // next turn's prepended pre-step checks the exact completed event before
      // replacing (ahead of compaction-basic pressure measurement).
      const remainingReads = episodeMode
        ? pending.reads.map(({ seq, digest, reopen, originDigest }) => ({ seq, digest, reopen, originDigest }))
        : pending.reads
      if (remainingReads.length) try { save(retirementPath(session), { sessionId: session.id, turn, endSeq: session.seq, reads: remainingReads }) } catch (error) {
        ctx.logger?.warn('Context staging retained the historical readbacks', error)
      }
    }
    if (episodeMode && episode.turnFold && approved.size > 0 && pending?.hadToolCalls === true &&
        active && settings.enabled && settings.autoStage && states.get(session) === state && state?.turn === pending &&
        pending?.id === turn && !pending.ended && !state.compacting && !signal?.aborted &&
        !agent.inbox?.nextStep?.length && !agent.inbox?.nextTurn?.length &&
        pending.answer && pending.readReply !== undefined && pending.readReply === pending.closedStep &&
        isObservation(pending.turnStartUserSeq ?? state.userSeq)) {
      try {
        save(turnFoldPath(session), {
          sessionId: session.id, turn, endSeq: session.seq,
          userSeq: pending.turnStartUserSeq ?? state.userSeq,
          answerSeq: pending.answer.seq,
          answerDigest: messageDigest(pending.answer.data.message),
          retainedSeqs: [...(pending.retainedSeqs ?? [])],
        })
      } catch (error) {
        ctx.logger?.warn('Context staging retained the turn-fold descriptor', error)
      }
    }
  })
  function recordPinned(turn, targetKey) {
    if (!targetKey) return
    turn.pinnedTargets ??= new Set()
    if (turn.pinnedTargets.size < 256) turn.pinnedTargets.add(targetKey)
  }
  function pruneSealedHistory(turn, readingStep) {
    if (turn.sealedTargets) {
      for (const [key, step] of turn.sealedTargets.entries()) {
        if (readingStep - step > episode.pinSteps) turn.sealedTargets.delete(key)
      }
      while (turn.sealedTargets.size > 256) turn.sealedTargets.delete(turn.sealedTargets.keys().next().value)
    }
    if (turn.sealedCardTargets) {
      for (const [key, info] of turn.sealedCardTargets.entries()) {
        if (readingStep - info.readingStep > episode.pinSteps) turn.sealedCardTargets.delete(key)
      }
      while (turn.sealedCardTargets.size > 256) turn.sealedCardTargets.delete(turn.sealedCardTargets.keys().next().value)
    }
  }
  function observeEpisodeEvent(session, state, turn, event) {
    const { type, data, surfaceOp } = event
    if (type === 'plugin:timeline/tree' && data?.sessionId === session.id && data.tree) {
      const { changed, next } = diffTimelineDone(state.timelineStatuses ?? new Map(), data.tree)
      state.timelineStatuses = next
      if (changed && turn) { turn.epTriggers ??= {}; turn.epTriggers.timelineDone = true; turn.epTriggers.b3Step = turn.step ?? 1 }
      return
    }
    if (type === 'todo/write' && Array.isArray(data?.todos)) {
      const { changed, next } = diffTodoCompleted(state.todoStatuses ?? new Map(), data.todos)
      state.todoStatuses = next
      if (changed && turn) { turn.epTriggers ??= {}; turn.epTriggers.todoCompleted = true; turn.epTriggers.b3Step = turn.step ?? 1 }
      return
    }
    if (!turn) return
    if (type === 'tool/result' && surfaceOp === 'append' && data.turn === turn.id &&
        !data.interrupted && !data.error && !data.message?.isError) {
      const callId = data.message.source?.callId
      const call = turn.epCalls?.get(callId)
      if (!call) return
      turn.epCalls.delete(callId)
      if (data.step !== call.step) return
      const sshCmd = extractSshCommand(call.name, call.arguments)
      if (sshCmd) {
        turn.recentSshByServer ??= new Map()
        turn.recentSshByServer.delete(sshCmd.server)
        turn.recentSshByServer.set(sshCmd.server, sshCmd.command)
        while (turn.recentSshByServer.size > 16) turn.recentSshByServer.delete(turn.recentSshByServer.keys().next().value)
      }
      const wrapper = isWrapperTool(call.name)
      const unservedEntry = call.name === readToolName ? turn.unserved?.get(data.message.id) : undefined
      const resolvedCard = unservedEntry?.reopen?.id ? { id: unservedEntry.reopen.id, part: unservedEntry.reopen.part } : undefined
      const fullText = (data.message.content ?? []).filter(b => b?.type === 'text').map(b => b.text).join('\n')
      const est = ctx.tokenMeter.estimateMessage(data.message)
      if (isObservation(est)) turn.stepAddedHeuristic = (turn.stepAddedHeuristic ?? 0) + est
      const target = wrapper ? null : parseReadTarget(call.name, call.arguments, data.meta, turn.recentSshByServer, resolvedCard)
      const latest = turn.sources?.at(-1)
      if (latest && latest.event.seq === event.seq) {
        latest.seq = event.seq
        latest.isWrapper = wrapper
        if (wrapper) {
          latest.skipStage = true
        } else {
          latest.targetKey = target?.targetKey ?? `tool:${latest.name}`
          latest.label = target?.label ?? latest.name
          latest.range = target?.range
          latest.estimatedTokens = isObservation(est) ? est : 0
          if (turn.lastReadingStep !== data.step) {
            turn.readingStepCount = (turn.readingStepCount ?? 0) + 1
            turn.lastReadingStep = data.step
          }
          if (latest.name === 'read' && target?.range) {
            const editedAt = turn.editedStepByPath?.get(latest.targetKey)
            for (const older of turn.sources) {
              if (older === latest || older.sealed || older.name !== 'read' || older.targetKey !== latest.targetKey) continue
              if (editedAt !== undefined && older.step < editedAt && latest.step >= editedAt) continue
              if (rangesSupersede(older, latest)) {
                older.superseded = true
                older.supersededBySeq = latest.seq
              }
            }
          }
        }
      } else if (call.name === readToolName && !wrapper && unservedEntry?.cardKey) {
        if (turn.lastReadingStep !== data.step) {
          turn.readingStepCount = (turn.readingStepCount ?? 0) + 1
          turn.lastReadingStep = data.step
        }
      }
      const readingStep = turn.readingStepCount ?? 0
      // Re-read pinning: if a recently sealed target or card part is re-opened within pinSteps non-wrapper reading steps, pin for this turn.
      if (call.name === 'read' && target?.targetKey && turn.sealedTargets?.has(target.targetKey)) {
        if (readingStep - turn.sealedTargets.get(target.targetKey) <= episode.pinSteps) {
          recordPinned(turn, target.targetKey)
        }
      } else if (call.name === readToolName && target?.targetKey?.startsWith('card:')) {
        const lookupKey = target.targetKey.slice(5)
        const mapped = turn.sealedCardTargets?.get(lookupKey) ?? (target.cardId ? turn.sealedCardTargets?.get(target.cardId) : undefined)
        if (mapped && readingStep - mapped.readingStep <= episode.pinSteps) {
          recordPinned(turn, mapped.targetKey)
        }
      }
      if (isWriteTool(call.name)) {
        turn.epTriggers ??= {}
        if (data.step > (turn.epTriggers.b1Step ?? -1)) delete turn.epTriggers.verifySuccess
        turn.epTriggers.writeSuccess = true
        turn.epTriggers.b1Step = data.step
        const editedPaths = extractEditedPaths(call.name, call.arguments)
        if (!turn.epTriggers.verifySuccess && editedPaths.length) {
          turn.epTriggers.editedPaths ??= new Set()
          for (const p of editedPaths) turn.epTriggers.editedPaths.add(p)
        }
        // Clear superseded markers on edited files and record edit step so post-edit reads don't supersede pre-edit reads.
        if (editedPaths.length) {
          turn.editedStepByPath ??= new Map()
          const editedSet = new Set(editedPaths.map(p => `path:${p}`))
          for (const key of editedSet) turn.editedStepByPath.set(key, data.step)
          for (const src of turn.sources ?? []) if (src.superseded && editedSet.has(src.targetKey)) { src.superseded = false; delete src.supersededBySeq }
        }
      } else if (call.name === 'bash' && isBashVerificationSuccess(call.arguments, fullText, episode.compiledVerifyPatterns)) {
        turn.epTriggers ??= {}
        turn.epTriggers.verifySuccess = true
        turn.epTriggers.b1Step = data.step
        delete turn.epTriggers.editedPaths
      }
    }
  }
  async function retireBrowsePages({ agent, turn, step, signal }, state) {
    const session = agent.session
    if (!state?.pendingBrowse?.length) return
    const candidates = state.pendingBrowse.filter(item => {
      if (item.retired || !item.consumed) return false
      if (step === 1 && item.turn < turn) return true
      const left = state.leftBrowseStep
      return Boolean(left && (left.turn > item.turn || (left.turn === item.turn && left.step > item.step)))
    })
    if (!candidates.length) return
    const seq = session.seq, generation = session.surface.contentGeneration
    const current = () => active && states.get(session) === state && !isArchivedSession(session) && !state.compacting &&
      !signal?.aborted && !agent.inbox?.nextStep?.length && !agent.inbox?.nextTurn?.length &&
      settingsFor(session).enabled && settingsFor(session).autoStage &&
      session.seq === seq && Number.isSafeInteger(generation) && session.surface.contentGeneration === generation
    if (!current()) return
    try {
      if (!await ctx.sessions.flush(session) || !current()) return
      const outputs = []
      const retiredItems = []
      for (const item of candidates) {
        const original = await readPoint(session, item.seq)
        if (!current()) return
        if (!matchesPoint(original, item.digest) || !matchesSurface(session, [{ event: original.event, displayDigest: item.digest }])) {
          if (original) item.retired = true
          continue
        }
        try {
          const reopened = browseDirectory(session, item.reopen)
          if (JSON.stringify(pageOutput(reopened)) !== JSON.stringify(original.projected.content)) {
            item.retired = true
            continue
          }
        } catch {
          item.retired = true
          continue
        }
        const replacement = { ...original.projected, content: pageOutput({ retired: true, reopen: item.reopen }) }
        const before = ctx.tokenMeter.estimateMessage(original.projected)
        const after = ctx.tokenMeter.estimateMessage(replacement)
        if (isObservation(before) && isObservation(after) && after < before) {
          outputs.push({ event: original.event, replacement, before, saved: before - after })
          retiredItems.push(item)
        } else if (isObservation(before) && isObservation(after)) {
          item.retired = true
        }
      }
      if (!outputs.length || !current()) {
        state.pendingBrowse = state.pendingBrowse.filter(item => !item.retired)
        return
      }
      const verified = replaceResults(session, outputs, generation, 'navigation retirement')
      retiredItems.forEach((item, index) => {
        if (verified?.[index] === true) {
          item.retired = true
          if (state.turn) state.turn.stepRemovedHeuristic = (state.turn.stepRemovedHeuristic ?? 0) + outputs[index].saved
        }
      })
      state.pendingBrowse = state.pendingBrowse.filter(item => !item.retired)
    } catch (error) { ctx.logger?.warn('Context staging retained the directory pages', error) }
  }
  async function runEpisodePreStep(payload) {
    const { agent, turn, step, signal } = payload
    const session = agent?.session
    const state = session && states.get(session)
    const preStepCurrent = () => {
      if (!active || !session || !state || states.get(session) !== state) return false
      if (state.compacting || signal?.aborted || isArchivedSession(session)) return false
      if (agent.inbox?.nextStep?.length || agent.inbox?.nextTurn?.length) return false
      const s = settingsFor(session)
      return Boolean(s?.enabled && s?.autoStage)
    }
    if (!preStepCurrent()) return
    await retireBrowsePages(payload, state)
    if (!preStepCurrent()) return
    const pending = state.turn
    if (!pending || pending.id !== turn || pending.ended || step <= 1) return
    const rawTriggers = pending.epTriggers
    const triggers = rawTriggers ? {
      ...rawTriggers,
      ...(rawTriggers.editedPaths ? { editedPaths: new Set(rawTriggers.editedPaths) } : {}),
    } : {}
    const surfaceNodes = Array.isArray(session.surface?.nodes) ? new Set(session.surface.nodes) : null
    if (surfaceNodes) {
      for (const source of pending.sources ?? []) {
        if (!source.sealed && !surfaceNodes.has(source.event.seq)) source.skipStage = true
        if (source.superseded && source.supersededBySeq && !surfaceNodes.has(source.supersededBySeq)) {
          source.superseded = false
          delete source.supersededBySeq
        }
      }
    }
    const activeSources = !pending.ineligible && pending.sources?.length ? pending.sources : []
    if (!activeSources.some(item => !item.sealed && !item.skipStage && !item.isWrapper)) {
      if (pending.epTriggers === rawTriggers && rawTriggers) pending.epTriggers = {}
      return
    }
    const route = session.requestContext?.()
    const header = session.requestHeader?.()
    let hostCompactionConfig
    try { hostCompactionConfig = ctx.get?.('compaction')?.config } catch { /* ignore failing host compaction service lookup */ }
    const hostPolicy = resolveHostCompactionPolicy(hostCompactionConfig, route)
    const effectiveEpisode = {
      ...episode,
      ...(config.episode?.thresholdRatio === undefined && hostPolicy.thresholdRatio !== undefined ? { thresholdRatio: hostPolicy.thresholdRatio } : {}),
      ...(config.episode?.headroomTokens === undefined && hostPolicy.headroomTokens !== undefined ? { headroomTokens: hostPolicy.headroomTokens } : {}),
    }
    const estThreshold = estimateThresholdTokens({ contextWindow: route?.contextWindow, maxTokens: header?.config?.maxTokens, settings: effectiveEpisode })
    let measuredTotal = null
    try {
      const rawMeasured = ctx.tokenMeter.measure?.(session, header)?.totalTokens
      if (isObservation(rawMeasured)) measuredTotal = rawMeasured
    } catch { /* fallback to open-working-set cap without host pressure measurement */ }

    // Explicit context_staging_read readbacks stay verbatim for the whole turn (readOnly occupancy only)
    // and are retired on the next turn's step 1 by foldCompletedTurn / retireReadbacks, avoiding mid-turn thrashing.
    const liveRead = item => item.cardKey && (!surfaceNodes || surfaceNodes.has(item.seq))
    const activeReads = (pending.reads ?? []).filter(liveRead)
    const unservedReads = Array.from(pending.unserved?.values() ?? []).filter(liveRead)
    const unified = [
      ...activeSources.map(item => (item.seq === undefined ? { ...item, seq: item.event.seq } : item)),
      ...activeReads.map(item => ({ seq: item.seq, step: item.step ?? 0, targetKey: item.cardKey,
        estimatedTokens: item.estimatedTokens ?? 0, sealed: false, readOnly: true, label: item.cardKey })),
      ...unservedReads.map(item => ({ seq: item.seq, step: item.step ?? 0, targetKey: item.cardKey,
        estimatedTokens: item.estimatedTokens ?? 0, sealed: false, readOnly: true, label: item.cardKey })),
    ]
    const { selected, reason } = selectEntriesToSeal({
      entries: unified, currentStep: step, triggers,
      pinnedTargets: pending.pinnedTargets ?? new Set(),
      densityRatio: pending.densityRatio ?? 1, measuredTotal, estThreshold, settings: effectiveEpisode,
    })
    let stageOk = true
    if (selected.length) {
      const bySeq = new Map(activeSources.map(item => [item.event.seq, item]))
      const chosenSources = []
      const digestBySeq = new Map()
      const labels = []
      for (const pick of selected) {
        const entry = bySeq.get(pick.seq)
        if (!entry) continue
        chosenSources.push(entry)
        if (entry.label && !labels.includes(entry.label)) labels.push(entry.label)
        if (pick.payload === 'c2') {
          const msg = session.deriveEventMessage(entry.event)
          const rawText = (msg?.content ?? []).filter(b => b?.type === 'text').map(b => b.text).join('\n')
          const digest = buildC2Digest({ label: entry.label, meta: entry.event.data?.meta, rawText,
            byteLength: contentTextBytes(msg?.content ?? []), maxBytes: episode.maxDigestBytes,
            reason: pick.reason, isBash: entry.name === 'bash' })
          if (digest) digestBySeq.set(pick.seq, digest)
        }
      }
      const episodeMeta = { reason: reason ?? 'episode', label: sliceSafe(labels.slice(0, 3).join(', '), 120) || 'episode', step }
      const sealed = await stageEntries({ agent, signal, state, pending, entries: chosenSources,
        settings: settingsFor(session), requireReply: false, episodeMeta, digestBySeq })
      if (sealed?.aborted) stageOk = false
      if (sealed?.cardId) {
        const readingStep = pending.readingStepCount ?? 0
        pending.sealedTargets ??= new Map()
        pending.sealedCardTargets ??= new Map()
        for (const { entry, part, saved } of sealed.committed) {
          entry.sealed = true
          pending.stepRemovedHeuristic = (pending.stepRemovedHeuristic ?? 0) + Math.max(0, saved ?? 0)
          if (entry.targetKey) {
            pending.sealedTargets.delete(entry.targetKey)
            pending.sealedTargets.set(entry.targetKey, readingStep)
            const partKey = `${sealed.cardId}#${part}`
            pending.sealedCardTargets.delete(partKey)
            pending.sealedCardTargets.set(partKey, { targetKey: entry.targetKey, readingStep })
            if (sealed.partCount === 1) {
              pending.sealedCardTargets.delete(sealed.cardId)
              pending.sealedCardTargets.set(sealed.cardId, { targetKey: entry.targetKey, readingStep })
            }
          }
        }
        pruneSealedHistory(pending, readingStep)
      }
    }
    // Clear each consumed trigger only if pre-step completed without invalidation and no older source is still awaiting consumption.
    if (stageOk && preStepCurrent() && pending.epTriggers === rawTriggers && rawTriggers) {
      const hasUnconsumedBefore = cutoff => unified.some(entry =>
        !entry.readOnly && !entry.sealed && !entry.skipStage && !entry.isWrapper && !entry.consumed && entry.step < cutoff)
      const nextTriggers = { ...rawTriggers }
      if ((triggers.writeSuccess || triggers.verifySuccess) &&
          rawTriggers.b1Step === triggers.b1Step &&
          !hasUnconsumedBefore(triggers.b1Step ?? step - 1)) {
        delete nextTriggers.writeSuccess
        delete nextTriggers.verifySuccess
        delete nextTriggers.b1Step
        delete nextTriggers.editedPaths
      }
      if ((triggers.timelineDone || triggers.todoCompleted || triggers.substantialText) &&
          rawTriggers.b3Step === triggers.b3Step &&
          !hasUnconsumedBefore(triggers.b3Step ?? step - 1)) {
        delete nextTriggers.timelineDone
        delete nextTriggers.todoCompleted
        delete nextTriggers.substantialText
        delete nextTriggers.b3Step
      }
      pending.epTriggers = nextTriggers
    }
  }
  async function stageEntries({ agent, signal, state, pending, entries, settings, requireReply, episodeMeta, digestBySeq }) {
    const session = agent?.session
    if (!settings.enabled || !settings.autoStage || !pending || pending.ineligible || !entries?.length) return
    if (requireReply && !pending.reply) return
    const userSeq = state.userSeq, seq = session.seq, generation = session.surface.contentGeneration
    const current = () => active && states.get(session) === state && state.turn === pending && !pending.ended && !pending.ineligible && !isArchivedSession(session) && !signal?.aborted && !state.compacting && state.userSeq === userSeq && !agent.inbox?.nextStep?.length && !agent.inbox?.nextTurn?.length && settingsFor(session).enabled && settingsFor(session).autoStage && session.seq === seq && Number.isSafeInteger(generation) && session.surface.contentGeneration === generation
    const live = event => matchesSurface(session, [{ event, displayDigest: messageDigest(event.data.message) }])
    try {
      if (!current() || (requireReply && !live(pending.reply))) return { aborted: true }
      const id = `cs-file-${randomUUID()}`
      const outputs = []
      for (const [index, call] of entries.entries()) {
        const { event, name, displayDigest } = call
        if (call.sealed || !call.delivered || !live(call.owner) || !matchesSurface(session, [call])) {
          if (!requireReply && call.delivered && (!live(call.owner) || !matchesSurface(session, [call]))) call.skipStage = true
          ctx.logger?.debug?.('Context staging kept a result without a verified live display')
          continue
        }
        const message = session.deriveEventMessage(event)
        if (!message || message.role !== 'tool' || !message.content?.length || message.content.some(block => block.type !== 'text')) {
          if (requireReply) return
          continue
        }
        const part = index + 1
        const { source, sourceKind } = sourceName(call, part)
        const total = entries.length
        let summary = digestBySeq?.get(event.seq)
        let replacement = replacementFor(message, event, name, id, part, total, source, summary)
        if (!replacement) {
          if (!requireReply) call.skipStage = true
          ctx.logger?.debug?.('Context staging kept a result without valid declared retention ranges')
          continue
        }
        if (readRoute(session, event.seq)) { if (!requireReply) call.skipStage = true; continue }
        const before = ctx.tokenMeter.estimateMessage(message)
        const rawBytes = contentTextBytes(message.content)
        let after = ctx.tokenMeter.estimateMessage(replacement)
        // If a C2 digest is too large relative to the raw output, fall back to the compact C1 placeholder.
        if (summary && (!isObservation(after) || after >= before || rawBytes - contentTextBytes(replacement.content) < minStageSavedBytes)) {
          summary = undefined
          replacement = replacementFor(message, event, name, id, part, total, source)
          if (!replacement) { if (!requireReply) call.skipStage = true; continue }
          after = ctx.tokenMeter.estimateMessage(replacement)
        }
        if (!isObservation(before) || !isObservation(after) || after >= before) {
          if (!requireReply) call.skipStage = true
          continue
        }
        // Skip micro-savings that drop visible lines and create cards for tiny gains (#150);
        // explicit retry keeps only `after < before` so already-saved cards remain retryable.
        if (rawBytes - contentTextBytes(replacement.content) < minStageSavedBytes) {
          if (!requireReply) call.skipStage = true
          continue
        }
        const point = matchesPoint(await readPoint(session, event.seq), displayDigest)
        if (!current()) return { aborted: true }
        const bytes = Buffer.from(JSON.stringify(message.content))
        const digest = hash(bytes)
        if (!point) {
          const path = copyPath(session, digest)
          try {
            if (!readBytes(path).equals(bytes)) throw new Error('Fallback copy differs')
          } catch (error) {
            if (error.code !== 'ENOENT') throw error
            save(path, message.content, { exclusive: true, reuse: true })
          }
        }
        const result = { part, total, tool: name, source, seq: event.seq, digest, messageDigest: displayDigest,
          task: userSeq, displayBlocks: message.content.length, sourceKind,
          replacementDigest: messageDigest(replacement), ...(point ? {} : { copy: true }),
          ...(summary ? { summary } : {}) }
        outputs.push({ event, replacement, before, saved: before - after, result, copyBytes: point ? undefined : bytes, entry: call })
      }
      if (!outputs.length) return
      const valid = () => current() && outputs.every(({ event, result }) => matchesSurface(session, [{ event, displayDigest: result.messageDigest }]))
      const results = outputs.map(output => output.result)
      // Keep version, id, sessionId as the first three keys within 1024 B for readOwner().
      save(cardPath(session, id), { version: 2, id, sessionId: session.id, results, ...(episodeMeta ? { episode: episodeMeta } : {}) })
      const routes = results.map((result, index) => routeFor(session, id, result, index))
      for (const route of routes) claimObservation(session, route)
      await yieldToHost()
      if (!valid() || JSON.stringify(load(session, id)) !== JSON.stringify(results)) return { aborted: true }
      for (const { result, copyBytes } of outputs) {
        // The host can deny access after the first read, even when we have an exact copy.
        const original = await readPoint(session, result.seq)
        if (!current()) return { aborted: true }
        if (copyBytes ? !readBytes(copyPath(session, result.digest)).equals(copyBytes) : !matchesPoint(original, result.messageDigest)) return { aborted: true }
      }
      if (!valid()) return { aborted: true }
      const status = await submit(session, outputs, routes, 0, generation, valid)
      const mapCommitted = o => ({ entry: o.entry, part: o.result.part, saved: o.saved })
      if (status === 'committed') return { cardId: id, partCount: outputs.length, committed: outputs.map(mapCommitted) }
      const verifiedOutputs = outputs.filter(o => {
        const route = readRoute(session, o.result.seq)
        return route?.confirmed === true && route.id === id
      })
      return { cardId: id, partCount: outputs.length, committed: verifiedOutputs.map(mapCommitted), aborted: verifiedOutputs.length === 0 }
    } catch (error) { ctx.logger?.warn('Context staging retained the original result or saved evidence', error); return { aborted: true } }
  }
  async function stageFreshResults({ agent, turn, signal }, state, pending, settings) {
    if (!pending || pending.id !== turn || !pending.reply) return
    const entries = episodeMode ? pending.sources?.filter(source => !source.sealed) : pending.sources
    await stageEntries({ agent, signal, state, pending, entries, settings, requireReply: true })
  }
  if (advancedTools === true) {
    ctx.tools.register({
      name: phaseToolName,
      description: 'Call alone after investigating to record delivered citations (+ correction for earlier conclusion). Re-call if investigating further or interrupted.',
      parameters: { type: 'object', additionalProperties: false, required: ['action', 'citations'], properties: {
        action: { type: 'string', enum: ['record'] },
        citations: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'part', 'observation', 'version'], properties: {
          id: { type: 'string' }, part: { type: 'integer', description: '1-based part.' }, observation: { type: 'integer', description: 'Non-negative observation.' }, version: { type: 'string' },
          selection: { type: 'object', additionalProperties: false, properties: { block: { type: 'integer', description: '1-based block.' }, startLine: { type: 'integer', description: '1-based first line.' }, endLine: { type: 'integer', description: '1-based inclusive end.' }, startColumn: { type: 'integer', description: '1-based start in startLine.' }, endColumn: { type: 'integer', description: '1-based exclusive end in endLine.' } } },
        } } }, openItems: { type: 'array', items: { type: 'string' } },
        correction: { type: 'object', additionalProperties: false, required: ['corrects', 'change'], properties: {
          corrects: { type: 'string', description: 'Published conclusion ID (browse conclusions/<id>).' },
          change: { type: 'string', description: 'What changed & why from selected citations; state new conclusion in reply.' },
        } },
      } },
      output: { schema: { type: 'object' }, render: (_args, result) => asText(JSON.stringify(result)) },
      async execute({ action, citations, openItems = [], correction }, { agent, signal, callId }) {
        const session = agent?.session, state = session && states.get(session), turn = state?.turn
        const requirement = state?.userSeq
        const skip = reason => ({ status: 'skipped', reason })
        if (action !== 'record' || !turn || turn.ended || signal?.aborted || !isObservation(requirement) ||
            !callId || turn.registrationCall !== callId ||
            !Array.isArray(citations) || !citations.length || !Array.isArray(openItems) || openItems.some(item => typeof item !== 'string')) return skip('invalid or interrupted investigation')
        const registration = {}
        turn.registrationCall = undefined
        turn.selection = registration
        try {
          let previousAnswer
          if (correction !== undefined) {
            if (typeof correction?.change !== 'string' || !correction.change.trim()) return skip('explain what changed and why')
            try { previousAnswer = loadConclusion(session, correction.corrects).answer }
            catch { return skip('original conclusion unavailable in this session') }
            if (previousAnswer.seq >= requirement || !digestPattern.test(previousAnswer.digest)) return skip('original conclusion must precede this request')
          }
          for (const citation of citations) {
            if (!citation || !idPattern.test(citation.id) || !isPart(citation.part) || !isObservation(citation.observation) || !digestPattern.test(citation.version)) return skip('invalid citation')
            const result = load(session, citation.id).find(item => item.part === citation.part && item.seq === citation.observation && item.digest === citation.version)
            if (!result) return skip('unknown citation')
            const content = await restoreDisplay(session, result)
            const selection = validateSelection(citation.selection)
            const pages = (turn.trace ?? []).filter(({ seq, delivery, origin }) => seq > requirement && delivery === 'served' && origin?.id === citation.id &&
              origin.part === citation.part && origin.observation === citation.observation && origin.version === citation.version)
            const first = selection.block ?? 1, last = selection.block ?? content.length
            for (let block = first; block <= last; block++) {
              const text = content[block - 1]?.text
              if (typeof text !== 'string') return skip('invalid range')
              const lines = displayLines(text), from = lines[(selection.startLine ?? 1) - 1], to = lines[(selection.endLine ?? lines.length) - 1]
              if (!from || !to) return skip('invalid range')
              const start = columnOffset(text, from, selection.startColumn ?? 1), end = selection.endColumn === undefined ? to.next : columnOffset(text, to, selection.endColumn)
              let covered = start
              const intervals = pages.flatMap(page => page.pieces.filter(piece => piece.block === block).map(piece => {
                const a = lines[piece.start.line - 1], b = lines[piece.end.line - 1]
                return [columnOffset(text, a, piece.start.column), columnOffset(text, b, piece.end.column)]
              })).sort((a, b) => a[0] - b[0])
              for (const [a, b] of intervals) if (a <= covered && b > covered) covered = b
              if (end < start || covered < end || (end === start && !intervals.some(([a, b]) => a <= start && start <= b))) return skip('citation range was not delivered')
            }
          }
          if (state.turn !== turn || turn.ended || turn.selection !== registration || state.userSeq !== requirement || signal?.aborted) return skip('investigation changed')
          turn.selection = { requirement, citations: structuredClone(citations), openItems: [...openItems] }
          if (previousAnswer) {
            turn.selection.correction = { corrects: correction.corrects, change: correction.change }
            turn.selection.previousAnswer = previousAnswer
          }
          return { status: 'registered' }
        } catch { return skip('citation unavailable') } finally {
          if (turn.selection === registration) turn.selection = undefined
        }
      },
    })
    ctx.tools.register({
      name: 'context_staging_merge',
      description: 'Group published conclusions/groups unchanged; use browse conclusions IDs (merges/<id> for children).',
      parameters: { type: 'object', additionalProperties: false, required: ['action', 'childIds', 'conclusion'], properties: {
        action: { type: 'string', enum: ['submit'] }, childIds: { type: 'array', items: { type: 'string' } },
        conclusion: { type: 'string', description: `Brief summary, <=${maxMergeConclusionBytes} UTF-8 JSON bytes.` },
      } },
      output: { schema: { type: 'object' }, render: (_args, result) => asText(JSON.stringify(result)) },
      async execute({ action, childIds, conclusion }, { agent, signal }) {
        const session = agent?.session, state = session && states.get(session)
        const seq = session?.seq, generation = session?.surface?.contentGeneration
        const stable = () => active && session && states.get(session) === state && !state?.compacting && !signal?.aborted &&
          !agent.inbox?.nextStep?.length && !agent.inbox?.nextTurn?.length && settingsFor(session).enabled &&
          session.seq === seq && Number.isSafeInteger(generation) && session.surface.contentGeneration === generation
        if (!stable()) throw new Error('No enabled stable staging session')
        if (action !== 'submit' || !Array.isArray(childIds) || childIds.length < 2 || new Set(childIds).size !== childIds.length) throw new Error('Select at least two distinct children')
        if (!validMergeConclusion(conclusion)) throw new Error(`Provide a non-empty merge conclusion of at most ${maxMergeConclusionBytes} UTF-8 bytes when JSON encoded`)
        verifyMergeLinks(childIds, id => {
          if (mergeIdPattern.test(id)) return loadMerge(session, id)
          return loadConclusion(session, id)
        })
        if (!stable()) throw new Error('Session changed before merge')
        const id = `merge-${randomUUID()}`
        const card = { kind: 'merge', id, conclusion, children: [...childIds] }
        save(mergePath(session, id), { sessionId: session.id, card }, { exclusive: true })
        return { id, childCount: card.children.length }
      },
    })
    ctx.tools.register({
      name: 'context_staging_retry',
      description: 'Explicit retry only: retry saved card by ID (live verifiable source; skips submitted).',
      parameters: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string' } } },
      output: {
        schema: { type: 'object', required: ['id', 'status'], properties: { id: { type: 'string' }, status: { type: 'string', enum: ['committed', 'unknown'] } } },
        render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
      },
      async execute({ id }, { agent, signal }) {
        const session = agent?.session
        if (!session || !idPattern.test(id)) throw new Error('A session and saved card ID are required')
        const state = states.get(session)
        const seq = session.seq, generation = session.surface.contentGeneration
        const stable = () => active && states.get(session) === state && !state?.compacting && !signal?.aborted &&
          !agent.inbox?.nextStep?.length && !agent.inbox?.nextTurn?.length && settingsFor(session).enabled &&
          session.seq === seq && Number.isSafeInteger(generation) && session.surface.contentGeneration === generation
        const unknown = { id, status: 'unknown' }
        try {
          if (!stable()) return unknown
          const results = load(session, id)
          const claimed = results.map(result => readRoute(session, result.seq))
          if (claimed.some((route, index) => route && (route.id !== id || route.part !== results[index].part ||
            route.source !== results[index].source || route.version !== results[index].digest))) return unknown
          const latest = submission(session, id)
          if (latest.attempt && claimed.some(route => !route)) return unknown
          const outcomes = await Promise.all(claimed.map(route => route ? outcome(session, route, latest) : 'unsubmitted'))
          if (outcomes.every(status => status === 'committed')) return { id, status: 'committed' }
          if (!outcomes.every(status => status === 'unsubmitted') || !stable()) return unknown
          const routes = results.map((result, index) => claimed[index] ?? routeFor(session, id, result, index))
          const outputs = []
          for (const [index, result] of results.entries()) {
            if (routes[index].receiptOffset !== index * 2 || !approved.has(result.tool) ||
                !isPart(result.total) || result.part > result.total) return unknown
            const point = await readPoint(session, result.seq)
            if (!stable() || !matchesLivePoint(session, result, point)) return unknown
            const { event, projected: message } = point
            const summary = typeof result.summary === 'string' ? result.summary : undefined
            const replacement = replacementFor(message, event, result.tool, id, result.part, result.total, result.source, summary)
            if (!replacement || messageDigest(replacement) !== routes[index].replacementDigest) return unknown
            const before = ctx.tokenMeter.estimateMessage(message)
            if (ctx.tokenMeter.estimateMessage(replacement) >= before) return unknown
            outputs.push({ event, replacement, before })
          }
          if (!stable() || JSON.stringify(load(session, id)) !== JSON.stringify(results)) return unknown
          for (const [index, route] of routes.entries()) if (!claimed[index]) claimObservation(session, route)
          return { id, status: await submit(session, outputs, routes, latest.attempt, generation, stable) }
        } catch (error) {
          ctx.logger?.warn('Context staging retained the original result or saved evidence', error)
          return unknown
        }
      },
    })
  }
  ctx.tools.register({
    name: browseToolName,
    description: 'Browse by task, version or recency when no short reference is available. With an ID and part, call context_staging_read directly. Reuse reopen for retired pages. Native file search covers visible files only.',
    parameters: { type: 'object', additionalProperties: false, properties: {
      snapshot: { type: 'string', description: 'Root snapshot; omit at root.' },
      parent: { type: 'string', description: 'Branch path; default root.' },
      cursor: { type: 'string', description: 'Pass the returned next unchanged as full arguments.' },
      limit: { type: 'integer', description: 'Entries/page (1-20, default 10).' },
      retirePrevious: { type: 'boolean', description: 'True only when previous page unneeded (same-turn/snapshot child or next).' },
    } },
    output: { schema: { type: 'object', required: ['snapshot', 'parent', 'entries'], properties: {
      snapshot: { type: 'string' }, parent: { type: 'string' }, entries: { type: 'array', items: { type: 'object' } },
      missingRecords: { type: 'integer' }, next: { type: 'object' },
    } }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
    execute(args, { agent }) {
      const session = agent?.session
      if (!session) throw new Error('A session is required')
      return browseDirectory(session, args)
    },
  })
  ctx.tools.register({
    name: readToolName,
    description: 'Read saved tool display, even if the file changed. For "context_staging_read ID P/N", pass id=ID and part=P directly. Use shown parts, which can have gaps. Use id without source, version or observation; or exact source, display digest (version) or observation number. Pass unread.next unchanged. Text: pieces[].text. Read in parallel to compare.',
    parameters: { type: 'object', additionalProperties: false, properties: {
      id: { type: 'string' }, part: { type: 'integer', description: '1-based part.' }, source: { type: 'string' },
      version: { type: 'string' }, observation: { type: 'integer', description: 'Non-negative observation.' },
      selection: { type: 'object', additionalProperties: false, properties: {
        block: { type: 'integer', description: '1-based block; omit for whole.' },
        startLine: { type: 'integer', description: '1-based first (with endLine, block).' },
        endLine: { type: 'integer', description: '1-based inclusive end (newline kept by default).' },
        startColumn: { type: 'integer', description: '1-based code point in startLine.' },
        endColumn: { type: 'integer', description: '1-based exclusive code point in endLine.' },
        maxBytes: { type: 'integer', description: `Max UTF-8 bytes/page (1-${maxPageBytes}).` },
      } },
      cursor: { type: 'string', description: 'Use unread.next as the full arguments.' },
      pageBytes: { type: 'integer', description: `Reopen only (1-${maxPageBytes}); requires id, part, selection.` },
      retain: { type: 'boolean', description: 'Keep only when user explicitly requires original text.' },
    } },
    output: { schema: { type: 'array', items: { type: 'object', required: ['type', 'text'], properties: { type: { type: 'string', const: 'text' }, text: { type: 'string' } } } }, render: (_args, content) => content },
    async execute({ id, part, source, version, observation, selection, cursor, pageBytes, retain }, exec) {
      try {
        const session = exec.agent?.session
        if (!session) throw new Error('A session is required')
        const state = states.get(session)
        if (typeof cursor === 'string' && selection === undefined && pageBytes === undefined) {
          const paging = state?.paging
          const batch = state?.readBatch
          const next = paging && batch?.turn === paging.id && batch.pending.get(exec.callId)?.read
            ? paging.delivered?.get(cursor) : undefined
          if (!next || exec.parent) throw new Error('Invalid display continuation')
          if (source !== undefined || version !== undefined || observation !== undefined) {
            throw new Error('Invalid display continuation: pass unread.next unchanged without source, version, or observation')
          }
          if ((id !== undefined && id !== next.id) || (part !== undefined && part !== next.part) ||
              (retain !== undefined && retain !== (next.retain ?? false))) {
            throw new Error('Invalid display continuation: id, part, and retain must match unread.next')
          }
          ({ id, part, selection, cursor, retain } = next)
        }
        const inferredBlock = cursor === undefined && pageBytes === undefined && implicitLineBlock(selection)
        const range = validateSelection(inferredBlock ? { ...selection, block: 1 } : selection)
        if (pageBytes !== undefined) {
          if (selection === undefined || id === undefined || !isPart(part)) {
            throw new Error('Invalid replay page size: pageBytes requires id, part, and selection; use selection.maxBytes for normal reads')
          }
          const limit = range.maxBytes ?? maxPageBytes
          if (!isPart(pageBytes) || pageBytes > limit) {
            throw new Error(`Invalid replay page size: expected integer 1-${limit}`)
          }
        }
        if (cursor !== undefined) {
          if (typeof cursor !== 'string' || !/^\d+\.\d+\.[a-f0-9]{64}$/.test(cursor)) throw new Error('Invalid display continuation')
          if (id === undefined || part === undefined || selection === undefined) {
            throw new Error('Invalid display continuation: pass unread.next unchanged with id, part, and selection')
          }
        }
        if (part !== undefined && !isPart(part)) throw new Error('Unknown evidence part')
        if ((version !== undefined && (typeof version !== 'string' || !digestPattern.test(version))) ||
          (source !== undefined && (typeof source !== 'string' || !source)) ||
          (observation !== undefined && !isObservation(observation))) throw new Error('Invalid historical selector')
        const callId = exec.callId ?? readToolName
        const explicit = requestedRange({ selection: range, cursor })
        const allowanceNow = knownLocator => readAllowance(exec, states.get(session)?.readBatch, ctx.tokenMeter, explicit, knownLocator)
        const fits = (content, allowance) => allowance > 0 && ctx.tokenMeter.estimateMessage(toolMessage(callId, content)) <= allowance
        const sibling = states.get(session)?.readBatch?.pending.get(exec.callId)
        const prepare = (output, trace, replay, next) => {
          if (sibling?.read && states.get(session)?.readBatch?.pending.get(exec.callId) === sibling) {
            sibling.prepared = { display: hash(JSON.stringify(output)), trace, ...replay, next, ...(retain ? { retain: true } : {}) }
          }
          return output
        }
        const locatorOutput = value => {
          const allowance = allowanceNow()
          if (!(allowance > 0)) return capacityNotice()
          const output = pageOutput(value)
          const lookup = Object.fromEntries(Object.entries({ id, part, source, version, observation }).filter(([, item]) => item !== undefined))
          return fits(output, allowance) ? prepare(output, { kind: 'lookup', lookup }) : capacityNotice()
        }
        let candidates, results
        if (id !== undefined) {
          if (source !== undefined || version !== undefined || observation !== undefined) {
            throw new Error('Use a card ID or a historical selector: pass id (with optional part) alone, without source, version, or observation')
          }
          try { results = load(session, id) } catch (error) {
            if (isAccessDenied(error)) throw error
            throw new Error('Saved output ID not found in this session')
          }
          candidates = results.filter(result => part === undefined || result.part === part).map(result => locator(id, result))
          if (!candidates.length) throw new Error('Unknown evidence part. Use the P in the shown ID P/N. Numbers can have gaps.')
        } else {
          if (source === undefined && version === undefined && observation === undefined) throw new Error('A card ID or historical selector is required')
          const { routes, pending } = await findRoutes(session, { source, version, observation, part })
          candidates = routes
          if (!routes.length && pending.length) return locatorOutput({ pending })
          if (!candidates.length) throw new Error('Historical observation not found in this session')
        }
        if (candidates.length > 1) return locatorOutput({ candidates })
        const selected = candidates[0]
        results ??= load(session, selected.id)
        const result = results.find(result => result.part === selected.part)
        if (!result || result.seq !== selected.observation || result.digest !== selected.version || result.source !== selected.source) {
          throw new Error('Historical evidence is missing or unavailable')
        }
        const knownLocator = ({ id, part }) => {
          // Only use metadata already loaded for this authorized read.
          if (id !== selected.id) return
          const peer = results.find(item => item.part === part)
          if (peer) return locator(id, peer)
        }
        const revision = session.seq
        const initialAllowance = allowanceNow(knownLocator)
        if (!(initialAllowance > 0)) return capacityNotice()
        const content = await restoreDisplay(session, result)
        exec.signal?.throwIfAborted()
        if (inferredBlock && (content.length !== 1 || content[0].type !== 'text')) throw new Error('Display range requires a block for multi-block evidence')
        const allowance = session.seq === revision ? initialAllowance : allowanceNow(knownLocator)
        const reopen = { id: selected.id, part: selected.part }
        const prepared = (output, pieces, replayable = true, next) => {
          const trace = { kind: 'read', origin: selected, pieces }
          return prepare(output, trace, replayable && !retain ? { reopen, originDigest: hash(JSON.stringify(selected)) } : undefined, next)
        }
        // Every UTF-8 code point is at least 1 byte, so <= maxPageBytes also fits maxRenderedPageChars.
        if (selection === undefined && contentTextBytes(content) <= maxPageBytes && fits(content, allowance)) {
          const pieces = content.map(({ text }, index) => ({ block: index + 1, start: { line: 1, column: 1 },
            end: displayPosition(text, displayLines(text), text.length) }))
          return prepared(content, pieces)
        }
        const fitsPage = output => (pageBytes !== undefined || renderedChars(output) <= maxRenderedPageChars) && fits(output, allowance)
        const page = displayPage(keyFor(session), selected, content, range, cursor, fitsPage, { pageBytes, retain })
        if (!page) return capacityNotice()
        const path = copyPath(session, result.digest)
        if (!cachedReadback(path, result.digest)) {
          try { save(path, content, { mode: 0o400 }) } catch (error) {
            if (isAccessDenied(error)) throw error
            throw new Error('Could not prepare the read-only history copy')
          }
        }
        const { pieces: [{ block, start, end, text }], unread: { next } } = JSON.parse(page[0].text)
        const bytes = Buffer.byteLength(text)
        if (bytes) Object.assign(reopen, { selection: range, ...(cursor === undefined ? {} : { cursor }), pageBytes: bytes })
        return prepared(page, [{ block, start, end }], bytes > 0, next)
      } catch (error) {
        if (isAccessDenied(error)) throw new Error('Historical evidence access denied')
        throw error
      }
    },
  })
}
