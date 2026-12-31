import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { WebSocketServer } from 'ws'
import { config } from '../src/core/config.mjs'
import { RealtimeFrontend } from '../src/voice/realtime-provider.mjs'
import { RealtimeAgentDeliveryRuntime } from '../src/voice/realtime-agent-delivery-runtime.mjs'
import { createRealtimeTaskPresentation } from '../src/voice/realtime-task-presentation.mjs'
import { AnnouncementManager } from '../src/voice/announcement/announcement-manager.mjs'
import { permissionResponseInstructions } from '../src/frontend/frontend-tools.mjs'
import { RealtimeProviderSession } from '../src/voice/realtime-provider-session.mjs'
import { defaultRealtimeProviderRegistry } from '../src/voice/providers/registry.mjs'
import {
  DASHSCOPE_AUDIO_30_REALTIME_MODEL,
  DASHSCOPE_AUDIO_31_REALTIME_MODEL,
  DASHSCOPE_AUDIO_31_FLASH_REALTIME_MODEL,
  DASHSCOPE_AUDIO_4_LIVE_MODEL,
  DASHSCOPE_AUDIO_FLASH_REALTIME_MODEL,
  realtimeModelCatalog,
} from '../../shared/realtime-model-catalog.mjs'

const PCM_REPLY = Buffer.alloc(480).toString('base64')
const liveSpeech = Buffer.alloc(480)
for (let index = 0; index < liveSpeech.length; index += 2) liveSpeech.writeInt16LE(1000, index)
const LIVE_PCM_REPLY = liveSpeech.toString('base64')

// Exercise the public runtime against real sockets and each native dialect.
// Only connection configuration is replaced: never contact a cloud endpoint or
// use local credentials. The fake service does not call adapter normalizers.
async function waitFor(predicate) {
  const deadline = Date.now() + 3000
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'provider behavior did not settle')
    await delay(5)
  }
}

