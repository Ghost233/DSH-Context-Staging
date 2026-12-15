import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { prepareAutonomousTask } from './autonomous-cost-material.js'

// Reuse the paired fixture and its initial inspection turns without revealing the later facts.
export async function prepareJointTask(cwd, manifest) {
  const task = await prepareAutonomousTask(cwd, manifest)
  const material = manifest.scenarios['long-session-31']
  const logs = [material.logs[0], material.logs[11]]
  const recovery = {
    label: 'recover-originals',
    prompt: `Both incident exports have since been replaced. For each originally inspected export, report the exact detail for the following event: ${logs.map(log => `${log.name} event ${String(log.targetEvent).padStart(3, '0')}`).join('; ')}. Return exactly one line per export, in that order, formatted as filename: detail. Use UNKNOWN if the original cannot be verified.`,
    evidence: logs.map(log => ({ query: log.name, fact: log.marker, event: log.targetEvent })),
    judge: text => text.trim() === logs.map(log => `${log.name}: ${log.marker}`).join('\n'),
    before: async () => {
      for (const log of logs) await writeFile(join(cwd, material.logsDir, log.name), 'This export has been replaced; the original is no longer available in the workspace.\n')
    },
  }
  return { files: task.files, turns: [...task.turns.slice(0, 2), recovery, task.turns.at(-1)] }
}
