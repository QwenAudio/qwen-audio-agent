import assert from 'node:assert/strict'
import test from 'node:test'
import { createSessions } from '../sessions.mjs'

const session = {
  id: '42', title: '修复登录', workspace: 'mobile', state: 'running', canSend: true,
}

function fake(overrides = {}) {
  return {
    async list() { return { sessions: [session] } },
    async read() { return { ...session, reply: 'reproduced' } },
    async send() { return { delivery: 'accepted' } },
    ...overrides,
  }
}

test('search lists scoped candidates and keeps healthy providers when another fails', async () => {
  const tools = createSessions({
    orca: fake({
      async list({ limit }) {
        assert.equal(limit, 5)
        return { sessions: [{ ...session, lastMessage: 'secret' }, { ...session, id: '3', title: 'other' }], nextCursor: 2 }
      },
    }),
    t3: fake(),
    openhands: fake({ async list() { throw new Error('private-token') } }),
  })
  const result = await tools.list({ query: '登录', limit: 5 })
  assert.deepEqual(result.results.map(page => page.ade), ['orca', 't3', 'openhands'])
  assert.deepEqual(result.results.flatMap(page => page.sessions ?? []).map(s => s.target),
    ['orca:42', 't3:42'])
  assert.equal(result.results[0].nextCursor, '2')
  assert.equal(result.results[2].error, 'unavailable')
  assert.doesNotMatch(JSON.stringify(result), /private-token|secret/)
  assert.equal((await tools.list({ cursor: '2' })).error, 'choose_one_ade')
  assert.equal((await tools.list({ ade: 'unknown' })).error, 'not_configured')
})

test('read-only is the default even with an adapter willing to send', async () => {
  let sent = 0
  const tools = createSessions({ t3: fake({ async send() { sent++ } }) })
  await tools.list({})
  const target = 't3:42'
  const info = await tools.read({ target })
  assert.equal(info.reply, 'reproduced')
  assert.equal(info.canSend, false)
  assert.equal(info.ticket, undefined)
  assert.equal((await tools.send({ target, ticket: 'fake', message: 'hi' })).error, 'read_only')
  assert.equal(sent, 0)
})

test('only a listed, explicitly enabled, recently read target can take a message', async () => {
  const calls = []
  const tools = createSessions({
    orca: fake(),
    t3: fake({ async send(id, message, { steer }) {
      calls.push({ id, message, steer })
      return { delivery: 'queued', read: false, untrusted: 'private-token' }
    } }),
  }, ['t3:42', 'orca:42'])
  const target = 't3:42'
  assert.equal((await tools.read({ target })).error, 'list_first')
  await tools.list({})
  const { ticket } = await tools.read({ target })
  assert.ok(ticket)
  const request = { target, message: '只做复现，别改数据库。', ticket, steer: true }
  assert.equal((await tools.send({ ...request, target: 'orca:42' })).error, 'read_first')
  const results = await Promise.all([tools.send(request), tools.send(request)])
  assert.equal(results.filter(r => r.delivery === 'queued' && r.read === false).length, 1)
  assert.equal(results.filter(r => r.error === 'read_first').length, 1)
  assert.doesNotMatch(JSON.stringify(results), /private-token/)
  assert.deepEqual(calls, [{ id: '42', message: request.message, steer: true }])
})

test('stale targets, approval requests and terminal sessions fail closed', async () => {
  for (const changes of [{ id: 'different' }, { workspace: 'new' }, { kind: 'terminal' }, { canSend: false }]) {
    let count = 0
    let sent = 0
    const target = 'orca:42'
    const tools = createSessions({ orca: fake({
      async read() { return count++ ? { ...session, ...changes } : session },
      async send() { sent++ },
    }) }, [target])
    await tools.list({})
    const { ticket } = await tools.read({ target })
    assert.equal((await tools.send({ target, ticket, message: 'hi' })).error, 'target_changed')
    assert.equal(sent, 0)
  }
})

test('an old listing cannot authorize a session that has moved to another workspace', async () => {
  const target = 't3:42'
  const tools = createSessions({ t3: fake({
    async read() { return { ...session, workspace: 'different' } },
  }) }, [target])
  await tools.list({})
  assert.deepEqual(await tools.read({ target }), { error: 'target_changed' })
})

test('tickets expire and cancellation before dispatch never sends', async t => {
  const target = 't3:42'
  let sent = 0
  const tools = createSessions({ t3: fake({ async send() { sent++ } }) }, [target])
  let now = 123456
  t.mock.method(Date, 'now', () => now)
  await tools.list({})
  const { ticket } = await tools.read({ target })
  now += 120_000
  assert.equal((await tools.send({ target, ticket, message: 'hello' })).error, 'read_first')
  const fresh = await tools.read({ target })
  await tools.send({ target, ticket: fresh.ticket, message: 'hello' }, AbortSignal.abort())
  assert.equal(sent, 0)
})

