import { execFile } from 'node:child_process'

export const inject = ['tools']

export function apply(ctx, { sourcePath }) {
  ctx.tools.register({
    name: 'version_fidelity_probe',
    description: 'Run the current synthetic audit source and return its process exit code and exact output.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute() {
      return new Promise((resolve, reject) => {
        execFile(process.execPath, [sourcePath], { timeout: 5000, maxBuffer: 16384 }, (error, stdout, stderr) => {
          if (error && !Number.isInteger(error.code) && !error.signal) {
            reject(error)
            return
          }
          resolve(JSON.stringify({ stdout, stderr, code: error ? error.code : 0, signal: error?.signal ?? null }))
        })
      })
    },
  })
}
