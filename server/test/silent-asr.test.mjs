import { EventEmitter } from 'node:events'
import test from 'node:test'
import assert from 'node:assert/strict'
import { silentAsr } from '../src/interaction/silent-asr.mjs'

test('ASR uses the selected workspace, buffers until ready and forwards only unique finals', () => {
  const sent = [], heard = []
  let socket
  class Socket extends EventEmitter {
    constructor(url) {
      super()
      assert.equal(url.href, 'wss://example.test/realtime?model=qwen3-asr-flash-realtime')
      socket = this
    }
    send(data) { sent.push(JSON.parse(data)) }
    terminate() { this.emit('close') }
  }
  const asr = silentAsr({
    Socket, provider: { key: 'dashscope', url: () => 'wss://example.test/realtime?model=chat', headers: () => ({}) },
    onText: text => heard.push(text), onError: assert.fail,
    onReady(info) {
      assert.deepEqual(info, { provider: 'dashscope', model: 'qwen3-asr-flash-realtime',
        inputSampleRate: sent[0].session.sample_rate })
    },
  })
  asr.append('first')
  socket.emit('open')
  assert.equal(sent[0].type, 'session.update')
  assert.equal(sent.length, 1)
  const emit = (type, item_id = 'a') => socket.emit('message', JSON.stringify({ type, item_id, transcript: 'voice' }))
  emit('session.updated')
  asr.append('second')
  assert.deepEqual(sent.slice(1).map(item => item.audio), ['first', 'second'])
  emit('conversation.item.input_audio_transcription.text')
  const final = 'conversation.item.input_audio_transcription.completed'
  emit(final)
  emit(final)
  asr.close()
  emit(final, 'b')
  assert.deepEqual(heard, ['voice'])
})