test('text limits keep the trailing emoji intact', async () => {
  const tools = createSessions({ t3: fake({ async read() { return { ...session, reply: 'a'.repeat(1999) + '📱' } } }) })
  await tools.list({})
  const { reply } = await tools.read({ target: 't3:42' })
  assert.equal(reply.isWellFormed(), true)
})

test('a lost receipt is reported as unknown, never retried or turned into completion', async () => {
  let sent = 0
  const target = 't3:42'
  const tools = createSessions({ t3: fake({ async send() { sent++; throw new Error('private-token') } }) }, [target])
  await tools.list({})
  const { ticket } = await tools.read({ target })
  const request = { target, ticket, message: 'add a test' }
  const result = await tools.send(request)
  assert.equal(result.delivery, 'unknown')
  assert.equal(result.retryable, false)
  assert.doesNotMatch(JSON.stringify(result), /private-token/)
  assert.equal((await tools.send(request)).error, 'read_first')
  assert.equal(sent, 1)
})

test('out-of-order reads cannot reinstate an older ticket or overlap a send', async () => {
  const first = Promise.withResolvers()
  const dispatch = Promise.withResolvers()
  const target = 't3:42'
  let reads = 0
  const tools = createSessions({ t3: fake({
    async read() { return ++reads === 1 ? first.promise : session },
    async send() { return dispatch.promise },
  }) }, [target])
  await tools.list({})
  const old = tools.read({ target })
  const { ticket } = await tools.read({ target })
  first.resolve(session)
  assert.equal((await old).ticket, undefined)
  const pending = tools.send({ target, message: '先别改', ticket })
  assert.equal((await tools.read({ target })).error, 'send_in_progress')
  dispatch.resolve({ delivery: 'accepted' })
  assert.equal((await pending).delivery, 'accepted')
  assert.ok((await tools.read({ target })).ticket)
})

test('a title change during a send cannot unlock the same target by relisting it', async () => {
  const target = 't3:42'
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  let current = session
  const tools = createSessions({ t3: fake({
    async list() { return { sessions: [current] } },
    async read() { return current },
    async send() { started.resolve(); return release.promise },
  }) }, [target])
  await tools.list({})
  const { ticket } = await tools.read({ target })
  const pending = tools.send({ target, ticket, message: '先复现' })
  await started.promise
  current = { ...session, title: 'Updated by the provider' }
  await tools.list({})
  const during = await tools.read({ target })
  release.resolve({ delivery: 'queued' })
  assert.equal((await pending).delivery, 'queued')
  assert.deepEqual(during, { error: 'send_in_progress' })
  assert.ok((await tools.read({ target })).ticket)
})

test('large multilingual pages fit the MCP result budget without dropping targets or cursors', async () => {
  const providers = {}
  for (const name of ['orca', 't3', 'openhands']) {
    providers[name] = fake({ async list() {
      return {
        sessions: Array.from({ length: 12 }, (_, index) => ({
          ...session, title: '开发'.repeat(80), workspace: '代码'.repeat(80),
          id: 'exact-session-id-' + index, updatedAt: '2026-01-01T00:00:00.000Z',
        })),
        nextCursor: '12',
      }
    } })
  }
  const page = await createSessions(providers).list({ limit: 12 })
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 20_000)
  assert.equal(page.results.length, 3)
  for (const result of page.results) {
    assert.equal(result.sessions.length, 12)
    assert.equal(result.nextCursor, '12')
    assert.equal(result.sessions[11].target, result.ade + ':exact-session-id-11')
    assert.ok(result.sessions[0].title.startsWith('开发'))
  }
})

test('an explicit permission refusal is different from losing the receipt', async () => {
  const target = 't3:42'
  const tools = createSessions({ t3: fake({
    async send() { return { delivery: 'rejected', reason: 'runtime_mode_escalation_denied', text: 'private' } },
  }) }, [target])
  await tools.list({})
  const { ticket } = await tools.read({ target })
  const failure = await tools.send({ target, ticket, message: 'hello' })
  assert.equal(failure.reason, 'runtime_mode_escalation_denied')
  assert.equal(failure.delivery, 'rejected')
  assert.doesNotMatch(JSON.stringify(failure), /private/)
})

test('steer never silently becomes follow-up on OpenHands and slash commands are not accepted', async () => {
  const target = 'openhands:42'
  const tools = createSessions({ openhands: fake() }, [target])
  await tools.list({})
  const { ticket } = await tools.read({ target })
  assert.equal((await tools.send({ target, ticket, message: 'stop', steer: true })).error, 'steer_unsupported')
  assert.equal((await tools.send({ target, ticket, message: ' /clear' })).error, 'invalid_message')
})
