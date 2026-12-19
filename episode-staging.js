import { basename } from 'node:path'

export const episodeDefaults = Object.freeze({
  keepRecentClusters: 2,
  minSealTokens: 3000,
  maxOpenTokens: 28000,
  openWindowRatio: 0.35,
  safetyReserveTokens: 14000,
  keepRecentSteps: 1,
  pinSteps: 3,
  minSummaryTextChars: 200,
  maxDigestBytes: 1200,
  thresholdRatio: 0.8,
  headroomTokens: 65536,
  thresholdTokens: undefined,
  turnFold: true,
  minTurnFoldSavedTokens: 1500,
  maxTurnFoldBytes: 1800,
  verifyCommandPatterns: Object.freeze([]),
})

const episodeKeys = new Set(Object.keys(episodeDefaults))
const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
const isPosInt = value => Number.isSafeInteger(value) && value > 0
const isNonNegInt = value => Number.isSafeInteger(value) && value >= 0
const isRatio = value => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1
export const sliceSafe = (text, maxUnits) => typeof text === 'string' && text.length > maxUnits
  ? text.slice(0, maxUnits).replace(/[\uD800-\uDBFF]$/, '')
  : text

export function resolveEpisodeSettings(value = {}) {
  if (!isPlainObject(value)) {
    throw new Error('episode settings must be a plain object')
  }
  const unknown = Object.keys(value).find(key => !episodeKeys.has(key))
  if (unknown) throw new Error(`Unknown episode setting: ${unknown}`)
  const settings = { ...episodeDefaults, ...value }
  for (const key of ['keepRecentClusters', 'minSealTokens', 'maxOpenTokens', 'pinSteps', 'minSummaryTextChars', 'maxDigestBytes', 'minTurnFoldSavedTokens']) {
    if (!isPosInt(settings[key])) throw new Error(`episode.${key} must be a positive integer`)
  }
  if (!isPosInt(settings.maxTurnFoldBytes) || settings.maxTurnFoldBytes < 512) {
    throw new Error('episode.maxTurnFoldBytes must be an integer >= 512')
  }
  if (typeof settings.turnFold !== 'boolean') {
    throw new Error('episode.turnFold must be a boolean')
  }
  for (const key of ['safetyReserveTokens', 'keepRecentSteps', 'headroomTokens']) {
    if (!isNonNegInt(settings[key])) throw new Error(`episode.${key} must be a non-negative integer`)
  }
  for (const key of ['openWindowRatio', 'thresholdRatio']) {
    if (!isRatio(settings[key])) throw new Error(`episode.${key} must be a number in (0, 1]`)
  }
  if (settings.thresholdTokens !== undefined && !isPosInt(settings.thresholdTokens)) {
    throw new Error('episode.thresholdTokens must be a positive integer')
  }
  if (!Array.isArray(settings.verifyCommandPatterns) || settings.verifyCommandPatterns.length > 64 ||
      settings.verifyCommandPatterns.some(item => typeof item !== 'string' || !item || item.length > 512)) {
    throw new Error('episode.verifyCommandPatterns must be an array of at most 64 non-empty regex strings (<= 512 chars each)')
  }
  const compiledVerifyPatterns = settings.verifyCommandPatterns.map(pattern => {
    try { return new RegExp(pattern) } catch { throw new Error(`Invalid episode.verifyCommandPatterns regex: ${pattern}`) }
  })
  return Object.freeze({
    ...settings,
    verifyCommandPatterns: Object.freeze([...settings.verifyCommandPatterns]),
    compiledVerifyPatterns: Object.freeze(compiledVerifyPatterns),
  })
}

const sshWrapperPattern = /^(?:mcp__[A-Za-z0-9_-]{1,32}__)?(?:ssh_send|ssh_send_keys|ssh_wait_for|ssh_list_sessions)$/
const mcpResourceWrapperPattern = /_mcp_resource/i
const sshReadPattern = /^mcp__([A-Za-z0-9_-]{1,32})__ssh_read$/
const sshSendPattern = /^mcp__([A-Za-z0-9_-]{1,32})__ssh_send$/
const writeTools = new Set(['edit', 'write', 'apply_patch'])

export const isWrapperTool = name => typeof name === 'string' &&
  (name === 'context_staging_browse' || mcpResourceWrapperPattern.test(name) || sshWrapperPattern.test(name))
export const isWriteTool = name => typeof name === 'string' && writeTools.has(name)

export const bashNoticePattern = /^\[(?:output truncated; full output: [^\r\n\]]*|exit code: -?\d+|timed out after \d+ms|killed by signal: [^\r\n\]]+|stopped: [^\r\n\]]+|still running after \d+ms; moved to background job [^\r\n\]]+)\]$/
const bashFailurePattern = /^\[(?:exit code: (?:-\d+|[1-9]\d*)|timed out after \d+ms|killed by signal: [^\r\n\]]+|stopped: [^\r\n\]]+|still running after \d+ms; moved to background job [^\r\n\]]+)\]$/

