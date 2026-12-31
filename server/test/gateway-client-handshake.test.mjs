import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import WebSocket from 'ws'
import {
  GatewayClientCapability,
  GATEWAY_CLIENT_OCCUPIED_CLOSE_CODE,
  GATEWAY_CLIENT_REPLACED_CLOSE_CODE,
  GatewayClientProtocolEvent,
  createGatewaySessionHello,
} from '../../shared/protocol/gateway-client-protocol.mjs'
import {
  GATEWAY_WEBSOCKET_PROTOCOL,
  gatewayWebSocketProtocols,
} from '../../shared/gateway/websocket-auth.mjs'
import {
  GatewayAccessManager,
  parseGatewayAccessKeys,
} from '../src/access/gateway-access.mjs'
import {
  ClientEventDefinitionRegistry,
  GatewayEventRouter,
} from '../src/client/client-event-router.mjs'
import { attachTestGateway } from './fixtures/gateway-runtime.mjs'
import { IdentityManager } from '../src/core/identity.mjs'
import { ConversationSync } from '../src/conversation/conversation-sync.mjs'

const ACCESS_SECRET = 'gateway-client-access-test-secret-over-thirty-two-characters'
const REMOTE_ACCESS_TOKEN = 'gateway-client-remote-token-over-twenty-four-chars'

function gatewayHarness(overrides = {}) {
  const server = createServer()
  const gateway = attachTestGateway(server, {
    identityManager: {
      resolveUpgrade: () => ({ ownerId: 'owner-protocol-test' }),
    },
    memoryService: { list: () => [] },
    notesStore: null,
    backendRuntime: null,
    backendAvailability: {
      snapshot: () => ({ configured: false, ok: false, known: true }),
    },
    respondAuthorization: async () => ({}),
    permissionPolicy: {
      resolveDecision: () => null,
      rememberDecision: () => {},
    },
    ...overrides,
  })
  return { server, gateway }
}

async function connect(server, firstMessage, { headers, protocols } = {}) {
  const { port } = server.address()
  const url = `ws://127.0.0.1:${port}/api/realtime?sessionId=protocol-test`
  const socket = protocols?.length
    ? new WebSocket(url, protocols, { headers })
    : new WebSocket(url, { headers })
  const received = []
  socket.on('message', raw => received.push(JSON.parse(raw.toString())))
  await new Promise((resolve, reject) => {
    socket.once('error', reject)
    socket.once('open', () => {
      socket.send(JSON.stringify(firstMessage))
      resolve()
    })
  })
  return { socket, received }
}

async function waitFor(received, predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() <= deadline) {
    const event = received.find(predicate)
    if (event) return event
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`Gateway event was not received: ${JSON.stringify(received)}`)
}

async function waitUntil(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() <= deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Gateway condition was not met')
}

test('a muted voice-capable client can claim voice after unmute', async t => {
  const { server, gateway } = gatewayHarness()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await gateway.close()
    await new Promise(resolve => server.close(resolve))
  })

  const client = await connect(server, {
    type: 'connect',
    clientType: 'web',
    voiceEnabled: false,
    inputEnabled: false,
    outputEnabled: false,
    textOnly: false,
  })
  await waitFor(client.received, event => event.type === 'voice.state')
  assert.equal(gateway.status().activeOwners, 0)

  client.socket.send(JSON.stringify({ type: 'unmute' }))
  await waitUntil(() => gateway.status().activeOwners === 1)
  client.socket.close()
})

