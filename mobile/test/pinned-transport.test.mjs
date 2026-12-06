import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { pinnedTransport } from '../src/pinned-transport.js'

const profile = { gatewayUrl: 'https://192.168.1.3:3101', fingerprint: 'ab'.repeat(32) }

test('pins native HTTP to the paired origin and forwards response status', async () => {
  let calls = 0
  const transport = pinnedTransport({
    async request(options) {
      calls++
      assert.equal(options.fingerprint, profile.fingerprint)
      assert.equal(options.headers.authorization, 'Bearer test')
      return { status: 204, headers: {}, body: '' }
    },
  }, profile)
  const init = { headers: { authorization: 'Bearer test' } }
  assert.equal((await transport.fetch(profile.gatewayUrl + '/api/test', init)).status, 204)
  await assert.rejects(transport.fetch('https://elsewhere.invalid/api/test', init))
  await assert.rejects(transport.fetch('http://192.168.1.3:3101/api/test', init))
  assert.equal(calls, 1)
})

test('routes ordered realtime frames and closes the native connection', async () => {
  const sent = []
  let emit, id, removed = false
  const transport = pinnedTransport({
    async addListener(_name, listener) { emit = listener; return { remove() { removed = true } } },
    async open(options) {
      id = options.id
      assert.equal(options.fingerprint, profile.fingerprint)
      emit({ type: 'open', id })
    },
    async send({ text }) { sent.push(text); emit({ type: 'message', id, text }) },
    async close() {},
  }, profile)
  const socket = transport.socket('wss://192.168.1.3:3101/api/realtime', ['qwaudio.gcp.v6'])
  await once(socket, 'open')
  const messages = []
  socket.addEventListener('message', event => messages.push(event.data))
  socket.send('first')
  socket.send('second')
  await socket.writes
  assert.deepEqual(messages, ['first', 'second'])
  assert.deepEqual(sent, messages)
  assert.equal(socket.bufferedAmount, 0)
  socket.close()
  assert.equal(socket.readyState, 3)
  assert.ok(removed)
})
