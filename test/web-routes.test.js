import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { applyFiles } from '../session-files.js'

test('file cards and evidence routes preserve source and validate requests', async t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'cs-web-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const routes = new Map(), listeners = new Map()
  const session = { id: 's', async readEvents() { return [] } }
  const ctx = { sessions: { get: id => id === 's' ? session : undefined }, tools: { register() {} },
    tokenMeter: { estimateMessage: () => 1 }, on(name, fn) { listeners.set(name, fn) }, effect(fn) { fn() },
    inject(names, fn) { if (names[0] === 'webServer') fn({ webServer: { register(route) { routes.set(route.path, route); return () => {} } }, effect(fn) { fn() } }) } }
  applyFiles(ctx, { evidenceDir: dir }, { resolveSettings: () => () => ({}), answerSettings: () => ({ finalAnswerTools: [], retainByTool: new Map() }) })
  const key = createHash('sha256').update('s').digest('hex')
  const id = 'cs-file-11111111-1111-4111-8111-111111111111'
  const content = [{ type: 'text', text: 'one\ntwo\nthree' }]
  const digest = createHash('sha256').update(JSON.stringify(content)).digest('hex')
  mkdirSync(join(dir, key + '-observations'))
  writeFileSync(join(dir, key + '-' + id + '.json'), JSON.stringify({ version: 2, id, sessionId: 's', results: [{ part: 1, source: 'log', seq: 5, digest, content }] }))
  writeFileSync(join(dir, key + '-observations', '5.json'), JSON.stringify({ sessionId: 's', id, part: 1, observation: 5, source: 'log', version: digest, confirmed: true }))
  async function request(name, query, method = 'GET') {
    const route = routes.get('/api/context-staging/' + name)
    assert.equal(route.auth, 'required')
    const res = { writeHead(status, headers) { this.status = status; this.headers = headers }, end(body) { this.body = JSON.parse(body) } }
    await route.handler({ method, url: '/?' + query }, res)
    assert.equal(res.headers['Cache-Control'], 'no-store')
    return res
  }
  const cards = await request('cards', 'sessionId=s')
  assert.deepEqual(cards.body.cards[0].entries, [{ seq: 5, type: 'tool/result' }])
  assert.equal(cards.body.cards[0].status, 'committed')
  assert.equal((await request('cards', 'sessionId=s&extra=1')).status, 400)
  assert.equal((await request('cards', 'sessionId=s', 'POST')).status, 405)
  const evidence = await request('evidence', 'sessionId=s&id=' + id + '&sourceSeq=5&startLine=2&lines=1')
  assert.equal(evidence.status, 200)
  assert.equal(evidence.body.text, 'two\n')
  assert.equal(evidence.body.origin, 'display-snapshot')
  assert.equal((await request('evidence', 'sessionId=s&id=' + id + '&block=2')).body.error, 'block')
  assert.equal((await request('evidence', 'sessionId=s&id=' + id + '&startLine=4')).body.error, 'range')
  assert.equal((await request('evidence', 'sessionId=s&id=' + id + '&extra=1')).status, 400)
  assert.equal((await request('evidence', 'sessionId=s&id=missing')).status, 404)
  assert.equal((await request('evidence', 'sessionId=s&id=' + id, 'POST')).status, 405)
  assert.equal((await request('evidence', 'sessionId=s&id=' + id + '&sourceSeq=6')).body.error, 'source-missing')
  writeFileSync(join(dir, key + '-' + id + '.json'), JSON.stringify({ version: 2, id, sessionId: 's', results: [{ part: 1, source: 'log', seq: 5, digest }] }))
  assert.equal((await request('evidence', 'sessionId=s&id=' + id)).body.error, 'reference-unavailable')
})
