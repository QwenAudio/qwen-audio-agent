import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { pinnedTransport } from '../src/pinned-transport.js'
import { createRealtimeAudioSendController } from '../../web/src/realtime/audio.js'

const profile = { gatewayUrl: 'https://192.168.1.3:3101', fingerprint: 'ab'.repeat(32) }
const socketUrl = 'wss://192.168.1.3:3101/api/realtime'
const tick = () => new Promise(resolve => setImmediate(resolve))

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

async function openedSocket(methods = {}) {
  let emit
  const plugin = {
    async addListener(_name, listener) { emit = listener; return { remove() {} } },
    async open({ id }) { emit({ type: 'open', id }) },
    async send() {},
    async close() {},
    ...methods,
  }
  const socket = pinnedTransport(plugin, profile).socket(socketUrl, ['qwaudio.gcp.v6'])
  await once(socket, 'open')
  return socket
}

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
  assert.equal(socket.drainTimer, null)
  socket.close()
  assert.equal(socket.readyState, 3)
  assert.ok(removed)
})

test('native send backlog drops stale audio and draining resumes the existing controller', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let nativeBytes = 0, polls = 0, sent = 0
  const socket = await openedSocket({
    async send({ text }) {
      sent++
      nativeBytes += Buffer.byteLength(text)
      return { bufferedAmount: nativeBytes }
    },
    async getBufferedAmount() { polls++; return { bufferedAmount: nativeBytes } },
  })
  t.after(() => socket.close())
  const audio = createRealtimeAudioSendController({
    send(event) { socket.send(JSON.stringify(event)); return true },
    getBufferedAmount: () => socket.bufferedAmount,
  })
  const chunk = { type: 'input_audio_buffer.append', audio: 'A'.repeat(16 * 1024) }
  for (let i = 0; i < 100; i++) {
    audio.send(chunk)
    await socket.writes
  }
  assert.equal(sent, 3)
  assert.equal(audio.droppedCount, 97)
  assert.equal(socket.bufferedAmount, nativeBytes)
  assert.ok(nativeBytes < 64 * 1024)

  t.mock.timers.tick(50)
  await socket.writes
  assert.equal(polls, 1)
  assert.equal(audio.send(chunk), false)
  nativeBytes = 0
  t.mock.timers.tick(50)
  await socket.writes
  assert.equal(socket.bufferedAmount, 0)
  assert.equal(socket.drainTimer, null)
  t.mock.timers.tick(500)
  await socket.writes
  assert.equal(polls, 2)
  assert.equal(audio.send(chunk), true)
  await socket.writes
  assert.equal(sent, 4)

  socket.close()
  t.mock.timers.tick(500)
  await socket.writes
  assert.equal(polls, 2)
  assert.equal(socket.bufferedAmount, 0)
})

test('serializes native queue samples with bridge writes without counting bytes twice', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pendingSend = deferred()
  const operations = []
  let nativeBytes = 0, sends = 0
  const socket = await openedSocket({
    async send({ text }) {
      operations.push('send')
      nativeBytes += Buffer.byteLength(text)
      if (++sends === 2) await pendingSend.promise
      return { bufferedAmount: nativeBytes }
    },
    async getBufferedAmount() {
      operations.push('sample')
      assert.equal(socket.bufferedAmount, 10)
      return { bufferedAmount: nativeBytes }
    },
  })
  t.after(() => socket.close())
  socket.send('初')
  await socket.writes
  assert.equal(socket.bufferedAmount, 3)
  socket.send('next')
  await tick()
  assert.equal(socket.bufferedAmount, 7)
  t.mock.timers.tick(50)
  await tick()
  assert.deepEqual(operations, ['send', 'send'])
  socket.send('新')
  assert.equal(socket.bufferedAmount, 10)
  pendingSend.resolve()
  await socket.writes
  assert.deepEqual(operations, ['send', 'send', 'sample', 'send'])
  assert.equal(socket.bufferedAmount, 10)
  assert.equal(nativeBytes, 10)
})

