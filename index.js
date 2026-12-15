import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { performance } from 'node:perf_hooks'
import { dirname, isAbsolute } from 'node:path'
import { applyFiles } from './session-files.js'
import { setImmediate as yieldToHost } from 'node:timers/promises'

export const inject = ['sessions', 'tools', 'tokenMeter']

const STORAGE_STAGE_KINDS = ['archived-evidence', 'archived-cards', 'inactive-evidence']
const DEFAULT_STORAGE_POLICY = {
  quotaBytes: 2 * 1024 ** 3,
  warningLowRatio: 0.8,
  warningHighRatio: 0.9,
  reclaimRatio: 0.95,
  reclaimTargetRatio: 0.8,
  stages: STORAGE_STAGE_KINDS.map(kind => ({ kind, enabled: true })),
}
const POLICY_KEYS = ['quotaBytes', 'warningLowRatio', 'warningHighRatio', 'reclaimRatio', 'reclaimTargetRatio', 'stages']

function clonePolicy(policy) {
  return { ...policy, stages: policy.stages.map(stage => ({ ...stage })) }
}

function invalidStoragePolicy(message) {
  const error = new Error(message)
  error.code = 'INVALID_STORAGE_POLICY'
  return error
}

function normalizeStages(stages) {
  if (!Array.isArray(stages) || stages.length !== STORAGE_STAGE_KINDS.length) {
    throw invalidStoragePolicy('Context staging reclaim stages must list each stage exactly once')
  }
  const seen = new Set()
  return stages.map(stage => {
    const kind = typeof stage === 'string' ? stage : stage?.kind
    if (!STORAGE_STAGE_KINDS.includes(kind) || seen.has(kind)) {
      throw invalidStoragePolicy('Context staging reclaim stages must list each stage exactly once')
    }
    seen.add(kind)
    const enabled = typeof stage === 'string' ? true : stage.enabled
    if (typeof enabled !== 'boolean') throw invalidStoragePolicy('Context staging reclaim stage enabled must be boolean')
    return { kind, enabled }
  })
}

function validateStoragePolicy(input) {
  if (!input || typeof input !== 'object') throw invalidStoragePolicy('Invalid context staging storage policy')
  if (!Number.isSafeInteger(input.quotaBytes) || input.quotaBytes < 1) {
    throw invalidStoragePolicy('Invalid context staging storage quota')
  }
  for (const key of ['warningLowRatio', 'warningHighRatio', 'reclaimRatio', 'reclaimTargetRatio']) {
    if (!Number.isFinite(input[key]) || input[key] <= 0 || input[key] > 1) {
      throw invalidStoragePolicy('Invalid context staging storage watermark')
    }
  }
  if (input.warningLowRatio >= input.warningHighRatio) throw invalidStoragePolicy('Invalid context staging storage warning watermarks')
  if (input.reclaimTargetRatio >= input.reclaimRatio) throw invalidStoragePolicy('Invalid context staging storage reclaim watermarks')
  return {
    quotaBytes: input.quotaBytes,
    warningLowRatio: input.warningLowRatio,
    warningHighRatio: input.warningHighRatio,
    reclaimRatio: input.reclaimRatio,
    reclaimTargetRatio: input.reclaimTargetRatio,
    stages: normalizeStages(input.stages),
  }
}

function configuredStoragePolicy(options) {
  const nested = options.storagePolicy && typeof options.storagePolicy === 'object' ? options.storagePolicy : {}
  const flat = {}
  for (const key of ['quotaBytes', 'warningLowRatio', 'warningHighRatio', 'reclaimRatio', 'reclaimTargetRatio']) {
    if (options[key] !== undefined) flat[key] = options[key]
  }
  if (options.reclaimStages !== undefined) flat.stages = options.reclaimStages
  return validateStoragePolicy({ ...clonePolicy(DEFAULT_STORAGE_POLICY), ...nested, ...flat })
}

const textBlock = {
  type: 'object', required: ['type', 'text'],
  properties: { type: { const: 'text', type: 'string' }, text: { type: 'string' } },
}
const digest = text => createHash('sha256').update(text).digest('hex')
const messageDigest = message => digest(JSON.stringify(message ?? null))

const sequence = { type: 'integer' }
const sequenceRange = { startSeq: sequence, endSeq: sequence }
const isSequence = seq => Number.isSafeInteger(seq) && seq >= 0
const isText = block => block.type === 'text'
const selectionProperties = {
  sourceSeq: { ...sequence, description: 'Original tool result event seq.' },
  block: { ...sequence, description: 'Displayed block (1-based). Lines restart per block.' },
  startLine: { ...sequence, description: 'Inclusive, 1-based. Give both bounds or neither.' },
  endLine: { ...sequence, description: 'Inclusive, 1-based.' },
}
const selectionSchema = {
  type: 'object', required: ['sourceSeq', 'block'], additionalProperties: false, properties: selectionProperties,
}
const displayedLines = text => text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? ['']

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

function taskMatchesQuery(task, normalizedQuery) {
  const normalizedTask = task ? searchTokens(task) : ''
  return Boolean(normalizedTask && normalizedQuery.includes(` ${normalizedTask} `))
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

function segmentSnippets(segments, terms, width) {
  const seen = new Set()
  const snippets = []
  for (const segment of segments) {
    if (typeof segment !== 'string' || !segment.trim()) continue
    const flat = segment.replace(/\s+/g, ' ').trim()
    const key = flat.normalize('NFKC').toLowerCase()
    if (seen.has(key) || !terms.some(term => key.includes(term))) continue
    seen.add(key)
    snippets.push({ key, text: excerptAround(flat, terms, width) })
  }
  return snippets
}

function recallFtsQuery(features) {
  const expressions = []
  for (const feature of features) {
    const tokens = textTokens(feature.term)
    if (!tokens.length) continue
    const phrase = `"${tokens.join(' ')}"`
    expressions.push(cjkChar.test(feature.term) ? phrase : phrase + '*')
  }
  return [...new Set(expressions)].join(' OR ')
}

function recallFtsCandidateLimit(settings) {
  return Math.min(96, Math.max(24, settings.recallMaxResults * 8))
}

function recallVectorCandidateLimit(settings) {
  return Math.min(64, Math.max(16, settings.recallMaxResults * 4))
}

function submittedOnly(alias, idColumn = 'id') {
  return `NOT EXISTS (SELECT 1 FROM submissions AS s WHERE s.session_id = ${alias}.session_id AND s.id = ${alias}.${idColumn})`
}

function searchRecord(id, saved, card) {
  const lines = saved.answerTool ? [] : card.split(/\r?\n/)
  const conclusionLines = []
  const retained = saved.answerTool ? (saved.excerpts ?? []).map(pair => pair[1]) : []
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
  const conclusion = saved.answerTool ? saved.conclusion : conclusionLines.join('\n').trim()
  const children = Array.isArray(saved.children) ? saved.children.filter(item => typeof item === 'string') : []
  const corrects = saved.answerTool ? null : card.match(/^Corrects (cs-[A-Za-z0-9-]+)/m)?.[1] ?? null
  const kind = children.length ? 'parent' : Array.isArray(saved.entries) ? 'phase' : corrects ? 'correction' : 'stage'
  const source = kind === 'parent' ? 'merge' : kind === 'phase' ? 'phase' : kind === 'correction' ? 'review' : 'tool'
  const task = typeof saved.task === 'string' && saved.task.trim() ? saved.task : null
  const firstLine = conclusion.split('\n').find(line => line.trim())?.trim() || id
  const refs = [...new Set([...children, corrects].filter(Boolean))]
  const searchText = [task ?? '', conclusion, ...carry, ...retained].join('\n').normalize('NFKC').toLowerCase()
  return {
    kind, source, task, title: clipText(task ?? firstLine, 60), conclusion, carry, refs, corrects, searchText,
    embeddingText: reducedEmbeddingText(task, conclusion, carry),
  }
}

const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const rrfRankOffset = 60
const sqliteVecMaxK = 4096

function reducedEmbeddingText(task, conclusion, carry = []) {
  return [task, conclusion, ...(Array.isArray(carry) ? carry : [])]
    .filter(segment => typeof segment === 'string' && segment.trim())
    .join('\n')
}

function resolveEmbeddingConfig({ embeddingBaseUrl, embeddingModel, embeddingTimeoutMs = 2000, sqliteVecPath } = {}) {
  if (!Number.isFinite(embeddingTimeoutMs) || embeddingTimeoutMs <= 0) {
    throw new Error('Invalid context staging embedding timeout')
  }
  const base = typeof embeddingBaseUrl === 'string' ? embeddingBaseUrl.trim() : ''
  const model = typeof embeddingModel === 'string' ? embeddingModel.trim() : ''
  if (!base || !model) {
    return { enabled: false, reason: 'embedding service is not configured', timeoutMs: embeddingTimeoutMs, sqliteVecPath }
  }
  let url
  try { url = new URL(base) } catch { return { enabled: false, reason: 'invalid embedding service URL', timeoutMs: embeddingTimeoutMs, sqliteVecPath } }
  if (!['http:', 'https:'].includes(url.protocol) || !loopbackHosts.has(url.hostname.toLowerCase()) ||
    url.username || url.password || url.search || url.hash) {
    return { enabled: false, reason: 'embedding service must be a local loopback URL', timeoutMs: embeddingTimeoutMs, sqliteVecPath }
  }
  const normalized = url.href.replace(/\/+$/, '')
  return {
    enabled: true, model, endpoint: normalized.endsWith('/embeddings') ? normalized : `${normalized}/embeddings`,
    timeoutMs: embeddingTimeoutMs, sqliteVecPath,
  }
}

function encodeVector(values) {
  return new Uint8Array(Float32Array.from(values).buffer)
}

function embeddingFailure(reason) {
  const error = new Error(reason)
  error.embeddingReason = reason
  return error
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
  title: { type: 'string', description: 'Short card title.' },
  task: { type: 'string', description: 'Shared task for merging.' },
  carry: { type: 'array', items: { type: 'string' }, description: 'Verbatim constraints, failures, scope, open work and verification gaps.' },
}
const answerReference = (id, tool) => `Context staging card ${id}\nHistorical ${tool} result only. See the reply below. For new inputs call ${tool} again. For this result use context_staging_read.`
const surfaceCard = (id, saved, card) => saved.answerTool
  ? cardWithExcerpts(answerReference(id, saved.answerTool), saved.excerpts ?? []) : card
const archiveLabel = (id, saved) => `${saved?.answerTool ? 'Tool' : 'PTC'} evidence archived with ${id}.`

function cardBenefit(before, after) {
  const saved = before - after
  return { before, after, saved, ratio: before > 0 ? saved / before : null }
}

function legacyCardText(card, id) {
  const lines = String(card).split('\n')
  if (lines[0] === `Context staging card ${id}`) lines.shift()
  const conclusion = []
  for (const line of lines) {
    if (line === 'Keep:' || line.startsWith('Child cards: ') || line.startsWith('Read original with ') || line === 'Retained excerpts (displayed coordinates, other text may be omitted):') break
    conclusion.push(line)
  }
  return conclusion.join('\n').trim()
}

function cardText(id, conclusion, carry, childIds, directory = false) {
  return [
    `Context staging card ${id}`, conclusion,
    ...(carry.length ? ['Keep:', ...carry.map(fact => `- ${fact}`)] : []),
    ...(childIds ? [directory
      ? `Child cards: ${childIds.join(', ')}. Read individually with context_staging_read.`
      : `Child cards: ${childIds.length}. List IDs with context_staging_read (view: card).`]
      : ['Read original with context_staging_read.']),
  ].join('\n')
}

const retainedExcerptHeading = 'Retained excerpts (displayed coordinates, other text may be omitted):'

function cardWithExcerpts(card, excerpts) {
  return excerpts.length ? [card, retainedExcerptHeading, ...excerpts.flat()].join('\n') : card
}

function retainedCardExcerpts(id, saved, card) {
  if (typeof saved.conclusion !== 'string' || !Array.isArray(saved.carry)) return
  const base = cardText(id, saved.conclusion, saved.carry, saved.children)
  const excerpts = saved.excerpts
  if (excerpts === undefined) {
    // Only a leaf can account for its retained text using its original card.
    if (saved.children) return
    if (base === card) return []
    const prefix = `${base}\n${retainedExcerptHeading}\n`
    if (saved.kind !== 'phase' || !card.startsWith(prefix)) return
    const retained = card.slice(prefix.length)
    const markerEnd = retained.indexOf('\n')
    if (markerEnd < 0) return
    const coordinates = retained.slice(0, markerEnd)
    if (/^Session event \d+, displayed block \d+, lines \d+–\d+ of \d+; SHA-256 [a-f0-9]{64}$/.test(coordinates)) {
      // Keep the original section intact because its body can contain marker-like lines.
      return [[coordinates, retained.slice(markerEnd + 1)]]
    }
    return
  }
  if (Array.isArray(excerpts) && excerpts.every(pair => Array.isArray(pair) && pair.length === 2 &&
    pair.every(part => typeof part === 'string')) && (cardWithExcerpts(base, excerpts) === card ||
      (saved.children && cardWithExcerpts(cardText(id, saved.conclusion, saved.carry, saved.children, true), excerpts) === card))) return excerpts
}

function replaceAt(seq) {
  return { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] }
}

function surfacePosition(session, surface, seq) {
  // A node can have at most one later surface node per later log event.
  return surface.indexOf(seq, Math.max(0, surface.length - (session.seq - seq)))
}

function matchesSurface(session, entries) {
  const surface = session.surface.nodes
  const start = surfacePosition(session, surface, entries[0].event.seq)
  return start >= 0 && entries.every(({ event, displayDigest }, index) =>
    surface[start + index] === event.seq && messageDigest(session.deriveEventMessage(event)) === displayDigest)
}

// Keep each tool's own display next to its call. The full card and exact coordinates
// stay in storage for explicit reads and later merges.
function shortenedOutput(content, keep, id, part, total) {
  const first = content[0].text
  const head = displayedLines(first.slice(0, 240)).slice(0, 4).join('').replace(/[\uD800-\uDBFF]$/, '')
  const pieces = [head]
  for (let i = 0; i < keep.length; i += 2) {
    const text = keep[i + 1].text
    if (keep[i].text.includes('displayed block 1,') && head.includes(text)) continue
    if (keep[i].text.includes('displayed block 1, lines 1–') && text.startsWith(head)) pieces[0] = text
    else pieces.push(text)
  }
  return `${pieces.join('\n[...]\n')}\n[... omitted; context_staging_read ${id} ${part}/${total}]`
}

function matchesCard(event, message, id, saved, card, index) {
  if (event?.seq !== saved.positions[index] || event.surfaceOp?.op !== 'replace' ||
    message?.content?.length !== 1 || !isText(message.content[0])) return false
  const text = message.content[0].text
  if (saved.outputDigests) return digest(text) === saved.outputDigests[index]
  // Previews were introduced after the shared reference format.
  return text === (index === saved.positions.length - 1 ? surfaceCard(id, saved, card) : archiveLabel(id, saved))
}

async function readCardNodes(session, id, saved, card) {
  const { positions } = saved
  const nodes = []
  for (const [index, seq] of positions.entries()) {
    const [event] = await session.readEvents(seq, seq + 1)
    const message = event && session.deriveEventMessage(event)
    if (!matchesCard(event, message, id, saved, card, index)) return
    nodes.push({ event, message, displayDigest: messageDigest(message) })
  }
  return nodes
}

function recoveryContent(event, content) {
  const displayed = JSON.stringify(content)
  return displayed === JSON.stringify(event.data.message.content) ? { sha256: digest(displayed) } : content
}

