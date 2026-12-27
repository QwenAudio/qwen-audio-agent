import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { FrontendMcpClient } from '../server/src/frontend/tools/mcp/frontend-mcp-client.mjs'
import { normalizeFrontendMcpConfiguration } from '../server/src/frontend/tools/mcp/frontend-mcp-config.mjs'

// Keep the example's standalone adapter tests in the repository's normal test run.
import '../examples/ade-sessions/test/openhands.test.mjs'
import '../examples/ade-sessions/test/orca.test.mjs'
import '../examples/ade-sessions/test/sessions.test.mjs'
import '../examples/ade-sessions/test/t3.test.mjs'

const entry = fileURLToPath(new URL('../examples/ade-sessions/server.mjs', import.meta.url))
const id = 'aa618290-2306-45a4-bd16-189af3b2b4fc'
const target = 'openhands:' + id

function config(...args) {
  const proc = spawnSync(process.execPath, [entry, '--print-config', ...args], {
    encoding: 'utf8',
    timeout: 8_000,
    env: { ...process.env, OPENHANDS_SESSION_API_KEY: 'fixture-only' },
  })
  assert.equal(proc.status, 0, proc.stderr)
  assert.doesNotMatch(proc.stdout, /fixture-only/)
  return JSON.parse(proc.stdout)
}

test('command help explains read-only setup without connecting to a provider', () => {
  const proc = spawnSync(process.execPath, [entry, '--help'], { encoding: 'utf8', timeout: 8_000 })
  assert.equal(proc.status, 0, proc.stderr)
  for (const flag of ['--list-targets', '--print-config', '--allow-send', '--orca', '--t3', '--openhands']) {
    assert.ok(proc.stdout.includes(flag))
  }
  assert.match(proc.stdout, /read-only/i)
})

test('the three-provider configuration is opt-in and exposes no send tool by default', async t => {
  const raw = config('--orca', '--t3', 'https://example.invalid/mcp', '--openhands', 'http://localhost:8000')
  const client = new FrontendMcpClient({ configuration: normalizeFrontendMcpConfiguration(raw) })
  t.after(() => client.close())
  // Discovery is lazy. Do not run any of the user's ADEs or contact a real endpoint.
  const tools = await client.initialize()
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['mcp__ade__list_sessions', 'mcp__ade__read_session'])
  assert.ok(tools.every(tool => tool.annotations.readOnlyHint))
  const { description } = tools.find(t => t.name.endsWith('list_sessions')).definition.function
  for (const name of ['Orca', 'T3 Code', 'OpenHands', 'read_session']) assert.ok(description.includes(name))
})

test('configuration rejects remote plaintext, embedded secrets and broad write grants', () => {
  for (const args of [
    ['--t3', 'http://remote.invalid/mcp'],
    ['--t3', 'https://user:fixture-only@remote.invalid/mcp'],
    ['--openhands', 'https://example.invalid?secret=fixture-only'],
    ['--openhands', 'https://example.invalid?key=fixture-only', '--openhands', 'https://example.invalid'],
    ['--t3=https://user:fixture-only@example.invalid', '--t3', 'https://example.invalid/mcp'],
    ['--orca', '--allow-send', 'orca:*'],
    ['--orca', '--allow-send', 't3:42'],
    ['--orca', '--list-targets'],
  ]) {
    const proc = spawnSync(process.execPath, [entry, '--print-config', ...args], { encoding: 'utf8', timeout: 8_000 })
    assert.notEqual(proc.status, 0)
    assert.equal(proc.stdout, '')
    assert.doesNotMatch(proc.stderr, /fixture-only/)
  }
})

