import { MAX_TIMER_DELAY_MS, splitDisplayLines, utf8Bytes } from './delegate-read.js'

// Optional JEV material screening for delegated reading (#139). The main model
// still sees one context_staging_delegate_read tool: this module only decides
// which resolved material lines are worth sending to the auxiliary model. It
// performs at most one SystemOne request, never retries, and always falls back
// to the complete material when the screening cannot be trusted.

export const jevDefaults = {
  enabled: false,
  endpoint: 'http://127.0.0.1:3425/v1/systemone',
  model: 'group/jev',
  apiKeyEnv: 'MAGPIE_GATEWAY_KEY',
  timeoutMs: 30_000,
  minInputBytes: 16_384,
  chunkBytes: 4_096,
  maxCandidates: 32,
}

const jevKeys = new Set(Object.keys(jevDefaults))
const jevLimits = ['timeoutMs', 'minInputBytes', 'chunkBytes', 'maxCandidates']
// URL.hostname keeps the brackets on IPv6, so '[::1]' is the reachable spelling.
const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]'])
const choices = new Set(['include', 'exclude', 'uncertain'])

// Upstream usage arrives in both host camelCase and provider snake_case. Keep
// only the six finite host TokenUsage fields so billing metadata (cost,
// is_byok, cost_details) stays out of the main model context (#144, #151);
// when one object carries both spellings, camelCase wins.
const usageAliases = {
  input_tokens: 'inputTokens', output_tokens: 'outputTokens', total_tokens: 'totalTokens',
  cache_read_tokens: 'cacheReadTokens', cache_write_tokens: 'cacheWriteTokens', reasoning_tokens: 'reasoningTokens',
}
const usageKeys = new Set(Object.values(usageAliases))
const isFiniteNumber = value => typeof value === 'number' && Number.isFinite(value)
const nonEmptyTarget = target => (target && typeof target === 'object' && Object.keys(target).length ? target : undefined)

// Sum host TokenUsage fields across calls; pass target=undefined to normalize one object.
// totalTokens is derived only when both inputTokens and outputTokens were reported and no
// call supplied a total.
export function mergeUsage(target, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return nonEmptyTarget(target)
  const merged = { ...(target ?? {}) }
  let added = false
  for (const [rawKey, item] of Object.entries(value)) {
    const key = usageAliases[rawKey] ?? rawKey
    if (!usageKeys.has(key)) continue
    if (usageAliases[rawKey] && isFiniteNumber(value[key])) continue
    if (isFiniteNumber(item)) {
      merged[key] = (merged[key] ?? 0) + item
      added = true
    }
  }
  if (!added) return nonEmptyTarget(target)
  if (merged.totalTokens === undefined && isFiniteNumber(merged.inputTokens) && isFiniteNumber(merged.outputTokens)) {
    merged.totalTokens = merged.inputTokens + merged.outputTokens
  }
  return merged
}

// A JEV endpoint is local by contract: no credentials, query or fragment, and
// only a loopback host, so material never leaves the machine by accident.
function validateEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || !endpoint.trim()) return false
  let url
  try { url = new URL(endpoint) } catch { return false }
  return (url.protocol === 'http:' || url.protocol === 'https:') &&
    !url.username && !url.password && !url.search && !url.hash && loopbackHosts.has(url.hostname)
}

