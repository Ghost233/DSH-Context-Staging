import { createHash } from 'node:crypto'

// Material resolution for context_staging_delegate_read (#128). This module is
// pure logic: the host filesystem and the session's saved-output resolver are
// supplied by the caller, so no path here bypasses the sandbox or re-reads
// another session's evidence.

export const maxDelegateSources = 8

const idPattern = /^cs-file-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const digestPattern = /^[a-f0-9]{64}$/
const isPart = value => Number.isSafeInteger(value) && value > 0
const isObservation = value => Number.isSafeInteger(value) && value >= 0
const isAborted = (error, signal) => signal?.aborted === true || error?.code === 'FS_ABORTED' || error?.name === 'AbortError'
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex')

export const utf8Bytes = text => Buffer.byteLength(text, 'utf8')

// A material block is { source, version, totalBytes, text, lines, complete }:
// version is the SHA-256 of the UTF-8 text (reproducible from the block), lines
// is the 1-based displayed line count, and complete is true only when the whole
// source was included (a multi-part saved display resolves one part and is false).

// Number of displayed lines, counted like the rest of the plugin: CRLF, CR and
// LF each end one line, and a trailing newline does not add an empty line.
export function countLines(text) {
  if (!text) return 0
  let count = 0
  for (const _ of text.matchAll(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g)) count++
  return count
}