test('host tool sources use negotiated actions, scoped assets and disconnect cancellation', async t => {
  let frontend
  let executionContext
  let output
  const source = {
    initialize: async () => {},
    tools: () => [{ name: 'example_capture', policy: {}, definition: {
      type: 'function', function: { name: 'example_capture', parameters: { type: 'object', properties: {} } },
    } }],
    execute: async (_name, _args, context) => {
      executionContext = context
      assert.equal(context.isCurrent(), true)
      assert.equal(context.supportsClientAction('example.capture'), true)
      const result = await context.requestClientAction('example.capture')
      const inputs = context.registerInputs([{
        type: 'file', mime: 'image/jpeg', filename: 'capture.jpg',
        url: 'data:image/jpeg;base64,/9j/2Q==',
      }], context.turnId)
      return { observed: result.output.value, refs: inputs.map(item => item.ref) }
    },
  }
  const { server, gateway } = gatewayHarness({
    clientActionNames: ['example.capture'],
    conversationSync: new ConversationSync(),
    frontendToolSources: [source],
    realtimeFrontendFactory: options => {
      frontend = {
        provider: options.providerRegistry.resolve(options.providerName),
        ready: false,
        connect: async () => { frontend.ready = true },
        close: () => { frontend.ready = false },
        cancel() {}, updateAgentContext() {}, ensureResponse: async () => {},
        appendAudio() {}, injectContext: async () => {}, whenIdle: async () => {},
        sendFunctionOutput: async (_id, value) => { output = value },
        sendUserInput: async () => {
          options.onEvent({ type: 'response.created', response: { id: 'example-response' } })
          options.onEvent({ type: 'response.function_call_arguments.done', response_id: 'example-response',
            call_id: 'example-call', name: 'example_capture', arguments: '{}' })
          return {}
        },
      }
      return frontend
    },
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await gateway.close(); await new Promise(resolve => server.close(resolve)) })
  const client = await connect(server, createGatewaySessionHello({
    capabilities: ['input.text', 'client.actions.example.capture'],
    connection: { text_only: true },
  }))
  const ready = await waitFor(client.received, event => event.type === 'session.ready')
  assert.ok(ready.capabilities.includes('client.actions.example.capture'))
  client.socket.send(JSON.stringify({ type: 'conversation.item.create', event_id: 'evt-inspect', parts: [{ type: 'text', text: 'Inspect image' }] }))
  const request = await waitFor(client.received, event => event.type === 'client.action.request')
  client.socket.send(JSON.stringify({ type: 'client.action.result', event_id: 'evt-capture-result',
    request_event_id: request.event_id, status: 'completed', output: { value: 'fresh image' } }))
  await waitUntil(() => output != null).catch(error => {
    throw new Error(error.message + JSON.stringify(client.received))
  })
  assert.equal(output.observed, 'fresh image')
  assert.equal(output.refs.length, 1)
  assert.match(output.refs[0], /^input_[1-9]\d*$/u)
  client.socket.close()
  await waitUntil(() => executionContext.signal.aborted)
})

test('recovers the client and excludes only the content-safety rejected turn', async t => {
  const frontends = []
  const realtimeFrontendFactory = options => {
    const provider = options.providerRegistry.resolve(options.providerName)
    const frontend = {
      provider,
      capabilities: provider.capabilities,
      ready: false,
      inputs: [],
      connect: async () => {
        frontend.ready = true
      },
      close: () => {
        frontend.ready = false
      },
      appendAudio: () => {},
      cancel: () => {},
      updateAgentContext: () => {},
      ensureResponse: async () => {},
      injectContext: async () => {},
      deliveries: [],
      injectDelivery: async (text, origin, context, deliveryOptions) => {
        frontend.deliveries.push({ text, origin, context, deliveryOptions })
        return { completed: true, route: deliveryOptions.route }
      },
      whenIdle: async () => {},
      sendUserInput: async (parts, context) => {
        frontend.inputs.push({ parts, context })
        return {}
      },
      emit: event => options.onEvent(event),
    }
    frontends.push({ frontend, agentContext: options.agentContext })
    return frontend
  }
  // This fixture emits DashScope's content-safety code; do not inherit the
  // developer's configured provider (which may classify that code differently).
  const { server, gateway } = gatewayHarness({ realtimeFrontendFactory, defaultRealtimeProvider: 'dashscope' })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await gateway.close()
    await new Promise(resolve => server.close(resolve))
  })

  const client = await connect(server, {
    type: 'connect',
    clientType: 'web',
    voiceEnabled: true,
    inputEnabled: true,
    outputEnabled: true,
    textOnly: false,
  })
  await waitFor(client.received, event => event.type === 'voice.ready')

  client.socket.send(JSON.stringify({ type: 'text.message', text: '正常问题' }))
  await waitUntil(() => frontends[0].frontend.inputs.length === 1)
  client.socket.send(JSON.stringify({ type: 'text.message', text: '违规问题' }))
  await waitUntil(() => frontends[0].frontend.inputs.length === 2)
  const rejectedContext = frontends[0].frontend.inputs[1].context

  frontends[0].frontend.emit({
    type: 'response.created',
    response: { id: 'response-rejected' },
    __voiceContext: rejectedContext,
  })
  frontends[0].frontend.emit({
    type: 'error',
    response_id: 'response-rejected',
    error: {
      code: 'DataInspectionFailed',
      message: 'Input data may contain inappropriate content.',
    },
  })

  const clear = await waitFor(
    client.received,
    event => event.type === 'playback.clear'
      && event.reason === 'provider_content_safety',
  )
  assert.equal(clear.reason, 'provider_content_safety')
  await waitFor(
    client.received,
    event => event.type === 'voice.state' && event.state === 'idle',
  )
  await waitUntil(() => frontends.length === 2)
  assert.deepEqual(
    frontends[1].agentContext.recentMessages.map(message => message.content),
    ['正常问题'],
  )
  await waitUntil(() => frontends[1].frontend.deliveries.length === 1)
  const [recovery] = frontends[1].frontend.deliveries
  assert.match(recovery.text, /上一轮内容无法回复，请换个话题/u)
  assert.equal(recovery.origin, 'gateway-system-event')
  assert.equal(recovery.context.eventName, 'realtime.content_rejected')
  assert.equal(recovery.deliveryOptions.route, 'respond')
  assert.equal(recovery.deliveryOptions.allowTools, false)
  assert.equal(recovery.deliveryOptions.contextTiming, 'immediate')
  client.socket.close()
})

