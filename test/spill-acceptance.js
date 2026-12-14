import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, lstat, mkdir, mkdtemp, readFile, realpath, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const verifyIndex = process.argv.indexOf('--verify')
const ranged = process.argv.includes('--ranged')
const verifyDir = verifyIndex < 0 ? undefined : process.argv[verifyIndex + 1]
assert(verifyIndex < 0 || verifyDir, 'Pass the capture directory after --verify')
const cli = process.env.DSH_INSTALL_DIR && resolve(process.env.DSH_INSTALL_DIR, 'lib/bin.js')
assert(verifyDir || cli, 'Set DSH_INSTALL_DIR to the installed DSH CLI package')
const node = process.env.DSH_NODE_EXECUTABLE || process.execPath
const root = verifyDir ? resolve(verifyDir) : await mkdtemp(join(import.meta.dirname, '.acceptance-'))
const bundle = resolve(import.meta.dirname, '..')
const fixturePath = resolve(import.meta.dirname, 'fixture.js')
const model = 'summarymodel'
const visible = '02e98a7dd4b06f2c'
const card = 'Context staging card cs-'
const truncation = 'Output was truncated'
const prompt = 'Run the scripted Spill coexistence test.'
const legacyId = 'legacy-spill-snapshot-control'
// Official preview sizing includes the locator, so the off case uses the same path length as "spill".
const disabledGroup = 's-off'

