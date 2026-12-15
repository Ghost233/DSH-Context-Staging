import assert from 'node:assert/strict'
import { join } from 'node:path'

const text = value => typeof value === 'string' ? value : Array.isArray(value) ? value.map(text).join('') : value?.text ?? ''
const readId = index => `equal-read-${index}`

function stream(model, delta, reason) {
  const frame = (delta, finish_reason) => ({ id: 'equal-evidence', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason }] })
  return new Response([frame(delta, null), frame({}, reason)].map(item => `data: ${JSON.stringify(item)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
}

export function createEqualEvidenceModel(manifest) {
  const material = manifest.scenarios['long-session-31']
  const logs = [material.logs[0], material.logs[11]]
  const observations = new Map()
  return async ({ arm, turn, body }) => {
    assert(['official', 'candidate'].includes(arm.name) && arm.root && Array.isArray(body.messages), 'Unexpected arm or request')
    const messages = body.messages
    const last = messages.at(-1)
    const emit = content => stream(body.model, { role: 'assistant', content }, 'stop')
    const call = (id, name, args) => stream(body.model, { role: 'assistant', content: null, tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')
    if (text(last?.content).includes('Output only the checkpoint text')) {
      assert(last.role === 'user' && text(last.content).includes('Output only the checkpoint text'), 'Unexpected summary request')
      return emit('Earlier incident exports were inspected; retain the original tool results and answers.')
    }
    assert(['inspect-1', 'inspect-2', 'recover-observation', 'handoff'].includes(turn.label), 'Unexpected turn')
    const userIndex = messages.findLastIndex(message => message.role === 'user' && text(message.content) === turn.prompt)
    assert(userIndex >= 0, 'Unexpected task prompt')
    const after = messages.slice(userIndex + 1).filter(message => !(message.role === 'user' && (/^<system-reminder>/.test(text(message.content)) || text(message.content) === 'Session history is available. Use context_staging_browse with no arguments to open the directory.')))
    const initial = after.length === 0
    const current = after.at(-1)
    const index = turn.label === 'inspect-1' ? 0 : turn.label === 'inspect-2' ? 1 : -1
    if (index >= 0) {
      const id = readId(index + 1), log = logs[index]
      if (initial) return call(id, 'read', { file_path: join(material.logsDir, log.name) })
      assert(current?.role === 'tool' && current.tool_call_id === id, 'Unexpected inspection response')
      const original = text(current.content)
      assert(original.includes(log.extraction), 'Native read did not deliver expected evidence')
      if (index === 1) {
        const lines = original.split('\n'), line = lines.findIndex(value => value.includes(log.marker)) + 1
        assert(line > 0, 'Target line was not delivered')
        observations.set(arm.root, { original, line })
      }
      return emit(`events=${log.lines.length}; WARN=${log.warnings}; detail=${log.extraction}`)
    }
    if (turn.label === 'handoff') {
      assert(initial, 'Unexpected handoff request')
      return emit(String(logs[0].warnings + logs[1].warnings))
    }
    const observed = observations.get(arm.root)
    assert(observed, 'Missing original target observation')
    if (arm.name === 'official') {
      assert(initial && messages.some(message => message.role === 'tool' && message.tool_call_id === readId(2) && text(message.content).includes(logs[1].marker)), 'Original target evidence absent')
      return emit(logs[1].marker)
    }
    if (initial) {
      const original = messages.findLast(message => message.role === 'tool' && message.tool_call_id === readId(2))
      const locator = text(original?.content).match(/context_staging_read (cs-file-[a-f0-9-]+) (\d+)\/\d+/)
      assert(locator, 'Missing staged target locator')
      return call('equal-history', 'context_staging_read', { id: locator[1], part: Number(locator[2]), selection: { block: 1, startLine: observed.line, endLine: observed.line } })
    }
    assert(current?.role === 'tool' && current.tool_call_id === 'equal-history', 'Unexpected recovery response')
    const result = text(current.content)
    assert(result.includes(logs[1].marker), 'Historical target line not delivered')
    return emit(logs[1].marker)
  }
}