test('5.x connect and 7.0 session.hello share one Gateway business path', async t => {
  const { server, gateway } = gatewayHarness()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await gateway.close()
    await new Promise(resolve => server.close(resolve))
  })

  const legacy = await connect(server, {
    type: 'connect',
    clientType: 'web',
    textOnly: true,
    inputEnabled: false,
    outputEnabled: false,
  })
  await waitFor(legacy.received, event => event.type === 'voice.state')
  assert.equal(legacy.received.some(event => event.type === 'session.ready'), false)
  assert.equal(legacy.received.some(event => 'event_id' in event), false)
  legacy.socket.close()
  await new Promise(resolve => legacy.socket.once('close', resolve))

  const modern = await connect(server, createGatewaySessionHello({
    eventId: 'evt_client_hello',
    clientType: 'web',
    clientInstanceId: 'web_protocol_test',
    capabilities: [
      GatewayClientCapability.INPUT_TEXT,
      GatewayClientCapability.CLIENT_EVENTS,
      GatewayClientCapability.TASK_COMMANDS,
    ],
  }))
  const ready = await waitFor(modern.received, event => event.type === 'session.ready')
  assert.equal(ready.request_event_id, 'evt_client_hello')
  assert.equal(ready.protocol_version, '7.0.0')
  assert.deepEqual(ready.capabilities, [GatewayClientCapability.INPUT_TEXT])

  const state = await waitFor(modern.received, event => event.type === 'voice.state')
  assert.match(state.event_id, /^evt_gateway_/)
  assert.equal(modern.received[0].type, 'session.ready')
  modern.socket.close()
})

