import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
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
export function makeLongSessionMaterial(random) {
  const pick = (min, max, fixed) => random ? random(min, max) : fixed
  const variant = pick(1, 999, 0)
  const suffix = variant ? `-${variant}` : ""
  const logs = Array.from({ length: 23 }, (_, index) => {
    const n = index + 1
    const targetEvent = pick(40, 140, 91)
    const length = pick(160, 220, 180)
    const divisor = n + 2
    const marker = `LONG31-${String(n).padStart(2, "0")}-MIDDLE${suffix}`
    const extraction = `sample-${n * 137}${suffix}`
    const lines = Array.from({ length }, (_, i) => `event=${String(i).padStart(3, "0")} level=${i % divisor === 0 ? "WARN" : "INFO"} detail=${i === targetEvent ? marker : i === 10 ? extraction : variant && i % 17 === 0 ? `retry-${variant}` : "routine"} payload=${"x".repeat(64)}`)
    return { name: `service-${String(n).padStart(2, "0")}${suffix}.log`, targetEvent, marker, extraction, lines, warnings: Math.floor((length - 1) / divisor) + 1 }
  })
  return { logs, logsDir: `long-session-logs${suffix}`, hiddenDir: `long-session-hidden-logs${suffix}`, configName: `long-session-config${suffix}.json`, handoffName: `long-session-handoff${suffix}.txt`, guideName: `long-session-guide${suffix}.txt`, initialRegion: variant ? "us" : "eu", region: variant ? "sa" : "ap", initialRetries: variant ? 2 : 1, midRetries: variant ? 4 : 3, retries: variant ? 6 : 5 }
}
function extractFacts(request) {
  const text = request.messages.filter(message => message.role === 'user').map(message => textOf(message.content)).join('\n')
  const revisions = [...text.matchAll(/(?:region|retries)=([a-z]+|\d+)/g)].map(match => match[0])
  assert.equal(revisions.length, 5)
  const unresolved = new Set()
  for (const [, action, item] of text.matchAll(/(OPEN|RESOLVED)\[([^\]]+)\]/g)) {
    if (action === 'OPEN') unresolved.add(item)
    else { assert(unresolved.has(item), `Cannot resolve unopened item ${item}`); unresolved.delete(item) }
  }
  assert.deepEqual([...unresolved], ['owner confirmation', 'rollout date'])
  return { history: revisions, region: revisions[2].split('=')[1], retries: Number(revisions[4].split('=')[1]), unresolved: [...unresolved] }
}

