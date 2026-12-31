import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveRealtimeModelProfile } from '../../shared/realtime-model-catalog.mjs'
import { helpText, realtimeModelStatusText } from '../src/runtime-configuration.mjs'
import { helpText as textHelp } from '../src/text-cli.mjs'
import { sendTerminalInput, voiceOnlyInput } from '../src/terminal-input.mjs'

const health = {
  realtimeModel: '1.3.0.0',
  realtimeModelProfile: resolveRealtimeModelProfile('1.3.0.0', 'volcengine'),
}

test('audio-only terminals keep controls but do not advertise typed messages or files', () => {
  assert.match(realtimeModelStatusText(health), /仅支持语音输入/)
  for (const help of [helpText(undefined, health), textHelp(health)]) {
    assert.match(help, /仅支持语音输入/)
    assert.doesNotMatch(help, /输入文字|文件路径/)
    assert.match(help, /\/approve/)
    assert.match(help, /\/exit/)
  }
  assert.match(textHelp(health), /\/tasks/)
  assert.match(helpText(undefined, health), /\/mute/)
})

test('audio-only input is rejected before resolving file references in either terminal', async () => {
  const client = { ready: true, send: () => assert.fail('unexpected input') }
  for (const textOnly of [true, false]) {
    await assert.rejects(sendTerminalInput(client, 'read @missing-file.txt', { health, textOnly }), /仅支持语音输入/)
  }
})

test('a voice transport can disable text even when the underlying model supports it', async () => {
  const profile = {
    id: 'upstream-managed',
    modelCapabilities: { textInput: true, audioInput: true },
    transportCapabilities: { textInput: false, audioInput: true },
  }
  const active = { realtimeModel: profile.id, realtimeModelProfile: profile }
  assert.equal(voiceOnlyInput(active), true)
  await assert.rejects(sendTerminalInput(null, 'hello', { health: active }), /仅支持语音输入/)
  assert.equal(voiceOnlyInput({ ...active, realtimeModel: 'new-model' }), false)
})

test('legacy, stale and text-capable profiles keep the existing input format', async () => {
  const sent = []
  const client = { ready: true, send: event => { sent.push(event); return true } }
  for (const profile of [
    {}, { ...health, realtimeModel: 'changed' },
    { realtimeModelProfile: resolveRealtimeModelProfile('1.2.6.1', 'volcengine') },
  ]) {
    assert.equal(voiceOnlyInput(profile), false)
    const parts = await sendTerminalInput(client, 'hello', { health: profile })
    assert.deepEqual(sent.at(-1), { type: 'input.message', parts })
    assert.deepEqual(parts, [{ type: 'text', text: 'hello' }])
  }
  await sendTerminalInput(client, 'hello', { textOnly: true })
  assert.equal(sent.at(-1).textOnly, true)
})

test('an unavailable or failed transport never returns a message for local echo', async () => {
  await assert.rejects(sendTerminalInput({ ready: false }, 'hello'), /尚未连接/)
  await assert.rejects(sendTerminalInput({ ready: true, send: () => false }, 'hello'), /发送失败/)
  await assert.rejects(sendTerminalInput({ ready: true, send: () => { throw new Error('socket closed') } }, 'hello'), /socket closed/)
  const client = { ready: true, send: () => assert.fail('connection closed') }
  const pending = sendTerminalInput(client, 'hello')
  client.ready = false
  await assert.rejects(pending, /发送失败/)
})

test('an oversized attachment batch cannot produce a successful terminal echo', async () => {
  const client = { ready: true, send: () => assert.fail('invalid draft reached the transport') }
  const file = { type: 'file', filename: 'note.txt', mime: 'text/plain', url: 'data:text/plain;base64,YQ==' }
  // The prompt and its attachment anchors occupy one of the 16 parts.
  await assert.rejects(sendTerminalInput(client, 'hello', { staged: Array(16).fill(file) }), /16/)
  const bytes = Buffer.alloc(6 * 1024 * 1024 + 1).toString('base64')
  const large = { ...file, url: 'data:text/plain;base64,' + bytes }
  await assert.rejects(sendTerminalInput(client, 'hello', { staged: [large, large] }), /12 MB/)
})

test('the largest valid attachment count still leaves one part for the prompt and anchors', async () => {
  const staged = Array.from({ length: 15 }, (_, index) => ({
    type: 'file', filename: `note-${index}.txt`, mime: 'text/plain', url: 'data:text/plain;base64,YQ==',
  }))
  const sent = []
  const client = { ready: true, send: event => { sent.push(event); return true } }
  const parts = await sendTerminalInput(client, 'compare', { staged })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].parts.length, 16)
  assert.ok(parts[0].text.endsWith('compare'))
  for (const attachment of parts.slice(1)) {
    const { start, end } = attachment.source.text
    assert.equal(parts[0].text.slice(start, end), '@' + attachment.filename)
  }
})