function mapStoredEvidence(saved, map) {
  if (Array.isArray(saved)) return map(saved)
  return {
    ...saved,
    ...(saved.output && { output: map(saved.output) }),
    ...(saved.entries && { entries: saved.entries.map(entry => ({ ...entry, content: map(entry.content) })) }),
  }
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
      || (entries.some(({ event }) => pendingSources.get(event.seq) === null) ? 'The display evidence was released' : undefined)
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
      if (group.mixed) {
        run = undefined
        runs.push({ position, entries, mixed: true, excerpts })
        group = undefined
        return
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
        if (message.role !== 'tool' || message.isError || event.data.error || event.data.interrupted ||
          !message.content.length || !message.content.every(isText)) {
          group.reason ||= 'PTC group contains a failed, interrupted or unsupported result'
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
        || message.content.some(block => !['tool-call', 'reasoning'].includes(block.type) && !isText(block))
      const mixed = message.content.some(block => isText(block) && block.text.trim())
      group = { entries: [{ event, message }], pending, mixed, reason: unsupported ? 'Unsupported or protected assistant call group' : undefined }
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

const indexTextBytes = row => `(octet_length(${row}.id) + octet_length(${row}.kind) + octet_length(${row}.source)
  + coalesce(octet_length(${row}.task), 0) + octet_length(${row}.title) + octet_length(${row}.conclusion)
  + octet_length(${row}.carry) + octet_length(${row}.search_text) + octet_length(${row}.tokens)
  + octet_length(${row}.refs) + coalesce(octet_length(${row}.corrects), 0))`
const vectorBytesText = row => `(${row}.dims * 4 + octet_length(${row}.card_id) + octet_length(${row}.model)
  + octet_length(${row}.digest) + 16)`
function createIndexUsageTriggers(connection, { recreate = false } = {}) {
  if (recreate) connection.exec(`
    DROP TRIGGER IF EXISTS card_index_usage_insert;
    DROP TRIGGER IF EXISTS card_index_usage_delete;
    DROP TRIGGER IF EXISTS card_index_usage_update;
  `)
  connection.exec(`
    CREATE TRIGGER IF NOT EXISTS card_index_usage_insert AFTER INSERT ON card_index BEGIN
      INSERT INTO storage_usage (session_id, card_bytes, snapshot_bytes, index_bytes)
      VALUES (NEW.session_id, 0, 0, ${indexTextBytes('NEW')})
      ON CONFLICT (session_id) DO UPDATE SET index_bytes = index_bytes + excluded.index_bytes;
    END;
    CREATE TRIGGER IF NOT EXISTS card_index_usage_delete AFTER DELETE ON card_index BEGIN
      UPDATE storage_usage SET index_bytes = index_bytes - (${indexTextBytes('OLD')}) WHERE session_id = OLD.session_id;
      DELETE FROM storage_usage WHERE session_id = OLD.session_id AND card_bytes = 0 AND snapshot_bytes = 0 AND index_bytes = 0 AND vector_bytes = 0;
    END;
    CREATE TRIGGER IF NOT EXISTS card_index_usage_update AFTER UPDATE ON card_index BEGIN
      UPDATE storage_usage SET index_bytes = index_bytes - (${indexTextBytes('OLD')}) + (${indexTextBytes('NEW')}) WHERE session_id = NEW.session_id;
      DELETE FROM storage_usage WHERE session_id = NEW.session_id AND card_bytes = 0 AND snapshot_bytes = 0 AND index_bytes = 0 AND vector_bytes = 0;
    END;
  `)
}
function createVectorUsageTriggers(connection) {
  connection.exec(`
    CREATE TRIGGER IF NOT EXISTS card_embedding_map_usage_insert AFTER INSERT ON card_embedding_map BEGIN
      INSERT INTO storage_usage (session_id, card_bytes, snapshot_bytes, index_bytes, vector_bytes)
      VALUES (NEW.session_id, 0, 0, 0, ${vectorBytesText('NEW')})
      ON CONFLICT (session_id) DO UPDATE SET vector_bytes = vector_bytes + excluded.vector_bytes;
    END;
    CREATE TRIGGER IF NOT EXISTS card_embedding_map_usage_delete AFTER DELETE ON card_embedding_map BEGIN
      UPDATE storage_usage SET vector_bytes = vector_bytes - (${vectorBytesText('OLD')}) WHERE session_id = OLD.session_id;
      DELETE FROM storage_usage WHERE session_id = OLD.session_id AND card_bytes = 0 AND snapshot_bytes = 0 AND index_bytes = 0 AND vector_bytes = 0;
    END;
    CREATE TRIGGER IF NOT EXISTS card_embedding_map_usage_update AFTER UPDATE ON card_embedding_map BEGIN
      UPDATE storage_usage SET vector_bytes = vector_bytes - (${vectorBytesText('OLD')}) + (${vectorBytesText('NEW')}) WHERE session_id = NEW.session_id;
      DELETE FROM storage_usage WHERE session_id = NEW.session_id AND card_bytes = 0 AND snapshot_bytes = 0 AND index_bytes = 0 AND vector_bytes = 0;
    END;
  `)
}

function initializeStorageUsage(connection) {
  const tableExists = () => connection.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'storage_usage'").get()
  const hasCardIndex = () => connection.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'card_index'").get()
  const hasEmbeddingMap = () => connection.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'card_embedding_map'").get()

  const existed = Boolean(tableExists())
  connection.exec('BEGIN IMMEDIATE')
  try {
    if (!existed && !tableExists()) {
      // An existing database is backfilled once. Subsequent writes account for
      // their own payload inside the same transaction, including dedup conflicts.
      const inlineBytes = row => `CASE
        WHEN NOT json_valid(${row}.content) THEN 0
        WHEN json_type(${row}.content) = 'array' THEN octet_length(${row}.content)
        WHEN json_type(${row}.content, '$.output') = 'array' THEN octet_length(json_extract(${row}.content, '$.output'))
        ELSE coalesce((
          SELECT sum(octet_length(json_extract(entry.value, '$.content')))
          FROM json_each(${row}.content, '$.entries') AS entry
          WHERE json_type(entry.value, '$.content') = 'array'
        ), 0)
      END`
      const sources = {
        snapshots: row => [octetCardBytes(row), inlineBytes(row)],
        snapshot_bodies: row => ['0', `octet_length(${row}.content)`],
      }
      function octetCardBytes(row) {
        return `octet_length(${row}.content) + octet_length(${row}.card) - (${inlineBytes(row)})`
      }
      connection.exec(`
        CREATE TABLE storage_usage (
          session_id TEXT PRIMARY KEY, card_bytes INTEGER NOT NULL DEFAULT 0,
          snapshot_bytes INTEGER NOT NULL DEFAULT 0, index_bytes INTEGER NOT NULL DEFAULT 0,
          vector_bytes INTEGER NOT NULL DEFAULT 0
        ) STRICT, WITHOUT ROWID;
      `)
      for (const [table, bytes] of Object.entries(sources)) {
        const [sourceCard, sourceSnapshot] = bytes('source')
        const [insertCard, insertSnapshot] = bytes('NEW')
        const [deleteCard, deleteSnapshot] = bytes('OLD')
        const accumulate = `ON CONFLICT (session_id) DO UPDATE SET
          card_bytes = card_bytes + excluded.card_bytes, snapshot_bytes = snapshot_bytes + excluded.snapshot_bytes,
          index_bytes = index_bytes + excluded.index_bytes`
        connection.exec(`
          INSERT INTO storage_usage (session_id, card_bytes, snapshot_bytes, index_bytes)
          SELECT source.session_id, sum(${sourceCard}), sum(${sourceSnapshot}), 0 FROM ${table} AS source GROUP BY source.session_id
          ${accumulate};
          CREATE TRIGGER ${table}_usage_insert AFTER INSERT ON ${table} BEGIN
            INSERT INTO storage_usage (session_id, card_bytes, snapshot_bytes, index_bytes)
            VALUES (NEW.session_id, ${insertCard}, ${insertSnapshot}, 0)
            ${accumulate};
          END;
          CREATE TRIGGER ${table}_usage_delete AFTER DELETE ON ${table} BEGIN
            UPDATE storage_usage SET card_bytes = card_bytes - (${deleteCard}), snapshot_bytes = snapshot_bytes - (${deleteSnapshot})
            WHERE session_id = OLD.session_id;
            DELETE FROM storage_usage WHERE session_id = OLD.session_id AND card_bytes = 0 AND snapshot_bytes = 0 AND index_bytes = 0 AND vector_bytes = 0;
          END;
        `)
      }
    } else {
      const columns = connection.prepare('PRAGMA table_info(storage_usage)').all()
      if (!columns.some(column => column.name === 'index_bytes')) {
        connection.exec('ALTER TABLE storage_usage ADD COLUMN index_bytes INTEGER NOT NULL DEFAULT 0')
        if (hasCardIndex()) connection.exec(`
          UPDATE storage_usage SET index_bytes = coalesce((
            SELECT sum(${indexTextBytes('card_index')}) FROM card_index WHERE card_index.session_id = storage_usage.session_id
          ), 0)
        `)
      }
      if (!columns.some(column => column.name === 'vector_bytes')) {
        connection.exec('ALTER TABLE storage_usage ADD COLUMN vector_bytes INTEGER NOT NULL DEFAULT 0')
        if (hasEmbeddingMap()) connection.exec(`
          UPDATE storage_usage SET vector_bytes = coalesce((
            SELECT sum(${vectorBytesText('card_embedding_map')}) FROM card_embedding_map
            WHERE card_embedding_map.session_id = storage_usage.session_id
          ), 0)
        `)
      }
    }
    // The FTS5 virtual table cannot own triggers. Its token payload is kept in
    // card_index.tokens and metered with the index row through these triggers.
    if (hasCardIndex()) createIndexUsageTriggers(connection, { recreate: true })
    if (hasEmbeddingMap()) createVectorUsageTriggers(connection)
    connection.exec('COMMIT')
  } catch (error) {
    connection.exec('ROLLBACK')
    throw error
  }
}
const defaults = {
  enabled: true, autoRecall: true, autoStage: true, batchRatio: 0.05, batchMinTokens: 2000, batchMaxTokens: 8000,
  nativePressureRatio: 0.8, searchPageSize: 5, searchTokenBudget: 1000,
  recallTimeoutMs: 300, recallMaxResults: 3, recallTokenBudget: 200, recallMinScore: 0.3,
  recallCooldownMs: 30000, recallFailureThreshold: 2, recallSilent: false,
}
const embeddingDefaults = {
  embeddingBaseUrl: '', embeddingModel: '', embeddingTimeoutMs: 2000, backfillBatchSize: 8, backfillConcurrency: 2,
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
  const { snapshotPath, workspaceOverrides = {}, ...global } = config
  const inherited = { ...defaults, ...global }
  validateSettings(inherited)
  if (!workspaceOverrides || typeof workspaceOverrides !== 'object' || Array.isArray(workspaceOverrides)) {
    throw new Error('Configure context staging workspaceOverrides as a map of absolute paths')
  }
  const workspaces = new Map()
  for (const [path, override] of Object.entries(workspaceOverrides)) {
    if (!isAbsolute(path) || !override || typeof override !== 'object' || Array.isArray(override) ||
      Object.keys(override).some(key => !Object.hasOwn(defaults, key))) {
      throw new Error('Invalid context staging workspace override')
    }
    const settings = { ...inherited, ...override }
    validateSettings(settings)
    workspaces.set(path, settings)
  }
  return session => workspaces.get(session?.header?.cwd) ?? inherited
}

function resolveBackfillConfig(config) {
  const backfillBatchSize = config.backfillBatchSize ?? embeddingDefaults.backfillBatchSize
  const backfillConcurrency = config.backfillConcurrency ?? embeddingDefaults.backfillConcurrency
  if (!Number.isSafeInteger(backfillBatchSize) || backfillBatchSize < 1 || backfillBatchSize > 1000) {
    throw new Error('Invalid context staging backfill batch size')
  }
  if (!Number.isSafeInteger(backfillConcurrency) || backfillConcurrency < 1 || backfillConcurrency > 32) {
    throw new Error('Invalid context staging backfill concurrency')
  }
  return { backfillBatchSize, backfillConcurrency }
}

// Only explicitly designated tools. Observe the current turn in order, never scan history.
function observeAnswer(turn, event, config, finalAnswerTools, ctx) {
  if (!turn || turn.ended || turn.ineligible || !finalAnswerTools.size ||
    (config.finalAnswerKeepFirst && turn.id === 1)) return
  const files = config.storageMode === 'files'
  const { type, data, surfaceOp } = event
  const reject = reason => {
    turn.ineligible = true
    ctx.logger?.debug?.(`Context staging kept the original answer evidence: ${reason}`)
    turn.calls = turn.sources = turn.reply = turn.observed = undefined
  }
  if (type === 'compaction/start' || (type === 'agent/inbox/spliced' && turn.calls)) return reject('interrupted or native compaction')
  if (type === 'tool/ptc-dispatch' && turn.calls) {
    const call = turn.calls.get(data.parentCallId)
    if (files) {
      const root = turn.calls.get(data.rootCallId)
      if (!root?.ptc) return
      if (root !== call || root.dispatch || data.isError !== false || data.error || !finalAnswerTools.has(data.name)) root.unverified = true
      else root.dispatch = { name: data.name, subCallId: data.subCallId }
      return
    }
    if (!call?.ptc || call.dispatch || data.isError || !finalAnswerTools.has(data.name) ||
      data.content?.length !== 1 || !isText(data.content[0])) return reject('unverified PTC dispatch')
    call.dispatch = data
    return
  }
  if (!surfaceOp) return
  // A host replacement can shadow one result without invalidating its siblings.
  if (files && surfaceOp.op === 'replace') return
  if (!turn.calls && type !== 'assistant/message') return
  const { message, interrupted, step } = data
  if (surfaceOp !== 'append' || interrupted || data.error || message?.isError || data.turn !== turn.id || turn.reply) return reject('interrupted, failed or unowned event')
  if (!files) turn.observed ??= []
  if (type === 'assistant/message') {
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
        if (typeof block.id !== 'string' || turn.calls.has(block.id) ||
          (!files && !ptc && !finalAnswerTools.has(block.name))) return reject('unsupported or duplicate call')
        turn.calls.set(block.id, { name: block.name, step, ptc, ...(files ? { owner: event } : {}),
          readArguments: files && block.name === 'read' ? block.arguments : undefined })
      }
    }
  } else if (type === 'tool/result') {
    const id = message.source?.callId
    const call = turn.calls.get(id)
    if (!call || step !== call.step || message.role !== 'tool') return reject('result ownership cannot be verified')
    if (files) {
      turn.calls.delete(id)
      const bound = call.ptcDisplay && call.ptcDisplay === digest(JSON.stringify(message.content))
      const name = call.ptc && (call.unverified || !bound) ? undefined : call.dispatch?.name ?? call.name
      if (!finalAnswerTools.has(name) || !message.content.length || !message.content.every(isText)) {
        ctx.logger?.debug?.('Context staging kept an unverified or ineligible tool result')
        return
      }
      turn.sources ??= []
      turn.sources.push({ event, name, owner: call.owner, readArguments: call.readArguments, displayDigest: messageDigest(message) })
      return
    }
    if (!message.content.length || !message.content.every(isText)) return reject('result content cannot be verified')
    if (call.ptc && (!call.dispatch || message.content.length !== 1 ||
      message.content[0].text !== call.dispatch.content[0].text + '\n')) return reject('PTC result does not match dispatch')
    turn.calls.delete(id)
    turn.sources ??= []
    turn.sources.push({ event, name: call.dispatch?.name ?? call.name, readArguments: call.readArguments })
  } else return reject('unexpected surface event')
  if (!files) turn.observed.push({ event, displayDigest: messageDigest(message) })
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
  for (const key of ['finalAnswerBatch', 'finalAnswerKeepFirst', 'finalAnswerKeepLatest']) {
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
  return { finalAnswerTools, retainByTool }
}

export function apply(ctx, config = {}) {
  if (config.storageMode === 'files') return applyFiles(ctx, config, { resolveSettings, answerSettings, observeAnswer, matchesSurface, replaceAt, shortenedOutput, extractDisplay, messageDigest })
  const { snapshotPath, toolSet = 'full' } = config
  // Keep the registered tool definitions fixed for this plugin mount.
  if (toolSet !== 'full' && toolSet !== 'minimal') throw new Error('Context staging toolSet must be full or minimal')
  const settingsFor = resolveSettings(config)
  const { finalAnswerTools, retainByTool } = answerSettings(config)
  const { backfillBatchSize, backfillConcurrency } = resolveBackfillConfig(config)
  const embedding = resolveEmbeddingConfig(config)
  let active = true
  let sessions = new WeakMap()
  const recoveries = new WeakMap()
  const configDefaults = configuredStoragePolicy(config)
  const activity = new Map()
  const observedArchives = new Map()
  const sessionStats = new Map()
  let archiveTicks = 0
  let checkingStorage = false
 let database
  let disposed = false
  let vectorReady = false
  let vectorLoadError
  const activeEmbeddingRequests = new Set()
  const cardEmbeddingJobs = new Map()
  const cardEmbeddingQueue = []
  let activeCardEmbeddingRequests = 0
  let vectorSpaceVersion = 0
  const searchIndexSynced = new Set()
  const cardIndexSql = `CREATE TABLE IF NOT EXISTS card_index (
    session_id TEXT NOT NULL, id TEXT NOT NULL, created_at INTEGER,
    kind TEXT NOT NULL, source TEXT NOT NULL, source_seq INTEGER NOT NULL,
    task TEXT, title TEXT NOT NULL, conclusion TEXT NOT NULL, carry TEXT NOT NULL,
    search_text TEXT NOT NULL, tokens TEXT NOT NULL, refs TEXT NOT NULL, corrects TEXT,
    PRIMARY KEY (session_id, id)
  ) STRICT;`
  function ensureSearchSchema(connection) {
    const existingIndexTable = connection.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'card_index'").get()
    const clearVectorIndex = () => {
      try { connection.prepare('DELETE FROM card_embedding_map').run() } catch (error) {
        ctx.logger?.warn('Context staging vector map cleanup failed', error)
      }
      try {
        if (connection.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'card_vectors'").get()) {
          if (ensureVectorExtension(connection)) connection.exec('DELETE FROM card_vectors')
        }
      } catch (error) {
        ctx.logger?.warn('Context staging stale vector table could not be cleared', error)
      }
    }
    const resetIndexMeter = () => {
      if (connection.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'storage_usage'").get()) {
        const usageColumns = connection.prepare('PRAGMA table_info(storage_usage)').all()
        if (usageColumns.some(column => column.name === 'index_bytes')) {
          const assignments = ['index_bytes = 0']
          if (usageColumns.some(column => column.name === 'vector_bytes')) assignments.push('vector_bytes = 0')
          connection.exec(`UPDATE storage_usage SET ${assignments.join(', ')}`)
        }
      }
    }
    const restoreIndexMeter = () => {
      const usageColumns = connection.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'storage_usage'").get()
        ? connection.prepare('PRAGMA table_info(storage_usage)').all() : []
      if (usageColumns.some(column => column.name === 'index_bytes') &&
        usageColumns.some(column => column.name === 'vector_bytes')) {
        createIndexUsageTriggers(connection)
      }
    }
    connection.exec(cardIndexSql)
    connection.exec(`
      CREATE TABLE IF NOT EXISTS card_embedding_map (
        card_rowid INTEGER PRIMARY KEY, session_id TEXT NOT NULL, card_id TEXT NOT NULL,
        model TEXT NOT NULL, dims INTEGER NOT NULL, digest TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS vector_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS card_embedding_map_scope ON card_embedding_map (session_id, model);
      CREATE TABLE IF NOT EXISTS recall_health (
        session_id TEXT NOT NULL, provider TEXT NOT NULL, failures INTEGER NOT NULL, cooldown_until INTEGER NOT NULL,
        PRIMARY KEY (session_id, provider)
      ) STRICT;
    `)
    if (!existingIndexTable) {
      searchIndexSynced.clear()
      // A table dropped outside the plugin bypasses DELETE triggers.
      clearVectorIndex()
      resetIndexMeter()
      restoreIndexMeter()
    }
    const columns = connection.prepare('PRAGMA table_info(card_index)').all()
    const expected = ['session_id', 'id', 'created_at', 'kind', 'source', 'source_seq', 'task',
      'title', 'conclusion', 'carry', 'search_text', 'tokens', 'refs', 'corrects']
    const compatible = columns.some(column => column.name === 'tokens') &&
      columns.find(column => column.name === 'created_at')?.notnull === 0 &&
      expected.every(name => columns.some(column => column.name === name))
    if (!compatible) {
      // Derived search metadata from an older schema is rebuilt from saved cards.
      connection.exec('DROP TABLE IF EXISTS card_index')
      clearVectorIndex()
      resetIndexMeter()
      try { connection.exec('DROP TABLE IF EXISTS card_fts') } catch (error) {
        ctx.logger?.warn('Context staging stale full-text index could not be removed', error)
      }
      connection.exec(cardIndexSql)
      restoreIndexMeter()
      searchIndexSynced.clear()
    }
    restoreIndexMeter()
    try {
      connection.exec("CREATE VIRTUAL TABLE IF NOT EXISTS card_fts USING fts5(tokens, tokenize = 'unicode61')")
    } catch (error) {
      ctx.logger?.warn('Context staging full-text index unavailable', error)
    }
  }
  function indexRecord(connection, sessionId, id, seq, saved, card, createdAt = null, { embed = false } = {}) {
    const record = searchRecord(id, saved, card)
    const tokens = searchTokens(record.searchText)
    const values = [createdAt ?? null, record.kind, record.source, seq, record.task, record.title, record.conclusion,
      JSON.stringify(record.carry), record.searchText, tokens, JSON.stringify(record.refs), record.corrects]
    const existing = connection.prepare('SELECT rowid FROM card_index WHERE session_id = ? AND id = ?').get(sessionId, id)
    let rowid
    if (existing) {
      rowid = Number(existing.rowid)
      connection.prepare(`
        UPDATE card_index SET created_at = ?, kind = ?, source = ?, source_seq = ?, task = ?, title = ?,
          conclusion = ?, carry = ?, search_text = ?, tokens = ?, refs = ?, corrects = ? WHERE rowid = ?
      `).run(...values, rowid)
    } else {
      const result = connection.prepare(`
        INSERT INTO card_index (session_id, id, created_at, kind, source, source_seq, task, title, conclusion,
          carry, search_text, tokens, refs, corrects) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(sessionId, id, ...values)
      rowid = Number(result.lastInsertRowid)
    }
    try {
      connection.prepare('DELETE FROM card_fts WHERE rowid = ?').run(rowid)
      connection.prepare('INSERT INTO card_fts (rowid, tokens) VALUES (?, ?)').run(rowid, tokens)
    } catch (error) {
      ctx.logger?.warn('Context staging full-text index update failed', error)
      searchIndexSynced.delete(sessionId)
    }
    if (embed && embedding.enabled) {
      const text = record.embeddingText
      if (text.trim() && ensureVector(connection)) {
        scheduleCardEmbedding(connection, {
          rowid, sessionId, cardId: id, text, digest: digest(text),
        }, { priority: true, foreground: true })
        triggerBackfill(connection, sessionId)
      }
    }
    return { rowid, record }
  }
  function ensureVectorExtension(connection) {
    if (vectorReady) return true
    if (vectorLoadError) return false
    try {
      let extensionPath = embedding.sqliteVecPath
      if (typeof extensionPath !== 'string' || !extensionPath) {
        const require = createRequire(import.meta.url)
        extensionPath = require('sqlite-vec').getLoadablePath()
      }
      connection.loadExtension(extensionPath)
      connection.prepare('SELECT vec_version() AS version').get()
      vectorReady = true
      return true
    } catch (error) {
      vectorLoadError = 'sqlite-vec extension unavailable'
      ctx.logger?.warn('Context staging sqlite-vec extension unavailable; using full-text search', error)
      return false
    }
  }
  function ensureVector(connection) {
    if (!embedding.enabled) return false
    return ensureVectorExtension(connection)
  }
  function readVectorMeta(connection) {
    const values = new Map(connection.prepare('SELECT key, value FROM vector_meta').all().map(row => [row.key, row.value]))
    const rawDims = values.get('dims')
    const dims = rawDims !== undefined && Number.isSafeInteger(Number(rawDims)) && Number(rawDims) > 0 ? Number(rawDims) : undefined
    const model = typeof values.get('model') === 'string' && values.get('model') ? values.get('model') : undefined
    return { model, dims }
  }
  function setVectorMeta(connection, key, value) {
    connection.prepare(`INSERT INTO vector_meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, String(value))
  }
  function resetVectorSpace(connection, { dims } = {}) {
    if (!ensureVector(connection)) return false
    if (dims !== undefined && (!Number.isSafeInteger(dims) || dims < 1)) throw new Error('Invalid embedding dimensions')
    // Only plugin-owned vectors and space metadata are cleared; cards, FTS and snapshots stay.
    connection.exec('SAVEPOINT staging_vector_space')
    try {
      connection.exec('DROP TABLE IF EXISTS card_vectors')
      connection.prepare('DELETE FROM card_embedding_map').run()
      connection.prepare("DELETE FROM vector_meta WHERE key IN ('model', 'dims')").run()
      setVectorMeta(connection, 'model', embedding.model)
      if (dims !== undefined) {
        connection.exec(`CREATE VIRTUAL TABLE card_vectors USING vec0(embedding float[${dims}] distance_metric=cosine)`)
        setVectorMeta(connection, 'dims', dims)
      }
      connection.exec('RELEASE staging_vector_space')
      vectorSpaceVersion++
    } catch (error) {
      try { connection.exec('ROLLBACK TO staging_vector_space'); connection.exec('RELEASE staging_vector_space') } catch { /* Keep the original reset error. */ }
      throw error
    }
    return true
  }
  function syncEmbeddingSpace(connection) {
    if (!embedding.enabled || !ensureVector(connection)) return false
    const meta = readVectorMeta(connection)
    // Healthy spaces are identified by metadata alone; vector rows are reset and written atomically.
    if (meta.model === embedding.model) return true
    if (meta.model !== undefined) {
      resetVectorSpace(connection)
      return true
    }
    // Databases from before model metadata, or a brand-new store, are verified once before adopting it.
    const models = connection.prepare('SELECT DISTINCT model FROM card_embedding_map').all().map(row => row.model)
    const dims = connection.prepare('SELECT DISTINCT dims FROM card_embedding_map').all().map(row => Number(row.dims))
    const currentModel = models.every(model => model === embedding.model)
    const currentDims = meta.dims === undefined ? dims.length <= 1 : dims.every(value => value === meta.dims)
    if (currentModel && currentDims) {
      setVectorMeta(connection, 'model', embedding.model)
      if (meta.dims === undefined && dims.length === 1) setVectorMeta(connection, 'dims', dims[0])
      return true
    }
    resetVectorSpace(connection)
    return true
  }
  async function fetchEmbedding(text, timeoutMs, outerSignal) {
    if (disposed) throw embeddingFailure('embedding request cancelled')
    if (outerSignal?.aborted) throw embeddingFailure('embedding service timeout')
    const controller = new AbortController()
    activeEmbeddingRequests.add(controller)
    const onOuterAbort = () => controller.abort()
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true })
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetch(embedding.endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: embedding.model, input: [text] }),
        redirect: 'error', signal: controller.signal,
      })
      if (!response.ok) throw embeddingFailure(`embedding service returned HTTP ${response.status}`)
      let payload
      try { payload = await response.json() } catch { throw embeddingFailure('invalid embedding response') }
      const vector = payload?.data?.[0]?.embedding
      if (!Array.isArray(vector) || !vector.length || !vector.every(value => typeof value === 'number' && Number.isFinite(value))) {
        throw embeddingFailure('invalid embedding response')
      }
      return vector
    } catch (error) {
      if (error?.embeddingReason) throw error
      if (controller.signal.aborted) throw embeddingFailure(disposed ? 'embedding request cancelled' : 'embedding service timeout')
      throw embeddingFailure('embedding service unavailable')
    } finally {
      clearTimeout(timer)
      outerSignal?.removeEventListener('abort', onOuterAbort)
      activeEmbeddingRequests.delete(controller)
    }
  }
  function ensureVectorTable(connection, dims) {
    if (!Number.isSafeInteger(dims) || dims < 1) throw new Error('Invalid embedding dimensions')
    const meta = readVectorMeta(connection)
    if ((meta.model !== undefined && meta.model !== embedding.model) ||
      (meta.dims !== undefined && meta.dims !== dims)) {
      resetVectorSpace(connection, { dims })
      return dims
    }
    if (meta.model === undefined) setVectorMeta(connection, 'model', embedding.model)
    if (meta.dims === undefined) setVectorMeta(connection, 'dims', dims)
    const table = connection.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'card_vectors'").get()
    if (!table) connection.exec(`CREATE VIRTUAL TABLE card_vectors USING vec0(embedding float[${dims}] distance_metric=cosine)`)
    return dims
  }
  const embeddingTextForRow = row => {
    let carry = []
    try { carry = JSON.parse(row.carry) } catch { carry = [] }
    return reducedEmbeddingText(row.task, row.conclusion, carry)
  }
  function storeCardEmbedding(connection, entry, vector) {
    if (disposed) return false
    const lookup = () => connection.prepare('SELECT task, conclusion, carry FROM card_index WHERE rowid = ? AND session_id = ? AND id = ?')
      .get(entry.rowid, entry.sessionId, entry.cardId)
    const current = lookup()
    if (!current || digest(embeddingTextForRow(current)) !== entry.digest) return false
    const space = readVectorMeta(connection)
    if (space.model !== undefined && space.model !== embedding.model) return false
    if (space.dims !== undefined && space.dims !== vector.length && entry.spaceVersion !== vectorSpaceVersion) return false
    const dims = ensureVectorTable(connection, vector.length)
    connection.exec('BEGIN IMMEDIATE')
    try {
      const still = lookup()
      if (!still || digest(embeddingTextForRow(still)) !== entry.digest) {
        connection.exec('ROLLBACK')
        return false
      }
      connection.prepare('DELETE FROM card_vectors WHERE rowid = ?').run(BigInt(entry.rowid))
      connection.prepare('DELETE FROM card_embedding_map WHERE card_rowid = ?').run(entry.rowid)
      connection.prepare('INSERT INTO card_vectors (rowid, embedding) VALUES (?, ?)').run(BigInt(entry.rowid), encodeVector(vector))
      connection.prepare('INSERT INTO card_embedding_map (card_rowid, session_id, card_id, model, dims, digest) VALUES (?, ?, ?, ?, ?, ?)')
        .run(entry.rowid, entry.sessionId, entry.cardId, embedding.model, dims, entry.digest)
      connection.exec('COMMIT')
      return true
    } catch (error) {
      try { connection.exec('ROLLBACK') } catch {}
      throw error
    }
  }
  function cardEmbeddingText(row) {
    let carry = []
    try { carry = JSON.parse(row.carry) } catch { carry = [] }
    return reducedEmbeddingText(row.task, row.conclusion, carry)
  }

  function cancelPendingEmbeddings(sessionId, cardId) {
    for (const [key, job] of [...cardEmbeddingJobs]) {
      if (job.sessionId !== sessionId || (cardId !== undefined && job.cardId !== cardId)) continue
      job.canceled = true
      cardEmbeddingJobs.delete(key)
      const index = cardEmbeddingQueue.indexOf(job)
      if (index >= 0) {
        cardEmbeddingQueue.splice(index, 1)
        job.resolve({ ok: false, reason: 'card removed' })
      }
    }
  }

  function pumpCardEmbeddings() {
    while (!disposed && activeCardEmbeddingRequests < backfillConcurrency && cardEmbeddingQueue.length) {
      const job = cardEmbeddingQueue.shift()
      if (!job) continue
      activeCardEmbeddingRequests++
      ;(async () => {
        let outcome
        try {
          if (job.canceled) outcome = { ok: false, reason: 'card removed' }
          else {
            const vector = await fetchEmbedding(job.text, embedding.timeoutMs)
            if (disposed || !database) outcome = { ok: false, reason: 'context staging is closed' }
            else if (job.canceled) outcome = { ok: false, reason: 'card removed' }
            else {
              try {
                const stored = storeCardEmbedding(database, job, vector)
                if (stored) runStorageCheck()
                outcome = stored ? { ok: true } : { ok: false, reason: 'card changed or removed' }
              } catch (error) {
                ctx.logger?.warn('Context staging card vector store failed', error)
                outcome = { ok: false, reason: 'card vector store failed' }
              }
            }
          }
        } catch (error) {
          outcome = { ok: false, reason: error?.embeddingReason ?? 'embedding service unavailable' }
        } finally {
          activeCardEmbeddingRequests--
          if (cardEmbeddingJobs.get(job.key) === job) cardEmbeddingJobs.delete(job.key)
          job.resolve(outcome)
          pumpCardEmbeddings()
        }
      })()
    }
  }

  function scheduleCardEmbedding(connection, entry, { priority = false, foreground = false } = {}) {
    if (!embedding.enabled || disposed) return null
    if (!entry.text.trim() || !syncEmbeddingSpace(connection)) return null
    const key = `${entry.sessionId}\0${entry.cardId}`
    const existing = cardEmbeddingJobs.get(key)
    if (existing) {
      if (existing.digest === entry.digest) {
        if (foreground) existing.foreground = true
        return existing.promise
      }
      existing.canceled = true
      cardEmbeddingJobs.delete(key)
      const index = cardEmbeddingQueue.indexOf(existing)
      if (index >= 0) {
        cardEmbeddingQueue.splice(index, 1)
        existing.resolve({ ok: false, reason: 'card changed' })
      }
    }
    const stored = connection.prepare('SELECT model, digest FROM card_embedding_map WHERE card_rowid = ?').get(entry.rowid)
    if (stored && stored.model === embedding.model && stored.digest === entry.digest) {
      return Promise.resolve({ ok: true, reused: true })
    }
    let resolve
    const promise = new Promise(result => { resolve = result })
    const job = {
      key, rowid: entry.rowid, sessionId: entry.sessionId, cardId: entry.cardId,
      digest: entry.digest, text: entry.text, foreground, promise, resolve, canceled: false,
      spaceVersion: vectorSpaceVersion,
    }
    cardEmbeddingJobs.set(key, job)
    if (priority) cardEmbeddingQueue.unshift(job)
    else cardEmbeddingQueue.push(job)
    pumpCardEmbeddings()
    return promise
  }

  function missingCardRows(connection, sessionId, limit) {
    const rows = connection.prepare(`
      SELECT c.rowid AS rowid, c.id AS id, c.task AS task, c.conclusion AS conclusion, c.carry AS carry
      FROM card_index c
      WHERE c.session_id = ?
        AND NOT EXISTS (
          SELECT 1 FROM card_embedding_map m
          WHERE m.card_rowid = c.rowid AND m.model = ?
        )
      ORDER BY c.rowid ASC
      ${limit === undefined ? '' : 'LIMIT ?'}
    `)
    const parameters = limit === undefined ? [sessionId, embedding.model] : [sessionId, embedding.model, limit]
    return rows.all(...parameters).map(row => ({
      rowid: Number(row.rowid), id: row.id,
      text: cardEmbeddingText({ task: row.task, conclusion: row.conclusion, carry: row.carry }),
    })).filter(row => row.text.trim())
  }

  function countMissingCards(connection, sessionId) {
    return Number(connection.prepare(`
      SELECT COUNT(*) AS count FROM card_index c
      WHERE c.session_id = ?
        AND NOT EXISTS (
          SELECT 1 FROM card_embedding_map m
          WHERE m.card_rowid = c.rowid AND m.model = ?
        )
    `).get(sessionId, embedding.model ?? '')?.count ?? 0)
  }

  function triggerBackfill(connection, sessionId, { limit = backfillBatchSize } = {}) {
    if (!embedding.enabled || disposed) return { status: 'disabled', scheduled: 0 }
    if (!syncEmbeddingSpace(connection)) return { status: 'unavailable', reason: vectorLoadError, scheduled: 0 }
    let rows
    try {
      rows = missingCardRows(connection, sessionId, limit)
    } catch (error) {
      ctx.logger?.warn('Context staging backfill card query failed', error)
      return { status: 'idle', scheduled: 0 }
    }
    let scheduled = 0
    for (const row of rows) {
      const key = `${sessionId}\0${row.id}`
      if (cardEmbeddingJobs.has(key)) continue
      const promise = scheduleCardEmbedding(connection, {
        rowid: row.rowid, sessionId, cardId: row.id, text: row.text, digest: digest(row.text),
      })
      if (promise) scheduled++
    }
    return { status: scheduled ? 'scheduled' : 'idle', scheduled }
  }
  function semanticVectorRows(connection, sessionId, vector, chunk, limit = sqliteVecMaxK, autoRecall = false) {
    const rangeClause = chunk ? 'AND card_rowid BETWEEN ? AND ?' : ''
    const sql = `
      WITH knn AS (
        SELECT rowid AS card_rowid, distance FROM card_vectors
        WHERE embedding MATCH ? AND k = ?
        AND rowid IN (SELECT card_rowid FROM card_embedding_map
          WHERE session_id = ? AND model = ? ${rangeClause}
          ${autoRecall ? `AND ${submittedOnly('card_embedding_map', 'card_id')}` : ''})
      )
      SELECT card_index.rowid AS idx_rowid, card_index.*, knn.distance AS semantic_distance
      FROM knn
      JOIN card_embedding_map AS map ON map.card_rowid = knn.card_rowid
      JOIN card_index ON card_index.rowid = map.card_rowid AND card_index.session_id = map.session_id AND card_index.id = map.card_id
      JOIN snapshots ON snapshots.session_id = card_index.session_id AND snapshots.id = card_index.id
      WHERE map.session_id = ? AND map.model = ?
      ORDER BY knn.distance ASC, card_index.id ASC
    `
    const statement = connection.prepare(sql)
    if (chunk) {
      return statement.all(encodeVector(vector), chunk.rowids.length, sessionId, embedding.model,
        BigInt(chunk.min), BigInt(chunk.max), sessionId, embedding.model)
    }
    const k = Number.isSafeInteger(limit) && limit > 0 ? Math.min(sqliteVecMaxK, limit) : sqliteVecMaxK
    return statement.all(encodeVector(vector), k, sessionId, embedding.model, sessionId, embedding.model)
  }
  async function semanticLookup(connection, sessionId, query, options = {}) {
    const autoRecall = options.autoRecall === true
    if (!embedding.enabled) return { status: 'disabled', reason: embedding.reason }
    if (disposed) return { status: 'unavailable', reason: 'context staging is closed', failure: true }
    if (options.signal?.aborted) return { status: 'unavailable', reason: 'embedding service timeout', failure: true }
    if (autoRecall) {
      if (!ensureVectorExtension(connection)) {
        return { status: 'unavailable', reason: vectorLoadError ?? 'sqlite-vec extension unavailable', failure: true }
      }
      const meta = readVectorMeta(connection)
      if (meta.model !== embedding.model || meta.dims === undefined) {
        return { status: 'unavailable', reason: 'embedding space changed; using full-text search', failure: true }
      }
      const table = connection.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'card_vectors'").get()
      if (!table) return { status: 'unavailable', reason: 'no indexed card vectors available', failure: true }
    } else if (!syncEmbeddingSpace(connection)) {
      return { status: 'unavailable', reason: vectorLoadError }
    }
    const deadline = options.deadline ?? (performance.now() + (options.timeoutMs ?? embedding.timeoutMs))
    const pending = [...cardEmbeddingJobs.values()]
      .filter(job => job.sessionId === sessionId && job.foreground).map(job => job.promise)
    if (pending.length) {
      let timer
      let onAbort
      try {
        const raced = [
          Promise.allSettled(pending),
          new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, deadline - performance.now())) }),
        ]
        if (options.signal) {
          raced.push(new Promise(resolve => {
            onAbort = resolve
            if (options.signal.aborted) resolve()
            else options.signal.addEventListener('abort', resolve, { once: true })
          }))
        }
        await Promise.race(raced)
      } finally {
        clearTimeout(timer)
        if (onAbort) options.signal?.removeEventListener('abort', onAbort)
      }
    }
    if (disposed) return { status: 'unavailable', reason: 'context staging is closed', failure: true }
    if (options.signal?.aborted) return { status: 'unavailable', reason: 'embedding service timeout', failure: true }
    const remaining = deadline - performance.now()
    if (remaining <= 0) return { status: 'unavailable', reason: 'embedding service timeout', failure: true }
    if (autoRecall) {
      // Read-only preflight: automatic recall must not embed a query when this
      // session/model has no vector rows to search.
      const mapped = connection.prepare(`SELECT 1 AS ok FROM card_embedding_map
        WHERE session_id = ? AND model = ? AND ${submittedOnly('card_embedding_map', 'card_id')} LIMIT 1`)
        .get(sessionId, embedding.model)
      if (!mapped) return { status: 'unavailable', reason: 'no indexed card vectors available' }
    }
    // Record the space this query is about to embed for, so a response arriving after a reset is discarded.
    const querySpace = { version: vectorSpaceVersion, meta: readVectorMeta(connection) }
    let vector
    try { vector = await fetchEmbedding(query, remaining, options.signal) } catch (error) {
      return { status: 'unavailable', reason: error.embeddingReason ?? 'embedding service unavailable', failure: true }
    }
    if (disposed) return { status: 'unavailable', reason: 'context staging is closed' }
    try {
      const currentMeta = readVectorMeta(connection)
      if (querySpace.version !== vectorSpaceVersion || currentMeta.model !== embedding.model ||
        currentMeta.model !== querySpace.meta.model || currentMeta.dims !== querySpace.meta.dims) {
        return { status: 'unavailable', reason: 'embedding space changed; using full-text search', ...(autoRecall ? { failure: true } : {}) }
      }
      const table = connection.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'card_vectors'").get()
      const stored = connection.prepare("SELECT value FROM vector_meta WHERE key = 'dims'").get()
      if (!autoRecall && table && stored && Number(stored.value) !== vector.length) {
        resetVectorSpace(connection, { dims: vector.length })
        triggerBackfill(connection, sessionId)
        return { status: 'unavailable', reason: 'embedding dimensions changed; rebuilding card vectors' }
      }
      if (autoRecall && stored && Number(stored.value) !== vector.length) {
        // Automatic recall is read-only: manual search or backfill owns rebuilding the vector space.
        return { status: 'unavailable', reason: 'embedding dimensions changed; rebuild required', failure: true }
      }
      if (!table || !stored) {
        return { status: 'unavailable', reason: 'no indexed card vectors available', ...(autoRecall ? { failure: true } : {}) }
      }
      let rows
      if (autoRecall) {
        const limit = Number.isSafeInteger(options.maxCandidates) && options.maxCandidates > 0
          ? Math.min(sqliteVecMaxK, options.maxCandidates) : recallVectorCandidateLimit(defaults)
        rows = semanticVectorRows(connection, sessionId, vector, undefined, limit, true)
      } else {
        rows = semanticVectorRows(connection, sessionId, vector)
      }
      if (!rows.length) return { status: 'unavailable', reason: 'no indexed card vectors available' }
      if (!autoRecall && rows.length === sqliteVecMaxK) {
        const rowids = connection.prepare('SELECT card_rowid FROM card_embedding_map WHERE session_id = ? AND model = ? ORDER BY card_rowid')
          .all(sessionId, embedding.model).map(row => Number(row.card_rowid))
        if (rowids.length > sqliteVecMaxK) {
          const merged = []
          for (let start = 0; start < rowids.length; start += sqliteVecMaxK) {
            const slice = rowids.slice(start, start + sqliteVecMaxK)
            merged.push(...semanticVectorRows(connection, sessionId, vector, { rowids: slice, min: slice[0], max: slice.at(-1) }))
          }
          rows = merged.sort((left, right) => left.semantic_distance - right.semantic_distance ||
            (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
        }
      }
      return { status: 'used', model: embedding.model, dimensions: vector.length, rows }
    } catch (error) {
      ctx.logger?.warn('Context staging vector query failed; using full-text search', error)
      return { status: 'unavailable', reason: 'vector search failed', ...(autoRecall ? { failure: true } : {}) }
    }
  }
  function deleteVectorRows(connection, filter, args) {
    let rowids = []
    try {
      rowids = connection.prepare(`SELECT card_rowid FROM card_embedding_map WHERE ${filter}`).all(...args).map(row => Number(row.card_rowid))
    } catch (error) {
      ctx.logger?.warn('Context staging card vector map cleanup failed', error)
    }
    if (rowids.length && ensureVectorExtension(connection)) {
      try {
        const remove = connection.prepare('DELETE FROM card_vectors WHERE rowid = ?')
        for (const rowid of rowids) remove.run(BigInt(rowid))
      } catch (error) {
        ctx.logger?.warn('Context staging card vector cleanup failed', error)
      }
    }
    try {
      connection.prepare(`DELETE FROM card_embedding_map WHERE ${filter}`).run(...args)
    } catch (error) {
      ctx.logger?.warn('Context staging card vector map cleanup failed', error)
    }
  }
  function fallbackIndexRows(connection, sessionId) {
    const rows = []
    for (const row of connection.prepare('SELECT rowid, id, source_seq, content, card, created_at FROM snapshots WHERE session_id = ? ORDER BY rowid').iterate(sessionId)) {
      try {
        const record = searchRecord(row.id, JSON.parse(row.content), row.card)
        rows.push({
          idx_rowid: Number(row.rowid), session_id: sessionId, id: row.id, created_at: row.created_at ?? null,
          kind: record.kind, source: record.source, source_seq: row.source_seq,
          task: record.task, title: record.title, conclusion: record.conclusion, carry: JSON.stringify(record.carry),
          search_text: record.searchText, tokens: searchTokens(record.searchText), refs: JSON.stringify(record.refs), corrects: record.corrects,
        })
      } catch (error) {
        ctx.logger?.warn('Context staging search scan could not read a saved card', error)
      }
    }
    return rows
  }
  function syncSearchIndex(connection, sessionId) {
    let clean = true
    // Only missing/orphan rows are fetched. A healthy index returns zero rows from these set-based checks.
    try {
      const orphans = connection.prepare(`
        SELECT ci.rowid AS rowid, ci.id AS id FROM card_index AS ci
        WHERE ci.session_id = ? AND NOT EXISTS (
          SELECT 1 FROM snapshots AS s WHERE s.session_id = ci.session_id AND s.id = ci.id
        )
      `).all(sessionId)
      for (const row of orphans) {
        cancelPendingEmbeddings(sessionId, row.id)
        deleteVectorRows(connection, 'card_rowid = ?', [Number(row.rowid)])
        try {
          connection.prepare('DELETE FROM card_fts WHERE rowid = ?').run(Number(row.rowid))
        } catch (error) {
          clean = false
          ctx.logger?.warn('Context staging full-text index cleanup failed', error)
        }
        connection.prepare('DELETE FROM card_index WHERE rowid = ?').run(Number(row.rowid))
      }
    } catch (error) {
      clean = false
      ctx.logger?.warn('Context staging orphan search index cleanup failed', error)
    }
    try {
      const missing = connection.prepare(`
        SELECT s.id AS id, s.source_seq AS source_seq, s.content AS content, s.card AS card, s.created_at AS created_at
        FROM snapshots AS s
        WHERE s.session_id = ? AND NOT EXISTS (
          SELECT 1 FROM card_index AS ci WHERE ci.session_id = s.session_id AND ci.id = s.id
        ) ORDER BY s.rowid
      `).all(sessionId)
      for (const row of missing) {
        try {
          indexRecord(connection, sessionId, row.id, row.source_seq, JSON.parse(row.content), row.card, row.created_at ?? null)
        } catch (error) {
          clean = false
          ctx.logger?.warn('Context staging search index rebuild failed', error)
        }
      }
    } catch (error) {
      clean = false
      ctx.logger?.warn('Context staging search index missing-row scan failed', error)
    }
    try {
      const repairs = connection.prepare(`
        SELECT ci.rowid AS rowid, ci.search_text AS search_text, ci.tokens AS tokens
        FROM card_index AS ci
        LEFT JOIN card_fts AS f ON f.rowid = ci.rowid
        WHERE ci.session_id = ? AND (f.rowid IS NULL OR f.tokens IS NOT ci.tokens OR (ci.tokens = '' AND ci.search_text != ''))
      `).all(sessionId)
      for (const row of repairs) {
        const rowid = Number(row.rowid)
        let tokens = row.tokens
        if (!tokens) {
          tokens = searchTokens(row.search_text)
          try {
            connection.prepare('UPDATE card_index SET tokens = ? WHERE rowid = ?').run(tokens, rowid)
          } catch (error) {
            clean = false
            ctx.logger?.warn('Context staging search index token update failed', error)
            continue
          }
        }
        try {
          connection.prepare('DELETE FROM card_fts WHERE rowid = ?').run(rowid)
          connection.prepare('INSERT INTO card_fts (rowid, tokens) VALUES (?, ?)').run(rowid, tokens)
        } catch (error) {
          clean = false
          ctx.logger?.warn('Context staging full-text index rebuild failed', error)
        }
      }
    } catch (error) {
      clean = false
      ctx.logger?.warn('Context staging full-text index repair scan failed', error)
    }
    if (clean) searchIndexSynced.add(sessionId)
    else searchIndexSynced.delete(sessionId)
    return clean
  }
  function deleteSearchRows(connection, sessionId, cardId) {
    const where = cardId === undefined ? 'session_id = ?' : 'session_id = ? AND id = ?'
    const args = cardId === undefined ? [sessionId] : [sessionId, cardId]
    cancelPendingEmbeddings(sessionId, cardId)
    const vectorWhere = cardId === undefined ? 'session_id = ?' : 'session_id = ? AND card_id = ?'
    const vectorArgs = cardId === undefined ? [sessionId] : [sessionId, cardId]
    deleteVectorRows(connection, vectorWhere, vectorArgs)
    try {
      connection.prepare(`DELETE FROM card_fts WHERE rowid IN (SELECT rowid FROM card_index WHERE ${where})`).run(...args)
    } catch (error) {
      // A missing or damaged full-text table must not prevent card cleanup.
      ctx.logger?.warn('Context staging full-text index cleanup failed', error)
    }
    try {
      connection.prepare(`DELETE FROM card_index WHERE ${where}`).run(...args)
    } catch (error) {
      ctx.logger?.warn('Context staging search index cleanup failed', error)
    }
    searchIndexSynced.delete(sessionId)
  }
  function pruneSearchReferences(connection, sessionId, cardId) {
    try {
      const rows = connection.prepare('SELECT rowid, refs, corrects FROM card_index WHERE session_id = ?').all(sessionId)
      const update = connection.prepare('UPDATE card_index SET refs = ?, corrects = ? WHERE rowid = ?')
      for (const row of rows) {
        let refs
        try { refs = JSON.parse(row.refs) } catch { continue }
        if (!Array.isArray(refs)) refs = []
        const nextRefs = refs.filter(ref => ref !== cardId)
        const nextCorrects = row.corrects === cardId ? null : row.corrects
        if (nextRefs.length !== refs.length || nextCorrects !== row.corrects) {
          update.run(JSON.stringify(nextRefs), nextCorrects, row.rowid)
        }
      }
    } catch (error) {
      ctx.logger?.warn('Context staging search references could not be updated', error)
    }
  }
  function db() {
    if (database) return database
    if (typeof snapshotPath !== 'string' || !isAbsolute(snapshotPath)) {
      throw new Error('Configure an absolute context staging snapshotPath')
    }
    mkdirSync(dirname(snapshotPath), { recursive: true, mode: 0o700 })
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
    const connection = new DatabaseSync(snapshotPath, { allowExtension: true })
    try {
      connection.function('staging_fold', { deterministic: true, directOnly: true }, value => String(value ?? '').normalize('NFKC').toLowerCase())
      connection.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS snapshots (
          session_id TEXT NOT NULL, id TEXT NOT NULL, source_seq INTEGER NOT NULL,
          content TEXT NOT NULL, card TEXT NOT NULL, created_at INTEGER,
          PRIMARY KEY (session_id, id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS corrections (
          session_id TEXT NOT NULL, card_id TEXT NOT NULL, correction_id TEXT NOT NULL,
          PRIMARY KEY (session_id, card_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS snapshot_bodies (
          session_id TEXT NOT NULL, sha256 TEXT NOT NULL, content TEXT NOT NULL,
          PRIMARY KEY (session_id, sha256)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS storage_policy (
          id INTEGER PRIMARY KEY CHECK (id = 1), overrides TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS storage_state (
          key TEXT PRIMARY KEY, value TEXT NOT NULL
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS storage_notices (
          id INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS session_meta (
          session_id TEXT PRIMARY KEY, last_used INTEGER NOT NULL DEFAULT 0, archived_at INTEGER
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS recent_answers (
          session_id TEXT NOT NULL, tool_group TEXT NOT NULL, pointer TEXT NOT NULL,
          PRIMARY KEY (session_id, tool_group)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS submissions (
          session_id TEXT NOT NULL, id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'unsubmitted', 'unknown')),
          preserve_evidence INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (session_id, id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS pending_submissions ON submissions (session_id) WHERE status = 'pending';
      `)
      if (!connection.prepare('PRAGMA table_info(snapshots)').all().some(column => column.name === 'created_at')) {
        // Legacy cards keep an unknown creation time instead of inheriting the upgrade time.
        connection.exec('ALTER TABLE snapshots ADD COLUMN created_at INTEGER')
      }
      if (!connection.prepare('PRAGMA table_info(submissions)').all().some(column => column.name === 'preserve_evidence')) {
        connection.exec('ALTER TABLE submissions ADD COLUMN preserve_evidence INTEGER NOT NULL DEFAULT 0')
      }
      try {
        ensureSearchSchema(connection)
      } catch (error) {
        ctx.logger?.warn('Context staging search schema unavailable', error)
      }
      initializeStorageUsage(connection)
      for (const [sessionId, archivedAt] of observedArchives) {
        connection.prepare(`
          INSERT INTO session_meta (session_id, last_used, archived_at) VALUES (?, 0, ?)
          ON CONFLICT (session_id) DO UPDATE SET archived_at = excluded.archived_at
        `).run(sessionId, archivedAt)
      }
    } catch (error) {
      connection.close()
      throw error
    }
    database = connection
    return connection
  }
  ctx.effect(() => () => {
    active = false
    disposed = true
    sessionStats.clear()
    for (const controller of activeEmbeddingRequests) controller.abort()
    cardEmbeddingQueue.length = 0
    for (const job of cardEmbeddingJobs.values()) job.resolve({ ok: false, reason: 'context staging is closed' })
    cardEmbeddingJobs.clear()
    sessions = new WeakMap()
    database?.close()
  })

  function observeSession(session, firstSeq) {
    let state = sessions.get(session)
    if (!state) {
      state = {
        candidates: new Set(), readSeq: -1, firstSeq, archivedAttempts: new Map(),
        pendingPhases: new Set(), pendingSources: new Map(), pendingTokens: 0, receipts: [],
      }
      sessions.set(session, state)
    }
    return state
  }

  function archiveId(state, seq, fingerprint) {
    const previous = state.archivedAttempts.get(seq)
    return previous?.fingerprint === fingerprint ? previous.id : `cs-${randomUUID()}`
  }

  function submissionGuard(session, state, signal, agent) {
    const userSeq = state?.userSeq
    return () => {
      if (!active) return 'Context staging is disabled; the staging session is no longer active'
      if (!state || sessions.get(session) !== state) {
        return 'Context staging session state was released; the staging session is no longer active'
      }
      if (signal?.aborted) return 'The staging submission was stopped'
      if (state.userSeq !== userSeq || agent?.inbox?.nextStep.length || agent?.inbox?.nextTurn.length) {
        return 'A user message arrived before submission'
      }
      if (state.nativeCompaction) return 'Native compaction is in progress'
    }
  }

  function checkBeforeAppend(session, check, seq, generation, matches) {
    return check() || (!Number.isSafeInteger(generation) || session.seq !== seq || session.surface.contentGeneration !== generation || !matches()
      ? 'The current request surface changed before submission' : undefined)
  }

  const isRunning = (agents, sessionId) => agents?.get?.(sessionId)?.status === 'running'

  function storageUsage(agents) {
    if (!database && (!snapshotPath || !existsSync(snapshotPath))) return { totalBytes: 0, sessions: [] }
    const rows = db().prepare(`
      SELECT session_id AS sessionId, card_bytes AS cardBytes, snapshot_bytes AS snapshotBytes,
        index_bytes AS indexBytes, vector_bytes AS vectorBytes
      FROM storage_usage ORDER BY card_bytes + snapshot_bytes + index_bytes + vector_bytes DESC, session_id
    `).all()
    const sessions = rows.map(row => ({ ...row, ...(isRunning(agents, row.sessionId) && { running: true }) }))
    return { totalBytes: sessions.reduce((total, row) => total + row.cardBytes + row.snapshotBytes + row.indexBytes + row.vectorBytes, 0), sessions }
  }

  function releaseSession(sessionId) {
    const session = ctx.sessions.get(sessionId)
    if (session) sessions.delete(session)
  }

  function retireActivity(sessionId) {
    const lastUsed = activity.get(sessionId)
    activity.delete(sessionId)
    if (lastUsed === undefined || (!database && (!snapshotPath || !existsSync(snapshotPath)))) return
    try {
      db().prepare('UPDATE session_meta SET last_used = max(last_used, ?) WHERE session_id = ?').run(lastUsed, sessionId)
    } catch (error) {
      ctx.logger?.warn('Context staging activity could not be saved', error)
    }
  }

  function agentsService() {
    try {
      const agents = ctx.get?.('agents')
      if (agents) return agents
    } catch {}
    try {
      return ctx.agents
    } catch {
      return undefined
    }
  }

  function readState(connection, key) {
    return connection.prepare('SELECT value FROM storage_state WHERE key = ?').get(key)?.value
  }

  function writeState(connection, key, value) {
    connection.prepare(`
      INSERT INTO storage_state (key, value) VALUES (?, ?)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value
    `).run(key, value)
  }

  function touchSessionMeta(connection, sessionId, lastUsed) {
    connection.prepare(`
      INSERT INTO session_meta (session_id, last_used) VALUES (?, ?)
      ON CONFLICT (session_id) DO UPDATE SET last_used = max(last_used, excluded.last_used)
    `).run(sessionId, lastUsed)
  }

  function storedPolicyOverrides(connection) {
    const row = connection.prepare('SELECT overrides FROM storage_policy WHERE id = 1').get()
    if (!row) return {}
    try {
      const parsed = JSON.parse(row.overrides)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch (error) {
      ctx.logger?.warn('Context staging stored storage policy could not be read', error)
    }
    return {}
  }

  function effectiveStoragePolicy(connection) {
    const overrides = storedPolicyOverrides(connection)
    return validateStoragePolicy({ ...clonePolicy(configDefaults), ...overrides })
  }

  function usageTotal(connection) {
    return connection.prepare('SELECT coalesce(sum(card_bytes + snapshot_bytes + index_bytes + vector_bytes), 0) AS total FROM storage_usage').get().total
  }

  function archivedOrder(connection) {
    try {
      const registry = ctx.get?.('workspaceRegistry')
      if (Array.isArray(registry?.archivedSessionIds)) return [...registry.archivedSessionIds]
    } catch (error) {
      ctx.logger?.warn('Context staging could not read the workspace archive list', error)
    }
    return connection.prepare('SELECT session_id AS sessionId FROM session_meta WHERE archived_at IS NOT NULL ORDER BY archived_at, session_id')
      .all().map(row => row.sessionId)
  }

  function nextArchiveTick() {
    archiveTicks = Math.max(Date.now(), archiveTicks + 1)
    return archiveTicks
  }

  function markArchived(sessionId) {
    const tick = nextArchiveTick()
    observedArchives.set(sessionId, tick)
    try {
      if (database || (snapshotPath && existsSync(snapshotPath))) {
        db().prepare(`
          INSERT INTO session_meta (session_id, last_used, archived_at) VALUES (?, 0, ?)
          ON CONFLICT (session_id) DO UPDATE SET archived_at = excluded.archived_at
        `).run(sessionId, tick)
      }
    } catch (error) {
      ctx.logger?.warn('Context staging archive metadata could not be saved', error)
    }
  }

  function unmarkArchived(sessionId) {
    observedArchives.delete(sessionId)
    try {
      if (database || (snapshotPath && existsSync(snapshotPath))) {
        db().prepare('UPDATE session_meta SET archived_at = NULL WHERE session_id = ?').run(sessionId)
      }
    } catch (error) {
      ctx.logger?.warn('Context staging archive metadata could not be cleared', error)
    }
  }

  function addStorageNotice(connection, time, kind, payload) {
    const result = connection.prepare('INSERT INTO storage_notices (time, kind, data) VALUES (?, ?, ?)')
      .run(time, kind, JSON.stringify(payload))
    return { id: Number(result.lastInsertRowid), kind, time, ...payload }
  }

  function readStorageNotices(connection) {
    return connection.prepare('SELECT id, time, kind, data FROM storage_notices ORDER BY id DESC LIMIT 50').all().reverse().map(row => ({
      id: row.id, kind: row.kind, time: row.time, ...JSON.parse(row.data),
    }))
  }

  function thresholdLevel(totalBytes, policy) {
    const ratio = totalBytes / policy.quotaBytes
    if (ratio >= policy.warningHighRatio) return 2
    if (ratio >= policy.warningLowRatio) return 1
    return 0
  }

  function storageStatus() {
    let connection
    if (database) connection = database
    else if (snapshotPath && existsSync(snapshotPath)) connection = db()
    const defaults = clonePolicy(configDefaults)
    if (!connection) {
      return {
        policy: defaults, defaults,
        usage: { totalBytes: 0, quotaBytes: defaults.quotaBytes, ratio: 0 },
        level: 0, warning: null, overQuota: false, reclaimDue: false, paused: false,
        notices: [], lastReclaim: null,
      }
    }
    const policy = effectiveStoragePolicy(connection)
    const totalBytes = usageTotal(connection)
    const ratio = totalBytes / policy.quotaBytes
    const level = thresholdLevel(totalBytes, policy)
    let lastReclaim = null
    const storedReclaim = readState(connection, 'lastReclaim')
    if (storedReclaim) {
      try { lastReclaim = JSON.parse(storedReclaim) } catch {}
    }
    return {
      policy, defaults,
      usage: { totalBytes, quotaBytes: policy.quotaBytes, ratio },
      level,
      warning: level === 2 ? 'warning-high' : level === 1 ? 'warning-low' : null,
      overQuota: totalBytes > policy.quotaBytes,
      reclaimDue: totalBytes >= policy.quotaBytes * policy.reclaimRatio,
      paused: readState(connection, 'paused') === '1',
      notices: readStorageNotices(connection),
      lastReclaim,
    }
  }

  function reclaimStage(connection, kind, { archived, archivedSet, targetBytes, lastUsed, total }) {
    const agents = agentsService()
    const rows = connection.prepare(`
      SELECT session_id AS sessionId, card_bytes AS cardBytes, snapshot_bytes AS snapshotBytes,
        index_bytes AS indexBytes, vector_bytes AS vectorBytes
      FROM storage_usage
    `).all()
    const byId = new Map(rows.map(row => [row.sessionId, row]))
    const actions = []
    let remaining = total
    const bytesOf = row => row ? row.cardBytes + row.snapshotBytes + row.indexBytes + row.vectorBytes : 0
    const released = (sessionId, freedBytes, beforeSession, afterSession) => {
      if (freedBytes > 0) actions.push({ kind, sessionId, freedBytes, beforeBytes: beforeSession, afterBytes: afterSession })
      remaining -= freedBytes
    }
    if (kind === 'archived-evidence' || kind === 'archived-cards') {
      for (const sessionId of archived) {
        if (remaining <= targetBytes) break
        const row = byId.get(sessionId)
        if (!row || bytesOf(row) <= 0) continue
        if (isRunning(agents, sessionId)) continue
        const before = bytesOf(row)
        if (kind === 'archived-evidence') {
          if (row.snapshotBytes <= 0) continue
          clearEvidence(connection, sessionId)
          connection.prepare('DELETE FROM snapshot_bodies WHERE session_id = ?').run(sessionId)
        } else {
          deleteSearchRows(connection, sessionId)
          connection.prepare('DELETE FROM recent_answers WHERE session_id = ?').run(sessionId)
          connection.prepare('DELETE FROM snapshots WHERE session_id = ?').run(sessionId)
          connection.prepare('DELETE FROM corrections WHERE session_id = ?').run(sessionId)
          connection.prepare('DELETE FROM submissions WHERE session_id = ?').run(sessionId)
          connection.prepare('DELETE FROM snapshot_bodies WHERE session_id = ?').run(sessionId)
          releaseSession(sessionId)
          activity.delete(sessionId)
        }
        const afterRow = connection.prepare(`
          SELECT card_bytes AS cardBytes, snapshot_bytes AS snapshotBytes, index_bytes AS indexBytes,
            vector_bytes AS vectorBytes FROM storage_usage WHERE session_id = ?
        `).get(sessionId)
        const after = bytesOf(afterRow)
        released(sessionId, before - after, before, after)
      }
    } else {
      const candidates = rows
        .filter(row => !archivedSet.has(row.sessionId) && row.snapshotBytes > 0 && !isRunning(agents, row.sessionId))
        .sort((a, b) => (lastUsed.get(a.sessionId) ?? 0) - (lastUsed.get(b.sessionId) ?? 0) || a.sessionId.localeCompare(b.sessionId))
      for (const row of candidates) {
        if (remaining <= targetBytes) break
        const current = connection.prepare(`
          SELECT card_bytes AS cardBytes, snapshot_bytes AS snapshotBytes, index_bytes AS indexBytes,
            vector_bytes AS vectorBytes FROM storage_usage WHERE session_id = ?
        `).get(row.sessionId)
        if (!current || current.snapshotBytes <= 0) continue
        const before = bytesOf(current)
        clearEvidence(connection, row.sessionId)
        connection.prepare('DELETE FROM snapshot_bodies WHERE session_id = ?').run(row.sessionId)
        const afterRow = connection.prepare(`
          SELECT card_bytes AS cardBytes, snapshot_bytes AS snapshotBytes, index_bytes AS indexBytes,
            vector_bytes AS vectorBytes FROM storage_usage WHERE session_id = ?
        `).get(row.sessionId)
        const after = bytesOf(afterRow)
        released(row.sessionId, before - after, before, after)
      }
    }
    return { total: remaining, actions }
  }
  function checkStorage({ reclaim = true } = {}) {
    if (!active || checkingStorage) return
    if (!database && (!snapshotPath || !existsSync(snapshotPath))) return
    const connection = db()
    checkingStorage = true
    try {
      connection.exec('BEGIN IMMEDIATE')
      try {
        const policy = effectiveStoragePolicy(connection)
        let total = usageTotal(connection)
        const now = Date.now()
        const previousLevel = Number(readState(connection, 'alertLevel') ?? 0) || 0
        let level = thresholdLevel(total, policy)
        if (level > previousLevel) {
          for (let crossed = previousLevel + 1; crossed <= level; crossed++) {
            addStorageNotice(connection, now, crossed === 1 ? 'warning-low' : 'warning-high', {
              totalBytes: total, quotaBytes: policy.quotaBytes, ratio: total / policy.quotaBytes,
            })
          }
        }
        let reclaimReport = null
        if (reclaim && total >= policy.quotaBytes * policy.reclaimRatio) {
          const beforeBytes = total
          const targetBytes = policy.quotaBytes * policy.reclaimTargetRatio
          const archived = archivedOrder(connection)
          const archivedSet = new Set(archived)
          const lastUsed = new Map(connection.prepare(`
            SELECT usage.session_id AS sessionId, coalesce(meta.last_used, 0) AS lastUsed
            FROM storage_usage AS usage LEFT JOIN session_meta AS meta USING (session_id)
          `).all().map(row => [row.sessionId, Math.max(row.lastUsed, activity.get(row.sessionId) ?? 0)]))
          const actions = []
          for (const stage of policy.stages) {
            if (!stage.enabled || total <= targetBytes) continue
            const result = reclaimStage(connection, stage.kind, {
              archived, archivedSet, targetBytes, lastUsed, total,
            })
            total = result.total
            actions.push(...result.actions)
          }
          reclaimReport = {
            time: now, beforeBytes, afterBytes: total, freedBytes: Math.max(0, beforeBytes - total),
            quotaBytes: policy.quotaBytes, targetBytes, reachedTarget: total <= targetBytes, actions,
          }
          const active = readState(connection, 'reclaimActive') === '1'
          if (reclaimReport.freedBytes > 0 || !active) {
            addStorageNotice(connection, now, 'reclaim', reclaimReport)
          }
          writeState(connection, 'reclaimActive', '1')
          writeState(connection, 'lastReclaim', JSON.stringify(reclaimReport))
        } else {
          writeState(connection, 'reclaimActive', '0')
        }
        const wasPaused = readState(connection, 'paused') === '1'
        const paused = total > policy.quotaBytes
        if (paused && !wasPaused) {
          addStorageNotice(connection, now, 'paused', {
            totalBytes: total, quotaBytes: policy.quotaBytes, ratio: total / policy.quotaBytes,
          })
        } else if (!paused && wasPaused) {
          addStorageNotice(connection, now, 'resumed', {
            totalBytes: total, quotaBytes: policy.quotaBytes, ratio: total / policy.quotaBytes,
          })
        }
        writeState(connection, 'paused', paused ? '1' : '0')
        const finalLevel = thresholdLevel(total, policy)
        writeState(connection, 'alertLevel', String(finalLevel))
        connection.exec('COMMIT')
        return { totalBytes: total, policy, reclaim: reclaimReport }
      } catch (error) {
        connection.exec('ROLLBACK')
        throw error
      }
    } finally {
      checkingStorage = false
    }
  }

  function runStorageCheck(options) {
    if (!active) return
    try {
      return checkStorage(options)
    } catch (error) {
      ctx.logger?.warn('Context staging quota check failed', error)
    }
  }

  const PAUSED_REASON = 'Context staging is paused: plugin storage exceeds its soft limit and no more eligible plugin data can be released. Existing cards remain readable and the host continues normally. Increase the storage limit or release plugin data to resume.'

  function isCompressionPaused() {
    if (!database && (!snapshotPath || !existsSync(snapshotPath))) return false
    try {
      let connection = db()
      const stored = readState(connection, 'paused') === '1'
      const total = usageTotal(connection)
      const policy = effectiveStoragePolicy(connection)
      const overQuota = total > policy.quotaBytes
      if (stored === overQuota) return stored
      // Reconcile a crash between the write and its check, or a changed default quota.
      runStorageCheck()
      connection = db()
      return readState(connection, 'paused') === '1' ||
        usageTotal(connection) > effectiveStoragePolicy(connection).quotaBytes
    } catch (error) {
      // Let the normal write path report storage failures.
      ctx.logger?.warn('Context staging pause check failed', error)
      return false
    }
  }

  function clearEvidence(connection, sessionId) {
    connection.prepare('DELETE FROM recent_answers WHERE session_id = ?').run(sessionId)
    const updates = []
    for (const row of connection.prepare('SELECT rowid, id, source_seq, content, card, created_at FROM snapshots WHERE session_id = ?').iterate(sessionId)) {
      // Inline snapshots from older versions and hash references share the
      // same missing-evidence marker. A future matching hash cannot revive it.
      let released = false
      const content = mapStoredEvidence(JSON.parse(row.content), body => {
        if (!Array.isArray(body) && !body?.snapshotHash) return body
        released = true
        return { released: true }
      })
      if (released) updates.push({ ...row, content: JSON.stringify(content) })
    }
    const remove = connection.prepare('DELETE FROM snapshots WHERE rowid = ?')
    const insert = connection.prepare('INSERT INTO snapshots (rowid, session_id, id, source_seq, content, card, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    for (const row of updates) {
      // Use the existing metering triggers and retain insertion order.
      remove.run(row.rowid)
      insert.run(row.rowid, sessionId, row.id, row.source_seq, row.content, row.card, row.created_at)
    }
    // Retire released retries without retaining their payload or blocking independent phases.
    const state = sessions.get(ctx.sessions.get(sessionId))
    if (state?.pendingPhases.size && updates.length) {
      const releasedIds = new Set(updates.map(row => row.id))
      for (const phase of state.pendingPhases) {
        if (!releasedIds.has(phase.id)) continue
        removePhase(state, phase)
        for (const { seq } of phase.saved) state.pendingSources.set(seq, null)
      }
    }
  }

  function deleteCard(connection, sessionId, cardId, { pruneReferences = true } = {}) {
    const row = connection.prepare('DELETE FROM snapshots WHERE session_id = ? AND id = ? RETURNING content').get(sessionId, cardId)
    if (!row) return false
    deleteSearchRows(connection, sessionId, cardId)
    connection.prepare('DELETE FROM corrections WHERE session_id = ? AND (card_id = ? OR correction_id = ?)').run(sessionId, cardId, cardId)
    if (pruneReferences) pruneSearchReferences(connection, sessionId, cardId)
    connection.prepare('DELETE FROM submissions WHERE session_id = ? AND id = ?').run(sessionId, cardId)
    const saved = JSON.parse(row.content)
    const evidence = Array.isArray(saved.entries) ? saved.entries.map(entry => entry.content) : [saved.output]
    const hashes = evidence
      .map(content => content?.snapshotHash).filter(Boolean)
    if (!hashes.length) return true
    connection.prepare(`
      WITH retained(hash) AS (
        SELECT json_extract(content, '$.output.snapshotHash') FROM snapshots WHERE session_id = :sessionId
        UNION ALL
        SELECT json_extract(entry.value, '$.content.snapshotHash')
        FROM snapshots AS card, json_each(card.content, '$.entries') AS entry
        WHERE card.session_id = :sessionId
      )
      DELETE FROM snapshot_bodies WHERE session_id = :sessionId
        AND sha256 IN (SELECT value FROM json_each(:hashes))
        AND sha256 NOT IN (SELECT hash FROM retained WHERE hash IS NOT NULL)
    `).run({ sessionId, hashes: JSON.stringify(hashes) })
    return true
  }

  function deleteStorage(sessionId, scope, cardId) {
    if (!database && (!snapshotPath || !existsSync(snapshotPath))) return scope !== 'card'
    const connection = db()
    connection.exec('BEGIN IMMEDIATE')
    let deleted = true
    try {
      if (scope === 'card') deleted = deleteCard(connection, sessionId, cardId)
      else {
        if (scope === 'evidence') clearEvidence(connection, sessionId)
        else {
          deleteSearchRows(connection, sessionId)
          connection.prepare('DELETE FROM recent_answers WHERE session_id = ?').run(sessionId)
          connection.prepare('DELETE FROM snapshots WHERE session_id = ?').run(sessionId)
          connection.prepare('DELETE FROM corrections WHERE session_id = ?').run(sessionId)
          connection.prepare('DELETE FROM submissions WHERE session_id = ?').run(sessionId)
          try { connection.prepare('DELETE FROM recall_health WHERE session_id = ?').run(sessionId) } catch (error) {
            ctx.logger?.warn('Context staging recall health cleanup failed', error)
          }
          connection.prepare('DELETE FROM session_meta WHERE session_id = ?').run(sessionId)
        }
        connection.prepare('DELETE FROM snapshot_bodies WHERE session_id = ?').run(sessionId)
      }
      connection.exec('COMMIT')
    } catch (error) {
      connection.exec('ROLLBACK')
      throw error
    }
    // Cancel in-flight staging state for deleted cards or sessions so a late
    // retry cannot recreate cleaned records. Releasing display evidence only
    // marks persisted records, which a retry must preserve as released.
    if (scope !== 'evidence') releaseSession(sessionId)
    if (scope === 'session') {
      activity.delete(sessionId)
      observedArchives.delete(sessionId)
    }
    return deleted
  }

  ctx.on('session/created', session => {
    const recovery = recover(session)
    recoveries.set(session, recovery)
    return recovery
  })
  ctx.on('session/disposed', session => {
    sessions.delete(session)
    if (getSessionStats(session)) clearSessionStats(session.id)
    retireActivity(session.id)
  })
  ctx.on('workspace/session-archived', ({ sessionId }) => {
    releaseSession(sessionId)
    clearSessionStats(sessionId)
    retireActivity(sessionId)
    markArchived(sessionId)
  })
  ctx.on('workspace/session-unarchiving', ({ sessionId }) => { unmarkArchived(sessionId) })

  async function readStorageSettingsBody(req) {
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

  // The Session Store only knows live Sessions, and disposal also fires for normal closes.
  function knownSession(sessionId, agents) {
    return ctx.sessions.get(sessionId) || isRunning(agents, sessionId) ||
      ctx.get?.('workspaceRegistry')?.archivedSessionIds?.includes(sessionId) || observedArchives.has(sessionId)
  }

  async function orphanStatus(sessionId, agents) {
    try {
      if (knownSession(sessionId, agents)) return 'present'
      const persistence = ctx.get?.('sessionPersistence')
      if (typeof persistence?.stat !== 'function') return 'unknown'
      const stored = await persistence.stat(sessionId)
      if (stored !== undefined || knownSession(sessionId, agents)) return 'present'
      // JSONL stat also returns undefined for malformed headers. Check artifact existence
      // via the public backend API, without opening or migrating a host log.
      if (typeof persistence.hasStoredJsonl !== 'function') return 'unknown'
      const exists = await persistence.hasStoredJsonl(sessionId)
      if (exists === true || knownSession(sessionId, agents)) return 'present'
      if (exists !== false) return 'unknown'
      return await persistence.stat(sessionId) === undefined && !knownSession(sessionId, agents) ? 'orphan' : 'present'
    } catch (error) {
      ctx.logger?.warn('Context staging could not verify the stored session', error)
      return 'unknown'
    }
  }

  function settingsView(canSave) {
    const registry = ctx.get?.('workspaceRegistry')
    const workspaces = new Map((registry?.list?.() ?? []).map(({ path, title }) => [path, { path, title, overrides: {} }]))
    for (const [path, overrides] of Object.entries(config.workspaceOverrides ?? {})) {
      workspaces.set(path, { path, title: workspaces.get(path)?.title ?? path, overrides })
    }
    const global = Object.fromEntries(Object.entries({ ...defaults, ...embeddingDefaults }).map(([key, value]) => [key, config[key] ?? value]))
    if (!resolveEmbeddingConfig({ embeddingBaseUrl: global.embeddingBaseUrl, embeddingModel: 'validate' }).enabled) {
      global.embeddingBaseUrl = ''
    }
    return { global, workspaces: [...workspaces.values()], canSave, toolSet }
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
    resolveBackfillConfig(next)
    resolveEmbeddingConfig(next)
    if (Object.hasOwn(values, 'embeddingBaseUrl') && values.embeddingBaseUrl.trim()) {
      // Check a newly entered address even when the model field is still empty.
      const candidate = resolveEmbeddingConfig({ embeddingBaseUrl: values.embeddingBaseUrl, embeddingModel: 'validate' })
      if (!candidate.enabled) throw new Error(candidate.reason)
    }
    return next
  }

  ctx.inject(['webServer', 'agents'], child => {
    child.effect(() => child.webServer.register({
      kind: 'exact', path: '/api/context-staging/settings', auth: 'required',
      async handler(req, res) {
        const reply = (status, body) => {
          res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(body))
        }
        const editor = ctx.get?.('configEditor')
        const entry = ctx.fiber?.entry
        const canSave = Boolean(entry && typeof editor?.edit === 'function')
        if (req.method === 'GET') return reply(200, settingsView(canSave))
        if (req.method !== 'PUT') return reply(405, { error: 'method' })
        if (!canSave) return reply(503, { error: 'settings-unavailable' })
        let patch
        try {
          patch = await readStorageSettingsBody(req)
          const { workspace, values } = patch
          if (Object.keys(patch).some(key => key !== 'values' && key !== 'workspace') ||
            !values || typeof values !== 'object' || Array.isArray(values) || !Object.keys(values).length ||
            (workspace !== undefined && (typeof workspace !== 'string' || !isAbsolute(workspace)))) {
            return reply(400, { error: 'settings-invalid' })
          }
          for (const [key, value] of Object.entries(values)) {
            const defaultValue = Object.hasOwn(defaults, key) ? defaults[key] :
              workspace === undefined && Object.hasOwn(embeddingDefaults, key) ? embeddingDefaults[key] : undefined
            if (defaultValue === undefined || (typeof value !== typeof defaultValue && !(workspace !== undefined && value === null))) {
              return reply(400, { error: 'settings-invalid' })
            }
          }
          updateSettings(config, patch)
        } catch (error) {
          return reply(400, { error: 'settings-invalid' })
        }
        try {
          await editor.edit(entry, current => updateSettings(current, patch))
          return reply(200, { saved: true })
        } catch (error) {
          ctx.logger?.warn('Context staging settings could not be saved', error)
          return reply(409, { error: 'settings-rejected' })
        }
      },
    }))
    child.effect(() => child.webServer.register({
      kind: 'exact', path: '/api/context-staging/storage', auth: 'required',
      async handler(req, res) {
        const reply = (status, body) => {
          res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(body))
        }
        try {
          const params = new URL(req.url, 'http://localhost').searchParams
          if (req.method === 'DELETE') {
            const ids = params.getAll('sessionId')
            const cards = params.getAll('cardId')
            const scope = params.get('scope') ?? 'session'
            if (ids.length !== 1 || !ids[0] || params.getAll('scope').length > 1 ||
              !['session', 'evidence', 'card', 'orphan'].includes(scope) || req.headers['x-context-staging-confirm'] !== `delete-${scope}` ||
              (scope === 'card' ? cards.length !== 1 || !cards[0] : cards.length !== 0)) {
              return reply(400, { error: 'confirmation' })
            }
            if (isRunning(child.agents, ids[0])) return reply(409, { error: 'running' })
            if (scope === 'orphan' && (await orphanStatus(ids[0], child.agents) !== 'orphan' || !active || knownSession(ids[0], child.agents))) {
              return reply(409, { error: 'orphan-status-changed' })
            }
            if (!deleteStorage(ids[0], scope === 'orphan' ? 'session' : scope, cards[0])) return reply(404, { error: 'card' })
            if (scope === 'orphan') runStorageCheck({ reclaim: false })
            else runStorageCheck()
          } else if (req.method !== 'GET') return reply(405, { error: 'method' })
          else if (params.get('check') === 'orphaned') {
            const orphans = []
            let unknown = 0
            for (const { sessionId } of storageUsage(child.agents).sessions) {
              if (!active) return reply(503, { error: 'unavailable' })
              const status = await orphanStatus(sessionId, child.agents)
              if (status === 'orphan') orphans.push(sessionId)
              if (status === 'unknown') unknown++
            }
            return reply(200, { orphans, unknown })
          }
          return reply(200, storageUsage(child.agents))
        } catch (error) {
          ctx.logger?.warn('Context staging storage request failed', error)
          return reply(500, { error: 'storage' })
        }
      },
    }))
    child.effect(() => child.webServer.register({
      kind: 'exact', path: '/api/context-staging/storage/quota', auth: 'required',
      async handler(req, res) {
        const reply = (status, body) => {
          res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(body))
        }
        try {
          if (req.method === 'GET') return reply(200, storageStatus())
          if (req.method !== 'PUT') return reply(405, { error: 'method' })
          let body
          try {
            body = await readStorageSettingsBody(req)
          } catch (error) {
            return reply(400, { error: 'policy' })
          }
          let connection
          try {
            connection = db()
            if (body.reset === true) {
              if (Object.keys(body).length !== 1) return reply(400, { error: 'policy' })
              connection.prepare('DELETE FROM storage_policy WHERE id = 1').run()
            } else {
              const keys = Object.keys(body)
              if (!keys.length || keys.some(key => !POLICY_KEYS.includes(key))) return reply(400, { error: 'policy' })
              const next = { ...storedPolicyOverrides(connection), ...body }
              validateStoragePolicy({ ...clonePolicy(configDefaults), ...next })
              connection.prepare(`
                INSERT INTO storage_policy (id, overrides) VALUES (1, ?)
                ON CONFLICT (id) DO UPDATE SET overrides = excluded.overrides
              `).run(JSON.stringify(next))
            }
          } catch (error) {
            if (error?.code === 'INVALID_STORAGE_POLICY') return reply(400, { error: 'policy' })
            throw error
          }
          try { checkStorage() } catch (error) {
            ctx.logger?.warn('Context staging quota check after settings change failed', error)
          }
          return reply(200, storageStatus())
        } catch (error) {
          ctx.logger?.warn('Context staging quota request failed', error)
          return reply(500, { error: 'quota' })
        }
      },
    }))
  })

  function listCards(sessionId, { kind, task, tokens = [], ids } = {}) {
    if (typeof sessionId !== 'string' || !sessionId) return []
    if (!database && (!snapshotPath || !existsSync(snapshotPath))) return []
    const connection = db()
    const select = `SELECT s.id, s.source_seq, s.content, s.card, p.status
      FROM snapshots s LEFT JOIN submissions p ON p.session_id = s.session_id AND p.id = s.id`
    const sessionWhere = `WHERE s.session_id = ?`
    let rows
    if (ids) {
      rows = connection.prepare(`${select} ${sessionWhere} AND s.id IN (SELECT value FROM json_each(?))`)
        .all(sessionId, JSON.stringify(ids))
    } else if (kind || task !== undefined || tokens.length) {
      // Panel queries preserve substring and child-ID matches. Use the same indexed
      // text as search, plus the display title. Never repair indexes during browsing.
      const conditions = []
      const params = [sessionId]
      if (kind) {
        conditions.push(kind === 'output' ? "i.kind IN ('stage', 'correction')" : 'i.kind = ?')
        if (kind !== 'output') params.push(kind)
      }
      if (task !== undefined) { conditions.push('i.task = ?'); params.push(task) }
      if (tokens.length) {
        conditions.push(`NOT EXISTS (SELECT 1 FROM json_each(?) q
          WHERE instr(i.search_text, q.value) = 0 AND instr(i.id, q.value) = 0
            AND instr(i.refs, q.value) = 0 AND instr(CASE WHEN i.kind IN ('stage','correction') THEN 'output' ELSE i.kind END, q.value) = 0
            AND instr(staging_fold(json_extract(s.content, '$.title')), q.value) = 0)`)
        params.push(JSON.stringify(tokens.map(token => token.normalize('NFKC').toLowerCase())))
      }
      try {
        rows = connection.prepare(`${select} LEFT JOIN card_index i ON i.session_id = s.session_id AND i.id = s.id
          ${sessionWhere} AND (i.id IS NULL OR (${conditions.join(' AND ')})) ORDER BY s.rowid`).all(...params)
      } catch (error) {
        ctx.logger?.warn('Sidebar metadata lookup failed; using saved cards', error)
      }
    }
    rows ??= connection.prepare(`${select} ${sessionWhere} ORDER BY s.rowid`).all(sessionId)
    const records = new Map()
    function remember(row) {
      let saved
      try { saved = JSON.parse(row.content) } catch { return }
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return
      const record = { row, saved }
      records.set(row.id, record)
      return record
    }
    for (const row of rows) remember(row)
    const selected = [...records.keys()]
    let childLookup
    function loadChild(id) {
      childLookup ??= connection.prepare(`${select} ${sessionWhere} AND s.id = ?`)
      const row = childLookup.get(sessionId, id)
      if (row) return remember(row)
    }
    const evidenceCache = new Map()
    function evidence(id, stack = new Set()) {
      if (evidenceCache.has(id)) return evidenceCache.get(id)
      const record = records.get(id) ?? loadChild(id)
      if (!record || stack.has(id)) return { entries: [], ranges: [] }
      stack.add(id)
      const { row, saved } = record
      let entries = Array.isArray(saved.entries)
        ? saved.entries.filter(entry => entry && Number.isSafeInteger(entry.seq))
          .map(entry => ({ seq: entry.seq, type: typeof entry.type === 'string' ? entry.type : 'unknown' }))
        : null
      let ranges = Array.isArray(saved.ranges)
        ? saved.ranges.filter(range => range && Number.isSafeInteger(range.startSeq) && Number.isSafeInteger(range.endSeq) && range.endSeq >= range.startSeq)
          .map(range => ({ startSeq: range.startSeq, endSeq: range.endSeq }))
        : null
      const children = Array.isArray(saved.children) ? saved.children.filter(child => typeof child === 'string') : []
      if (children.length && (!entries || !ranges)) {
        const childEvidence = children.map(child => evidence(child, stack))
        entries ??= childEvidence.flatMap(item => item.entries)
        ranges ??= childEvidence.flatMap(item => item.ranges)
      }
      if (!entries) entries = [{ seq: row.source_seq, type: 'tool/result' }]
      if (!ranges) {
        const seqs = entries.map(entry => entry.seq)
        ranges = seqs.length
          ? [{ startSeq: Math.min(...seqs), endSeq: Math.max(...seqs) }]
          : [{ startSeq: row.source_seq, endSeq: row.source_seq }]
      }
      entries.sort((a, b) => a.seq - b.seq)
      entries = entries.filter((entry, index) => index === 0 || entry.seq !== entries[index - 1].seq)
      ranges.sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq)
      const result = { entries, ranges }
      stack.delete(id)
      evidenceCache.set(id, result)
      return result
    }
    const cards = []
    for (const id of selected) {
      const { row, saved } = records.get(id)
      const children = Array.isArray(saved.children) ? saved.children.filter(child => typeof child === 'string') : []
      const kind = saved.kind === 'parent' || saved.kind === 'phase' || saved.kind === 'output'
        ? saved.kind : children.length ? 'parent' : Array.isArray(saved.entries) ? 'phase' : 'output'
      const { entries, ranges } = evidence(id)
      const rawBenefit = saved.benefit
      const benefit = rawBenefit && [rawBenefit.before, rawBenefit.after, rawBenefit.saved].every(Number.isFinite)
        ? {
          before: rawBenefit.before, after: rawBenefit.after, saved: rawBenefit.saved,
          ratio: Number.isFinite(rawBenefit.ratio) ? rawBenefit.ratio
            : rawBenefit.before > 0 ? rawBenefit.saved / rawBenefit.before : null,
        } : null
      const carry = Array.isArray(saved.carry) ? saved.carry.filter(fact => typeof fact === 'string') : []
      cards.push({
        id, kind,
        status: row.status ?? 'committed',
        title: typeof saved.title === 'string' && saved.title.trim() ? saved.title.trim()
          : typeof saved.task === 'string' && saved.task.trim() ? saved.task.trim() : null,
        task: typeof saved.task === 'string' && saved.task ? saved.task : null,
        conclusion: typeof saved.conclusion === 'string' ? saved.conclusion : legacyCardText(row.card, id),
        carry, children, childCount: children.length,
        ranges, entries,
        positions: Array.isArray(saved.positions) ? saved.positions.filter(Number.isSafeInteger) : [],
        benefit,
      })
    }
    cards.sort((a, b) => (a.ranges[0]?.startSeq ?? 0) - (b.ranges[0]?.startSeq ?? 0) || a.id.localeCompare(b.id))
    return cards
  }

  const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null
  const statsMetric = () => ({ count: 0, sum: 0, peak: null })
  const statsEffect = () => ({ count: 0, estimatedTokens: 0, measured: 0 })

  function clearSessionStats(sessionId) {
    sessionStats.delete(sessionId)
  }

  function getSessionStats(session) {
    const stats = sessionStats.get(session.id)
    return stats?.owner.deref() === session ? stats : undefined
  }

  function modelInputUsage(data) {
    let usage = data.usage
    if (!usage && Array.isArray(data.stream)) {
      // Usage remains a raw record in the public compact stream format.
      for (let i = data.stream.length - 1; i >= 0; i--) {
        const record = data.stream[i]
        if (record?.type === 'chunk' && record.chunk?.type === 'usage') {
          usage = record.chunk.usage
          break
        }
      }
    }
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

  function recordNestedReadback(session, message) {
    const stats = getSessionStats(session)
    if (stats) recordStatsEffect(stats.readbackAdded, statsMessageTokens(message))
  }

  function observeStagingReplacement(session, event, stats, prune) {
    const { data, type, surfaceOp } = event
    const message = type === 'tool/result' ? data.message : data
    const text = message?.content?.length === 1 && isText(message.content[0]) ? message.content[0].text : ''
    const paired = prune?.seq === event.seq - 1 && prune.startSeq === surfaceOp.startSeq && prune.endSeq === surfaceOp.endSeq
    if (type === 'tool/result' && paired && message.source?.callId && /^\[Evidence read: cs-[a-f0-9-]+\. Original omitted\.\]$/.test(text)) {
      const after = statsMessageTokens(message)
      recordStatsEffect(stats.readback, prune.tokens !== null && after !== null ? prune.tokens - after : null)
      return
    }
    if (type === 'user/message' && message?.source?.kind === 'context-staging' && message.id?.startsWith('cs-receipt-')) {
      if (!paired) return
      const effect = text.startsWith('Evidence read: ') ? stats.readback : stats.management
      const after = statsMessageTokens(message)
      recordStatsEffect(effect, prune.tokens !== null && after !== null ? prune.tokens - after : null)
      return
    }
    const id = /\[\.\.\. omitted; context_staging_read (cs-[a-f0-9-]+) \d+\/\d+\]$/.exec(text)?.[1] ??
      /^Context staging card (cs-[a-f0-9-]+)\n/.exec(text)?.[1]
    if (!id || !database) return
    const row = database.prepare('SELECT card, content FROM snapshots WHERE session_id = ? AND id = ?').get(session.id, id)
    if (!row) return
    const saved = JSON.parse(row.content)
    // Position and exact payload bind this event to the plugin’s save. Parents
    // can replace existing cards without emitting a separate prune marker.
    if (!saved.positions?.length || !matchesCard(event, message, id, saved, row.card, saved.positions.length - 1)) return
    if (type === 'tool/result' && (!message.source?.callId || (!paired && saved.kind !== 'parent'))) return
    if (type === 'user/message' && message.source?.kind !== 'context-staging') return
    recordStatsEffect(stats.compression, saved.benefit?.saved)
  }

  function observeSessionStats(session, event) {
    if (!active || ctx.sessions.get?.(session.id) !== session || observedArchives.has(session.id)) return
    const { seq, type, data, surfaceOp } = event
    if (!Number.isSafeInteger(seq) || !data) return
    const request = type === 'assistant/attempt' || (type === 'assistant/message' && surfaceOp === 'append')
    const pruning = type === 'compaction/prune'
    const replacement = surfaceOp?.op === 'replace' && (type === 'user/message' || type === 'tool/result')
    const recall = type === 'user/message' && surfaceOp === 'append' && data.source?.kind === 'context-staging' &&
      data.id?.startsWith('cs-recall-') && data.source.recall
    let stats = getSessionStats(session)
    const readCall = type === 'tool/call' && data.name === 'context_staging_read' && typeof data.callId === 'string'
    const resultCallId = type === 'tool/result' && surfaceOp === 'append' && data.message?.source?.callId
    const readCallEvent = resultCallId && stats?.readCalls.get(resultCallId)
    if (!request && !pruning && !replacement && !recall && !readCall && !readCallEvent) return
    if (stats && seq <= stats.lastSeq) return
    if (!stats) {
      stats = { owner: new WeakRef(session), requests: 0, attempts: 0, metrics: {}, trend: [], readCalls: new Map(),
        compression: statsEffect(), management: statsEffect(), readback: statsEffect(),
        readbackAdded: statsEffect(), recall: statsEffect() }
    }
    sessionStats.delete(session.id)
    sessionStats.set(session.id, stats)
    if (sessionStats.size > 128) sessionStats.delete(sessionStats.keys().next().value)
    stats.lastSeq = seq
    const prune = stats.prune
    stats.prune = undefined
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
    } else if (pruning) {
      stats.prune = { seq, startSeq: data.shadowedRange?.start, endSeq: data.shadowedRange?.end,
        tokens: tokenCount(data.shadowedTokenCount) }
    } else if (recall) {
      recordStatsEffect(stats.recall, tokenCount(recall.usedTokens))
    } else if (readCall) {
      stats.readCalls.set(data.callId, { turn: data.turn, step: data.step })
      if (stats.readCalls.size > 32) stats.readCalls.delete(stats.readCalls.keys().next().value)
    } else if (readCallEvent) {
      stats.readCalls.delete(resultCallId)
      if (!data.error && !data.message.isError && data.turn === readCallEvent.turn && data.step === readCallEvent.step) {
        recordStatsEffect(stats.readbackAdded, statsMessageTokens(data.message))
      }
    } else {
      // Measurement must never interfere with a committed Session event.
      try { observeStagingReplacement(session, event, stats, prune) } catch { /* Missing or unavailable estimate. */ }
    }
  }

  ctx.inject(['webServer'], child => child.effect(() => child.webServer.register({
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
      const record = session && getSessionStats(session)
      if (!record) return reply(200, { stats: null })
      const { requests, attempts, metrics, trend, compression, management, readback, readbackAdded, recall } = record
      const pendingTokens = sessions.get(session)?.pendingTokens ?? 0
      return reply(200, { stats: { requests, attempts, pendingTokens, metrics, trend, compression, management, readback, readbackAdded, recall } })
    },
  })))

  ctx.inject(['webServer'], child => child.effect(() => child.webServer.register({
    kind: 'exact', path: '/api/context-staging/cards', auth: 'required',
    handler(req, res) {
      const reply = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(body))
      }
      if (req.method !== 'GET') return reply(405, { error: 'method' })
      try {
        const params = new URL(req.url, 'http://localhost').searchParams
        const ids = params.getAll('sessionId')
        if (ids.length !== 1 || !ids[0]) return reply(400, { error: 'session' })
        const kinds = params.getAll('kind')
        if (kinds.length > 1) return reply(400, { error: 'kind' })
        const kind = kinds[0]
        if (kind !== undefined && !['output', 'phase', 'parent'].includes(kind)) return reply(400, { error: 'kind' })
        const taskValues = params.getAll('task')
        if (taskValues.length > 1) return reply(400, { error: 'task' })
        const task = taskValues[0]
        const query = (params.get('q') ?? '').trim().toLowerCase()
        const tokens = query ? query.split(/\s+/).filter(Boolean) : []
        let cards = listCards(ids[0], { kind, task, tokens })
        if (kind) cards = cards.filter(card => card.kind === kind)
        if (task !== undefined) cards = cards.filter(card => card.task === task)
        if (tokens.length) {
          cards = cards.filter(card => {
            const haystack = [card.id, card.kind, card.title ?? '', card.task ?? '', card.conclusion, ...card.carry, ...card.children]
              .join('\n').toLowerCase()
            return tokens.every(token => haystack.includes(token))
          })
          cards.sort((a, b) => Number(b.id.toLowerCase() === query) - Number(a.id.toLowerCase() === query))
        }
        return reply(200, { cards })
      } catch (error) {
        ctx.logger?.warn('Context staging card request failed', error)
        return reply(500, { error: 'cards' })
      }
    },
  })))

  ctx.inject(['webServer'], child => child.effect(() => child.webServer.register({
    kind: 'exact', path: '/api/context-staging/evidence', auth: 'required',
    async handler(req, res) {
      const reply = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(body))
      }
      if (req.method !== 'GET') return reply(405, { error: 'method' })
      const params = new URL(req.url, 'http://localhost').searchParams
      for (const name of ['sessionId', 'id', 'sourceSeq', 'block', 'startLine', 'lines']) {
        if (params.getAll(name).length > 1) return reply(400, { error: 'request' })
      }
      const sessionId = params.get('sessionId')
      const id = params.get('id')
      if (!sessionId || !id) return reply(400, { error: 'request' })
      function integer(name, fallback, min, max) {
        const raw = params.get(name)
        if (raw === null) return fallback
        if (!/^(?:0|[1-9]\d*)$/.test(raw)) return NaN
        const value = Number(raw)
        if (!Number.isSafeInteger(value) || value < min || (max !== undefined && value > max)) return NaN
        return value
      }
      const requestedSource = integer('sourceSeq', undefined, 0)
      const blockNumber = integer('block', 1, 1)
      const startLine = integer('startLine', 1, 1)
      const lineCount = integer('lines', 80, 1, 200)
      if ([requestedSource, blockNumber, startLine, lineCount].some(value => Number.isNaN(value))) {
        return reply(400, { error: 'request' })
      }
      try {
        if (!database && (!snapshotPath || !existsSync(snapshotPath))) return reply(404, { error: 'card-missing' })
        const row = db().prepare('SELECT source_seq, content, card FROM snapshots WHERE session_id = ? AND id = ?').get(sessionId, id)
        if (!row) return reply(404, { error: 'card-missing' })
        let parsed
        try { parsed = JSON.parse(row.content) } catch { return reply(410, { error: 'snapshot-missing' }) }
        const legacyArray = Array.isArray(parsed)
        if (!legacyArray && (!parsed || typeof parsed !== 'object')) return reply(410, { error: 'snapshot-missing' })
        const saved = legacyArray ? {} : parsed
        const children = Array.isArray(saved.children) ? saved.children.filter(child => typeof child === 'string') : []
        const entries = Array.isArray(saved.entries)
          ? saved.entries.filter(entry => entry && Number.isSafeInteger(entry.seq) && entry.content !== undefined)
          : []
        if (saved.kind === 'parent' || (children.length > 0 && entries.length === 0 && saved.output === undefined)) {
          return reply(404, { error: 'no-evidence' })
        }
        let sourceSeq, sourceType, sourceContent
        if (entries.length) {
          const source = requestedSource === undefined ? entries[0] : entries.find(entry => entry.seq === requestedSource)
          if (!source) return reply(404, { error: 'source-missing' })
          sourceSeq = source.seq
          sourceType = typeof source.type === 'string' ? source.type : 'unknown'
          sourceContent = source.content
        } else {
          if (requestedSource !== undefined && requestedSource !== row.source_seq) return reply(404, { error: 'source-missing' })
          sourceSeq = row.source_seq
          sourceType = 'tool/result'
          sourceContent = legacyArray ? parsed : (saved.output !== undefined ? saved.output : parsed)
        }
        const session = ctx.sessions.get(sessionId)
        const { content, origin } = await restoreEvidence(sessionId, session, sourceSeq, sourceType, sourceContent)
        const blocks = Array.isArray(content)
          ? content
          : [{ type: 'text', text: typeof content === 'string' ? content : JSON.stringify(content ?? '') }]
        if (!blocks.length || blockNumber > blocks.length) return reply(400, { error: 'block' })
        const block = blocks[blockNumber - 1]
        const blockType = block && typeof block === 'object' && typeof block.type === 'string' ? block.type : 'unknown'
        const rawText = block && typeof block === 'object' && typeof block.text === 'string' ? block.text : JSON.stringify(block ?? null)
        const blockLines = rawText.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? ['']
        const totalLines = blockLines.length
        if (startLine > totalLines) return reply(400, { error: 'range', totalLines })
        const endLine = Math.min(totalLines, startLine + lineCount - 1)
        return reply(200, {
          cardId: id, sourceSeq, sourceType, origin,
          block: blockNumber, totalBlocks: blocks.length, blockType,
          startLine, endLine, totalLines,
          text: blockLines.slice(startLine - 1, endLine).join(''),
          hasUnverifiedNotice: hasUnverifiedNotice(blocks),
        })
      } catch (error) {
        if (error?.code === 'snapshot-missing' || error?.code === 'reference-unavailable') {
          return reply(410, { error: error.code })
        }
        ctx.logger?.warn('Context staging sidebar evidence request failed', error)
        return reply(500, { error: 'evidence' })
      }
    },
  })))

  function saveBody(connection, sessionId, content) {
    // Only necessary copies are arrays. Verified Session references stay as-is.
    if (!Array.isArray(content)) return content
    const text = JSON.stringify(content)
    const snapshotHash = digest(text)
    const result = connection.prepare(`
      INSERT INTO snapshot_bodies (session_id, sha256, content) VALUES (?, ?, ?)
      ON CONFLICT (session_id, sha256) DO NOTHING
    `).run(sessionId, snapshotHash, text)
    if (!result.changes && !connection.prepare(`
      SELECT 1 FROM snapshot_bodies WHERE session_id = ? AND sha256 = ? AND content = ?
    `).get(sessionId, snapshotHash, text)) throw new Error('Conflicting display snapshot content')
    return { snapshotHash }
  }

  function save(session, id, seq, saved, card, trackSubmission = true) {
    const connection = db()
    // A card, its owned bodies and its search row commit together, including inside a phase batch.
    connection.exec('SAVEPOINT save_card')
    try {
      const markPending = () => {
        if (!trackSubmission) return
        const receipt = connection.prepare(`
          INSERT INTO submissions (session_id, id, status) VALUES (?, ?, 'pending')
          ON CONFLICT(session_id, id) DO UPDATE SET status = excluded.status, preserve_evidence = 1
          WHERE submissions.status = 'unsubmitted'
        `).run(session.id, id)
        if (!receipt.changes) throw new Error('An earlier staging submission is still unresolved')
      }
      const existing = connection.prepare('SELECT rowid, content, card, created_at FROM snapshots WHERE session_id = ? AND id = ?')
        .get(session.id, id)
      if (existing) {
        const oldContent = JSON.parse(existing.content)
        // Retrying a canceled submission reuses the saved evidence and only refreshes
        // the positions of its context replacement. Delete + insert keeps the mainline
        // storage usage triggers accurate for the changed snapshot payload.
        if (!Array.isArray(oldContent) && JSON.stringify(oldContent?.positions ?? null) !== JSON.stringify(saved.positions ?? null)) {
          const nextContent = JSON.stringify({ ...oldContent, positions: saved.positions })
          connection.prepare('DELETE FROM snapshots WHERE rowid = ?').run(existing.rowid)
          connection.prepare('INSERT INTO snapshots (rowid, session_id, id, source_seq, content, card, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(existing.rowid, session.id, id, seq, nextContent, existing.card, existing.created_at)
        }
        touchSessionMeta(connection, session.id, sessions.get(session)?.lastUsed ?? Date.now())
        markPending()
        connection.exec('RELEASE save_card')
        return true
      }
      const record = mapStoredEvidence(saved, content => saveBody(connection, session.id, content))
      const createdAt = Date.now()
      connection.prepare('INSERT INTO snapshots (session_id, id, source_seq, content, card, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(session.id, id, seq, JSON.stringify(record), card, createdAt)
      try {
        connection.exec('SAVEPOINT save_search_index')
        try {
          indexRecord(connection, session.id, id, seq, record, card, createdAt, { embed: true })
          connection.exec('RELEASE save_search_index')
        } catch (error) {
          connection.exec('ROLLBACK TO save_search_index; RELEASE save_search_index')
          throw error
        }
      } catch (error) {
        // The card stays saved and readable; search repairs its index on demand.
        ctx.logger?.warn('Context staging search index update failed', error)
        searchIndexSynced.delete(session.id)
      }
      touchSessionMeta(connection, session.id, sessions.get(session)?.lastUsed ?? Date.now())
      markPending()
      connection.exec('RELEASE save_card')
    } catch (error) {
      connection.exec('ROLLBACK TO save_card; RELEASE save_card')
      throw error
    }
  }
  function transaction(write) {
    const connection = db()
    connection.exec('BEGIN')
    try {
      write()
      connection.exec('COMMIT')
    } catch (error) {
      connection.exec('ROLLBACK')
      throw error
    }
  }

  function settle(session, ids, status) {
    if (!active) return
    transaction(() => {
      const update = status
        ? db().prepare("UPDATE submissions SET status = ? WHERE session_id = ? AND id = ? AND status = 'pending'")
        : db().prepare("DELETE FROM submissions WHERE session_id = ? AND id = ? AND status = 'pending'")
      for (const id of ids) {
        if (status) update.run(status, session.id, id)
        else update.run(session.id, id)
      }
    })
  }

  async function settleAfterAppend(session, ids) {
    try {
      // An in-memory append can precede the host journal write. Recovery still needs the record in that gap.
      if (await ctx.sessions.flush(session)) settle(session, ids)
    } catch (error) {
      ctx.logger?.warn('Context staging could not confirm durable replacement', error)
    }
  }

  function cancelSaved(session, ids, status = 'unsubmitted') {
    try {
      settle(session, ids, status)
    } catch (error) {
      ctx.logger?.warn('Context staging could not register cancellation', error)
    }
  }

  async function verifySavedEvidence(session, ids, reused) {
    const connection = db()
    const lookup = connection.prepare('SELECT source_seq, content FROM snapshots WHERE session_id = ? AND id = ?')
    const body = connection.prepare('SELECT content FROM snapshot_bodies WHERE session_id = ? AND sha256 = ?')
    const records = new Map()
    const bodies = new Set()
    async function verify(id) {
      if (records.has(id)) return
      const row = lookup.get(session.id, id)
      if (!row) throw unavailableContent('snapshot-missing')
      records.set(id, row.content)
      const saved = JSON.parse(row.content)
      if (Array.isArray(saved.children) && saved.children.length) {
        for (const child of saved.children) await verify(child)
        return
      }
      const entries = Array.isArray(saved.entries) ? saved.entries
        : [{ seq: row.source_seq, type: 'tool/result', content: saved.output ?? saved }]
      if (!entries.length) throw unavailableContent('snapshot-missing')
      for (const { seq, type, content } of entries) {
        if (Array.isArray(content)) continue
        if (content?.released) throw unavailableContent('snapshot-missing')
        if (content?.snapshotHash) bodies.add(content.snapshotHash)
        else if (reused.has(id)) await restoreEvidence(session.id, session, seq, type, content)
        else if (!/^[a-f0-9]{64}$/.test(content?.sha256)) throw unavailableContent('reference-unavailable')
      }
    }
    for (const id of ids) await verify(id)
    return () => {
      for (const [id, content] of records) {
        if (lookup.get(session.id, id)?.content !== content) throw unavailableContent('snapshot-missing')
      }
      for (const hash of bodies) {
        const row = body.get(session.id, hash)
        if (!row || digest(row.content) !== hash || !Array.isArray(JSON.parse(row.content))) {
          throw unavailableContent('snapshot-missing')
        }
      }
    }
  }

  async function finishSubmission(session, ids, check, replacements, reused = new Set()) {
    try {
      await yieldToHost()
      let reason = check()
      if (!reason) {
        try {
          const confirm = await verifySavedEvidence(session, ids, reused)
          reason = check()
          if (!reason) confirm()
        } catch (error) {
          ctx.logger?.warn('Context staging evidence verification failed', error)
          reason = check() || 'Saved evidence is no longer recoverable. The original output remains in context.'
        }
      }
      if (reason) {
        cancelSaved(session, ids)
        return { reason }
      }
      const seq = session.seq
      const generation = session.surface.contentGeneration
      try {
        session.append(replacements)
      } catch (error) {
        const partial = session.seq !== seq || session.surface.contentGeneration !== generation
        cancelSaved(session, ids, partial ? 'unknown' : 'unsubmitted')
        return { error }
      }
      await settleAfterAppend(session, ids)
      return {}
    } finally {
      runStorageCheck()
    }
  }

  async function recover(session) {
    const boundary = session.seq
    const retained = []
    const confirmed = []
    try {
      if (!snapshotPath || !existsSync(snapshotPath)) return
      const pending = db().prepare(`
        SELECT s.id, s.card, s.source_seq AS sourceSeq, s.content, p.preserve_evidence AS preserveEvidence
        FROM submissions AS p JOIN snapshots AS s USING (session_id, id)
        WHERE p.session_id = ? AND p.status = 'pending'
      `).all(session.id)
      let durableBoundary
      for (const { id, card, sourceSeq, content, preserveEvidence } of pending) {
        if (!active) return
        let status = 'unknown'
        try {
          const saved = JSON.parse(content)
          const seqs = saved.positions
          if (Array.isArray(seqs) && seqs.length && seqs.every(isSequence)) {
            let matched = 0
            let absent = 0
            for (const [index, seq] of seqs.entries()) {
              if (seq >= boundary) {
                absent++
                continue
              }
              const [event] = await session.readEvents(seq, seq + 1)
              if (event?.seq !== seq) continue
              const message = session.deriveEventMessage(event)
              if (matchesCard(event, message, id, saved, card, index)) matched++
              else if (event.surfaceOp?.op !== 'replace' || message) absent++
            }
            if (matched === seqs.length) status = undefined
            else if (absent === seqs.length) {
              status = 'unsubmitted'
              if (!preserveEvidence) {
                const persistence = ctx.get?.('sessionPersistence')
                if (typeof persistence?.stat === 'function') {
                  durableBoundary ??= persistence.stat(session.id)
                  const stored = await durableBoundary
                  if (!active) return
                  const durablePrefix = stored?.eventCount ??
                    (stored?.location?.kind === 'jsonl' && stored.formatStatus === 'current' ? session.firstLifecycleSeq : undefined)
                  if (stored?.header?.id === session.id && durablePrefix === boundary &&
                    await usesOnlyAvailableReferences(session, saved, sourceSeq)) {
                    confirmed.push({ id, content })
                  }
                }
              }
            }
          }
        } catch (error) {
          ctx.logger?.warn('Context staging could not verify an in-flight replacement', error)
        }
        settle(session, [id], status)
        if (status) retained.push({ id, status })
      }
      if (confirmed.length && active && session.seq === boundary && ctx.sessions.get(session.id) === session) {
        const removed = reclaimUnsubmitted(session.id, confirmed)
        return retained.filter(item => !removed.has(item.id))
      }
    } catch (error) {
      ctx.logger?.warn('Context staging recovery could not access storage', error)
    }
    return retained
  }

  async function usesOnlyAvailableReferences(session, saved, sourceSeq) {
    const entries = saved.entries ?? [{ seq: sourceSeq, type: 'tool/result', content: saved.output }]
    if (!Array.isArray(entries) || !entries.length || entries.some(entry =>
      !entry || !isSequence(entry.seq) || typeof entry.content?.sha256 !== 'string')) return false
    // A plugin snapshot may be the only exact display copy, even when no replacement happened.
    for (const entry of entries) {
      try {
        const { content } = await restoreEvidence(session.id, session, entry.seq, entry.type, entry.content)
        if (hasUnverifiedNotice(content)) return false
      } catch { return false }
    }
    return true
  }

  function reclaimUnsubmitted(sessionId, confirmed) {
    const connection = db()
    const removed = new Set()
    transaction(() => {
      const missingIndex = connection.prepare(`
        SELECT 1 FROM snapshots AS s WHERE s.session_id = ? AND NOT EXISTS (
          SELECT 1 FROM card_index AS i WHERE i.session_id = s.session_id AND i.id = s.id
        ) LIMIT 1
      `).get(sessionId)
      if (missingIndex) return
      const referenced = new Set(connection.prepare(`
        SELECT ref.value AS id FROM card_index AS i, json_each(i.refs) AS ref WHERE i.session_id = ?
        UNION SELECT card_id FROM corrections WHERE session_id = ?
        UNION SELECT correction_id FROM corrections WHERE session_id = ?
      `).all(sessionId, sessionId, sessionId).map(row => row.id))
      const current = connection.prepare(`
        SELECT s.content FROM submissions AS p JOIN snapshots AS s USING (session_id, id)
        WHERE p.session_id = ? AND p.id = ? AND p.status = 'unsubmitted' AND p.preserve_evidence = 0
      `)
      for (const { id, content } of confirmed) {
        if (!referenced.has(id) && current.get(sessionId, id)?.content === content &&
          deleteCard(connection, sessionId, id, { pruneReferences: false })) removed.add(id)
      }
    })
    return removed
  }

  function unavailableContent(code) {
    const error = new Error(code === 'snapshot-missing'
      ? 'The original display snapshot is missing for this saved ID'
      : 'The original Session output is unavailable for this saved ID')
    error.code = code
    return error
  }

  async function restoreEvidence(sessionId, session, seq, type, saved) {
    if (Array.isArray(saved)) return { content: saved, origin: 'display-snapshot' }
    if (saved && typeof saved === 'object' && saved.released) throw unavailableContent('snapshot-missing')
    if (saved && typeof saved === 'object' && typeof saved.snapshotHash === 'string') {
      if (!database && (!snapshotPath || !existsSync(snapshotPath))) throw unavailableContent('snapshot-missing')
      let row
      try {
        row = db().prepare('SELECT content FROM snapshot_bodies WHERE session_id = ? AND sha256 = ?')
          .get(sessionId, saved.snapshotHash)
      } catch {
        row = undefined
      }
      if (!row) throw unavailableContent('snapshot-missing')
      try {
        return { content: JSON.parse(row.content), origin: 'display-snapshot' }
      } catch {
        throw unavailableContent('snapshot-missing')
      }
    }
    if (!session || typeof session.readEvents !== 'function') throw unavailableContent('reference-unavailable')
    let event
    try {
      const events = await session.readEvents(seq, seq + 1)
      event = Array.isArray(events) ? events[0] : undefined
    } catch {
      event = undefined
    }
    if (event?.seq === seq && event.type === type && event.surfaceOp === 'append') {
      const content = event.data?.message?.content
      if (Array.isArray(content) && digest(JSON.stringify(content)) === saved?.sha256) {
        return { content, origin: 'session-reference' }
      }
    }
    throw unavailableContent('reference-unavailable')
  }

  async function restoreContent(session, seq, type, saved) {
    return (await restoreEvidence(session?.id, session, seq, type, saved)).content
  }

  // A matching line is not proof of provenance. Never copy text from outside the requested page.
  function hasUnverifiedNotice(blocks) {
    const pattern = /Full (?:formatted |sorted |grep )?result stored at: .*Use read with offset\/limit, or grep this path to search within it\./
    return blocks.some(block => isText(block) && pattern.test(block.text))
  }

  function latestCorrection(session, id) {
    return db().prepare(`
      SELECT snapshots.id, snapshots.source_seq, snapshots.card FROM corrections
      JOIN snapshots ON snapshots.session_id = corrections.session_id AND snapshots.id = corrections.correction_id
      WHERE corrections.session_id = ? AND corrections.card_id = ?
    `).get(session.id, id)
  }

  function removePhase(state, candidate) {
    if (!state.pendingPhases.delete(candidate)) return
    state.pendingTokens -= candidate.estimatedSaved
    for (const { seq } of candidate.saved) state.pendingSources.delete(seq)
  }

  function revalidate(session, state, skipped) {
    for (const pending of state.pendingPhases) {
      if (pending.runs.every(({ entries }) => matchesSurface(session, entries))) continue
      removePhase(state, pending)
      for (const { startSeq, endSeq } of pending.committed) {
        skipped.push({ startSeq, endSeq, reason: 'Pending phase changed on the current request surface' })
      }
    }
  }

  async function commitBatch(session, state, skipped, check) {
    const batch = [...state.pendingPhases]
    const estimatedSaved = state.pendingTokens
    if (isCompressionPaused()) {
      for (const pending of batch) removePhase(state, pending)
      return { status: 'skipped', reason: PAUSED_REASON, skipped }
    }
    const seq = session.seq
    const generation = session.surface.contentGeneration
    const matches = () => batch.every(pending => state.pendingPhases.has(pending) &&
      pending.runs.every(({ entries }) => matchesSurface(session, entries)))
    const beforeSave = checkBeforeAppend(session, check, seq, generation, matches)
    if (beforeSave) return { status: 'skipped', reason: beforeSave, skipped }
    state.committing = true
    try {
      const reused = new Set()
      try {
        transaction(() => {
          let nextSeq = seq
          for (const pending of batch) {
            const positions = []
            for (const [type] of pending.replacements) {
              if (type === 'user/message' || type === 'tool/result') positions.push(nextSeq)
              nextSeq++
            }
            const reusedEvidence = save(session, pending.id, pending.saved[0].seq, {
              entries: pending.saved, positions, task: pending.task, carry: pending.carry, excerpts: pending.excerpts,
              kind: 'phase', title: pending.title, conclusion: pending.conclusion,
              ranges: pending.committed.map(({ startSeq, endSeq }) => ({ startSeq, endSeq })),
              benefit: pending.benefit, outputDigests: pending.outputDigests,
            }, pending.card)
            if (reusedEvidence) reused.add(pending.id)
          }
        })
      } catch (error) {
        for (const pending of batch) removePhase(state, pending)
        ctx.logger?.warn('Context staging phase snapshot save failed', error)
        return { status: 'skipped', reason: 'Could not save the snapshot. The original phase remains in context.', skipped }
      }
      const savedIds = batch.map(pending => pending.id)
      const { reason, error } = await finishSubmission(session, savedIds,
        () => checkBeforeAppend(session, check, seq, generation, matches), batch.flatMap(pending => pending.replacements), reused)
      if (reason) return { status: 'skipped', reason, skipped, savedIds }
      if (error) {
        ctx.logger?.warn('Context staging phase replacement failed', error)
        return { status: 'skipped', reason: 'The Session rejected the phase replacement', skipped, savedIds }
      }
      for (const pending of batch) {
        if (pending.registration) state.receipts.push(pending.registration)
        removePhase(state, pending)
      }
      return { status: 'committed', committed: batch.flatMap(pending => pending.committed), skipped, estimatedSaved }
    } finally {
      state.committing = false
    }
  }

  function estimateRecallTokens(message) {
    try {
      const used = ctx.tokenMeter?.estimateMessage?.(message)
      if (Number.isFinite(used)) return Math.ceil(used)
    } catch { /* Use a fixed-density fallback. */ }
    return Math.ceil(JSON.stringify(message.content ?? '').length / 4)
  }

  function recallProviderKey(name) {
    return name === 'semantic' ? 'semantic:' + embedding.model + ':' + embedding.endpoint : name
  }

  function keywordRecallProvider(session, features, settings) {
    const expression = recallFtsQuery(features)
    if (!expression) return []
    const connection = db()
    let rows
    try {
      rows = connection.prepare(`
        SELECT card_index.rowid AS idx_rowid, card_index.id AS id, card_index.created_at AS created_at,
          card_index.kind AS kind, card_index.source AS source, card_index.task AS task,
          card_index.title AS title, card_index.conclusion AS conclusion, card_index.carry AS carry
        FROM card_fts
        JOIN card_index ON card_index.rowid = card_fts.rowid
        JOIN snapshots ON snapshots.session_id = card_index.session_id AND snapshots.id = card_index.id
        WHERE card_fts MATCH ? AND card_index.session_id = ?
          AND ${submittedOnly('card_index')}
        ORDER BY bm25(card_fts), card_index.created_at DESC, card_index.rowid DESC
        LIMIT ?
      `).all(expression, session.id, recallFtsCandidateLimit(settings))
    } catch (error) {
      // Automatic recall is read-only; missing or damaged indexes are reported
      // as a keyword-source fault for cooldown, never repaired inline.
      throw new Error('recall full-text index unavailable: ' + (error?.message ?? 'query failed'))
    }
    const hits = []
    for (const row of rows) {
      const scored = recallScoreRow(row, features, settings.recallMinScore)
      if (!scored) continue
      hits.push({ id: row.id, score: scored.score, row, matched: scored.matched })
    }
    hits.sort((left, right) => right.score - left.score ||
      ((right.row?.created_at ?? 0) - (left.row?.created_at ?? 0)) ||
      ((right.row?.idx_rowid ?? 0) - (left.row?.idx_rowid ?? 0)))
    return hits
  }

  async function semanticRecallProvider(session, queryText, settings, signal, deadline, vectorLimit) {
    if (disposed || signal?.aborted) return []
    const outcome = await semanticLookup(db(), session.id, queryText, {
      signal, deadline, autoRecall: true, maxCandidates: vectorLimit,
    })
    if (outcome.status !== 'used') {
      if (outcome.failure) throw new Error(outcome.reason ?? 'embedding service unavailable')
      return []
    }
    const hits = []
    for (const row of outcome.rows ?? []) {
      const distance = Number(row.semantic_distance)
      if (!Number.isFinite(distance) || distance > 0.4) continue
      hits.push({ id: row.id, score: Math.max(0, Math.min(1, 1 - distance)), row, matched: [] })
    }
    return hits
  }

  async function collectRecall(tasks, deadline, outerSignal) {
    const results = new Array(tasks.length)
    const settled = new Array(tasks.length).fill(false)
    if (!tasks.length) return { results, aborted: outerSignal?.aborted ?? false }
    const controller = new AbortController()
    return new Promise(resolve => {
      let finished = false
      let timer
      const finish = abort => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        outerSignal?.removeEventListener('abort', onOuterAbort)
        if (abort) controller.abort()
        for (let index = 0; index < tasks.length; index++) {
          if (!settled[index]) results[index] = { status: 'timeout' }
        }
        resolve({ results: results.slice(), aborted: Boolean(outerSignal?.aborted) })
      }
      const onOuterAbort = () => finish(true)
      timer = setTimeout(() => finish(true), Math.max(0, deadline - performance.now()))
      if (outerSignal) {
        if (outerSignal.aborted) { finish(true); return }
        outerSignal.addEventListener('abort', onOuterAbort, { once: true })
      }
      const settle = (index, ok, payload) => {
        if (finished) return
        settled[index] = true
        if (performance.now() > deadline) {
          results[index] = { status: 'timeout' }
          finish(true)
          return
        }
        results[index] = ok ? { status: 'fulfilled', value: payload } : { status: 'failed', error: payload }
        if (settled.every(Boolean)) finish(false)
        else if (performance.now() >= deadline) finish(true)
      }
      for (const [index, task] of tasks.entries()) {
        Promise.resolve().then(() => {
          if (finished) return
          if (performance.now() >= deadline) { finish(true); return }
          let outcome
          try { outcome = task.run(controller.signal) } catch (error) { settle(index, false, error); return }
          if (outcome && typeof outcome.then === 'function') {
            outcome.then(value => settle(index, true, value), error => settle(index, false, error))
          } else settle(index, true, outcome)
        })
      }
    })
  }

  function buildRecallMessage(list, settings) {
    const body = list.map(({ id, kind, title, summary, sameTask, corrects }) => {
      const label = corrects ? 'confirmed correction' : kind
      const text = corrects ? `${summary} (corrects ${corrects})` : `${title}: ${summary}`
      return `- ${id} [${label}${sameTask ? ', same task' : ''}] ${text}`
    }).join('\n')
    const messageId = 'cs-recall-' + randomUUID()
    const compose = used => ({
      id: messageId,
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
    if (!active || disposed) return undefined
    state.recall ??= { turn: 0, injected: new Map(), seenMessages: new Set(), providers: new Map() }
    const recallTurn = turn ?? state.recall.turn
    state.recall.turn = recallTurn
    const recent = state.recall.injected
    for (const [key, lastTurn] of recent) if (recallTurn - lastTurn > 2) recent.delete(key)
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
    try {
      if (!db().prepare('SELECT 1 AS ok FROM snapshots WHERE session_id = ? LIMIT 1').get(session.id)) return undefined
    } catch { return undefined }
    const queryText = candidates.map(candidate => candidate.text).join('\n')
    const normalizedQuery = ` ${searchTokens(queryText)} `
    const featureMap = new Map()
    for (const feature of candidates.flatMap(candidate => candidate.features)) {
      const previous = featureMap.get(feature.term)
      if (!previous || previous.weight < feature.weight) featureMap.set(feature.term, feature)
    }
    const features = [...featureMap.values()]
    const health = state.recall.providers
    const now = Date.now()
    const readHealth = name => {
      const key = recallProviderKey(name)
      try {
        const row = db().prepare('SELECT failures, cooldown_until FROM recall_health WHERE session_id = ? AND provider = ?').get(session.id, key)
        if (row) return { failures: Number(row.failures), cooldownUntil: Number(row.cooldown_until) }
      } catch { /* Fall back to the in-memory health cache. */ }
      return health.get(key) ?? { failures: 0, cooldownUntil: 0 }
    }
    const writeHealth = (name, entry) => {
      const key = recallProviderKey(name)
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
    const deadline = performance.now() + settings.recallTimeoutMs
    const vectorLimit = recallVectorCandidateLimit(settings)
    const tasks = []
    if (ready('keyword')) tasks.push({ name: 'keyword', run: () => keywordRecallProvider(session, features, settings) })
    if (embedding.enabled && ready('semantic')) tasks.push({ name: 'semantic', run: runSignal => semanticRecallProvider(session, queryText, settings, runSignal, deadline, vectorLimit) })
    if (!tasks.length) return undefined
    const { results, aborted } = await collectRecall(tasks, deadline, signal)
    if (aborted || signal.aborted || disposed || !active || sessions.get(session) !== state || state.recall.turn !== recallTurn) return undefined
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
    const ranked = [...byId.values()].map(hit => {
      const sameTask = taskMatchesQuery(hit.row?.task, normalizedQuery)
      return { ...hit, sameTask, rank: hit.score + (sameTask ? 0.15 : 0) }
    }).sort((left, right) => right.rank - left.rank ||
      ((right.row?.created_at ?? 0) - (left.row?.created_at ?? 0)) || left.id.localeCompare(right.id))
    if (!ranked.length) return undefined
    let connection
    try { connection = db() } catch (error) {
      ctx.logger?.warn('Context staging recall index unavailable', error)
      return undefined
    }
    const lookup = connection.prepare(`
      SELECT i.id, i.kind, i.title, i.conclusion, i.task, i.carry, i.refs, i.corrects,
        c.correction_id FROM card_index AS i
      JOIN snapshots AS card ON card.session_id = i.session_id AND card.id = i.id
      LEFT JOIN corrections AS c ON c.session_id = i.session_id AND c.card_id = i.id
      WHERE i.session_id = ? AND i.id = ? AND ${submittedOnly('i')}
    `)
    const rows = new Map()
    let relationReads = 0
    const loadRow = id => {
      if (rows.has(id)) return rows.get(id)
      if (!byId.has(id) && ++relationReads > 160) return undefined
      const row = lookup.get(session.id, id)
      rows.set(id, row)
      return row
    }
    const descendants = new Map()
    const childrenOf = row => {
      if (row?.kind !== 'parent') return []
      return JSON.parse(row.refs)
    }
    const descendantsOf = row => {
      if (descendants.has(row.id)) return descendants.get(row.id)
      const seen = new Set([row.id])
      const stack = [...childrenOf(row)]
      // Traverse referenced cards by ID within a shared bound. Unrelated index rows are never visited.
      while (stack.length && seen.size < 160) {
        const id = stack.pop()
        if (seen.has(id)) continue
        seen.add(id)
        stack.push(...childrenOf(loadRow(id)))
      }
      descendants.set(row.id, seen)
      return seen
    }
    const currentRow = row => {
      const seen = new Set()
      // Review records stay readable. Automatic hints follow the confirmed current conclusion.
      if (row.corrects) {
        const target = loadRow(row.corrects)
        if (target?.correction_id) row = target
      }
      while (row?.correction_id) {
        if (seen.has(row.id)) return undefined
        seen.add(row.id)
        row = loadRow(row.correction_id)
      }
      return row
    }
    const clues = []
    const terms = features.map(feature => feature.term)
    for (const hit of ranked) {
      const historical = loadRow(hit.id)
      if (!historical) continue
      const row = currentRow(historical)
      if (!row || recent.has(row.id) || clues.some(clue => clue.id === row.id)) continue
      if (row.corrects) {
        const current = row.conclusion.split('\nCorrects ')[0]
        clues.push({ id: row.id, kind: row.kind, title: clipText(current, 60), summary: clipText(current, 120),
          sameTask: hit.sameTask, corrects: row.corrects, keys: new Set(), row })
        if (clues.length === settings.recallMaxResults) break
        continue
      }
      const matched = [...hit.matched]
      const fallback = row.conclusion || row.task || row.title || ''
      const matches = segmentSnippets([row.conclusion, ...recallCarry(row)], matched, 80)
      if (!matches.length) matches.push({
        key: fallback.replace(/\s+/g, ' ').trim().normalize('NFKC').toLowerCase(),
        text: matched.length ? excerptAround(fallback, terms, 100) : clipText(fallback, 90),
      })
      const stale = new Set()
      if (row.kind === 'parent') {
        for (const id of descendantsOf(row)) {
          if (id === row.id) continue
          const child = rows.get(id)
          if (!child?.correction_id) continue
          for (const { key } of segmentSnippets(recallCarry(child), matched, 80)) stale.add(key)
        }
      }
      const unique = matches.filter(({ key }) => !stale.has(key) && !recent.has(`text:${digest(key)}`) &&
        !clues.some(clue => clue.keys.has(key) &&
          (descendantsOf(row).has(clue.id) || descendantsOf(clue.row).has(row.id))))
      if (!unique.length) continue
      const summary = clipText(unique.slice(0, 2).map(match => match.text).join(' … '), 120)
      clues.push({ id: row.id, kind: row.kind, title: clipText(row.title || row.task || row.id, 60), summary,
        sameTask: hit.sameTask, keys: new Set(unique.slice(0, 2).map(match => match.key)), row })
      if (clues.length === settings.recallMaxResults) break
    }
    if (!clues.length) return undefined
    for (let count = Math.min(clues.length, settings.recallMaxResults); count >= 1; count--) {
      const list = clues.slice(0, count)
      const message = buildRecallMessage(list, settings)
      if (estimateRecallTokens(message) <= settings.recallTokenBudget) {
        for (const clue of list) {
          recent.set(clue.id, recallTurn)
          for (const key of clue.keys) recent.set(`text:${digest(key)}`, recallTurn)
        }
        while (recent.size > 640) recent.delete(recent.keys().next().value)
        return message
      }
    }
    return undefined
  }

  // Match the plugin's actual return value, never card-like text from another tool.
  function trackLookup(exec, name, blocks, ids, evidence = false) {
    const group = sessions.get(exec.agent?.session)?.management
    const slot = group?.lookups?.get(exec.callId)
    if (slot?.name === name && !slot.expected) slot.expected = { ids, evidence, digest: messageDigest(blocks) }
    else if (evidence && exec.callId && group?.call?.name === 'run_code') {
      group.read = { id: ids[0], callId: exec.callId, digest: messageDigest(blocks) }
    }
  }

  function observeLookupResult(state, group, event) {
    const { message, turn, step, error, interrupted } = event.data
    const id = message.source?.callId
    const expected = group.lookups.get(id)?.expected
    if (!expected || error || interrupted || message.isError || message.role !== 'tool' ||
      turn !== group.event.data.turn || step !== group.event.data.step || (message.toolCallId && message.toolCallId !== id) ||
      messageDigest(message.content) !== expected.digest) {
      state.management = undefined
      return
    }
    group.lookups.delete(id)
    group.entries.push({ event, displayDigest: messageDigest(message), cardId: expected.ids[0] })
    for (const ref of expected.ids) (expected.evidence ? group.evidence : group.hints).add(ref)
    if (group.lookups.size) return
    state.management = undefined
    if (!state.turn || state.turn.id !== turn || state.turn.ended) return
    const ids = [...new Set([...group.evidence, ...group.hints])]
    state.turn.readbacks ??= []
    state.turn.readbacks.push({ entries: group.entries, ids, readback: true, hints: group.hints, evidence: group.evidence, preserveMessage: group.preserveMessage })
  }

  // Only collapse a complete call/result group. A nested dispatch alone is log-only,
  // and a run_code program can also print unrelated evidence or run other tools.
  function observeManagement(session, state, event) {
    const { type, data, surfaceOp } = event
    if (type === 'assistant/message' && surfaceOp === 'append') {
      state.management = undefined
      // Never discard visible assistant text. Track lookup IDs even in mixed groups.
      const blocks = data.message?.content?.filter(block => block.type !== 'reasoning')
      const lookups = new Map()
      for (const block of blocks ?? []) {
        if (block.type === 'tool-call' && typeof block.id === 'string' && block.id &&
          (block.name === 'context_staging_read' || block.name === 'context_staging_search')) {
          lookups.set(block.id, { name: block.name })
        }
      }
      state.lookupIds = lookups.size ? new Set(lookups.keys()) : undefined
      if (state.turn && state.turn.id === data.turn) {
        const finish = data.stream?.at(-1)?.chunk
        state.turn.answered = !data.interrupted && !data.error && (finish?.type !== 'finish' || finish.reason?.kind === 'stop') &&
          blocks?.some(block => isText(block) && block.text.trim()) && !blocks.some(block => block.type === 'tool-call')
        state.turn.stopped = state.turn.answered && finish?.type === 'finish' && finish.reason?.kind === 'stop'
      }
      const calls = blocks?.filter(block => block.type === 'tool-call') ?? []
      const preserveMessage = blocks?.some(isText)
      const supported = blocks?.every(block => block.type === 'tool-call' || isText(block))
      if (!data.interrupted && !data.error && !data.message?.isError && data.message?.role === 'assistant' && supported && lookups.size && lookups.size === calls.length) {
        state.management = { event, lookups, evidence: new Set(), hints: new Set(),
          preserveMessage,
          entries: [{ event, displayDigest: messageDigest(data.message) }] }
        return
      }
      const call = blocks?.length === 1 && blocks[0]
      if (!data.interrupted && call?.type === 'tool-call' && typeof call.id === 'string' &&
        ['run_code', 'context_staging_stage', 'context_staging_phase', 'context_staging_merge'].includes(call.name)) {
        state.management = { event, call, dispatches: 0 }
      }
      return
    }
    const group = state.management
    if (!group) return
    if (group.lookups) {
      if (type === 'tool/result' && surfaceOp === 'append') observeLookupResult(state, group, event)
      return
    }
    const { call, event: start } = group
    if (type === 'tool/ptc-dispatch' && data.parentCallId === call.id) {
      group.dispatches++
      if (data.name?.startsWith('context_staging_')) group.dispatch = data
      return
    }
    if (type !== 'tool/result' || surfaceOp !== 'append') return
    state.management = undefined
    const message = data.message
    if (data.error || message.role !== 'tool' || message.isError || message.source?.callId !== call.id || data.turn !== start.data.turn ||
      data.step !== start.data.step) return
    if (group.read) {
      const sub = group.dispatch
      const exact = group.dispatches === 1 && sub?.name === 'context_staging_read' && !sub.isError &&
        sub.subCallId === group.read.callId && sub.content?.length === 1 && isText(sub.content[0]) &&
        group.read.digest === messageDigest(sub.content) && message.content.length === 1 &&
        isText(message.content[0]) && message.content[0].text === sub.content[0].text + '\n'
      if (exact) recordNestedReadback(session, message)
      if (exact && state.turn) {
        const entries = [start, event].map(e => ({ event: e, displayDigest: messageDigest(e.data.message) }))
        state.turn.readbacks ??= []
        state.turn.readbacks.push({ entries, ids: [group.read.id], readback: true })
      }
      return
    }
    if (message.content.length !== 1 || !isText(message.content[0])) return
    const text = message.content[0].text.trim()
    const nested = call.name === 'run_code'
    const sub = group.dispatch
    if (nested && (group.dispatches !== 1 || !sub || sub.isError || sub.content?.length !== 1 || !isText(sub.content[0]))) return
    const name = nested ? sub.name : call.name
    if (!['context_staging_stage', 'context_staging_phase', 'context_staging_merge'].includes(name)) return
    const rendered = nested ? sub.content[0].text : text
    const entries = [start, event].map(e => ({ event: e, displayDigest: messageDigest(e.data.message) }))
    let ids, merge = false
    if (name === 'context_staging_stage') {
      const id = /^Saved output (cs-[a-f0-9-]+)\.$/.exec(rendered)?.[1]
      if (!id || (text !== rendered && text !== id && text !== JSON.stringify({ id }))) return
      ids = [id]
    } else {
      if (!rendered.startsWith('{')) return
      let receipt
      try { receipt = JSON.parse(rendered) } catch { return }
      if (receipt.skipped?.length !== 0) return
      if (name === 'context_staging_merge') {
        if (!receipt.id || !receipt.children?.length) return
        ids = [receipt.id]
        merge = true
      } else if (receipt.status === 'registered') {
        if (text !== rendered) return
        const candidate = state.pendingSources.get(receipt.pending?.[0]?.startSeq)
        if (candidate) candidate.registration = { entries, ids: [candidate.id] }
        return
      } else if (receipt.status === 'committed' && receipt.committed?.length) {
        ids = [...new Set(receipt.committed.map(item => item.id))]
      } else return
      if (text !== rendered && !(ids.length === 1 && text === ids[0])) return
    }
    // Only the parent card can immediately stand in for the merge receipt.
    state.receipts.push({ entries, ids, merge })
  }

  function managementMarker(mergeId, readId) {
    const text = readId
      ? `Evidence read: ${readId}. See context_staging_read.`
      : mergeId ? `Merged ${mergeId}.` : 'Staged.'
    return { role: 'user', id: `cs-receipt-${randomUUID()}`, source: { kind: 'context-staging' }, content: [{ type: 'text', text }] }
  }

  // While the turn is open, keep the native read calls as examples and replace
  // only their bulky results. The original call IDs still have one result each.
  function shortenNativeEvidence(session, item) {
    const updates = []
    for (const { event, cardId } of item.entries.slice(1)) {
      const { seq, data } = event
      const message = { ...data.message, content: [{ type: 'text', text: `[Evidence read: ${cardId}. Original omitted.]` }] }
      const shadowedTokenCount = ctx.tokenMeter.estimateMessage(data.message)
      if (shadowedTokenCount <= ctx.tokenMeter.estimateMessage(message)) continue
      updates.push(['compaction/prune', { shadowedRange: { start: seq, end: seq }, shadowedSeqs: [seq], shadowedTokenCount }],
        ['tool/result', { ...data, message }, replaceAt(seq)])
    }
    if (updates.length) session.append(updates)
    return updates.length > 0
  }

  async function retireReadbacks(session, state, turn, current) {
    const reads = turn.readbacks
    turn.readbacks = undefined
    const guard = submissionGuard(session, state, turn.signal, turn.agent)
    const selected = new Set()
    // Walk backwards. A lookup can retire only if all hits led to verified evidence.
    for (const item of reads.reverse()) {
      if (!current() || guard()) return
      if (item.hints && [...item.hints].some(id => !selected.has(id))) continue
      try {
        const confirm = await verifySavedEvidence(session, item.ids, new Set(item.ids))
        if (!current() || guard()) return
        confirm()
        if (state.committing || state.nativeCompleted || state.nativeCompaction ||
          !matchesSurface(session, item.entries) || item.ids.some(id => latestCorrection(session, id))) continue
        const openNative = !turn.ended && item.evidence?.size && !item.hints.size
        if (item.preserveMessage && !openNative) continue
        if (!compactManagement(session, state, [item], openNative)) continue
        for (const id of item.evidence ?? item.ids) selected.add(id)
      } catch (error) {
        ctx.logger?.warn('Context staging kept the displayed readback', error)
      }
    }
  }

  function tryCompactManagement(session, state) {
    if (state.committing || state.nativeCompleted || state.nativeCompaction) return
    try { compactManagement(session, state) } catch (error) {
      ctx.logger?.warn('Context staging could not shorten management receipts', error)
    }
  }

  function compactManagement(session, state, readbacks, openNative = false) {
    const receipts = readbacks ?? state.receipts
    if (!receipts.length) return
    if (!readbacks) state.receipts = []
    if (!database) return
    const confirmed = database.prepare(`SELECT 1 FROM snapshots AS c WHERE session_id = ? AND id = ? AND ${submittedOnly('c')}`)
    const updates = []
    for (const item of receipts) {
      const { entries, ids, merge } = item
      if (!merge && state.readSeq <= entries.at(-1).event.seq) {
        if (!item.readback) state.receipts.push(item)
        continue
      }
      if (!matchesSurface(session, entries) || !ids.every(id => confirmed.get(session.id, id))) continue
      if (openNative) {
        return shortenNativeEvidence(session, item)
      }
      const seqs = entries.map(e => e.event.seq)
      const startSeq = seqs[0], endSeq = seqs.at(-1)
      const message = managementMarker(merge ? ids[0] : undefined, item.readback ? ids.join(', ') : undefined)
      const shadowedTokenCount = entries.reduce((sum, e) => sum + ctx.tokenMeter.estimateMessage(e.event.data.message), 0)
      if (shadowedTokenCount <= ctx.tokenMeter.estimateMessage(message)) continue
      updates.push(['compaction/prune', { shadowedRange: { start: startSeq, end: endSeq }, shadowedSeqs: seqs, shadowedTokenCount }],
        ['user/message', message, { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: seqs }])
    }
    if (updates.length) session.append(updates)
    return updates.length > 0
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    const { agent, signal, modelSelection, messages = [], turn } = payload
    const { session } = agent
    const settings = settingsFor(session)
    let state = sessions.get(session)
    if (!state && settings.autoRecall) state = observeSession(session, session.seq ?? 0)
    const check = submissionGuard(session, state, signal, agent)
    // Basic compaction runs its pressure/pruning logic before invoking next().
    let decision = await next()
    if (decision.kind !== 'enter' || check()) return decision
    if (settings.enabled) tryCompactManagement(session, state)
    const recovery = recoveries.get(session)
    if (recovery) {
      const retained = await recovery
      if (check()) return decision
      recoveries.delete(session)
      if (retained?.length) {
        const items = retained.map(({ id, status }) => `${id} (${status === 'unknown' ? 'outcome unknown' : 'not submitted'})`)
        const hint = { id: `cs-recovery-${randomUUID()}`, role: 'user', source: { kind: 'context-staging' }, content: [{
          type: 'text', text: `Context Staging retained evidence after reopening. Use context_staging_read with a saved ID: ${items.join(', ')}.`,
        }] }
        decision = { ...decision, messages: [...decision.messages, hint] }
      }
    }
    if (state.nativeCompleted) {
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
    if (state.pendingPhases.size && !state.committing) {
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
            if (info && !check() && session.seq === seq && !state.committing) {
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
                    if (state.pendingPhases.size) {
                      const receipt = await commitBatch(session, state, skipped, check)
                      if (receipt.savedIds) state.pressureHigh = false
                    }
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
        if (recallHint && active && !disposed && !signal.aborted && !state.nativeCompaction && sessions.get(session) === state) {
          return { ...decision, messages: [...decision.messages, recallHint] }
        }
      } catch (error) {
        ctx.logger?.warn('Context staging auto recall failed', error)
      }
    }
    return decision
  })

  // Only completed, approved turns can leave a cursor. It holds event coordinates and
  // a digest, never tool arguments, tool output or assistant text.
  function answerCursor(observed, sources) {
    const tools = sources.map(source => source.name)
    const group = [...new Set(tools)].sort()
    const key = digest(JSON.stringify(group))
    const seqs = observed.map(({ event }) => event.seq)
    const hash = digest(JSON.stringify([config.finalAnswerBatch, config.finalAnswerKeepFirst,
      group.map(name => retainByTool.get(name)), tools, observed.map(({ displayDigest }) => displayDigest)]))
    return { key, value: JSON.stringify({ seqs, tools, hash }) }
  }

  async function previousAnswer(session, cursor, turn, check) {
    const row = db().prepare('SELECT pointer FROM recent_answers WHERE session_id = ? AND tool_group = ?').get(session.id, cursor.key)
    if (!row) return
    const { seqs, tools } = JSON.parse(row.pointer)
    if (!seqs.length || !tools.length || !tools.every(name => finalAnswerTools.has(name)) ||
      seqs.at(-1) >= turn.observed[0].event.seq || !seqs.every(isSequence)) return
    const observed = [], sources = []
    for (const seq of seqs) {
      if (check() || surfacePosition(session, session.surface.nodes, seq) < 0) return
      const [event] = await session.readEvents(seq, seq + 1)
      if (check() || event?.seq !== seq || event.surfaceOp !== 'append') return
      const message = session.deriveEventMessage(event)
      if (!message) return
      const displayDigest = messageDigest(message)
      if (message !== event.data.message && displayDigest !== messageDigest(event.data.message)) return
      observed.push({ event, displayDigest })
      if (event.type === 'tool/result') sources.push({ event, name: tools[sources.length] })
    }
    const prior = answerCursor(observed, sources)
    if (prior.key !== cursor.key || prior.value !== row.pointer || !matchesSurface(session, observed)) return
    return { observed, sources, reply: observed.at(-1).event }
  }

  function rememberAnswer(session, turn) {
    const recent = turn.recent
    try {
      if (turn.signal?.aborted || !matchesSurface(session, recent.observed)) return
      db().prepare(`INSERT INTO recent_answers (session_id, tool_group, pointer) VALUES (?, ?, ?) ON CONFLICT(session_id, tool_group)
        DO UPDATE SET pointer = excluded.pointer`).run(session.id, recent.key, recent.value)
    } catch (error) { ctx.logger?.warn('Could not remember recent tool results', error) }
  }

  async function reuseAnswer(session, turn, current) {
    const { agent, signal } = turn
    const state = sessions.get(session)
    const guard = submissionGuard(session, state, signal, agent)
    const check = () => guard() || (!current() ? 'The turn changed before submission' : undefined)
    if (check() || !matchesSurface(session, turn.observed)) return
    let target = turn
    if (config.finalAnswerKeepLatest) {
      if (isCompressionPaused()) return
      const cursor = answerCursor(turn.observed, turn.sources)
      turn.recent = { ...cursor, observed: turn.observed }
      target = await previousAnswer(session, cursor, turn, check)
      if (!target || check() || !matchesSurface(session, turn.observed)) return
    }
    const { observed, sources, reply } = target
    const conclusion = reply.data.message.content.find(isText).text
    const outputs = sources.map(({ event, name }) => ({ event, name, message: event.data.message }))
    const answerTool = [...new Set(outputs.map(item => item.name))].join(', ')
    return submitOutputs(session, state, outputs, { conclusion, answerTool, prior: target !== turn }, check, observed)
  }

  ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    if (!settingsFor(agent.session).autoStage) return
    const state = sessions.get(agent.session)
    const pending = state?.turn
    if (!pending || pending.id !== turn) return
    Object.assign(pending, { agent, signal })
    // A tool/result replacement requires an open turn. Wait for an explicit stop
    // frame, and let the host await publication before writing turn/end.
    if (pending.stopped && pending.readbacks?.length && !pending.recorded?.length) {
      const current = () => state.turn === pending && !pending.ended && pending.stopped && !signal?.aborted
      return retireReadbacks(agent.session, state, pending, current)
    }
    if (pending.reply && !pending.ineligible && !pending.recorded?.length) {
      const current = () => state.turn === pending && !pending.ended && !pending.ineligible
      return reuseAnswer(agent.session, pending, current).catch(error => {
        ctx.logger?.warn('Context staging retained the original result', error)
      })
    }
  })

  ctx.on('session/event', (session, event) => {
    observeSessionStats(session, event)
    const { enabled, autoStage } = settingsFor(session)
    if (!active || !enabled) return
    const state = observeSession(session, event.seq)
    if (Number.isFinite(event.time)) state.lastUsed = Math.max(state.lastUsed ?? 0, event.time)
    else state.lastUsed ??= Date.now()
    activity.set(session.id, state.lastUsed)
    observeAnswer(state.turn, event, config, finalAnswerTools, ctx)
    const group = state.management
    observeManagement(session, state, event)
    if (event.type === 'compaction/start') {
      state.receipts.length = 0
      state.management = undefined
      if (state.turn) state.turn.readbacks = state.turn.recent = undefined
      for (const pending of state.pendingPhases) pending.registration = undefined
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
    if (autoStage && event.type === 'turn/start') state.turn = { id: event.data.turn }
    if ((event.type === 'user/message' && event.surfaceOp === 'append') ||
      (event.type === 'agent/inbox/spliced' && event.data.inserted?.length)) {
      state.userSeq = event.seq
      state.management = undefined
      state.receipts.length = 0
      if (state.turn) {
        state.turn.recorded = undefined
        state.turn.recent = undefined
        state.turn.readbacks = undefined
        state.turn.answered = false
      }
    }
    const turn = state.turn
    if (event.type === 'turn/end' && turn?.id === event.data.turn && !turn.ended) {
      const recorded = turn.recorded
      turn.ended = true
      if (turn.recent && autoStage && event.data.reason.kind === 'completed') rememberAnswer(session, turn)
      turn.recent = undefined
      turn.recorded = undefined
      turn.calls = turn.sources = turn.observed = turn.reply = undefined
      const retire = autoStage && turn.answered && !recorded?.length && event.data.reason.kind === 'completed' && turn.readbacks?.length
      if (!retire) turn.readbacks = undefined
      if ((retire || recorded?.length || state.receipts.length) && event.data.reason.kind === 'completed') {
        const { userSeq } = state
        const current = () => active && sessions.get(session) === state &&
          state.userSeq === userSeq && state.turn === turn && !turn.signal?.aborted
        queueMicrotask(async () => {
          // A final answer has no following pre-step in this process. Finish the
          // receipt pair through the same surface checks before the host closes.
          if (!current() || submissionGuard(session, state, turn.signal, turn.agent)()) return
          tryCompactManagement(session, state)
          if (retire) await retireReadbacks(session, state, turn, current)
          for (const phase of recorded ?? []) {
            if (!current()) break
            try {
              await submitPhase(session, state, phase, { current, signal: turn.signal, agent: turn.agent })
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
      if (state.lookupIds?.has(message.source?.callId) ||
        (group?.call && group.call.id === message.source?.callId && group.call.name.startsWith('context_staging_'))) {
        state.latest = undefined
        return
      }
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
        const archived = state.archivedAttempts.has(seq)
        if (candidate === null && !surface.includes(seq)) state.pendingSources.delete(seq)
        if (!candidate && !state.candidates.has(seq) && !archived) continue
        // Source citations may include nodes that are still on the surface.
        if (archived ? surface.includes(seq) : surfacePosition(session, surface, seq) >= 0) continue
        state.candidates.delete(seq)
        state.archivedAttempts.delete(seq)
        if (candidate) removePhase(state, candidate)
      }
    }
  })

  if (toolSet === 'full') ctx.tools.register({
    name: 'context_staging_stage',
    description: finalAnswerTools.size
      ? `${config.finalAnswerBatch ? 'Approved results' : 'A single result'} from ${[...finalAnswerTools].join(' / ')} can use your final reply automatically. Do not stage separately. Archive other settled results only if worthwhile.`
      : 'Archive a settled text result only when worthwhile. Skip small results.',
    parameters: {
      type: 'object', required: ['conclusion'], additionalProperties: false,
      properties: {
        ...cardFields,
        conclusion: { type: 'string', description: 'Brief outcomes, verified subtotals and exceptions. Avoid duplicating carry.' },
        sourceSeq: { type: 'integer', description: 'Result event seq. Omit only for latest successful text result.' },
      },
    },
    output: {
      schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      render: (_args, { id }) => [{ type: 'text', text: `Saved output ${id}.` }],
    },
    execute: (args, exec) => stageOutput(args, exec),
  })

  async function stageOutput({ conclusion, sourceSeq, task, carry = [], title }, exec) {
    const session = exec.agent?.session
    if (!active || !settingsFor(session).enabled) throw new Error('Context staging is disabled')
    if (isCompressionPaused()) throw new Error(PAUSED_REASON)
    if (typeof conclusion !== 'string' || !conclusion.trim()) throw new Error('A conclusion is required')
    const state = session && sessions.get(session)
    const check = submissionGuard(session, state, exec.signal, exec.agent)
    const initial = state && check()
    if (initial) throw new Error(initial)
    const seq = sourceSeq ?? state?.latest
    if (!state?.candidates.has(seq) || seq >= state.readSeq) throw new Error('No eligible tool output has been read')
    exec.signal.throwIfAborted()
    const generation = session.surface.contentGeneration
    const [event] = await session.readEvents(seq, seq + 1)
    const reason = check()
    if (reason) throw new Error(reason)
    if (!state.candidates.has(seq) || event?.seq !== seq || event.type !== 'tool/result' ||
      session.surface.contentGeneration !== generation ||
      surfacePosition(session, session.surface.nodes, seq) < 0) {
      throw new Error('Tool output is no longer on the current surface')
    }
    const original = session.deriveEventMessage(event)
    if (original?.role !== 'tool' || !original.content.length || original.content.some(block => block.type !== 'text')) {
      throw new Error('Tool output cannot be restored as text')
    }
    return submitOutputs(session, state, [{ event, message: original }], { conclusion, task, carry, title }, check,
      [{ event, displayDigest: messageDigest(original) }])
  }

  async function submitOutputs(session, state, outputs, { conclusion, task, carry = [], title, answerTool, prior }, check, observed) {
    const generation = session.surface.contentGeneration
    const seq = outputs[0].event.seq
    const matches = () => matchesSurface(session, observed) && outputs.every(({ event }) =>
      (prior || state.candidates.has(event.seq)) && event.seq < state.readSeq && !state.pendingSources.has(event.seq))
    if (!matches() || check()) throw new Error('The requested evidence is no longer eligible')
    const excerpts = [], retained = []
    for (const { event, message, name } of outputs) {
      if (!answerTool) continue
      const keep = extractDisplay(event.seq, message.content, retainByTool.get(name) ?? [])
      if (!keep) return // Never drop a required line because a source format changed.
      retained.push(keep)
      for (let i = 0; i < keep.length; i += 2) excerpts.push([keep[i].text, keep[i + 1].text])
    }
    const fingerprint = digest(JSON.stringify([conclusion, task, carry, outputs.map(o => [o.event.seq, messageDigest(o.message)])]))
    const id = archiveId(state, seq, fingerprint)
    const card = cardWithExcerpts(cardText(id, conclusion, carry), excerpts)
    const metadata = answerTool ? { answerTool, excerpts, outputDigests: [] } : {}
    let before = 0
    let after = 0
    const positions = [], ranges = [], entries = [], replacements = []
    const nextSeq = session.seq
    for (const [index, { event, message }] of outputs.entries()) {
      const at = event.seq
      const text = answerTool ? shortenedOutput(message.content, retained[index], id, index + 1, outputs.length) : card
      if (answerTool) metadata.outputDigests.push(digest(text))
      const replacement = { ...message, content: [{ type: 'text', text }] }
      const shadowedTokenCount = ctx.tokenMeter.estimateMessage(message)
      before += shadowedTokenCount
      after += ctx.tokenMeter.estimateMessage(replacement)
      entries.push({ seq: at, type: event.type, content: recoveryContent(event, message.content) })
      positions.push(nextSeq + replacements.length + 1)
      ranges.push({ startSeq: at, endSeq: at })
      replacements.push(
        ['compaction/prune', { shadowedRange: { start: at, end: at }, shadowedSeqs: [at], shadowedTokenCount }],
        ['tool/result', { ...event.data, message: replacement }, replaceAt(at)],
      )
    }
    if (state.management?.call?.name === 'context_staging_stage') after += ctx.tokenMeter.estimateMessage(managementMarker())
    if (after >= before) {
      if (answerTool) return
      throw new Error('The card must use less context than the original output')
    }
    if (isCompressionPaused()) throw new Error(PAUSED_REASON)
    const verify = () => checkBeforeAppend(session, check, nextSeq, generation, matches)
    const reason = verify()
    if (reason) throw new Error(reason)
    const reused = new Set()
    try {
      const first = entries[0].content
      const saved = entries.length > 1 ? { entries } : Array.isArray(first) ? { output: first } : first
      transaction(() => {
        if (save(session, id, seq, {
          ...saved, ...metadata, positions, task, carry, kind: entries.length > 1 ? 'phase' : 'output',
          title: typeof title === 'string' && title.trim() ? title.trim() : null,
          conclusion, ranges, benefit: cardBenefit(before, after),
        }, card)) reused.add(id)
      })
      state.archivedAttempts.set(seq, { id, fingerprint })
    } catch (error) {
      ctx.logger?.warn('Context staging snapshot save failed', error)
      throw new Error('Could not save the snapshot. The original output remains in context.')
    }
    const { reason: canceled, error } = await finishSubmission(session, [id], verify, replacements, reused)
    if (canceled) throw new Error(`${canceled}. Saved output ${id} remains recorded if it was not removed.`)
    if (error) throw error
    return { id }
  }

  async function submitPhase(session, state, { action, conclusion, retainSeqs, retain = [], startSeq, endSeq, ranges, task, carry = [], title }, { signal, agent, current = () => true }) {
    const guard = submissionGuard(session, state, signal, agent)
    const check = () => guard() || (!current() ? 'The recorded turn changed before submission' : undefined)
    const initial = action === 'submit' && check()
    if (initial) return { status: 'skipped', reason: initial }
    const explicit = ranges !== undefined
    if (explicit && (action === 'mark' || startSeq !== undefined || endSeq !== undefined)) {
      return { status: 'skipped', reason: 'ranges cannot be combined with startSeq or endSeq' }
    }
    if (action === 'mark') {
      state.mark = session.seq
      return { status: 'registered', startSeq: state.mark }
    }
    if (isCompressionPaused()) return { status: 'skipped', reason: PAUSED_REASON, skipped: [] }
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
      state.turn.recorded.push({ action: 'submit', conclusion, ranges: ordered, retainSeqs: retainSeqs ?? [], retain, task, carry, title })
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
      const reason = check()
      if (reason) return { status: 'skipped', reason }
      selections.push({ range, events })
    }
    const runs = []
    const skipped = []
    const retained = new Set(retainSeqs)
    // Explicit retention protects the entire tool group, including parallel siblings.
    if (state.turn?.readbacks?.length && (retained.size || retainBySeq.size)) {
      state.turn.readbacks = state.turn.readbacks.filter(({ entries }) =>
        !entries.some(({ event }) => retained.has(event.seq) || retainBySeq.has(event.seq)))
    }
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
    const { contextWindow } = session.requestContext() ?? {}
    const { batchRatio, batchMinTokens, batchMaxTokens } = settingsFor(session)
    const threshold = Number.isFinite(contextWindow) && contextWindow > 0
      ? Math.min(batchMaxTokens, Math.max(batchMinTokens, Math.ceil(contextWindow * batchRatio)))
      : undefined
    if (!runs.length) {
      // A canceled batch can be retried by submitting a phase already in it.
      if (!state.committing && state.pendingTokens >= threshold && selections.some(({ events }) =>
        events?.some(event => state.pendingSources.get(event.seq)))) {
        revalidate(session, state, skipped)
        if (state.pendingTokens >= threshold) return { ...await commitBatch(session, state, skipped, check), threshold }
      }
      return { status: 'skipped', reason: 'No complete eligible PTC groups', skipped }
    }
    const id = `cs-${randomUUID()}`
    const excerpts = []
    for (const { excerpts: blocks = [] } of runs) {
      for (let i = 0; i < blocks.length; i += 2) excerpts.push([blocks[i].text, blocks[i + 1].text])
    }
    const card = cardWithExcerpts(cardText(id, conclusion, carry), excerpts)
    const saved = []
    const committed = []
    const outputDigests = []
    let estimatedSaved = 0
    let tokensBefore = 0
    let tokensAfter = 0
    const resultCount = runs.reduce((count, { entries }) => count + entries.filter(({ event }) => event.type === 'tool/result').length, 0)
    let part = 0
    const replacements = runs.flatMap(({ entries, mixed }, index) => {
      const seqs = entries.map(({ event }) => event.seq)
      const startSeq = seqs[0]
      const endSeq = seqs.at(-1)
      const content = [{ type: 'text', text: index === runs.length - 1 ? card : archiveLabel(id) }]
      const cardMessage = { id: `${id}-${startSeq}`, role: 'user', source: { kind: 'context-staging' }, content }
      let shadowedTokenCount = 0
      for (const entry of entries) {
        const { event, message } = entry
        entry.displayDigest = messageDigest(message)
        shadowedTokenCount += ctx.tokenMeter.estimateMessage(message)
        saved.push({ seq: event.seq, type: event.type, content: recoveryContent(event, message.content) })
      }
      if (mixed) {
        const results = entries.filter(({ event }) => event.type === 'tool/result')
        const outputs = results.flatMap(({ event, message }, resultIndex) => {
          const keep = extractDisplay(event.seq, message.content, retainBySeq.get(event.seq) ?? [])
          const preview = shortenedOutput(message.content, keep, id, ++part, resultCount)
          const text = index === runs.length - 1 && resultIndex === results.length - 1 ? `${card}\n${preview}` : preview
          const replacement = { ...message, content: [{ type: 'text', text }] }
          const originalTokens = ctx.tokenMeter.estimateMessage(message)
          const replacementTokens = ctx.tokenMeter.estimateMessage(replacement)
          tokensBefore += originalTokens
          tokensAfter += replacementTokens
          estimatedSaved += originalTokens - replacementTokens
          outputDigests.push(digest(text))
          return [
            ['compaction/prune', { shadowedRange: { start: event.seq, end: event.seq }, shadowedSeqs: [event.seq], shadowedTokenCount: originalTokens }],
            ['tool/result', { ...event.data, message: replacement }, replaceAt(event.seq)],
          ]
        })
        committed.push({ id, startSeq, endSeq })
        return outputs
      }
      part += entries.filter(({ event }) => event.type === 'tool/result').length
      const replacementTokens = ctx.tokenMeter.estimateMessage(cardMessage)
      tokensBefore += shadowedTokenCount
      tokensAfter += replacementTokens
      estimatedSaved += shadowedTokenCount - replacementTokens
      outputDigests.push(digest(content[0].text))
      committed.push({ id, startSeq, endSeq })
      return [
        ['compaction/prune', { shadowedRange: { start: startSeq, end: endSeq }, shadowedSeqs: seqs, shadowedTokenCount }],
        ['user/message', cardMessage, { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: seqs }],
      ]
    })
    if (estimatedSaved <= 0) return { status: 'skipped', reason: 'The card must use less context than the original phase', skipped }
    const candidate = {
      id, saved, card, committed, replacements, estimatedSaved, runs, task, carry, excerpts,
      outputDigests: runs.some(run => run.mixed) ? outputDigests : undefined,
      title: typeof title === 'string' && title.trim() ? title.trim() : null,
      conclusion, benefit: cardBenefit(tokensBefore, tokensAfter),
    }
    state.pendingPhases.add(candidate)
    state.pendingTokens += estimatedSaved
    for (const { seq } of saved) state.pendingSources.set(seq, candidate)

    if (threshold !== undefined && state.pendingTokens >= threshold) {
      revalidate(session, state, skipped)
    }
    if (!state.pendingPhases.has(candidate)) return { status: 'skipped', reason: 'Phase changed before submission', skipped }
    if (threshold === undefined || state.pendingTokens < threshold || state.committing) {
      state.nextStart = Math.max(state.nextStart ?? state.firstSeq, committed.at(-1).endSeq + 1)
      if (ordered.some(range => state.mark >= range.startSeq && state.mark <= range.endSeq)) state.mark = undefined
      return {
        status: 'registered', estimatedSaved: state.pendingTokens, skipped,
        pending: committed.map(({ startSeq, endSeq }) => ({ startSeq, endSeq })),
        ...(threshold === undefined ? { reason: 'The current route does not report its context window' } : { threshold }),
      }
    }
    const receipt = await commitBatch(session, state, skipped, check)
    if (receipt.status !== 'committed') return receipt
    state.nextStart = Math.max(state.nextStart ?? state.firstSeq, committed.at(-1).endSeq + 1)
    if (ordered.some(range => state.mark >= range.startSeq && state.mark <= range.endSeq)) state.mark = undefined
    return { ...receipt, threshold }
  }

  ctx.tools.register({
    name: 'context_staging_phase',
    description: 'Mark, submit, or record for normal turn end. Batch only complete, already-read run_code groups at net savings threshold. Preserve constraints, evidence and open work.',
    parameters: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        ...cardFields,
        action: { type: 'string', enum: ['mark', 'submit', 'record'] },
        startSeq: { ...sequence, description: 'Inclusive. Defaults to mark, next after submission, then first observed.' },
        endSeq: { ...sequence, description: 'Inclusive. Defaults to before latest completed assistant message.' },
        ranges: {
          type: 'array',
          description: 'Disjoint inclusive ranges instead of endpoints. Required for record without retainSeqs. Only explicitly approved groups. Exclude or retain unresolved work and required evidence.',
          items: { type: 'object', required: ['startSeq', 'endSeq'], additionalProperties: false, properties: sequenceRange },
        },
        conclusion: { type: 'string', description: 'Required for submit/record. Preserve settled facts, constraints, actions and evidence.' },
        retainSeqs: { type: 'array', items: sequence, description: 'Preserve whole groups by event. Required for submit ([] confirms none). Record may omit only with approved ranges.' },
        retain: { type: 'array', items: selectionSchema, description: 'Exact displayed excerpts to keep.' },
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
          savedIds: { type: 'array', items: { type: 'string' } },
          skipped: { type: 'array', items: { type: 'object', properties: { ...sequenceRange, reason: { type: 'string' } } } },
        },
      },
      render: (_args, receipt) => [{ type: 'text', text: JSON.stringify(receipt) }],
    },
    async execute(args, { agent, signal }) {
      const session = agent?.session
      const state = session && sessions.get(session)
      if (!active || !state || !settingsFor(session).enabled) return { status: 'skipped', reason: 'No enabled session history' }
      signal.throwIfAborted()
      return submitPhase(session, state, args, { signal, agent })
    },
  })

  if (toolSet === 'full') ctx.tools.register({
    name: 'context_staging_merge',
    description: 'Recommend by task or merge confirmed cards. Read before selecting facts to carry forward.',
    parameters: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        ...cardFields,
        action: { type: 'string', enum: ['recommend', 'submit'] },
        childIds: { type: 'array', items: { type: 'string' }, description: 'Submit at least two distinct IDs.' },
        conclusion: { type: 'string', description: 'Settled parent conclusion for submit.' },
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
    async execute({ action, task, childIds, conclusion, carry = [], title }, exec) {
      const session = exec.agent?.session
      if (!active || !session || !settingsFor(session).enabled) throw new Error('No enabled staging session')
      exec.signal.throwIfAborted()
      const positions = new Map(session.surface.nodes.map((seq, index) => [seq, index]))
      const generation = session.surface.contentGeneration
      const current = seqs => seqs?.length && seqs.every(seq => positions.has(seq))
      if (action === 'recommend') {
        if (!task?.trim()) throw new Error('Specify a task for recommendations')
        const rows = db().prepare(`
          SELECT id, card, content FROM snapshots
          WHERE session_id = ? AND json_extract(content, '$.task') = ? ORDER BY rowid DESC
        `).iterate(session.id, task)
        const candidates = []
        for (const row of rows) {
          const saved = JSON.parse(row.content)
          const seqs = saved.positions
          if (!current(seqs) || !retainedCardExcerpts(row.id, saved, row.card)) continue
          const nodes = await readCardNodes(session, row.id, saved, row.card)
          if (!active) return { candidates: [] }
          exec.signal.throwIfAborted()
          if (generation !== session.surface.contentGeneration) return { candidates: [] }
          if (nodes) candidates.push({ id: row.id })
          if (candidates.length === 12) break
        }
        return { candidates }
      }
      const state = observeSession(session, session.seq)
      const check = submissionGuard(session, state, exec.signal, exec.agent)
      const initial = check()
      if (initial) throw new Error(initial)
      if (isCompressionPaused()) throw new Error(PAUSED_REASON)
      if (!conclusion?.trim() || !Array.isArray(childIds) || childIds.length < 2 || new Set(childIds).size !== childIds.length) {
        throw new Error('Provide a conclusion and confirm at least two distinct card IDs')
      }
      const lookup = db().prepare('SELECT source_seq, content, card FROM snapshots WHERE session_id = ? AND id = ?')
      const skipped = []
      const selected = []
      for (const id of childIds) {
        const row = lookup.get(session.id, id)
        const saved = row && JSON.parse(row.content)
        if (!current(saved?.positions)) {
          skipped.push({ id, reason: 'Card is unavailable on the current request surface' })
          continue
        }
        const excerpts = retainedCardExcerpts(id, saved, row.card)
        if (!excerpts) {
          skipped.push({ id, reason: 'Exact retained excerpts could not be confirmed for this card' })
          continue
        }
        const nodes = await readCardNodes(session, id, saved, row.card)
        const canceled = check()
        if (canceled) throw new Error(canceled)
        if (nodes) selected.push({ id, saved, nodes, excerpts, sourceSeq: row.source_seq })
        else skipped.push({ id, reason: 'Card changed on the current request surface' })
      }
      const finalReason = check()
      if (finalReason) throw new Error(finalReason)
      if (ctx.sessions.get(session.id) !== session || ctx.get('workspaceRegistry')?.archivedSessionIds.includes(session.id)) {
        throw new Error('Context staging session state was released')
      }
      if (generation !== session.surface.contentGeneration) {
        throw new Error('The current request surface changed before merge submission')
      }
      if (selected.some(({ id }) => !lookup.get(session.id, id))) throw new Error('A selected card was deleted before merge submission')
      if (selected.length < 2) throw new Error(`Fewer than two confirmed cards remain on the current request surface: ${JSON.stringify(skipped)}`)
      const owner = selected[0].saved.task
      if ((task !== undefined && task !== owner) || selected.some(item => item.saved.task !== owner)) {
        throw new Error('Select cards from the same task')
      }
      const children = selected.map(item => item.id)
      const inherited = [...new Set([...selected.flatMap(item => item.saved.carry), ...carry])]
      const excerpts = [...new Map(selected.flatMap(item => item.excerpts).map(pair => [JSON.stringify(pair), pair])).values()]
      const nodes = selected.flatMap(item => item.nodes).sort((a, b) => positions.get(a.event.seq) - positions.get(b.event.seq))
      const anchor = nodes[0].event.seq
      const fingerprint = digest(JSON.stringify([conclusion, children, inherited, nodes.map(node => node.displayDigest)]))
      const id = archiveId(state, anchor, fingerprint)
      const card = cardWithExcerpts(cardText(id, conclusion, inherited, children), excerpts)
      let estimatedSaved = 0
      let tokensBefore = 0
      let tokensAfter = 0
      const replacements = nodes.map(({ event, message }, index) => {
        const content = [{ type: 'text', text: index === nodes.length - 1 ? card : archiveLabel(id) }]
        const replacement = { ...message, content }
        const before = ctx.tokenMeter.estimateMessage(message)
        const after = ctx.tokenMeter.estimateMessage(replacement)
        tokensBefore += before
        tokensAfter += after
        estimatedSaved += before - after
        const data = event.type === 'tool/result' ? { ...event.data, message: replacement } : { ...replacement, id: `${id}-${event.seq}` }
        return [event.type, data, replaceAt(event.seq)]
      })
      if (estimatedSaved <= 0) throw new Error('The parent must use less context than the selected cards')
      if (isCompressionPaused()) throw new Error(PAUSED_REASON)
      const childCards = new Map(listCards(session.id, { ids: children }).map(card => [card.id, card]))
      const childRanges = selected.flatMap(({ id, saved, sourceSeq }) => childCards.get(id)?.ranges ?? (Array.isArray(saved.ranges) ? saved.ranges : [{ startSeq: sourceSeq, endSeq: sourceSeq }]))
      const childEntries = selected.flatMap(({ id, saved, sourceSeq }) => childCards.get(id)?.entries ?? (Array.isArray(saved.entries)
        ? saved.entries.filter(entry => Number.isSafeInteger(entry.seq)).map(entry => ({ seq: entry.seq, type: entry.type }))
        : [{ seq: sourceSeq, type: 'tool/result' }]))
      const ranges = [...new Map(childRanges.map(range => [`${range.startSeq}:${range.endSeq}`, range])).values()].sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq)
      const entries = [...new Map(childEntries.map(entry => [entry.seq, entry])).values()].sort((a, b) => a.seq - b.seq)
      const seq = session.seq
      const matches = () => {
        const surface = new Set(session.surface.nodes)
        return nodes.every(({ event, displayDigest }) =>
          surface.has(event.seq) && messageDigest(session.deriveEventMessage(event)) === displayDigest)
      }
      const beforeSave = checkBeforeAppend(session, check, seq, generation, matches)
      if (beforeSave) throw new Error(beforeSave)
      try {
        transaction(() => save(session, id, anchor, {
          positions: replacements.map((_replacement, index) => seq + index), task: owner, carry: inherited, children, excerpts,
          kind: 'parent', title: typeof title === 'string' && title.trim() ? title.trim() : null,
          conclusion, ranges, entries, benefit: cardBenefit(tokensBefore, tokensAfter),
        }, card))
        state.archivedAttempts.set(anchor, { id, fingerprint })
      } catch (error) {
        ctx.logger?.warn('Context staging parent save failed', error)
        throw new Error('Could not save the parent. The selected cards remain in context.')
      }
      const { reason: canceled, error } = await finishSubmission(session, [id],
        () => checkBeforeAppend(session, check, seq, generation, matches), replacements)
      if (canceled) throw new Error(`${canceled}. Saved parent ${id} remains recorded if it was not removed.`)
      if (error) throw error
      return { id, children, skipped }
    },
  })

  if (toolSet === 'full') ctx.tools.register({
    name: 'context_staging_review',
    description: 'Compare saved and already-read same-source evidence. Never opens temporary files.',
    parameters: {
      type: 'object', required: ['id'], additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Historical card ID.' },
        sourceSeq: { ...sequence, description: 'Phase result event seq.' },
        currentSeq: { ...sequence, description: 'Confirmed same-source result seq. Omit if uncertain or unavailable.' },
        correction: {
          type: 'object', required: ['conclusion', 'change'], additionalProperties: false,
          description: 'Only after evidence review confirms a correction.',
          properties: {
            conclusion: { type: 'string', description: 'Confirmed conclusion.' },
            change: { type: 'string', description: 'Change and justification.' },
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
      if (correction !== undefined && (!active || !settingsFor(session).enabled)) throw new Error('Context staging is disabled')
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
      if (!active || !settingsFor(session).enabled) throw new Error('Context staging is disabled')
      if (isCompressionPaused()) throw new Error(PAUSED_REASON)
      const connection = db()
      const latest = latestCorrection(session, id)
      if (latest?.source_seq === currentSeq && latest.card === cardText(latest.id, updated, [])) {
        return corrected(latest.id)
      }
      const correctionId = `cs-${randomUUID()}`
      connection.exec('BEGIN IMMEDIATE')
      try {
        const recovered = recoveryContent(event, after)
        save(session, correctionId, currentSeq, Array.isArray(recovered) ? { output: recovered } : recovered, cardText(correctionId, updated, []), false)
        connection.prepare(`
          INSERT INTO corrections (session_id, card_id, correction_id) VALUES (?, ?, ?)
          ON CONFLICT(session_id, card_id) DO UPDATE SET correction_id = excluded.correction_id
        `).run(session.id, id, correctionId)
        connection.exec('COMMIT')
      } catch (error) {
        connection.exec('ROLLBACK')
        throw error
      }
      runStorageCheck()
      return corrected(correctionId)
    },
  })

  ctx.tools.register({
    name: 'context_staging_search',
    description: 'Find unknown card IDs. For a known ID use context_staging_read directly.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Exact card ID.' },
        query: { type: 'string', description: 'Keywords or card ID.' },
        page: { type: 'integer', description: '1-based. Default 1.' },
        pageSize: { type: 'integer', description: 'Result limit. Default 5.' },
        offset: { type: 'integer', description: 'Zero-based; overrides page.' },
        maxTokens: { type: 'integer', description: 'Estimated output limit. Default 1000.' },
        type: { type: 'string', description: 'stage, phase, parent or correction.' },
        source: { type: 'string', description: 'tool, phase, merge or review.' },
        task: { type: 'string', description: 'Exact task.' },
        sourceSeq: { type: 'integer', description: 'Original result event seq.' },
        from: { type: 'string', description: 'Inclusive ISO 8601 or epoch ms.' },
        to: { type: 'string', description: 'Inclusive ISO 8601 or epoch ms.' },
        updated: { type: 'boolean', description: 'Has confirmed correction.' },
        corrects: { type: 'string', description: 'Corrected card ID.' },
        reference: { type: 'string', description: 'Related evidence or correction ID.' },
        referenceDirection: { type: 'string', description: 'any (default), referencing or referenced.' },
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
          vector: { type: 'object' },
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
      const connection = db()
      try { ensureSearchSchema(connection) } catch (error) {
        ctx.logger?.warn('Context staging search schema unavailable; scanning saved cards', error)
      }
      if (!searchIndexSynced.has(session.id)) syncSearchIndex(connection, session.id)
      const terms = queryTerms(trimmedQuery)
      const exactQuery = /^cs-[\w-]+$/i
      const isKeywordSearch = Boolean(trimmedQuery) && !explicitId && !exactQuery.test(trimmedQuery)
      const baseSelect = `SELECT card_index.rowid AS idx_rowid, card_index.* FROM card_index
        JOIN snapshots ON snapshots.session_id = card_index.session_id AND snapshots.id = card_index.id`
      const queryIndex = () => {
        let selected
        let mode = 'scan'
        const exactLookup = cardId => connection.prepare(`${baseSelect} WHERE card_index.session_id = ? AND card_index.id = ?`).all(session.id, cardId)
        if (explicitId) selected = exactLookup(explicitId)
        else if (trimmedQuery && exactQuery.test(trimmedQuery)) selected = exactLookup(trimmedQuery)
        else if (trimmedQuery) {
          const expression = ftsQuery(trimmedQuery)
          if (expression) {
            try {
              selected = connection.prepare(`
                SELECT card_index.rowid AS idx_rowid, card_index.* FROM card_fts
                JOIN card_index ON card_index.rowid = card_fts.rowid
                JOIN snapshots ON snapshots.session_id = card_index.session_id AND snapshots.id = card_index.id
                WHERE card_fts MATCH ? AND card_index.session_id = ?
                ORDER BY bm25(card_fts), card_index.created_at DESC, card_index.rowid DESC
              `).all(expression, session.id)
              mode = 'fts'
            } catch (error) {
              ctx.logger?.warn('Context staging full-text query failed; using card scan', error)
            }
          } else selected = []
          if (!selected) {
            selected = connection.prepare(`${baseSelect} WHERE card_index.session_id = ? ORDER BY card_index.created_at DESC, card_index.rowid DESC`)
              .all(session.id).filter(row => terms.every(term => row.search_text.includes(term)))
          }
        } else {
          selected = connection.prepare(`${baseSelect} WHERE card_index.session_id = ? ORDER BY card_index.created_at DESC, card_index.rowid DESC`).all(session.id)
        }
        return { selected, mode }
      }
      let rows
      let searchMode = 'scan'
      let indexUsable = true
      try {
        const found = queryIndex()
        rows = found.selected
        searchMode = found.mode
      } catch (error) {
        ctx.logger?.warn('Context staging search index query failed; repairing from saved cards', error)
        try {
          ensureSearchSchema(connection)
          syncSearchIndex(connection, session.id)
          const found = queryIndex()
          rows = found.selected
          searchMode = found.mode
        } catch (retryError) {
          ctx.logger?.warn('Context staging search index unavailable; scanning saved cards', retryError)
          const fallback = fallbackIndexRows(connection, session.id)
          if (explicitId) rows = fallback.filter(row => row.id === explicitId)
          else if (trimmedQuery && exactQuery.test(trimmedQuery)) rows = fallback.filter(row => row.id === trimmedQuery)
          else if (trimmedQuery) rows = fallback.filter(row => terms.every(term => row.search_text.includes(term)))
          else rows = [...fallback]
          rows.sort((left, right) => (right.created_at ?? -Infinity) - (left.created_at ?? -Infinity) || right.idx_rowid - left.idx_rowid)
          searchMode = 'scan'
          indexUsable = false
        }
      }
      exec.signal?.throwIfAborted()
      let vectorReceipt
      if (indexUsable && isKeywordSearch) {
        triggerBackfill(connection, session.id)
        const semantic = await semanticLookup(connection, session.id, trimmedQuery)
        exec.signal?.throwIfAborted()
        if (semantic.status === 'used') {
          const semanticRows = semantic.rows
          const fused = new Map()
          const addRank = (row, rank) => {
            const score = 1 / (rrfRankOffset + rank)
            const current = fused.get(row.id)
            if (current) {
              current.score += score
              current.order = Math.min(current.order, rank)
            } else fused.set(row.id, { row, score, order: rank })
          }
          rows.forEach((row, index) => addRank(row, index + 1))
          semanticRows.forEach((row, index) => addRank(row, index + 1))
          rows = [...fused.values()]
            .sort((left, right) => right.score - left.score || left.order - right.order)
            .map(entry => entry.row)
          searchMode = 'hybrid'
          vectorReceipt = {
            status: 'used', backend: 'sqlite-vec', model: semantic.model,
            dimensions: semantic.dimensions, matches: semanticRows.length,
          }
        } else {
          vectorReceipt = {
            status: semantic.status,
            ...(embedding.enabled ? { model: embedding.model } : {}),
            reason: semantic.reason,
          }
        }
      }
      const normalizedQuery = ` ${searchTokens(trimmedQuery)} `
      if (isKeywordSearch) {
        const sameTask = new Set(rows.filter(row => taskMatchesQuery(row.task, normalizedQuery)).map(row => row.id))
        rows.sort((left, right) => Number(sameTask.has(right.id)) - Number(sameTask.has(left.id)))
      }
      // Hit rows come from the index query. Ancestors, corrections and children load on demand.
      const metaById = new Map()
      let fallbackAll
      const rememberRow = row => {
        if (!row) return null
        let meta = metaById.get(row.id)
        if (!meta) {
          const refs = JSON.parse(row.refs)
          meta = {
            id: row.id, kind: row.kind, source: row.source, task: row.task, title: row.title,
            conclusion: row.conclusion, carry: JSON.parse(row.carry), refs, corrects: row.corrects,
            children: refs.filter(ref => ref !== row.corrects), createdAt: row.created_at ?? null,
          }
          metaById.set(row.id, meta)
        }
        return meta
      }
      for (const row of rows) rememberRow(row)
      const ensureFallbackMeta = () => {
        if (fallbackAll) return
        fallbackAll = fallbackIndexRows(connection, session.id)
        for (const row of fallbackAll) rememberRow(row)
      }
      const loadMeta = id => {
        if (metaById.has(id)) return metaById.get(id)
        if (!indexUsable) {
          ensureFallbackMeta()
          return metaById.get(id) ?? null
        }
        let row
        try {
          row = connection.prepare(`${baseSelect} WHERE card_index.session_id = ? AND card_index.id = ?`).get(session.id, id)
        } catch (error) {
          ctx.logger?.warn('Context staging related card lookup failed', error)
        }
        return row ? rememberRow(row) : null
      }
      const parentsCache = new Map()
      const parentsOf = id => {
        if (parentsCache.has(id)) return parentsCache.get(id)
        const parents = []
        const collectFallback = () => {
          ensureFallbackMeta()
          for (const meta of metaById.values()) {
            if (meta.children.includes(id)) parents.push({ id: meta.id, createdAt: meta.createdAt })
          }
        }
        if (!indexUsable) collectFallback()
        else {
          try {
            const found = connection.prepare(`${baseSelect} WHERE card_index.session_id = ? AND card_index.id != ?
              AND (card_index.corrects IS NULL OR card_index.corrects != ?)
              AND EXISTS (SELECT 1 FROM json_each(card_index.refs) AS ref WHERE ref.value = ?)`)
              .all(session.id, id, id, id)
            for (const row of found) {
              const meta = rememberRow(row)
              parents.push({ id: meta.id, createdAt: meta.createdAt })
            }
          } catch (error) {
            ctx.logger?.warn('Context staging parent lookup failed; using saved card scan', error)
            collectFallback()
          }
        }
        parents.sort((left, right) => (left.createdAt ?? -Infinity) - (right.createdAt ?? -Infinity) || left.id.localeCompare(right.id))
        const ids = [...new Set(parents.map(parent => parent.id))]
        parentsCache.set(id, ids)
        return ids
      }
      const childrenCache = new Map()
      const existingChildren = meta => {
        if (childrenCache.has(meta.id)) return childrenCache.get(meta.id)
        let children = meta.children
        if (!indexUsable) {
          ensureFallbackMeta()
          children = children.filter(child => metaById.has(child))
        } else if (children.length) {
          try {
            const found = connection.prepare(`SELECT card_index.id AS id FROM card_index
              JOIN snapshots ON snapshots.session_id = card_index.session_id AND snapshots.id = card_index.id
              WHERE card_index.session_id = ? AND card_index.id IN (${children.map(() => '?').join(', ')})`)
              .all(session.id, ...children)
            const existing = new Set(found.map(row => row.id))
            children = children.filter(child => existing.has(child))
          } catch (error) {
            ctx.logger?.warn('Context staging child lookup failed', error)
            children = []
          }
        }
        childrenCache.set(meta.id, children)
        return children
      }
      let hitCorrections = new Map()
      try {
        const hitIds = [...new Set(rows.map(row => row.id))]
        for (let startIndex = 0; startIndex < hitIds.length; startIndex += 400) {
          const chunk = hitIds.slice(startIndex, startIndex + 400)
          const links = connection.prepare(`SELECT card_id, correction_id FROM corrections
            WHERE session_id = ? AND card_id IN (${chunk.map(() => '?').join(', ')})`).all(session.id, ...chunk)
          for (const link of links) {
            if (loadMeta(link.card_id) && loadMeta(link.correction_id)) hitCorrections.set(link.card_id, link.correction_id)
          }
        }
      } catch (error) {
        ctx.logger?.warn('Context staging correction links could not be read for search', error)
      }
      const correctionTargetsCache = new Map()
      const correctionTargetsOf = id => {
        if (correctionTargetsCache.has(id)) return correctionTargetsCache.get(id)
        const targets = []
        try {
          const links = connection.prepare('SELECT card_id FROM corrections WHERE session_id = ? AND correction_id = ?').all(session.id, id)
          for (const link of links) if (loadMeta(link.card_id)) targets.push(link.card_id)
        } catch (error) {
          ctx.logger?.warn('Context staging correction target lookup failed', error)
        }
        correctionTargetsCache.set(id, targets)
        return targets
      }
      const closureCache = new Map()
      const upwardClosure = id => {
        if (closureCache.has(id)) return closureCache.get(id)
        const seen = new Set([id])
        const stack = [id]
        while (stack.length) {
          const current = stack.pop()
          const meta = loadMeta(current)
          if (!meta) continue
          const nextIds = [...parentsOf(current)]
          if (meta.corrects && loadMeta(meta.corrects)) nextIds.push(meta.corrects)
          if (meta.kind === 'correction') nextIds.push(...correctionTargetsOf(current))
          for (const next of nextIds) {
            if (!seen.has(next)) { seen.add(next); stack.push(next) }
          }
        }
        closureCache.set(id, seen)
        return seen
      }
      let referenceMeta
      if (referenceFilter !== undefined) referenceMeta = loadMeta(referenceFilter)
      const filteredRows = rows.filter(row => {
        if (typeFilter !== undefined && row.kind !== typeFilter) return false
        if (sourceFilter !== undefined && row.source !== sourceFilter) return false
        if (taskFilter !== undefined && row.task !== taskFilter) return false
        if (sourceSeqFilter !== undefined && row.source_seq !== sourceSeqFilter) return false
        if ((from !== undefined || to !== undefined) && !Number.isFinite(row.created_at)) return false
        if (from !== undefined && row.created_at < from) return false
        if (to !== undefined && row.created_at > to) return false
        if (args?.updated !== undefined && Boolean(hitCorrections.get(row.id)) !== args.updated) return false
        if (correctsFilter !== undefined && (row.corrects !== correctsFilter || !loadMeta(correctsFilter))) return false
        if (referenceFilter !== undefined) {
          if (!referenceMeta) return false
          const refs = JSON.parse(row.refs)
          const referencing = refs.includes(referenceFilter)
          const referenced = referenceMeta.refs.includes(row.id)
          if (referenceDirection === 'referencing' && !referencing) return false
          if (referenceDirection === 'referenced' && !referenced) return false
          if (referenceDirection === 'any' && !referencing && !referenced) return false
        }
        return true
      })
      const familyRoot = filteredRows.map((_row, index) => index)
      const findFamily = index => {
        let current = index
        while (familyRoot[current] !== current) {
          familyRoot[current] = familyRoot[familyRoot[current]]
          current = familyRoot[current]
        }
        return current
      }
      const unionFamily = (left, right) => {
        const a = findFamily(left)
        const b = findFamily(right)
        if (a !== b) familyRoot[Math.max(a, b)] = Math.min(a, b)
      }
      const nodeOwner = new Map()
      for (let index = 0; index < filteredRows.length; index++) {
        for (const node of upwardClosure(filteredRows[index].id)) {
          if (nodeOwner.has(node)) unionFamily(index, nodeOwner.get(node))
          else nodeOwner.set(node, index)
        }
      }
      const familyOf = new Map(filteredRows.map((row, index) => [row.id, findFamily(index)]))
      const pathCache = new Map()
      const ownershipPath = (id, visiting = new Set()) => {
        if (pathCache.has(id)) return pathCache.get(id)
        if (visiting.has(id)) return [id]
        const meta = loadMeta(id)
        if (!meta) return [id]
        const nextVisiting = new Set(visiting).add(id)
        const parent = parentsOf(id)[0]
        let path
        if (parent) path = [...ownershipPath(parent, nextVisiting), id]
        else if (meta.corrects && loadMeta(meta.corrects)) {
          const correctedPath = ownershipPath(meta.corrects, nextVisiting)
          path = [...correctedPath.slice(0, -1), id]
        } else path = [id]
        pathCache.set(id, path)
        return path
      }
      const ordered = filteredRows.map((row, index) => ({ row, index })).sort((left, right) =>
        ownershipPath(left.row.id).length - ownershipPath(right.row.id).length || left.index - right.index)
      const emitted = []
      const seenByFamily = new Map()
      for (const { row, index } of ordered) {
        const meta = loadMeta(row.id) ?? {
          id: row.id, task: row.task, title: row.title, conclusion: row.conclusion,
          carry: JSON.parse(row.carry), corrects: row.corrects,
          children: JSON.parse(row.refs).filter(ref => ref !== row.corrects),
        }
        const correctionId = hitCorrections.get(row.id)
        let summary
        let uniqueMatches = []
        const familyId = familyOf.get(row.id) ?? row.id
        const seen = seenByFamily.get(familyId) ?? new Map()
        seenByFamily.set(familyId, seen)
        if (isKeywordSearch) {
          const matches = segmentSnippets([meta.task, meta.conclusion, ...meta.carry], terms, 140)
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
        const children = existingChildren(meta)
        const item = {
          id: row.id, type: row.kind, source: row.source,
          ...(row.task ? { task: row.task } : {}),
          title: row.title,
          summary: summary ?? clipText(row.conclusion || row.title, 160),
          path: ownershipPath(row.id),
          ...(Number.isFinite(row.created_at) ? { createdAt: new Date(row.created_at).toISOString() } : {}),
          ...(row.corrects && loadMeta(row.corrects) ? { corrects: row.corrects } : {}),
          ...(correctionId ? { correctionId } : {}),
          ...(children.length ? { children } : {}),
        }
        for (const match of uniqueMatches) seen.set(match.key, item)
        emitted.push({ item, index })
      }
      const indexesById = new Map(emitted.map(({ item, index }) => [item.id, index]))
      const searchRank = ({ item, index }) => {
        const targetIndex = indexesById.get(item.corrects)
        return isKeywordSearch && hitCorrections.get(item.corrects) === item.id && targetIndex !== undefined
          ? Math.min(index, targetIndex - 0.5) : index
      }
      const items = emitted.sort((left, right) => searchRank(left) - searchRank(right)).map(entry => entry.item)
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
          ...(vectorReceipt ? { vector: vectorReceipt } : {}),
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
      if (!results.length && pageItems.length) {
        const empty = buildReceipt([], true, true)
        if (empty.usedTokens > maxTokens) throw new Error('Search token budget is too small for the response envelope')
        throw new Error(`Search token budget ${maxTokens} is too small to return the first result; increase maxTokens or request fewer results`)
      }
      const hasMore = start + results.length < total
      const receipt = buildReceipt(results, truncatedByTokens, hasMore)
      if (receipt.usedTokens > maxTokens) throw new Error('Search token budget is too small for the response envelope')
      if (results.length && results.length === total && !results.some(hit => hit.correctionId || hit.corrects || hit.related?.length)) {
        trackLookup(exec, 'context_staging_search', [{ type: 'text', text: JSON.stringify(receipt) }], results.map(hit => hit.id))
      }
      return receipt
    },
  })
  if (toolSet === 'full') ctx.tools.register({
    name: 'context_staging_backfill',
    description: 'Embed all missing session cards locally. Never reads original history.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        properties: {
          status: { type: 'string' }, model: { type: 'string' }, reason: { type: 'string' },
          requested: { type: 'integer' }, embedded: { type: 'integer' },
          failed: { type: 'integer' }, remaining: { type: 'integer' },
        },
      },
      render: (_args, receipt) => [{ type: 'text', text: JSON.stringify(receipt) }],
    },
    async execute(_args, exec) {
      const session = exec.agent?.session
      if (!session) throw new Error('A session is required')
      exec.signal?.throwIfAborted()
      const connection = db()
      if (!embedding.enabled) {
        return {
          status: 'disabled', reason: embedding.reason, requested: 0, embedded: 0, failed: 0,
          remaining: countMissingCards(connection, session.id),
        }
      }
      const model = embedding.model
      if (!syncEmbeddingSpace(connection)) {
        return {
          status: 'unavailable', model, reason: vectorLoadError, requested: 0, embedded: 0, failed: 0,
          remaining: countMissingCards(connection, session.id),
        }
      }
      const rows = missingCardRows(connection, session.id)
      const waveSize = Math.max(backfillBatchSize, backfillConcurrency)
      let embedded = 0
      let failed = 0
      let failureReason
      for (let start = 0; start < rows.length; start += waveSize) {
        if (exec.signal?.aborted) { failureReason = 'backfill cancelled'; break }
        const wave = rows.slice(start, start + waveSize)
        const outcomes = await Promise.all(wave.map(row => scheduleCardEmbedding(connection, {
          rowid: row.rowid, sessionId: session.id, cardId: row.id, text: row.text, digest: digest(row.text),
        }, { priority: true, foreground: false }) ?? Promise.resolve({ ok: false, reason: 'embedding service unavailable' })))
        for (const outcome of outcomes) {
          if (outcome?.ok) embedded++
          else { failed++; failureReason ||= outcome?.reason ?? 'embedding service unavailable' }
        }
        if (failed > 0) break
      }
      const remaining = countMissingCards(connection, session.id)
      if (failed === 0 && remaining === 0) {
        return { status: 'completed', model, requested: rows.length, embedded, failed, remaining }
      }
      return {
        status: failed > 0 ? (embedded > 0 ? 'partial' : 'unavailable') : 'partial',
        model, reason: failureReason ?? 'some cards remain without vectors',
        requested: rows.length, embedded, failed, remaining,
      }
    },
  })

  ctx.tools.register({
    name: 'context_staging_read',
    description: 'Read omitted historical text by ID directly. For a specific tool result use {id, part} from its n/total marker. Card view only gives the summary.',
    parameters: {
      type: 'object', required: ['id'], additionalProperties: false,
      properties: {
        id: { type: 'string' },
        view: { type: 'string', enum: ['card', 'evidence'] },
        part: { type: 'integer', description: 'Result number from n/total, starting at 1. Omit for all.' },
        selection: {
          ...selectionSchema, required: ['block'],
          description: 'Displayed block or lines. For multiple results use part or sourceSeq.',
        },
      },
    },
    output: { schema: { type: 'array', items: textBlock }, render: (_args, content) => content },
    async execute({ id, view, selection, part }, exec) {
      const session = exec.agent?.session
      if (!session) throw new Error('A session is required')
      await recoveries.get(session)
      const row = db().prepare(`SELECT s.source_seq, s.content, s.card, p.status FROM snapshots AS s
        LEFT JOIN submissions AS p ON p.session_id = s.session_id AND p.id = s.id
        WHERE s.session_id = ? AND s.id = ?`).get(session.id, id)
      if (!row) throw new Error('Saved output ID not found in this session. The historical card may have been deleted.')
      const saved = JSON.parse(row.content)
      const withCorrection = blocks => {
        const correction = latestCorrection(session, id)
        return correction ? [...blocks, { type: 'text', text: `Confirmed correction: ${correction.id}. Read it separately with context_staging_read.` }] : blocks
      }
      const withStatus = blocks => !row.status ? blocks : [...blocks, { type: 'text', text: row.status === 'unsubmitted'
        ? 'Replacement was not submitted. Saved evidence remains available.'
        : 'Replacement outcome is unknown. Saved evidence remains available.' }]
      const returned = (blocks, evidence = true) => {
        const result = withCorrection(blocks)
        // Correction records lack a standalone conclusion and must remain visible.
        if (!row.status && result === blocks && typeof saved.conclusion === 'string') {
          trackLookup(exec, 'context_staging_read', blocks, [id], evidence)
        }
        return result
      }
      if (part !== undefined && (view === 'card' || selection?.sourceSeq !== undefined || saved.children)) {
        throw new Error('Use part for evidence only, without selection.sourceSeq')
      }
      if (view === 'card' || (saved.children && selection === undefined)) {
        const excerpts = saved.children && retainedCardExcerpts(id, saved, row.card)
        const text = excerpts ? cardWithExcerpts(cardText(id, saved.conclusion, saved.carry, saved.children, true), excerpts) : row.card
        return returned(withStatus([{ type: 'text', text }]), false)
      }
      if (selection !== undefined || part !== undefined) {
        let seq = selection?.sourceSeq
        if (part !== undefined) {
          const results = saved.entries?.filter(entry => entry.type === 'tool/result')
          if (!Number.isSafeInteger(part) || part < 1 || part > (results?.length ?? 1)) throw new Error('Unknown evidence part')
          seq = results ? results[part - 1].seq : row.source_seq
        }
        const source = archivedResult(row, saved, seq)
        if (!source) throw new Error('The requested source is not an archived tool result in this card')
        const displayed = await restoreContent(session, source.seq, source.type, source.content)
        if (!selection) return returned(displayed)
        const excerpts = extractDisplay(source.seq, displayed, [selection])
        if (!excerpts) throw new Error('The displayed block or line range is out of bounds')
        return returned([{ type: 'text', text: 'Partial readback. Other displayed blocks or lines may be omitted.' }, ...excerpts])
      }
      if (Array.isArray(saved.entries)) {
        const blocks = []
        for (const { seq, type, content } of saved.entries) {
          blocks.push({ type: 'text', text: `Session event ${seq} (${type})` })
          for (const block of await restoreContent(session, seq, type, content)) {
            blocks.push(isText(block) ? block : { type: 'text', text: JSON.stringify(block) })
          }
        }
        return returned(blocks)
      }
      return returned(await restoreContent(session, row.source_seq, 'tool/result', saved.output ?? saved))
    },
  })
}
