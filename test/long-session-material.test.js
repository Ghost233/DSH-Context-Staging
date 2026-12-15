import test from 'node:test'
import assert from 'node:assert/strict'
import { makeLongSessionMaterial, checkLongSession } from './long-session-31.js'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('material is reproducible, portable, and changes scenario evidence', () => {
  const low = makeLongSessionMaterial((min) => min)
  const high = makeLongSessionMaterial((_min, max) => max)
  assert.deepEqual(low, makeLongSessionMaterial((min) => min))
  assert.deepEqual(JSON.parse(JSON.stringify(high)), high)
  assert.notDeepEqual(low, high)
  assert.notEqual(low.logs[11].name, high.logs[11].name)
  assert.notEqual(low.logs[11].targetEvent, high.logs[11].targetEvent)
  assert.notEqual(low.logs[11].lines.length, high.logs[11].lines.length)
  assert.equal(low.logs.length, 23)
  assert(!JSON.stringify(high).includes(process.cwd()))
  assert(high.logs[11].lines[high.logs[11].targetEvent].includes(high.logs[11].marker))
})
test("scenario consumes variant instructions and log content", async () => {
  const root = await mkdtemp(join(tmpdir(), "long-material-"))
  const material = makeLongSessionMaterial((_min, max) => max)
  let calls = 0
  try {
    await assert.rejects(checkLongSession({ root, cwd: root, evidenceDir: root, material, session: async (_label, _dir, plan, _id, options) => {
      calls++
      if (calls === 1) {
        assert.match(options.userPrompt, /region=us and retries=2/)
        return { id: "session", events: [{ type: "status", phase: "turn_start", turn: 1 }, { type: "status", phase: "turn_end", turn: 1 }, { type: "final", sessionId: "session", reason: { kind: "completed" } }] }
      }
      assert.match(options.userPrompt, /service-01-999\.log/)
      const content = await readFile(plan[0].args.file_path, "utf8")
      assert.equal(content, material.logs[0].lines.join("\n") + "\n")
      assert.match(content, /retry-999/)
      throw new Error("observed scenario input")
    } }), /observed scenario input/)
    assert.equal(calls, 2)
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const archiveFails of [false, true]) {
  test(`archives after turn 29 failure${archiveFails ? ' even when archive creation fails' : ''}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'long-failure-'))
    const material = makeLongSessionMaterial()
    const failure = new Error('turn 29 failed')
    const messages = []
    let turn = 0
    try {
      await assert.rejects(checkLongSession({ root, cwd: root, evidenceDir: root, material, session: async (label, _dir, plan, _id, options) => {
        turn++
        messages.push({ role: "user", content: options.userPrompt })
        if (turn === 29) {
          await assert.rejects(access(join(root, material.logsDir)))
          await assert.rejects(access(join(root, material.hiddenDir)))
          if (archiveFails) await writeFile(join(root, material.hiddenDir), 'block archive')
          throw failure
        }
        if (turn <= 27 && typeof plan[0] !== "string") {
          const display = await readFile(plan[0].args.file_path, "utf8")
          plan[1]([{}, { messages: [{ role: "tool", tool_call_id: `${label}-0`, content: display }] }])
        }
        if (turn === 28) plan[0]([{ messages }])
        return { id: "session", requests: [{}], events: [{ type: "status", phase: "turn_start", turn }, { type: "status", phase: "turn_end", turn }, { type: "final", sessionId: "session", reason: { kind: "completed" } }] }
      } }), error => error === failure)
      assert.equal(turn, 29)
      if (!archiveFails) assert.equal(await readFile(join(root, material.hiddenDir, material.logs[11].name), "utf8"), material.logs[11].lines.join("\n") + "\n")
    } finally { await rm(root, { recursive: true, force: true }) }
  })
}
