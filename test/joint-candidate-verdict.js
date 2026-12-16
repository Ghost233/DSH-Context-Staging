import { reportAutonomousPair } from './autonomous-cost-record.js'

const approved = new Set(['read', 'grep', 'glob'])
const text = content => typeof content === 'string' ? content : Array.isArray(content)
  ? content.filter(block => block.type === 'text').map(block => block.text).join('\n') : ''
const visible = (messages, callId) => text(messages?.find(message => message.role === 'tool' && message.tool_call_id === callId)?.content)
const firstTask = (raw, report) => raw?.requests.find((_, index) => report.requests[index].kind === 'task')?.body.messages
const hasError = turn => turn.events.some(event => event.status === 'error' || event.interrupted || event.isError)
const largeDisplay = value => Buffer.byteLength(value) >= 512

export function assessJointPair(arms, model, prompts) {
  const trajectory = reportAutonomousPair(arms)
  const findings = []
  let replacements = 0, mixedReplacements = 0, retired = 0, retainedAfterError = 0
  const flag = (category, check, arm, turn, details = {}) => findings.push({ category, check, arm, turn, ...details })
  for (const [index, arm] of arms.entries()) {
    const report = trajectory.arms[index]
    const priorTurns = []
    if (arm.error) flag('environment', 'arm-execution', arm.name, null)
    for (const [i, turn] of report.turns.entries()) {
      const raw = arm.turns[i]
      const nextTurn = report.turns[i + 1]
      const first = firstTask(raw, turn)
      const next = firstTask(arm.turns[i + 1], nextTurn)
      const nextChanges = nextTurn?.requests.find(row => row.kind === 'task')?.transitions ?? []
      if (turn.correct !== true) flag(turn.correct === false ? 'model' : 'environment', 'business-answer', arm.name, turn.label, { correct: turn.correct })
      if (!raw.requests.length || raw.requests.some(row => row.body.model !== model || row.models?.length !== 1 || row.models[0] !== model)) flag('environment', 'model-identity', arm.name, turn.label)
      if (turn.requests.some(row => row.missingCalls.length || row.missingResults.length)) flag('environment', 'tool-pairing', arm.name, turn.label)
      const missingUsage = turn.requests.filter(row => row.tokens.input === null || row.tokens.uncachedInput === null).map(row => row.number)
      if (missingUsage.length) flag('uncovered', 'autonomous-input-usage', arm.name, turn.label, { requests: missingUsage })
      const prompt = prompts?.[turn.label]
      if (!first) flag('uncovered', 'user-prompt-delivery', arm.name, turn.label)
      for (const [requestIndex, request] of turn.requests.entries()) {
        if (request.kind !== 'task') continue
        const messages = raw.requests[requestIndex].body.messages ?? []
        let cursor = -1
        const take = (role, value) => {
          if (!value) return false
          const position = messages.findIndex((message, index) => index > cursor && message.role === role &&
            !message.tool_calls?.length && text(message.content) === value)
          if (position < 0) return false
          cursor = position
          return true
        }
        const details = { request: request.number, observed: request.nativeCheckpoint ? 'native-checkpoint' : 'absent' }
        for (const { label: retainedFrom, prompt, answer } of priorTurns) {
          if (!take('user', prompt)) flag('uncovered', 'user-prompt-preservation', arm.name, turn.label, { ...details, retainedFrom })
          if (!take('assistant', answer)) flag('uncovered', 'final-answer-preservation', arm.name, turn.label, { ...details, retainedFrom })
        }
        if (!take('user', prompt)) flag('uncovered', 'user-prompt-delivery', arm.name, turn.label, details)
      }
      priorTurns.push({ label: turn.label, prompt, answer: raw.finalText })
      const transitions = turn.requests.flatMap(row => row.transitions)
      if (turn.label === 'recover-originals') {
        for (const [factIndex, item] of turn.evidence.entries()) {
          const fact = raw.assessment.evidence[factIndex].fact
          if (arm.name === 'candidate' && first?.some(message => text(message.content).includes(fact))) {
            flag('uncovered', 'historical-isolation', arm.name, turn.label, { event: item.event, correct: turn.correct })
          }
          const observed = arm.name === 'official'
            ? item.priorResultsInContext.length > 0
            : item.calls.some(call => transitions.some(change => change.id === call.id && change.kind === 'readback-delivery' && change.exactRecovery === true))
          if (!observed) flag('uncovered', 'historical-delivery', arm.name, turn.label, { event: item.event, correct: turn.correct })
        }
      }
      if (arm.name !== 'candidate') continue
      for (const change of transitions) {
        const messages = raw.requests.find((row, index) => turn.requests[index].transitions.includes(change))?.body.messages
        const original = visible(messages, change.id)
        const later = visible(next, change.id)
        if (change.kind === 'original-delivery' && approved.has(change.tool) && largeDisplay(original) && next) {
          const owner = messages.find(message => message.role === 'assistant' && message.tool_calls?.some(call => call.id === change.id))
          const mixed = Boolean(text(owner?.content).trim())
          const replacement = nextChanges.some(item => item.kind === 'replacement' && item.id === change.id)
          if (replacement) {
            replacements++
            if (mixed) mixedReplacements++
            if (mixed && !next.some(message => JSON.stringify(message) === JSON.stringify(owner))) flag('plugin', 'mixed-prose-preservation', arm.name, turn.label, { id: change.id })
          } else if (later === original) {
            flag('uncovered', mixed ? 'mixed-replacement' : 'original-replacement', arm.name, turn.label, { id: change.id, bytes: change.bytes, observed: 'original-retained' })
          } else flag('uncovered', 'original-replacement', arm.name, turn.label, { id: change.id })
        }
        if (change.kind !== 'readback-delivery') continue
        if (change.exactRecovery === false) flag('plugin', 'readback-exactness', arm.name, turn.label, { id: change.id })
        if (change.exactRecovery !== true || !largeDisplay(original)) continue
        const retiredNext = nextChanges.some(item => item.kind === 'readback-retirement' && item.id === change.id)
        if (retiredNext) retired++
        else {
          const retained = later === original
          const protectedAfterError = retained && hasError(raw)
          if (protectedAfterError) retainedAfterError++
          flag('uncovered', 'readback-retirement', arm.name, turn.label, { id: change.id,
            observed: protectedAfterError ? 'retained-after-error' : retained ? 'original-retained' : 'receipt-unobserved' })
        }
      }
    }
  }
  if (!replacements) flag('uncovered', 'replacement-coverage', 'candidate', null)
  if (!retired) flag('uncovered', 'retirement-coverage', 'candidate', null)
  const [official, candidate] = ['official', 'candidate'].map(name => trajectory.arms.find(arm => arm.name === name))
  const inputDelta = Object.fromEntries(['input', 'uncachedInput'].map(key => {
    const a = official?.metrics[key].sum, b = candidate?.metrics[key].sum
    return [key, Number.isFinite(a) && Number.isFinite(b) ? a - b : null]
  }))
  return { passed: findings.length === 0, findings, replacements, mixedReplacements, retired, retainedAfterError, inputDelta, trajectory }
}