for (const mode of ['legacy', 'receipts', 'no-receipts']) {
  test(`${mode} client negotiates transcript delivery over the real Gateway transport`, async t => {
    let emit
    const { server, gateway } = gatewayHarness({
      realtimeFrontendFactory: options => {
        emit = options.onEvent
        return {
          provider: options.provider, ready: false,
          async connect() { this.ready = true },
          close() { this.ready = false }, updateAgentContext() {}, cancelResponses() {},
        }
      },
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(async () => { await gateway.close(); await new Promise(resolve => server.close(resolve)) })
    const client = await connect(server, mode === 'legacy'
      ? { type: 'connect', clientType: 'web', inputEnabled: true, outputEnabled: true }
      : createGatewaySessionHello({
        clientType: 'web', clientInstanceId: `playback-${mode}`,
        capabilities: [GatewayClientCapability.INPUT_AUDIO,
          ...(mode === 'receipts' ? [GatewayClientCapability.PLAYBACK_RECEIPTS] : [])],
        connection: { input_enabled: true, output_enabled: true },
      }))
    t.after(() => client.socket.close())
    await waitUntil(() => typeof emit === 'function')
    const context = { __voiceContext: { turnId: 'original-turn', turnGeneration: 1 } }
    emit({ type: 'response.created', response: { id: 'r' }, ...context })
    emit({ type: 'response.audio.delta', response_id: 'r', delta: 'AAA=', sampleRate: 24000 })
    emit({ type: 'response.audio_transcript.done', response_id: 'r', transcript: 'Generated reply' })
    emit({ type: 'response.done', response: { id: 'r', status: 'completed' } })
    await waitFor(client.received, event => event.type === 'audio.done')
    if (mode !== 'no-receipts') {
      assert.equal(client.received.some(event => event.type === 'transcript.final'), false)
      client.socket.send(JSON.stringify({ type: 'playback.started', responseId: 'r',
        ...(mode === 'receipts' ? { event_id: 'evt_playback_started' } : {}) }))
    }
    const transcript = await waitFor(client.received, event => event.type === 'transcript.final')
    assert.equal(transcript.content, 'Generated reply')
    assert.equal(transcript.turnId, 'original-turn')
    if (mode === 'no-receipts') {
      assert.equal(client.received.some(event => event.type === 'voice.state' && event.state === 'speaking'), false)
    }
  })
}

test('routes negotiated live visual frames through the provider-neutral Gateway path', async t => {
  const images = []
  const deliveries = []
  let clearedImages = 0
  const visualProvider = {
    key: 'visual-test',
    label: 'Visual Test',
    inputSampleRate: 16_000,
    capabilities: {},
    classifyError: () => 'other',
    modelProfile: () => ({
      transportCapabilities: { imageBufferInput: true },
    }),
  }
  const realtimeProviderRegistry = {
    resolve: () => visualProvider,
  }
  const realtimeFrontendFactory = () => {
    const frontend = {
      provider: visualProvider,
      capabilities: visualProvider.capabilities,
      ready: false,
      connect: async () => { frontend.ready = true },
      close: () => { frontend.ready = false },
      appendAudio: () => {},
      appendImage: image => images.push(image),
      injectDelivery: async (text, origin, context, options) => {
        deliveries.push({ text, origin, context, options })
        return { completed: true }
      },
      clearPendingImage: () => { clearedImages += 1 },
      cancel: () => {},
      updateAgentContext: () => {},
    }
    return frontend
  }
  const { server, gateway } = gatewayHarness({
    defaultRealtimeProvider: visualProvider.key,
    clientEventRouter: new GatewayEventRouter(),
    realtimeProviderRegistry,
    realtimeFrontendFactory,
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await gateway.close()
    await new Promise(resolve => server.close(resolve))
  })

  const client = await connect(server, createGatewaySessionHello({
    eventId: 'evt-visual-hello',
    clientType: 'web',
    clientInstanceId: 'web-visual-test',
    capabilities: [
      GatewayClientCapability.INPUT_AUDIO,
      GatewayClientCapability.INPUT_IMAGE_BUFFER,
      GatewayClientCapability.CLIENT_EVENTS,
    ],
    connection: {
      provider: visualProvider.key,
      voice_enabled: true,
      input_enabled: true,
      output_enabled: true,
      text_only: false,
    },
  }))
  const ready = await waitFor(client.received, event => event.type === 'session.ready')
  assert.deepEqual(ready.capabilities, [
    GatewayClientCapability.INPUT_AUDIO,
    GatewayClientCapability.INPUT_IMAGE_BUFFER,
    GatewayClientCapability.CLIENT_EVENTS,
  ])
  await waitFor(client.received, event => event.type === 'voice.ready')

  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64')
  client.socket.send(JSON.stringify({
    type: GatewayClientProtocolEvent.INPUT_IMAGE_APPEND,
    event_id: 'evt-visual-frame',
    media_type: 'image/jpeg',
    occurred_at: Date.now(),
    image: jpeg,
  }))
  await waitUntil(() => images.length === 1)
  assert.deepEqual(images, [jpeg])
  client.socket.send(JSON.stringify({
    type: GatewayClientProtocolEvent.INPUT_IMAGE_CLEAR,
    event_id: 'evt-visual-clear',
  }))
  await waitUntil(() => clearedImages === 1)
  assert.equal(deliveries.length, 0, 'image append/clear is independent of environment state')
  for (const state of ['active', 'inactive']) {
    const eventId = `visual-environment-${state}`
    client.socket.send(JSON.stringify({
      type: GatewayClientProtocolEvent.CLIENT_EVENT_PUBLISH,
      event_id: eventId,
      name: 'media.visual_input.changed',
      text: state === 'active' ? '已开启实时视觉输入' : '已停止实时视觉输入',
      delivery_hint: 'context',
    }))
    const result = await waitFor(client.received, event => event.request_event_id === eventId)
    assert.equal(result.type, GatewayClientProtocolEvent.CLIENT_EVENT_PUBLISH_RESULT)
    assert.equal(result.accepted, true)
  }
  await waitUntil(() => deliveries.length === 2)
  assert.ok(deliveries.every(delivery => delivery.options.route === 'context'))
  assert.ok(deliveries.every(delivery => delivery.origin === 'client-event'))
  assert.match(deliveries[1].text, /已停止实时视觉输入/)
  assert.equal(images.length, 1, 'state events cannot capture or send an image')
  assert.equal(clearedImages, 1, 'state events do not mutate the image buffer')
  client.socket.close()
})

test('routes negotiated GCP2 commands and Client Events with correlated results', async t => {
  const commands = []
  const routed = []
  const registry = new ClientEventDefinitionRegistry()
  registry.register({ name: 'desktop.presence.sleep_requested',
    schema: { safeParse: data => ({ success: true, data }) },
    handle: event => routed.push(event),
  })
  const { server, gateway } = gatewayHarness({
    clientEventRouter: new GatewayEventRouter({ registry }),
    clientCommandRuntime: {
      async execute(message, context) {
        commands.push({ message, context })
        return {
          type: GatewayClientProtocolEvent.CONVERSATION_HISTORY_RESULT,
          request_event_id: message.event_id,
          messages: [],
        }
      },
    },
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await gateway.close()
    await new Promise(resolve => server.close(resolve))
  })

  const modern = await connect(server, createGatewaySessionHello({
    eventId: 'evt-client-hello',
    clientType: 'desktop',
    clientInstanceId: 'desktop-runtime-test',
    capabilities: [
      GatewayClientCapability.CLIENT_EVENTS,
      GatewayClientCapability.CONVERSATION_HISTORY,
    ],
  }))
  await waitFor(modern.received, event => event.type === 'session.ready')

  modern.socket.send(JSON.stringify({
    type: GatewayClientProtocolEvent.CLIENT_EVENT_PUBLISH,
    event_id: 'evt-client-sleep',
    name: 'desktop.presence.sleep_requested',
    data: { reason: 'idle' },
  }))
  const eventResult = await waitFor(
    modern.received,
    event => event.request_event_id === 'evt-client-sleep',
  )
  assert.equal(eventResult.type, GatewayClientProtocolEvent.CLIENT_EVENT_PUBLISH_RESULT)
  assert.equal(eventResult.accepted, true)
  assert.equal(routed[0].source.ownerId, 'owner-protocol-test')
  assert.equal(routed[0].source.clientInstanceId, 'desktop-runtime-test')

  modern.socket.send(JSON.stringify({
    type: GatewayClientProtocolEvent.CONVERSATION_HISTORY,
    event_id: 'evt-client-history',
  }))
  const history = await waitFor(
    modern.received,
    event => event.request_event_id === 'evt-client-history',
  )
  assert.equal(history.type, GatewayClientProtocolEvent.CONVERSATION_HISTORY_RESULT)
  assert.equal(commands[0].context.sessionId, 'protocol-test')
  modern.socket.close()
})

test('updates the session output voice through the negotiated GCP command', async t => {
  const { server, gateway } = gatewayHarness()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await gateway.close()
    await new Promise(resolve => server.close(resolve))
  })

  const modern = await connect(server, createGatewaySessionHello({
    eventId: 'evt-client-output-voice-hello',
    clientType: 'web',
    clientInstanceId: 'web-output-voice-test',
    capabilities: [GatewayClientCapability.SESSION_OUTPUT_VOICE],
    connection: {
      input_enabled: false,
      output_enabled: false,
      text_only: true,
      output_voice: 'longanqian',
    },
  }))
  const ready = await waitFor(modern.received, event => event.type === 'session.ready')
  assert.deepEqual(ready.capabilities, [GatewayClientCapability.SESSION_OUTPUT_VOICE])

  modern.socket.send(JSON.stringify({
    type: GatewayClientProtocolEvent.SESSION_OUTPUT_VOICE_UPDATE,
    event_id: 'evt-client-output-voice-update',
    voice: 'longanlufeng',
  }))
  const updated = await waitFor(
    modern.received,
    event => event.request_event_id === 'evt-client-output-voice-update',
  )
  assert.equal(updated.type, GatewayClientProtocolEvent.SESSION_OUTPUT_VOICE_UPDATED)
  assert.equal(updated.voice, 'longanlufeng')
  assert.equal(updated.changed, true)
  assert.equal(updated.reconnecting, false)

  modern.socket.send(JSON.stringify({
    type: GatewayClientProtocolEvent.SESSION_OUTPUT_VOICE_UPDATE,
    event_id: 'evt-client-output-voice-same',
    voice: 'longanlufeng',
  }))
  const unchanged = await waitFor(
    modern.received,
    event => event.request_event_id === 'evt-client-output-voice-same',
  )
  assert.equal(unchanged.changed, false)
  assert.equal(unchanged.reconnecting, false)
  modern.socket.close()
})

