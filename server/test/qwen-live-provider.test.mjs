import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { WebSocketServer } from 'ws'
import { config } from '../src/core/config.mjs'
import { dashscopeLiveProvider, qwenLiveUrl } from '../src/voice/providers/dashscope-live.mjs'
import { defaultRealtimeProviderRegistry, describeActiveRealtime } from '../src/voice/providers/registry.mjs'
import { RealtimeFrontend, realtimeEventErrorMessage } from '../src/voice/realtime-provider.mjs'
import { BUILTIN_REALTIME_MODEL_CATALOGS } from '../../shared/realtime-model-catalog.mjs'

function withConfig(t, patch = {}) {
  const next = {
    audioProvider: 'dashscope', realtimeModel: 'qwen-audio-3.1-live',
    realtimeModelCatalogs: BUILTIN_REALTIME_MODEL_CATALOGS,
    realtimeCredential: 'test-key', realtimeVoice: '',
    realtimeEndpoint: 'wss://workspace.cn-beijing.maas.aliyuncs.com/api-ws/v1/live',
    ...patch,
  }
  const previous = Object.fromEntries(Object.keys(next).map(key => [key, config[key]]))
  Object.assign(config, next)
  t.after(() => Object.assign(config, previous))
}

test('Live 4 selects beta and deduplicates operation IDs independently of event IDs', t => {
  withConfig(t, { realtimeModel: 'qwen-audio-4-live' })
  const provider = defaultRealtimeProviderRegistry.resolve('dashscope')
  assert.equal(provider.key, 'dashscope-live')
  assert.match(provider.url(), /live\?model=qwen-audio-4-live$/)
  const session = provider.buildSession()
  assert.equal(session.model, 'beta')
  assert.match(session.instructions, /SpawnBackendAgent.*UpdateWork.*GetStatus/)
  assert.equal(session.voice, 'zhixia')
  assert.deepEqual(session.delegation, { type: 'client' })
  const protocol = provider.createProtocol({})
  for (const operation of ['created', 'update', 'get', 'cancel']) {
    const event = { type: 'session.delegation.' + operation, event_id: 'evt_' + operation,
      delegation_id: operation, summary: 'test', ...(operation === 'get'
        ? { target_delegation_ids: ['created', 'update'] } : { target_delegation_id: 'created' }) }
    const [normalized] = protocol.normalizeIncoming(event)
    assert.equal(normalized.operation, operation)
    const expected = { created: [], update: ['created'], get: ['created', 'update'], cancel: ['created'] }
    assert.deepEqual(normalized.targets, expected[operation])
    assert.deepEqual(protocol.normalizeIncoming({ ...event, delegation_id: operation + '_other' }), [])
    assert.deepEqual(protocol.normalizeIncoming({ ...event, event_id: operation + '_retry' }), [])
    assert.equal(protocol.delegationUpdate({ delegationId: operation, kind: 'result', content: 'ok' }).delegation_id, operation)
  }
})

test('Qwen Audio Live remains a DashScope model with its own Client transport capabilities', t => {
  withConfig(t)
  assert.equal(defaultRealtimeProviderRegistry.resolve('dashscope').key, 'dashscope-live')
  assert.equal(defaultRealtimeProviderRegistry.resolve('dashscope-live').key, 'dashscope-live')
  const active = describeActiveRealtime('dashscope')
  assert.equal(active.provider, 'dashscope')
  assert.equal(active.model, 'qwen-audio-3.1-live')
  assert.equal(active.modelProfile.adapter, 'dashscope-live')
  assert.equal(active.modelCapabilities.functionCalling, false)
  assert.equal(active.modelCapabilities.audioInput, true)
  assert.equal(active.modelCapabilities.audioOutput, true)
  assert.equal(active.modelCapabilities.imageInput, false)
  assert.equal(active.inputSampleRate, 16000)
  assert.equal(dashscopeLiveProvider.outputSampleRate, 24000)
  const expected = {
    acknowledgesSessionUpdate: true, mutableSession: false, nativeDelegation: true,
    nativeSessionContext: false, automaticUserResponses: true, contextOnlyItems: false,
    clientResponses: false, acknowledgesConversationItems: false,
    conversationItemIdEcho: false, restoreConversationContext: false,
    interruptionPlaysOut: true, pacedOutputAudio: true, inputMuteOnSleep: true,
  }
  for (const [name, value] of Object.entries(expected)) assert.equal(dashscopeLiveProvider.capabilities[name], value, name)
  config.realtimeModel = 'qwen-audio-3.1-realtime-plus'
  assert.equal(defaultRealtimeProviderRegistry.resolve('dashscope').key, 'dashscope', 'Realtime routing is unchanged')
  assert.equal(dashscopeLiveProvider.isConfigured(), false)
})