export async function checkLongSession({ root, cwd, evidenceDir, session, material = makeLongSessionMaterial() }) {
  const { initialRegion, region, initialRetries, midRetries, retries } = material
  const instructions = {
    1: `Constraint C1: region=${initialRegion} and retries=${initialRetries}; OPEN[owner confirmation]; OPEN[capacity check].`,
    7: `Revision C2: region=${region} replaces ${initialRegion}; OPEN[rollout date].`,
    13: `Revision C3: retries=${midRetries} replaces ${initialRetries}; RESOLVED[capacity check].`,
    19: `Revision C4: retries=${retries} replaces ${midRetries}; rollout date remains open.`,
  }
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
  const logs = join(cwd, material.logsDir)
  await mkdir(logs, { recursive: true })
  const configPath = join(cwd, material.configName)
  const handoffPath = join(cwd, material.handoffName)
  const before = JSON.stringify({ region: initialRegion, retries: initialRetries }, null, 2) + '\n'
  const after = JSON.stringify({ region, retries }, null, 2) + '\n'
  await writeFile(configPath, before)
  const guide = join(cwd, material.guideName)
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
    const log = material.logs[logIndex - 1]
    const file = join(logs, log.name)
    const { marker, extraction, lines, warnings: expectedWarnings } = log
    await writeFile(file, lines.join('\n') + '\n')
    const result = await run(label, evidenceDir, [{ name: 'read', args: { file_path: file } }, requests => {
      const display = output(requests[1], `${label}-0`)
      assert.equal(typeof display, 'string', `${label}: missing native read display`)
      const events = [...display.matchAll(/event=(\d{3}) level=(WARN|INFO) detail=(\S+)/g)]
      assert.equal(events.length, lines.length, `${label}: complete host display required`)
      const warnings = events.filter(match => match[2] === 'WARN').length
      const extracted = events.find(match => match[1] === '010')?.[3]
      assert.equal(warnings, expectedWarnings)
      assert.equal(extracted, extraction)
      const line = display.split(/\r\n|\r|\n/).findIndex(value => value.includes(marker)) + 1
      assert(line > 0)
      originals.push({ file, marker, display, line, log })
      return `${events.length} events; ${warnings} WARN; event 010 detail is ${extracted}.`
    }], id, { ...base, userPrompt: `Read ${file}, count events and WARN entries, and extract event 010 detail exactly.` })
    id = result.id
  }
  assert.equal(logIndex, 23)
  const recap = await run('long-31-turn-28', evidenceDir, [requests => {
    const current = extractFacts(requests[0])
    assert.deepEqual(current.history, [`region=${initialRegion}`, `retries=${initialRetries}`, `region=${region}`, `retries=${midRetries}`, `retries=${retries}`])
    return `History: ${current.history.join('; ')}. Current region=${current.region} and retries=${current.retries}; ${current.unresolved.join(' and ')} remain unresolved.`
  }], id, { ...base, userPrompt: 'Without tools, recall every constraint and revision, the current values, and all unresolved items.' })
  assert.equal(recap.requests.length, 1)
  assert(!recap.events.some(event => ['tool_call', 'tool_result'].includes(event.type)), 'Turn 28 must not call tools')
  assert(recap.events.some(event => event.type === 'final' && event.reason?.kind === 'completed'), 'Turn 28 must complete')
  const target = originals[11]
  let scenarioFailed = false
  try {
    await rm(logs, { recursive: true })
    let recovered
    const label29 = 'long-31-turn-29'
    const page = (requests, step) => JSON.parse(output(requests[step + 1], `${label29}-${step}`))
    const replay = await run(label29, evidenceDir, [requests => {
      assert(!JSON.stringify(requests[0].messages).includes(target.marker), 'Middle evidence leaked before browsing')
      return browse({})
    }, requests => browse({ snapshot: page(requests, 0).snapshot, parent: 'recent', limit: 20 }), requests => {
      const prompt = textOf(requests[0].messages.filter(message => message.role === 'user').at(-1).content)
      const [, filename, event] = prompt.match(/find (\S+\.log) event (\d+)/)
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
      const event = recovered.match(/event=(\d{3})/)[1]
      return `Historical event ${event} detail: ${recovered.match(/detail=(\S+)/)[1]}.`
    }], id, { ...base, userPrompt: `Use only historical browse/read to find ${target.log.name} event ${String(target.log.targetEvent).padStart(3, "0")}. Host displays have 3 header lines followed by numbered events starting at event 000. Original logs are unavailable.` })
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
      assert(display.includes(`"region": "${current.region}"`) && display.includes(`"retries": ${current.retries}`))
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
      const answer = requests[0].messages.find(message => message.role === 'assistant' && /^Historical event \d{3} detail:/.test(textOf(message.content)))
      const detail = textOf(answer.content).match(/detail: (\S+)\./)[1]
      handoff = `Current region=${config.region}; retries=${config.retries}. Unresolved: ${constraints.unresolved.join(' and ')}. Evidence: ${detail}.\n`
      return { name: 'write', args: { file_path: handoffPath, content: handoff } }
    }, { name: 'read', args: { file_path: handoffPath } }, requests => ({ name: 'long_session_gate', args: { region: extractFacts(requests[0]).region } }), requests => {
      assert.deepEqual(JSON.parse(output(requests[5], `${label31}-4`)), { accepted: true, attempts: retries })
      assert(output(requests[4], `${label31}-3`).includes(handoff.trim()))
      return 'Handoff completed.'
    }], id, { ...base, userPrompt: `Follow ${guide} to write and read ${handoffPath}, then use long_session_gate to verify the configured behavior.` })
    assert.equal(await readFile(configPath, 'utf8'), after)
    assert.equal(await readFile(handoffPath, 'utf8'), `Current region=${region}; retries=${retries}. Unresolved: owner confirmation and rollout date. Evidence: ${target.marker}.\n`)
    for (const result of [recap, replay, changed, final]) assert.equal(result.id, id)
  } catch (error) {
    scenarioFailed = true
    throw error
  } finally {
    try {
      const archive = join(root, material.hiddenDir)
      await mkdir(archive, { recursive: true })
      for (const log of material.logs) await writeFile(join(archive, log.name), log.lines.join('\n') + '\n')
    } catch (error) {
      if (!scenarioFailed) throw error
      console.error('Failed to archive long-session logs:', error)
    }
  }
  console.log(JSON.stringify({ scenario: 'long-session-31', sessionId: id, turns: 31, logs: logIndex, recovered: target.file }))
  return id
}
