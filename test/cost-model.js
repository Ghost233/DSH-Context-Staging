import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request } from 'node:http'

export const model = 'summarymodel'
const gateway = 'http://127.0.0.1:54841/v1'

async function localRequest(path, body, timeout) {
  const req = request(`${gateway}/${path}`, {
    agent: false,
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    signal: AbortSignal.timeout(timeout),
  })
  const pending = once(req, 'response')
  req.end(body)
  const [response] = await pending
  if (response.statusCode !== 200) {
    response.destroy()
    throw new Error(`HTTP ${response.statusCode}`)
  }
  return response
}

export async function preflight() {
  const response = await localRequest('models', undefined, 5000)
  const chunks = []
  for await (const chunk of response) chunks.push(chunk)
  assert(JSON.parse(Buffer.concat(chunks)).data.some(item => item.id === model && item.owned_by === 'ghostmodeldeck' && item.source === 'native'),
    'The native local GMD summarymodel route was not confirmed')
  await measureModel(JSON.stringify({ model, stream: true, stream_options: { include_usage: true },
    temperature: 0, max_tokens: 24, messages: [{ role: 'user', content: 'Answer only OK. /no_think' }] }), 'OK')
}

export async function measureModel(bytes, expected) {
  const start = performance.now()
  let firstTokenMs = null
  let firstTextMs = null
  let usage = null
  let timings = null
  let finishReason = null
  let output = ''
  let complete = false
  let status
  let upstream
  try {
    upstream = await localRequest('chat/completions', bytes, 180000)
    status = upstream.statusCode
    if (!/text\/event-stream/.test(upstream.headers['content-type'] ?? '')) {
      throw new Error('Expected a streaming GMD response')
    }
    const decoder = new TextDecoder()
    let pending = ''
    for await (const chunk of upstream) {
      pending += decoder.decode(chunk, { stream: true })
      const lines = pending.split('\n')
      pending = lines.pop()
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue
        const data = line.slice(6).trim()
        if (data === '[DONE]') { complete = true; continue }
        const frame = JSON.parse(data)
        assert(!frame.error, 'Gateway returned a streaming error')
        usage = frame.usage ?? usage
        timings = frame.timings ?? timings
        finishReason = frame.choices?.[0]?.finish_reason ?? finishReason
        const delta = frame.choices?.[0]?.delta
        if (delta?.content || delta?.reasoning_content || delta?.tool_calls?.length) firstTokenMs ??= performance.now() - start
        if (delta?.content) {
          firstTextMs ??= performance.now() - start
          output += delta.content
        }
      }
    }
    assert(complete && (firstTokenMs !== null || usage), 'No usable streaming completion')
  } catch (error) {
    const stage = !upstream ? 'before stream' : firstTokenMs === null ? 'before first token' : 'during generation'
    throw new Error(`Local GMD stopped after ${Math.round(performance.now() - start)} ms (${stage}: ${error.message})`)
  } finally {
    upstream?.destroy()
  }
  return { status, finishReason, inputTokens: usage?.prompt_tokens ?? null, outputTokens: usage?.completion_tokens ?? null,
    cachedInputTokens: usage?.prompt_tokens_details?.cached_tokens ?? null, prefillMs: timings?.prompt_ms ?? null,
    firstTokenMs, firstTextMs, totalMs: performance.now() - start, correct: output.trim() === expected }
}