test('Qwen frontend MCP finds, reads and sends once over stdio without a model or a real account', async t => {
  const writes = []
  const meta = { id, title: 'Test workspace', execution_status: 'idle', tags: { secret: 'private' } }
  const api = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.headers['x-session-api-key'] !== 'fixture-only') { res.writeHead(403).end(); return }
    const path = new URL(req.url, 'http://localhost').pathname
    const base = '/api/conversations/' + id
    if (req.method === 'GET' && path === '/api/conversations/search') {
      res.end(JSON.stringify({ items: [meta], next_page_id: null }))
    } else if (req.method === 'GET' && path === base) {
      res.end(JSON.stringify(meta))
    } else if (req.method === 'GET' && path === base + '/agent_final_response') {
      res.end(JSON.stringify({ response: 'Reproduced, tests pending.' }))
    } else if (req.method === 'POST' && path === base + '/events') {
      let body = ''
      for await (const chunk of req) body += chunk
      writes.push(JSON.parse(body))
      res.end(JSON.stringify({ success: true }))
    } else {
      res.writeHead(404).end()
    }
  })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  t.after(() => api.close())
  const raw = config('--openhands', 'http://127.0.0.1:' + api.address().port,
    '--openhands-auth', '--allow-send', target)
  const { stdout } = await promisify(execFile)(process.execPath, [
    entry, '--list-targets', '--openhands', 'http://127.0.0.1:' + api.address().port, '--openhands-auth',
  ], { env: { ...process.env, OPENHANDS_SESSION_API_KEY: 'fixture-only' }, timeout: 8_000 })
  assert.equal(JSON.parse(stdout).results[0].sessions[0].target, target)
  assert.doesNotMatch(stdout, /fixture-only|private|Reproduced/)
  assert.equal(writes.length, 0)
  const client = new FrontendMcpClient({ configuration: normalizeFrontendMcpConfiguration(raw, {
    env: { OPENHANDS_SESSION_API_KEY: 'fixture-only' },
  }) })
  t.after(() => client.close())
  assert.equal((await client.initialize()).length, 3)
  async function execute(name, input) {
    const result = await client.execute('mcp__ade__' + name, input)
    assert.equal(result.status, 'ok')
    assert.doesNotMatch(JSON.stringify(result), /fixture-only|private/)
    return result.structured_content
  }
  const list = await execute('list_sessions', {})
  assert.equal(list.results[0].sessions[0].target, target)
  const { ticket, reply } = await execute('read_session', { target })
  assert.equal(reply, 'Reproduced, tests pending.')
  const message = '先只复现，别改数据库。'
  const request = { target, message, ticket }
  assert.equal((await execute('send_message', request)).delivery, 'accepted')
  assert.equal((await execute('send_message', request)).error, 'read_first')
  assert.deepEqual(writes, [{ role: 'user', content: [{ type: 'text', text: message }], run: true }])
})

test('closing MCP cancels the last target check before waiting for other adapters to exit', {
  skip: process.platform === 'win32' && 'The mock bridge requires POSIX shebang support.',
  timeout: 15_000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ade closing '))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const check = Promise.withResolvers()
  const closing = Promise.withResolvers()
  const meta = { id, title: 'Example', execution_status: 'idle' }
  let reads = 0
  let posts = 0
  const api = createServer(async (req, res) => {
    if (req.url === '/closing') {
      closing.resolve()
      // Simulate a bridge that still has cleanup to do after receiving EOF.
      setTimeout(() => res.end(), 250)
      return
    }
    if (req.method === 'POST') posts++
    if (req.url.endsWith('/agent_final_response') && ++reads === 2) {
      check.resolve()
      await closing.promise
    }
    res.end(JSON.stringify({ ...meta, items: [meta], response: '', success: true }))
  })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  t.after(() => { closing.resolve(); api.close() })
  const url = 'http://127.0.0.1:' + api.address().port
  const bridge = join(dir, 'mock-t3.mjs')
  const peer = new URL('../examples/ade-sessions/test/t3.test.mjs', import.meta.url)
  await writeFile(bridge, [
    '#!/usr/bin/env node',
    'process.stdin.once("end", () => fetch(' + JSON.stringify(url + '/closing') + '))',
    'process.argv[2] = "--fixture"',
    'await import(' + JSON.stringify(peer.href) + ')',
  ].join('\n'), { mode: 0o700 })
  const raw = config('--t3', url, '--t3-bridge', bridge, '--openhands', url, '--allow-send', target)
  const client = new FrontendMcpClient({ configuration: normalizeFrontendMcpConfiguration(raw) })
  t.after(() => client.close())
  await client.initialize()
  const list = await client.execute('mcp__ade__list_sessions', {})
  assert.ok(list.structured_content.results.every(page => page.sessions.length === 1))
  const { ticket } = (await client.execute('mcp__ade__read_session', { target })).structured_content
  assert.ok(ticket)
  const pending = client.execute('mcp__ade__send_message', { target, ticket, message: 'hold' })
  const settled = Promise.allSettled([pending])
  await check.promise
  await client.close()
  await settled
  assert.equal(posts, 0)
})

