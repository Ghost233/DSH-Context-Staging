import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'

export async function verifyCleanup(snapshotPath, sessionId, ids, run) {
  const historical = 'cleanup-legacy-snapshot'
  const original = [{ type: 'text', text: 'Synthetic owned legacy display evidence.' }]
  const db = new DatabaseSync(snapshotPath)
  try {
    db.prepare('INSERT INTO snapshots (session_id, id, source_seq, content, card) VALUES (?, ?, ?, ?, ?)')
      .run(sessionId, historical, 0, JSON.stringify(original), 'Synthetic historical card.')
  } finally {
    db.close()
  }
  const probe = (scope, cardId) => ['staging_cleanup_probe', { sessionId, scope, ...(cardId && { cardId }) }]
  const read = (id, view) => ['context_staging_read', { id, view }]
  const report = text => JSON.parse(text.replace(/^STAGING-CLEANUP /, ''))
  const [anonymous, active, guard, before] = await run([probe('anonymous'), probe('inspect'),
    probe('session'), read(historical, 'evidence')], true)
  assert.equal(report(anonymous).status, 401)
  assert.equal(report(active).running, true)
  assert.ok(report(active).snapshotBytes > 0)
  assert.deepEqual(report(guard), { scope: 'session', status: 409, error: 'running' })
  assert.equal(before, original[0].text)
  const [released] = await run([probe('evidence')])
  assert.equal(report(released).status, 200)
  assert.equal(report(released).snapshotBytes, 0)
  const [card, missingEvidence] = await run([read(historical, 'card'), read(historical, 'evidence')], true)
  assert.equal(card, 'Synthetic historical card.')
  assert.match(missingEvidence, /original display snapshot is missing/i)
  const [removed] = await run([probe('card', historical)])
  assert.equal(report(removed).status, 200)
  const [missingCard] = await run([read(historical, 'card')], true)
  assert.match(missingCard, /historical card may have been deleted/i)
  const [cleared] = await run([probe('session')])
  assert.equal(report(cleared).status, 200)
  assert.equal(report(cleared).cardBytes, undefined)
  const [missingOriginal] = await run([read(ids[0], 'evidence')], true)
  assert.match(missingOriginal, /historical card may have been deleted/i)
  console.log(JSON.stringify({ manualCleanup: true, unauthorizedStatus: report(anonymous).status, runningDeleteStatus: 409,
    releasedSnapshotBytes: report(active).snapshotBytes, retainedCardBytes: report(released).cardBytes,
    evidenceMissing: true, cardMissing: true, sameHostHistoryReopened: true }))
}