const hostSpillTailPattern = /^\((?:(?:Omitted \d+ bytes\.|More bytes were omitted\.).*)? Full formatted result stored at: /

// Scan only the trailing consecutive status-marker block without splitting the entire output.
export function extractTrailingBashMarkers(text, maxTailLines = 12) {
  if (typeof text !== 'string' || !text) return []
  const markers = []
  let end = text.length
  let inspected = 0
  let skippedSpill = false
  while (end > 0 && inspected < maxTailLines) {
    const nl = text.lastIndexOf('\n', end - 1)
    let lineEnd = end
    if (lineEnd > nl + 1 && text.charCodeAt(lineEnd - 1) === 13) lineEnd--
    const trimmed = text.slice(nl + 1, lineEnd).trim()
    end = nl
    if (!trimmed) {
      if (markers.length) break
      continue
    }
    if (!markers.length && !skippedSpill && hostSpillTailPattern.test(trimmed)) {
      skippedSpill = true
      continue
    }
    inspected++
    if (!bashNoticePattern.test(trimmed)) break
    if (!markers.includes(trimmed)) markers.push(trimmed)
  }
  return markers.reverse()
}

export const hasBashFailureMarker = text => extractTrailingBashMarkers(text).some(line => bashFailurePattern.test(line))

export function isBashVerificationSuccess(argsText, outputText, compiledPatterns) {
  if (!compiledPatterns?.length || hasBashFailureMarker(outputText)) return false
  let command = ''
  if (typeof argsText === 'string') {
    try {
      const parsed = JSON.parse(argsText)
      command = typeof parsed?.command === 'string' ? parsed.command : typeof parsed?.cmd === 'string' ? parsed.cmd : ''
    } catch { return false }
  }
  if (!command) return false
  return compiledPatterns.some(regex => regex.test(command))
}

function safeJson(text) {
  if (typeof text !== 'string' || !text) return
  try { return JSON.parse(text) } catch { return }
}

const ignoredPathPrefixes = ['/dev/', '/bin/', '/usr/bin/', '/sbin/', '/usr/sbin/', '/proc/self/']

function inferPathFromCommand(command) {
  if (typeof command !== 'string' || !command) return
  const matches = command.matchAll(/(?:^|[\s'"=:(])(\/[A-Za-z0-9._/@-]{3,})/g)
  for (const match of matches) {
    const candidate = match[1]
    if (candidate.length < 3 || candidate.startsWith('//') || candidate.includes('..') ||
        ignoredPathPrefixes.some(prefix => candidate.startsWith(prefix))) continue
    return candidate
  }
}

const isObjectLike = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

export function resolveHostCompactionPolicy(compactionConfig, route) {
  if (!isObjectLike(compactionConfig)) return {}
  const overrides = Array.isArray(compactionConfig.modelPolicies) && route?.provider && route?.model
    ? compactionConfig.modelPolicies.find(policy =>
      isObjectLike(policy) && policy.provider === route.provider && policy.model === route.model)
    : undefined
  const thresholdRatio = isRatio(overrides?.thresholdRatio) ? overrides.thresholdRatio
    : isRatio(compactionConfig.thresholdRatio) ? compactionConfig.thresholdRatio : undefined
  const headroomTokens = isNonNegInt(overrides?.headroomTokens) ? overrides.headroomTokens
    : isNonNegInt(compactionConfig.headroomTokens) ? compactionConfig.headroomTokens : undefined
  return {
    ...(thresholdRatio === undefined ? {} : { thresholdRatio }),
    ...(headroomTokens === undefined ? {} : { headroomTokens }),
  }
}

export function extractEditedPaths(name, argsText) {
  if (!isWriteTool(name)) return []
  const args = safeJson(argsText)
  const paths = []
  const add = value => {
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed.startsWith('/') && !trimmed.includes('\0') && !paths.includes(trimmed)) paths.push(trimmed)
    }
  }
  if (args && typeof args === 'object') {
    add(args.file_path ?? args.path ?? args.target_file)
  }
  if (name === 'apply_patch') {
    const patch = typeof args?.patch === 'string' ? args.patch
      : typeof args?.input === 'string' ? args.input
      : typeof args?.patchText === 'string' ? args.patchText
      : typeof argsText === 'string' && !args ? argsText : ''
    if (patch) {
      for (const line of patch.split(/\r?\n/)) {
        const match = /^\*\*\* (?:Update File|Add File|Delete File|Move to):\s*(.+)$/.exec(line)
        if (match) add(match[1])
      }
    }
  }
  return paths
}

export function parseReadTarget(name, argsText, meta, recentSsh, resolvedCard) {
  if (isWrapperTool(name)) return null
  const args = safeJson(argsText)
  if (name === 'read') {
    const metaPath = meta && typeof meta === 'object' && !Array.isArray(meta) && typeof meta.path === 'string' ? meta.path : undefined
    const argPath = typeof args?.file_path === 'string' ? args.file_path : typeof args?.path === 'string' ? args.path : undefined
    const path = (metaPath?.startsWith('/') && !metaPath.includes('\0') ? metaPath : undefined) ??
      (argPath?.startsWith('/') && !argPath.includes('\0') ? argPath : undefined)
    const offset = isPosInt(meta?.offset) ? meta.offset : isPosInt(args?.offset) ? args.offset : undefined
    const lines = isPosInt(meta?.lines) ? meta.lines : isPosInt(args?.limit) ? args.limit : undefined
    const totalLines = isNonNegInt(meta?.totalLines) ? meta.totalLines : undefined
    const endLine = offset !== undefined && lines !== undefined ? offset + lines - 1 : undefined
    const range = endLine !== undefined && Number.isSafeInteger(endLine) ? { start: offset, end: endLine, totalLines } : undefined
    if (path) return { targetKey: `path:${path}`, label: basename(path) || path, path, range, inferred: false }
  }
  if (name === 'context_staging_read') {
    const id = typeof args?.id === 'string' && args.id ? args.id
      : typeof resolvedCard?.id === 'string' && resolvedCard.id ? resolvedCard.id : undefined
    if (id) {
      const partNum = isPosInt(args?.part) ? args.part : isPosInt(resolvedCard?.part) ? resolvedCard.part : undefined
      const part = partNum !== undefined ? `#${partNum}` : ''
      return { targetKey: `card:${id}${part}`, cardId: id, label: `${sliceSafe(id, 16)}${part}`, inferred: false }
    }
    return null
  }
  if (name === 'grep' || name === 'glob') {
    const dir = typeof args?.path === 'string' ? args.path : typeof args?.dir === 'string' ? args.dir : typeof args?.root === 'string' ? args.root : '.'
    const pattern = typeof args?.pattern === 'string' ? sliceSafe(args.pattern, 40) : ''
    return { targetKey: `search:${dir}`, label: pattern ? `${name} ${pattern}` : `${name} ${dir}`, dir, inferred: false }
  }
  if (name === 'bash') {
    const command = typeof args?.command === 'string' ? args.command : typeof args?.cmd === 'string' ? args.cmd : ''
    const inferred = inferPathFromCommand(command)
    if (inferred) return { targetKey: `inferred:${inferred}`, label: `${basename(inferred) || inferred} (inferred)`, path: inferred, inferred: true }
    return { targetKey: 'tool:bash', label: 'bash', inferred: true }
  }
  if (typeof name === 'string') {
    const sshMatch = sshReadPattern.exec(name)
    if (sshMatch) {
      const recentCmd = recentSsh instanceof Map ? recentSsh.get(sshMatch[1]) : typeof recentSsh === 'string' ? recentSsh : undefined
      const inferred = inferPathFromCommand(recentCmd)
      if (inferred) return { targetKey: `inferred:${inferred}`, label: `${basename(inferred) || inferred} (inferred)`, path: inferred, inferred: true }
    }
  }
  return { targetKey: `tool:${name || 'unknown'}`, label: name || 'tool', inferred: true }
}

export function extractSshCommand(name, argsText) {
  if (typeof name !== 'string') return
  const match = sshSendPattern.exec(name)
  if (!match) return
  const args = safeJson(argsText)
  const data = typeof args?.data === 'string' ? args.data.trim() : ''
  if (!data) return
  return { server: match[1], command: sliceSafe(data, 512) }
}

export function rangesSupersede(older, newer) {
  if (!older?.range || !newer?.range) return false
  return newer.range.start <= older.range.start && newer.range.end >= older.range.end
}

export function estimateThresholdTokens({ contextWindow, maxTokens, settings }) {
  if (isPosInt(settings.thresholdTokens)) return settings.thresholdTokens
  if (!isPosInt(contextWindow)) return null
  const reserved = isNonNegInt(maxTokens) ? maxTokens : 0
  const messageBudget = contextWindow - reserved
  if (messageBudget <= 0) return null
  const ratioBudget = Math.floor(contextWindow * settings.thresholdRatio)
  const pressureBudget = messageBudget - settings.headroomTokens
  if (pressureBudget <= 0) return Math.min(ratioBudget, messageBudget)
  return Math.floor(Math.min(ratioBudget, pressureBudget))
}

const MAX_TIMELINE_TREES = 16
const MAX_TIMELINE_TASKS = 2000
const MAX_TIMELINE_DEPTH = 32
const MAX_TODO_ITEMS = 500

function walkTimelineTasks(tasks, nextTree, doneNow, depth, seen) {
  if (!Array.isArray(tasks) || depth > MAX_TIMELINE_DEPTH || nextTree.size >= MAX_TIMELINE_TASKS) return
  for (const task of tasks) {
    if (nextTree.size >= MAX_TIMELINE_TASKS) break
    if (!task || typeof task !== 'object' || seen.has(task)) continue
    seen.add(task)
    const id = typeof task.id === 'string' && task.id ? sliceSafe(task.id, 200) : undefined
    if (id && typeof task.status === 'string') {
      nextTree.set(id, task.status)
      if (task.status === 'done') doneNow.add(id)
    }
    if (Array.isArray(task.children)) walkTimelineTasks(task.children, nextTree, doneNow, depth + 1, seen)
  }
}

export function diffTimelineDone(previous, tree) {
  if (!tree || typeof tree !== 'object' || typeof tree.id !== 'string' || !tree.id) return { changed: false, next: previous }
  const treeId = sliceSafe(tree.id, 200)
  const prevTree = previous.get(treeId)
  const nextTree = new Map()
  const doneNow = new Set()
  walkTimelineTasks(tree.tasks, nextTree, doneNow, 0, new Set())
  let changed = false
  if (prevTree instanceof Map) {
    for (const id of doneNow) {
      if (prevTree.get(id) !== 'done') { changed = true; break }
    }
  }
  const next = new Map(previous)
  next.delete(treeId)
  next.set(treeId, nextTree)
  while (next.size > MAX_TIMELINE_TREES) next.delete(next.keys().next().value)
  return { changed, next }
}

export function diffTodoCompleted(previous, todos) {
  if (!Array.isArray(todos)) return { changed: false, next: previous }
  const next = new Map()
  let changed = false
  for (const item of todos) {
    if (next.size >= MAX_TODO_ITEMS) break
    if (!item || typeof item !== 'object') continue
    const rawKey = typeof item.id === 'string' && item.id ? item.id : typeof item.content === 'string' ? item.content : undefined
    if (!rawKey || typeof item.status !== 'string') continue
    const key = sliceSafe(rawKey, 200)
    next.set(key, item.status)
    if (item.status === 'completed' && previous.get(key) !== 'completed' && (previous.has(key) || previous.size > 0)) {
      changed = true
    }
  }
  return { changed, next }
}

export function isSubstantialSummary(text, minChars = 200) {
  if (typeof text !== 'string') return false
  const trimmed = text.trim()
  if (trimmed.length < minChars) return false
  if (trimmed.length < minChars * 1.5 && /[:：]\s*$/.test(trimmed)) return false
  return true
}

function truncateUtf8(text, maxBytes) {
  if (Buffer.byteLength(text) <= maxBytes) return text
  let out = '', bytes = 0
  for (const ch of text) {
    const len = Buffer.byteLength(ch)
    if (bytes + len > maxBytes) break
    out += ch
    bytes += len
  }
  return out
}

const MAX_SCAN_LINES = 5000

export function extractReadOnlyLines(rawText) {
  if (typeof rawText !== 'string' || !rawText) return { unwrapped: false, lines: [], totalLines: 0 }
  let body = rawText
  let unwrapped = false
  const trimmed = rawText.trim()
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const parsed = safeJson(trimmed)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const field of ['output', 'text', 'stdout', 'data', 'content']) {
        const val = parsed[field]
        if (typeof val === 'string' && /[\r\n]/.test(val) && val.length >= Math.min(200, trimmed.length * 0.4)) {
          body = val
          unwrapped = true
          break
        }
      }
      if (!unwrapped && Array.isArray(parsed.content)) {
        const joined = parsed.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
        if (/[\r\n]/.test(joined)) { body = joined; unwrapped = true }
      }
    }
  }
  if (!unwrapped) {
    const literalNewlines = (body.match(/\r\n|\r|\n/g) ?? []).length
    const escapedNewlines = (body.match(/(?<!\\)(?:\\\\)*\\(?:r\\n|n)/g) ?? []).length
    if (literalNewlines <= 2 && escapedNewlines >= 3) {
      const prefix = /^\s*\{\s*(?:"[A-Za-z0-9_]+"\s*:\s*(?:true|false|null|-?\d+(?:\.\d+)?|"[^"\\\r\n]*")\s*,\s*){0,4}"(?:output|text|stdout|data|content)"\s*:\s*"/.exec(body)
      let slice = body
      if (prefix) {
        slice = body.slice(prefix[0].length)
        // Linear scan to the first unescaped closing quote so trailing JSON metadata is trimmed safely.
        let escaped = false
        for (let i = 0; i < slice.length; i++) {
          const code = slice.charCodeAt(i)
          if (escaped) { escaped = false; continue }
          if (code === 92) { escaped = true; continue }
          if (code === 34) { slice = slice.slice(0, i); break }
        }
      }
      body = slice.replace(/\\(r\\n|n|r|t|"|\\|\/|u[0-9a-fA-F]{4})/g, (_, seq) => {
        if (seq === 'r\\n' || seq === 'n' || seq === 'r') return '\n'
        if (seq === 't') return '\t'
        if (seq === '"' || seq === '\\' || seq === '/') return seq
        return String.fromCharCode(parseInt(seq.slice(1), 16))
      })
      unwrapped = true
    }
  }
  if (!unwrapped) {
    const wrap = /^<path>[^\r\n]+<\/path>\r?\n<type>file<\/type>\r?\n<content>\r?\n([\s\S]*?)(?:\r?\n<\/content>\s*)?$/.exec(body)
    if (wrap) body = wrap[1]
  }
  const all = body.split(/\r\n|\r|\n/)
  if (all.length && all.at(-1) === '') all.pop()
  return { unwrapped, lines: all.slice(0, MAX_SCAN_LINES), totalLines: all.length, truncatedScan: all.length > MAX_SCAN_LINES }
}

const timestampPattern = /\b(?:20\d{2}[-/]\d{2}[-/]\d{2}[ T]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?|\d{2}:\d{2}:\d{2}(?:[.,]\d+)?)\b/
const levelPattern = /(?:\[(emerg|alert|crit|critical|fatal|err|error|warn|warning|notice|info|debug)\b|\b(EMERG|ALERT|CRIT|CRITICAL|FATAL|ERROR|WARN|WARNING|NOTICE|INFO|DEBUG|DDEBUG)\b)/
const severePattern = /(?:\[(?:emerg|alert|crit|critical|fatal)\b|\b(?:EMERG|ALERT|CRIT|CRITICAL|FATAL)\b)/
const errorPattern = /(?:\[(?:err|error)\b|\b(?:ERROR|Exception|Traceback|EADDRINUSE|ENOENT|EACCES|EPERM|ECONNREFUSED|ETIMEDOUT|PANIC|FAIL(?:ED)?)\b)/
const outlinePattern = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s+\w+|class\s+\w+|interface\s+\w+|type\s+\w+\s*=|const\s+[A-Z_][A-Z0-9_]*\s*=|def\s+\w+|struct\s+\w+|enum\s+\w+|impl\b|fn\s+\w+|server\s*\{|location\s+[^\{]+\{|upstream\s+\w+|http\s*\{|events\s*\{|module\.exports\b|#{1,3}\s+\S)/

function normalizeLevel(token) {
  const lower = token.toLowerCase()
  if (lower === 'fatal' || lower === 'crit' || lower === 'critical' || lower === 'alert' || lower === 'emerg') return 'emerg'
  if (lower === 'err' || lower === 'error') return 'error'
  if (lower === 'warn' || lower === 'warning') return 'warn'
  if (lower === 'notice') return 'notice'
  if (lower === 'info') return 'info'
  if (lower === 'debug' || lower === 'ddebug') return 'debug'
}

function normalizeAnchorKey(line) {
  return line.replace(/^\d+[:\t|]\s*/, '').replace(timestampPattern, '<ts>').replace(/\*\d+/g, '*N').replace(/\s+/g, ' ').trim().slice(0, 100)
}

export function buildC2Digest({ label, source, meta, rawText, byteLength, maxBytes = 1200, reason, isBash = false }) {
  if (typeof rawText !== 'string' || !rawText) return
  const totalBytes = isNonNegInt(byteLength) ? byteLength : Buffer.byteLength(rawText)
  if (totalBytes <= 400) return
  const { unwrapped, lines, totalLines, truncatedScan } = extractReadOnlyLines(rawText)
  if (!lines.length) return

  const metaTotal = isNonNegInt(meta?.totalLines) ? meta.totalLines : undefined
  const metaOffset = isPosInt(meta?.offset) ? meta.offset : undefined
  const metaCount = isPosInt(meta?.lines) ? meta.lines : undefined
  const rangePart = metaOffset !== undefined && metaCount !== undefined
    ? ` L${metaOffset}-${metaOffset + metaCount - 1}${metaTotal !== undefined ? `/${metaTotal}` : ''}`
    : ` ${totalLines} lines${truncatedScan ? ` (first ${MAX_SCAN_LINES} scanned)` : ''}`
  const eofPart = metaOffset !== undefined && metaCount !== undefined && metaTotal !== undefined
    ? (metaOffset + metaCount - 1 >= metaTotal ? ', EOF' : ', truncated') : ''
  const reasonPart = reason === 'superseded' ? ', superseded' : ''
  const viewPart = unwrapped ? ', logical' : ''
  const header = `[Staged ${label || source || 'output'}${rangePart}, ${totalBytes} B${eofPart}${reasonPart}${viewPart}]`

  const statusMarkers = isBash ? extractTrailingBashMarkers(rawText) : []

  let firstTs, lastTs, logSignals = 0
  const counts = { emerg: 0, error: 0, warn: 0, notice: 0, info: 0, debug: 0 }
  const severe = []
  const errors = []
  const seenErrors = new Set()
  const outlines = []
  const lineBase = metaOffset ?? 1

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed) continue
    const ts = timestampPattern.exec(trimmed)
    if (ts) {
      if (!firstTs) firstTs = ts[0]
      lastTs = ts[0]
      logSignals++
    }
    const lv = levelPattern.exec(trimmed)
    if (lv) {
      const key = normalizeLevel(lv[1] || lv[2])
      if (key) counts[key]++
      logSignals++
    }
    if (severePattern.test(trimmed) && severe.length < 10) {
      severe.push(`L${lineBase + i}: ${truncateUtf8(trimmed, 180)}`)
    } else if (errorPattern.test(trimmed) && errors.length < 8) {
      const sig = normalizeAnchorKey(trimmed)
      if (!seenErrors.has(sig)) {
        seenErrors.add(sig)
        errors.push(`L${lineBase + i}: ${truncateUtf8(trimmed, 180)}`)
      }
    }
    const strippedNum = trimmed.replace(/^\d+[:\t|]\s*/, '')
    if (outlines.length < 12 && outlinePattern.test(strippedNum)) {
      outlines.push(`L${lineBase + i}: ${truncateUtf8(strippedNum, 100)}`)
    }
  }

  const parts = [truncateUtf8(header, maxBytes)]
  const footer = 'Archived after you viewed the full output earlier in this turn; do not re-read unless exact omitted lines are needed now.'
  const footerBytes = Buffer.byteLength('\n' + footer)
  const budget = Math.max(0, maxBytes - footerBytes)
  let used = Buffer.byteLength(parts[0])
  const pushLine = text => {
    const cost = Buffer.byteLength('\n' + text)
    if (used + cost > budget) return false
    parts.push(text)
    used += cost
    return true
  }
  if (statusMarkers.length) pushLine(truncateUtf8(`Status: ${statusMarkers.join(' ')}`, Math.min(240, maxBytes)))
  const pushSection = (heading, items) => {
    if (!items.length) return
    const firstCost = Buffer.byteLength('\n' + heading + '\n  ' + items[0])
    if (used + firstCost > budget) return
    pushLine(heading)
    for (const item of items) if (!pushLine(`  ${item}`)) break
  }

  const isLog = logSignals >= 2 || severe.length > 0 || errors.length >= 2 || (errors.length === 1 && outlines.length < 3)
  if (isLog) {
    if (firstTs && lastTs && firstTs !== lastTs) pushLine(`Time: ${firstTs} .. ${lastTs}`)
    else if (firstTs) pushLine(`Time: ${firstTs}`)
    const levelSummary = Object.entries(counts).filter(([, n]) => n > 0).map(([k, n]) => `${k}=${n}`).join(' ')
    if (levelSummary) pushLine(`Levels: ${levelSummary}`)
    pushSection('Anchors:', [...severe, ...errors])
  } else if (outlines.length >= 2) {
    pushSection('Outline:', outlines)
  } else {
    const nonEmpty = lines.map((l, i) => [i, l.trim()]).filter(([, l]) => l)
    if (nonEmpty.length) pushLine(`Head: L${lineBase + nonEmpty[0][0]}: ${truncateUtf8(nonEmpty[0][1], 160)}`)
    if (nonEmpty.length >= 3) {
      const last = nonEmpty.at(-1)
      pushLine(`Tail: L${lineBase + last[0]}: ${truncateUtf8(last[1], 160)}`)
    }
    if (nonEmpty.length >= 2) pushLine(`Head2: L${lineBase + nonEmpty[1][0]}: ${truncateUtf8(nonEmpty[1][1], 160)}`)
  }

  const body = parts.join('\n')
  const result = Buffer.byteLength(body + '\n' + footer) <= maxBytes ? `${body}\n${footer}` : truncateUtf8(body, maxBytes)
  return Buffer.byteLength(result) < totalBytes ? result : undefined
}

export function alignPageEnd(text, start, stop, end, maxBacktrackBytes = 256) {
  if (stop >= end || stop <= start + 1 || maxBacktrackBytes <= 0) return stop
  // Compute floor by backtracking at most maxBacktrackBytes UTF-8 bytes without splitting surrogate pairs.
  let bytes = 0
  let floor = stop
  while (floor > start + 1) {
    const prev = floor - 1
    const code = text.charCodeAt(prev)
    let step = 1
    let charBytes = code <= 0x7F ? 1 : code <= 0x7FF ? 2 : 3
    if (code >= 0xDC00 && code <= 0xDFFF && prev > start) {
      const high = text.charCodeAt(prev - 1)
      if (high >= 0xD800 && high <= 0xDBFF) { step = 2; charBytes = 4 }
    }
    if (bytes + charBytes > maxBacktrackBytes) break
    bytes += charBytes
    floor -= step
  }
  if (floor <= start) floor = start + 1
  // Require strictly more than 1 code point ahead of floor (skip tiny pages).
  if (floor === stop) return stop
  for (let i = stop - 1; i >= floor; i--) {
    if (text.charCodeAt(i) === 10) return i + 1
  }
  // Check JSON-escaped \n (including trailing part of \r\n) with an even count of preceding backslashes across the full string.
  const evenBackslashes = index => {
    let count = 0
    for (let j = index - 1; j >= 0 && text.charCodeAt(j) === 92; j--) count++
    return count % 2 === 0
  }
  for (let i = stop - 2; i >= floor; i--) {
    if (text.charCodeAt(i) === 92 && text.charCodeAt(i + 1) === 110 && evenBackslashes(i)) {
      return i + 2
    }
  }
  return stop
}

export function selectEntriesToSeal({
  entries,
  currentStep,
  triggers = {},
  pinnedTargets = new Set(),
  densityRatio = 1,
  measuredTotal = null,
  estThreshold = null,
  settings,
}) {
  const open = entries.filter(entry => !entry.sealed && !entry.skipStage && !entry.isWrapper)
  if (!open.length) return { selected: [], reason: null, hardPressure: false }
  const bySeq = new Map(open.map(entry => [entry.seq, entry]))
  const ratio = Math.min(3, Math.max(1, Number.isFinite(densityRatio) ? densityRatio : 1))
  const rawEst = entry => Math.max(0, entry.estimatedTokens ?? 0)
  const cal = entry => rawEst(entry) * ratio
  const rawSavedFor = (entry, payload) => {
    const est = rawEst(entry)
    return payload === 'c2' ? Math.max(0, est - Math.min(Math.floor(est * 0.5), 250)) : Math.max(0, est - Math.min(est, 40))
  }
  const openStepsDesc = [...new Set(open.map(entry => entry.step))].sort((a, b) => b - a)
  const protectedSteps = new Set(openStepsDesc.slice(0, settings.keepRecentSteps))
  const hardPressure = estThreshold !== null && measuredTotal !== null &&
    measuredTotal >= estThreshold - settings.safetyReserveTokens

  const eligible = (entry, allowPinned = false, allowLatest = false) => {
    if (!entry.consumed || entry.readOnly) return false
    if (!allowPinned && entry.targetKey && pinnedTargets.has(entry.targetKey)) return false
    if (entry.step >= currentStep) return false
    return allowLatest || !protectedSteps.has(entry.step)
  }

  const chosen = new Map() // seq -> { seq, payload, reason }
  const mark = (entry, payload, reason) => {
    const prev = chosen.get(entry.seq)
    if (!prev || (prev.payload === 'c1' && payload === 'c2')) chosen.set(entry.seq, { seq: entry.seq, payload, reason })
  }
  let primaryReason = null
  const noteReason = reason => { if (!primaryReason) primaryReason = reason }

  // Superseded reads (covered by a later, already-consumed live read of the same path covering >= range).
  const allBySeq = new Map(entries.map(entry => [entry.seq, entry]))
  const superseded = open.filter(entry => entry.superseded &&
    (!entry.supersededBySeq || (() => { const newer = allBySeq.get(entry.supersededBySeq); return newer?.consumed === true && !newer.sealed })()) &&
    eligible(entry, true, true))
  const confirmedSuperseded = new Set(superseded.map(entry => entry.seq))
  const supersededTokens = superseded.reduce((sum, entry) => sum + cal(entry), 0)
  if (supersededTokens >= settings.minSealTokens) {
    for (const entry of superseded) mark(entry, 'c1', 'superseded')
    noteReason('superseded')
  }

  // B1: successful edit/write/apply_patch or configured verification command.
  const latestEditedSeqs = new Set()
  if (triggers.writeSuccess || triggers.verifySuccess) {
    const b1Step = triggers.b1Step ?? currentStep - 1
    const editedList = triggers.editedPaths ? [...triggers.editedPaths] : []
    for (const editedPath of editedList) {
      const key = `path:${editedPath}`
      let newestSeq
      for (const entry of open) {
        if (!entry.readOnly && entry.targetKey === key && entry.step < b1Step) {
          newestSeq = newestSeq === undefined ? entry.seq : Math.max(newestSeq, entry.seq)
        }
      }
      if (newestSeq !== undefined) latestEditedSeqs.add(newestSeq)
    }
    const candidates = open.filter(entry => entry.step < b1Step && eligible(entry, false, true) &&
      (hardPressure || !latestEditedSeqs.has(entry.seq)))
    if (candidates.length) {
      for (const entry of candidates) mark(entry, confirmedSuperseded.has(entry.seq) ? 'c1' : 'c2', 'b1-write')
      noteReason('b1-write')
    }
  }

  // B3: passive completion (timeline done, todo completed, or substantial visible summary).
  const b3Payload = triggers.substantialText && !triggers.timelineDone && !triggers.todoCompleted ? 'c1' : 'c2'
  if (triggers.timelineDone || triggers.todoCompleted || triggers.substantialText) {
    const b3Step = triggers.b3Step ?? currentStep - 1
    const candidates = open.filter(entry => entry.step < b3Step && eligible(entry, false, true))
    if (candidates.length) {
      for (const entry of candidates) mark(entry, confirmedSuperseded.has(entry.seq) ? 'c1' : b3Payload, 'b3-done')
      noteReason('b3-done')
    }
  }

  // B2: target cluster switch keeping the newest `keepRecentClusters` clusters open (tie-break by maxSeq).
  const clusterStats = new Map() // key -> { step, seq }
  for (const entry of open) {
    if (!entry.targetKey) continue
    const prev = clusterStats.get(entry.targetKey)
    if (!prev || entry.step > prev.step || (entry.step === prev.step && entry.seq > prev.seq)) {
      clusterStats.set(entry.targetKey, { step: entry.step, seq: entry.seq })
    }
  }
  // Keep a grep/glob cluster grouped with subsequent reads of files under its directory
  // without consuming a separate keepRecentClusters slot.
  const clusterAlias = new Map()
  for (const [key, stat] of clusterStats.entries()) {
    if (!key.startsWith('search:')) continue
    const dir = key.slice(7).replace(/\/+$/, '')
    if (!dir || dir === '.') continue
    let newestKey
    let newestStep = stat.step
    let newestSeq = stat.seq
    for (const [other, otherStat] of clusterStats.entries()) {
      if ((other.startsWith(`path:${dir}/`) || other === `path:${dir}`) &&
          (otherStat.step > newestStep || (otherStat.step === newestStep && otherStat.seq > newestSeq))) {
        newestKey = other
        newestStep = otherStat.step
        newestSeq = otherStat.seq
      }
    }
    if (newestKey) clusterAlias.set(key, newestKey)
  }
  const primaryClusters = new Map()
  for (const [key, stat] of clusterStats.entries()) {
    const canonical = clusterAlias.get(key) ?? key
    const prev = primaryClusters.get(canonical)
    if (!prev || stat.step > prev.step || (stat.step === prev.step && stat.seq > prev.seq)) {
      primaryClusters.set(canonical, { key: canonical, step: stat.step, seq: stat.seq })
    }
  }
  if (primaryClusters.size > settings.keepRecentClusters) {
    const sortedClusters = [...primaryClusters.values()].sort((a, b) =>
      b.step - a.step || b.seq - a.seq || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    const keep = new Set(sortedClusters.slice(0, settings.keepRecentClusters).map(item => item.key))
    const older = open.filter(entry => entry.targetKey && !keep.has(clusterAlias.get(entry.targetKey) ?? entry.targetKey) && eligible(entry) && !chosen.has(entry.seq))
    const olderTokens = older.reduce((sum, entry) => sum + cal(entry), 0)
    if (olderTokens >= settings.minSealTokens) {
      for (const entry of older) mark(entry, confirmedSuperseded.has(entry.seq) ? 'c1' : 'c2', 'b2-switch')
      noteReason('b2-switch')
    }
  }

  // B6: calibrated open-working-set cap (hysteresis to 60%) + heuristic tight-window pressure guard.
  const openTokensCal = open.reduce((sum, entry) => sum + cal(entry), 0)
  const openCap = estThreshold !== null
    ? Math.min(settings.maxOpenTokens, Math.floor(estThreshold * settings.openWindowRatio))
    : settings.maxOpenTokens
  const capNeededCal = openTokensCal > openCap ? openTokensCal - Math.floor(openCap * 0.6) : 0
  let pressureNeededRaw = 0
  if (hardPressure) {
    const target = Math.max(0, estThreshold - settings.safetyReserveTokens - Math.floor(settings.safetyReserveTokens * 0.3))
    pressureNeededRaw = Math.max(1, measuredTotal - target)
  }
  if (capNeededCal > 0 || pressureNeededRaw > 0) {
    let savedCal = 0
    let savedRaw = 0
    for (const { seq, payload } of chosen.values()) {
      const entry = bySeq.get(seq)
      if (!entry) continue
      savedCal += rawSavedFor(entry, payload) * ratio
      savedRaw += rawSavedFor(entry, payload)
    }
    const passes = hardPressure
      ? [[false, false], [true, false], [true, true]]
      : [[false, false]]
    for (const [allowPinned, allowLatest] of passes) {
      const done = () => (allowPinned || allowLatest)
        ? savedRaw >= pressureNeededRaw
        : (savedCal >= capNeededCal && savedRaw >= pressureNeededRaw)
      if (done()) break
      const pool = open.filter(entry => !chosen.has(entry.seq) && eligible(entry, allowPinned, allowLatest))
        .sort((a, b) => a.seq - b.seq)
      for (const entry of pool) {
        if (done()) break
        const payload = confirmedSuperseded.has(entry.seq) ? 'c1' : 'c2'
        mark(entry, payload, 'b6-pressure')
        const delta = rawSavedFor(entry, payload)
        savedCal += delta * ratio
        savedRaw += delta
      }
    }
    if (chosen.size && (savedCal > 0 || savedRaw > 0)) noteReason('b6-pressure')
  }

  if (!chosen.size) return { selected: [], reason: null, hardPressure }

  // Keep parallel tool-call batches atomic when all open siblings are eligible and unprotected by B1.
  // Superseded-only picks do not pull unrelated active siblings from the same batch.
  const touchedBatches = new Map() // batchId -> { reason, payload }
  for (const { seq, reason, payload } of chosen.values()) {
    if (reason === 'superseded') continue
    const entry = bySeq.get(seq)
    if (entry?.batchId === undefined) continue
    const prev = touchedBatches.get(entry.batchId)
    if (!prev || (prev.payload === 'c1' && payload === 'c2')) {
      touchedBatches.set(entry.batchId, { reason, payload })
    }
  }
  const byBatch = new Map()
  for (const entry of open) {
    if (entry.readOnly || entry.batchId === undefined || !touchedBatches.has(entry.batchId)) continue
    let list = byBatch.get(entry.batchId)
    if (!list) { list = []; byBatch.set(entry.batchId, list) }
    list.push(entry)
  }
  for (const [batchId, siblings] of byBatch.entries()) {
    const info = touchedBatches.get(batchId)
    const allowLatest = hardPressure || info.reason === 'b1-write' || info.reason === 'b3-done'
    const unchosen = siblings.filter(entry => !chosen.has(entry.seq))
    if (!unchosen.length) continue
    const canFoldAll = unchosen.every(entry =>
      eligible(entry, hardPressure, allowLatest) && (hardPressure || !latestEditedSeqs.has(entry.seq)))
    if (canFoldAll) {
      for (const entry of unchosen) {
        const payload = confirmedSuperseded.has(entry.seq) ? 'c1' : info.reason === 'b3-done' ? b3Payload : 'c2'
        mark(entry, payload, info.reason)
      }
    }
  }

  // Fold in any remaining eligible superseded entries together to avoid an extra cache break.
  for (const entry of superseded) if (!chosen.has(entry.seq)) mark(entry, 'c1', 'superseded')

  const selected = [...chosen.values()].sort((a, b) => a.seq - b.seq)
  return { selected, reason: primaryReason, hardPressure }
}

const cardUuidPattern = /\bcs-file-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/g

function summarizeCardRecords(records) {
  const byId = new Map()
  for (const record of records ?? []) {
    if (!record?.id || record.confirmed !== true) continue
    let entry = byId.get(record.id)
    if (!entry) {
      entry = { id: record.id, maxObs: record.observation ?? -1, parts: 0, partNums: [], sources: [] }
      byId.set(record.id, entry)
    }
    if ((record.observation ?? -1) > entry.maxObs) entry.maxObs = record.observation ?? -1
    entry.parts++
    if (Number.isSafeInteger(record.part) && record.part > 0 && !entry.partNums.includes(record.part)) {
      entry.partNums.push(record.part)
    }
    const raw = typeof record.source === 'string' ? record.source.trim() : ''
    const short = raw ? truncateUtf8(raw.startsWith('/') ? basename(raw) : raw.replace(/\s+/g, ' '), 28) : ''
    if (short && !entry.sources.includes(short) && entry.sources.length < 3) entry.sources.push(short)
  }
  for (const entry of byId.values()) entry.partNums.sort((a, b) => a - b)
  return byId
}

function formatCardDetail(item) {
  const isSparse = item.partNums.length > 0 && !item.partNums.every((p, idx) => p === idx + 1)
  if (isSparse) {
    const tag = item.partNums.length === 1
      ? `part=${item.partNums[0]}`
      : `parts=[${item.partNums.slice(0, 6).join(',')}${item.partNums.length > 6 ? ',...' : ''}]`
    return item.sources.length ? ` (${tag}: ${item.sources.join(', ')})` : ` (${tag})`
  }
  return item.sources.length ? ` (${item.parts}p: ${item.sources.join(', ')})` : item.parts > 1 ? ` (${item.parts}p)` : ''
}

export function buildCompactionCardIndex({ records, summaryText = '', seenIds, maxCards = 24, maxBytes = 1200 }) {
  const byId = summarizeCardRecords(records)
  const ordered = [...byId.values()].sort((a, b) => b.maxObs - a.maxObs)
  const missing = ordered.filter(item => !seenIds?.has(item.id) && !summaryText.includes(item.id)).slice(0, maxCards)
  if (!missing.length) return ''
  const header = '[Active Context Staging Cards — exact IDs, reopen via context_staging_read]'
  let used = Buffer.byteLength('\n\n' + header)
  // Pass 1: fit as many bare exact UUID lines as possible.
  const kept = []
  for (const item of missing) {
    const bare = `- ${item.id}`
    const cost = Buffer.byteLength('\n' + bare)
    if (used + cost > maxBytes) break
    kept.push({ bare, detail: formatCardDetail(item) })
    used += cost
  }
  if (!kept.length) return ''
  // Pass 2: upgrade kept entries with source details while budget remains.
  for (const entry of kept) {
    if (!entry.detail) continue
    const extra = Buffer.byteLength(entry.detail)
    if (used + extra <= maxBytes) {
      entry.bare += entry.detail
      used += extra
    }
  }
  return `\n\n${[header, ...kept.map(entry => entry.bare)].join('\n')}`
}

function isFoldableTextMessage(message) {
  const content = message?.content
  return Array.isArray(content) && content.every(block =>
    block?.type === 'text' || block?.type === 'reasoning' || block?.type === 'tool-call')
}

function isToolPairingBalancedSlice(slice) {
  if (slice.length < 2) return false
  const openCalls = new Set()
  for (const ev of slice) {
    if (ev.type === 'assistant/message') {
      const calls = (ev.message?.content ?? []).filter(b => b?.type === 'tool-call')
      if (!calls.length) return false
      for (const call of calls) {
        if (typeof call.id !== 'string' || !call.id || openCalls.has(call.id)) return false
        openCalls.add(call.id)
      }
    } else if (ev.type === 'tool/result') {
      const callId = ev.message?.source?.callId ?? ev.data?.message?.source?.callId
      if (typeof callId !== 'string' || !openCalls.delete(callId)) return false
    } else {
      return false
    }
  }
  return openCalls.size === 0
}

export function selectTurnFoldSpan({ surfaceEvents, turn, userSeq, answerSeq, retainedSeqs = new Set() }) {
  if (!Array.isArray(surfaceEvents) || !surfaceEvents.length) return null
  const answerIdx = surfaceEvents.findIndex(ev => ev?.seq === answerSeq)
  if (answerIdx < 2 || surfaceEvents[answerIdx]?.type !== 'assistant/message') return null
  let firstIdx = answerIdx
  for (let i = answerIdx - 1; i >= 0; i--) {
    const ev = surfaceEvents[i]
    if (!ev) break
    if (i === 0 && ev.type === 'system/message') break
    if (userSeq !== undefined && userSeq !== null && ev.seq <= userSeq) break
    if (ev.type === 'user/message' || ev.type === 'developer/message' || ev.type === 'system/message') break
    if (ev.data?.turn !== undefined && ev.data.turn !== turn) break
    if (ev.type !== 'assistant/message' && ev.type !== 'tool/result') break
    if (ev.data?.interrupted === true) break
    if (ev.type === 'tool/result') {
      if (retainedSeqs.has(ev.seq)) break
      const content = ev.message?.content
      if (!Array.isArray(content) || content.some(b => b?.type !== 'text')) break
    } else if (!isFoldableTextMessage(ev.message)) {
      break
    }
    firstIdx = i
  }
  if (firstIdx >= answerIdx) return null
  let startIdx = firstIdx
  let endIdx = answerIdx - 1
  while (startIdx <= endIdx) {
    const ev = surfaceEvents[startIdx]
    const prev = startIdx > 0 ? surfaceEvents[startIdx - 1] : undefined
    // Fail closed so a replacement user/message never immediately follows a kept tool/result.
    if (ev.type === 'assistant/message' && prev?.type !== 'tool/result') break
    startIdx++
  }
  while (endIdx >= startIdx && surfaceEvents[endIdx].type !== 'tool/result') endIdx--
  if (startIdx >= endIdx) return null
  const events = surfaceEvents.slice(startIdx, endIdx + 1)
  if (!isToolPairingBalancedSlice(events)) return null
  let shadowedTokenCount = 0
  for (const ev of events) {
    if (!isNonNegInt(ev.tokens)) return null
    shadowedTokenCount += ev.tokens
  }
  return {
    startSeq: events[0].seq,
    endSeq: events.at(-1).seq,
    startIdx,
    endIdx,
    events,
    shadowedSeqs: events.map(ev => ev.seq),
    shadowedTokenCount,
  }
}

function extractTargetLabel(name, argsText, meta) {
  if (name === 'edit' || name === 'write' || name === 'apply_patch') {
    const edited = extractEditedPaths(name, argsText)
    return edited.length ? edited.map(p => basename(p)).join(', ') : ''
  }
  const args = safeJson(argsText)
  if (name === 'read') {
    const p = (typeof meta?.path === 'string' && meta.path) || args?.file_path || args?.path
    return typeof p === 'string' && p ? basename(p) : ''
  }
  if (name === 'grep' || name === 'glob') {
    const pat = typeof args?.pattern === 'string' ? truncateUtf8(args.pattern.replace(/\s+/g, ' '), 24) : ''
    const dir = typeof args?.path === 'string' && args.path ? basename(args.path) : ''
    return [dir, pat].filter(Boolean).join(':')
  }
  if (name === 'bash') {
    const cmd = typeof args?.command === 'string' ? args.command : typeof args?.cmd === 'string' ? args.cmd : ''
    return cmd ? truncateUtf8(cmd.replace(/\s+/g, ' ').trim(), 36) : ''
  }
  const ssh = extractSshCommand(name, argsText)
  if (ssh) return truncateUtf8(ssh.command.replace(/\s+/g, ' ').trim(), 36)
  return ''
}

export function buildTurnFoldManifest({ turn, events, cardRecords = [], maxBytes = 1800 }) {
  const toolCounts = new Map()
  const targets = []
  const seenTargets = new Set()
  const notices = []
  const callMeta = new Map()
  const foundCardIds = new Set()
  const steps = new Set()
  let toolCallCount = 0
  const catalog = summarizeCardRecords(cardRecords)

  const addTarget = value => {
    const trimmed = typeof value === 'string' ? value.trim() : ''
    if (!trimmed || seenTargets.has(trimmed) || targets.length >= 10) return
    seenTargets.add(trimmed)
    targets.push(trimmed)
  }
  const collectCardIds = text => {
    if (typeof text !== 'string' || !text.includes('cs-file-')) return
    for (const match of text.matchAll(cardUuidPattern)) foundCardIds.add(match[0])
  }

  for (const ev of events) {
    if (ev.data?.step !== undefined) steps.add(ev.data.step)
    if (ev.type === 'assistant/message') {
      for (const block of ev.message?.content ?? []) {
        if (block?.type === 'tool-call') {
          toolCallCount++
          const name = typeof block.name === 'string' && block.name ? block.name : 'tool'
          toolCounts.set(name, (toolCounts.get(name) ?? 0) + 1)
          callMeta.set(block.id, { name, args: block.arguments })
          addTarget(extractTargetLabel(name, block.arguments, undefined))
          collectCardIds(block.arguments)
        }
      }
    } else if (ev.type === 'tool/result') {
      const callId = ev.message?.source?.callId ?? ev.data?.message?.source?.callId
      const call = callMeta.get(callId)
      const text = (ev.message?.content ?? []).filter(b => b?.type === 'text').map(b => b.text).join('\n')
      collectCardIds(text)
      if (call?.name === 'read' && ev.data?.meta?.path) addTarget(extractTargetLabel(call.name, call.args, ev.data.meta))
      if (ev.message?.isError === true && notices.length < 4) {
        const firstLine = truncateUtf8((text.split(/\r?\n/).find(l => l.trim()) ?? 'error').trim(), 100)
        notices.push(`- ${call?.name ?? 'tool'} error: ${firstLine}`)
      } else if (call?.name === 'bash' && notices.length < 4) {
        const stripped = text.replace(/\n\[[^\n]*omitted;[^\n]*\]\n\[Source [^\n]+\]\s*$/, '')
        const markers = extractTrailingBashMarkers(stripped)
        if (markers.some(m => bashFailurePattern.test(m))) {
          notices.push(`- bash: ${truncateUtf8(markers.join(' '), 100)}`)
        }
      }
    }
  }

  const header = `[Turn ${turn} process archived: ${Math.max(1, steps.size)} steps, ${toolCallCount} tool calls folded; your final answer follows below.]`
  const sortedTools = [...toolCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const shownTools = sortedTools.slice(0, 8).map(([n, c]) => `${n}x${c}`)
  if (sortedTools.length > 8) shownTools.push(`+${sortedTools.length - 8} more`)
  const toolsLine = truncateUtf8(`Tools: ${shownTools.join(', ')}`, Math.min(180, Math.floor(maxBytes * 0.25)))
  const orderedIds = [
    ...[...foundCardIds].filter(id => catalog.has(id)),
    ...[...foundCardIds].filter(id => !catalog.has(id)),
  ]
  const cardItems = orderedIds.map(id => {
    const info = catalog.get(id)
    return { bare: `- ${id}`, detail: info ? formatCardDetail(info) : '' }
  })

  // Prioritize header, bounded tools, and full un-truncated card UUID lines; trim details/targets/notices if needed.
  const fixedLines = [header, toolsLine]
  const cardHeading = 'Archived cards (exact IDs, reopen via context_staging_read):'
  let used = fixedLines.reduce((sum, l, i) => sum + Buffer.byteLength((i ? '\n' : '') + l), 0)
  const keptCards = []
  if (cardItems.length) {
    const headCost = Buffer.byteLength('\n' + cardHeading)
    const firstBareCost = Buffer.byteLength('\n' + cardItems[0].bare)
    if (used + headCost + firstBareCost <= maxBytes) {
      used += headCost
      // Pass 1: fit as many bare exact UUID lines as possible.
      for (const item of cardItems) {
        const cost = Buffer.byteLength('\n' + item.bare)
        if (used + cost > maxBytes) break
        keptCards.push({ ...item })
        used += cost
      }
      // Pass 2: upgrade kept cards with source details while budget remains.
      for (const item of keptCards) {
        if (!item.detail) continue
        const extra = Buffer.byteLength(item.detail)
        if (used + extra <= maxBytes) {
          item.bare += item.detail
          used += extra
        }
      }
    }
  }
  const optionalLines = []
  if (targets.length) {
    const line = `Targets: ${targets.join(', ')}`
    const cost = Buffer.byteLength('\n' + line)
    if (used + cost <= maxBytes) { optionalLines.push(line); used += cost }
    else {
      const compact = truncateUtf8(line, Math.max(20, maxBytes - used - 1))
      const compactCost = Buffer.byteLength('\n' + compact)
      if (maxBytes - used > 24 && compactCost <= maxBytes - used) { optionalLines.push(compact); used += compactCost }
    }
  }
  if (notices.length) {
    const nHead = 'Notices:'
    const firstCost = Buffer.byteLength('\n' + nHead + '\n' + notices[0])
    if (used + firstCost <= maxBytes) {
      optionalLines.push(nHead)
      used += Buffer.byteLength('\n' + nHead)
      for (const note of notices) {
        const cost = Buffer.byteLength('\n' + note)
        if (used + cost > maxBytes) break
        optionalLines.push(note)
        used += cost
      }
    }
  }
  const out = [...fixedLines, ...optionalLines, ...(keptCards.length ? [cardHeading, ...keptCards.map(item => item.bare)] : [])].join('\n')
  return Buffer.byteLength(out) <= maxBytes ? out : truncateUtf8(out, maxBytes)
}