test('Qwen Live uses only the selected service credential and validates its separate workspace endpoint', t => {
  withConfig(t)
  assert.equal(dashscopeLiveProvider.isConfigured(), true)
  assert.deepEqual(dashscopeLiveProvider.headers(), { Authorization: 'Bearer test-key' })
  assert.equal(dashscopeLiveProvider.url(), 'wss://workspace.cn-beijing.maas.aliyuncs.com/api-ws/v1/live?model=qwen-audio-3.1-live')
  assert.equal(qwenLiveUrl('wss://proxy.example/live?other=value&model=old'), 'wss://proxy.example/live?other=value&model=qwen-audio-3.1-live')
  for (const endpoint of ['', 'not a URL', 'https://example.com/live', 'wss://user:secret@example.com/live',
    'wss://dashscope.aliyuncs.com/api-ws/v1/realtime', 'wss://workspace.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime']) {
    assert.throws(() => qwenLiveUrl(endpoint), /Qwen Live/)
  }
  config.audioProvider = 'openai'
  config.realtimeModel = 'gpt-live-1'
  config.realtimeCredential = 'unrelated-service-key'
  assert.equal(dashscopeLiveProvider.isConfigured(), false)
  assert.deepEqual(dashscopeLiveProvider.headers(), { Authorization: 'Bearer ' })
})

