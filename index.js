import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const inject = ['sessions', 'tools', 'tokenMeter']

const textBlock = {
  type: 'object', required: ['type', 'text'],
  properties: { type: { const: 'text', type: 'string' }, text: { type: 'string' } },
}
const digest = text => createHash('sha256').update(text).digest('hex')

const sequence = { type: 'integer' }
const sequenceRange = { startSeq: sequence, endSeq: sequence }
const isSequence = seq => Number.isSafeInteger(seq) && seq >= 0
const isText = block => block.type === 'text'
const selectionProperties = {
  sourceSeq: { ...sequence, description: 'Original Session tool result event sequence.' },
  block: { ...sequence, description: 'One-based displayed text block number. Line numbers restart in each block.' },
  startLine: { ...sequence, description: 'One-based inclusive displayed line. Supply both line bounds or omit both to select the whole block.' },
  endLine: { ...sequence, description: 'One-based inclusive displayed line.' },
}
const selectionSchema = {
  type: 'object', required: ['sourceSeq', 'block'], additionalProperties: false, properties: selectionProperties,
}
const displayedLines = text => text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? ['']

function extractDisplay(sourceSeq, content, selections) {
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
    if (!isText(block) || !/Output was truncated|Full formatted result stored at:|tool result middle pruned/.test(block.text)) continue
    const { lines, ranges } = blockAt(index)
    const spillNotice = lines.findLastIndex(line =>
      /^\((?:(?:Omitted \d+ bytes\.|More bytes were omitted\.).*)? Full formatted result stored at: /.test(line))
    if (spillNotice >= 0) ranges.push([spillNotice + 1, lines.length])
    for (const [offset, line] of lines.entries()) {
      if (/^(?:Program completed\. )?Output was truncated\b|^\[\.\.\. tool result middle pruned \.\.\.\]/.test(line) ||
        (offset < spillNotice && /^\[\.\.\.\][\r\n]*$/.test(line))) {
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

const cardFields = {
  task: { type: 'string', description: 'Shared task name for cards that may be combined.' },
  carry: { type: 'array', items: { type: 'string' }, description: 'Effective constraints, failures, applicability, unfinished work and verification gaps to keep verbatim in parent cards.' },
}
const archiveLabel = id => `PTC evidence archived with ${id}.`

function cardText(id, conclusion, carry, childIds) {
  return [
    `Context staging card ${id}`, conclusion,
    ...(carry.length ? ['Keep:', ...carry.map(fact => `- ${fact}`)] : []),
    ...(childIds ? [`Child cards: ${childIds.join(', ')}. Read individually with context_staging_read.`]
      : ['Read original with context_staging_read.']),
  ].join('\n')
}

const cjkChar = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const wordChar = /[\p{L}\p{N}_]/u
const clipText = (text, max) => {
  const flat = String(text).replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function excerptAround(text, terms, max) {
  const flat = String(text).replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  const lower = flat.normalize('NFKC').toLowerCase()
  let found = -1
  for (const term of terms) {
    const index = lower.indexOf(term)
    if (index >= 0 && (found < 0 || index < found)) found = index
  }
  let start = Math.max(0, (found < 0 ? 0 : found) - Math.floor(max / 3))
  if (start + max > flat.length) start = flat.length - max
  return `${start > 0 ? '…' : ''}${flat.slice(start, start + max)}${start + max < flat.length ? '…' : ''}`
}

function textTokens(text) {
  const tokens = []
  let word = ''
  const flush = () => { if (word) { tokens.push(word); word = '' } }
  for (const char of String(text).normalize('NFKC').toLowerCase()) {
    if (cjkChar.test(char)) { flush(); tokens.push(char) }
    else if (wordChar.test(char)) word += char
    else flush()
  }
  flush()
  return tokens
}

function searchTokens(text) {
  return textTokens(text).join(' ')
}

function queryTerms(query) {
  return String(query).normalize('NFKC').toLowerCase().split(/[\s\p{P}]+/u).filter(Boolean)
}

function ftsQuery(query) {
  const terms = queryTerms(query)
  const expressions = []
  for (const term of terms) {
    const tokens = textTokens(term)
    if (!tokens.length) continue
    if (cjkChar.test(term)) expressions.push(`"${tokens.join(' ')}"`)
    else for (const token of tokens) expressions.push(`"${token}"*`)
  }
  return expressions.join(' AND ')
}

const recallAckPattern = /^(?:(?:好的?|好吧|好呀|好滴|行吧?|可以的?|嗯+|哦+|噢|收到(?:了)?|明白(?:了)?|知道了|谢谢(?:你)?|感谢|没问题|对的?|是的|继续(?:吧|啊|呀)?|同意(?:继续)?|开始吧|ok(?:ay)?|yes|yeah|yep|sure|thanks?|thankyou|continue|goon|goahead|done|no|nope|取消|不用了|停|停止|别继续|你好|您好|嗨|hi|hello)[\s\p{P}\p{S}]*)+$/iu
const recallStopPhrases = [
  '请帮我看看', '帮我看看', '帮忙看看', '排查一下', '检查一下', '怎么回事', '怎么样', '怎么办', '为什么', '是不是',
  '有没有', '能不能', '可不可以', '之前那个', '上次那个', '想问一下', '还记得', '然后呢', '是什么', '有哪些', '在哪里',
  '请问一下', '请问', '帮我', '帮忙', '一下', '关于', '那个', '这个', '那些', '这些', '什么', '怎么', '如何',
  '哪里', '哪个', '哪些', '之前', '以前', '上次', '再次', '提起', '旧问题', '问题', '事情', '东西', '我们', '你们',
  '他们', '她们', '它们', '现在', '目前', '然后', '而且', '但是', '所以', '因为', '如果', '的话', '还是', '或者',
  '可以', '需要', '应该', '已经', '一直', '麻烦', '看看', '说说', '聊聊', '处理', '确认', '记得', '说过', '提过',
  '为何', '可能', '大概', '好像', '想问', '谢谢',
].sort((left, right) => right.length - left.length)
const recallParticleChars = new Set('的了吗呢吧啊呀嘛哦嗯哈啦呐呗')
const recallStopCjk = new Set('我你您他她它们这那哪谁啥就还也都很太更最又再也和与及或而但把被给让对从到为以于之其个些请')
const recallEnglishStopwords = new Set([
  'the', 'and', 'for', 'how', 'what', 'why', 'when', 'where', 'which', 'who', 'is', 'are', 'was', 'were', 'be',
  'been', 'do', 'does', 'did', 'can', 'could', 'would', 'should', 'i', 'you', 'we', 'it', 'this', 'that', 'these',
  'those', 'previous', 'again', 'about', 'with', 'from', 'on', 'in', 'at', 'as', 'by', 'please', 'help', 'check',
  'to', 'of', 'a', 'an', 'or', 'my', 'our', 'your', 'me', 'us', 'there', 'here', 'still', 'have', 'has', 'had',
])

function isShortAcknowledgement(text) {
  const normalized = String(text).normalize('NFKC').trim().toLowerCase()
  if (!normalized) return true
  if (!normalized.replace(/[\p{P}\p{S}\s]/gu, '')) return true
  return recallAckPattern.test(normalized)
}

function recallFeatures(text) {
  let normalized = String(text).normalize('NFKC').toLowerCase()
  for (const phrase of recallStopPhrases) normalized = normalized.split(phrase).join(' ')
  const found = new Map()
  const add = (term, weight) => {
    if (!term) return
    const previous = found.get(term)
    if (!previous || previous.weight < weight) found.set(term, { term, weight })
  }
  for (const match of normalized.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[\p{L}\p{N}_]+/gu)) {
    const run = match[0]
    if (cjkChar.test(run[0])) {
      const chars = Array.from(run)
      if (chars.length === 1) {
        if (!recallStopCjk.has(chars[0]) && !recallParticleChars.has(chars[0])) add(chars[0], 0.5)
      } else {
        for (let index = 0; index + 1 < chars.length; index++) {
          const pair = chars[index] + chars[index + 1]
          if (recallParticleChars.has(chars[index]) || recallParticleChars.has(chars[index + 1])) continue
          if (recallStopCjk.has(chars[index]) && recallStopCjk.has(chars[index + 1])) continue
          add(pair, 1)
        }
      }
    } else {
      if (run.length < 2 || recallEnglishStopwords.has(run)) continue
      add(run, run.length >= 3 ? 1 : 0.5)
    }
  }
  return [...found.values()]
}

function recallCarry(row) {
  try {
    const parsed = JSON.parse(row.carry)
    return Array.isArray(parsed) ? parsed.filter(item => typeof item === 'string') : []
  } catch { return [] }
}

function recallSegments(row) {
  return [row.task ?? '', row.conclusion ?? '', ...recallCarry(row)].filter(segment => typeof segment === 'string' && segment.trim())
}

function recallScoreRow(row, features, minScore) {
  if (!features.length) return undefined
  const haystack = recallSegments(row).join('\n').normalize('NFKC').toLowerCase()
  const matched = []
  let matchedWeight = 0
  let totalWeight = 0
  for (const feature of features) {
    totalWeight += feature.weight
    if (haystack.includes(feature.term)) { matched.push(feature.term); matchedWeight += feature.weight }
  }
  if (!matched.length) return undefined
  if (features.length > 1 && matched.length < 2) return undefined
  const score = matchedWeight / totalWeight
  if (score < minScore) return undefined
  return { score, matched }
}

function recallSummary(row, matched, terms) {
  const segments = [row.conclusion, ...recallCarry(row)]
  const seen = new Set()
  const snippets = []
  for (const segment of segments) {
    if (typeof segment !== 'string' || !segment.trim()) continue
    const normalized = segment.normalize('NFKC').toLowerCase()
    if (matched.length && !matched.some(term => normalized.includes(term))) continue
    const flat = segment.replace(/\s+/g, ' ').trim()
    const key = flat.normalize('NFKC').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    snippets.push(excerptAround(flat, matched.length ? matched : terms, 80))
    if (snippets.length === 2) break
  }
  if (!snippets.length) snippets.push(excerptAround(String(row.conclusion || row.task || row.title || ''), terms, 100))
  return clipText(snippets.join(' … '), 120)
}

const recallDefaults = {
  enabled: true, autoRecall: true, autoStage: true,
  batchRatio: 0.05, batchMinTokens: 2000, batchMaxTokens: 8000, nativePressureRatio: 0.8,
  searchPageSize: 5, searchTokenBudget: 1000,
  recallTimeoutMs: 300, recallMaxResults: 3, recallTokenBudget: 200,
  recallMinScore: 0.3, recallCooldownMs: 30000, recallFailureThreshold: 2, recallSilent: false,
}

function validateSettings({ enabled, autoRecall, autoStage, recallSilent, batchRatio, batchMinTokens, batchMaxTokens,
  nativePressureRatio, searchPageSize, searchTokenBudget, recallTimeoutMs, recallMaxResults, recallTokenBudget,
  recallMinScore, recallCooldownMs, recallFailureThreshold }) {
  if ([enabled, autoRecall, autoStage, recallSilent].some(value => typeof value !== 'boolean')) {
    throw new Error('Context staging switches must be boolean')
  }
  if (!Number.isFinite(batchRatio) || batchRatio <= 0 || batchRatio > 1 ||
    !Number.isSafeInteger(batchMinTokens) || batchMinTokens < 1 ||
    !Number.isSafeInteger(batchMaxTokens) || batchMaxTokens < batchMinTokens) {
    throw new Error('Invalid context staging batch ratio or token bounds')
  }
  if (!Number.isFinite(nativePressureRatio) || nativePressureRatio <= 0 || nativePressureRatio > 1) {
    throw new Error('Invalid context staging native pressure ratio')
  }
  if (!Number.isSafeInteger(searchPageSize) || searchPageSize < 1 || searchPageSize > 50 ||
    !Number.isSafeInteger(searchTokenBudget) || searchTokenBudget < 1) {
    throw new Error('Invalid context staging search defaults')
  }
  if (!Number.isFinite(recallTimeoutMs) || recallTimeoutMs <= 0 || recallTimeoutMs > 60000) {
    throw new Error('Invalid context staging recall timeout')
  }
  if (!Number.isSafeInteger(recallMaxResults) || recallMaxResults < 1 || recallMaxResults > 20) {
    throw new Error('Invalid context staging recall result limit')
  }
  if (!Number.isSafeInteger(recallTokenBudget) || recallTokenBudget < 1) {
    throw new Error('Invalid context staging recall token budget')
  }
  if (!Number.isFinite(recallMinScore) || recallMinScore <= 0 || recallMinScore > 1) {
    throw new Error('Invalid context staging recall relevance threshold')
  }
  if (!Number.isFinite(recallCooldownMs) || recallCooldownMs < 0) {
    throw new Error('Invalid context staging recall cooldown')
  }
  if (!Number.isSafeInteger(recallFailureThreshold) || recallFailureThreshold < 1) {
    throw new Error('Invalid context staging recall failure threshold')
  }
}

export function resolveSettings(config = {}) {
  const { snapshotPath, workspaceOverrides = {}, embeddingBaseUrl, embeddingModel, sqliteVecPath, ...global } = config
  const inherited = { ...recallDefaults, ...global }
  validateSettings(inherited)
  if (!workspaceOverrides || typeof workspaceOverrides !== 'object' || Array.isArray(workspaceOverrides)) {
    throw new Error('Configure context staging workspaceOverrides as a map of absolute paths')
  }
  const workspaces = new Map()
  for (const [path, override] of Object.entries(workspaceOverrides)) {
    if (!isAbsolute(path) || !override || typeof override !== 'object' || Array.isArray(override) ||
      Object.keys(override).some(key => !Object.hasOwn(recallDefaults, key))) {
      throw new Error('Invalid context staging workspace override')
    }
    const settings = { ...inherited, ...override }
    validateSettings(settings)
    workspaces.set(path, settings)
  }
  return session => workspaces.get(session?.header?.cwd) ?? inherited
}

function resolveRecallEmbedding({ embeddingBaseUrl, embeddingModel, sqliteVecPath } = {}) {
  const base = typeof embeddingBaseUrl === 'string' ? embeddingBaseUrl.trim() : ''
  const model = typeof embeddingModel === 'string' ? embeddingModel.trim() : ''
  if (!base || !model) return { enabled: false, reason: 'embedding service is not configured' }
  let url
  try { url = new URL(base) } catch { return { enabled: false, reason: 'invalid embedding service URL' } }
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname)) {
    return { enabled: false, reason: 'embedding service must be a loopback URL' }
  }
  const normalized = base.replace(/\/+$/, '')
  return { enabled: true, model, endpoint: normalized.endsWith('/embeddings') ? normalized : `${normalized}/embeddings`, sqliteVecPath }
}

const encodeVector = values => new Uint8Array(Float32Array.from(values).buffer)

function searchRecord(id, saved, card) {
  const lines = card.split(/\r?\n/)
  const conclusionLines = []
  const retained = []
  const carry = Array.isArray(saved.carry) ? saved.carry.filter(item => typeof item === 'string') : []
  let section = 'conclusion'
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index]
    if (line.startsWith('Retained excerpts')) { section = 'retained'; continue }
    if (section === 'conclusion' && (line === 'Keep:' || line === 'Read original with context_staging_read.' ||
      line.startsWith('Child cards:'))) {
      section = 'marker'
      continue
    }
    if (section === 'conclusion') conclusionLines.push(line)
    else if (section === 'retained' && !line.startsWith('Session event ')) retained.push(line)
  }
  const conclusion = conclusionLines.join('\n').trim()
  const children = Array.isArray(saved.children) ? saved.children.filter(item => typeof item === 'string') : []
  const corrects = card.match(/^Corrects (cs-[A-Za-z0-9-]+)/m)?.[1] ?? null
  const kind = children.length ? 'parent' : Array.isArray(saved.entries) ? 'phase' : corrects ? 'correction' : 'stage'
  const source = kind === 'parent' ? 'merge' : kind === 'phase' ? 'phase' : kind === 'correction' ? 'review' : 'tool'
  const task = typeof saved.task === 'string' && saved.task.trim() ? saved.task : null
  const firstLine = conclusion.split('\n').find(line => line.trim())?.trim() || id
  const refs = [...new Set([...children, corrects].filter(Boolean))]
  const searchText = [task ?? '', conclusion, ...carry, ...retained].join('\n').normalize('NFKC').toLowerCase()
  return {
    kind, source, task, title: clipText(task ?? firstLine, 60), conclusion, carry, refs, corrects,
    searchText, segments: [task, conclusion, ...carry].filter(segment => typeof segment === 'string' && segment.trim()),
  }
}