async function service(t, key) {
  const seed = key === 'doubao-seed-realtime'
  const doubao = seed || key === 'doubao-seeduplex'
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const connections = []
  server.on('connection', socket => {
    const peer = {
      socket, messages: [], replies: 0, active: null, autoComplete: true,
      send: event => socket.send(JSON.stringify(event)),
      nativeDelegate() {
        this.send({ type: 'session.input_transcript.delta', event_id: 'input_contract', delta: 'Look up the disk capacity', start_ms: 100, end_ms: 700 })
        this.send(key === 'dashscope-live'
          ? { type: 'session.delegation.created', event_id: 'delegate_contract', delegation_id: 'delegation_contract',
            summary: 'Look up the disk capacity', context: { messages: [{ role: 'user', content: 'Look up the disk capacity' }] } }
          : { type: 'session.delegation.created', event_id: 'delegate_contract', offset_ms: 800,
            delegation: { id: 'delegation_contract', type: 'delegation', target: 'client' } })
      },
      start(metadata) {
        const id = `response_${++this.replies}`
        this.active = { id, metadata }
        if (key === 'google-live') {
          this.send({ serverContent: { modelTurn: { parts: [{ text: 'reply' }] } } })
        } else if (['openai-live', 'dashscope-live'].includes(key)) {
          // Live speech is independent of client-owned delegated work. The
          // service sends audio/words, not Responses lifecycle events.
          this.send({ type: 'session.output_transcript.delta', delta: 'reply', start_ms: this.replies * 5000, end_ms: this.replies * 5000 + 100 })
          this.send({ type: 'session.output_audio.delta', delta: LIVE_PCM_REPLY })
        } else if (doubao) {
          if (seed) this.send({ type: 'response.created', question_id: id })
          this.send({ type: 'response.output_text.delta', response_id: id, delta: 'reply' })
        } else if (key === 'minicpm-o-55') {
          this.send({ type: 'response.spoken.delta', steps: [{ kind: 'text', text: 'reply' }] })
        } else if (key === 'minicpm-o') {
          this.send({ type: 'response.output.delta', response_id: id, kind: 'text', text: 'reply' })
        } else {
          this.send({ type: 'response.created', response: this.active })
          this.send({ type: 'response.text.delta', response_id: id, delta: 'reply' })
          if (key === 'dashscope') {
            this.send({ type: 'response.audio.delta', response_id: id, delta: PCM_REPLY })
          } else if (key === 'openai-realtime') {
            this.send({ type: 'response.output_audio.delta', response_id: id, delta: PCM_REPLY })
          }
        }
        if (this.autoComplete) this.finish()
      },
      finish(status = 'completed') {
        if (!this.active) return
        const response = { ...this.active, status }
        this.active = null
        if (key === 'google-live') {
          this.send({ serverContent: { turnComplete: true, interrupted: status === 'cancelled' } })
        } else if (['openai-live', 'dashscope-live'].includes(key)) {
          // The service falls quiet; the adapter closes its playback segment.
          // There is no response.done / response.completed on this wire.
          return
        } else if (key === 'minicpm-o-55') {
          this.send({ type: 'response.spoken.end', reason: 'turn_eos', full_text: 'reply' })
          this.send({ type: 'response.unit.committed' })
          this.send({ type: 'response.spoken.delta', audio: PCM_REPLY })
          if (response.metadata?.standalone) this.send({ type: 'response.unit.started' })
        } else if (status === 'cancelled' && doubao) {
          this.send({ type: 'response.canceled', response_id: response.id })
        } else if (status === 'cancelled' && key === 'stepfun') {
          this.send({ type: 'response.cancelled', response_id: response.id })
        } else {
          this.send({ type: 'response.done', response })
        }
      },
      toolCall() {
        const call = { call_id: 'call_contract', name: 'lookup', arguments: '{"q":"test"}' }
        if (key === 'google-live') {
          this.send({ toolCall: { functionCalls: [{ id: call.call_id, name: call.name, args: { q: 'test' } }] } })
        } else if (key === 'minicpm-o-55') {
          this.send({ type: 'response.tool_call.done', tool_call_id: call.call_id, call })
        } else {
          this.active = { id: `response_${++this.replies}` }
          if (key !== 'doubao-seeduplex') this.send({ type: 'response.created', response: this.active })
          this.send(doubao
            ? { type: 'response.function_call_arguments.done', response_id: this.active.id, items: [call] }
            : { type: 'response.function_call_arguments.done', response_id: this.active.id, ...call })
          this.finish()
        }
      },
    }
    connections.push(peer)
    socket.on('message', raw => {
      const message = JSON.parse(raw.toString())
      peer.messages.push(message)
      if (message.setup) peer.send({ setupComplete: {} })
      else if (message.type === 'session.init') peer.send({ type: 'session.created', session_id: 'native' })
      else if (key === 'minicpm-o-55' && message.type === 'input.tool_result') {
        peer.pendingTool = message.tool_call_id
      } else if (key === 'minicpm-o-55' && message.type === 'input.standalone_event') {
        peer.send({ type: 'response.unit.started', standalone_events: [{ event_id: message.event_id }] })
        peer.start({ standalone: true })
      } else if (key === 'minicpm-o-55' && message.type === 'input.append') {
        peer.send({ type: 'response.unit.started' })
        if (peer.pendingTool) {
          peer.pendingTool = null
          peer.start()
        }
      } else if (message.type === 'session.start') {
        // Client mode acknowledges startup and context appends, not playback.
        peer.send({ type: 'session.started', client_event_id: message.event_id, session: { id: 'live_native' } })
      } else if (['session.instructions.append', 'session.thinking.append', 'session.commentary.append'].includes(message.type)) {
        peer.send({ type: `${message.type}ed`, client_event_id: message.event_id })
      } else if (key === 'dashscope-live' && message.type === 'session.input_audio.mute') {
        peer.send({ type: 'session.input_audio.muted', client_event_id: message.event_id })
      } else if (key === 'dashscope-live' && message.type === 'session.instruction.append') {
        peer.send({ type: 'session.instructions.appended', client_event_id: message.event_id })
      } else if (seed && message.type === 'session.create') {
        peer.send({ type: 'session.created', session: { id: 'seed1' } })
      } else if (['session.create', 'session.update'].includes(message.type)) {
        // Speech-to-Speech deliberately does not acknowledge session.update.
        if (key !== 'speech-to-speech') peer.send({ type: 'session.updated', session: {} })
      } else if (message.type === 'conversation.item.create') {
        if (doubao) {
          if (message.items?.some(item => item.role === 'tool')) peer.start()
        } else {
          if (key === 'openai-realtime' && message.item.id.length > 32) {
            peer.send({ type: 'error', error: {
              event_id: message.event_id,
              code: 'string_above_max_length',
              message: "Invalid 'item.id': maximum length is 32",
            } })
            return
          }
          const item = key === 'stepfun' ? { ...message.item, id: 'server_item' } : message.item
          peer.send({ type: key === 'openai-realtime' ? 'conversation.item.added' : 'conversation.item.created', item })
        }
      } else if (key === 'dashscope-live' && message.type === 'session.item.create') peer.start()
      else if (message.type === 'response.create') peer.start(message.response?.metadata)
      else if (message.type === 'speech_text_buffer.commit' || message.realtimeInput?.text || message.toolResponse) peer.start()
      else if (message.type === 'response.cancel') peer.finish('cancelled')
      else if (message.clientContent) {
        // Google's documented clientContent semantics: interrupt an existing
        // response, append history, and generate only with turnComplete=true.
        peer.finish('cancelled')
        if (message.clientContent.turnComplete) peer.start()
      }
    })
    if (key === 'minicpm-o') peer.send({ type: 'session.queue_done' })
    else if (!doubao && !['google-live', 'openai-live', 'minicpm-o-55'].includes(key)) peer.send({ type: 'session.created', session: {} })
  })
  if (key === 'dashscope-live') {
    // The provider validates its selected connection before opening the mocked
    // socket. Supply a valid Live path without bypassing that validation.
    const previousEndpoint = config.realtimeEndpoint
    config.realtimeEndpoint = `ws://127.0.0.1:${server.address().port}/api-ws/v1/live`
    t.after(() => { config.realtimeEndpoint = previousEndpoint })
  }
  const base = defaultRealtimeProviderRegistry.resolve(key)
  const provider = {
    ...base,
    isConfigured: () => true,
    url: () => `ws://127.0.0.1:${server.address().port}`,
    headers: () => ({}),
  }
  t.after(async () => {
    for (const socket of server.clients) socket.terminate()
    await new Promise(resolve => server.close(resolve))
  })
  return { provider, connections }
}