test('Live builds a minimal tool-free Client session using shared profile, memory and bounded history', t => {
  withConfig(t)
  const context = {
    assistantProfile: '回答保持简洁。',
    memories: [{ scope: 'memory', content: '喜欢中文回复' }],
    recentMessages: [{ role: 'user', content: '刚才问过电脑配置' }, { role: 'assistant', content: '已查到内存容量' }],
    client: { locale: 'zh-CN', timeZone: 'Asia/Shanghai' },
    frontend: { permissionPending: false, inputPending: false },
  }
  const build = options => dashscopeLiveProvider.buildSession({ agentContext: context, ...options })
  const { instructions, ...session } = build({})
  assert.deepEqual(session, {
    model: 'qwen-audio-4.0-realtime-preview', voice: 'yunshu',
    modalities: ['text', 'audio'], input_audio_format: 'pcm', output_audio_format: 'pcm',
    turn_detection: { type: 'duplex' },
    tools: [], delegation: { type: 'client' },
  })
  assert.match(instructions, /# Role/)
  assert.match(instructions, /# Permission requests/)
  assert.match(instructions, /口头同意不等于授权/)
  assert.match(instructions, /回答保持简洁/)
  assert.match(instructions, /<user_memory>[\s\S]*喜欢中文回复/)
  assert.match(instructions, /<recent_conversation>[\s\S]*刚才问过电脑配置/)
  assert.match(instructions, /<runtime_context>/)
  assert.doesNotMatch(instructions, /spawn_thinking|respond_permission|update_agent_task|任务卡/)
  assert.equal(build({ sessionOptions: { voice: 'custom-voice' } }).voice, 'custom-voice')
  config.realtimeVoice = 'configured-voice'
  assert.equal(build({}).voice, 'configured-voice')
  assert.deepEqual(build({ configured: true }), build({}), 'the provider always describes an initial session; refresh is disabled by its capability')
  assert.equal(dashscopeLiveProvider.buildSpeakResponse(), null)
  assert.equal(dashscopeLiveProvider.buildResultInjection(), null)
  assert.equal(dashscopeLiveProvider.buildPermissionInjection(), null)
})

test('Live error classification distinguishes configuration failures, capacity and content closure', () => {
  assert.equal(dashscopeLiveProvider.classifyError('Unexpected server response: 401'), 'fatal')
  assert.equal(dashscopeLiveProvider.classifyError('invalid_session_configuration: invalid model'), 'fatal')
  assert.equal(dashscopeLiveProvider.classifyError('Unexpected server response: 429'), 'capacity_busy')
  const protocol = dashscopeLiveProvider.createProtocol({})
  const closed = protocol.normalizeIncoming({ type: 'session.closed', reason: 'content' }).at(-1)
  assert.equal(dashscopeLiveProvider.classifyError(realtimeEventErrorMessage(closed)), 'content_safety')
  assert.equal(dashscopeLiveProvider.classifyError('socket disconnected'), 'other')
})

test('Qwen Live permission state stays on thinking before the final commentary result', { timeout: 10_000 }, async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  withConfig(t, { realtimeEndpoint: `ws://127.0.0.1:${server.address().port}/api-ws/v1/live` })
  const received = []
  const observed = []
  const diagnostics = []
  let authorization = ''
  server.on('connection', (socket, request) => {
    let commentaryReceived = false
    authorization = request.headers.authorization
    socket.send(JSON.stringify({ type: 'session.created', session: { id: 'mock_session' } }))
    socket.on('message', bytes => {
      const message = JSON.parse(bytes.toString())
      received.push(message)
      const reply = event => socket.send(JSON.stringify(event))
      if (message.type === 'session.update') reply({ type: 'session.updated', session: { id: 'mock_session' } })
      if (message.type === 'session.item.create') reply({
        type: 'session.delegation.created', event_id: 'delegation_event_1', delegation_id: 'native_task_1',
        summary: '查询内存容量', context: { messages: [{ role: 'user', content: message.item.content[0].text }] },
      })
      // Reproduce the observed service restriction without claiming it is a
      // documented contract: commentary consumes this mock delegation.
      if (message.delegation_id && commentaryReceived) {
        reply({ type: 'error', error: { code: 'CONFLICT', event_id: message.event_id,
          message: 'Unknown Client call or stale Agent connection' } })
        return
      }
      if (message.type === 'session.thinking.append') reply({ type: 'session.thinking.appended', client_event_id: message.event_id })
      if (message.type === 'session.commentary.append') {
        commentaryReceived = true
        reply({ type: 'session.commentary.appended', client_event_id: message.event_id })
        // Deterministic mock output, not a claim about cloud call continuity
        // or automatic narration of accepted commentary.
        if (message.content.startsWith('status: completed')) {
          reply({ type: 'session.output_transcript.delta', delta: '内存为 32 GB。', start_ms: 100, end_ms: 500 })
          reply({ type: 'session.output_audio.delta', delta: Buffer.alloc(4800, 0x20).toString('base64'), start_ms: 100, end_ms: 200 })
        }
      }
    })
  })
  const frontend = new RealtimeFrontend({ provider: dashscopeLiveProvider, agentContext: {},
    onEvent: event => observed.push(event), onDiagnostic: event => diagnostics.push(event),
    responseStartTimeoutMs: 1000, delegationUpdateTimeoutMs: 1000 })
  t.after(async () => {
    frontend.close()
    for (const socket of server.clients) socket.terminate()
    await new Promise(resolve => server.close(resolve))
  })
  await frontend.connect()
  assert.equal(frontend.ready, true)
  assert.equal(authorization, 'Bearer test-key')
  assert.equal(received[0].type, 'session.update')
  assert.deepEqual(received[0].session.delegation, { type: 'client' })
  assert.deepEqual(received[0].session.tools, [])
  assert.equal(received[0].session.model, 'qwen-audio-4.0-realtime-preview')
  assert.deepEqual(received[0].session.turn_detection, { type: 'duplex' })
  frontend.updateAgentContext({ assistantProfile: '只更新本地上下文，不重新配置当前 Live 会话。' })
  await frontend.outputQueue
  await sleep(5)
  assert.equal(received.filter(message => message.type === 'session.update').length, 1, 'Live rejects session refresh after initial setup')
  assert.equal(await frontend.appendUserInputContext([{ type: 'text', text: 'quiet context' }]), false)
  await frontend.sendUserInput([{ type: 'text', text: '查询内存容量' }])
  for (let attempt = 0; attempt < 200 && !observed.some(event => event.type === 'delegation.created'); attempt++) await sleep(5)
  const request = observed.find(event => event.type === 'delegation.created')
  assert.equal(request?.delegationId, 'native_task_1')
  assert.equal(request.providerSessionId, 'mock_session')
  assert.equal(request.input.objective, '查询内存容量')
  assert.equal(received.filter(message => message.type === 'session.item.create').length, 1)
  for (const update of [
    { kind: 'progress', content: '正在读取系统配置' },
    { kind: 'input', request: { id: 'permission-1', kind: 'permission', prompt: '允许读取系统信息？' } },
    { kind: 'progress', content: '权限请求已批准。' },
    { kind: 'result', content: 'status: completed\n内存为 32 GB。' },
  ]) {
    const receipt = await frontend.sendDelegationUpdate({ delegationId: request.delegationId,
      taskId: 'local-task-1', providerSessionId: request.providerSessionId, ...update })
    assert.deepEqual(receipt, { accepted: true }, 'acceptance must not become a playback/delivery receipt')
  }
  const updates = received.filter(message => message.delegation_id === request.delegationId)
  const deliveryLogs = diagnostics.filter(event => event.event.startsWith('realtime.delegation.'))
  assert.equal(deliveryLogs.length, 8)
  for (const [index, message] of updates.entries()) {
    const [sent, acknowledged] = deliveryLogs.filter(event => event.requestId === message.event_id)
    assert.equal(sent.event, 'realtime.delegation.update_sent')
    assert.equal(acknowledged.event, 'realtime.delegation.update_acknowledged')
    assert.ok(acknowledged.elapsedMs >= 0)
    assert.deepEqual(sent, { event: 'realtime.delegation.update_sent', provider: 'dashscope-live',
      connectionId: frontend.connectionId, providerSessionId: 'mock_session', taskId: 'local-task-1',
      delegationId: 'native_task_1', updateKind: ['progress', 'input', 'progress', 'result'][index],
      taskRequestId: index === 1 ? 'permission-1' : null, requestKind: index === 1 ? 'permission' : null,
      requestId: message.event_id, eventType: message.type })
    assert.equal(message.taskId, undefined, 'local diagnostic metadata must not enter the provider protocol')
    assert.equal(message.providerSessionId, undefined)
  }
  assert.doesNotMatch(JSON.stringify(deliveryLogs), /读取|内存|test-key|Bearer/)
  assert.deepEqual(updates.map(message => message.type), [
    'session.thinking.append', 'session.thinking.append', 'session.thinking.append', 'session.commentary.append',
  ])
  assert.match(updates[1].content, /等待权限确认/)
  assert.match(updates[1].content, /客户端的明确授权/)
  assert.equal(updates[2].content, '权限请求已批准。')
  assert.equal(received.filter(message => message.type === 'session.commentary.append').length, 1)
  assert.equal(received.some(message => message.type === 'session.instruction.append'), false)
  for (let attempt = 0; attempt < 200 && !observed.some(event => event.type === 'response.output_audio.delta'); attempt++) await sleep(5)
  assert.ok(observed.some(event => event.type === 'response.output_audio.delta'))
  assert.ok(received.every(message => !['response.create', 'response.cancel', 'input_audio_buffer.clear'].includes(message.type)))
  for (let attempt = 0; attempt < 200 && !received.some(message => message.type === 'session.input_audio.append'); attempt++) await sleep(5)
  const clockFrames = received.filter(message => message.type === 'session.input_audio.append')
  assert.ok(clockFrames.length > 0, 'the provider keeps the media timeline moving without microphone input')
  for (const message of clockFrames) {
    assert.deepEqual(Buffer.from(message.audio, 'base64'), Buffer.alloc(3200), 'idle clock carries 100 ms of silence, never microphone data')
  }
  assert.equal(received.some(message => Object.hasOwn(message, 'delegation_id') && !message.delegation_id), false)
  assert.equal(observed.some(event => event.__voiceOrigin === 'announcement'), false)
})

test('Qwen permission thinking and result commentary propagate cloud CONFLICT without retrying or treating it as accepted', { timeout: 10_000 }, async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  withConfig(t, { realtimeEndpoint: `ws://127.0.0.1:${server.address().port}/api-ws/v1/live` })
  const received = []
  const observed = []
  const diagnostics = []
  server.on('connection', socket => {
    socket.send(JSON.stringify({ type: 'session.created', session: { id: 'conflict_session' } }))
    socket.on('message', bytes => {
      const message = JSON.parse(bytes.toString())
      received.push(message)
      const reply = event => socket.send(JSON.stringify(event))
      if (message.type === 'session.update') {
        reply({ type: 'session.updated', session: { id: 'conflict_session' } })
        reply({ type: 'session.delegation.created', event_id: 'created_conflict', delegation_id: 'native_task_1',
          summary: '查询内存容量', context: { messages: [] } })
      }
      if (['session.thinking.append', 'session.commentary.append'].includes(message.type)) reply({ type: 'error', error: {
        code: 'CONFLICT', type: 'invalid_request_error', event_id: message.event_id,
        message: 'Unknown Client call or stale Agent connection',
      } })
    })
  })
  const frontend = new RealtimeFrontend({ provider: dashscopeLiveProvider, agentContext: {},
    onEvent: event => observed.push(event), onDiagnostic: event => diagnostics.push(event), delegationUpdateTimeoutMs: 1000 })
  t.after(async () => {
    frontend.close()
    for (const socket of server.clients) socket.terminate()
    await new Promise(resolve => server.close(resolve))
  })
  await frontend.connect()
  for (let attempt = 0; attempt < 200 && !observed.some(event => event.type === 'delegation.created'); attempt++) await sleep(5)
  assert.ok(observed.some(event => event.type === 'delegation.created'))
  for (const update of [
    { kind: 'input', request: { kind: 'permission', prompt: '允许读取系统信息？' } },
    { kind: 'result', content: '内存为 32 GB。' },
  ]) await assert.rejects(frontend.sendDelegationUpdate({ delegationId: 'native_task_1', ...update }), error => {
    assert.equal(error.realtimeEvent, true)
    assert.equal(error.code, 'CONFLICT')
    assert.match(error.message, /CONFLICT: invalid_request_error: Unknown Client call or stale Agent connection/)
    // The media clock can append silence between the request and the error.
    const type = update.kind === 'input' ? 'session.thinking.append' : 'session.commentary.append'
    const requests = received.filter(message => message.type === type && message.delegation_id === 'native_task_1')
    assert.equal(requests.length, 1)
    assert.equal(error.requestId, requests[0].event_id)
    assert.equal(error.eventType, type)
    assert.ok(error.elapsedMs >= 0)
    return true
  })
  assert.equal(diagnostics.filter(event => event.event === 'realtime.delegation.update_sent').length, 2)
  assert.equal(diagnostics.some(event => event.event === 'realtime.delegation.update_acknowledged'), false)
  assert.deepEqual(received.filter(message => message.delegation_id).map(message => message.type),
    ['session.thinking.append', 'session.commentary.append'])
  assert.equal(received.some(message => message.type === 'session.instruction.append'), false)
  assert.equal(frontend.delegationUpdateWaiters.size, 0)
  assert.equal(frontend.ready, true, 'a rejected task update does not close the voice session')
  assert.equal(observed.some(event => event.type === 'response.done' || event.type === 'response.output_audio.delta'), false)
})