function parseTimeBound(value, label) {
  if (value === undefined) return undefined
  let time
  if (typeof value === 'number') time = value
  else {
    const text = String(value).trim()
    time = /^-?\d+$/.test(text) ? Number(text) : Date.parse(text)
  }
  if (!Number.isFinite(time)) throw new Error(`Invalid ${label} time`)
  return time
}

const cardTypeAliases = {
  stage: 'stage', tool: 'stage', 'tool-result': 'stage', 'tool/result': 'stage', output: 'stage',
  phase: 'phase', parent: 'parent', merge: 'parent', correction: 'correction', review: 'correction',
}
const cardSourceAliases = {
  tool: 'tool', 'tool-result': 'tool', 'tool/result': 'tool', stage: 'tool',
  phase: 'phase', merge: 'merge', parent: 'merge', review: 'review', correction: 'review',
}

function normalizeFilter(value, aliases, label) {
  if (value === undefined) return undefined
  const normalized = aliases[String(value).normalize('NFKC').toLowerCase()]
  if (!normalized) throw new Error(`Unknown card ${label}: ${value}`)
  return normalized
}

function replaceAt(seq) {
  return { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] }
}

function surfacePosition(session, surface, seq) {
  // A node can have at most one later surface node per later log event.
  return surface.indexOf(seq, Math.max(0, surface.length - (session.seq - seq)))
}

function recoveryContent(event, content) {
  const displayed = JSON.stringify(content)
  return displayed === JSON.stringify(event.data.message.content) ? { sha256: digest(displayed) } : content
}

async function restoreContent(session, seq, type, saved) {
  if (Array.isArray(saved)) return saved
  const [event] = await session.readEvents(seq, seq + 1)
  if (event?.seq === seq && event.type === type && event.surfaceOp === 'append') {
    const { content } = event.data.message
    if (digest(JSON.stringify(content)) === saved.sha256) return content
  }
  throw new Error('The original Session output is unavailable for this saved ID')
}

function archivedResult(row, saved, sourceSeq) {
  if (Array.isArray(saved.entries)) return saved.entries.find(entry => entry.seq === sourceSeq && entry.type === 'tool/result')
  if (!saved.children && (sourceSeq ?? row.source_seq) === row.source_seq) {
    return { seq: row.source_seq, type: 'tool/result', content: saved.output ?? saved }
  }
}

function comparisonText({ text }) {
  // Compare the preview and its omission notice without interpreting the temporary locator.
  return text.replace(/^(\((?:(?:Omitted \d+ bytes\.|More bytes were omitted\.).*)? Full formatted result stored at: ).+?(\. Use read[^\r\n]*\))(?=\r?$)/gm, '$1<temporary locator>$2')
}

function selectPhase(session, events, readSeq, retainSeqs, retainBySeq, pendingSources) {
  const surface = session.surface.nodes
  const skipped = []
  const runs = []
  let run
  let group
  function skip(first, last, reason) {
    skipped.push({ startSeq: first, endSeq: last, reason })
    run = undefined
  }
  function finishGroup() {
    if (!group) return
    const { entries, pending, reason } = group
    const first = entries[0].event.seq
    const last = entries.at(-1).event.seq
    const nextPosition = run ? run.position + run.entries.length : -1
    if (surface[nextPosition] !== first) run = undefined
    const position = run ? nextPosition : surfacePosition(session, surface, first)
    const current = position >= 0 && entries.every(({ event }, index) => surface[position + index] === event.seq)
    const ineligible = reason
      || (pending.size ? 'Incomplete PTC call group' : undefined)
      || (last >= readSeq ? 'PTC results have not been read by a later assistant step' : undefined)
      || (entries.some(({ event }) => retainSeqs.has(event.seq)) ? 'Requested original retention' : undefined)
      || (entries.some(({ event }) => pendingSources.has(event.seq)) ? 'PTC group is already registered in a pending phase' : undefined)
    if (ineligible) skip(first, last, ineligible)
    else if (!current) skip(first, last, 'PTC group changed on the current request surface')
    else {
      const excerpts = []
      for (const { event, message } of entries) {
        const requested = retainBySeq.get(event.seq)
        if (!requested) continue
        const selected = event.type === 'tool/result' && extractDisplay(event.seq, message.content, requested)
        if (!selected) {
          skip(first, last, `Cannot verify displayed retention at Session event ${event.seq}`)
          group = undefined
          return
        }
        excerpts.push(...selected)
      }
      if (!run) runs.push(run = { position, entries: [] })
      for (const entry of entries) run.entries.push(entry)
      if (excerpts.length) (run.excerpts ??= []).push(...excerpts)
    }
    group = undefined
  }

  for (const event of events) {
    if (!event.surfaceOp) continue
    if (event.surfaceOp !== 'append') {
      finishGroup()
      continue
    }
    const message = session.deriveEventMessage(event)
    if (event.type === 'tool/result' && group) {
      const source = group.entries[0].event.data
      const callId = message?.source?.callId
      if (event.data.turn === source.turn && event.data.step === source.step && group.pending.delete(callId)) {
        group.entries.push({ event, message })
        if (message.role !== 'tool' || message.isError || event.data.error ||
          !message.content.length || !message.content.every(isText)) {
          group.reason ||= 'PTC group contains a failed or unsupported result'
        }
        continue
      }
      group.reason ||= 'PTC results do not match their initiating call group'
    }
    finishGroup()
    const calls = message?.role === 'assistant' ? message.content.filter(block => block.type === 'tool-call') : []
    if (calls.length) {
      const pending = new Set(calls.map(call => call.id))
      const unsupported = calls.some(call => call.name !== 'run_code' || typeof call.id !== 'string')
        || pending.size !== calls.length || event.data.interrupted
        || message.content.some(block => !['tool-call', 'reasoning'].includes(block.type) && !(isText(block) && !block.text.trim()))
      group = { entries: [{ event, message }], pending, reason: unsupported ? 'Unsupported or protected assistant call group' : undefined }
    } else {
      const reason = event.type === 'tool/result' ? 'Result without its initiating message in the selected range' : 'Message preserved outside a PTC call group'
      skip(event.seq, event.seq, reason)
    }
  }
  finishGroup()
  return { runs, skipped }
}