test('returns a correlated error when the active Provider cannot select a voice', async t => {
  const { server, gateway } = gatewayHarness({
    defaultRealtimeProvider: 'speech-to-speech',
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await gateway.close()
    await new Promise(resolve => server.close(resolve))
  })

  const modern = await connect(server, createGatewaySessionHello({
    eventId: 'evt-client-unsupported-voice-hello',
    clientType: 'web',
    clientInstanceId: 'web-unsupported-voice-test',
    capabilities: [GatewayClientCapability.SESSION_OUTPUT_VOICE],
    connection: {
      input_enabled: false,
      output_enabled: false,
      text_only: true,
    },
  }))
  await waitFor(modern.received, event => event.type === 'session.ready')

  modern.socket.send(JSON.stringify({
    type: GatewayClientProtocolEvent.SESSION_OUTPUT_VOICE_UPDATE,
    event_id: 'evt-client-unsupported-voice-update',
    voice: 'longanqian',
  }))
  const error = await waitFor(
    modern.received,
    event => event.request_event_id === 'evt-client-unsupported-voice-update',
  )
  assert.equal(error.type, 'error')
  assert.equal(error.error.code, 'output_voice_unsupported')
  modern.socket.close()
})

test('commits sleep only after the negotiated Client Action completes', async t => {
  const { server, gateway } = gatewayHarness()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await gateway.close()
    await new Promise(resolve => server.close(resolve))
  })

  const modern = await connect(server, createGatewaySessionHello({
    eventId: 'evt-client-action-hello',
    clientType: 'desktop',
    clientInstanceId: 'desktop-action-test',
    capabilities: [GatewayClientCapability.CLIENT_ACTION_ENTER_SLEEP],
  }))
  const ready = await waitFor(modern.received, event => event.type === 'session.ready')
  assert.deepEqual(ready.capabilities, [
    GatewayClientCapability.CLIENT_ACTION_ENTER_SLEEP,
  ])

  modern.socket.send(JSON.stringify({
    type: 'sleep',
    event_id: 'evt-client-sleep-command',
  }))
  const action = await waitFor(
    modern.received,
    event => event.type === GatewayClientProtocolEvent.CLIENT_ACTION_REQUEST,
  )
  assert.equal(action.name, 'desktop.presence.enter_sleep')
  assert.equal(modern.received.some(event => (
    event.type === 'voice.sleep' && event.state === 'sleeping'
  )), false)

  modern.socket.send(JSON.stringify({
    type: GatewayClientProtocolEvent.CLIENT_ACTION_RESULT,
    event_id: 'evt-client-action-result',
    request_event_id: action.event_id,
    status: 'completed',
    output: { state: 'hidden' },
  }))
  await waitFor(modern.received, event => (
    event.type === 'voice.sleep' && event.state === 'sleeping'
  ))
  assert.equal(modern.received.some(event => (
    event.type === 'voice.connection' && event.state === 'sleeping'
  )), false)
  modern.socket.close()
})

