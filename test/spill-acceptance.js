import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, cp, lstat, mkdir, mkdtemp, readFile, realpath, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const verifyIndex = process.argv.indexOf('--verify')
const ranged = process.argv.includes('--ranged')
const crash = process.argv.includes('--crash-recovery')
const real = process.argv.includes('--real')
const crashGroups = ['snapshot-write', 'snapshot-saved', 'replacement-durable', 'outcome-unknown']
assert(!crash || !ranged, 'Run crash and ranged Spill checks separately')
assert(!real || crash, 'Real inference is available for crash recovery only')
const verifyDir = verifyIndex < 0 ? undefined : process.argv[verifyIndex + 1]
assert(verifyIndex < 0 || verifyDir, 'Pass the capture directory after --verify')
const cli = process.env.DSH_INSTALL_DIR && resolve(process.env.DSH_INSTALL_DIR, 'lib/bin.js')
assert(verifyDir || cli, 'Set DSH_INSTALL_DIR to the installed DSH CLI package')
const node = process.env.DSH_NODE_EXECUTABLE || process.execPath
const root = verifyDir ? resolve(verifyDir) : await mkdtemp(join(import.meta.dirname, '.acceptance-'))
const bundle = resolve(import.meta.dirname, '..')
const fixturePath = resolve(import.meta.dirname, 'fixture.js')
const model = 'summarymodel'
const gateway = 'http://127.0.0.1:54841/v1'
const visible = '02e98a7dd4b06f2c'
const card = 'Context staging card cs-'
const truncation = 'Output was truncated'
const prompt = 'Run the scripted Spill coexistence test.'
const legacyId = 'legacy-spill-snapshot-control'
// Official preview sizing includes the locator, so the off case uses the same path length as "spill".
const disabledGroup = 's-off'
if (real && !verifyDir) {
  const response = await fetch(`${gateway}/models`, { redirect: 'error', signal: AbortSignal.timeout(5000) })
  assert(response.ok, `GMD model listing returned ${response.status}`)
  const { data } = await response.json()
  assert(data.some(item => item.id === model && item.owned_by === 'ghostmodeldeck'), 'The local GMD route is unavailable')
}

async function crashBundle(group) {
  const target = join(root, group, 'crash-bundle')
  await mkdir(target, { recursive: true })
  for (const file of ['package.json', 'cordis.patch.yml', 'locale', 'icon.svg']) await cp(join(bundle, file), join(target, file), { recursive: true })
  const source = await readFile(join(bundle, 'index.js'), 'utf8')
  const saved = '      await yieldToHost()\n      let reason = check()'
  const [anchor, fault] = {
    'snapshot-write': [
      "      connection.exec('COMMIT')\n    } catch (error) {\n      connection.exec('ROLLBACK')\n      throw error\n    }\n  }\n\n  function settle",
      '      process.kill(process.pid, "SIGKILL")',
    ],
    'snapshot-saved': [saved, '      process.kill(process.pid, "SIGKILL")'],
    'replacement-durable': ['if (await ctx.sessions.flush(session)) settle(session, ids)',
      'if (await ctx.sessions.flush(session)) process.kill(process.pid, "SIGKILL")'],
    'outcome-unknown': [saved, '      process.kill(process.pid, "SIGKILL")'],
  }[group]
  assert.equal(source.split(anchor).length, 2, `Crash point ${group} must be unique`)
  const injection = `if (process.env.STAGING_CRASH === ${JSON.stringify(group)}) {\n${fault}\n}`
  let instrumented = source.replace(anchor, `${injection}\n${anchor}`)
  if (group === 'outcome-unknown') {
    const probe = '              const [event] = await session.readEvents(seq, seq + 1)'
    assert.equal(instrumented.split(probe).length, 2)
    instrumented = instrumented.replace(probe, `              throw new Error("Isolated point read unavailable")\n${probe}`)
  }
  await writeFile(join(target, 'index.js'), instrumented)
  return target
}