function normalizeSource(entry) {
  if (typeof entry === 'string') {
    if (!entry || entry.includes('\0')) return { error: 'Sources must be non-empty strings without NUL bytes' }
    if (entry.startsWith('cs-file-')) {
      if (!idPattern.test(entry)) return { error: `Invalid saved output ID: ${entry}` }
      return { value: { kind: 'card', id: entry } }
    }
    return { value: { kind: 'file', path: entry } }
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { error: 'Sources must be strings or locator objects' }
  if (Object.hasOwn(entry, 'id')) {
    if (Object.keys(entry).some(key => key !== 'id' && key !== 'part')) return { error: 'A card locator accepts only id and part' }
    if (typeof entry.id !== 'string' || !idPattern.test(entry.id)) return { error: `Invalid saved output ID: ${String(entry.id)}` }
    if (!isPart(entry.part)) return { error: 'A card locator requires a positive integer part' }
    return { value: { kind: 'card', id: entry.id, part: entry.part } }
  }
  if (Object.keys(entry).some(key => !['source', 'version', 'observation', 'part'].includes(key))) {
    return { error: 'A history locator accepts only source, version, observation and part' }
  }
  if (typeof entry.source !== 'string' || !entry.source) return { error: 'A history locator requires a non-empty source' }
  if (typeof entry.version !== 'string' || !digestPattern.test(entry.version)) return { error: 'A history locator requires a SHA-256 version' }
  if (!isObservation(entry.observation)) return { error: 'A history locator requires a non-negative observation' }
  if (entry.part !== undefined && !isPart(entry.part)) return { error: 'A history locator part must be a positive integer' }
  return { value: { kind: 'selector', source: entry.source, version: entry.version, observation: entry.observation,
    ...(entry.part === undefined ? {} : { part: entry.part }) } }
}

function classifyFsError(error, signal) {
  const failed = (kind, message) => ({ ok: false, error: { kind, message } })
  if (isAborted(error, signal)) return failed('aborted', 'The request was cancelled')
  switch (error?.code) {
    case 'FS_NOT_FOUND': case 'ENOENT': return failed('not_found', 'The requested file does not exist')
    case 'FS_NOT_REGULAR_FILE': case 'EISDIR': return failed('not_regular_file', 'The requested path is not a regular file')
    case 'FS_NOT_TEXT': return failed('binary_content', 'The requested file is not UTF-8 text')
    case 'FS_TOO_LARGE': return failed('window_exceeded', 'The requested file exceeds the input limit')
    case 'FS_PERMISSION_DENIED': case 'FS_SANDBOX_DENIED': case 'EACCES': case 'EPERM':
      return failed('path_denied', 'The requested path was denied by the filesystem policy')
    default: return failed('material_unavailable', error?.message ?? 'The material could not be read')
  }
}

// Workspace files go through ctx.workingDirectory + ctx.fs, the same restricted
// interface as native file tools: resolve -> containment check -> stat -> read.
// Verified read-only against DSH 0.3.0-rc.2:
// @deepseek-ai/dsh-tool-fs/lib/index.js sessionResolveOptions()/localFiles() use
// ctx.workingDirectory.ensure() + ctx.fs.resolve/stat/readText, and the plugin's
// inject list declares ['tools', 'fs', 'systemPrompt', 'workingDirectory']. No
// bare node:fs access to a model-supplied path exists in this module.
async function resolveFileSource(ctx, exec, path, { maxInputBytes, taskBytes, signal }) {
  const failed = (kind, message, extra = {}) => ({ ok: false, error: { kind, message, ...extra } })
  const fs = ctx?.fs
  if (!fs || typeof fs.resolve !== 'function' || typeof fs.stat !== 'function' || typeof fs.readText !== 'function' ||
      typeof fs.contains !== 'function' || typeof ctx?.workingDirectory?.ensure !== 'function') {
    return failed('material_unavailable', 'Workspace file reading requires the host filesystem and working directory services')
  }
  if (!exec?.agent) return failed('material_unavailable', 'Workspace file reading requires the calling agent')
  let cwd
  try { cwd = await ctx.workingDirectory.ensure(exec.agent, signal) } catch (error) {
    if (isAborted(error, signal)) throw error
    return failed('material_unavailable', `The session working directory is unavailable: ${error?.message ?? error}`)
  }
  if (typeof cwd !== 'string' || !cwd) return failed('material_unavailable', 'The session working directory is unavailable')
  let root, target
  try {
    root = await fs.resolve(cwd, { cwd, signal })
    target = await fs.resolve(path, { cwd, signal })
  } catch (error) { return classifyFsError(error, signal) }
  if (!fs.contains(root, target)) return failed('path_outside_workspace', `${path} is outside the session workspace`)
  let info
  try { info = await fs.stat(target, signal) } catch (error) { return classifyFsError(error, signal) }
  if (!info) return failed('not_found', `${path} does not exist`)
  if (info.type !== 'file') return failed('not_regular_file', `${path} is not a regular file`)
  // Refuse oversized files before buffering them into the delegate window.
  if (Number.isFinite(info.size) && info.size + taskBytes > maxInputBytes) {
    return failed('window_exceeded', `${path} alone exceeds the input limit`, { maxInputBytes, totalBytes: info.size + taskBytes, taskBytes })
  }
  let text
  try { text = await fs.readText(target, signal) } catch (error) { return classifyFsError(error, signal) }
  if (typeof text !== 'string') return failed('material_unavailable', `${path} could not be decoded as text`)
  if (text.includes('\0')) return failed('binary_content', `${path} contains binary content`)
  const totalBytes = utf8Bytes(text)
  if (totalBytes + taskBytes > maxInputBytes) {
    return failed('window_exceeded', `${path} alone exceeds the input limit`, { maxInputBytes, totalBytes: totalBytes + taskBytes, taskBytes })
  }
  return { ok: true, material: { source: path, version: sha256(text), totalBytes, text, lines: countLines(text), complete: true } }
}

// The saved-output resolver reads local evidence without a signal, so
// cancellation is observed before and after each history resolution.
async function resolveHistoryEntry(exec, entry, resolveHistorySource) {
  const failed = (reason, message) => ({ ok: false, error: { kind: 'history_unavailable', reason, message } })
  const session = exec?.agent?.session
  if (!session) return failed('no_session', 'History materials require the calling session')
  if (typeof resolveHistorySource !== 'function') {
    return failed('resolver_missing', 'History materials are unavailable because no saved-output resolver is registered')
  }
  let material
  try { material = await resolveHistorySource(session, entry) } catch (error) {
    return failed(typeof error?.reason === 'string' ? error.reason : 'unavailable', error?.message ?? 'The saved output is unavailable')
  }
  if (!material || typeof material.text !== 'string') return failed('invalid_material', 'The saved-output resolver returned no text')
  const text = material.text
  const fallback = entry.kind === 'card' ? entry.id : entry.source
  const source = typeof material.source === 'string' && material.source ? material.source : fallback
  return { ok: true, material: { source, version: sha256(text), totalBytes: utf8Bytes(text), text,
    lines: countLines(text), complete: material.complete === true } }
}

// Resolve 1..8 sources into versioned material blocks, then enforce the whole
// input window (materials plus task). Nothing is truncated or split.
export async function resolveSources(sources, { task = '', maxInputBytes, ctx, exec, resolveHistorySource, signal = exec?.signal } = {}) {
  const failed = (kind, message, extra = {}) => ({ status: 'failed', error: { kind, message, ...extra } })
  if (!Array.isArray(sources) || sources.length < 1 || sources.length > maxDelegateSources) {
    return failed('invalid_sources', `Provide 1 to ${maxDelegateSources} sources`)
  }
  if (typeof task !== 'string') return failed('invalid_task', 'The task must be a string')
  if (!Number.isSafeInteger(maxInputBytes) || maxInputBytes <= 0) return failed('invalid_limit', 'maxInputBytes must be a positive integer')
  const entries = []
  for (const [index, source] of sources.entries()) {
    const normalized = normalizeSource(source)
    if (normalized.error) return failed('invalid_sources', normalized.error, { index })
    entries.push(normalized.value)
  }
  const taskBytes = utf8Bytes(task)
  const materials = []
  for (const [index, entry] of entries.entries()) {
    if (signal?.aborted) return failed('aborted', 'The request was cancelled')
    const label = entry.kind === 'file' ? entry.path : entry.kind === 'card' ? entry.id : entry.source
    let resolved
    try {
      resolved = entry.kind === 'file'
        ? await resolveFileSource(ctx, exec, entry.path, { maxInputBytes, taskBytes, signal })
        : await resolveHistoryEntry(exec, entry, resolveHistorySource)
    } catch (error) {
      if (isAborted(error, signal)) return failed('aborted', 'The request was cancelled')
      return failed('material_unavailable', error?.message ?? 'The material could not be read', { index, source: label })
    }
    if (signal?.aborted) return failed('aborted', 'The request was cancelled')
    if (!resolved.ok) return { status: 'failed', error: { ...resolved.error, index, source: label } }
    materials.push(resolved.material)
  }
  const totalBytes = taskBytes + materials.reduce((sum, material) => sum + material.totalBytes, 0)
  if (totalBytes > maxInputBytes) {
    return failed('window_exceeded', `Sources and task total ${totalBytes} UTF-8 bytes, over the ${maxInputBytes} byte limit`, {
      maxInputBytes, totalBytes, taskBytes,
      sources: materials.map(material => ({ source: material.source, totalBytes: material.totalBytes })),
    })
  }
  return { status: 'ok', materials, taskBytes, totalBytes }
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
      return resolveSources(sources, { ...options, resolveHistorySource })
    },
  }
}