// Resolve the nested delegateRead.jev object. Every invalid field is a startup
// error instead of a silent default, matching the rest of delegateRead.
export function resolveJevSettings(value) {
  if (value === undefined) return { ...jevDefaults }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('delegateRead.jev must be an object')
  // Reject class instances (Date, Map, ...): only a plain bag of known keys is a
  // configuration object, and its prototype must be Object.prototype or null.
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) throw new Error('delegateRead.jev must be a plain object')
  const unknown = Object.keys(value).find(key => !jevKeys.has(key))
  if (unknown) throw new Error(`Unknown delegateRead.jev setting: ${unknown}`)
  const settings = { ...jevDefaults, ...value }
  if (typeof settings.enabled !== 'boolean') throw new Error('delegateRead.jev.enabled must be boolean')
  if (!validateEndpoint(settings.endpoint)) {
    throw new Error('delegateRead.jev.endpoint must be a loopback HTTP(S) URL without credentials, query or hash')
  }
  for (const key of ['model', 'apiKeyEnv']) {
    if (typeof settings[key] !== 'string' || !settings[key].trim()) throw new Error(`delegateRead.jev.${key} must be a non-empty string`)
  }
  for (const key of jevLimits) {
    if (!Number.isSafeInteger(settings[key]) || settings[key] <= 0) throw new Error(`delegateRead.jev.${key} must be a positive integer`)
  }
  if (settings.timeoutMs > MAX_TIMER_DELAY_MS) throw new Error(`delegateRead.jev.timeoutMs must not exceed ${MAX_TIMER_DELAY_MS}`)
  if (settings.chunkBytes < 512) throw new Error('delegateRead.jev.chunkBytes must be at least 512')
  if (settings.maxCandidates > 64) throw new Error('delegateRead.jev.maxCandidates must not exceed 64')
  return settings
}

// Group numbered display lines into contiguous chunks under a UTF-8 byte
// budget. A single line is never split: an oversized line is its own chunk.
// Shared by material screening and the review of screened-away ranges.
export function chunkLines(lines, { limit, from = 1, to = lines.length, onChunk }) {
  let chunkStart = from
  let parts = []
  let bytes = 0
  const flush = endLine => {
    if (!parts.length) return
    const text = parts.join('\n')
    onChunk({ startLine: chunkStart, endLine, text, bytes: utf8Bytes(text) })
    parts = []
    bytes = 0
  }
  for (let number = from; number <= to; number += 1) {
    const line = lines[number - 1]
    const lineBytes = utf8Bytes(line)
    if (parts.length && bytes + 1 + lineBytes > limit) {
      flush(number - 1)
      chunkStart = number
    }
    bytes += (parts.length ? 1 : 0) + lineBytes
    parts.push(line)
  }
  flush(to)
}

// Split each material into contiguous display-line chunks. splitDisplayLines
// drops line terminators like a display does, so a chunk rejoins its lines
// with "\n". Ids are m<material>-c<n> and line numbers stay 1-based display
// lines.
export function chunkMaterials(materials, { chunkBytes = jevDefaults.chunkBytes } = {}) {
  const limit = Number.isSafeInteger(chunkBytes) && chunkBytes > 0 ? chunkBytes : jevDefaults.chunkBytes
  const chunks = []
  materials.forEach((material, materialIndex) => {
    let index = 0
    chunkLines(splitDisplayLines(material.text), { limit, onChunk: ({ startLine, endLine, text, bytes }) => {
      chunks.push({ id: `m${materialIndex + 1}-c${++index}`, source: material.source, version: material.version,
        startLine, endLine, text, bytes })
    } })
  })
  return chunks
}

const anchorPatterns = [
  /\b(?:WARN|WARNING|NOTICE|ERROR|FATAL|CRITICAL)\b/,
  /\bhidden\b/,
  /\bE\d{3,}\b/,
]
// Schema words appear in almost every task; treating them as anchors would
// disable screening for ordinary delegated reads.
const schemaWords = new Set(['source', 'version', 'line', 'quote', 'status', 'summary', 'evidence', 'gaps', 'json', 'true', 'false'])

