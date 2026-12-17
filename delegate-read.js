import { createHash } from 'node:crypto'
import { displayLines } from './session-files.js'

// Material resolution for context_staging_delegate_read (#128). This module is
// pure logic: the host filesystem and the session's saved-output resolver are
// supplied by the caller, so no path here bypasses the sandbox or re-reads
// another session's evidence.

export const maxDelegateSources = 8

// The host timer limit is Node's maximum setTimeout delay; every deadline
// validator in the plugin shares this one value.
export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1

const idPattern = /^cs-file-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const digestPattern = /^[a-f0-9]{64}$/
const isPart = value => Number.isSafeInteger(value) && value > 0
const isObservation = value => Number.isSafeInteger(value) && value >= 0
const isAborted = (error, signal) => signal?.aborted === true || error?.code === 'FS_ABORTED' || error?.name === 'AbortError'
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex')

// One failure shape for top-level validation, file materials and history materials.
const fail = (kind, message, extra = {}) => ({ ok: false, error: { kind, message, ...extra } })
const rejected = failure => ({ status: 'failed', error: failure.error })

export const utf8Bytes = text => Buffer.byteLength(text, 'utf8')

// A material block is { source, version, textDigest, totalBytes, text, lines, complete }:
// version is the source's verified version (the display digest for saved history, the
// text SHA-256 for workspace files), textDigest is always the SHA-256 of the UTF-8 text,
// lines is the 1-based display line count, and complete is true only when the whole
// source was included (a multi-part saved display resolves one part and is false).

// 1-based display lines using exactly the session-files.js displayLines rule: a
// trailing newline keeps a final empty line, and N is at index N - 1.
export function splitDisplayLines(text) {
  return displayLines(text).map(({ start, end }) => text.slice(start, end))
}

export function countLines(text) {
  return displayLines(text).length
}