function fakeResponse(response, step, requests, checkExpiry, readArgs, reopened = false) {
  const id = requests[2] && result(requests[2], 'context_staging_stage', undefined, 'fixture-call-1')?.match(/Saved output (cs-[a-f0-9-]+)/)?.[1] || 'baseline'
  const name = reopened ? readArgs && 'context_staging_read'
    : ['staging_fixture', 'context_staging_stage', 'context_staging_read'][step]
      ?? (checkExpiry ? ['read', 'context_staging_read', undefined, 'context_staging_read', 'context_staging_read',
        ranged ? 'context_staging_read' : undefined, ranged ? 'context_staging_review' : undefined][step - 3] : undefined)
  const locator = name === 'read' ? spillLocator(result(requests[1], 'staging_fixture')) : undefined
  const args = readArgs ?? [{}, { conclusion: 'The fixture contains temperature records.' }, { id }, { file_path: locator }, { id }, undefined, { id }, { id: legacyId },
    { id, selection: { block: 1, startLine: 1, endLine: 2 } }, { id }][step]
  const delta = name ? { role: 'assistant', tool_calls: [{ index: 0, id: `fixture-call-${requests.length - 1}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } : { role: 'assistant', content: 'DONE' }
  const chunk = choices => JSON.stringify({ object: 'chat.completion.chunk', id: `fixture-${step}`, created: 0, model, choices })
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  response.write(`data: ${chunk([{ index: 0, delta, finish_reason: null }])}\n\n`)
  response.end(`data: ${chunk([{ index: 0, delta: {}, finish_reason: name ? 'tool_calls' : 'stop' }])}\n\ndata: [DONE]\n\n`)
}

function spillLocator(text) {
  return text?.match(/Full formatted result stored at: (.+?)\. Use read/)?.[1]
}

async function run(group, enabled, failSave = false) {
  let resumedAt
  let crashId
  if (verifyDir) {
    return JSON.parse(await readFile(join(root, group, 'requests.json'), 'utf8'))
  }
  const requests = []
  const upstreamStatuses = []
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
      if (real) {
        const upstream = await fetch(`${gateway}/chat/completions`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: bytes,
          redirect: 'error', signal: AbortSignal.timeout(45000),
        })
        upstreamStatuses.push(upstream.status)
        assert(upstream.ok, `Local GMD returned ${upstream.status}`)
        response.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') })
        for await (const chunk of upstream.body) response.write(chunk)
        return response.end()
      }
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
      if (crash && resumedAt !== undefined) {
        const step = requests.length - 1 - resumedAt
        const id = JSON.stringify(requests[resumedAt].messages).match(/(?:Context staging card |saved ID: )(cs-[a-f0-9-]+)/)?.[1]
        const call = step < 2 && id ? { id, view: step === 0 ? 'card' : 'evidence' } : undefined
        fakeResponse(response, step, requests, false, call, true)
      } else fakeResponse(response, requests.length - 1, requests, group === 'spill')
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
    const installedBundle = crash ? await crashBundle(group) : bundle
    const install = spawn(node, [cli, 'plugin', '--profile', 'headless', 'add', `link:${installedBundle}`, '--offline', '--ignore-scripts'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 })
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
    async function launch(label, args, crashAt) {
      const child = spawn(node, [cli, '--profile', 'headless', '--patch', patch, '--json', ...args], {
        cwd, env: crashAt ? { ...env, STAGING_CRASH: crashAt } : env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000,
      })
      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8').on('data', text => { stdout += text })
      child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
      const [code, signal] = await once(child, 'close')
      await writeFile(join(root, group, `${label}.jsonl`), stdout)
      await writeFile(join(root, group, `${label}-stderr.txt`), stderr)
      console.log(JSON.stringify({ group, label, installCode, code, signal, requests: requests.length, artifacts: join(root, group) }))
      if (crashAt) assert.equal(signal, 'SIGKILL', stderr || stdout)
      else assert.equal(code, 0, stderr || stdout)
      return JSON.parse(stdout.split('\n').find(line => line.startsWith('{"type":"session"')) ?? '{}').sessionId
    }
    const sessionId = await launch('stdout', [crash
      ? 'Call staging_fixture, then call context_staging_stage with the exact conclusion "The fixture contains temperature records." Do not quote any tool output.'
      : prompt], crash ? group : undefined)
    const database = join(home, 'storages', 'context-staging', 'snapshots.sqlite')
    if (enabled && !failSave) await access(database)
    if (crash) {
      assert(sessionId, 'Expected an isolated Session ID')
      {
        using connection = new DatabaseSync(database)
        const rows = connection.prepare("SELECT s.id FROM snapshots AS s JOIN submissions AS p USING (session_id, id) WHERE s.session_id = ? AND p.status = 'pending'").all(sessionId)
        assert.equal(rows.length, group === 'snapshot-write' ? 0 : 1)
        assert.equal(connection.prepare('SELECT COUNT(*) AS count FROM snapshots WHERE session_id = ?').get(sessionId).count, rows.length)
        crashId = rows[0]?.id
      }
      const preview = result(requests[1], 'staging_fixture')
      const file = await realpath(spillLocator(preview))
      const spillRoot = await realpath(join(home, 'spill'))
      assert(file.startsWith(spillRoot + sep), 'Only expire the isolated fixture file')
      assert((await readFile(file, 'utf8')).includes(visible))
      await unlink(file)
      resumedAt = requests.length
      const resume = crashId
        ? [
          'Use the card ID from the tool result or recovery notice shown in this request. Replace CARD_ID with that exact ID.',
          'Make two separate tool calls to context_staging_read. The first call arguments must be {"id":"CARD_ID","view":"card"}.',
          'The second call arguments must be {"id":"CARD_ID","view":"evidence"}. Include the view field in both calls.',
          'Then respond only DONE. Do not repeat the original tool or quote either readback.',
        ].join(' ')
        : 'Respond only DONE. Do not call tools.'
      assert.equal(await launch('reopened', ['--session-id', sessionId, resume]), sessionId)
      await assert.rejects(access(file), { code: 'ENOENT' })
      {
        using connection = new DatabaseSync(database, { readOnly: true })
        const journal = connection.prepare('SELECT status FROM submissions WHERE session_id = ?').all(sessionId)
        assert.deepEqual(journal.map(row => row.status), group === 'snapshot-saved' ? ['unsubmitted']
          : group === 'outcome-unknown' ? ['unknown'] : [])
        assert.equal(connection.prepare('SELECT COUNT(*) AS count FROM snapshots WHERE session_id = ?').get(sessionId).count, crashId ? 1 : 0)
      }
      await writeFile(join(root, group, 'crash.json'), JSON.stringify({ resumedAt, crashId, expired: true, upstreamStatuses }))
    } else if (group === 'spill') {
      assert(sessionId, 'Expected an isolated Session ID')
      // Seed a legacy-format control using only the preview captured in the first request.
      const preview = result(requests[1], 'staging_fixture')
      const id = result(requests[2], 'context_staging_stage', undefined, 'fixture-call-1')?.match(/Saved output (cs-[a-f0-9-]+)/)?.[1]
      assert(id, 'Expected the original stage ID')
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
if (crash) {
  for (const group of crashGroups) {
    const requests = await run(group, true)
    const { resumedAt, crashId, expired, upstreamStatuses } = JSON.parse(await readFile(join(root, group, 'crash.json'), 'utf8'))
    if (real) assert.deepEqual(upstreamStatuses, requests.map(() => 200))
    const initial = result(requests[1], 'staging_fixture')
    assert(spillLocator(initial) && !initial.includes(visible) && expired)
    assert.equal(result(requests[resumedAt], 'staging_fixture'), group === 'replacement-durable'
      ? `Context staging card ${crashId}\nThe fixture contains temperature records.\nRead original with context_staging_read.` : initial)
    if (crashId) {
      const viewed = result(requests.at(-1), 'context_staging_read', 'card')
      assert(viewed?.startsWith(`Context staging card ${crashId}`))
      if (group === 'outcome-unknown' || group === 'snapshot-saved') {
        const notice = `Context Staging retained evidence after reopening. Use context_staging_read with a saved ID: ${crashId}`
        assert(JSON.stringify(requests[resumedAt].messages).includes(notice))
        for (const request of requests.slice(resumedAt)) {
          assert(request.messages.filter(message => String(message.content).includes(notice)).length <= 1)
        }
        assert.match(viewed, group === 'outcome-unknown' ? /Replacement outcome is unknown/ : /Replacement was not submitted/)
      }
      if (group === 'replacement-durable') assert.doesNotMatch(viewed, /Replacement /)
      assert.equal(result(requests.at(-1), 'context_staging_read', 'evidence'), initial)
    }
    const calls = requests.flatMap(request => request.messages.flatMap(message => message.tool_calls ?? []))
    for (const name of ['staging_fixture', 'context_staging_stage']) {
      assert.equal(new Set(calls.filter(call => call.function.name === name).map(call => call.id)).size, 1)
    }
    console.log(JSON.stringify({ group, requests: requests.length, upstreamStatuses, previewBytes: Buffer.byteLength(initial), expired, recovered: Boolean(crashId) }))
  }
  process.exit(0)
}
for (const group of ['spill', disabledGroup, 'no-budget', 'no-backend', 'spill-failure', 'stage-failure']) groups[group] = await run(group, group !== disabledGroup, group === 'stage-failure')
function result(request, name, view, callId) {
  const ids = new Set(request.messages.flatMap(m => m.tool_calls ?? []).filter(c =>
    c.function.name === name && (callId === undefined || c.id === callId) && (view === undefined || JSON.parse(c.function.arguments).view === view)).map(c => c.id))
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
    assert.equal(result(requests[3], 'context_staging_read', undefined, 'fixture-call-2'), initial, `${group}: readback differs from observed result`)
  }
  if (group === 'spill') {
    assert(!initial.includes(visible) && initial.includes('Omitted '), 'Initial Spill preview must omit the middle marker')
    const retrieved = result(requests[4], 'read')
    assert(retrieved?.includes(visible), 'explicit host read did not retrieve Spill original')
    assert(retrieved?.includes(truncation), 'Spill original did not preserve fixture truncation notice')
    assert.equal(result(requests[5], 'context_staging_read', undefined, 'fixture-call-4'), initial, 'stage ID must recover the exact preview after Spill expiry')
    assert.equal(result(requests[7], 'context_staging_read', undefined, 'fixture-call-6'), initial, 'Session reference must survive expiry and restart')
    assert.equal(result(requests[8], 'context_staging_read', undefined, 'fixture-call-7'), initial, 'Legacy SQLite snapshot must survive expiry and restart')
    if (ranged) {
      const excerpt = result(requests[9], 'context_staging_read', undefined, 'fixture-call-8')
      assert.match(excerpt, /Partial readback.*\nSession event \d+, displayed block 1, lines 1–2 of \d+; SHA-256 [a-f0-9]{64}/)
      assert(excerpt.includes('record 0 temperature stable checksum 0\nrecord 1 temperature stable checksum 127\n'))
      assert(!excerpt.includes(visible), 'Ranged read must not recover the omitted middle')
      assert(!excerpt.includes('record 2 temperature stable checksum 254'))
      assert(excerpt.includes('\n[...]\n'), 'The original Spill middle boundary must stay visible')
      assert(excerpt.includes('Output was truncated by the fixture.  \n'))
      const originalNotice = initial.slice(initial.lastIndexOf('\n\n(Omitted ') + 2)
      assert(originalNotice.startsWith('(Omitted ') && excerpt.endsWith(originalNotice), 'Ranged read must reproduce the original Spill notice')
      const review = JSON.parse(result(requests[10], 'context_staging_review', undefined, 'fixture-call-9'))
      assert.equal(review.status, 'unverified')
      assert.match(review.message, /historical conclusion is unchanged/i)
      assert(!review.correctionId)
    }
    assert.equal(JSON.parse(await readFile(join(root, group, 'expiry.json'), 'utf8')).deleted, true)
  }
  console.log(JSON.stringify({ group, spilled, keptOriginal: group === 'stage-failure' || group === disabledGroup, expiredReferenceAndSnapshotReopened: group === 'spill', rangedAfterExpiry: group === 'spill' && ranged }))
}
