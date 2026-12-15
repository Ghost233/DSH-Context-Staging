import { reportAutonomousPair } from './autonomous-cost-record.js'
import { describeAutonomousTurns } from './autonomous-cost-material.js'

const key = row => JSON.stringify([row.arm, row.turn, row.request])
const fields = ['input', 'cachedInput', 'uncachedInput', 'output', 'reasoning']
const count = n => Number.isSafeInteger(n) && n >= 0
const metric = values => {
  const known = values.filter(count)
  const complete = values.length > 0 && known.length === values.length
  const sum = complete ? known.reduce((a, b) => a + b, 0) : null
  return { known: known.length, total: values.length, sum, mean: complete ? sum / values.length : null, peak: complete ? Math.max(...known) : null }
}
const text = content => typeof content === 'string' ? content : Array.isArray(content) ? content.filter(x => x.type === 'text').map(x => x.text).join('\n') : ''

export function reportEqualEvidence({ arms, requests, manifest, usage = [] }) {
  const index = new Map()
  for (const request of requests) {
    const id = key(request)
    if (index.has(id)) throw new Error('duplicate request binding')
    index.set(id, request)
  }
  const bound = new Map()
  let lastPosition = -1
  for (const item of usage) {
    const id = key(item), request = index.get(id)
    const position = requests.findIndex(r => key(r) === id)
    if (!request || position <= lastPosition || bound.has(id) || request.bodySha256 !== item.bodySha256 || typeof item.model !== 'string' || !item.model || fields.some(f => !(f in item) || (item[f] != null && !count(item[f]))) || (count(item.input) && count(item.cachedInput) && count(item.uncachedInput) && item.input !== item.cachedInput + item.uncachedInput)) throw new Error('invalid usage binding')
    lastPosition = position
    bound.set(id, item)
  }
  const autonomous = reportAutonomousPair(arms)
  const material = manifest?.scenarios?.['long-session-31']
  const logs = material && [material.logs?.[0], material.logs?.[11]]
  const reasons = []
  const records = new Map()
  for (const arm of arms) for (const turn of arm.turns) for (const row of turn.requests) {
    const id = key({ arm: arm.name, turn: turn.label, request: row.number })
    if (records.has(id)) throw new Error('duplicate record binding')
    records.set(id, row)
  }
  for (const [id, entry] of index) {
    const row = records.get(id)
    if (!row || typeof entry.path !== 'string' || !entry.path || !/^[a-f0-9]{64}$/.test(entry.bodySha256)) throw new Error('invalid request binding')
    const item = bound.get(id)
    if (item && item.model !== row.body?.model) throw new Error('invalid usage model binding')
  }
  if (!logs?.every(Boolean)) reasons.push('missing fixture')
  const summaries = arms.map(arm => {
    const observed = autonomous.arms.find(a => a.name === arm.name)
    const rows = arm.turns.flatMap(turn => turn.requests.map(row => ({ turn, row, observed: observed.turns.find(t => t.label === turn.label)?.requests.find(r => r.number === row.number), usage: bound.get(key({ arm: arm.name, turn: turn.label, request: row.number })) })))
    for (const { turn, row } of rows) if (!index.has(key({ arm: arm.name, turn: turn.label, request: row.number }))) reasons.push(`${arm.name}: missing request index`)
    const byPhase = Object.fromEntries(arm.turns.map(turn => [turn.label, Object.fromEntries(fields.map(f => [f, metric(rows.filter(r => r.turn === turn).map(r => r.usage?.[f]))]))]))
    const byKind = Object.fromEntries(['task', 'host-summary'].map(kind => {
      const selected = rows.filter(row => row.observed?.kind === kind)
      return [kind, { requests: selected.length, metrics: Object.fromEntries(fields.map(f => [f, metric(selected.map(r => r.usage?.[f]))])) }]
    }))
    return { name: arm.name, metrics: Object.fromEntries(fields.map(f => [f, metric(rows.map(r => r.usage?.[f]))])), byPhase, byKind, requests: rows.map(({ turn, row, observed, usage }) => ({ turn: turn.label, request: row.number, kind: observed?.kind, nativeCheckpoint: observed?.nativeCheckpoint, tools: row.body?.tools ?? null, usage: usage ?? null, provider: { text: row.text ?? null, firstGeneratedMs: row.firstGeneratedMs ?? null, firstTextMs: row.firstTextMs ?? null, firstReasoningMs: row.firstReasoningMs ?? null, elapsedMs: row.elapsedMs ?? null }, script: { finalText: turn.finalText ?? null, firstTextMs: turn.firstTextMs ?? null, firstThinkingMs: turn.firstThinkingMs ?? null, elapsedMs: turn.elapsedMs ?? null } })) }
  })
  if (arms.length !== 2 || !['official', 'candidate'].every(n => arms.filter(a => a.name === n).length === 1)) reasons.push('missing arm')
  if (logs?.every(Boolean)) {
    const displays = new Map()
    const specs = describeAutonomousTurns(manifest)
    for (const arm of arms) {
      if (arm.error || arm.turns.length !== specs.length) reasons.push(`${arm.name}: incomplete turns`)
      for (const { label, prompt, answer } of specs) {
        const turn = arm.turns.find(t => t.label === label)
        const first = turn?.requests.find(r => !text(r.body?.messages?.at(-1)?.content).includes('Output only the checkpoint text'))
        if (!turn || turn.finalText !== answer || !first?.body?.messages?.some(m => m.role === 'user' && (typeof m.content === 'string' ? m.content === prompt : m.content?.some?.(part => part.type === 'text' && part.text === prompt)))) reasons.push(`${arm.name}: ${label} prompt or answer mismatch`)
      }
      const transitions = autonomous.arms.find(a => a.name === arm.name)?.turns.flatMap(t => t.requests.flatMap(r => r.transitions)) ?? []
      const allCalls = arm.turns.flatMap(t => t.requests.flatMap(r => r.toolCalls ?? []))
      if (allCalls.some(c => !c.id || !c.function?.name || typeof c.function.arguments !== 'string') || new Set(allCalls.map(c => c.id)).size !== allCalls.length) reasons.push(`${arm.name}: missing or duplicate call ID`)
      const expectedIds = arm.name === 'candidate' ? ['equal-read-1', 'equal-read-2', 'equal-history'] : ['equal-read-1', 'equal-read-2']
      if (JSON.stringify(allCalls.map(c => c.id)) !== JSON.stringify(expectedIds)) reasons.push(`${arm.name}: unexpected calls`)
      if (arm.turns.some(t => t.code !== 0 || t.signal || t.requests.some(r => r.error || r.httpStatus !== 200 || !r.completedStream || r.parseErrors?.length))) reasons.push(`${arm.name}: request or turn error`)
      if (autonomous.arms.find(a => a.name === arm.name)?.turns.some(t => t.requests.some(r => r.missingCalls.length || r.missingResults.length))) reasons.push(`${arm.name}: unpaired calls or results`)
      for (const turn of arm.turns) for (const row of turn.requests) {
        const messages = row.body?.messages ?? []
        const callIds = messages.flatMap(m => m.tool_calls ?? []).map(c => c.id)
        const resultIds = messages.filter(m => m.role === 'tool').map(m => m.tool_call_id)
        if (callIds.some(id => !id) || resultIds.some(id => !id) || new Set(callIds).size !== callIds.length || new Set(resultIds).size !== resultIds.length) reasons.push(`${arm.name}: malformed request IDs`)
      }
      for (let i = 0; i < 2; i++) {
        const id = `equal-read-${i + 1}`, turn = arm.turns.find(t => t.label === `inspect-${i + 1}`)
        const calls = turn?.requests.flatMap(r => r.toolCalls ?? []).filter(c => c.id === id) ?? []
        let args; try { args = JSON.parse(calls[0]?.function?.arguments) } catch {}
        const expected = `${material.logsDir}/${logs[i].name}`
        const path = args?.file_path?.replaceAll('\\', '/')
        if (calls.length !== 1 || calls[0]?.function?.name !== 'read' || !path || !(path === expected || path === `${arm.root}/workspace/${expected}`) || Object.keys(args).length !== 1 || transitions.filter(t => t.id === id && t.kind === 'original-delivery').length !== 1) reasons.push(`${arm.name}: ${id} incomplete delivery`)
        const result = turn?.requests.flatMap(r => r.body?.messages ?? []).find(m => m.role === 'tool' && m.tool_call_id === id)
        const raw = result && text(result.content)
        const display = raw?.replaceAll(`${arm.root}/workspace/`, '')
        if (!display || !logs[i].lines.every(line => display.includes(line))) reasons.push(`${arm.name}: ${id} display mismatch`)
        if (displays.has(id) && displays.get(id) !== display) reasons.push(`${arm.name}: ${id} differs between arms`)
        displays.set(id, display)
      }
      if (arm.name === 'candidate') {
        const line = (displays.get('equal-read-2') ?? '').split('\n').findIndex(x => x.includes(logs[1].marker)) + 1
        const recovery = transitions.filter(t => t.id === 'equal-history' && t.kind === 'readback-delivery')
        const sel = recovery[0]?.selection
        const recoveryTurn = autonomous.arms.find(a => a.name === arm.name)?.turns.find(t => t.label === 'recover-observation')
        const handoff = autonomous.arms.find(a => a.name === arm.name)?.turns.find(t => t.label === 'handoff')
        const ranges = recovery[0]?.ranges
        if (!transitions.some(t => t.id === 'equal-read-2' && t.kind === 'replacement') || recovery.length !== 1 || recovery[0].origin !== 'equal-read-2' || recovery[0].exactRecovery !== true || !line || sel?.block !== 1 || sel?.startLine !== line || sel?.endLine !== line || ranges?.length !== 1 || ranges[0].block !== 1 || ranges[0].start?.line !== line || ranges[0].start?.column !== 1 || ranges[0].end?.line !== line + 1 || ranges[0].end?.column !== 1 || !recoveryTurn?.requests.some(r => r.transitions.some(t => t === recovery[0])) || !handoff?.requests.some(r => r.transitions.some(t => t.id === 'equal-history' && t.kind === 'readback-retirement'))) reasons.push('candidate: recovery or retirement incomplete')
      }
      if (transitions.some(t => t.kind === 'tool-error')) reasons.push(`${arm.name}: tool error`)
    }
  }
  const official = summaries.find(a => a.name === 'official'), candidate = summaries.find(a => a.name === 'candidate')
  const quantities = ['input', 'uncachedInput']
  const net = Object.fromEntries(quantities.map(f => [f, !reasons.length && official?.metrics[f].sum != null && candidate?.metrics[f].sum != null ? official.metrics[f].sum - candidate.metrics[f].sum : null]))
  return { arms: summaries, autonomous, comparison: { complete: reasons.length === 0, reasons, net, netReason: reasons.length ? 'mechanism or evidence incomplete' : quantities.some(f => net[f] === null) ? 'usage incomplete' : null } }
}