async function connect(t, key) {
  const fixture = await service(t, key)
  const events = []
  const errors = []
  const frontend = new RealtimeFrontend({
    provider: fixture.provider,
    onEvent: event => events.push(event),
    onError: error => errors.push(error),
    responseStartTimeoutMs: 2000,
    responseCancelGraceMs: 1000,
  })
  t.after(() => frontend.close())
  t.after(() => assert.deepEqual(errors, [], 'unexpected provider errors'))
  await frontend.connect()
  // A protocol ping is a deterministic barrier for all preceding data frames.
  const flush = async () => {
    const pong = once(frontend.ws, 'pong')
    frontend.ws.ping()
    await pong
  }
  await flush()
  return { ...fixture, frontend, events, errors, flush, peer: fixture.connections[0] }
}

const cases = defaultRealtimeProviderRegistry.list().flatMap(({ key, model: defaultModel, provider }) => key === 'dashscope'
  ? [DASHSCOPE_AUDIO_30_REALTIME_MODEL, DASHSCOPE_AUDIO_31_REALTIME_MODEL,
    DASHSCOPE_AUDIO_31_FLASH_REALTIME_MODEL, DASHSCOPE_AUDIO_FLASH_REALTIME_MODEL].map(model => ({ key, model }))
  : [{ key, model: defaultModel(), provider }])