// dsh-compaction-basic 0.3.0-rc.1 exposes its resolved config, but has no
// public effective-threshold resolver. Prices and route metadata come from DSH.
function nativeThreshold(config, header, info) {
  const window = info.context?.contextWindow
  const reserved = header.config.maxTokens ?? info.defaultMaxTokens ?? 0
  const override = config.modelPolicies.find(policy =>
    policy.provider === header.config.provider && policy.model === header.config.model)
  const ratio = override?.thresholdRatio ?? config.thresholdRatio
  const headroom = override?.headroomTokens ?? config.headroomTokens
  const budget = window - reserved
  const threshold = Math.floor(Math.min(window * ratio, budget - headroom))
  const retained = override?.retainTokens ?? (override?.retainRatio === undefined ? config.retainTokens : undefined)
    ?? Math.floor(budget * (override?.retainRatio ?? config.retainRatio))
  if (Number.isSafeInteger(window) && window > 0 && Number.isSafeInteger(reserved) && reserved >= 0 &&
    Number.isSafeInteger(headroom) && headroom >= 0 && ratio > 0 && ratio <= 1 &&
    Number.isSafeInteger(retained) && retained >= 0 && retained < threshold) return threshold
}

export function apply(ctx, config = {}) {
  const { snapshotPath, embeddingBaseUrl, embeddingModel, sqliteVecPath } = config
  const settingsFor = resolveSettings(config)
  const embedding = resolveRecallEmbedding({ embeddingBaseUrl, embeddingModel, sqliteVecPath })
  const sessions = new WeakMap()
  let database
  let disposed = false
  let vectorReady = false
  let vectorLoadError
  const activeEmbeddingRequests = new Set()
  function ensureSearchSchema(connection) {
    connection.exec(`
      CREATE TABLE IF NOT EXISTS card_index (
        session_id TEXT NOT NULL, id TEXT NOT NULL, created_at INTEGER NOT NULL,
        kind TEXT NOT NULL, source TEXT NOT NULL, source_seq INTEGER NOT NULL,
        task TEXT, title TEXT NOT NULL, conclusion TEXT NOT NULL, carry TEXT NOT NULL,
        search_text TEXT NOT NULL, refs TEXT NOT NULL, corrects TEXT,
        PRIMARY KEY (session_id, id)
      ) STRICT;
    `)
    try {
      connection.exec("CREATE VIRTUAL TABLE IF NOT EXISTS card_fts USING fts5(tokens, tokenize = 'unicode61')")
    } catch (error) {
      ctx.logger?.warn('Context staging full-text index unavailable', error)
    }
  }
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
        CREATE TABLE IF NOT EXISTS corrections (
          session_id TEXT NOT NULL, card_id TEXT NOT NULL, correction_id TEXT NOT NULL,
          PRIMARY KEY (session_id, card_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS recall_health (
          session_id TEXT NOT NULL, provider TEXT NOT NULL, failures INTEGER NOT NULL, cooldown_until INTEGER NOT NULL,
          PRIMARY KEY (session_id, provider)
        ) STRICT;
      `)
      ensureSearchSchema(connection)
    } catch (error) {
      connection.close()
      throw error
    }
    database = connection
    return connection
  }
  ctx.effect(() => () => {
    disposed = true
    for (const controller of activeEmbeddingRequests) controller.abort()
    activeEmbeddingRequests.clear()
    database?.close()
    database = undefined
  })

  function sessionState(session, firstSeq = session.seq ?? 0) {
    let state = sessions.get(session)
    if (!state) {
      state = {
        candidates: new Set(), readSeq: -1, firstSeq,
        pendingPhases: new Set(), pendingSources: new Map(), pendingTokens: 0,
        recall: { turn: undefined, injected: new Set(), seenMessages: new Set(), providers: new Map() },
      }
      sessions.set(session, state)
    }
    return state
  }

  function save(session, id, seq, saved, card) {
    const connection = db()
    connection.prepare('INSERT INTO snapshots (session_id, id, source_seq, content, card) VALUES (?, ?, ?, ?, ?)')
      .run(session.id, id, seq, JSON.stringify(saved), card)
    try {
      indexRecord(connection, session.id, id, seq, saved, card)
    } catch (error) {
      ctx.logger?.warn('Context staging search index update failed', error)
    }
  }

  function indexRecord(connection, sessionId, id, seq, saved, card, createdAt = Date.now()) {
    const record = searchRecord(id, saved, card)
    const values = [createdAt, record.kind, record.source, seq, record.task, record.title, record.conclusion,
      JSON.stringify(record.carry), record.searchText, JSON.stringify(record.refs), record.corrects]
    const existing = connection.prepare('SELECT rowid FROM card_index WHERE session_id = ? AND id = ?').get(sessionId, id)
    let rowid
    if (existing) {
      rowid = Number(existing.rowid)
      connection.prepare(`
        UPDATE card_index SET created_at = ?, kind = ?, source = ?, source_seq = ?, task = ?, title = ?,
          conclusion = ?, carry = ?, search_text = ?, refs = ?, corrects = ? WHERE rowid = ?
      `).run(...values, rowid)
    } else {
      const result = connection.prepare(`
        INSERT INTO card_index (session_id, id, created_at, kind, source, source_seq, task, title, conclusion,
          carry, search_text, refs, corrects) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(sessionId, id, ...values)
      rowid = Number(result.lastInsertRowid)
    }
    try {
      connection.prepare('DELETE FROM card_fts WHERE rowid = ?').run(rowid)
      connection.prepare('INSERT INTO card_fts (rowid, tokens) VALUES (?, ?)').run(rowid, searchTokens(record.searchText))
    } catch (error) {
      ctx.logger?.warn('Context staging full-text index update failed', error)
    }
  }

  function syncSearchIndex(sessionId) {
    const connection = db()
    ensureSearchSchema(connection)
    const indexed = new Set(connection.prepare('SELECT id FROM card_index WHERE session_id = ?').all(sessionId)
      .map(row => row.id))
    for (const row of connection.prepare('SELECT id, source_seq, content, card FROM snapshots WHERE session_id = ? ORDER BY rowid').iterate(sessionId)) {
      if (indexed.has(row.id)) continue
      try {
        indexRecord(connection, sessionId, row.id, row.source_seq, JSON.parse(row.content), row.card)
      } catch (error) {
        ctx.logger?.warn('Context staging search index rebuild failed', error)
      }
    }
    for (const row of connection.prepare('SELECT rowid, search_text FROM card_index WHERE session_id = ?').iterate(sessionId)) {
      try {
        const rowid = Number(row.rowid)
        if (!connection.prepare('SELECT rowid FROM card_fts WHERE rowid = ?').get(rowid)) {
          connection.prepare('INSERT INTO card_fts (rowid, tokens) VALUES (?, ?)').run(rowid, searchTokens(row.search_text))
        }
      } catch { /* Full-text index may be unavailable; exact IDs and scans still work. */ }
    }
  }

  function latestCorrection(session, id) {
    return db().prepare(`
      SELECT snapshots.id, snapshots.source_seq, snapshots.card FROM corrections
      JOIN snapshots ON snapshots.session_id = corrections.session_id AND snapshots.id = corrections.correction_id
      WHERE corrections.session_id = ? AND corrections.card_id = ?
    `).get(session.id, id)
  }

  function removePhase(state, candidate) {
    state.pendingPhases.delete(candidate)
    state.pendingTokens -= candidate.estimatedSaved
    for (const { seq } of candidate.saved) state.pendingSources.delete(seq)
  }

  function revalidate(session, state, skipped) {
    const surface = session.surface.nodes
    for (const pending of state.pendingPhases) {
      const current = pending.runs.every(({ entries }) => {
        const position = surfacePosition(session, surface, entries[0].event.seq)
        return position >= 0 && entries.every(({ event, message }, index) =>
          surface[position + index] === event.seq &&
          JSON.stringify(session.deriveEventMessage(event)) === JSON.stringify(message))
      })
      if (current) continue
      removePhase(state, pending)
      for (const { startSeq, endSeq } of pending.committed) {
        skipped.push({ startSeq, endSeq, reason: 'Pending phase changed on the current request surface' })
      }
    }
  }

  function commitBatch(session, state, skipped) {
    const batch = [...state.pendingPhases]
    const estimatedSaved = state.pendingTokens
    state.pendingPhases.clear()
    state.pendingSources.clear()
    state.pendingTokens = 0
    try {
      const connection = db()
      connection.exec('BEGIN')
      try {
        let nextSeq = session.seq
        for (const pending of batch) {
          const positions = []
          for (const [type] of pending.replacements) {
            if (type === 'user/message') positions.push(nextSeq)
            nextSeq++
          }
          save(session, pending.id, pending.saved[0].seq, {
            entries: pending.saved, positions, task: pending.task, carry: pending.carry,
          }, pending.card)
        }
        connection.exec('COMMIT')
      } catch (error) {
        connection.exec('ROLLBACK')
        throw error
      }
    } catch (error) {
      ctx.logger?.warn('Context staging phase snapshot save failed', error)
      return { status: 'skipped', reason: 'Could not save the snapshot. The original phase remains in context.', skipped }
    }
    try {
      session.append(batch.flatMap(pending => pending.replacements))
    } catch (error) {
      ctx.logger?.warn('Context staging phase replacement failed', error)
      return { status: 'skipped', reason: 'The Session rejected the phase replacement', skipped }
    }
    return { status: 'committed', committed: batch.flatMap(pending => pending.committed), skipped, estimatedSaved }
  }

  function estimateRecallTokens(message) {
    try {
      const used = ctx.tokenMeter?.estimateMessage?.(message)
      if (Number.isFinite(used)) return Math.ceil(used)
    } catch { /* Use a fixed-density fallback. */ }
    return Math.ceil(JSON.stringify(message.content ?? '').length / 4)
  }

  async function fetchRecallEmbedding(text, signal) {
    const controller = new AbortController()
    activeEmbeddingRequests.add(controller)
    const onAbort = () => controller.abort()
    if (signal) {
      if (signal.aborted) controller.abort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      const response = await fetch(embedding.endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: embedding.model, input: [text] }),
        redirect: 'error', signal: controller.signal,
      })
      if (!response.ok) throw new Error('embedding service returned HTTP ' + response.status)
      const payload = await response.json()
      const vector = payload?.data?.[0]?.embedding
      if (!Array.isArray(vector) || !vector.length || !vector.every(value => typeof value === 'number' && Number.isFinite(value))) {
        throw new Error('invalid embedding response')
      }
      return vector
    } finally {
      activeEmbeddingRequests.delete(controller)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  async function semanticRecallProvider(session, text, signal) {
    const vector = await fetchRecallEmbedding(text, signal)
    if (disposed) return []
    let extensionPath = embedding.sqliteVecPath
    if (!vectorReady) {
      if (vectorLoadError) return []
      try {
        if (typeof extensionPath !== 'string' || !extensionPath) {
          const require = createRequire(import.meta.url)
          extensionPath = require('sqlite-vec').getLoadablePath()
        }
        db().loadExtension(extensionPath)
        vectorReady = true
      } catch {
        vectorLoadError = 'vector search unavailable'
        return []
      }
    }
    try {
      const connection = db()
      const table = connection.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'card_vectors'").get()
      if (!table) return []
      const stored = connection.prepare("SELECT value FROM vector_meta WHERE key = 'dims'").get()
      if (!stored || Number(stored.value) !== vector.length) return []
      const matching = Number(connection.prepare('SELECT COUNT(*) AS count FROM card_embedding_map WHERE session_id = ? AND model = ?')
        .get(session.id, embedding.model)?.count ?? 0)
      if (!matching) return []
      const total = Number(connection.prepare('SELECT COUNT(*) AS count FROM card_embedding_map').get()?.count ?? 0)
      const hits = connection.prepare(
        'WITH knn AS (SELECT rowid AS card_rowid, distance FROM card_vectors WHERE embedding MATCH ? AND k = ?) ' +
        'SELECT card_embedding_map.card_id AS card_id, knn.distance AS distance ' +
        'FROM knn JOIN card_embedding_map ON card_embedding_map.card_rowid = knn.card_rowid ' +
        'WHERE card_embedding_map.session_id = ? AND card_embedding_map.model = ? ' +
        'ORDER BY knn.distance ASC, card_embedding_map.card_id ASC'
      ).all(encodeVector(vector), total, session.id, embedding.model)
      return hits.filter(hit => Number.isFinite(hit.distance) && hit.distance <= 0.4)
        .map(hit => ({ id: hit.card_id, score: Math.max(0, 1 - hit.distance) }))
    } catch { return [] }
  }

  function keywordRecallProvider(session, features, settings) {
    syncSearchIndex(session.id)
    const rows = db().prepare(
      'SELECT rowid, id, kind, source, task, title, conclusion, carry, created_at FROM card_index WHERE session_id = ? ORDER BY created_at DESC, rowid DESC'
    ).all(session.id)
    const hits = []
    for (const row of rows) {
      const scored = recallScoreRow(row, features, settings.recallMinScore)
      if (!scored) continue
      hits.push({ id: row.id, score: scored.score, row, matched: scored.matched })
    }
    hits.sort((left, right) => right.score - left.score || right.row.created_at - left.row.created_at || right.row.rowid - left.row.rowid)
    return hits
  }

  async function collectRecall(tasks, timeoutMs, outerSignal) {
    const results = new Array(tasks.length)
    const settled = new Array(tasks.length).fill(false)
    if (!tasks.length) return { results, aborted: outerSignal?.aborted ?? false }
    const controller = new AbortController()
    return new Promise(resolve => {
      let finished = false
      let timer
      const finish = () => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        outerSignal?.removeEventListener('abort', onOuterAbort)
        for (let index = 0; index < tasks.length; index++) {
          if (!settled[index]) results[index] = { status: 'timeout' }
        }
        resolve({ results: results.slice(), aborted: Boolean(outerSignal?.aborted) })
      }
      const onOuterAbort = () => { controller.abort(); finish() }
      timer = setTimeout(() => { controller.abort(); finish() }, Math.max(0, timeoutMs))
      if (outerSignal) {
        if (outerSignal.aborted) { controller.abort(); finish(); return }
        outerSignal.addEventListener('abort', onOuterAbort, { once: true })
      }
      for (const [index, task] of tasks.entries()) {
        Promise.resolve().then(() => task.run(controller.signal)).then(
          value => {
            if (finished) return
            settled[index] = true
            results[index] = { status: 'fulfilled', value }
            if (settled.every(Boolean)) finish()
          },
          error => {
            if (finished) return
            settled[index] = true
            results[index] = { status: 'failed', error }
            if (settled.every(Boolean)) finish()
          },
        )
      }
    })
  }

  function buildRecallMessage(list, settings) {
    const body = list.map(clue => '- ' + clue.id + ' [' + clue.kind + '] ' + clue.title + ': ' + clue.summary).join('\n')
    const compose = used => ({
      id: 'cs-recall-' + randomUUID(),
      role: 'user',
      source: {
        kind: 'context-staging',
        recall: { collapsed: true, silent: settings.recallSilent, count: list.length, usedTokens: used,
          clues: list.map(clue => ({ id: clue.id, kind: clue.kind, title: clue.title })) },
      },
      content: [{ type: 'text', text: 'Context Staging recall (' + list.length + ' clue' + (list.length === 1 ? '' : 's') + ', ' + used + ' tokens; cards only, not opened):\n' + body }],
    })
    let used = 0
    let message = compose(used)
    for (let attempt = 0; attempt < 12; attempt++) {
      const actual = estimateRecallTokens(message)
      if (actual === used) return message
      used = actual
      message = compose(used)
    }
    return message
  }

  async function planRecall({ session, state, messages, turn, settings, signal }) {
    state.recall ??= { turn: undefined, injected: new Set(), seenMessages: new Set(), providers: new Map() }
    if (turn !== undefined && turn !== state.recall.turn) {
      state.recall.turn = turn
      state.recall.injected = new Set()
    }
    if (!Array.isArray(messages) || !messages.length) return undefined
    const candidates = []
    for (const message of messages) {
      if (!message || message.role !== 'user' || message.source?.kind !== 'user') continue
      const blocks = Array.isArray(message.content)
        ? message.content.filter(block => block?.type === 'text' && typeof block.text === 'string') : []
      const text = blocks.map(block => block.text).join('\n').trim()
      if (!text) continue
      const key = typeof message.id === 'string' && message.id ? message.id : digest(text)
      if (state.recall.seenMessages.has(key)) continue
      state.recall.seenMessages.add(key)
      if (state.recall.seenMessages.size > 200) {
        const oldest = state.recall.seenMessages.values().next().value
        state.recall.seenMessages.delete(oldest)
      }
      if (isShortAcknowledgement(text)) continue
      const features = recallFeatures(text)
      if (!features.length) continue
      candidates.push({ text, features })
    }
    if (!candidates.length) return undefined
    const queryText = candidates.map(candidate => candidate.text).join('\n')
    const featureMap = new Map()
    for (const feature of candidates.flatMap(candidate => candidate.features)) {
      const previous = featureMap.get(feature.term)
      if (!previous || previous.weight < feature.weight) featureMap.set(feature.term, feature)
    }
    const features = [...featureMap.values()]
    const health = state.recall.providers
    const now = Date.now()
    const providerKey = name => name === 'semantic' ? 'semantic:' + embedding.model + ':' + embedding.endpoint : name
    const readHealth = name => {
      const key = providerKey(name)
      try {
        const row = db().prepare('SELECT failures, cooldown_until FROM recall_health WHERE session_id = ? AND provider = ?').get(session.id, key)
        if (row) return { failures: Number(row.failures), cooldownUntil: Number(row.cooldown_until) }
      } catch { /* Fall back to the in-memory health cache. */ }
      return health.get(key) ?? { failures: 0, cooldownUntil: 0 }
    }
    const writeHealth = (name, entry) => {
      const key = providerKey(name)
      health.set(key, entry)
      try {
        db().prepare(
          'INSERT INTO recall_health (session_id, provider, failures, cooldown_until) VALUES (?, ?, ?, ?) ' +
          'ON CONFLICT(session_id, provider) DO UPDATE SET failures = excluded.failures, cooldown_until = excluded.cooldown_until'
        ).run(session.id, key, entry.failures, entry.cooldownUntil)
      } catch (error) { ctx.logger?.warn('Context staging recall health update failed', error) }
    }
    const ready = name => {
      const entry = readHealth(name)
      return !entry.cooldownUntil || entry.cooldownUntil <= now
    }
    const tasks = []
    if (embedding.enabled && ready('semantic')) tasks.push({ name: 'semantic', key: providerKey('semantic'), run: signal => semanticRecallProvider(session, queryText, signal) })
    if (ready('keyword')) tasks.push({ name: 'keyword', key: providerKey('keyword'), run: async () => keywordRecallProvider(session, features, settings) })
    if (!tasks.length) return undefined
    const { results, aborted } = await collectRecall(tasks, settings.recallTimeoutMs, signal)
    if (aborted || signal.aborted || disposed) return undefined
    for (const [index, task] of tasks.entries()) {
      const result = results[index]
      const previous = readHealth(task.name)
      if (result.status === 'fulfilled') writeHealth(task.name, { failures: 0, cooldownUntil: 0 })
      else {
        const failures = previous.failures + 1
        writeHealth(task.name, { failures, cooldownUntil: failures >= settings.recallFailureThreshold ? Date.now() + settings.recallCooldownMs : 0 })
        if (result.error) ctx.logger?.warn('Context staging auto recall provider failed', result.error)
      }
    }
    const byId = new Map()
    for (const result of results) {
      if (result.status !== 'fulfilled' || !Array.isArray(result.value)) continue
      for (const hit of result.value) {
        if (!hit || typeof hit.id !== 'string' || !Number.isFinite(hit.score)) continue
        const existing = byId.get(hit.id)
        if (!existing) {
          byId.set(hit.id, { id: hit.id, score: hit.score, row: hit.row, matched: new Set(hit.matched ?? []) })
        } else {
          existing.score = Math.max(existing.score, hit.score)
          existing.row ??= hit.row
          for (const term of hit.matched ?? []) existing.matched.add(term)
        }
      }
    }
    const excluded = state.recall.injected
    const ranked = [...byId.values()].filter(hit => !excluded.has(hit.id)).sort((left, right) =>
      right.score - left.score || ((right.row?.created_at ?? 0) - (left.row?.created_at ?? 0)) || left.id.localeCompare(right.id))
    if (!ranked.length) return undefined
    let connection
    try { connection = db() } catch (error) {
      ctx.logger?.warn('Context staging recall index unavailable', error)
      return undefined
    }
    const lookup = connection.prepare('SELECT rowid, id, kind, source, task, title, conclusion, carry, created_at FROM card_index WHERE session_id = ? AND id = ?')
    const clues = []
    for (const hit of ranked.slice(0, Math.max(settings.recallMaxResults * 3, settings.recallMaxResults))) {
      let row = hit.row
      if (!row) {
        const raw = lookup.get(session.id, hit.id)
        if (!raw) continue
        row = raw
      }
      const matched = [...hit.matched]
      const summary = matched.length
        ? recallSummary(row, matched, features.map(feature => feature.term))
        : clipText(row.conclusion || row.task || row.title || '', 90)
      clues.push({ id: row.id, kind: row.kind, title: clipText(row.title || row.task || row.id, 60), summary })
    }
    if (!clues.length) return undefined
    for (let count = Math.min(clues.length, settings.recallMaxResults); count >= 1; count--) {
      const list = clues.slice(0, count)
      const message = buildRecallMessage(list, settings)
      if (estimateRecallTokens(message) <= settings.recallTokenBudget) {
        for (const clue of list) state.recall.injected.add(clue.id)
        return message
      }
    }
    return undefined
  }

  if (typeof ctx.on === 'function') ctx.on('agent/pre-step', async (payload, next) => {
    // Basic compaction runs its pressure/pruning logic before invoking next().
    const decision = await next()
    const { agent, signal, modelSelection, messages = [], turn } = payload
    const { session } = agent
    const settings = settingsFor(session)
    if (decision.kind !== 'enter' || signal.aborted) return decision
    const state = sessionState(session)
    if (state.nativeCompaction) return decision
    if (settings.enabled && state.nativeCompleted) {
      state.nativeCompleted = false
      try {
        const saved = snapshotPath && existsSync(snapshotPath) &&
          db().prepare('SELECT id FROM snapshots WHERE session_id = ? LIMIT 1').get(session.id)
        if (saved) {
          const hint = { id: `cs-history-${randomUUID()}`, role: 'user', source: { kind: 'context-staging' },
            content: [{ type: 'text', text: `Context Staging history remains available. Use context_staging_read with a saved card ID, such as ${saved.id}.` }] }
          return { ...decision, messages: [...decision.messages, hint] }
        }
      } catch (error) {
        ctx.logger?.warn('Context staging history availability check failed', error)
      }
      return decision
    }
    if (settings.enabled && state.pendingPhases.size) {
      const config = ctx.get('compaction')?.config
      const header = session.requestHeader()
      const target = header?.config
      if (config?.auto === true && Array.isArray(config.modelPolicies) && target) {
        if (target.provider !== modelSelection.provider || target.model !== modelSelection.model) {
          state.pressureHigh = false
        } else {
          const seq = session.seq
          try {
            const info = await ctx.get('llm')?.resolveModelInfo(target.provider, target.model, signal)
            if (info && !signal.aborted && session.seq === seq && !state.nativeCompaction) {
              const threshold = nativeThreshold(config, header, info)
              if (threshold !== undefined) {
                const { totalTokens, logRevision } = ctx.tokenMeter.measure(session, header)
                if (Number.isFinite(totalTokens) && totalTokens >= 0 && logRevision === seq) {
                  const high = totalTokens >= threshold * settings.nativePressureRatio
                  const crossed = high && !state.pressureHigh
                  state.pressureHigh = high
                  if (crossed && totalTokens < threshold && state.pendingPhases.size) {
                    const skipped = []
                    revalidate(session, state, skipped)
                    if (state.pendingPhases.size) commitBatch(session, state, skipped)
                  }
                }
              }
            }
          } catch (error) {
            ctx.logger?.warn('Context staging pressure check could not verify the native budget', error)
          }
        }
      }
    }
    if (settings.autoRecall) {
      try {
        const recallHint = await planRecall({ session, state, messages, turn, settings, signal })
        if (recallHint && !signal.aborted && !state.nativeCompaction) {
          return { ...decision, messages: [...decision.messages, recallHint] }
        }
      } catch (error) {
        ctx.logger?.warn('Context staging auto recall failed', error)
      }
    }
    return decision
  })

  if (typeof ctx.on === 'function') ctx.on('session/event', (session, event) => {
    const state = sessionState(session, event.seq)
    const settings = settingsFor(session)
    if (event.type === 'compaction/start') {
      state.nativeCompaction = { id: event.data.compactionId, replaced: false }
    } else if (event.type === 'compaction/end' && state.nativeCompaction && state.nativeCompaction.id === event.data.compactionId) {
      if (!event.data.error && state.nativeCompaction.replaced) {
        state.pressureHigh = false
        state.nativeCompleted = true
      }
      state.nativeCompaction = undefined
    } else if (event.type === 'session/end-seed') {
      state.nativeCompaction = undefined
    }
    if (settings.autoStage && event.type === 'turn/start') state.turn = { id: event.data.turn }
    if (event.type === 'user/message' && event.surfaceOp === 'append') {
      state.userSeq = event.seq
      if (state.turn) state.turn.recorded = undefined
    }
    const turn = state.turn
    if (event.type === 'turn/end' && turn?.id === event.data.turn && !turn.ended) {
      const recorded = turn.recorded
      turn.ended = true
      turn.recorded = undefined
      if (recorded?.length && event.data.reason.kind === 'completed') {
        const { userSeq } = state
        const current = () => state.userSeq === userSeq && state.turn === turn
        queueMicrotask(async () => {
          for (const phase of recorded) {
            if (!current()) break
            try {
              await submitPhase(session, state, phase, { current })
            } catch (error) {
              ctx.logger?.warn('Context staging automatic submission failed', error)
            }
          }
        })
      }
    }
    if (event.type === 'tool/result' && event.surfaceOp === 'append') {
      const { message } = event.data
      if (message.isError || !message.content.length || message.content.some(block => block.type !== 'text')) return
      state.candidates.add(event.seq)
      state.latest = event.seq
    } else if (event.type === 'assistant/message' && !event.data.interrupted) {
      state.readSeq = event.seq
    } else if (event.surfaceOp?.op === 'replace') {
      const source = event.data.source
      if (source?.kind === 'compact-checkpoint' && state.nativeCompaction && state.nativeCompaction.id === source.compactionId) {
        state.nativeCompaction.replaced = true
      }
      const surface = session.surface.nodes
      for (const seq of event.sourceEventSeqs) {
        const candidate = state.pendingSources.get(seq)
        if (!candidate && !state.candidates.has(seq)) continue
        // Source citations may include nodes that are still on the surface.
        if (surfacePosition(session, surface, seq) >= 0) continue
        state.candidates.delete(seq)
        if (candidate) removePhase(state, candidate)
      }
    }
  })

  ctx.tools.register({
    name: 'context_staging_stage',
    description: 'Save and replace one successful text tool output after reaching a conclusion about it. Use only for the intended result.',
    parameters: {
      type: 'object', required: ['conclusion'], additionalProperties: false,
      properties: {
        ...cardFields,
        conclusion: { type: 'string', description: 'Short conclusion that should remain in context.' },
        sourceSeq: { type: 'integer', description: 'Session event sequence of the intended result. Omit only to select the most recent observed successful text tool result.' },
      },
    },
    output: {
      schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      render: (_args, { id }) => [{ type: 'text', text: `Saved output ${id}.` }],
    },
    async execute({ conclusion, sourceSeq, task, carry = [] }, exec) {
      const session = exec.agent?.session
      if (!session || !settingsFor(session).enabled) throw new Error('Context staging is disabled')
      if (typeof conclusion !== 'string' || !conclusion.trim()) throw new Error('A conclusion is required')
      const state = session && sessions.get(session)
      if (state?.nativeCompaction) throw new Error('Native compaction is in progress')
      const seq = sourceSeq ?? state?.latest
      if (!state?.candidates.has(seq) || seq >= state.readSeq) throw new Error('No eligible tool output has been read')
      const [event] = await session.readEvents(seq, seq + 1)
      exec.signal.throwIfAborted()
      if (state.nativeCompaction) throw new Error('Native compaction is in progress')
      if (!state.candidates.has(seq) || event?.seq !== seq || event.type !== 'tool/result' ||
        surfacePosition(session, session.surface.nodes, seq) < 0) {
        throw new Error('Tool output is no longer on the current surface')
      }
      const original = session.deriveEventMessage(event)
      if (original?.role !== 'tool' || !original.content.length || original.content.some(block => block.type !== 'text')) {
        throw new Error('Tool output cannot be restored as text')
      }
      const id = `cs-${randomUUID()}`
      const card = cardText(id, conclusion, carry)
      const content = [{ type: 'text', text: card }]
      const replacement = { ...original, content }
      const shadowedTokenCount = ctx.tokenMeter.estimateMessage(original)
      if (ctx.tokenMeter.estimateMessage(replacement) >= shadowedTokenCount) {
        throw new Error('The card must use less context than the original output')
      }
      try {
        const recovered = recoveryContent(event, original.content)
        const saved = Array.isArray(recovered) ? { output: recovered } : recovered
        // The prune receipt precedes the replacement in the same synchronous append.
        save(session, id, seq, { ...saved, positions: [session.seq + 1], task, carry }, card)
      } catch (error) {
        ctx.logger?.warn('Context staging snapshot save failed', error)
        throw new Error('Could not save the snapshot. The original output remains in context.')
      }
      session.append([
        ['compaction/prune', { shadowedRange: { start: seq, end: seq }, shadowedSeqs: [seq], shadowedTokenCount }],
        ['tool/result', { ...event.data, message: replacement }, replaceAt(seq)],
      ])
      return { id }
    },
  })

  async function submitPhase(session, state, { action, conclusion, retainSeqs, retain = [], startSeq, endSeq, ranges, task, carry = [] }, { signal, current = () => true }) {
    if (state.nativeCompaction && action === 'submit') return { status: 'skipped', reason: 'Native compaction is in progress' }
    const explicit = ranges !== undefined
    if (explicit && (action === 'mark' || startSeq !== undefined || endSeq !== undefined)) {
      return { status: 'skipped', reason: 'ranges cannot be combined with startSeq or endSeq' }
    }
    if (action === 'mark') {
      state.mark = session.seq
      return { status: 'registered', startSeq: state.mark }
    }
    const recording = action === 'record'
    if (recording && (!state.turn || state.turn.ended ||
      (!explicit && (retainSeqs === undefined || startSeq === undefined || endSeq === undefined)))) {
      return { status: 'skipped', reason: 'Record during an active turn with explicit ranges, or with explicit endpoints and retainSeqs' }
    }
    if (typeof conclusion !== 'string' || !conclusion.trim() ||
      (retainSeqs === undefined ? !recording : !Array.isArray(retainSeqs))) {
      return { status: 'skipped', reason: 'Submit requires a conclusion and an explicit retainSeqs list' }
    }
    const readSeq = state.readSeq
    const userSeq = state.userSeq
    const first = startSeq ?? state.mark ?? state.nextStart ?? state.firstSeq
    const last = endSeq ?? readSeq - 1
    const selected = explicit ? ranges : [{ startSeq: first, endSeq: last }]
    if (!Array.isArray(selected) || !selected.length || selected.some(range =>
      !isSequence(range?.startSeq) || !isSequence(range?.endSeq) || range.endSeq < range.startSeq)) {
      return { status: 'skipped', reason: 'Select at least one valid inclusive range' }
    }
    const ordered = [...selected].sort((a, b) => a.startSeq - b.startSeq)
    if (ordered.some((range, index) => index > 0 && range.startSeq <= ordered[index - 1].endSeq)) {
      return { status: 'skipped', reason: 'Selected ranges must not overlap' }
    }
    const nextSeq = session.seq
    const observed = range => range.startSeq >= state.firstSeq && range.endSeq < nextSeq
    const inside = (seq, range) => seq >= range.startSeq && seq <= range.endSeq
    const validSource = seq => isSequence(seq) && ordered.some(range => inside(seq, range))
    if ((!explicit && !observed(ordered[0])) || retainSeqs?.some(seq => !validSource(seq)) ||
      !Array.isArray(retain) || retain.some(selection => !validSource(selection?.sourceSeq))) {
      return { status: 'skipped', reason: 'Select a valid observed range and keep retention inside it' }
    }
    if (recording) {
      if (ordered.some(range => !observed(range) || range.endSeq >= readSeq)) {
        return { status: 'skipped', reason: 'Record only observed ranges read by a later assistant step' }
      }
      state.turn.recorded ??= []
      state.turn.recorded.push({ action: 'submit', conclusion, ranges: ordered, retainSeqs: retainSeqs ?? [], retain, task, carry })
      return { status: 'registered' }
    }
    const retainBySeq = new Map()
    for (const selection of retain) {
      const { sourceSeq } = selection
      if (!retainBySeq.has(sourceSeq)) retainBySeq.set(sourceSeq, [])
      retainBySeq.get(sourceSeq).push(selection)
    }
    const selections = []
    for (const range of ordered) {
      const events = observed(range) ? await session.readEvents(range.startSeq, range.endSeq + 1) : undefined
      signal?.throwIfAborted()
      if (state.nativeCompaction) return { status: 'skipped', reason: 'Native compaction is in progress' }
      if (!current() || state.userSeq !== userSeq) return { status: 'skipped', reason: 'A user message arrived before submission' }
      selections.push({ range, events })
    }
    const runs = []
    const skipped = []
    const retained = new Set(retainSeqs)
    for (const seq of retained) {
      const pending = state.pendingSources.get(seq)
      if (pending && ordered.some(range => observed(range) && inside(seq, range))) {
        removePhase(state, pending)
      }
    }
    const surface = session.surface.nodes
    for (const { range, events } of selections) {
      if (!events) {
        skipped.push({ ...range, reason: 'Range is outside observed session history' })
        continue
      }
      if (retainBySeq.size) {
        const appendedSeqs = new Set(events.filter(event => event.surfaceOp === 'append').map(event => event.seq))
        if ([...retainBySeq.keys()].some(seq => inside(seq, range) && !appendedSeqs.has(seq))) {
          skipped.push({ ...range, reason: 'Cannot locate a displayed source for requested retention' })
          continue
        }
      }
      if (explicit) {
        const appended = events.filter(event => event.surfaceOp === 'append')
        const position = appended.length ? surfacePosition(session, surface, appended[0].seq) : -1
        if (!appended.length || position < 0 || appended.some((event, index) => surface[position + index] !== event.seq)) {
          skipped.push({ ...range, reason: 'Range no longer matches the current request surface' })
          continue
        }
      }
      const selection = selectPhase(session, events, readSeq, retained, retainBySeq, state.pendingSources)
      runs.push(...selection.runs)
      skipped.push(...selection.skipped)
    }
    if (!runs.length) return { status: 'skipped', reason: 'No complete eligible PTC groups', skipped }
    const id = `cs-${randomUUID()}`
    const excerpts = runs.flatMap(run => run.excerpts ?? [])
    const card = [
      ...cardText(id, conclusion, carry).split('\n'),
      ...(excerpts.length ? ['Retained excerpts (displayed coordinates, other text may be omitted):', ...excerpts.map(block => block.text)] : []),
    ].join('\n')
    const saved = []
    const committed = []
    let estimatedSaved = 0
    const replacements = runs.flatMap(({ entries }, index) => {
      const seqs = entries.map(({ event }) => event.seq)
      const startSeq = seqs[0]
      const endSeq = seqs.at(-1)
      const content = [{ type: 'text', text: index === runs.length - 1 ? card : archiveLabel(id) }]
      const cardMessage = { id: `${id}-${startSeq}`, role: 'user', source: { kind: 'context-staging' }, content }
      let shadowedTokenCount = 0
      for (const { event, message } of entries) {
        shadowedTokenCount += ctx.tokenMeter.estimateMessage(message)
        saved.push({ seq: event.seq, type: event.type, content: recoveryContent(event, message.content) })
      }
      estimatedSaved += shadowedTokenCount - ctx.tokenMeter.estimateMessage(cardMessage)
      committed.push({ id, startSeq, endSeq })
      return [
        ['compaction/prune', { shadowedRange: { start: startSeq, end: endSeq }, shadowedSeqs: seqs, shadowedTokenCount }],
        ['user/message', cardMessage, { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: seqs }],
      ]
    })
    if (estimatedSaved <= 0) return { status: 'skipped', reason: 'The card must use less context than the original phase', skipped }
    const candidate = { id, saved, card, committed, replacements, estimatedSaved, runs, task, carry }
    state.pendingPhases.add(candidate)
    state.pendingTokens += estimatedSaved
    for (const { seq } of saved) state.pendingSources.set(seq, candidate)

    const { contextWindow } = session.requestContext() ?? {}
    const settings = settingsFor(session)
    const threshold = Number.isFinite(contextWindow) && contextWindow > 0
      ? Math.min(settings.batchMaxTokens, Math.max(settings.batchMinTokens, Math.ceil(contextWindow * settings.batchRatio)))
      : undefined
    if (threshold !== undefined && state.pendingTokens >= threshold) {
      revalidate(session, state, skipped)
    }
    if (!state.pendingPhases.has(candidate)) return { status: 'skipped', reason: 'Phase changed before submission', skipped }
    if (threshold === undefined || state.pendingTokens < threshold) {
      state.nextStart = Math.max(state.nextStart ?? state.firstSeq, committed.at(-1).endSeq + 1)
      if (ordered.some(range => state.mark >= range.startSeq && state.mark <= range.endSeq)) state.mark = undefined
      return {
        status: 'registered', estimatedSaved: state.pendingTokens, skipped,
        pending: committed.map(({ startSeq, endSeq }) => ({ startSeq, endSeq })),
        ...(threshold === undefined ? { reason: 'The current route does not report its context window' } : { threshold }),
      }
    }
    const receipt = commitBatch(session, state, skipped)
    if (receipt.status !== 'committed') return receipt
    state.nextStart = Math.max(state.nextStart ?? state.firstSeq, committed.at(-1).endSeq + 1)
    if (ordered.some(range => state.mark >= range.startSeq && state.mark <= range.endSeq)) state.mark = undefined
    return { ...receipt, threshold }
  }

  ctx.tools.register({
    name: 'context_staging_phase',
    description: 'Mark a future phase, submit a settled phase, or record one for normal turn end. Select already-read, complete run_code interactions. Eligible phases are staged together once net savings reach the batch threshold. Keep effective constraints, important operations, necessary evidence and unresolved work in context.',
    parameters: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        ...cardFields,
        action: { type: 'string', enum: ['mark', 'submit', 'record'] },
        startSeq: { ...sequence, description: 'Inclusive start. Defaults to the marked start, then the next event after the previous submitted phase, then the first observed event.' },
        endSeq: { ...sequence, description: 'Inclusive end. Defaults to just before the latest completed assistant message.' },
        ranges: {
          type: 'array',
          description: 'Disjoint inclusive intervals. Required for record with omitted retainSeqs. For record, only select explicitly approved groups and leave unresolved work and necessary evidence outside these intervals or in retainSeqs. Use instead of startSeq and endSeq.',
          items: { type: 'object', required: ['startSeq', 'endSeq'], additionalProperties: false, properties: sequenceRange },
        },
        conclusion: { type: 'string', description: 'Required for submit and record. Include the settled conclusion and any effective constraints, operations performed and necessary evidence that would otherwise be removed.' },
        retainSeqs: { type: 'array', items: sequence, description: 'Required for submit. For record, omit to authorize only the explicitly selected safe ranges. Use [] to confirm no additional groups need retention. The listed events preserve their entire call group.' },
        retain: { type: 'array', items: selectionSchema, description: 'Keep exact excerpts from selected tool results in the phase card.' },
      },
    },
    output: {
      schema: {
        type: 'object', required: ['status'],
        properties: {
          status: { type: 'string', enum: ['registered', 'committed', 'skipped'] },
          startSeq: sequence,
          reason: { type: 'string' },
          estimatedSaved: { type: 'number' },
          threshold: { type: 'number' },
          pending: { type: 'array', items: { type: 'object', properties: sequenceRange } },
          committed: { type: 'array', items: { type: 'object', properties: { ...sequenceRange, id: { type: 'string' } } } },
          skipped: { type: 'array', items: { type: 'object', properties: { ...sequenceRange, reason: { type: 'string' } } } },
        },
      },
      render: (_args, receipt) => [{ type: 'text', text: JSON.stringify(receipt) }],
    },
    async execute(args, { agent, signal }) {
      const session = agent?.session
      const state = session && sessions.get(session)
      if (!session || !state || !settingsFor(session).enabled) return { status: 'skipped', reason: 'No enabled session history' }
      signal.throwIfAborted()
      return submitPhase(session, state, args, { signal })
    },
  })

  ctx.tools.register({
    name: 'context_staging_merge',
    description: 'Recommend current cards for one task, or explicitly confirm selected IDs and replace their bodies with a parent conclusion. Read a card before confirming what should carry forward.',
    parameters: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        ...cardFields,
        action: { type: 'string', enum: ['recommend', 'submit'] },
        childIds: { type: 'array', items: { type: 'string' }, description: 'For submit, explicitly select at least two distinct card IDs.' },
        conclusion: { type: 'string', description: 'For submit, provide the new settled conclusion.' },
      },
    },
    output: {
      schema: { type: 'object', properties: {
        id: { type: 'string' },
        children: { type: 'array', items: { type: 'string' } },
        candidates: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } } } },
        skipped: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, reason: { type: 'string' } } } },
      } },
      render: (_args, receipt) => [{ type: 'text', text: JSON.stringify(receipt) }],
    },
    async execute({ action, task, childIds, conclusion, carry = [] }, exec) {
      const session = exec.agent?.session
      if (!session || !settingsFor(session).enabled) throw new Error('No enabled staging session')
      exec.signal.throwIfAborted()
      const positions = new Map(session.surface.nodes.map((seq, index) => [seq, index]))
      const current = seqs => seqs?.length && seqs.every(seq => positions.has(seq))
      if (action === 'recommend') {
        if (!task?.trim()) throw new Error('Specify a task for recommendations')
        const rows = db().prepare(`
          SELECT id, json_extract(content, '$.positions') AS positions FROM snapshots
          WHERE session_id = ? AND json_extract(content, '$.task') = ? ORDER BY rowid DESC
        `).iterate(session.id, task)
        const candidates = []
        for (const row of rows) {
          if (current(JSON.parse(row.positions))) candidates.push({ id: row.id })
          if (candidates.length === 12) break
        }
        return { candidates }
      }
      if (sessions.get(session)?.nativeCompaction) throw new Error('Native compaction is in progress')
      if (!conclusion?.trim() || !Array.isArray(childIds) || childIds.length < 2 || new Set(childIds).size !== childIds.length) {
        throw new Error('Provide a conclusion and confirm at least two distinct card IDs')
      }
      const lookup = db().prepare('SELECT content, card FROM snapshots WHERE session_id = ? AND id = ?')
      const skipped = []
      const generation = session.surface.contentGeneration
      const state = sessions.get(session)
      const userSeq = state?.userSeq
      const selected = []
      for (const id of childIds) {
        const row = lookup.get(session.id, id)
        const saved = row && JSON.parse(row.content)
        if (!current(saved?.positions)) {
          skipped.push({ id, reason: 'Card is unavailable on the current request surface' })
          continue
        }
        const nodes = []
        for (const [index, seq] of saved.positions.entries()) {
          const [event] = await session.readEvents(seq, seq + 1)
          const message = event && session.deriveEventMessage(event)
          const expected = index === saved.positions.length - 1 ? row.card : archiveLabel(id)
          if (event?.seq !== seq || event.surfaceOp?.op !== 'replace' || message?.content.length !== 1 ||
            !isText(message.content[0]) || message.content[0].text !== expected) break
          nodes.push({ event, message })
        }
        if (nodes.length === saved.positions.length) selected.push({ id, saved, nodes })
        else skipped.push({ id, reason: 'Card changed on the current request surface' })
      }
      exec.signal.throwIfAborted()
      if (sessions.get(session)?.nativeCompaction) throw new Error('Native compaction is in progress')
      if (generation !== session.surface.contentGeneration || (state ?? sessions.get(session))?.userSeq !== userSeq) {
        throw new Error('The current request surface changed before merge submission')
      }
      if (selected.length < 2) throw new Error(`Fewer than two confirmed cards remain on the current request surface: ${JSON.stringify(skipped)}`)
      const owner = selected[0].saved.task
      if ((task !== undefined && task !== owner) || selected.some(item => item.saved.task !== owner)) {
        throw new Error('Select cards from the same task')
      }
      const id = `cs-${randomUUID()}`
      const children = selected.map(item => item.id)
      const inherited = [...new Set([...selected.flatMap(item => item.saved.carry), ...carry])]
      const card = cardText(id, conclusion, inherited, children)
      const nodes = selected.flatMap(item => item.nodes).sort((a, b) => positions.get(a.event.seq) - positions.get(b.event.seq))
      let estimatedSaved = 0
      const replacements = nodes.map(({ event, message }, index) => {
        const content = [{ type: 'text', text: index === nodes.length - 1 ? card : archiveLabel(id) }]
        const replacement = { ...message, content }
        estimatedSaved += ctx.tokenMeter.estimateMessage(message) - ctx.tokenMeter.estimateMessage(replacement)
        const data = event.type === 'tool/result' ? { ...event.data, message: replacement } : { ...replacement, id: `${id}-${event.seq}` }
        return [event.type, data, replaceAt(event.seq)]
      })
      if (estimatedSaved <= 0) throw new Error('The parent must use less context than the selected cards')
      try {
        save(session, id, nodes[0].event.seq, {
          positions: replacements.map((_replacement, index) => session.seq + index), task: owner, carry: inherited, children,
        }, card)
      } catch (error) {
        ctx.logger?.warn('Context staging parent save failed', error)
        throw new Error('Could not save the parent. The selected cards remain in context.')
      }
      session.append(replacements)
      return { id, children, skipped }
    },
  })

  ctx.tools.register({
    name: 'context_staging_review',
    description: 'Explicitly compare a saved display snapshot with an already-read result from the same source. Supply the current event only after confirming its source. Official temporary references are never opened.',
    parameters: {
      type: 'object', required: ['id'], additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Historical card ID.' },
        sourceSeq: { ...sequence, description: 'Historical result event to compare for a phase card.' },
        currentSeq: { ...sequence, description: 'Current result event from the confirmed same source. Omit if the source is unavailable or identity is uncertain.' },
        correction: {
          type: 'object', required: ['conclusion', 'change'], additionalProperties: false,
          description: 'Only supply after reviewing the evidence and confirming a correction to the historical conclusion.',
          properties: {
            conclusion: { type: 'string', description: 'Confirmed updated conclusion.' },
            change: { type: 'string', description: 'What changed and why this revises the historical conclusion.' },
          },
        },
      },
    },
    output: {
      schema: { type: 'object', required: ['id', 'status', 'message'], properties: {
        id: { type: 'string' },
        status: { type: 'string', enum: ['unchanged', 'changed', 'unverified', 'corrected'] },
        correctionId: { type: 'string' },
        message: { type: 'string' },
      } },
      render: (_args, receipt) => [{ type: 'text', text: JSON.stringify(receipt) }],
    },
    async execute({ id, sourceSeq, currentSeq, correction }, exec) {
      const session = exec.agent?.session
      if (!session) throw new Error('A session is required')
      const row = db().prepare('SELECT source_seq, content FROM snapshots WHERE session_id = ? AND id = ?').get(session.id, id)
      if (!row) throw new Error('Saved output ID not found in this session')
      const unverified = reason => ({ id, status: 'unverified', message: `${reason} The historical conclusion is unchanged.` })
      const state = sessions.get(session)
      if (!isSequence(currentSeq) || !state?.candidates.has(currentSeq) || currentSeq >= state.readSeq) {
        return unverified('No eligible current result has been read from a confirmed source.')
      }
      const userSeq = state.userSeq
      const historical = archivedResult(row, JSON.parse(row.content), sourceSeq)
      if (!historical) return unverified('Select a historical result event or read the relevant child card.')
      let before, event
      try {
        before = await restoreContent(session, historical.seq, historical.type, historical.content)
        event = (await session.readEvents(currentSeq, currentSeq + 1))[0]
      } catch {
        return unverified('The historical display snapshot or current result could not be retrieved.')
      }
      exec.signal.throwIfAborted()
      if (state.userSeq !== userSeq || state.nativeCompaction ||
        event?.seq !== currentSeq || event.type !== 'tool/result' || event.surfaceOp !== 'append' ||
        currentSeq === historical.seq || !state.candidates.has(currentSeq) || surfacePosition(session, session.surface.nodes, currentSeq) < 0) {
        return unverified('The current result is unavailable on the request surface.')
      }
      const current = session.deriveEventMessage(event)
      const after = current?.content
      if (current?.role !== 'tool' || current.isError || !after?.length || !after.every(isText)) {
        return unverified('The current result cannot be compared as displayed text.')
      }
      const previousText = before.map(comparisonText)
      const currentText = after.map(comparisonText)
      const firstDifference = previousText.findIndex((text, index) => text !== currentText[index])
      if (firstDifference < 0 && previousText.length === currentText.length) {
        return { id, status: 'unchanged', message: 'Displayed evidence matches the historical snapshot. Reuse this card. Omitted or temporary content was not verified.' }
      }
      const block = firstDifference < 0 ? before.length + 1 : firstDifference + 1
      const oldLines = displayedLines(previousText[block - 1] ?? '')
      const newLines = displayedLines(currentText[block - 1] ?? '')
      const firstLine = oldLines.findIndex((text, index) => text !== newLines[index])
      const line = firstLine < 0 ? Math.min(oldLines.length, newLines.length) + 1 : firstLine + 1
      const position = block <= Math.min(before.length, after.length) ? `block ${block}, line ${line}` : `block ${block}`
      const difference = `Displayed text first differs at ${position} (${before.length} historical blocks, ${after.length} current blocks). Omitted or temporary content was not verified.`
      if (correction === undefined) return { id, status: 'changed', message: `${difference} The historical conclusion is unchanged.` }
      if (!correction?.conclusion?.trim() || !correction?.change?.trim()) {
        throw new Error('Provide the confirmed conclusion and explain what changed.')
      }
      const updated = `${correction.conclusion}\nCorrects ${id} (historical event ${historical.seq}, current event ${currentSeq}).\n${correction.change}\n${difference}`
      const corrected = correctionId => ({ id, status: 'corrected', correctionId, message: `Confirmed correction ${correctionId} for ${id}. ${difference}` })
      const connection = db()
      connection.exec('BEGIN IMMEDIATE')
      try {
        const latest = latestCorrection(session, id)
        if (latest?.source_seq === currentSeq && latest.card === cardText(latest.id, updated, [])) {
          connection.exec('COMMIT')
          return corrected(latest.id)
        }
        const correctionId = `cs-${randomUUID()}`
        const recovered = recoveryContent(event, after)
        save(session, correctionId, currentSeq, Array.isArray(recovered) ? { output: recovered } : recovered, cardText(correctionId, updated, []))
        connection.prepare(`
          INSERT INTO corrections (session_id, card_id, correction_id) VALUES (?, ?, ?)
          ON CONFLICT(session_id, card_id) DO UPDATE SET correction_id = excluded.correction_id
        `).run(session.id, id, correctionId)
        connection.exec('COMMIT')
        return corrected(correctionId)
      } catch (error) {
        connection.exec('ROLLBACK')
        throw error
      }
    },
  })

  ctx.tools.register({
    name: 'context_staging_search',
    description: 'Search saved cards in the current session by exact ID or keywords. Returns concise clues first, including the ownership path; read a card or its evidence separately by ID.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Exact card ID in the current session.' },
        query: { type: 'string', description: 'Keywords in Chinese or other languages. An exact card ID is also accepted.' },
        page: { type: 'integer', description: 'One-based page number. Defaults to 1.' },
        pageSize: { type: 'integer', description: 'Maximum results per page. Defaults to 5 and can be lowered.' },
        offset: { type: 'integer', description: 'Optional zero-based result offset that overrides page.' },
        maxTokens: { type: 'integer', description: 'Maximum estimated total output tokens. Defaults to 1000 and can be lowered.' },
        type: { type: 'string', description: 'Card type: stage, phase, parent or correction.' },
        source: { type: 'string', description: 'Card source: tool, phase, merge or review.' },
        task: { type: 'string', description: 'Exact shared task name.' },
        sourceSeq: { type: 'integer', description: 'Original Session result event sequence.' },
        from: { type: 'string', description: 'Inclusive earliest creation time as ISO 8601 or epoch milliseconds.' },
        to: { type: 'string', description: 'Inclusive latest creation time as ISO 8601 or epoch milliseconds.' },
        updated: { type: 'boolean', description: 'Filter cards with (true) or without (false) a confirmed correction.' },
        corrects: { type: 'string', description: 'Correction cards that correct this historical card ID.' },
        reference: { type: 'string', description: 'Find cards connected by a stored evidence or correction reference to this card ID.' },
        referenceDirection: { type: 'string', description: 'For reference: any (default), referencing (cards that reference it), or referenced (cards it references).' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          results: { type: 'array', items: { type: 'object' } },
          total: { type: 'integer' }, page: { type: 'integer' }, pageSize: { type: 'integer' },
          returned: { type: 'integer' }, hasMore: { type: 'boolean' }, nextOffset: { type: 'integer' },
          tokenBudget: { type: 'integer' }, usedTokens: { type: 'integer' }, truncatedByTokens: { type: 'boolean' },
          searchMode: { type: 'string' },
        },
      },
      render: (_args, receipt) => [{ type: 'text', text: JSON.stringify(receipt) }],
    },
    async execute(args, exec) {
      const session = exec.agent?.session
      if (!session) throw new Error('A session is required')
      exec.signal?.throwIfAborted()
      const settings = settingsFor(session)
      const { page = 1, pageSize = settings.searchPageSize, offset, maxTokens = settings.searchTokenBudget } = args ?? {}
      if (!Number.isSafeInteger(page) || page < 1) throw new Error('page must be a positive integer')
      if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 50) throw new Error('pageSize must be between 1 and 50')
      if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) throw new Error('offset must be a non-negative integer')
      if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) throw new Error('maxTokens must be a positive integer')
      const explicitId = typeof args?.id === 'string' && args.id.trim() ? args.id.trim() : undefined
      const trimmedQuery = typeof args?.query === 'string' ? args.query.trim() : ''
      const typeFilter = normalizeFilter(args?.type, cardTypeAliases, 'type')
      const sourceFilter = normalizeFilter(args?.source, cardSourceAliases, 'source')
      const taskFilter = args?.task
      if (taskFilter !== undefined && typeof taskFilter !== 'string') throw new Error('task must be a string')
      if (args?.updated !== undefined && typeof args.updated !== 'boolean') throw new Error('updated must be a boolean')
      const correctsFilter = args?.corrects
      if (correctsFilter !== undefined && typeof correctsFilter !== 'string') throw new Error('corrects must be a card ID')
      const referenceFilter = args?.reference
      if (referenceFilter !== undefined && typeof referenceFilter !== 'string') throw new Error('reference must be a card ID')
      const referenceDirection = args?.referenceDirection ?? 'any'
      if (!['any', 'referencing', 'referenced'].includes(referenceDirection)) {
        throw new Error('referenceDirection must be any, referencing or referenced')
      }
      const sourceSeqFilter = args?.sourceSeq
      if (sourceSeqFilter !== undefined && !isSequence(sourceSeqFilter)) throw new Error('sourceSeq must be a non-negative integer')
      const from = parseTimeBound(args?.from, 'from')
      const to = parseTimeBound(args?.to, 'to')
      if (from !== undefined && to !== undefined && from > to) throw new Error('from must not be later than to')
      syncSearchIndex(session.id)
      const connection = db()
      const selectRows = `SELECT card_index.rowid AS idx_rowid, card_index.* FROM card_index`
      let rows
      let searchMode = 'scan'
      const exactLookup = async cardId => connection.prepare(`${selectRows} WHERE card_index.session_id = ? AND card_index.id = ?`).all(session.id, cardId)
      if (explicitId) rows = await exactLookup(explicitId)
      else if (trimmedQuery && /^cs-[\w-]+$/i.test(trimmedQuery)) rows = await exactLookup(trimmedQuery)
      else if (trimmedQuery) {
        const expression = ftsQuery(trimmedQuery)
        if (expression) {
          try {
            rows = connection.prepare(`
              SELECT card_index.rowid AS idx_rowid, card_index.* FROM card_fts
              JOIN card_index ON card_index.rowid = card_fts.rowid
              WHERE card_fts MATCH ? AND card_index.session_id = ?
              ORDER BY bm25(card_fts), card_index.created_at DESC, card_index.rowid DESC
            `).all(expression, session.id)
            searchMode = 'fts'
          } catch (error) {
            ctx.logger?.warn('Context staging full-text query failed; using card scan', error)
          }
        } else rows = []
        if (!rows) {
          const terms = queryTerms(trimmedQuery)
          rows = connection.prepare(`${selectRows} WHERE card_index.session_id = ? ORDER BY card_index.created_at DESC, card_index.rowid DESC`)
            .all(session.id).filter(row => terms.every(term => row.search_text.includes(term)))
        }
      } else {
        rows = connection.prepare(`${selectRows} WHERE card_index.session_id = ? ORDER BY card_index.created_at DESC, card_index.rowid DESC`).all(session.id)
      }
      exec.signal?.throwIfAborted()
      const corrections = new Map(connection.prepare('SELECT card_id, correction_id FROM corrections WHERE session_id = ?')
        .all(session.id).map(row => [row.card_id, row.correction_id]))
      let targetRefs
      if (referenceFilter !== undefined && referenceDirection !== 'referencing') {
        const target = connection.prepare('SELECT refs FROM card_index WHERE session_id = ? AND id = ?').get(session.id, referenceFilter)
        targetRefs = new Set(target ? JSON.parse(target.refs) : [])
      }
      rows = rows.filter(row => {
        if (typeFilter !== undefined && row.kind !== typeFilter) return false
        if (sourceFilter !== undefined && row.source !== sourceFilter) return false
        if (taskFilter !== undefined && row.task !== taskFilter) return false
        if (sourceSeqFilter !== undefined && row.source_seq !== sourceSeqFilter) return false
        if (from !== undefined && row.created_at < from) return false
        if (to !== undefined && row.created_at > to) return false
        if (args?.updated !== undefined && Boolean(corrections.get(row.id)) !== args.updated) return false
        if (correctsFilter !== undefined && row.corrects !== correctsFilter) return false
        if (referenceFilter !== undefined) {
          const refs = JSON.parse(row.refs)
          const referencing = refs.includes(referenceFilter)
          const referenced = targetRefs?.has(row.id) ?? false
          if (referenceDirection === 'referencing' && !referencing) return false
          if (referenceDirection === 'referenced' && !referenced) return false
          if (referenceDirection === 'any' && !referencing && !referenced) return false
        }
        return true
      })
      const allRows = connection.prepare(`${selectRows} WHERE card_index.session_id = ? ORDER BY card_index.rowid`).all(session.id)
      const metaById = new Map(allRows.map(row => {
        const refs = JSON.parse(row.refs)
        return [row.id, {
          id: row.id, kind: row.kind, source: row.source, task: row.task, title: row.title,
          conclusion: row.conclusion, carry: JSON.parse(row.carry), refs, corrects: row.corrects,
          children: refs.filter(ref => ref !== row.corrects), createdAt: row.created_at,
        }]
      }))
      const parentOf = new Map()
      for (const meta of metaById.values()) {
        for (const child of meta.children) {
          if (!metaById.has(child)) continue
          const parents = parentOf.get(child) ?? []
          parents.push(meta.id)
          parentOf.set(child, parents)
        }
      }
      for (const parents of parentOf.values()) parents.sort((left, right) =>
        (metaById.get(left)?.createdAt ?? 0) - (metaById.get(right)?.createdAt ?? 0) || left.localeCompare(right))
      const pathCache = new Map()
      const ownershipPath = (id, visiting = new Set()) => {
        if (pathCache.has(id)) return pathCache.get(id)
        if (visiting.has(id)) return [id]
        const meta = metaById.get(id)
        if (!meta) return [id]
        const nextVisiting = new Set(visiting).add(id)
        const parent = parentOf.get(id)?.[0]
        let path
        if (parent) path = [...ownershipPath(parent, nextVisiting), id]
        else if (meta.corrects && metaById.has(meta.corrects)) {
          const correctedPath = ownershipPath(meta.corrects, nextVisiting)
          path = [...correctedPath.slice(0, -1), id]
        } else path = [id]
        pathCache.set(id, path)
        return path
      }
      const adjacency = new Map(allRows.map(row => [row.id, new Set()]))
      const connect = (left, right) => {
        if (!adjacency.has(left) || !adjacency.has(right)) return
        adjacency.get(left).add(right)
        adjacency.get(right).add(left)
      }
      for (const meta of metaById.values()) {
        for (const child of meta.children) connect(meta.id, child)
        if (meta.corrects) connect(meta.id, meta.corrects)
      }
      for (const [cardId, correctionId] of corrections) connect(cardId, correctionId)
      const familyOf = new Map()
      let familyCount = 0
      for (const id of [...adjacency.keys()].sort()) {
        if (familyOf.has(id)) continue
        const familyId = `family-${familyCount++}`
        const stack = [id]
        familyOf.set(id, familyId)
        while (stack.length) {
          const current = stack.pop()
          for (const next of adjacency.get(current) ?? []) {
            if (!familyOf.has(next)) { familyOf.set(next, familyId); stack.push(next) }
          }
        }
      }
      const isKeywordSearch = Boolean(trimmedQuery) && !explicitId && !/^cs-[\w-]+$/i.test(trimmedQuery)
      const terms = queryTerms(trimmedQuery)
      const matchedSnippets = meta => {
        const segments = [meta.task, meta.conclusion, ...meta.carry]
          .filter(segment => typeof segment === 'string' && segment.trim())
        const seen = new Set()
        const matches = []
        for (const segment of segments) {
          const normalized = segment.normalize('NFKC').toLowerCase()
          if (!terms.some(term => normalized.includes(term))) continue
          const flat = segment.replace(/\s+/g, ' ').trim()
          const key = flat.normalize('NFKC').toLowerCase()
          if (seen.has(key)) continue
          seen.add(key)
          matches.push({ key, text: excerptAround(flat, terms, 140) })
        }
        return matches
      }
      const ordered = rows.map((row, index) => ({ row, index })).sort((left, right) =>
        ownershipPath(left.row.id).length - ownershipPath(right.row.id).length || left.index - right.index)
      const emitted = []
      const seenByFamily = new Map()
      for (const { row, index } of ordered) {
        const meta = metaById.get(row.id) ?? {
          id: row.id, task: row.task, title: row.title, conclusion: row.conclusion,
          carry: JSON.parse(row.carry), corrects: row.corrects,
          children: JSON.parse(row.refs).filter(ref => ref !== row.corrects),
        }
        const correctionId = corrections.get(row.id)
        let summary
        let uniqueMatches = []
        const familyId = familyOf.get(row.id) ?? row.id
        const seen = seenByFamily.get(familyId) ?? new Map()
        seenByFamily.set(familyId, seen)
        if (isKeywordSearch) {
          const matches = matchedSnippets(meta)
          if (matches.length) {
            uniqueMatches = matches.filter(match => !seen.has(match.key))
            if (!uniqueMatches.length) {
              for (const owner of new Set(matches.map(match => seen.get(match.key)).filter(Boolean))) {
                owner.related ??= []
                if (!owner.related.includes(row.id)) owner.related.push(row.id)
              }
              continue
            }
            summary = clipText(uniqueMatches.slice(0, 2).map(match => match.text).join(' … '), 180)
          }
        }
        const item = {
          id: row.id, type: row.kind, source: row.source,
          ...(row.task ? { task: row.task } : {}),
          title: row.title,
          summary: summary ?? clipText(row.conclusion || row.title, 160),
          path: ownershipPath(row.id),
          createdAt: new Date(row.created_at).toISOString(),
          ...(row.corrects ? { corrects: row.corrects } : {}),
          ...(correctionId ? { correctionId } : {}),
          ...(meta.children.length ? { children: meta.children } : {}),
        }
        for (const match of uniqueMatches) seen.set(match.key, item)
        emitted.push({ item, index })
      }
      const items = emitted.sort((left, right) => left.index - right.index).map(entry => entry.item)
      const total = items.length
      const start = offset ?? (page - 1) * pageSize
      const pageItems = items.slice(start, start + pageSize)
      const measure = receipt => {
        try {
          const used = ctx.tokenMeter?.estimateMessage?.({
            role: 'tool', content: [{ type: 'text', text: JSON.stringify(receipt) }],
          })
          if (Number.isFinite(used)) return used
        } catch { /* Fall back to a fixed-density estimate. */ }
        return Math.ceil(JSON.stringify(receipt).length / 4)
      }
      const buildReceipt = (results, truncatedByTokens, hasMore) => {
        const receipt = {
          ...(trimmedQuery ? { query: trimmedQuery } : {}),
          ...(explicitId ? { id: explicitId } : {}),
          page, pageSize, total, returned: results.length, hasMore,
          ...(hasMore ? { nextOffset: start + results.length } : {}),
          tokenBudget: maxTokens, usedTokens: 0, truncatedByTokens, searchMode, results,
        }
        for (let attempt = 0; attempt < 5; attempt++) {
          const used = measure(receipt)
          if (receipt.usedTokens === used) break
          receipt.usedTokens = used
        }
        return receipt
      }
      const results = []
      let truncatedByTokens = false
      for (const item of pageItems) {
        const trial = buildReceipt([...results, item], false, start + results.length + 1 < total)
        if (trial.usedTokens > maxTokens) {
          truncatedByTokens = true
          break
        }
        results.push(item)
      }
      const hasMore = start + results.length < total
      if (!results.length && pageItems.length) truncatedByTokens = true
      const receipt = buildReceipt(results, truncatedByTokens, hasMore)
      if (receipt.usedTokens > maxTokens) throw new Error('Search token budget is too small for the response envelope')
      return receipt
    },
  })

  ctx.tools.register({
    name: 'context_staging_read',
    description: 'Read a single card or its archived evidence from this session. Parent cards list child IDs for separate reads.',
    parameters: {
      type: 'object', required: ['id'], additionalProperties: false,
      properties: {
        id: { type: 'string' },
        view: { type: 'string', enum: ['card', 'evidence'] },
        selection: {
          ...selectionSchema, required: ['block'],
          description: 'Read a displayed block or line range after truncation. Include sourceSeq for phase cards.',
        },
      },
    },
    output: { schema: { type: 'array', items: textBlock }, render: (_args, content) => content },
    async execute({ id, view, selection }, exec) {
      const session = exec.agent?.session
      if (!session) throw new Error('A session is required')
      const row = db().prepare('SELECT source_seq, content, card FROM snapshots WHERE session_id = ? AND id = ?').get(session.id, id)
      if (!row) throw new Error('Saved output ID not found in this session')
      const saved = JSON.parse(row.content)
      const withCorrection = blocks => {
        const correction = latestCorrection(session, id)
        return correction ? [...blocks, { type: 'text', text: `Confirmed correction: ${correction.id}. Read it separately with context_staging_read.` }] : blocks
      }
      if (view === 'card' || (saved.children && selection === undefined)) return withCorrection([{ type: 'text', text: row.card }])
      if (selection !== undefined) {
        const source = archivedResult(row, saved, selection?.sourceSeq)
        if (!source) throw new Error('The requested source is not an archived tool result in this card')
        const displayed = await restoreContent(session, source.seq, source.type, source.content)
        const excerpts = extractDisplay(source.seq, displayed, [selection])
        if (!excerpts) throw new Error('The displayed block or line range is out of bounds')
        return withCorrection([{ type: 'text', text: 'Partial readback. Other displayed blocks or lines may be omitted.' }, ...excerpts])
      }
      if (Array.isArray(saved.entries)) {
        const blocks = []
        for (const { seq, type, content } of saved.entries) {
          blocks.push({ type: 'text', text: `Session event ${seq} (${type})` })
          for (const block of await restoreContent(session, seq, type, content)) {
            blocks.push(isText(block) ? block : { type: 'text', text: JSON.stringify(block) })
          }
        }
        return withCorrection(blocks)
      }
      return withCorrection(await restoreContent(session, row.source_seq, 'tool/result', saved.output ?? saved))
    },
  })
}
