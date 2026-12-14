import { randomUUID } from 'node:crypto'

export const inject = ['tools', 'webServer']

// This fixture authorizes only its own requests to isolated loopback quota routes.
export function apply(ctx) {
  const token = randomUUID()
  const peer = { signal: new AbortController().signal }
  const storagePath = '/api/context-staging/storage'
  const quotaPath = '/api/context-staging/storage/quota'
  ctx.on('webserver/authorize', (request, policy) => {
    if (policy !== 'required' || ![storagePath, quotaPath].includes(request.url.pathname)) return
    return request.headers.authorization === `Bearer ${token}` ? { kind: 'allow', peer } : { kind: 'deny', status: 401 }
  })
  async function call(path, method = 'GET', body, extraHeaders = {}) {
    const url = new URL(path, ctx.webServer.getOrigin())
    const headers = { ...extraHeaders }
    if (!call.anonymous) headers.Authorization = `Bearer ${token}`
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const response = await fetch(url, {
      method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(5000),
    })
    const payload = response.headers.get('content-type')?.includes('application/json') ? await response.json() : {}
    return { status: response.status, body: payload }
  }
  ctx.tools.register({
    name: 'staging_quota_probe',
    description: 'Exercise isolated Context Staging storage quota routes and workspace archive notifications.',
    parameters: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['status', 'usage', 'set-ratio', 'update', 'reset', 'archive', 'unarchive', 'anonymous-status', 'delete-session'] },
        ratio: { type: 'number' },
        policy: { type: 'object' },
        sessionId: { type: 'string' },
      },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ action, ratio, policy, sessionId }) {
      let result
      if (action === 'status') result = await call(quotaPath)
      else if (action === 'usage') result = await call(storagePath)
      else if (action === 'anonymous-status') {
        call.anonymous = true
        try { result = await call(quotaPath) } finally { call.anonymous = false }
      } else if (action === 'set-ratio') {
        const usage = await call(storagePath)
        const quotaBytes = Math.max(1, Math.ceil(usage.body.totalBytes / ratio))
        result = await call(quotaPath, 'PUT', { quotaBytes })
      } else if (action === 'update') {
        result = await call(quotaPath, 'PUT', policy)
      } else if (action === 'reset') {
        result = await call(quotaPath, 'PUT', { reset: true })
      } else if (action === 'archive') {
        await ctx.parallel('workspace/session-archived', { sessionId })
        result = { status: 200, body: { sessionId, archived: true } }
      } else if (action === 'unarchive') {
        await ctx.parallel('workspace/session-unarchiving', { sessionId })
        result = { status: 200, body: { sessionId, archived: false } }
      } else if (action === 'delete-session') {
        result = await call(`${storagePath}?sessionId=${encodeURIComponent(sessionId)}`, 'DELETE', undefined, { 'x-context-staging-confirm': 'delete-session' })
      }
      return `STAGING-QUOTA ${JSON.stringify({ action, ...result })}`
    },
  })
}
