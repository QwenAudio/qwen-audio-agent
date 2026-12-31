import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { createOpenHands } from '../openhands.mjs'

const id = '312b16d3-cc0c-40c3-bcee-0a56e600d8c1'
const endpoint = '/runtime/9/api/conversations'
const conversation = {
  id,
  title: 'Fix the build',
  execution_status: 'running',
  updated_at: '2026-12-01T00:00:00Z',
  workspace: { working_dir: '/private/projects/mobile' },
  agent: { llm: { api_key: 'private' } },
  tags: { personal: 'private' },
}

/** Record requests against an isolated Agent Server with scripted responses. */
async function fixture(t, replies, sessionKey) {
  const calls = []
  const server = createServer(async (req, res) => {
    let body = ''
    req.setEncoding('utf8')
    for await (const chunk of req) body += chunk
    calls.push({ method: req.method, url: req.url, headers: req.headers, body })
    const reply = replies.shift()
    if (typeof reply === 'function') return reply(res)
    res.writeHead(reply ? 200 : 500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(reply))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const baseUrl = `http://127.0.0.1:${server.address().port}/runtime/9/`
  return { calls, client: createOpenHands({ baseUrl, sessionKey }) }
}

test('list preserves the local ingress prefix and cursor but omits provider internals', async t => {
  const { calls, client } = await fixture(t, [
    { items: [conversation], next_page_id: 'a+b&c' },
    { items: [], next_page_id: null },
  ], 'fixture-key')
  const page = await client.list({ limit: 3 })
  assert.deepEqual(page, {
    sessions: [{
      id,
      title: 'Fix the build',
      state: 'running',
      workspace: 'mobile',
      kind: 'chat',
      updatedAt: conversation.updated_at,
      canSend: true,
    }],
    nextCursor: 'a+b&c',
  })
  assert.deepEqual(await client.list({ limit: 3, cursor: page.nextCursor }), { sessions: [] })
  const url = new URL(calls[1].url, 'http://localhost')
  assert.equal(url.pathname, `${endpoint}/search`)
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    limit: '3', sort_order: 'UPDATED_AT_DESC', page_id: 'a+b&c',
  })
  assert.equal(calls[0].headers['x-session-api-key'], 'fixture-key')
  assert.equal(calls[0].headers.authorization, undefined)
  assert.ok(calls.every(call => call.method === 'GET'))
})

test('only active, available conversations in known writable states can receive messages', async t => {
  const variants = [
    { execution_status: 'idle', runtime_info: { runtime_status: 'available' } },
    { execution_status: 'finished', title: null },
    { execution_status: 'waiting_for_confirmation' },
    { execution_status: 'paused' },
    { execution_status: 'stuck' },
    { execution_status: 'unrecognized' },
    { runtime_info: { runtime_status: 'missing' } },
    { archived_at: '2026-11-29T00:00:00Z' },
  ]
  const items = variants.map((changes, index) => ({
    ...conversation, ...changes, id: id.slice(0, -1) + index,
  }))
  const { client } = await fixture(t, [{ items }])
  const { sessions } = await client.list({})
  assert.deepEqual(sessions.map(row => row.canSend), [true, true, false, false, false, false, false, false])
  assert.equal(sessions[2].state, 'waiting_for_confirmation')
  assert.ok(sessions[1].title)
})

test('read looks up the requested UUID and bounds the latest assistant text', async t => {
  const { calls, client } = await fixture(t, [
    conversation, { response: 'a'.repeat(2_100), secret: 'private' },
    conversation, { response: '' },
  ])
  const session = await client.read(id, {})
  assert.equal(session.reply, 'a'.repeat(2_000))
  assert.equal(session.state, 'running')
  assert.equal((await client.read(id, {})).reply, undefined)
  assert.deepEqual(calls.slice(0, 2).map(call => call.url), [
    `${endpoint}/${id}`, `${endpoint}/${id}/agent_final_response`,
  ])
  assert.ok(calls.every(call => call.headers['x-session-api-key'] === undefined))
})

