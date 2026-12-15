import test from 'node:test'
import assert from 'node:assert/strict'
import { assessOfflineCase, runOffline } from './joint-candidate-offline.js'

test('coverage requires both successful commands and host evidence', () => {
  const unit = { id: 'T8-unit', status: 'passed', exitCode: 0, stdout: '/unit.out' }
  const host = { id: 'T8-host-0', status: 'passed', exitCode: 0, stdout: '/host.out', evidencePaths: ['/capture'] }
  const complete = assessOfflineCase('T8', [unit, host])
  assert.equal(complete.coverage, 'complete')
  assert(complete.checks.every(check => check.status === 'covered' && check.evidence.length))
  assert.equal(assessOfflineCase('T8', [unit, { ...host, evidencePaths: [] }]).coverage, 'partial')
  assert.equal(assessOfflineCase('T8', [unit, { ...host, exitCode: 1 }]).coverage, 'partial')
  assert.equal(assessOfflineCase('T8', [unit]).checks[1].status, 'unexecuted')
  assert.equal(assessOfflineCase('T3', [unit, host]).coverage, 'partial')
})

test('rejects evidence roots outside the candidate worktree', async () => {
  await assert.rejects(runOffline('/tmp/joint-candidate-outside'), /worktree/)
})