test('same title across Orca and T3 stays bound to its own CLI or MCP process', {
  skip: process.platform === 'win32' && 'These two mock executables require POSIX shebang support.',
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ade fixture '))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const orca = join(dir, 'mock-orca.mjs')
  const t3 = join(dir, 'mock-t3.mjs')
  const fixture = new URL('../examples/ade-sessions/test/t3.test.mjs', import.meta.url)
  await writeFile(t3, [
    '#!/usr/bin/env node',
    'if (process.argv[2] !== "https://example.invalid/mcp") process.exit(1)',
    'process.argv[2] = "--fixture"',
    'await import(' + JSON.stringify(fixture.href) + ')',
  ].join('\n'), { mode: 0o700 })
  const row = {
    orcaSessionId: id, title: '修复登录', kind: 'chat', state: 'working', workspace: 'desktop',
    updatedAt: 2, agent: 'codex', lastAssistantMessage: 'private',
  }
  const data = {
    list: { agents: [row], truncated: false },
    show: { orcaSessionId: id, kind: 'chat', places: [row] },
    read: { orcaSessionId: id, kind: 'chat', source: 'chat', limited: false,
      entries: [{ kind: 'message', role: 'assistant', text: 'Reproducing' }] },
    send: { status: 'accepted', receipt: {
      v: 1, kind: 'chat', orcaSessionId: id, requestId: 'c6fa49cc-720d-4ce0-9976-815e3760eb21',
      delivery: 'admitted_submitted',
      chat: { sessionId: id, operationId: 'op', fingerprint: 'fp', epoch: 'e', fence: 1 },
    } },
  }
  await writeFile(orca, [
    '#!/usr/bin/env node',
    'const args = process.argv.slice(2)',
    'if (args[0] !== "agent" || !args.includes("--json")) process.exit(1)',
    'if (args[1] === "send" && (!args.includes("--now") || !args.includes("--text=只读"))) process.exit(1)',
    'const result = ' + JSON.stringify(data) + '[args[1]]',
    'console.log(JSON.stringify({ ok: true, result }))',
  ].join('\n'), { mode: 0o700 })
  const orcaTarget = 'orca:orca_session_id:' + id
  const raw = config('--orca', '--orca-bin', orca, '--t3', 'https://example.invalid/mcp',
    '--t3-bridge', t3, '--allow-send', orcaTarget, '--allow-send', 't3:42')
  const client = new FrontendMcpClient({ configuration: normalizeFrontendMcpConfiguration(raw) })
  t.after(() => client.close())
  await client.initialize()
  const call = async (name, args) => (await client.execute('mcp__ade__' + name, args)).structured_content
  const { results } = await call('list_sessions', { query: '登录' })
  assert.deepEqual(results.map(page => page.sessions[0].target), [orcaTarget, 't3:42'])
  const a = await call('read_session', { target: orcaTarget })
  const b = await call('read_session', { target: 't3:42' })
  assert.equal(a.reply, 'Reproducing')
  assert.equal(b.reply, '已复现')
  const steer = (target, ticket) => call('send_message', { target, ticket, steer: true, message: '只读' })
  assert.equal((await steer(orcaTarget, b.ticket)).error, 'read_first')
  assert.equal((await steer(orcaTarget, a.ticket)).delivery, 'submitted')
  const result = await steer('t3:42', b.ticket)
  assert.equal(result.delivery, 'steered')
  assert.equal(result.read, false)
})
