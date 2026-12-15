import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createFileAccess } from './history-access-probe.js'

test('prototype confines listed generated files to the requesting session', async () => {
  const root = await mkdtemp(join(import.meta.dirname, '.acceptance-history-files-'))
  try {
    await mkdir(join(root, 'a')); await mkdir(join(root, 'b')); await mkdir(join(root, 'current'))
    await writeFile(join(root, 'a', 'old.txt'), 'old evidence')
    await writeFile(join(root, 'b', 'foreign.txt'), 'foreign evidence')
    await writeFile(join(root, 'current', 'missing.txt'), 'current is not history')
    await symlink(join(root, 'b'), join(root, 'a', 'link'))
    const access = createFileAccess({ root, session: 'a', paths: ['old.txt', 'missing.txt', 'link/foreign.txt'] })
    assert.deepEqual(await access.read('a', 'old.txt'), { status: 'ok', text: 'old evidence' })
    assert.deepEqual(await access.read('a', 'missing.txt'), { status: 'missing' })
    await assert.rejects(access.read('a', '../b/foreign.txt'), /unauthorized/)
    await assert.rejects(access.read('a', join(root, 'b', 'foreign.txt')), /unauthorized/)
    await assert.rejects(access.read('b', 'old.txt'), /unauthorized/)
    await assert.rejects(access.read('a', 'link/foreign.txt'), /symlink/)
  } finally { await rm(root, { recursive: true, force: true }) }
})
