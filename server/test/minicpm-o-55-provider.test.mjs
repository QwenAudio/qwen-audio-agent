import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import test from 'node:test'
import { WebSocketServer } from 'ws'
import { config } from '../src/core/config.mjs'
import { RealtimeFrontend } from '../src/voice/realtime-provider.mjs'
import { createMiniCpm55Protocol } from '../src/voice/providers/minicpm-o-55-protocol.mjs'
import { resolveRealtimeProvider } from '../src/voice/providers/registry.mjs'

const endpoint = 'wss://api.modelbest.cn/v1/realtime?model=MiniCPM-o-5.5&mode=audio'

function configure(t) {
  const { audioProvider, realtimeEndpoint, realtimeCredential } = config
  t.after(() => Object.assign(config, { audioProvider, realtimeEndpoint, realtimeCredential }))
  config.audioProvider = 'minicpm-o'
  config.realtimeEndpoint = endpoint
  config.realtimeCredential = ''
  return resolveRealtimeProvider('minicpm-o')
}

function connected() {
  const p = createMiniCpm55Protocol()
  p.normalizeIncoming({ type: 'session.created' })
  return p
}

test('only explicit ModelBest 5.5 audio endpoints select FC duplex and require credentials', t => {
  const provider = configure(t)
  assert.equal(provider.isConfigured(), false)
  config.realtimeCredential = randomUUID()
  for (const url of [endpoint, 'wss://api.modelbest.ai/v1/realtime?mode=audio&model=MiniCPM-o-5.5']) {
    config.realtimeEndpoint = url
    assert.equal(provider.url(), url)
    assert.equal(provider.isConfigured(), true)
    assert.equal(provider.model(), 'MiniCPM-o-5.5')
    assert.equal(provider.modelProfile().modelCapabilities.functionCalling, true)
    assert.equal(provider.modelProfile().transportCapabilities.imageBufferInput, false)
    assert.equal(provider.capabilities.automaticToolResponses, true)
  }
  for (const url of [endpoint.replace('.cn', '.cn.example.org'), endpoint.replace('wss:', 'ws:'),
    endpoint + '&mode=video', endpoint.replace('5.5', '4.5'), endpoint.replace('audio', 'video')]) {
    config.realtimeEndpoint = url
    assert.equal(provider.model(), 'openbmb/MiniCPM-o-4_5')
    assert.equal(provider.capabilities.conversationItems, false)
    assert.equal(provider.createProtocol().connectionMessages, undefined)
  }
})

test('one-second FC Units preserve PCM across uneven callbacks and flush partial input on mute', () => {
  const protocol = connected()
  const sample = Buffer.alloc(4800)
  for (let i = 0; i < 20; i++) {
    for (let j = 0; j < 2400; j++) sample.writeInt16LE(i * 2400 + j - 24000, j * 2)
    const frame = protocol.audioAppend(sample.toString('base64'))
    if (!frame) continue
    const index = Math.floor(i * 0.15)
    assert.equal(frame.input.input_id, 'unit_00000' + index)
    const audio = Buffer.from(frame.input.audio_base64, 'base64')
    assert.equal(audio.length, 64000)
    for (let j = 0; j < 16000; j++) assert.equal(audio.readFloatLE(j * 4), (index * 16000 + j - 24000) / 32768)
  }
  protocol.audioAppend(sample.toString('base64'))
  protocol.inputMute()
  assert.equal(protocol.audioAppend(Buffer.alloc(32000).toString('base64')).input.audio_base64, Buffer.alloc(64000).toString('base64'))
  assert.throws(() => protocol.audioAppend('AA=='), /PCM16/)
})

test('FC only executes complete calls once and scopes late tool results to one connection', () => {
  const p = connected()
  const other = connected()
  const event = { tool_call_id: 'call', call: { name: 'lookup', arguments: {} }, error: 'parse error' }
  for (const type of ['response.tool_call.begin', 'response.tool_call.delta', 'response.think.end']) {
    assert.equal(p.normalizeIncoming({ type, ...event }), null)
  }
  event.type = 'response.tool_call.done'
  const call = p.normalizeIncoming(event)[1]
  assert.equal(call.arguments, 'null')
  assert.equal(p.normalizeIncoming(event), null)
  other.normalizeIncoming(event)
  assert.throws(() => other.conversationItemCreate(p.functionOutputItem(call.call_id, {})), /连接已关闭/)
})

test('FC speech spans Units and retains PCM arriving after turn_eos and unit.committed', () => {
  const p = connected()
  const receive = (type, fields) => p.normalizeIncoming({ type: 'response.' + type, ...fields })
  const first = receive('spoken.delta', { steps: [{ kind: 'pending' }, { kind: 'text', text: '好' }] })
  const id = first[0].response_id
  receive('spoken.end', { reason: 'slot_eos' })
  assert.equal(receive('unit.started'), null)
  const packet = { audio: Buffer.from(new Float32Array([-1, 0, 1]).buffer).toString('base64') }
  assert.equal(receive('spoken.delta', packet)[0].response_id, id)
  receive('spoken.end', { reason: 'turn_eos', full_text: '好的' })
  receive('unit.committed')
  const tail = receive('spoken.delta', packet)
  assert.equal(tail[0].response_id, id)
  assert.equal(tail[0].delta, Buffer.from([0, 128, 0, 0, 255, 127]).toString('base64'))
  const final = receive('unit.started')
  assert.equal(final[0].transcript, '好的')
  assert.equal(final[1].response.id, id)
  assert.equal(receive('unit.started'), null)
})

test('FC handshake precedes queue notifications and a function output resumes the native loop', { timeout: 5000 }, async t => {
  const provider = configure(t)
  config.realtimeCredential = randomUUID()
  const server = new WebSocketServer({ host: 'localhost', port: 0 })
  await once(server, 'listening')
  const incoming = Promise.withResolvers()
  const frontend = new RealtimeFrontend({
    provider: { ...provider, url: () => 'ws://localhost:' + server.address().port },
    onEvent(event) {
      if (event.type === 'response.function_call_arguments.done') incoming.resolve(event)
    },
  })
  t.after(() => {
    frontend.close()
    for (const peer of server.clients) peer.terminate()
    server.close()
  })
  const peer = once(server, 'connection')
  const ready = frontend.connect()
  const [ws] = await peer
  const next = async () => JSON.parse((await once(ws, 'message'))[0])
  const send = event => ws.send(JSON.stringify(event))
  const init = await next()
  assert.equal(init.type, 'session.init')
  assert.equal(init.payload.fc_duplex, true)
  assert.ok(init.payload.system.tools.length)
  send({ type: 'session.queue_done' })
  send({ type: 'session.created', session_id: 'mock' })
  await ready
  const audio = next()
  frontend.appendAudio(Buffer.alloc(32000).toString('base64'))
  assert.equal((await audio).type, 'input.append')
  send({ type: 'response.tool_call.done', tool_call_id: 'native', call: { name: 'lookup', arguments: { id: 1 } } })
  const call = await incoming.promise
  assert.deepEqual(JSON.parse(call.arguments), { id: 1 })
  const receipt = next()
  await frontend.sendFunctionOutput(call.call_id, { error: true })
  assert.deepEqual(await receipt, {
    type: 'input.tool_result', tool_call_id: 'native', content: JSON.stringify({ error: true }),
  })
  assert.equal(frontend.pendingResponses.length, 0)
})