test('client presence reports sleep without another environment operation', async t => {
  const { server, gateway } = gatewayHarness({
    clientEventRouter: new GatewayEventRouter(),
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await gateway.close()
    await new Promise(resolve => server.close(resolve))
  })

  const modern = await connect(server, createGatewaySessionHello({
    eventId: 'evt-auto-sleep-hello',
    clientType: 'desktop',
    clientInstanceId: 'desktop-auto-sleep-test',
    capabilities: [
      GatewayClientCapability.CLIENT_EVENTS,
      GatewayClientCapability.CLIENT_PRESENCE,
    ],
  }))
  await waitFor(modern.received, event => event.type === 'session.ready')

  modern.socket.send(JSON.stringify({
    type: GatewayClientProtocolEvent.CLIENT_EVENT_PUBLISH,
    event_id: 'evt-client-inactivity',
    text: '客户端已因空闲进入休眠。',
  }))
  const published = await waitFor(
    modern.received,
    event => event.request_event_id === 'evt-client-inactivity',
  )
  assert.equal(published.accepted, true)

  assert.equal(modern.received.some(event => event.type === 'client.action.request'), false)
  modern.socket.send(JSON.stringify({
    type: GatewayClientProtocolEvent.CLIENT_PRESENCE_UPDATE,
    event_id: 'evt-presence', state: 'sleeping',
  }))
  await waitFor(modern.received, event => (
    event.type === 'voice.sleep' && event.state === 'sleeping'
  ))
  assert.equal(modern.received.some(event => (
    event.type === 'voice.connection' && event.state === 'sleeping'
  )), false)
  modern.socket.close()
})

test('rejects unnegotiated GCP2 commands before dispatch', async t => {
  const { server, gateway } = gatewayHarness({
    clientCommandRuntime: {
      execute() {
        throw new Error('must not dispatch')
      },
    },
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await gateway.close()
    await new Promise(resolve => server.close(resolve))
  })
  const modern = await connect(server, createGatewaySessionHello({
    eventId: 'evt-client-hello',
    clientInstanceId: 'web-runtime-test',
    capabilities: [GatewayClientCapability.INPUT_TEXT],
  }))
  await waitFor(modern.received, event => event.type === 'session.ready')
  modern.socket.send(JSON.stringify({
    type: GatewayClientProtocolEvent.PERMISSION_RESPOND,
    event_id: 'evt-client-permission',
    permission_id: 'permission-1',
    decision: 'always',
  }))
  const error = await waitFor(
    modern.received,
    event => event.request_event_id === 'evt-client-permission',
  )
  assert.equal(error.type, 'error')
  assert.equal(error.error.code, 'capability_not_negotiated')
  modern.socket.close()
})

test('allows only one active Gateway Client connection', async t => {
  const { server, gateway } = gatewayHarness()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await gateway.close()
    await new Promise(resolve => server.close(resolve))
  })
  const first = await connect(server, createGatewaySessionHello({
    eventId: 'evt-first-hello',
    clientInstanceId: 'first-client',
    capabilities: [GatewayClientCapability.INPUT_TEXT],
  }))
  await waitFor(first.received, event => event.type === 'session.ready')

  const second = await connect(server, createGatewaySessionHello({
    eventId: 'evt-second-hello',
    clientInstanceId: 'second-client',
    capabilities: [GatewayClientCapability.INPUT_TEXT],
  }))
  const secondClosed = new Promise(resolve => second.socket.once('close', code => resolve(code)))
  const occupied = await waitFor(
    second.received,
    event => event.error?.code === 'client_occupied',
  )
  assert.equal(occupied.type, 'error')
  await waitUntil(() => second.socket.readyState === WebSocket.CLOSED)
  assert.equal(await secondClosed, GATEWAY_CLIENT_OCCUPIED_CLOSE_CODE)
  assert.equal(first.socket.readyState, WebSocket.OPEN)
  first.socket.close()
})