function fakeResponse(response, step, requests, checkExpiry) {
  const id = JSON.stringify(requests.at(-1).messages).match(/Saved output (cs-[a-f0-9-]+)/)?.[1] ?? 'baseline'
  const name = ['staging_fixture', 'context_staging_stage', 'context_staging_read'][step]
    ?? (checkExpiry ? ['read', 'context_staging_read', undefined, 'context_staging_read', 'context_staging_read',
      ranged ? 'context_staging_read' : undefined, ranged ? 'context_staging_review' : undefined][step - 3] : undefined)
  const locator = name === 'read' ? spillLocator(result(requests[1], 'staging_fixture')) : undefined
  const args = [{}, { conclusion: 'The fixture contains temperature records.' }, { id }, { file_path: locator }, { id }, undefined, { id }, { id: legacyId },
    { id, selection: { block: 1, startLine: 1, endLine: 2 } }, { id }][step]
  const delta = name ? { role: 'assistant', tool_calls: [{ index: 0, id: `fixture-call-${step}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } : { role: 'assistant', content: 'DONE' }
  const chunk = choices => JSON.stringify({ object: 'chat.completion.chunk', id: `fixture-${step}`, created: 0, model, choices })
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  response.write(`data: ${chunk([{ index: 0, delta, finish_reason: null }])}\n\n`)
  response.end(`data: ${chunk([{ index: 0, delta: {}, finish_reason: name ? 'tool_calls' : 'stop' }])}\n\ndata: [DONE]\n\n`)
}

function spillLocator(text) {
  return text?.match(/Full formatted result stored at: (.+?)\. Use read/)?.[1]
}

async function run(group, enabled, failSave = false) {
  if (verifyDir) {
    return JSON.parse(await readFile(join(root, group, 'requests.json'), 'utf8'))
  }
  const requests = []
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.method, 'POST')
      assert.equal(request.url, '/v1/chat/completions')
      const parts = []
      for await (const part of request) parts.push(part)
      const bytes = Buffer.concat(parts)
      const data = JSON.parse(bytes)
      assert.equal(data.model, model)
      requests.push(data)
      if (group === 'spill' && requests.length === 5) {
        const messages = data.messages
        const call = messages.flatMap(message => message.tool_calls ?? []).find(item => item.id === 'fixture-call-3')
        const output = messages.find(message => message.role === 'tool' && message.tool_call_id === call?.id)?.content
        assert(output?.includes(visible) && output.includes(truncation), 'explicit read must succeed before expiry')
        const file = JSON.parse(call.function.arguments).file_path
        const spillRoot = await realpath(join(root, group, 'home', 'spill'))
        const fileInfo = await lstat(file)
        assert(fileInfo.isFile() && !fileInfo.isSymbolicLink(), 'Spill target must be a regular file')
        const actual = await realpath(file)
        const local = relative(spillRoot, actual)
        assert(local && !isAbsolute(local) && !local.startsWith('..' + sep) && local !== '..', 'Spill target must be inside the isolated root')
        const stored = await readFile(actual, 'utf8')
        assert(stored.includes(visible) && stored.includes(truncation), 'Spill file must contain the verified fixture')
        await unlink(actual)
        await assert.rejects(access(actual), { code: 'ENOENT' })
        await writeFile(join(root, group, 'expiry.json'), JSON.stringify({ deleted: true, file: actual }))
      }
      fakeResponse(response, requests.length - 1, requests, group === 'spill')
    } catch (error) {
      if (response.headersSent) response.destroy()
      else response.writeHead(500).end(error.message)
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const baseURL = `http://127.0.0.1:${server.address().port}/v1`
    const home = join(root, group, 'home')
    const cwd = join(root, group, 'workspace')
    await mkdir(home, { recursive: true })
    await mkdir(cwd, { recursive: true })
    const toolPath = dirname(node)
    const env = {
      PATH: [join(toolPath, 'bin'), toolPath, process.env.PATH ?? '/usr/bin:/bin'].join(delimiter),
      HOME: home, TMPDIR: home, DSH_HOME: home, DSH_AGENTS_HOME: home, DSH_TELEMETRY_DISABLED: '1',
      NO_PROXY: '127.0.0.1', XDG_CACHE_HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
      npm_config_store_dir: join(home, 'pnpm-store'),
    }
    const install = spawn(node, [cli, 'plugin', '--profile', 'headless', 'add', `link:${bundle}`, '--offline', '--ignore-scripts'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 })
    let installLog = ''
    install.stdout.on('data', text => { installLog += text })
    install.stderr.on('data', text => { installLog += text })
    const [installCode] = await once(install, 'close')
    await writeFile(join(root, group, 'install.txt'), installLog)
    assert.equal(installCode, 0, installLog)
    const profile = JSON.parse(await readFile(join(home, 'profiles', 'headless', 'package.json'), 'utf8'))
    assert(profile.dsh.profile.bundles.includes('dsh-context-staging'))
    const patch = join(home, 'acceptance.yml')
    await writeFile(patch, JSON.stringify([
      ...['settings', 'llm-deepseek', 'llm-deepseek-account', 'session-title-llm', 'deepseek-auth', 'web-search-deepseek', 'web-deepseek-api', 'llm-retry'].map(id => ({ id, disabled: true })),
      { id: 'tool-registry-native', disabled: false },
      { id: 'tool-registry-ptc', disabled: true },
      { id: 'agent-default-model', config: { provider: 'gmd', model } },
      { id: 'llm-pi-ai', config: { providers: { gmd: { api: 'openai-completions', baseURL, headers: { Authorization: 'Bearer loopback-fixture' }, models: [{ id: model, contextWindow: 65536, maxTokens: 2048 }] } } } },
      { insert: [{ id: 'staging-fixture', name: fixturePath }] },
      { id: 'spill-policy', config: group === 'no-budget' ? {} : { maxInlineTokens: 500 } },
      { id: 'spill-local', disabled: group === 'no-backend', config: { root: group === 'spill-failure' ? patch : join(home, 'spill'), cleanupPeriodDays: 0 } },
      ...(!enabled || failSave ? [{ id: 'context-staging', config: { enabled, snapshotPath: failSave ? home : join(home, 'disabled.sqlite') } }] : []),
    ], null, 2))
    async function launch(label, args) {
      const child = spawn(node, [cli, '--profile', 'headless', '--patch', patch, '--json', ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 300000 })
      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8').on('data', text => { stdout += text })
      child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
      const [code, signal] = await once(child, 'close')
      await writeFile(join(root, group, `${label}.jsonl`), stdout)
      await writeFile(join(root, group, `${label}-stderr.txt`), stderr)
      console.log(JSON.stringify({ group, label, installCode, code, signal, requests: requests.length, artifacts: join(root, group) }))
      assert.equal(code, 0, stderr || stdout)
      return JSON.parse(stdout.split('\n').find(line => line.startsWith('{"type":"session"')) ?? '{}').sessionId
    }
    const sessionId = await launch('stdout', [prompt])
    const database = join(home, 'storages', 'context-staging', 'snapshots.sqlite')
    if (enabled && !failSave) await access(database)
    if (group === 'spill') {
      assert(sessionId, 'Expected an isolated Session ID')
      // Seed a legacy-format control using only the preview captured in the first request.
      const preview = result(requests[1], 'staging_fixture')
      const id = result(requests[2], 'context_staging_stage')?.match(/Saved output (cs-[a-f0-9-]+)/)?.[1]
      {
        using connection = new DatabaseSync(database)
        const row = connection.prepare('SELECT source_seq, content, card FROM snapshots WHERE session_id = ? AND id = ?').get(sessionId, id)
        assert.match(JSON.parse(row.content).sha256, /^[a-f0-9]{64}$/)
        connection.prepare('INSERT INTO snapshots (session_id, id, source_seq, content, card) VALUES (?, ?, ?, ?, ?)')
          .run(sessionId, legacyId, row.source_seq, JSON.stringify([{ type: 'text', text: preview }]), row.card)
      }
      assert.equal(await launch('reopened', ['--session-id', sessionId, 'Read both saved previews after expiry.']), sessionId)
    }
    await writeFile(join(root, group, 'requests.json'), JSON.stringify(requests, null, 2))
    return requests
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

const groups = {}
for (const group of ['spill', disabledGroup, 'no-budget', 'no-backend', 'spill-failure', 'stage-failure']) groups[group] = await run(group, group !== disabledGroup, group === 'stage-failure')
function result(request, name) {
  const ids = new Set(request.messages.flatMap(m => m.tool_calls ?? []).filter(c => c.function.name === name).map(c => c.id))
  return request.messages.findLast(m => m.role === 'tool' && ids.has(m.tool_call_id))?.content
}
for (const [group, requests] of Object.entries(groups)) {
  const initial = result(requests[1], 'staging_fixture')
  assert(initial, `${group}: missing original fixture result`)
  const spilled = initial.includes('Full formatted result stored at: ')
  assert.equal(spilled, ['spill', disabledGroup, 'stage-failure'].includes(group), `${group}: unexpected spill outcome`)
  if (!spilled) {
    assert(initial.includes(visible) && initial.includes(truncation), `${group}: original fixture output was not retained`)
    assert.equal(initial, result(groups['no-budget'][1], 'staging_fixture'))
  }
  const after = result(requests[2], 'staging_fixture')
  if (group === 'stage-failure') {
    assert.equal(after, initial, 'staging save failure must preserve Spill preview')
    assert(result(requests[2], 'context_staging_stage')?.includes('Could not save the snapshot'))
  } else if (group === disabledGroup) {
    assert.equal(after, initial)
    const enabled = result(groups.spill[1], 'staging_fixture')
    assert.equal(initial.replace(spillLocator(initial), '<isolated locator>'), enabled.replace(spillLocator(enabled), '<isolated locator>'))
  } else {
    assert(after?.startsWith(card), `${group}: staging card missing`)
    assert.equal(result(requests[3], 'context_staging_read'), initial, `${group}: readback differs from observed result`)
  }
  if (group === 'spill') {
    assert(!initial.includes(visible) && initial.includes('Omitted '), 'Initial Spill preview must omit the middle marker')
    const retrieved = result(requests[4], 'read')
    assert(retrieved?.includes(visible), 'explicit host read did not retrieve Spill original')
    assert(retrieved?.includes(truncation), 'Spill original did not preserve fixture truncation notice')
    assert.equal(result(requests[5], 'context_staging_read'), initial, 'stage ID must recover the exact preview after Spill expiry')
    assert.equal(result(requests[7], 'context_staging_read'), initial, 'Session reference must survive expiry and restart')
    assert.equal(result(requests[8], 'context_staging_read'), initial, 'Legacy SQLite snapshot must survive expiry and restart')
    if (ranged) {
      const excerpt = result(requests[9], 'context_staging_read')
      assert.match(excerpt, /Partial readback.*\nSession event \d+, displayed block 1, lines 1–2 of \d+; SHA-256 [a-f0-9]{64}/)
      assert(excerpt.includes('record 0 temperature stable checksum 0\nrecord 1 temperature stable checksum 127\n'))
      assert(!excerpt.includes(visible), 'Ranged read must not recover the omitted middle')
      assert(!excerpt.includes('record 2 temperature stable checksum 254'))
      assert(excerpt.includes('\n[...]\n'), 'The original Spill middle boundary must stay visible')
      assert(excerpt.includes('Output was truncated by the fixture.  \n'))
      const originalNotice = initial.slice(initial.lastIndexOf('\n\n(Omitted ') + 2)
      assert(originalNotice.startsWith('(Omitted ') && excerpt.endsWith(originalNotice), 'Ranged read must reproduce the original Spill notice')
      const review = JSON.parse(result(requests[10], 'context_staging_review'))
      assert.equal(review.status, 'unverified')
      assert.match(review.message, /historical conclusion is unchanged/i)
      assert(!review.correctionId)
    }
    assert.equal(JSON.parse(await readFile(join(root, group, 'expiry.json'), 'utf8')).deleted, true)
  }
  console.log(JSON.stringify({ group, spilled, keptOriginal: group === 'stage-failure' || group === disabledGroup, expiredReferenceAndSnapshotReopened: group === 'spill', rangedAfterExpiry: group === 'spill' && ranged }))
}
