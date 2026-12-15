import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'

// Synthetic saved observations; this module is the single source for all arms.
export const material = 'first line\nneedle: alpha\nlast line\n'
export const checksum = createHash('sha256').update(material).digest('hex')
const entry = { id: 'observation-1', result: 1, path: 'history/report-v1.txt', status: 'available-on-request', sha256: checksum }
const lines = material.trimEnd().split('\n')
function displayedLine(line) {
  assert(Number.isInteger(line) && line >= 1 && line <= lines.length, 'Unknown displayed line')
  return `${line}: ${lines[line - 1]}`
}
export const inject = ['tools']
export function apply(ctx, { workspace }) {
  const target = join(workspace, entry.path)
  const register = (name, description, properties, execute) => ctx.tools.register({
    name, description, parameters: { type: 'object', properties, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] }, execute,
  })
  register('history_probe_root', 'List the synthetic historical root.', {}, async () => JSON.stringify({ directory: dirname(entry.path), entries: [entry] }))
  register('history_probe_identifier', 'Read a synthetic observation by identifier and result number.', { id: { type: 'string' }, result: { type: 'integer' }, line: { type: 'integer' } }, async ({ id, result, line }) => {
    assert(id === entry.id && result === entry.result, 'Unknown observation or result')
    return displayedLine(line)
  })
  register('history_probe_path', 'Read a synthetic observation by its listed readable path.', { path: { type: 'string' }, line: { type: 'integer' } }, async ({ path, line }) => {
    assert.equal(path, entry.path, 'Unknown observation path')
    return displayedLine(line)
  })
  register('history_probe_restore', 'Materialize one listed observation for native file tools.', { path: { type: 'string' } }, async ({ path }) => {
    assert.equal(path, entry.path, 'Unknown observation path')
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, material, { flag: 'wx' })
    return JSON.stringify({ path: target, sha256: checksum })
  })
}