function taskAnchors(task) {
  if (typeof task !== 'string') return []
  const anchors = new Set()
  for (const match of task.matchAll(/"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`/g)) {
    const literal = match[1] ?? match[2] ?? match[3]
    if (literal?.trim()) anchors.add(literal)
  }
  for (const match of task.matchAll(/[A-Za-z0-9_./-]{4,}/g)) {
    const token = match[0]
    if (!/[_.\/\d]/.test(token) || schemaWords.has(token.toLowerCase())) continue
    anchors.add(token)
  }
  return [...anchors]
}

// Deterministic anchors are never given to JEV for eviction: log/error markers,
// hidden markers, and literals or technical identifiers the task cites.
export function findAnchorChunks(chunks, task) {
  const anchors = new Set()
  const literals = taskAnchors(task)
  for (const chunk of chunks) {
    if (anchorPatterns.some(pattern => pattern.test(chunk.text)) || literals.some(literal => chunk.text.includes(literal))) {
      anchors.add(chunk.id)
    }
  }
  return anchors
}

const instructions = 'The program has already kept every line with an error level (WARN, WARNING, NOTICE, ERROR, FATAL, CRITICAL), a hidden marker, an error code, or a keyword explicitly named in the task; those anchors are not among these candidates, so do not try to select them again. ' +
  'Judge only whether each remaining candidate contains other facts, context or anomalies needed to answer this specific task. ' +
  'Choose exclude for repeated heartbeats, routine debug output or template lines that cannot change the answer, include for concrete facts or necessary context, and uncertain when you cannot decide.'
const criteria = {
  include: 'The candidate directly helps answer the task.',
  exclude: 'The candidate is clearly irrelevant to the task and can be omitted safely.',
  uncertain: 'The candidate may matter but cannot be judged confidently; keep it.',
}

function elapsedSince(started) { return Date.now() - started }

function failure(reason, started, extra = {}) {
  return { ok: false, reason, elapsedMs: elapsedSince(started), ...extra }
}

// One POST to the SystemOne endpoint. Caller cancellation and the request
// deadline share one controller; the timer and listener are always released.
// Material screening and the internal JEV review share this transport so the
// timeout, abort and response checks exist once.
export async function requestSystemOne({ endpoint, model, apiKeyEnv, timeoutMs, state, questions, maxInputBytes, fetchImpl = globalThis.fetch, signal, env = globalThis.process?.env ?? {} }) {
  const started = Date.now()
  if (typeof fetchImpl !== 'function') return failure('fetch_unavailable', started, { message: 'fetch is not available' })
  const body = JSON.stringify({ model, state, questions })
  if (Number.isSafeInteger(maxInputBytes) && maxInputBytes > 0 && utf8Bytes(body) > maxInputBytes) {
    return failure('window_exceeded', started, { message: `The SystemOne payload (${utf8Bytes(body)} bytes) exceeds maxInputBytes (${maxInputBytes})` })
  }
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
  timer?.unref?.()
  const forward = () => controller.abort(signal?.reason)
  if (signal?.aborted) forward()
  else signal?.addEventListener('abort', forward, { once: true })
  try {
    const key = env?.[apiKeyEnv] || 'magpie'
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body,
      signal: controller.signal,
    })
    if (timedOut) return failure('timeout', started, { message: 'The SystemOne request timed out' })
    if (signal?.aborted) return failure('aborted', started, { message: 'The request was cancelled' })
    const status = response?.status
    if (!Number.isInteger(status) || status < 200 || status >= 300) {
      return failure('http', started, { status, message: `SystemOne returned HTTP ${status ?? 'unknown'}` })
    }
    const contentType = response.headers?.get?.('content-type') ?? ''
    if (/text\/event-stream/i.test(contentType)) return failure('protocol', started, { message: 'SystemOne returned an SSE response' })
    let value
    try { value = await response.json() } catch { return failure('protocol', started, { message: 'SystemOne returned invalid JSON' }) }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return failure('protocol', started, { message: 'SystemOne returned non-object JSON' })
    return { ok: true, value, elapsedMs: elapsedSince(started) }
  } catch (error) {
    if (timedOut) return failure('timeout', started, { message: 'The SystemOne request timed out' })
    if (signal?.aborted || error?.name === 'AbortError') return failure('aborted', started, { message: 'The request was cancelled' })
    return failure('network', started, { message: error?.message ?? 'The SystemOne request failed' })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', forward)
  }
}

