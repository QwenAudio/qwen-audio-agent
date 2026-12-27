import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import test from 'node:test'
import { createOrca } from '../orca.mjs'
import { createSessions } from '../sessions.mjs'

// Synthetic Orca v1.4.291 agent-conversation fixtures. Never use the installed CLI.
const command = 'fixture-orca-only'
const chat = {
  orcaSessionId: '3540ecf3-47c3-4876-b825-81bf5d6b3595',
  kind: 'chat', agent: 'codex', title: 'Review', state: 'working',
  workspace: 'feature', worktreeId: 'wt1', hostId: 'local', paneKey: 'p1',
  updatedAt: 2, lastAssistantMessage: 'private preview',
}
const terminal = {
  ...chat, kind: 'terminal', orcaSessionId: 'legacy_agent_01', title: null, updatedAt: 1,
}
const id = 'orca_session_id:' + chat.orcaSessionId
const terminalId = 'orca_session_id:' + terminal.orcaSessionId
const receipt = {
  v: 1, kind: 'chat', orcaSessionId: chat.orcaSessionId,
  requestId: '0d6f3f0e-6b0d-4b8e-9d4c-3f2a1b0c9d8e',
  delivery: 'admitted_queued',
  chat: { sessionId: chat.orcaSessionId, operationId: '1-abcd', fingerprint: 'fp', epoch: 'e1', fence: 1 },
}

function show(row) {
  return { orcaSessionId: row.orcaSessionId, kind: row.kind, places: [row] }
}

function history(row, entries) {
  return {
    orcaSessionId: row.orcaSessionId, kind: row.kind, agent: row.agent,
    source: row.kind === 'chat' ? 'chat' : 'transcript', entries, limited: true,
  }
}

function fixture(t, responses) {
  const calls = []
  t.mock.method(childProcess, 'execFile', (file, args, options, callback) => {
    calls.push({ file, args, options })
    const result = responses[args[1]]
    if (result instanceof Error) return callback(result, 'private stdout', 'private stderr')
    const stdout = typeof result === 'string' ? result : JSON.stringify({ ok: true, result })
    callback(null, stdout, '')
  })
  return { orca: createOrca({ command }), calls }
}

test('lists local addressable sessions without exposing previews or relying on row order', async t => {
  const agents = [
    terminal, { ...terminal, orcaSessionId: null }, chat,
    { ...chat, orcaSessionId: 'other_host', hostId: 'ssh:other' },
    { ...terminal, paneKey: 'another', updatedAt: 0 },
  ]
  const { orca, calls } = fixture(t, { list: { agents, truncated: false } })
  const first = await orca.list({ limit: 1 })
  assert.deepEqual(first, {
    sessions: [{
      id, title: 'Review', workspace: 'feature', workspaceId: 'wt1',
      state: 'working', updatedAt: 2, kind: 'chat', canSend: true,
    }],
    nextCursor: '1',
  })
  const second = await orca.list({ limit: 1, cursor: first.nextCursor })
  assert.equal(second.sessions[0].id, terminalId)
  assert.equal(second.sessions[0].canSend, false)
  assert.equal(second.nextCursor, undefined)
  await assert.rejects(orca.list({ cursor: '-1' }))
  assert.equal(calls.length, 2)
})

test('same branch names can be distinguished by project and a moved worktree invalidates a send', async t => {
  const project = { ...chat, workspace: 'main', repo: 'alpha', worktreeId: 'a::/private/alpha' }
  const other = { ...project, repo: 'beta', orcaSessionId: 'other_beta', worktreeId: 'b::/private/beta' }
  const responses = {
    list: { agents: [project, other], truncated: false },
    show: show(project), read: history(project, []),
  }
  const { orca, calls } = fixture(t, responses)
  const target = 'orca:' + id
  const tools = createSessions({ orca }, [target])
  const page = await tools.list({ query: 'alpha' })
  assert.deepEqual(page.results[0].sessions.map(item => item.workspace), ['alpha / main'])
  const detail = await tools.read({ target })
  assert.ok(detail.ticket)
  assert.doesNotMatch(JSON.stringify([page, detail]), /private/)
  responses.show = show({ ...project, worktreeId: 'b::/private/alpha' })
  const result = await tools.send({ target, ticket: detail.ticket, message: 'hold off' })
  assert.equal(result.error, 'target_changed')
  assert.ok(!calls.some(call => call.args[1] === 'send'))
})

test('a folder project uses its name once even when Orca also reports it as the workspace', async t => {
  const { orca } = fixture(t, { list: { agents: [{ ...chat, repo: chat.workspace }], truncated: false } })
  assert.equal((await orca.list()).sessions[0].workspace, chat.workspace)
})

test('reports an incomplete upstream list even after the last local page', async t => {
  const { orca } = fixture(t, { list: { agents: [chat], truncated: true } })
  const page = await orca.list()
  assert.equal(page.truncated, true)
  assert.equal(page.nextCursor, undefined)
})

test('reads only the latest assistant text, bounded and separate from live state', async t => {
  const read = history(chat, [
    { kind: 'message', role: 'assistant', text: 'previous' },
    { kind: 'message', role: 'assistant', text: 'x'.repeat(1999) + '😀tail' },
    { kind: 'message', role: 'user', text: 'private user text' },
    { kind: 'approval', pending: true, text: 'approve this' },
  ])
  const { orca, calls } = fixture(t, { show: show(chat), read: { ...read, state: 'done' } })
  const result = await orca.read(id)
  assert.equal(result.reply, 'x'.repeat(1999))
  assert.equal(result.state, 'working')
  assert.equal(result.id, id)
  assert.equal(result.canSend, false)
  assert.ok(calls.every(call => call.args[2] === id))
  assert.deepEqual(calls[1].args.slice(0, 5), ['agent', 'read', id, '--limit', '20'])
})