for (const { key, model, provider } of cases) {
  test(`${key}${model ? ` / ${model}` : ''}: shared runtime behavior contract`, async t => {
    // Keep every selected profile independent from the developer's config.env.
    const previous = { audioProvider: config.audioProvider, realtimeModel: config.realtimeModel, realtimeVoice: config.realtimeVoice }
    Object.assign(config, { audioProvider: provider || key, realtimeModel: model || realtimeModelCatalog(key)?.defaultModel || null, realtimeVoice: '' })
    t.after(() => Object.assign(config, previous))
    const nativeDelegation = defaultRealtimeProviderRegistry.resolve(key).capabilities?.nativeDelegation === true
    const seed = key === 'doubao-seed-realtime'
    const startTurn = (frontend, text) => seed || frontend.modelCapabilities?.textInput === false
      ? frontend.speak(text) : frontend.sendUserText(text)

    if (seed) {
      for (const announceIntoContext of [true, false]) {
        await t.test(`literal task speech never reads the result envelope (context=${announceIntoContext})`, async t => {
          const { frontend, peer, flush } = await connect(t, key)
          const manager = new AnnouncementManager({
            getFrontend: () => frontend, announceIntoContext, batchWindowMs: 0,
          })
          t.after(() => manager.close())
          manager.completed({ id: 'task_42', objective: '查看内存容量', result: '内存容量是 32 GB。' })
          await waitFor(() => peer.replies === 1 && !frontend.pendingResponses.length)
          await flush()
          const speech = peer.messages.filter(m => m.type === 'speech_text_buffer.commit')
          assert.deepEqual(speech.map(m => m.text), ['内存容量是 32 GB。'])
          const history = peer.messages.filter(m => m.type === 'conversation.item.create')
          assert.equal(history.length, announceIntoContext ? 1 : 0)
          if (announceIntoContext) {
            assert.deepEqual(history[0].items.map(item => item.role), ['user', 'assistant'])
            assert.match(history[0].items[0].content[0].text, /task_id: task_42/)
          }
        })
      }

      await t.test('audio-only session frames microphone PCM, handles mute and preserves 16-bit replies', async t => {
        const { frontend, peer, events, flush } = await connect(t, key)
        const create = peer.messages[0]
        assert.equal(create.type, 'session.create')
        assert.equal(create.session.model, '1.3.0.0')
        assert.equal(create.extension?.video, undefined)
        assert.deepEqual(create.session.audio.input.format, { type: 'pcm', rate: 16000 })
        assert.deepEqual(create.session.audio.output.format, { type: 'pcm_s16le', rate: 24000 })
        assert.ok(create.session.tools.some(tool => tool.name === 'spawn_thinking'))
        assert.equal(frontend.appendImage('AAAA'), false)
        await assert.rejects(frontend.sendUserText('hello'), /不支持/)
        const frames = () => peer.messages.filter(m => m.type === 'input_audio_buffer.append')
        const audio = Buffer.alloc(1280, 7)
        frontend.appendAudio(audio.subarray(0, 98).toString('base64'))
        frontend.appendAudio(audio.subarray(98).toString('base64'))
        await waitFor(() => frames().length === 2)
        assert.deepEqual(frames().map(m => Buffer.from(m.audio, 'base64').length), [640, 640])
        assert.deepEqual(Buffer.concat(frames().map(m => Buffer.from(m.audio, 'base64'))), audio)
        frontend.appendAudio(Buffer.alloc(240, 11).toString('base64'))
        frontend.setInputMuted(true)
        frontend.setInputMuted(true)
        frontend.appendAudio(audio.toString('base64'))
        peer.send({ type: 'response.created', question_id: 'question_1' })
        peer.send({ type: 'response.output_audio.delta', response_id: 'speech_1', delta: LIVE_PCM_REPLY })
        peer.send({ type: 'response.output_audio.done', response_id: 'speech_1' })
        peer.send({ type: 'response.done', response: { usage: { total_tokens: 93 } } })
        await waitFor(() => events.some(e => e.type === 'response.done'))
        const reply = events.find(e => e.type === 'response.output_audio.delta')
        assert.equal(reply.delta, LIVE_PCM_REPLY)
        assert.equal(reply.sampleRate, 24000)
        assert.equal(reply.response_id, events.find(e => e.type === 'response.created').response.id)
        assert.equal(events.find(e => e.type === 'response.done').response.usage.total_tokens, 93)
        frontend.setInputMuted(false)
        frontend.appendAudio(Buffer.alloc(640, 23).toString('base64'))
        await flush()
        assert.equal(frames().length, 3)
        assert.equal(frames()[2].audio, Buffer.alloc(640, 23).toString('base64'))
        assert.deepEqual(peer.messages.filter(m => m.type.endsWith('.commit')).map(m => m.type),
          ['input_audio_mute.commit', 'input_audio_unmute.commit'])
        assert.equal(frontend.activeResponses.size, 0)
      })
    }

    if (key === 'dashscope') {
      await t.test('audio session configures PCM and streams input and spoken output', async t => {
        const { frontend, peer, events, flush } = await connect(t, key)
        const setup = peer.messages.find(message => message.type === 'session.update').session
        const audio31 = [DASHSCOPE_AUDIO_31_REALTIME_MODEL, DASHSCOPE_AUDIO_31_FLASH_REALTIME_MODEL].includes(model)
        assert.equal(setup.voice, audio31 ? 'longanqian_v3.1' : 'longanqian')
        assert.deepEqual(setup.turn_detection, {
          type: audio31 ? 'smart_turn_v2' : 'smart_turn',
        })
        assert.deepEqual(setup.modalities, ['text', 'audio'])
        assert.equal(setup.input_audio_format, 'pcm')
        assert.equal(setup.output_audio_format, 'pcm')
        assert.equal(frontend.provider.inputSampleRate, 16000)
        assert.equal(frontend.provider.outputSampleRate, 24000)
        const audio = Buffer.alloc(3200).toString('base64')
        frontend.appendAudio(audio)
        await flush()
        assert.equal(peer.messages.find(message => message.type === 'input_audio_buffer.append').audio, audio)
        assert.equal((await frontend.sendUserText('hello')).completed, true)
        assert.equal(events.find(event => event.type === 'response.audio.delta').delta, PCM_REPLY)
        assert.equal(peer.replies, 1)
      })
    }

    if (key === 'dashscope-live') {
      await t.test('confirmed Qwen mute stops all input PCM without blocking text, task receipts or output', async t => {
        const { frontend, peer, events, flush } = await connect(t, key)
        const setup = peer.messages.find(message => message.type === 'session.update').session
        const live4 = model === DASHSCOPE_AUDIO_4_LIVE_MODEL
        assert.equal(setup.model, live4 ? 'beta' : 'qwen-audio-4.0-realtime-preview')
        assert.equal(setup.voice, live4 ? 'zhixia' : 'yunshu')
        assert.deepEqual(setup.turn_detection, { type: 'duplex' })
        assert.deepEqual(setup.tools, [])
        assert.deepEqual(setup.delegation, { type: 'client' })
        assert.equal(frontend.provider.inputSampleRate, 16000)
        assert.equal(frontend.provider.outputSampleRate, 24000)
        assert.equal(frontend.capabilities.mutableSession, false)
        frontend.updateAgentContext({ assistantProfile: 'updated locally' })
        await frontend.outputQueue
        assert.equal(await frontend.sendUserText('hello'), true)
        await waitFor(() => events.some(event => event.type === 'response.output_audio.delta'))
        peer.nativeDelegate()
        await waitFor(() => events.some(event => event.type === 'delegation.created'))
        frontend.setInputMuted(true)
        frontend.appendAudio(LIVE_PCM_REPLY)
        await flush()
        const muteIndex = peer.messages.findIndex(message => message.type === 'session.input_audio.mute')
        assert.ok(muteIndex >= 0)
        const audioCount = () => peer.messages.filter(message => message.type === 'session.input_audio.append').length
        const mutedAudioCount = audioCount()
        await delay(250)
        await flush()
        assert.equal(audioCount(), mutedAudioCount, 'no real or fallback PCM after the correlated mute acknowledgement')
        const outputCount = events.filter(event => event.type === 'response.output_audio.delta').length
        assert.equal(await frontend.sendUserText('next text while muted'), true)
        await waitFor(() => events.filter(event => event.type === 'response.output_audio.delta').length > outputCount)
        assert.deepEqual(await frontend.sendDelegationUpdate({
          delegationId: 'delegation_contract', kind: 'result', content: 'task_id: job_1\nstatus: completed\nDisk capacity checked.',
        }), { accepted: true })
        await flush()
        assert.equal(peer.messages.filter(message => message.type === 'session.item.create').length, 2)
        assert.equal(peer.replies, 2)
        assert.equal(peer.messages.filter(message => message.type === 'session.commentary.append').length, 1)
        assert.equal(audioCount(), mutedAudioCount, 'text and task updates must not restart the muted input clock')
        assert.equal(peer.messages.some(message => message.type === 'session.input_audio.unmute'), false)
        frontend.setInputMuted(false)
        frontend.appendAudio(LIVE_PCM_REPLY)
        await flush()
        assert.ok(peer.messages.some(message => message.type === 'session.input_audio.unmute'))
        assert.ok(peer.messages.some(message => message.type === 'session.input_audio.append' && message.audio === LIVE_PCM_REPLY))
        assert.equal(peer.messages.filter(message => message.type === 'session.update').length, 1)
        assert.equal(peer.messages.some(message => message.type === 'session.start' || message.type?.startsWith('response.')), false)
      })
    }

    await t.test('context-only delivery preserves successive updates without a reply', async t => {
      const { frontend, peer, flush } = await connect(t, key)
      if (!frontend.capabilities.conversationItems || !frontend.capabilities.contextOnlyItems) {
        assert.equal(await frontend.appendUserContext('context one'), false)
        assert.equal((await frontend.injectDelivery('context two', 'gateway', {}, { route: 'context' })).unsupported, true)
      } else if (frontend.capabilities.nativeDelegation) {
        await frontend.appendUserContext('context one')
        await frontend.appendUserContext('context two')
        assert.equal((await frontend.injectDelivery('legacy injection', 'gateway', {}, { route: 'context' })).unsupported, true)
        await flush()
        const contexts = peer.messages.filter(message => message.type === 'session.thinking.append')
        assert.equal(contexts.length, 2)
        assert.match(contexts[0].content, /context one/u)
        assert.match(contexts[1].content, /context two/u)
        assert.ok(contexts.every(message => message.delegation_id === null))
        assert.equal(peer.messages.some(message => message.type?.startsWith('response.')), false)
      } else {
        await frontend.appendUserContext('context one')
        assert.equal((await frontend.injectDelivery('context two', 'gateway', {}, { route: 'context' })).contextInjected, true)
        await flush()
        const wire = JSON.stringify(peer.messages)
        assert.ok(wire.indexOf('context one') < wire.indexOf('context two'))
        assert.ok(wire.includes('context one'))
        assert.ok(wire.includes('context two'))
      }
      assert.equal(peer.replies, 0)
    })

    await t.test(nativeDelegation ? 'native delegation preserves its ID without registering frontend function tools'
      : 'tool result keeps its call identity and completes one continuation', async t => {
      const { frontend, peer, events, flush } = await connect(t, key)
      if (frontend.capabilities.nativeDelegation) {
        const setup = peer.messages.find(message => message.type === (key === 'dashscope-live' ? 'session.update' : 'session.start')).session
        assert.deepEqual(setup.delegation, { type: 'client' })
        assert.deepEqual(setup.tools, key === 'dashscope-live' ? [] : undefined)
        assert.equal(setup.delegation.responses, undefined)
        peer.nativeDelegate()
        await waitFor(() => events.some(event => event.type === 'delegation.created'))
        const delegation = events.find(event => event.type === 'delegation.created')
        assert.equal(delegation.delegationId, 'delegation_contract')
        assert.equal(delegation.input.objective, 'Look up the disk capacity')
        const result = await frontend.sendDelegationUpdate({ delegationId: delegation.delegationId, kind: 'result', content: 'Disk capacity is 1 TB.' })
        assert.deepEqual(result, { accepted: true })
        peer.send({ type: 'response.event', delegation_id: delegation.delegationId,
          event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'unsupported', name: 'lookup', arguments: '{}' } } })
        await flush()
        assert.equal(events.some(event => event.type === 'response.function_call_arguments.done'), false)
        assert.equal(peer.messages.some(message => message.type?.startsWith('response.')), false)
        const returned = peer.messages.find(message => message.type === 'session.commentary.append')
        assert.equal(returned.delegation_id, delegation.delegationId)
        assert.equal(returned.content, 'Disk capacity is 1 TB.')
        assert.equal(frontend.pendingResponses.length, 0)
        return
      }
      if (!frontend.capabilities.conversationItems) {
        await assert.rejects(frontend.sendFunctionOutput('call_contract', { value: 42 }), /不支持/)
        return
      }
      peer.toolCall()
      await waitFor(() => events.some(event => event.type === 'response.function_call_arguments.done') && !frontend.activeResponses.size)
      const call = events.find(event => event.type === 'response.function_call_arguments.done')
      if (key === 'minicpm-o-55') assert.equal(call.call_id, frontend.connectionId + ':call_contract')
      else assert.equal(call.call_id, 'call_contract')
      assert.equal(call.name, 'lookup')
      assert.deepEqual(JSON.parse(call.arguments), { q: 'test' })
      const before = peer.replies
      const result = await frontend.sendFunctionOutput(call.call_id, { value: 42 })
      await flush()
      if (key === 'minicpm-o-55') {
        assert.equal(peer.replies, before)
        assert.equal(peer.messages.filter(m => m.type === 'input.tool_result').length, 1)
        assert.equal(peer.pendingTool, 'call_contract')
        frontend.setInputMuted(true)
        await waitFor(() => peer.replies === 1 && events.some(e => e.type === 'response.audio.delta'))
        assert.equal(frontend.activeResponses.size, 1)
        await waitFor(() => !frontend.activeResponses.size)
        frontend.setInputMuted(false)
        await flush()
        assert.equal(events.filter(e => e.type === 'response.audio_transcript.done').length, 1)
        assert.equal(peer.messages.some(m => m.type === 'response.create'), false)
      }
      if (frontend.capabilities.automaticToolResponses) {
        assert.deepEqual(result, { delivered: true, automatic: true })
      } else assert.equal(result.completed, true)
      assert.equal(peer.replies, before + 1)
      assert.ok(peer.messages.some(message => JSON.stringify(message).includes('call_contract') && JSON.stringify(message).includes('42')))
      assert.equal(frontend.pendingResponses.length, 0)
      if (key === 'openai-realtime') {
        assert.ok(events.some(event => event.type === 'response.output_audio.delta' && event.delta === PCM_REPLY))
        const outputIndex = peer.messages.findIndex(message => message.item?.type === 'function_call_output')
        const continuationIndex = peer.messages.findIndex(message => message.type === 'response.create')
        assert.ok(outputIndex >= 0 && continuationIndex > outputIndex)
        assert.equal(frontend.conversationItemWaiters.size, 0)
      }
    })

    await t.test(nativeDelegation ? 'native permission request acknowledgement is not authorization or playback completion'
      : 'permission identity reaches context before the spoken question completes', async t => {
      const { frontend, peer, events, flush } = await connect(t, key)
      const permission = { id: 'auth_1', taskId: 'job_1', summary: 'read system information' }
      if (frontend.capabilities.nativeDelegation) {
        assert.equal((await frontend.injectPermission(permission)).unsupported, true)
        let delegationId = null
        if (!frontend.capabilities.nativeSessionContext) {
          await assert.rejects(frontend.sendDelegationUpdate({ delegationId: null, kind: 'input',
            request: { kind: 'permission', id: permission.id, prompt: permission.summary } }), /delegation is not active/)
          peer.nativeDelegate()
          await waitFor(() => events.some(event => event.type === 'delegation.created'))
          delegationId = events.find(event => event.type === 'delegation.created').delegationId
        }
        const receipt = await frontend.sendDelegationUpdate({ delegationId, kind: 'input', taskId: permission.taskId,
          request: { kind: 'permission', id: permission.id, prompt: permission.summary } })
        await flush()
        assert.deepEqual(receipt, { accepted: true })
        const request = peer.messages.find(message => message.type === (key === 'dashscope-live'
          ? 'session.thinking.append' : 'session.commentary.append'))
        assert.equal(request.delegation_id, delegationId)
        assert.match(request.content, /read system information/u)
        assert.match(request.content, key === 'dashscope-live'
          ? /任务等待权限确认；只有客户端的明确授权才能继续/u : /Permission pending; explicit client confirmation required/u)
        assert.doesNotMatch(request.content, /task card/u)
        assert.match(peer.messages.find(message => message.type === (key === 'dashscope-live' ? 'session.update' : 'session.start')).session.instructions, /口头同意不等于授权/u)
        assert.equal(peer.replies, 0)
        assert.equal(events.some(event => event.type === 'response.done' || event.type === 'response.output_audio.delta'), false)
        assert.equal(frontend.pendingResponses.length, 0)
        return
      }
      if (!frontend.capabilities.conversationItems || !frontend.capabilities.clientResponses) {
        assert.equal((await frontend.injectPermission(permission)).unsupported, true)
        return
      }
      assert.equal((await frontend.injectPermission(permission)).completed, true)
      await flush()
      assert.equal(peer.replies, 1)
      const identity = peer.messages.findIndex(message => JSON.stringify(message).includes('auth_1'))
      assert.ok(identity >= 0)
      assert.ok(JSON.stringify(peer.messages[identity]).includes('job_1'))
    })

    if (!nativeDelegation && defaultRealtimeProviderRegistry.resolve(key).capabilities?.clientResponses !== false) {
      await t.test('task permission delivery injects the identity and triggers one spoken question', async t => {
        const { frontend, peer, flush } = await connect(t, key)
        const getFrontend = () => frontend
        const presentation = createRealtimeTaskPresentation({
          getFrontend,
          deliveryRuntime: new RealtimeAgentDeliveryRuntime({ getFrontend }),
        })
        const outcome = await presentation.presentRequest('permission', {
          id: 'task_2', authorization: { id: 'auth_1', summary: 'read system memory' },
        })
        await flush()
        assert.equal(outcome.completed, true)
        assert.equal(peer.replies, 1)
        const messages = peer.messages.filter(message => JSON.stringify(message).includes('permission_id=auth_1'))
        assert.equal(messages.length, 1)
        const envelope = JSON.stringify(messages[0])
        assert.match(envelope, /task_id=task_2/)
        assert.match(envelope, /state=waiting_for_customer/)
        assert.match(envelope, /operation=read system memory/)
        assert.match(envelope, /allowed_decisions=task,always,reject/)
        if (key === 'dashscope') {
          assert.ok(envelope.includes(`response_guidance=${permissionResponseInstructions}`))
          const { response } = peer.messages.find(message => message.type === 'response.create')
          assert.equal(response.tool_choice, 'none')
          assert.equal(Object.hasOwn(response, 'instructions'), false)
        } else {
          assert.doesNotMatch(envelope, /response_guidance=/)
          if (key === 'minicpm-o-55') {
            assert.equal(messages[0].type, 'input.standalone_event')
            assert.ok(messages[0].event_id)
            assert.ok(messages[0].content.includes(permissionResponseInstructions))
          }
          if (key === 'doubao-seeduplex') {
            const commits = peer.messages.filter(message => message.type === 'speech_text_buffer.commit')
            assert.deepEqual(commits.map(message => message.text), [permissionResponseInstructions])
          }
          if (seed) {
            const commits = peer.messages.filter(message => message.type === 'speech_text_buffer.commit')
            assert.deepEqual(commits.map(message => message.text), ['需要你的授权：read system memory。是否允许？'])
          }
          if (key === 'openai-realtime') {
            const { response } = peer.messages.find(message => message.type === 'response.create')
            assert.equal(response.instructions, permissionResponseInstructions)
          }
        }
      })
    }

    await t.test('cancel releases the response slot and the next turn can complete', async t => {
      const { frontend, peer, events, flush } = await connect(t, key)
      if (!frontend.capabilities.clientResponses) {
        assert.equal((await frontend.ensureResponse()).unsupported, true)
        assert.equal((await frontend.speak('hello')).unsupported, true)
        peer.start()
        if (key === 'minicpm-o-55') frontend.appendAudio(Buffer.alloc(32000).toString('base64'))
        await waitFor(() => events.some(event => event.type === 'response.done'))
        frontend.cancel()
        assert.equal(frontend.pendingResponses.length, 0)
        return
      }
      // A full-duplex service cannot cancel a running response: see the next test.
      if (frontend.capabilities.concurrentVoicePlayback) return
      peer.autoComplete = false
      const pending = startTurn(frontend, 'hello')
      await waitFor(() => frontend.activeResponses.size === 1)
      frontend.cancel()
      if (seed || key === 'minicpm-o-55') peer.finish('cancelled')
      assert.equal((await pending).cancelled, true)
      await flush()
      assert.equal(frontend.activeResponses.size, 0)
      peer.autoComplete = true
      assert.equal((await startTurn(frontend, 'next turn')).completed, true)
      assert.equal(frontend.ready, true)
    })

    await t.test('a cancel for user speech stops only playback on a full-duplex frontend', async t => {
      const { frontend, peer, events, flush } = await connect(t, key)
      if (frontend.capabilities.nativeDelegation) {
        peer.start()
        await waitFor(() => events.some(event => event.type === 'response.output_audio.delta'))
        const responseId = events.find(event => event.type === 'response.created').response.id
        // Qwen's silent input clock continues independently of output speech.
        const controlMessages = () => peer.messages.filter(message => message.type !== 'session.input_audio.append')
        const before = controlMessages().length
        frontend.cancel({ reason: 'user_interruption', speech: true })
        await flush()
        assert.equal(frontend.activeResponses.has(responseId), true)
        assert.equal(frontend.cancelledResponses.has(responseId), false)
        assert.equal(controlMessages().length, before, 'natural speech sends no cancel, truncate or stop instruction')
        peer.send({ type: 'session.output_audio.delta', delta: LIVE_PCM_REPLY })
        await waitFor(() => events.filter(event => event.type === 'response.output_audio.delta').length === 2)
        assert.equal(events.filter(event => event.type === 'response.output_audio.delta').at(-1).response_id, responseId)
        await waitFor(() => events.some(event => event.type === 'response.done'))
        assert.equal(frontend.activeResponses.size, 0)
        assert.equal(frontend.ready, true)
        return
      }
      if (!frontend.capabilities.clientResponses) return
      const fullDuplex = frontend.capabilities.concurrentVoicePlayback
      peer.autoComplete = false
      const pending = startTurn(frontend, 'hello')
      await waitFor(() => frontend.activeResponses.size === 1)
      if (seed) {
        peer.finish('cancelled')
        await waitFor(() => events.some(event => event.type === 'response.interrupted'))
        assert.equal(peer.messages.some(event => event.type === 'response.cancel'), false)
        assert.equal((await pending).status, 'cancelled')
        assert.equal(frontend.activeResponses.size, 0)
        return
      }
      frontend.cancel({ reason: 'user_interruption' })
      if (key === 'minicpm-o-55') peer.finish()
      peer.autoComplete = true
      if (fullDuplex) {
        // The backend response keeps running and the request waiting on it completes with it.
        assert.equal(frontend.activeResponses.size, 1)
        peer.finish()
      }
      // Other providers cancel exactly as without a reason.
      assert.equal((await pending)[fullDuplex ? 'completed' : 'cancelled'], true)
      await flush()
      assert.equal(frontend.activeResponses.size, 0)
      assert.equal((await startTurn(frontend, 'next turn')).completed, true)
      assert.equal(frontend.ready, true)
    })

    await t.test(nativeDelegation ? 'native updates bypass playback scheduling and acknowledgements do not finish the voice segment'
      : 'async results wait for the active turn and stale announcements are skipped', async t => {
      const { frontend, peer, events, flush } = await connect(t, key)
      if (frontend.capabilities.nativeDelegation) {
        let delegationId = null
        if (!frontend.capabilities.nativeSessionContext) {
          await assert.rejects(frontend.sendDelegationUpdate({ delegationId: null, kind: 'result', content: 'unbound result' }), /delegation is not active/)
          peer.nativeDelegate()
          await waitFor(() => events.some(event => event.type === 'delegation.created'))
          delegationId = events.find(event => event.type === 'delegation.created').delegationId
        }
        peer.start()
        await waitFor(() => events.some(event => event.type === 'response.output_audio.delta'))
        const responseId = events.find(event => event.type === 'response.created').response.id
        assert.deepEqual(await frontend.sendDelegationUpdate({ delegationId, kind: 'progress', content: 'Lookup in progress.' }), { accepted: true })
        assert.deepEqual(await frontend.sendDelegationUpdate({ delegationId, kind: 'result', content: 'Lookup completed.' }), { accepted: true })
        await flush()
        assert.equal(frontend.activeResponses.has(responseId), true)
        assert.equal(events.some(event => event.type === 'response.done'), false)
        assert.ok(peer.messages.some(message => message.type === 'session.thinking.append' && message.content === 'Lookup in progress.'))
        assert.ok(peer.messages.some(message => message.type === 'session.commentary.append' && message.content === 'Lookup completed.'))
        assert.ok(peer.messages.filter(message => ['session.thinking.append', 'session.commentary.append'].includes(message.type))
          .every(message => message.delegation_id === delegationId))
        assert.equal(peer.messages.some(message => message.type?.startsWith('response.')), false)
        return
      }
      if (!frontend.capabilities.clientResponses) {
        assert.equal((await frontend.injectDelivery('async result')).unsupported, true)
        return
      }
      peer.autoComplete = false
      const first = startTurn(frontend, 'hello')
      await waitFor(() => frontend.activeResponses.size === 1)
      const result = frontend.injectDelivery('async result', 'agent', { taskId: 'job_1' })
      await flush()
      assert.equal(peer.replies, 1)
      assert.equal(JSON.stringify(peer.messages).includes('async result'), false)
      peer.autoComplete = true
      peer.finish()
      assert.equal((await first).completed, true)
      assert.equal((await result).completed, true)
      await flush()
      assert.equal(peer.replies, 2)
      assert.ok(JSON.stringify(peer.messages).includes('async result'))
      const skipped = await frontend.injectDelivery('obsolete', 'agent', {}, { shouldRespond: () => false })
      await flush()
      assert.equal(skipped.skipped, true)
      assert.equal(peer.replies, 2)
      assert.equal(JSON.stringify(peer.messages).includes('obsolete'), false)
    })

    await t.test('unexpected disconnect reconnects once and restores context where supported', async t => {
      const { provider, connections } = await service(t, key)
      const events = []
      const errors = []
      let reconnected = 0
      const runtime = new RealtimeProviderSession({
        providerRegistry: { resolve: () => provider },
        defaultProvider: key,
        getAgentContext: () => ({ recentMessages: [{ role: 'user', content: 'remember this' }] }),
        shouldReconnect: () => true,
        onEvent: event => events.push(event),
        onConnected() {}, onReady() {}, onDisconnected() {}, onConnectionState() {},
        onReconnected: () => { reconnected += 1 },
        onError: error => errors.push(error), onReconnectError: error => errors.push(error),
        logger: { info() {}, warn() {}, error() {} },
        reconnectBackoff: { next: () => 1, reset() {} },
        createFrontend: options => new RealtimeFrontend({ ...options, provider, responseStartTimeoutMs: 2000 }),
      })
      t.after(() => runtime.close())
      await runtime.ensure()
      const stale = runtime.frontend
      const calls = () => events.filter(event => event.type === 'response.function_call_arguments.done')
      if (key === 'minicpm-o-55') {
        connections[0].toolCall()
        await waitFor(() => calls().length === 1)
        stale.setInputMuted(true)
      }
      connections[0].socket.terminate()
      await waitFor(() => reconnected === 1 && runtime.ready)
      assert.equal(connections.length, 2)
      assert.notEqual(runtime.frontend, stale)
      if (key === 'minicpm-o-55') {
        connections[1].toolCall()
        await waitFor(() => calls().length === 2)
        assert.notEqual(calls()[0].call_id, calls()[1].call_id)
        await assert.rejects(async () => runtime.frontend.sendFunctionOutput(calls()[0].call_id, {}), /连接已关闭/)
        assert.deepEqual(connections[1].messages.map(m => m.type), ['session.init'])
      }
      const before = events.length
      stale.onEvent({ type: 'error', error: { message: 'stale connection' } })
      assert.equal(events.length, before)
      const canRestore = runtime.frontend.capabilities.conversationItems && runtime.frontend.capabilities.restoreConversationContext
      if (canRestore) await waitFor(() => JSON.stringify(connections[1].messages).includes('remember this'))
      assert.equal(connections[1].replies, 0)
      assert.deepEqual(errors, [])
    })
  })
}
