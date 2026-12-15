import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export function describeAutonomousTurns(manifest) {
  const material = manifest.scenarios['long-session-31']
  const logs = [material.logs[0], material.logs[11]]
  const target = logs.at(-1)
  const inspections = logs.map((log, index) => ({
    label: `inspect-${index + 1}`,
    prompt: `Review the ${index === 0 ? 'first' : 'second'} incident export by filename order. Report its total event count, WARN count and the exact detail for event 010. Return one line formatted as events=<count>; WARN=<count>; detail=<value>.`,
    answer: `events=${log.lines.length}; WARN=${log.warnings}; detail=${log.extraction}`,
    evidence: [{ query: log.name, fact: log.extraction, event: 10 }],
  }))
  const event = String(target.targetEvent).padStart(3, '0')
  return [
    ...inspections,
    {
      label: 'recover-observation',
      prompt: `The second export has expired. In the earlier version you inspected, what was the exact detail for event ${event}? Give only the detail value, or UNKNOWN if you cannot verify it.`,
      answer: target.marker,
      evidence: [{ query: target.name, fact: target.marker, event: target.targetEvent }],
    },
    {
      label: 'handoff',
      prompt: 'For the incident handoff, report the combined WARN count from the two exports as originally inspected. Give only the number, or UNKNOWN if you cannot verify it.',
      answer: String(logs.reduce((sum, log) => sum + log.warnings, 0)),
      evidence: [],
    },
  ]
}

export async function prepareAutonomousTask(cwd, manifest) {
  const material = manifest.scenarios['long-session-31']
  const directory = join(cwd, material.logsDir)
  const logs = [material.logs[0], material.logs[11]]
  const files = {}
  await mkdir(directory)
  for (const log of logs) {
    const content = log.lines.join('\n') + '\n'
    await writeFile(join(directory, log.name), content)
    files[join(material.logsDir, log.name)] = createHash('sha256').update(content).digest('hex')
  }
  const guide = 'The incident exports are in the log directory. Each row has an event number, severity and detail. Numbering starts at 000. The filenames are ordered by their embedded sequence numbers.\n'
  await writeFile(join(cwd, material.guideName), guide)
  files[material.guideName] = createHash('sha256').update(guide).digest('hex')
  const turns = describeAutonomousTurns(manifest).map(({ answer, ...turn }) => ({ ...turn, judge: text => text.trim() === answer }))
  turns.find(turn => turn.label === 'recover-observation').before = () => writeFile(join(directory, logs[1].name), 'The incident export has expired from the workspace.\n')
  return { files, turns }
}
