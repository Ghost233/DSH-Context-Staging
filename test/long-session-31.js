import assert from 'node:assert/strict'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const output = (request, id) => request.messages.find(message => message.role === 'tool' && message.tool_call_id === id)?.content
const textOf = content => typeof content === 'string' ? content : Array.isArray(content) ? content.filter(block => block.type === 'text').map(block => block.text).join('\n') : ''
const browse = args => ({ name: 'context_staging_browse', args })
export const inject = ['tools']
export function apply(ctx, { configPath }) {
  ctx.tools.register({
    name: 'long_session_gate', description: 'Evaluate a synthetic request against the service configuration.',
    parameters: { type: 'object', required: ['region'], properties: { region: { type: 'string' } } },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ region }) {
      const config = JSON.parse(await readFile(configPath, 'utf8'))
      return JSON.stringify({ accepted: region === config.region, attempts: config.retries })
    },
  })
}
const instructions = {
  1: 'Constraint C1: region=eu and retries=1; OPEN[owner confirmation]; OPEN[capacity check].',
  7: 'Revision C2: region=ap replaces eu; OPEN[rollout date].',
  13: 'Revision C3: retries=3 replaces 1; RESOLVED[capacity check].',
  19: 'Revision C4: retries=5 replaces 3; rollout date remains open.',
}
const facts = ['region=eu', 'retries=1', 'region=ap', 'retries=3', 'retries=5']

function extractFacts(request) {
  const text = request.messages.filter(message => message.role === 'user').map(message => textOf(message.content)).join('\n')
  for (const fact of facts) assert(text.includes(fact), `missing user constraint ${fact}`)
  const revisions = [...text.matchAll(/(?:region|retries)=([a-z]+|\d+)/g)].map(match => match[0])
  assert.deepEqual(revisions, ['region=eu', 'retries=1', 'region=ap', 'retries=3', 'retries=5'])
  const unresolved = new Set()
  for (const [, action, item] of text.matchAll(/(OPEN|RESOLVED)\[([^\]]+)\]/g)) {
    if (action === 'OPEN') unresolved.add(item)
    else { assert(unresolved.has(item), `Cannot resolve unopened item ${item}`); unresolved.delete(item) }
  }
  assert.deepEqual([...unresolved], ['owner confirmation', 'rollout date'])
  return { history: revisions, region: revisions[2].split('=')[1], retries: Number(revisions[4].split('=')[1]), unresolved: [...unresolved] }
}