export function buildScreeningPayload(chunks, task, settings, anchorCount = 0) {
  return {
    model: settings.model,
    state: { task, alreadyKeptAnchors: anchorCount, candidates: chunks.map(({ id, source, version, startLine, endLine, text, bytes }) => ({ id, source, version, startLine, endLine, text, bytes })) },
    questions: Object.fromEntries(chunks.map(chunk => [chunk.id, { type: 'choice', instructions, criteria }])),
  }
}

export async function requestJevScreening({ chunks, task, settings, maxInputBytes, fetchImpl = globalThis.fetch, signal, anchorCount = 0, env = globalThis.process?.env ?? {} }) {
  const sent = await requestSystemOne({
    endpoint: settings.endpoint, model: settings.model, apiKeyEnv: settings.apiKeyEnv, timeoutMs: settings.timeoutMs,
    ...buildScreeningPayload(chunks, task, settings, anchorCount),
    maxInputBytes, fetchImpl, signal, env,
  })
  if (!sent.ok) return sent
  const answers = sent.value.answers
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
    return { ok: false, reason: 'protocol', message: 'JEV returned no answers', elapsedMs: sent.elapsedMs }
  }
  const resolved = {}
  for (const chunk of chunks) {
    const choice = answers[chunk.id]?.choice
    if (!choices.has(choice)) return { ok: false, reason: 'protocol', message: `JEV returned no valid answer for ${chunk.id}`, elapsedMs: sent.elapsedMs }
    resolved[chunk.id] = choice
  }
  const usage = mergeUsage(undefined, sent.value.usage)
  return { ok: true, choices: resolved, elapsedMs: sent.elapsedMs,
    ...(typeof sent.value.model === 'string' ? { responseModel: sent.value.model } : {}),
    ...(usage === undefined ? {} : { usage }) }
}

