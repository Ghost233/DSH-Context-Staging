import { lstat, readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

// Experimental controls, not a production authorization boundary or product API.
// This prototype checks static paths only; it does not protect against concurrent filesystem changes.
export function createFileAccess({ root, session, paths }) {
  const allowed = new Set(paths)
  return {
    async read(requester, path) {
      if (requester !== session || typeof path !== 'string' || isAbsolute(path) || path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..') || !allowed.has(path)) throw new Error('unauthorized path or session')
      let current = root
      try {
        for (const part of [session, ...path.split('/')]) {
          current = join(current, part)
          if ((await lstat(current)).isSymbolicLink()) throw new Error('symlink rejected')
        }
        return { status: 'ok', text: await readFile(current, 'utf8') }
      } catch (error) {
        if (error.code === 'ENOENT') return { status: 'missing' }
        throw error
      }
    },
  }
}

export function createAccess({ session, budget, observations }) {
  const entries = new Map(observations.map(item => [item.id, item]))
  let displayed = [] // Prototype only: not a host model-request window.
  function get(id, requester = session) {
    if (requester !== session) throw new Error('unauthorized session')
    const item = entries.get(id)
    if (!item) throw new Error('unknown observation')
    return item
  }
  function read(id, offset, limit, requester = session) {
    const item = get(id, requester)
    if (item.text === undefined) return { status: 'missing' }
    if (!Number.isInteger(offset) || offset < 0 || offset > item.text.length || !Number.isInteger(limit) || limit < 1) throw new RangeError('invalid range')
    const end = Math.min(offset + limit, item.text.length)
    const page = { status: 'ok', text: item.text.slice(offset, end), start: offset, end, next: end < item.text.length ? end : null }
    displayed.push(page.text)
    return page
  }
  return {
    list(offset, limit) {
      if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1) throw new RangeError('invalid root page')
      const end = Math.min(offset + limit, observations.length)
      const entries = observations.slice(offset, end).map(({ id, name, text }) => ({
        id, name, status: text === undefined ? 'missing' : 'available',
      }))
      return { entries, next: end < observations.length ? end : null }
    },
    find: name => observations.filter(item => item.name === name).map(item => item.id),
    read,
    displayed: () => [...displayed],
    retire: () => { displayed = [] },
    search(id, term) {
      const item = get(id)
      if (item.text === undefined) return { status: 'missing' }
      return { status: item.text.includes(term) ? 'hit' : 'zero-hits' }
    },
    parallel(requests) {
      if (!requests.length || budget < requests.length) throw new RangeError('insufficient budget')
      let remaining = budget
      return requests.map((request, index) => {
        const limit = Math.floor(remaining / (requests.length - index))
        const page = read(request.id, request.offset, limit)
        remaining -= page.text?.length ?? 0
        return page
      })
    },
  }
}