function normalizeSource(entry) {
  if (typeof entry === 'string') {
    if (!entry || entry.includes('\0')) return fail('invalid_sources', 'Sources must be non-empty strings without NUL bytes')
    if (entry.startsWith('cs-file-')) {
      if (!idPattern.test(entry)) return fail('invalid_sources', `Invalid saved output ID: ${entry}`)
      return { ok: true, value: { kind: 'card', id: entry } }
    }
    return { ok: true, value: { kind: 'file', path: entry } }
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return fail('invalid_sources', 'Sources must be strings or locator objects')
  if (Object.hasOwn(entry, 'id')) {
    if (Object.keys(entry).some(key => key !== 'id' && key !== 'part')) return fail('invalid_sources', 'A card locator accepts only id and part')
    if (typeof entry.id !== 'string' || !idPattern.test(entry.id)) return fail('invalid_sources', `Invalid saved output ID: ${String(entry.id)}`)
    if (!isPart(entry.part)) return fail('invalid_sources', 'A card locator requires a positive integer part')
    return { ok: true, value: { kind: 'card', id: entry.id, part: entry.part } }
  }
  if (Object.keys(entry).some(key => !['source', 'version', 'observation', 'part'].includes(key))) {
    return fail('invalid_sources', 'A history locator accepts only source, version, observation and part')
  }
  if (typeof entry.source !== 'string' || !entry.source) return fail('invalid_sources', 'A history locator requires a non-empty source')
  if (typeof entry.version !== 'string' || !digestPattern.test(entry.version)) return fail('invalid_sources', 'A history locator requires a SHA-256 version')
  if (!isObservation(entry.observation)) return fail('invalid_sources', 'A history locator requires a non-negative observation')
  if (entry.part !== undefined && !isPart(entry.part)) return fail('invalid_sources', 'A history locator part must be a positive integer')
  return { ok: true, value: { kind: 'selector', source: entry.source, version: entry.version, observation: entry.observation,
    ...(entry.part === undefined ? {} : { part: entry.part }) } }
}

function classifyFsError(error, signal) {
  if (isAborted(error, signal)) return fail('aborted', 'The request was cancelled')
  switch (error?.code) {
    case 'FS_NOT_FOUND': case 'ENOENT': return fail('not_found', 'The requested file does not exist')
    case 'FS_NOT_REGULAR_FILE': case 'EISDIR': return fail('not_regular_file', 'The requested path is not a regular file')
    case 'FS_NOT_TEXT': return fail('binary_content', 'The requested file is not UTF-8 text')
    case 'FS_TOO_LARGE': return fail('window_exceeded', 'The requested file exceeds the input limit')
    case 'FS_PERMISSION_DENIED': case 'FS_SANDBOX_DENIED': case 'EACCES': case 'EPERM':
      return fail('path_denied', 'The requested path was denied by the filesystem policy')
    default: return fail('material_unavailable', error?.message ?? 'The material could not be read')
  }
}

// Workspace files go through ctx.workingDirectory + ctx.fs, the same restricted
// interface as native file tools: resolve -> containment check -> stat -> read.
// Verified read-only against DSH 0.3.0-rc.2:
// @deepseek-ai/dsh-tool-fs/lib/index.js sessionResolveOptions()/localFiles() use
// ctx.workingDirectory.ensure() + ctx.fs.resolve/stat/readText, and the plugin's
// inject list declares ['tools', 'fs', 'systemPrompt', 'workingDirectory']. No
// bare node:fs access to a model-supplied path exists in this module.
async function resolveFileSource(ctx, exec, path, { maxInputBytes, usedBytes, signal }) {
  const fs = ctx?.fs
  if (!fs || typeof fs.resolve !== 'function' || typeof fs.stat !== 'function' || typeof fs.readText !== 'function' ||
      typeof fs.contains !== 'function' || typeof ctx?.workingDirectory?.ensure !== 'function') {
    return fail('material_unavailable', 'Workspace file reading requires the host filesystem and working directory services')
  }
  if (!exec?.agent) return fail('material_unavailable', 'Workspace file reading requires the calling agent')
  let cwd
  try { cwd = await ctx.workingDirectory.ensure(exec.agent, signal) } catch (error) {
    if (isAborted(error, signal)) throw error
    return fail('material_unavailable', `The session working directory is unavailable: ${error?.message ?? error}`)
  }
  if (typeof cwd !== 'string' || !cwd) return fail('material_unavailable', 'The session working directory is unavailable')
  let root, target
  try {
    root = await fs.resolve(cwd, { cwd, signal })
    target = await fs.resolve(path, { cwd, signal })
  } catch (error) { return classifyFsError(error, signal) }
  if (!fs.contains(root, target)) return fail('path_outside_workspace', `${path} is outside the session workspace`)
  let info
  try { info = await fs.stat(target, signal) } catch (error) { return classifyFsError(error, signal) }
  if (!info) return fail('not_found', `${path} does not exist`)
  if (info.type !== 'file') return fail('not_regular_file', `${path} is not a regular file`)
  // Refuse files that cannot fit in the remaining window before buffering them.
  if (Number.isFinite(info.size) && usedBytes + info.size > maxInputBytes) {
    return fail('window_exceeded', `${path} does not fit in the remaining input window`, { maxInputBytes, totalBytes: usedBytes + info.size, usedBytes })
  }
  let text
  try { text = await fs.readText(target, signal) } catch (error) { return classifyFsError(error, signal) }
  if (typeof text !== 'string') return fail('material_unavailable', `${path} could not be decoded as text`)
  if (text.includes('\0')) return fail('binary_content', `${path} contains binary content`)
  const totalBytes = utf8Bytes(text)
  if (usedBytes + totalBytes > maxInputBytes) {
    return fail('window_exceeded', `${path} does not fit in the remaining input window`, { maxInputBytes, totalBytes: usedBytes + totalBytes, usedBytes })
  }
  const digest = sha256(text)
  return { ok: true, material: { source: path, version: digest, textDigest: digest, totalBytes, text, lines: countLines(text), complete: true } }
}

// The saved-output resolver reads local evidence without a signal, so
// cancellation is observed before and after each history resolution.
async function resolveHistoryEntry(exec, entry, resolveHistorySource) {
  const session = exec?.agent?.session
  if (!session) return fail('history_unavailable', 'History materials require the calling session', { reason: 'no_session' })
  if (typeof resolveHistorySource !== 'function') {
    return fail('history_unavailable', 'History materials are unavailable because no saved-output resolver is registered', { reason: 'resolver_missing' })
  }
  let material
  try { material = await resolveHistorySource(session, entry) } catch (error) {
    return fail('history_unavailable', error?.message ?? 'The saved output is unavailable',
      { reason: typeof error?.reason === 'string' ? error.reason : 'unavailable' })
  }
  if (!material || typeof material.text !== 'string') {
    return fail('history_unavailable', 'The saved-output resolver returned no text', { reason: 'invalid_material' })
  }
  if (typeof material.version !== 'string' || !digestPattern.test(material.version)) {
    return fail('history_unavailable', 'The saved-output resolver returned no verified version', { reason: 'invalid_material' })
  }
  const text = material.text
  const fallback = entry.kind === 'card' ? entry.id : entry.source
  const source = typeof material.source === 'string' && material.source ? material.source : fallback
  return { ok: true, material: { source, version: material.version, textDigest: sha256(text), totalBytes: utf8Bytes(text), text,
    lines: countLines(text), complete: material.complete === true } }
}

// Resolve 1..8 sources into versioned material blocks, stopping before reading a
// later source once the accumulated window is exceeded. Nothing is truncated or split.
export async function resolveSources(sources, { task = '', maxInputBytes, ctx, exec, resolveHistorySource, signal = exec?.signal } = {}) {
  if (!Array.isArray(sources) || sources.length < 1 || sources.length > maxDelegateSources) {
    return rejected(fail('invalid_sources', `Provide 1 to ${maxDelegateSources} sources`))
  }
  if (typeof task !== 'string') return rejected(fail('invalid_task', 'The task must be a string'))
  if (!Number.isSafeInteger(maxInputBytes) || maxInputBytes <= 0) return rejected(fail('invalid_limit', 'maxInputBytes must be a positive integer'))
  const entries = []
  for (const [index, source] of sources.entries()) {
    const normalized = normalizeSource(source)
    if (!normalized.ok) return rejected({ ...normalized, error: { ...normalized.error, index } })
    entries.push(normalized.value)
  }
  const taskBytes = utf8Bytes(task)
  const materials = []
  let usedBytes = taskBytes
  for (const [index, entry] of entries.entries()) {
    if (signal?.aborted) return rejected(fail('aborted', 'The request was cancelled'))
    const label = entry.kind === 'file' ? entry.path : entry.kind === 'card' ? entry.id : entry.source
    let resolved
    try {
      resolved = entry.kind === 'file'
        ? await resolveFileSource(ctx, exec, entry.path, { maxInputBytes, usedBytes, signal })
        : await resolveHistoryEntry(exec, entry, resolveHistorySource)
    } catch (error) {
      if (isAborted(error, signal)) return rejected(fail('aborted', 'The request was cancelled'))
      return rejected(fail('material_unavailable', error?.message ?? 'The material could not be read', { index, source: label }))
    }
    if (signal?.aborted) return rejected(fail('aborted', 'The request was cancelled'))
    if (!resolved.ok) {
      const error = { ...resolved.error, index, source: label }
      if (error.kind === 'window_exceeded') {
        error.taskBytes = taskBytes
        error.remaining = entries.length - index - 1
      }
      return rejected({ ok: false, error })
    }
    materials.push(resolved.material)
    usedBytes += resolved.material.totalBytes
    if (usedBytes > maxInputBytes) {
      return rejected(fail('window_exceeded', `Sources and task total ${usedBytes} UTF-8 bytes so far, over the ${maxInputBytes} byte limit`, {
        maxInputBytes, totalBytes: usedBytes, taskBytes, remaining: entries.length - index - 1,
      }))
    }
  }
  return { status: 'ok', materials, taskBytes, totalBytes: usedBytes }
}

// Keeps the session-files seam and the later tool registration in one object.
export function createDelegateSources() {
  let resolveHistorySource
  return {
    registerHistoryResolver(resolver) {
      if (resolver !== undefined && typeof resolver !== 'function') throw new Error('A history resolver must be a function')
      resolveHistorySource = resolver
    },
    resolve(sources, options = {}) {
      // An explicit option always wins; the slot only supplies a missing resolver.
      return resolveSources(sources, options.resolveHistorySource !== undefined || resolveHistorySource === undefined
        ? options
        : { ...options, resolveHistorySource })
    },
  }
}