test('replaces a stale socket after the same logical Client reconnects', async t => {
  const { server, gateway } = gatewayHarness()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await gateway.close()
    await new Promise(resolve => server.close(resolve))
  })
  const hello = () => createGatewaySessionHello({
    clientInstanceId: 'same-client',
    capabilities: [GatewayClientCapability.INPUT_TEXT],
  })
  const first = await connect(server, hello())
  await waitFor(first.received, event => event.type === 'session.ready')
  const firstClosed = new Promise(resolve => {
    first.socket.once('close', (code, reason) => resolve({
      code,
      reason: reason.toString(),
    }))
  })

  const second = await connect(server, hello())
  await waitFor(second.received, event => event.type === 'session.ready')
  assert.deepEqual(await firstClosed, {
    code: GATEWAY_CLIENT_REPLACED_CLOSE_CODE,
    reason: 'client_replaced',
  })
  await waitUntil(() => gateway.status().connected === 1)
  assert.equal(second.socket.readyState, WebSocket.OPEN)
  second.socket.close()
})

test('allows an explicit same-owner takeover and fences the replaced Client', async t => {
  const { server, gateway } = gatewayHarness()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await gateway.close()
    await new Promise(resolve => server.close(resolve))
  })
  const first = await connect(server, createGatewaySessionHello({
    eventId: 'evt-desktop-hello',
    clientInstanceId: 'desktop-client',
    capabilities: [GatewayClientCapability.INPUT_TEXT],
  }))
  const firstReady = await waitFor(first.received, event => event.type === 'session.ready')
  assert.equal(firstReady.connection.lease_generation, 1)
  assert.equal(firstReady.connection.replaced, false)
  const firstClosed = new Promise(resolve => first.socket.once('close', code => resolve(code)))

  const phone = await connect(server, createGatewaySessionHello({
    eventId: 'evt-phone-hello',
    clientInstanceId: 'phone-client',
    capabilities: [
      GatewayClientCapability.INPUT_TEXT,
      GatewayClientCapability.SESSION_TAKEOVER,
    ],
    takeover: true,
  }))
  const phoneReady = await waitFor(phone.received, event => event.type === 'session.ready')
  assert.equal(phoneReady.connection.lease_generation, 2)
  assert.equal(phoneReady.connection.replaced, true)
  assert.equal(await firstClosed, GATEWAY_CLIENT_REPLACED_CLOSE_CODE)
  assert.equal(phone.socket.readyState, WebSocket.OPEN)
  phone.socket.close()
})

test('keeps active Client leases independent across authenticated owners', async t => {
  const { server, gateway } = gatewayHarness({
    identityManager: {
      resolveUpgrade: request => ({
        ownerId: String(request.headers['x-test-owner'] || ''),
      }),
    },
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await gateway.close()
    await new Promise(resolve => server.close(resolve))
  })
  const first = await connect(server, createGatewaySessionHello({
    clientInstanceId: 'first-client',
    capabilities: [GatewayClientCapability.INPUT_TEXT],
  }), { headers: { 'x-test-owner': 'user_one' } })
  const second = await connect(server, createGatewaySessionHello({
    clientInstanceId: 'second-client',
    capabilities: [GatewayClientCapability.INPUT_TEXT],
  }), { headers: { 'x-test-owner': 'user_two' } })
  await waitFor(first.received, event => event.type === 'session.ready')
  await waitFor(second.received, event => event.type === 'session.ready')
  assert.equal(first.socket.readyState, WebSocket.OPEN)
  assert.equal(second.socket.readyState, WebSocket.OPEN)
  assert.equal(gateway.status().activeClients, 2)
  first.socket.close()
  second.socket.close()
})

test('rejects opaque and malformed origins before a WebSocket enters GCP', async t => {
  const { server, gateway } = gatewayHarness()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await gateway.close()
    await new Promise(resolve => server.close(resolve))
  })
  const { port } = server.address()
  for (const Origin of ['null', '', 'not-an-origin', 'data:text/plain,test', 'file:///tmp/test']) {
    const rejected = new WebSocket(`ws://127.0.0.1:${port}/api/realtime`, { headers: { Origin } })
    const status = await new Promise((resolve, reject) => {
      rejected.once('unexpected-response', (_request, response) => {
        resolve(response.statusCode)
        response.destroy()
      })
      rejected.once('error', reject)
      rejected.once('open', () => {
        rejected.close()
        reject(new Error('Invalid Origin was accepted'))
      })
    })
    assert.equal(status, 403)
  }
  // Bad upgrade requests must not crash or poison later valid connections.
  const accepted = await connect(server, createGatewaySessionHello({
    clientInstanceId: 'after-rejected-origins',
    capabilities: [GatewayClientCapability.INPUT_TEXT],
  }))
  await waitFor(accepted.received, event => event.type === 'session.ready')
  accepted.socket.close()
})