test('send uses a single V1 event, distinguishes 409 and 429, and never replays unknown delivery', async t => {
  const failure = code => res => res.writeHead(code).end('private server details')
  const { calls, client } = await fixture(t, [
    { success: true }, failure(409), failure(429), failure(500), { unexpected: 'private' },
  ])
  const send = () => client.send(id, '只做本地测试', { steer: false })
  assert.deepEqual(await send(), { delivery: 'accepted' })
  assert.deepEqual(await send(), { delivery: 'rejected' })
  assert.deepEqual(await send(), { delivery: 'stored' })
  await assert.rejects(send, /OpenHands/)
  await assert.rejects(send, /OpenHands/)
  assert.equal(calls.length, 5)
  assert.ok(calls.every(call => call.url === `${endpoint}/${id}/events` && call.method === 'POST'))
  assert.equal(calls[0].headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(calls[0].body), {
    role: 'user', content: [{ type: 'text', text: '只做本地测试' }], run: true,
  })
})

test('unsafe origins, malformed identifiers, and unsupported steering never send', async t => {
  for (const baseUrl of [
    'http://remote.invalid', 'http://127.bad.invalid', 'https://user:private@host.invalid',
    'http://localhost?a=private', 'http://localhost/#private', 'file:///private', 'private',
  ]) {
    assert.throws(() => createOpenHands({ baseUrl }), error => !error.message.includes('private'))
  }
  for (const baseUrl of ['http://localhost:8000', 'http://[::1]:8000', 'https://host.invalid/path']) {
    assert.doesNotThrow(() => createOpenHands({ baseUrl }))
  }
  const { calls, client } = await fixture(t, [])
  await assert.rejects(client.read('../search', {}))
  await assert.rejects(client.send(id + '/run', 'no', {}))
  await assert.rejects(client.send(id, 'no', { steer: true }))
  await assert.rejects(client.send(id, '  ', {}))
  await assert.rejects(client.send(id, '  /goal untrusted', {}))
  await assert.rejects(client.send(id, 'bad\0input', {}))
  await assert.rejects(client.list({ limit: 101 }))
  await assert.rejects(client.read(id, { signal: AbortSignal.abort() }))
  assert.equal(calls.length, 0)
})

test('rejects malformed timestamps and does not follow POST redirects', async t => {
  const { calls, client } = await fixture(t, [
    { items: [{ ...conversation, updated_at: 'private upstream response' }] },
    res => res.writeHead(307, { Location: '/private' }).end(),
  ], 'private-key')
  await assert.rejects(client.list({}), /OpenHands read failed/)
  await assert.rejects(client.send(id, 'safe'), /OpenHands delivery is unconfirmed/)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].url, `${endpoint}/${id}/events`)
})

test('rejects an incorrect identity before requesting its reply', async t => {
  const { calls, client } = await fixture(t, [{ ...conversation, id: id.slice(0, -1) + 'f' }])
  await assert.rejects(client.read(id, {}))
  assert.equal(calls.length, 1)
})

test('no redirects, oversized streams, or private error text escape the HTTP boundary', async t => {
  const { calls, client } = await fixture(t, [
    res => res.writeHead(307, { Location: '/private' }).end(),
    res => res.writeHead(401).end('private upstream response'),
    res => res.writeHead(200).end('private invalid JSON'),
    res => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.write('{"items":[],"private":"')
      res.end('x'.repeat(5 * 1024 * 1024) + '"}')
    },
  ], 'private-key')
  for (let i = 0; i < 4; i++) {
    await assert.rejects(client.list({}), error =>
      /OpenHands/.test(error.message) && !/private/.test(error.message))
  }
  assert.equal(calls.length, 4)
  assert.ok(calls.every(call => call.url.startsWith(endpoint)))
})
