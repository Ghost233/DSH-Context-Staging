import { randomUUID } from 'node:crypto'

export const inject = ['tools', 'webServer']

// This fixture authorizes only its own requests to an isolated loopback host.
export function apply(ctx) {
  const token = randomUUID()
  const peer = { signal: new AbortController().signal }
  ctx.on('webserver/authorize', (request, policy) => {
    if (policy !== 'required' || request.url.pathname !== '/api/context-staging/storage') return
    return request.headers.authorization === `Bearer ${token}` ? { kind: 'allow', peer } : { kind: 'deny', status: 401 }
  })
  ctx.tools.register({
    name: 'staging_cleanup_probe',
    description: 'Exercise the isolated Settings storage route over HTTP.',
    parameters: {
      type: 'object', required: ['sessionId', 'scope'], additionalProperties: false,
      properties: {
        sessionId: { type: 'string' }, cardId: { type: 'string' },
        scope: { type: 'string', enum: ['inspect', 'anonymous', 'evidence', 'card', 'session'] },
      },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ sessionId, scope, cardId }) {
      const url = new URL('/api/context-staging/storage', ctx.webServer.getOrigin())
      const deleting = scope !== 'inspect' && scope !== 'anonymous'
      const headers = {}
      if (scope !== 'anonymous') headers.Authorization = `Bearer ${token}`
      if (deleting) {
        url.search = new URLSearchParams({ sessionId, scope, ...(cardId && { cardId }) })
        headers['X-Context-Staging-Confirm'] = `delete-${scope}`
      }
      const response = await fetch(url, { method: deleting ? 'DELETE' : 'GET', headers, signal: AbortSignal.timeout(5000) })
      const body = response.headers.get('content-type')?.includes('application/json') ? await response.json() : {}
      const row = body.sessions?.find(entry => entry.sessionId === sessionId)
      return `STAGING-CLEANUP ${JSON.stringify({ scope, status: response.status, cardBytes: row?.cardBytes,
        snapshotBytes: row?.snapshotBytes, running: row?.running, error: body.error })}`
    },
  })
}