test('closing during a native queue sample ignores late results and stops polling', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sample = deferred()
  let polls = 0, closes = 0
  const socket = await openedSocket({
    async send() { return { bufferedAmount: 10 } },
    async getBufferedAmount() { polls++; return sample.promise },
    async close() { closes++ },
  })
  socket.send('test')
  await socket.writes
  t.mock.timers.tick(50)
  await tick()
  socket.close()
  sample.resolve({ bufferedAmount: 10 })
  await socket.writes
  t.mock.timers.tick(500)
  await socket.writes
  assert.equal(socket.readyState, 3)
  assert.equal(socket.bufferedAmount, 0)
  assert.equal(socket.drainTimer, null)
  assert.equal(socket.drainPollPending, false)
  assert.equal(polls, 1)
  assert.equal(closes, 1)
})

test('a failed native queue sample closes once instead of polling forever', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let polls = 0, closes = 0
  const socket = await openedSocket({
    async send() { return { bufferedAmount: 10 } },
    async getBufferedAmount() { polls++; throw new Error('Socket is closed') },
    async close() { closes++ },
  })
  socket.send('test')
  await socket.writes
  t.mock.timers.tick(50)
  await socket.writes
  t.mock.timers.tick(500)
  await socket.writes
  assert.equal(socket.readyState, 3)
  assert.equal(socket.bufferedAmount, 0)
  assert.equal(socket.drainTimer, null)
  assert.equal(polls, 1)
  assert.equal(closes, 1)
})

test('an empty native queue does not replace a pending server close code', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let emit
  const socket = await openedSocket({
    async addListener(_name, listener) { emit = listener; return { remove() {} } },
    async open({ id }) { emit({ type: 'open', id }) },
    async send() { return { bufferedAmount: 10 } },
    async getBufferedAmount() { return { bufferedAmount: 0 } },
  })
  socket.send('test')
  await socket.writes
  t.mock.timers.tick(50)
  await socket.writes
  assert.equal(socket.readyState, 1)
  const closed = once(socket, 'close')
  emit({ id: socket.id, type: 'close', code: 4003 })
  assert.equal((await closed)[0].code, 4003)
  assert.equal(socket.drainTimer, null)
})

test('closing before the listener is installed removes it without opening a socket', async () => {
  const listener = deferred()
  let removed = 0, opened = 0
  const socket = pinnedTransport({
    addListener() { return listener.promise },
    async open() { opened++ },
    async close() {},
  }, profile).socket(socketUrl, [])
  socket.close()
  listener.resolve({ remove() { removed++ } })
  await tick()
  assert.equal(removed, 1)
  assert.equal(opened, 0)
  assert.equal(socket.readyState, 3)
})

test('closing during native open cleans up its late result and ignores late events', async () => {
  const opening = deferred()
  let emit, id, closes = 0, closeEvents = 0
  const socket = pinnedTransport({
    async addListener(_name, listener) { emit = listener; return { remove() {} } },
    open(options) { id = options.id; return opening.promise },
    async close() { closes++ },
  }, profile).socket(socketUrl, [])
  await tick()
  socket.addEventListener('close', () => { closeEvents++ })
  socket.close()
  emit({ id, type: 'open' })
  opening.resolve()
  await tick()
  assert.equal(closes, 2)
  assert.equal(closeEvents, 1)
  assert.equal(socket.readyState, 3)
})

test('a failed send clears queued bridge bytes and does not send later frames', async () => {
  let sends = 0
  const socket = await openedSocket({
    async send() { sends++; throw new Error('Network failed') },
  })
  socket.send('first')
  socket.send('second')
  await socket.writes
  assert.equal(sends, 1)
  assert.equal(socket.readyState, 3)
  assert.equal(socket.pendingBytes, 0)
  assert.equal(socket.bufferedAmount, 0)
  assert.equal(socket.drainTimer, null)
})