for (const failure of ['timeout', 'reset', 'send']) {
  test(`native update ${failure} failures keep receipt correlation without changing acceptance semantics`, async t => {
    withConfig(t)
    const diagnostics = [], sent = []
    const frontend = new RealtimeFrontend({ provider: dashscopeLiveProvider,
      onDiagnostic: event => diagnostics.push(event), delegationUpdateTimeoutMs: 10 })
    frontend.ready = true
    frontend.ws = { readyState: 1, close() {} }
    frontend.send = payload => { sent.push(payload); return failure !== 'send' }
    frontend.protocol.normalizeIncoming({ type: 'session.delegation.created', event_id: 'd-event',
      delegation_id: 'd-1', summary: 'Private task content' })
    t.after(() => frontend.close())
    const pending = frontend.sendDelegationUpdate({ delegationId: 'd-1', kind: 'result', content: 'Private result' })
    const requestId = sent[0].event_id
    if (failure === 'reset') frontend.resetResponses()
    await assert.rejects(pending, error => {
      assert.equal(error.requestId, requestId)
      assert.equal(error.eventType, 'session.commentary.append')
      assert.ok(error.elapsedMs >= 0)
      assert.match(error.message, failure === 'timeout' ? /确认超时/ : failure === 'reset' ? /会话已重置/ : /发送失败/)
      return true
    })
    assert.equal(frontend.delegationUpdateWaiters.size, 0)
    const count = diagnostics.length
    frontend.handleDelegationUpdateEvent({ type: 'delegation.update.acknowledged', requestId })
    assert.equal(diagnostics.length, count, 'a late receipt must not turn a failed update into success')
    assert.equal(diagnostics.some(event => event.event === 'realtime.delegation.update_acknowledged'), false)
    assert.doesNotMatch(JSON.stringify(diagnostics), /Private/)
  })
}
