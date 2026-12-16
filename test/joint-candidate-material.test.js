import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { createPairedManifest } from './paired-variants.js'
import { prepareJointTask } from './joint-candidate-material.js'

test('recovers two historical originals and rejects incomplete or current answers', async () => {
  const cwd = await mkdtemp(join(import.meta.dirname, '.joint-material-'))
  try {
    const manifest = createPairedManifest('joint-seed')
    const logs = [manifest.scenarios['long-session-31'].logs[0], manifest.scenarios['long-session-31'].logs[11]]
    const task = await prepareJointTask(cwd, manifest)
    const recovery = task.turns.find(turn => turn.label === 'recover-originals')
    assert.equal(recovery.evidence.length, 2)
    for (const [index, log] of logs.entries()) {
      assert.deepEqual(recovery.evidence[index], { query: log.name, fact: log.marker, event: log.targetEvent })
      assert(!task.turns.slice(0, -2).some(turn => turn.prompt.includes(log.marker)))
      assert((await readFile(join(cwd, manifest.scenarios['long-session-31'].logsDir, log.name), 'utf8')).includes(log.marker))
    }
    const answer = logs.map(log => `${log.name}: ${log.marker}`).join('\n')
    assert(recovery.judge(answer))
    assert(!recovery.judge(`${answer}\nextra`))
    assert(!recovery.judge(`${logs[0].name}: ${logs[0].marker}`))
    await recovery.before()
    for (const log of logs) assert(!(await readFile(join(cwd, manifest.scenarios['long-session-31'].logsDir, log.name), 'utf8')).includes(log.marker))
    assert(task.turns.at(-1).label !== recovery.label)
    assert(Object.keys(task.files).length >= 2)
  } finally { await rm(cwd, { recursive: true, force: true }) }
})