// Merge anchored and JEV-kept chunks back into per-material line ranges. Only an
// explicit exclude of a non-anchor chunk can drop lines; every uncertainty and
// every failure keeps the full material.
export async function filterDelegateMaterials(materials, { task = '', settings, fetchImpl = globalThis.fetch, signal, env } = {}) {
  const jev = settings?.jev ?? jevDefaults
  const inputBytesBefore = materials.reduce((sum, material) => sum + utf8Bytes(material.text), 0)
  const metrics = { called: false, requestedModel: jev.model, candidateCount: 0, anchorCount: 0, includedCount: 0,
    uncertainCount: 0, excludedCount: 0, inputBytesBefore, inputBytesAfter: inputBytesBefore, elapsedMs: 0 }
  const full = () => ({ materials, gaps: [] })
  if (jev.enabled !== true) return { mode: 'disabled', ...full(), metrics }
  const chunks = chunkMaterials(materials, { chunkBytes: jev.chunkBytes })
  if (inputBytesBefore <= jev.minInputBytes || chunks.length <= 2) {
    return { mode: 'skipped', reason: 'small_material', ...full(), metrics }
  }
  const anchored = findAnchorChunks(chunks, task)
  metrics.anchorCount = anchored.size
  if (anchored.size === chunks.length) return { mode: 'skipped', reason: 'all_anchored', ...full(), metrics }
  const candidates = chunks.filter(chunk => !anchored.has(chunk.id))
  metrics.candidateCount = candidates.length
  if (candidates.length > jev.maxCandidates) {
    return { mode: 'fallback', reason: 'too_many_candidates', fallbackReason: 'too_many_candidates', ...full(), metrics }
  }
  const kept = new Set(anchored)
  // Never send a screening payload larger than the caller's input budget:
  // keep the fitting prefix of candidates and conservatively keep the rest.
  let boundedCandidates = candidates
  if (Number.isSafeInteger(settings?.maxInputBytes) && settings.maxInputBytes > 0) {
    boundedCandidates = []
    for (const candidate of candidates) {
      // Measure the exact JSON.stringify body including this candidate's
      // repeated instructions/criteria in questions.
      const trial = [...boundedCandidates, candidate]
      if (utf8Bytes(JSON.stringify(buildScreeningPayload(trial, task, jev, anchored.size))) > settings.maxInputBytes) break
      boundedCandidates.push(candidate)
    }
    if (boundedCandidates.length === 0) {
      metrics.fallbackReason = 'window_exceeded'
      return { mode: 'fallback', reason: 'window_exceeded', fallbackReason: 'window_exceeded', ...full(), metrics }
    }
    for (const chunk of candidates.slice(boundedCandidates.length)) kept.add(chunk.id)
  }
  const screening = await requestJevScreening({ chunks: boundedCandidates, task, settings: jev, maxInputBytes: settings?.maxInputBytes, fetchImpl, signal, anchorCount: anchored.size, env })
  metrics.called = true
  metrics.elapsedMs = screening.elapsedMs
  if (screening.responseModel !== undefined) metrics.responseModel = screening.responseModel
  if (screening.usage !== undefined) metrics.usage = screening.usage
  if (!screening.ok) {
    metrics.fallbackReason = screening.reason
    return { mode: 'fallback', reason: screening.reason, fallbackReason: screening.reason, ...full(), metrics }
  }
  for (const chunk of boundedCandidates) {
    const choice = screening.choices[chunk.id]
    if (choice === 'exclude') { metrics.excludedCount += 1; continue }
    if (choice === 'uncertain') metrics.uncertainCount += 1
    kept.add(chunk.id)
  }
  metrics.includedCount = kept.size
  // Excluding every candidate is ideal when anchors kept the relevant lines;
  // fall back only when nothing at all would reach the auxiliary model.
  if (kept.size === 0) {
    metrics.fallbackReason = 'all_excluded'
    return { mode: 'fallback', reason: 'all_excluded', fallbackReason: 'all_excluded', ...full(), metrics }
  }
  const filteredMaterials = []
  const gaps = []
  let omittedAny = false
  let inputBytesAfter = 0
  materials.forEach((material, materialIndex) => {
    const prefix = `m${materialIndex + 1}-c`
    const own = chunks.filter(chunk => chunk.id.startsWith(prefix))
    const ranges = []
    for (const chunk of own) {
      if (!kept.has(chunk.id)) continue
      const previous = ranges.at(-1)
      if (previous && chunk.startLine <= previous[1] + 1) previous[1] = Math.max(previous[1], chunk.endLine)
      else ranges.push([chunk.startLine, chunk.endLine])
    }
    const omittedRanges = []
    let next = 1
    for (const [start, end] of ranges) {
      if (start > next) omittedRanges.push([next, start - 1])
      next = end + 1
    }
    if (next <= material.lines) omittedRanges.push([next, material.lines])
    if (!omittedRanges.length) {
      filteredMaterials.push(material)
      inputBytesAfter += material.totalBytes
      return
    }
    omittedAny = true
    // Each contiguous kept range is one block of display lines joined with \n.
    // Summing per range avoids inventing a separator at an omitted boundary.
    const display = splitDisplayLines(material.text)
    const includedBytes = ranges.reduce((sum, [start, end]) =>
      sum + utf8Bytes(display.slice(start - 1, end).join('\n')), 0)
    inputBytesAfter += includedBytes
    filteredMaterials.push({ ...material, includedRanges: ranges, omittedRanges, includedBytes })
    const rangesText = omittedRanges.map(([start, end]) => `${start}-${end}`).join(', ')
    gaps.push(`JEV screening omitted unselected lines ${rangesText} of ${JSON.stringify(material.source)}; those lines were not read by the auxiliary model.`)
  })
  metrics.inputBytesAfter = inputBytesAfter
  // Nothing was dropped: the material is complete, so report it as skipped
  // with a reason instead of pretending a filter happened.
  if (!omittedAny) return { mode: 'skipped', reason: 'no_omissions', ...full(), metrics }
  return { mode: 'filtered', materials: filteredMaterials, gaps, metrics }
}
