import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPairedManifest } from './paired-variants.js'
import { createEqualEvidenceModel } from './equal-evidence-model.js'

test('first inspection makes a deterministic native read before answering', async () => {
  const manifest = createPairedManifest(null)
  const model = createEqualEvidenceModel(manifest)
  const turn = { label: 'inspect-1', prompt: 'first inspection' }
  const body = { model: 'fixture', messages: [{ role: 'user', content: turn.prompt }, { role: 'user', content: '<system-reminder>host notice</system-reminder>' }] }
  const response = await model({ arm: { name: 'official', root: '/tmp/a' }, turn, body })
  const wire = await response.text()
  assert.match(wire, /"name":"read"/)
  assert.match(wire, /data: \[DONE\]/)
  assert(!wire.includes('usage'))
})

test('candidate recovers the target line from the staged original read', async () => {
  const manifest = createPairedManifest('seed'), log = manifest.scenarios['long-session-31'].logs[11]
  const model = createEqualEvidenceModel(manifest), arm = { name: 'candidate', root: '/tmp/candidate' }
  const turn = { label: 'inspect-2', prompt: 'second inspection' }
  const user = { role: 'user', content: turn.prompt }
  const read = { role: 'tool', tool_call_id: 'equal-read-2', content: `header\n${log.extraction}\n${log.marker}\n` }
  const body = messages => ({ model: 'fixture', messages })
  await model({ arm, turn, body: body([user, read]) })
  const recovery = { label: 'recover-observation', prompt: 'recover it' }
  const staged = { ...read, content: '[... omitted; context_staging_read cs-file-abc 2/2]' }
  const ask = { role: 'user', content: recovery.prompt }
  const wire = await (await model({ arm, turn: recovery, body: body([user, staged, ask]) })).text()
  assert.match(wire, /equal-history/)
  const frame = JSON.parse(wire.split('\n')[0].slice(6))
  assert.deepEqual(JSON.parse(frame.choices[0].delta.tool_calls[0].function.arguments), { id: 'cs-file-abc', part: 2, selection: { block: 1, startLine: 3, endLine: 3 } })
  await assert.rejects(model({ arm, turn: recovery, body: body([user, staged, ask, { role: 'tool', tool_call_id: 'equal-history', content: 'missing' }]) }), /not delivered/)
  const answer = await (await model({ arm, turn: recovery, body: body([user, staged, ask, { role: 'tool', tool_call_id: 'equal-history', content: log.marker }]) })).text()
  assert(answer.includes(log.marker))
})

test('unexpected prompts fail and host checkpoint is handled separately', async () => {
  const model = createEqualEvidenceModel(createPairedManifest(null))
  const arm = { name: 'official', root: '/tmp/official' }
  const turn = { label: 'handoff', prompt: 'handoff' }
  await assert.rejects(model({ arm, turn, body: { model: 'fixture', messages: [{ role: 'user', content: 'unexpected handoff' }] } }), /Unexpected task prompt/)
  const summary = await model({ arm, turn, body: { model: 'fixture', messages: [{ role: 'user', content: 'Output only the checkpoint text' }] } })
  assert.match(await summary.text(), /Earlier incident exports/)
})