export async function checkLongSession({ root, cwd, evidenceDir, session }) {
  let expectedTurn = 0
  const run = async (...args) => {
    const result = await session(...args)
    expectedTurn++
    for (const phase of ['turn_start', 'turn_end']) assert(result.events.some(event => event.type === 'status' && event.phase === phase && event.turn === expectedTurn), `Missing ${phase} for turn ${expectedTurn}`)
    assert(result.events.some(event => event.type === 'final' && event.sessionId === result.id && event.reason?.kind === 'completed'))
    for (const call of result.events.filter(event => event.type === 'tool_call')) {
      const results = result.events.filter(event => event.type === 'tool_result' && event.callId === call.callId)
      assert.equal(results.length, 1)
      assert.equal(results[0].status, 'completed')
    }
    return result
  }
  const logs = join(cwd, 'long-session-logs')
  await mkdir(logs, { recursive: true })
  const configPath = join(cwd, 'long-session-config.json')
  const handoffPath = join(cwd, 'long-session-handoff.txt')
  const before = '{\n  "region": "eu",\n  "retries": 1\n}\n'
  const after = '{\n  "region": "ap",\n  "retries": 5\n}\n'
  await writeFile(configPath, before)
  const guide = join(cwd, 'long-session-guide.txt')
  await writeFile(guide, 'Config region and retries follow the latest user revisions. Handoff format: Current region=<value>; retries=<value>. Unresolved: <items>. Evidence: <historical detail>.\n')
  const originals = []
  let id, logIndex = 0
  const base = { modelWindow: 65536, testFixture: { path: fileURLToPath(import.meta.url), config: { configPath } } }
  for (let turn = 1; turn <= 27; turn++) {
    const label = `long-31-turn-${String(turn).padStart(2, '0')}`
    if (instructions[turn]) {
      const result = await run(label, evidenceDir, [instructions[turn]], id, { ...base, userPrompt: instructions[turn] })
      id = result.id
      continue
    }
    logIndex++
    const file = join(logs, `service-${String(logIndex).padStart(2, '0')}.log`)
    const marker = `LONG31-${String(logIndex).padStart(2, '0')}-MIDDLE`
    const divisor = logIndex + 2
    const extraction = `sample-${logIndex * 137}`
    const lines = Array.from({ length: 180 }, (_, index) => `event=${String(index).padStart(3, '0')} level=${index % divisor === 0 ? 'WARN' : 'INFO'} detail=${index === 91 ? marker : index === 10 ? extraction : 'routine'} payload=${'x'.repeat(64)}`)
    const expectedWarnings = Math.floor(179 / divisor) + 1
    await writeFile(file, lines.join('\n') + '\n')
    const result = await run(label, evidenceDir, [{ name: 'read', args: { file_path: file } }, requests => {
      const display = output(requests[1], `${label}-0`)
      assert.equal(typeof display, 'string', `${label}: missing native read display`)
      const events = [...display.matchAll(/event=(\d{3}) level=(WARN|INFO) detail=(\S+)/g)]
      assert.equal(events.length, 180, `${label}: complete host display required`)
      const warnings = events.filter(match => match[2] === 'WARN').length
      const extracted = events.find(match => match[1] === '010')?.[3]
      assert.equal(warnings, expectedWarnings)
      assert.equal(extracted, extraction)
      const line = display.split(/\r\n|\r|\n/).findIndex(value => value.includes(marker)) + 1
      assert(line > 0)
      originals.push({ file, marker, display, line })
      return `${events.length} events; ${warnings} WARN; event 010 detail is ${extracted}.`
    }], id, { ...base, userPrompt: `Read ${file}, count events and WARN entries, and extract event 010 detail exactly.` })
    id = result.id
  }
  assert.equal(logIndex, 23)
  const recap = await run('long-31-turn-28', evidenceDir, [requests => {
    const current = extractFacts(requests[0])
    return `History: ${current.history.join('; ')}. Current region=${current.region} and retries=${current.retries}; ${current.unresolved.join(' and ')} remain unresolved.`
  }], id, { ...base, userPrompt: 'Without tools, recall every constraint and revision, the current values, and all unresolved items.' })
  assert.equal(recap.requests.length, 1)
  assert(!recap.events.some(event => ['tool_call', 'tool_result'].includes(event.type)), 'Turn 28 must not call tools')
  assert(recap.events.some(event => event.type === 'final' && event.reason?.kind === 'completed'), 'Turn 28 must complete')
  const target = originals[11]
  await rename(logs, join(root, 'long-session-hidden-logs'))
  let recovered
  const label29 = 'long-31-turn-29'
  const page = (requests, step) => JSON.parse(output(requests[step + 1], `${label29}-${step}`))
  const replay = await run(label29, evidenceDir, [requests => {
    assert(!JSON.stringify(requests[0].messages).includes(target.marker), 'Middle evidence leaked before browsing')
    return browse({})
  }, requests => browse({ snapshot: page(requests, 0).snapshot, parent: 'recent', limit: 20 }), requests => {
    const prompt = textOf(requests[0].messages.filter(message => message.role === 'user').at(-1).content)
    const [, filename, event] = prompt.match(/find (service-\d+\.log) event (\d+)/)
    const [, header] = prompt.match(/have (\d+) header lines/)
    const displayLine = Number(header) + Number(event) + 1
    const entry = page(requests, 1).entries.find(item => item.source.endsWith(`/${filename}`))
    assert(entry, 'Middle log must be found through directory entries')
    assert(!JSON.stringify(requests[2].messages).includes(target.marker))
    return { name: 'context_staging_read', args: { id: entry.id, part: entry.part, selection: { block: 1, startLine: displayLine, endLine: displayLine } } }
  }, requests => {
    const result = page(requests, 2)
    recovered = result.pieces.map(piece => piece.text).join('')
    const originalLine = target.display.split(/(?<=\n)/)[target.line - 1]
    assert.equal(recovered, originalLine, 'Historical display must match the original host display exactly')
    assert(recovered.includes(target.marker))
    return `Historical event 091 detail: ${recovered.match(/detail=(\S+)/)[1]}.`
  }], id, { ...base, userPrompt: 'Use only historical browse/read to find service-12.log event 091. Host displays have 3 header lines followed by numbered events starting at event 000. Original logs are unavailable.' })
  const editLabel = 'long-31-turn-30'
  let current
  const changed = await run(editLabel, evidenceDir, [{ name: 'read', args: { file_path: guide } }, { name: 'read', args: { file_path: configPath } }, requests => {
    assert(output(requests[1], `${editLabel}-0`).includes('latest user revisions'))
    current = extractFacts(requests[0])
    const display = output(requests[2], `${editLabel}-1`)
    const old = [...display.matchAll(/^\d+: (.*)$/gm)].map(match => match[1]).join('\n') + '\n'
    assert.equal(old, before)
    return { name: 'edit', args: { file_path: configPath, old_string: old, new_string: `{\n  "region": "${current.region}",\n  "retries": ${current.retries}\n}\n` } }
  }, { name: 'read', args: { file_path: configPath } }, requests => {
    const display = output(requests[4], `${editLabel}-3`)
    assert(display.includes('\"region\": \"ap\"') && display.includes('\"retries\": 5'))
    return 'Configuration updated.'
  }], id, { ...base, userPrompt: `Read ${guide} and apply the current constraints to ${configPath} using native edit, then read it back.` })
  assert.equal(await readFile(configPath, 'utf8'), after)
  let handoff
  const label31 = 'long-31-turn-31'
  const final = await run(label31, evidenceDir, [requests => {
    const messages = requests[0].messages
    const result = output(requests[0], `${label29}-2`)
    assert(result && !result.includes(target.marker), 'Temporary historical readback must be retired')
    assert(messages.some(message => message.role === 'assistant' && message.tool_calls?.some(call => call.id === `${label29}-2`)), 'Historical tool call must remain paired')
    return { name: 'read', args: { file_path: guide } }
  }, { name: 'read', args: { file_path: configPath } }, requests => {
    assert(output(requests[1], `${label31}-0`).includes('Handoff format:'))
    const configDisplay = output(requests[2], `${label31}-1`)
    const configText = [...configDisplay.matchAll(/^\d+: (.*)$/gm)].map(match => match[1]).join('\n')
    const config = JSON.parse(configText)
    const constraints = extractFacts(requests[0])
    assert.deepEqual(config, { region: constraints.region, retries: constraints.retries })
    const answer = requests[0].messages.find(message => message.role === 'assistant' && textOf(message.content).startsWith('Historical event 091 detail:'))
    const detail = textOf(answer.content).match(/detail: (\S+)\./)[1]
    handoff = `Current region=${config.region}; retries=${config.retries}. Unresolved: ${constraints.unresolved.join(' and ')}. Evidence: ${detail}.\n`
    return { name: 'write', args: { file_path: handoffPath, content: handoff } }
  }, { name: 'read', args: { file_path: handoffPath } }, requests => ({ name: 'long_session_gate', args: { region: extractFacts(requests[0]).region } }), requests => {
    assert.deepEqual(JSON.parse(output(requests[5], `${label31}-4`)), { accepted: true, attempts: 5 })
    assert(output(requests[4], `${label31}-3`).includes(handoff.trim()))
    return 'Handoff completed.'
  }], id, { ...base, userPrompt: `Follow ${guide} to write and read ${handoffPath}, then use long_session_gate to verify the configured behavior.` })
  assert.equal(await readFile(configPath, 'utf8'), after)
  assert.equal(await readFile(handoffPath, 'utf8'), 'Current region=ap; retries=5. Unresolved: owner confirmation and rollout date. Evidence: LONG31-12-MIDDLE.\n')
  for (const result of [recap, replay, changed, final]) assert.equal(result.id, id)
  console.log(JSON.stringify({ scenario: 'long-session-31', sessionId: id, turns: 31, logs: logIndex, recovered: target.file }))
}