test('does not surface a reply from before /clear or a stale list preview', async t => {
  const entries = [
    { kind: 'message', role: 'assistant', text: 'old' },
    { kind: 'message', role: 'system', text: 'context cleared' },
  ]
  const { orca } = fixture(t, { show: show(chat), read: history(chat, entries) })
  assert.equal((await orca.read(id)).reply, undefined)
})

test('reads terminal transcripts but never tries to send to a terminal', async t => {
  const read = history(terminal, [{ kind: 'message', role: 'assistant', text: 'Done' }])
  const { orca, calls } = fixture(t, { show: show(terminal), read })
  const result = await orca.read(terminalId)
  assert.equal(result.reply, 'Done')
  assert.equal(result.canSend, false)
  await assert.rejects(orca.send(terminalId, 'hello'))
  assert.ok(!calls.some(call => call.args[1] === 'send'))
})

test('rejects invalid addresses, slash commands and cancelled requests before launch', async t => {
  const { orca, calls } = fixture(t, {})
  for (const bad of [chat.orcaSessionId, 'active', 'orca_session_id:term_123456', id + ' --now', id + '\n']) {
    await assert.rejects(orca.read(bad))
    await assert.rejects(orca.send(bad, 'hello'))
  }
  for (const text of ['', ' ', '\0', '/compact', ' /clear ']) {
    await assert.rejects(orca.send(id, text))
  }
  await assert.rejects(orca.send(id, 'hello', { signal: AbortSignal.abort() }))
  assert.equal(calls.length, 0)
})

test('fails closed on a missing, redirected or remote session, including a switched read', async t => {
  const responses = { read: history(terminal, []) }
  const { orca, calls } = fixture(t, responses)
  for (const target of [
    { ...show(chat), places: [] },
    show({ ...chat, hostId: 'ssh:other' }),
    show({ ...chat, orcaSessionId: terminal.orcaSessionId }),
    { ...show(chat), places: [terminal] },
  ]) {
    responses.show = target
    await assert.rejects(orca.send(id, 'hello'))
  }
  responses.show = show(chat)
  await assert.rejects(orca.read(id))
  assert.ok(!calls.some(call => call.args[1] === 'send'))
})

test('passes literal text in one argv entry and reports only the confirmed delivery', async t => {
  const send = { status: 'accepted', receipt }
  const { orca, calls } = fixture(t, { show: show(chat), send })
  const signal = new AbortController().signal
  const message = '--now "two words"\n$(echo literal) --environment other'
  assert.deepEqual(await orca.send(id, message, { signal }), {
    delivery: 'queued', requestId: receipt.requestId,
  })
  send.receipt = { ...receipt, delivery: 'admitted_submitted' }
  assert.deepEqual(await orca.send(id, message, { steer: true, signal }), {
    delivery: 'submitted', requestId: receipt.requestId,
  })
  for (const { file, args, options } of calls) {
    assert.equal(file, command)
    assert.equal(args[0], 'agent')
    assert.equal(args[2], id)
    assert.deepEqual(args.slice(-3), ['--environment', 'local', '--json'])
    assert.equal(options.shell, false)
    assert.equal(options.signal, signal)
    assert.ok(options.timeout > 0 && options.maxBuffer > 0)
  }
  const sends = calls.filter(call => call.args[1] === 'send')
  assert.deepEqual(sends.map(call => call.args.slice(3, -3)), [
    ['--text=' + message], ['--text=' + message, '--now'],
  ])
})

test('does not retry or leak output on timeout or an untrusted receipt', async t => {
  const responses = { show: show(chat) }
  const { orca, calls } = fixture(t, responses)
  const invalid = [
    Object.assign(new Error('private message in command'), { killed: true, signal: 'SIGTERM' }),
    'not JSON', '{"ok":false,"error":{"message":"private"}}',
    { status: 'refused', code: 'unsupported', message: 'private' },
    { status: 'accepted' },
    ...[
      { orcaSessionId: terminal.orcaSessionId }, { requestId: null }, { delivery: 'other' },
      { v: 2 }, { kind: 'terminal' }, { chat: null },
    ].map(change => ({ status: 'accepted', receipt: { ...receipt, ...change } })),
  ]
  for (const bad of invalid) {
    responses.send = bad
    await assert.rejects(orca.send(id, 'private'), {
      message: 'Orca delivery is unconfirmed. Do not retry automatically.',
    })
  }
  assert.equal(calls.filter(call => call.args[1] === 'send').length, invalid.length)
})

test('rejects unsuccessful envelopes and malformed progress without relaying raw errors', async t => {
  const responses = {}
  const { orca } = fixture(t, responses)
  for (const bad of [
    new Error('private'), '{"ok":false,"result":{"agents":[],"truncated":false}}',
    '{', { agents: {} }, { agents: [{ ...chat, state: 'private' }], truncated: false },
  ]) {
    responses.list = bad
    await assert.rejects(orca.list(), error => !error.message.includes('private'))
  }
})

test('the Orca subprocess does not inherit the OpenHands session key', async t => {
  const { orca, calls } = fixture(t, { list: { agents: [], truncated: false } })
  const oldKey = process.env.OPENHANDS_SESSION_API_KEY
  try {
    process.env.OPENHANDS_SESSION_API_KEY = 'fixture-only'
    await orca.list()
    assert.equal((calls[0].options.env ?? process.env).OPENHANDS_SESSION_API_KEY, undefined)
  } finally {
    if (oldKey === undefined) delete process.env.OPENHANDS_SESSION_API_KEY
    else process.env.OPENHANDS_SESSION_API_KEY = oldKey
  }
})