test('requires access authentication before a remote WebSocket can enter GCP', async t => {
  const access = new GatewayAccessManager({
    identityManager: new IdentityManager({
      secret: ACCESS_SECRET,
      mode: 'personal',
      personalOwnerId: 'user_personal',
    }),
    secret: ACCESS_SECRET,
    configuredKeys: parseGatewayAccessKeys({
      accessToken: REMOTE_ACCESS_TOKEN,
      personalOwnerId: 'user_personal',
    }),
  })
  const { server, gateway } = gatewayHarness({ identityManager: access })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await gateway.close()
    await new Promise(resolve => server.close(resolve))
  })
  const { port } = server.address()
  const rejected = new WebSocket(
    `ws://127.0.0.1:${port}/api/realtime?sessionId=remote-access-test`,
    { headers: { Host: 'gateway.example.test' } },
  )
  const rejectedStatus = await new Promise((resolve, reject) => {
    rejected.once('unexpected-response', (_request, response) => {
      resolve(response.statusCode)
      response.destroy()
    })
    rejected.once('error', error => {
      if (error.message.includes('Unexpected server response: 401')) resolve(401)
      else reject(error)
    })
  })
  assert.equal(rejectedStatus, 401)

  const accepted = await connect(server, createGatewaySessionHello({
    clientInstanceId: 'remote-phone',
    capabilities: [GatewayClientCapability.INPUT_TEXT],
  }), {
    headers: { Host: 'gateway.example.test' },
    protocols: gatewayWebSocketProtocols(REMOTE_ACCESS_TOKEN),
  })
  await waitFor(accepted.received, event => event.type === 'session.ready')
  assert.equal(accepted.socket.readyState, WebSocket.OPEN)
  assert.equal(accepted.socket.protocol, GATEWAY_WEBSOCKET_PROTOCOL)
  accepted.socket.close()
})

test('input status follows mute and takeover, clears disconnects and scopes owners', async t => {
  const { server, gateway } = gatewayHarness({
    identityManager: { resolveUpgrade: request => ({ ownerId: request.headers['x-test-owner'] }) },
    realtimeFrontendFactory: options => ({
      provider: options.provider, ready: false,
      async connect() { this.ready = true },
      close() { this.ready = false }, updateAgentContext() {}, cancelResponses() {},
    }),
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await gateway.close(); await new Promise(resolve => server.close(resolve)) })
  const open = (owner, type, takeover = false) => connect(server, createGatewaySessionHello({
    clientType: type, clientInstanceId: `${owner}-${type}`,
    capabilities: [GatewayClientCapability.INPUT_AUDIO, GatewayClientCapability.PLAYBACK_RECEIPTS,
      ...(takeover ? [GatewayClientCapability.SESSION_TAKEOVER] : [])],
    connection: { voice_enabled: true, input_enabled: true, output_enabled: true }, takeover,
  }), { headers: { 'x-test-owner': owner } })
  const first = await open('user_one', 'cli')
  const other = await open('user_two', 'web')
  await waitFor(first.received, event => event.type === 'session.ready')
  await waitFor(other.received, event => event.type === 'session.ready')
  await waitUntil(() => gateway.inputStatus().clients.length === 2)
  assert.deepEqual(gateway.inputStatus({ ownerId: 'user_one' }).clients, [
    { clientType: 'cli', inputEnabled: true, inputSuspended: false, inputActive: true },
  ])
  first.socket.send(JSON.stringify({ type: 'input.mute', event_id: 'evt-input-state-muted' }))
  await waitUntil(() => gateway.inputStatus({ ownerId: 'user_one' }).inputEnabled === false)
  assert.equal(gateway.inputStatus({ ownerId: 'user_two' }).inputEnabled, true)
  const replacement = await open('user_one', 'desktop', true)
  await waitFor(replacement.received, event => event.type === 'session.ready')
  await waitUntil(() => gateway.inputStatus({ ownerId: 'user_one' }).clients[0]?.clientType === 'desktop')
  assert.equal(gateway.inputStatus({ ownerId: 'user_one' }).inputEnabled, true)
  assert.equal(gateway.inputStatus().clients.length, 2)
  replacement.socket.close()
  await waitUntil(() => gateway.inputStatus({ ownerId: 'user_one' }).clients.length === 0)
  assert.deepEqual(gateway.inputStatus({ ownerId: 'user_one' }), { inputEnabled: null, inputActive: false, clients: [] })
  other.socket.close()
})
