import { createSkydiveInteractionFactory } from '../src/interaction/skydive.mjs'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { config } from '../src/core/config.mjs'
import { DASHSCOPE_AUDIO_30_REALTIME_MODEL } from '../../shared/realtime-provider-catalog.mjs'
import { createRealtimeSessionRuntime, permissionResponseGate } from '../src/voice/realtime-session-runtime.mjs'
import { RealtimeFrontend, REALTIME_PROVIDERS } from '../src/voice/realtime-provider.mjs'
import { SessionObservers } from '../src/voice/session-observers.mjs'
import { InputAssetRegistry } from '../src/voice/input-asset-registry.mjs'
import { createTaskAnnouncementRuntime } from '../src/voice/announcement/task-announcement-runtime.mjs'
import { ConversationSync } from '../src/conversation/conversation-sync.mjs'
import { TaskManager } from '../src/task/task-manager.mjs'
import { TaskOperations } from '../src/orchestration/task-operations.mjs'
import { buildFrontendInstructions, frontendTools, permissionResponseInstructions } from '../src/frontend/frontend-tools.mjs'
import { clientActionCapabilities, ClientActionName } from '../src/client/client-action-port.mjs'
import { GatewayClientEvent as Input } from '../../shared/protocol/realtime-events.mjs'
import { GatewayClientCapability } from '../../shared/protocol/gateway-client-protocol.mjs'
import { GatewayEventRouter } from '../src/client/client-event-router.mjs'
import { desktopClientTools } from '../../web/src/desktop/client-tools.js'
import { inputPartRef } from '../../shared/input-parts.mjs'
import { GatewayClientCommandRuntime } from '../src/client/client-command-runtime.mjs'
import { createPcmPlaybackQueue, decodePcm } from '../../web/src/realtime/audio.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
async function until(predicate) {
  const deadline = Date.now() + 2000
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'runtime condition timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

function harness(t, {
  backend = true, ownerId = 'runtime-owner', sessionId = 'conversation',
  taskManager = new TaskManager(), respondAuthorization, respondInput, ...overrides
} = {}) {
  const events = [], frontends = [], tasks = [], observations = [], done = [], logs = []
  const runs = new Map(), memoryListeners = new Set()
  const manager = taskManager
  const conversationSync = new ConversationSync()
  const logger = Object.fromEntries(['info', 'warn', 'error', 'debug'].map(level => [
    level, (event, fields = {}) => logs.push({ level, event, fields }),
  ]))
  const provider = {
    key: 'test', label: 'Test', inputSampleRate: 16000, outputSampleRate: 24000,
    capabilities: { sessionOutputVoice: true },
    classifyError: message => message === 'input busy' ? 'input_busy'
      : message === 'unsafe' ? 'content_safety' : 'other',
  }
  const backendRuntime = {
    run: (_input, execution) => new Promise((resolve, reject) => {
      runs.set(execution.taskId, { ...execution, resolve })
      execution.signal.addEventListener('abort', () => reject(execution.signal.reason), { once: true })
    }),
    cancel: async () => ({ layer: 'backend', state: 'cancelled' }),
  }
  const operations = new TaskOperations({ taskManager: manager, backendRuntime, respondAuthorization, respondInput })
  let active = false
  const runtime = createRealtimeSessionRuntime({
    ownerId, sessionId, logger, taskManager: manager, taskOperations: operations,
    backendRuntime, backendAvailability: { snapshot: () => ({ configured: backend, ok: backend, known: true }) },
    send: event => events.push(event), onTaskEvent: event => tasks.push(event),
    onResponseDone: event => done.push(event),
    observers: new SessionObservers([{
      onAudio: event => observations.push(event),
      onSessionClosed: event => observations.push({ ...event, closed: true }),
    }]),
    voiceAccess: {
      isActive: () => active,
      claim: () => { active = true; return { granted: true } },
      release: () => { const wasActive = active; active = false; return wasActive },
      changed() {},
    },
    actionCapabilities: clientActionCapabilities(),
    frontendToolSources: [],
    memoryService: {
      list: () => [{ id: 'memory-1', content: 'test preference' }],
      subscribe(listener) { memoryListeners.add(listener); return () => memoryListeners.delete(listener) },
    },
    inputAssets: new InputAssetRegistry(), conversationSync,
    config: { sleepTimeoutMs: 0, announcementQuietMs: 0, announcementBatchMs: 0, taskNotificationClaimTtlMs: 60000 },
    realtimeProviderRegistry: { resolve: () => provider }, defaultRealtimeProvider: 'test',
    taskAnnouncementFactory: createTaskAnnouncementRuntime,
    realtimeFrontendFactory: options => {
      const f = {
        provider, capabilities: provider.capabilities,
        ready: false, inputs: [], audio: [], images: [], outputs: [], deliveries: [], updates: [], nativeUpdates: [], mutes: [], cancels: 0,
        initialContext: options.agentContext, sessionOptions: options.sessionOptions,
        async connect() { this.ready = true },
        close() { this.ready = false },
        cancel() { this.cancels++ }, cancelResponses() {}, clearPendingImage() {},
        appendAudio(value) { this.audio.push(value) },
        setInputMuted(value) { this.mutes.push(value) },
        appendImage(value) { this.images.push(value) },
        updateAgentContext(context, settings) { this.updates.push({ context, settings }) },
        async sendUserInput(parts, context) { this.inputs.push({ parts, context }); return {} },
        async sendDelegationUpdate(update) { this.nativeUpdates.push(update); return { accepted: true } },
        async sendFunctionOutput(callId, result, context, settings) { this.outputs.push({ callId, result, context, settings }) },
        async injectDelivery(text, origin, context, settings) {
          if (settings.shouldRespond && !settings.shouldRespond()) return { completed: false }
          this.deliveries.push({ text, origin, context, settings })
          return { completed: true, contextInjected: true }
        },
        async appendUserInputContext() {}, async ensureResponse() {}, async whenIdle() {},
        emit: options.onEvent,
        diagnose: options.onDiagnostic,
        settle: options.onResponseSettled,
        disconnect() { this.ready = false; options.onClose() },
      }
      frontends.push(f)
      return f
    },
    ...overrides,
  })
  const send = (event, options) => runtime.handleClientEvent(event, options)
  const connect = async (options = {}, protocol = {}) => {
    runtime.start()
    send({ type: Input.CONNECT, inputEnabled: true, outputEnabled: true, ...options }, {
      descriptor: { type: 'test', instanceId: 'instance' }, capabilities: [],
      ...protocol,
    })
    await until(() => runtime.status().state === 'connected')
    return frontends.at(-1)
  }
  const request = objective => operations.submit({ objective }, { ownerId, sessionId })
  t.after(async () => {
    runtime.close()
    await Promise.all(manager.list({ active: true }).map(task => operations.cancel(task.id, { ownerId })))
  })
  return { runtime, send, connect, request, manager, operations, events, frontends, runs, tasks, observations,
    done, logs, memoryListeners, provider, conversationSync, ownerId, sessionId }
}

test('the realtime frontend receives Computer Use instructions when its local backend offers it', async t => {
  const h = harness(t, { backendComputerUse: true })
  const frontend = await h.connect()
  assert.match(buildFrontendInstructions(frontend.initialContext), /当前后台提供 Computer Use/u)
  const tools = frontendTools(frontend.initialContext)
  assert.match(tools.find(tool => tool.function.name === 'spawn_thinking').function.description, /在刚打开的页面上操作/u)
  assert.ok(tools.some(tool => tool.function.name === 'update_agent_task'))
})

test('native delegation uses shared Tasks and manual permission commands without frontend tools', async t => {
  const approvals = []
  const h = harness(t, { respondAuthorization: async (...args) => { approvals.push(args); return { ok: true } } })
  Object.assign(h.provider.capabilities, { nativeDelegation: true, nativeSessionContext: true, clientResponses: false, concurrentVoicePlayback: true })
  const f = await h.connect()
  const updates = []
  assert.equal(f.nativeUpdates.length, 1)
  assert.equal(f.nativeUpdates[0].delegationId, null)
  assert.equal(f.nativeUpdates[0].kind, 'progress')
  assert.match(f.nativeUpdates[0].content, /pending_permissions: 0\npending_inputs: 0/u)
  f.connectionId = 'native-connection'
  f.sendDelegationUpdate = async update => { updates.push(update); return { accepted: true } }
  const delegate = (id, objective) => f.emit({ type: 'delegation.created', eventId: `event-${id}`,
    delegationId: id, providerSessionId: 'cloud-session', input: { objective, instruction: objective } })
  delegate('first', '查看磁盘')
  await until(() => h.runs.size === 1)
  const [taskId, run] = [...h.runs][0]
  assert.equal(h.manager.get(taskId).notificationPolicy, 'silent')
  delegate('first', '查看磁盘')
  assert.equal(h.runs.size, 1)
  run.onEvent({ type: 'backend.permission.requested', permission: {
    id: 'native-permission', status: 'pending', summary: 'read disk capacity',
  } })
  await until(() => updates.some(update => update.kind === 'input'))
  assert.equal(h.tasks.some(event => event.type === 'task.permission.requested'), true)
  assert.equal(f.deliveries.length, 0, 'no duplicate Realtime announcement')
  delegate('spoken-agreement', '我同意')
  await tick()
  assert.equal(approvals.length, 0, 'voice delegation is not permission consent')
  assert.equal(h.runs.size, 1, 'do not queue an approval behind its blocked task')
  assert.equal(h.manager.get(taskId).authorization.status, 'pending')
  const client = new GatewayClientCommandRuntime({ taskManager: h.manager, taskOperations: h.operations, conversationHistory: {} })
  await client.respondPermission({ permission_id: 'native-permission', decision: 'task' }, { ownerId: h.ownerId })
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0][0], taskId)
  assert.equal(approvals[0][1], 'native-permission')
  run.resolve({ content: '磁盘总容量 1 TB' })
  await until(() => updates.some(update => update.kind === 'result' && update.content.includes('1 TB')))
  assert.equal(h.manager.get(taskId).status, 'completed')
  assert.equal(h.manager.get(taskId).notificationStatus, 'none', 'acceptance is not playback delivery')
  assert.equal(f.outputs.length, 0)
  assert.equal(f.deliveries.length, 0)
})

test('native delivery failures log safe task and wire correlation without exposing request bodies or Error extras', async t => {
  const approvals = []
  const h = harness(t, { respondAuthorization: async (...args) => { approvals.push(args); return { ok: true } } })
  Object.assign(h.provider.capabilities, { nativeDelegation: true, nativeSessionContext: false, clientResponses: false })
  const f = await h.connect()
  f.connectionId = 'logging-connection'
  const failures = () => h.logs.filter(log => log.event === 'realtime.delegation.delivery_failed')
  f.sendDelegationUpdate = async update => {
    f.nativeUpdates.push(update)
    if (update.kind === 'progress') return { accepted: true }
    throw Object.assign(new Error('Synthetic delegation delivery failure'), {
      requestId: `wire-${update.kind}`, eventType: 'session.commentary.append', code: 'CONFLICT', elapsedMs: 37,
      content: 'PRIVATE raw request body', headers: { Authorization: 'PRIVATE credential' },
      request: { prompt: 'PRIVATE permission prompt' }, cause: { content: 'PRIVATE nested provider body' },
      taskId: 'forged-task', delegationId: 'forged-delegation', stack: 'PRIVATE stack',
    })
  }
  f.emit({ type: 'delegation.created', eventId: 'logging-event', delegationId: 'logging-delegation',
    providerSessionId: 'logging-session', input: { objective: 'PRIVATE objective', instruction: 'PRIVATE instruction' } })
  await until(() => h.runs.size === 1)
  const [taskId, run] = [...h.runs][0]
  run.onEvent({ type: 'backend.permission.requested', permission: {
    id: 'logging-permission', status: 'pending', summary: 'PRIVATE backend permission summary',
  } })
  await until(() => failures().length === 1)
  const expected = updateKind => ({ level: 'warn', event: 'realtime.delegation.delivery_failed', fields: {
    provider: 'test', connectionId: 'logging-connection', providerSessionId: 'logging-session',
    taskId, delegationId: 'logging-delegation', updateKind,
    taskRequestId: updateKind === 'input' ? 'logging-permission' : null,
    requestKind: updateKind === 'input' ? 'permission' : null,
    requestId: `wire-${updateKind}`, eventType: 'session.commentary.append', errorCode: 'CONFLICT', elapsedMs: 37,
    error: 'Synthetic delegation delivery failure',
  } })
  assert.deepEqual(failures()[0], expected('input'))
  assert.equal(h.manager.get(taskId).authorization.status, 'pending')
  const client = new GatewayClientCommandRuntime({ taskManager: h.manager, taskOperations: h.operations, conversationHistory: {} })
  await client.respondPermission({ permission_id: 'logging-permission', decision: 'task' }, { ownerId: h.ownerId })
  assert.equal(approvals.length, 1, 'a failed voice notice does not disable the explicit client permission control')
  run.onEvent({ type: 'backend.permission.resolved', permission: { id: 'logging-permission', status: 'approved' } })
  run.resolve({ content: 'PRIVATE completed result' })
  await until(() => failures().length === 2)
  assert.deepEqual(failures()[1], expected('result'))
  assert.doesNotMatch(JSON.stringify(failures()), /PRIVATE|forged-task|forged-delegation/u)
  assert.equal(h.manager.get(taskId).status, 'completed')
  assert.equal(h.manager.get(taskId).notificationStatus, 'none', 'a failed notification is not playback confirmation')
  assert.equal(h.events.filter(event => event.type === 'error').length, 2)
  assert.equal(h.runtime.status().state, 'connected')
})

test('delayed native delegation keeps its original input turn after the next user input', async t => {
  const h = harness(t)
  Object.assign(h.provider.capabilities, { nativeDelegation: true, clientResponses: false })
  const f = await h.connect()
  f.sendDelegationUpdate = async () => ({ accepted: true })
  for (const [item_id, transcript] of [['original-input', '查磁盘容量'], ['new-input', '你还在吗']]) {
    f.emit({ type: 'input_audio_buffer.speech_started', item_id })
    f.emit({ type: 'input_audio_buffer.speech_stopped', item_id })
    f.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id, transcript })
  }
  const originalTurn = h.events.find(event => event.type === 'transcript.final' && event.content === '查磁盘容量').turnId
  f.emit({ type: 'delegation.created', eventId: 'late-work', delegationId: 'late-work',
    inputItemId: 'original-input', input: { objective: '查磁盘容量', instruction: '查磁盘容量' } })
  await until(() => h.runs.size === 1)
  assert.equal(h.manager.list({ ownerId: h.ownerId })[0].turnId, originalTurn)
})

test('native typed input mirrors metadata but executes attachments through the backend once', async t => {
  const h = harness(t)
  Object.assign(h.provider.capabilities, { nativeDelegation: true, clientResponses: false })
  const f = await h.connect()
  const mirrors = [], updates = []
  f.connectionId = 'typed-native'
  f.appendUserInputContext = async parts => mirrors.push(parts)
  f.sendDelegationUpdate = async update => { updates.push(update); return { accepted: true } }
  h.send({ type: Input.TEXT_MESSAGE, parts: [
    { type: 'text', text: '描述附件' },
    { type: 'file', mime: 'image/png', filename: 'test.png', url: 'data:image/png;base64,aGVsbG8=' },
  ] })
  await until(() => h.runs.size === 1)
  assert.equal(mirrors.length, 1)
  assert.equal(f.inputs.length, 0, 'never use cloud Responses input')
  assert.equal(h.conversationSync.frontendContext({ ownerId: h.ownerId, sessionId: h.sessionId }).length > 0, true)
  assert.equal(updates[0].delegationId, null)
  const [taskId, run] = [...h.runs][0]
  run.resolve({ content: '一张图片' })
  await until(() => updates.some(update => update.kind === 'result'))
  assert.equal(h.manager.get(taskId).notificationStatus, 'none')
})

test('native automatic text input goes to the frontend and creates work only on delegation', async t => {
  const h = harness(t)
  Object.assign(h.provider.capabilities, { nativeDelegation: true, clientResponses: false,
    automaticUserResponses: true, nativeSessionContext: false, interruptionPlaysOut: true })
  const f = await h.connect()
  f.connectionId = 'native-text-connection'
  f.appendUserInputContext = () => assert.fail('real user input must not be silently mirrored')
  h.send({ type: Input.TEXT_MESSAGE, parts: [
    { type: 'text', text: '描述附件' },
    { type: 'file', mime: 'image/png', filename: 'test.png', url: 'data:image/png;base64,aGVsbG8=' },
  ] })
  await until(() => f.inputs.length === 1)
  assert.equal(f.nativeUpdates.length, 0, 'no null-ID state update on connection')
  assert.equal(h.runs.size, 0, 'text input must not also create a local task')
  assert.equal(inputPartRef(f.inputs[0].parts[1]), 'input_1')
  const delegate = { type: 'delegation.created', eventId: 'request-1', delegationId: 'cloud-1',
    providerSessionId: 'session-1', input: { objective: '描述附件',
      instruction: '描述附件\n<input_parts>[{"type":"file","id":"input_1"}]</input_parts>' } }
  f.emit(delegate)
  f.emit(delegate)
  await until(() => h.runs.size === 1)
  assert.equal(f.nativeUpdates.every(update => update.delegationId === 'cloud-1'), true)
  assert.equal(h.events.some(event => event.type === 'playback.clear'), false)
})

test('native automatic text input does not block the next spoken turn while waiting for a reply', async t => {
  const h = harness(t)
  Object.assign(h.provider.capabilities, { nativeDelegation: true, clientResponses: false,
    automaticUserResponses: true, nativeSessionContext: false, interruptionPlaysOut: true })
  const f = await h.connect()
  h.send({ type: Input.TEXT_MESSAGE, text: '查一下天气' })
  await until(() => f.inputs.length === 1)
  await tick()
  f.emit({ type: 'conversation.item.input_audio_transcription.started', item_id: 'next-voice' })
  f.emit({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'next-voice', delta: '北京的' })
  f.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'next-voice', transcript: '北京的' })
  const input = h.events.find(event => event.type === 'transcript.final' && event.content === '北京的')
  assert.ok(input, 'voice must not wait for the typed request to produce a response')
  assert.notEqual(input.turnId, f.inputs[0].context.turnId)
  assert.equal(h.runs.size, 0)
})

test('external input collection blocks raw audio and manual text, cancels stale work, and submits one ordinary user turn', async t => {
  const h = harness(t)
  const f = await h.connect()
  h.runtime.setExternalInput(true)
  assert.equal(h.frontends.length, 1, 'input policy must preserve the native provider connection')
  const cancels = f.cancels
  h.runtime.setInputCollecting(true)
  assert.ok(f.cancels > cancels)
  h.send({ type: Input.AUDIO_APPEND, audio: 'AAAA' })
  h.send({ type: Input.TEXT_MESSAGE, text: 'premature' })
  assert.throws(() => h.runtime.submitExternalInput([{ type: 'text', text: 'premature' }]), /not ready/u)
  await tick()
  assert.deepEqual(f.audio, [])
  assert.deepEqual(f.inputs, [])
  f.emit({ type: 'input_audio_buffer.speech_started', item_id: 'late-raw' })
  f.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'late-raw', transcript: 'late raw audio' })
  f.emit({ type: 'response.created', response: { id: 'premature-response' } })
  f.emit({ type: 'response.audio.delta', response_id: 'premature-response', delta: 'AAAA' })
  assert.equal(h.events.filter(event => event.type === 'transcript.final' || event.type === 'audio.delta').length, 0)
  h.runtime.setInputCollecting(false)
  h.runtime.submitExternalInput([{ type: 'text', text: '【主驾】打开车窗\n【副驾】我也要' }])
  await until(() => f.inputs.length === 1)
  assert.equal(f.inputs[0].parts[0].text, '【主驾】打开车窗\n【副驾】我也要')
  assert.equal(h.events.filter(e => e.type === 'transcript.final' && e.role === 'user').length, 1)
  h.runtime.setExternalInput(false)
  h.send({ type: Input.AUDIO_APPEND, audio: 'BBBB' })
  assert.deepEqual(f.audio, ['BBBB'])
})

test('trusted collection observes native Smart Turn, keeps raw audio flowing and cancels automatic responses before tools', async t => {
  const h = harness(t)
  const f = await h.connect()
  f.emit({ type: 'input_audio_buffer.speech_started', item_id: 'driver-turn' })
  const observed = []
  const unsubscribe = h.runtime.onRealtimeEvent(event => observed.push(event))
  assert.equal(observed[0].item_id, 'driver-turn', 'enabling while speaking replays the active input')
  h.runtime.setExternalInput(true, { audioInput: true })
  h.runtime.setInputCollecting(true)
  h.send({ type: Input.AUDIO_APPEND, audio: 'continuing-driver-audio' })
  assert.deepEqual(f.audio, ['continuing-driver-audio'])
  f.emit({ type: 'input_audio_buffer.speech_stopped', item_id: 'driver-turn' })
  f.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'driver-turn', transcript: '打开车窗' })
  const cancelled = f.cancels
  f.emit({ type: 'response.created', response: { id: 'automatic-driver-response' } })
  assert.ok(f.cancels > cancelled, 'cancel only once the native automatic response exists')
  f.emit({ type: 'response.audio.delta', response_id: 'automatic-driver-response', delta: 'AAAA' })
  assert.equal(h.events.some(event => event.type === 'audio.delta'), false)
  f.emit({ type: 'response.done', response: { id: 'automatic-driver-response', status: 'cancelled' } })
  assert.ok(observed.some(event => event.type === 'response.done'))
  h.runtime.setInputCollecting(false)
  h.runtime.setExternalInput(false)
  h.runtime.submitExternalInput([{ type: 'text', text: '【主驾】打开车窗\n【副驾】我也要' }])
  await until(() => f.inputs.length === 1)
  assert.equal(h.frontends.length, 1)
  assert.equal(f.sessionOptions.externalInput, undefined)
  unsubscribe()
})

test('collection blocks vehicle side effects and late calls while the merged response can execute once', async t => {
  const executions = []
  const name = 'vehicle_window_control'
  const h = harness(t, { frontendToolSources: [{
    describe: () => ({ key: 'audit-car', label: 'Audit car' }),
    initialize: async () => {}, health: async () => ({ ok: true }), close: async () => {},
    tools: () => [{ name, definition: {
      type: 'function', function: { name, description: 'Open a window', parameters: { type: 'object' } },
    } }],
    execute: async (tool, args) => {
      executions.push({ tool, args })
      return { status: 'completed', user_message: '车窗已打开' }
    },
  }] })
  const f = await h.connect()
  f.emit({ type: 'input_audio_buffer.speech_started', item_id: 'driver-overlap' })
  h.runtime.setExternalInput(true, { audioInput: true })
  h.runtime.setInputCollecting(true)
  f.emit({ type: 'input_audio_buffer.speech_stopped', item_id: 'driver-overlap' })
  f.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'driver-overlap', transcript: '打开车窗' })
  f.emit({ type: 'response.created', response: { id: 'single-zone' } })
  const call = (responseId, callId, window) => ({
    type: 'response.function_call_arguments.done', response_id: responseId,
    call_id: callId, name, arguments: JSON.stringify({ action: 'open', window }),
  })
  f.emit(call('single-zone', 'premature-call', 'windowFL'))
  await tick()
  assert.deepEqual(executions, [], 'cancelling speech alone must not be the tool execution barrier')
  // Failure or exiting the simulator can release collection before the
  // provider's cancellation receipt; suppression must survive that release.
  h.runtime.setInputCollecting(false)
  h.runtime.setExternalInput(false)
  f.emit(call('single-zone', 'late-call', 'windowFL'))
  await tick()
  assert.deepEqual(executions, [], 'late old calls remain blocked after the collection gate opens')
  f.emit({ type: 'response.done', response: { id: 'single-zone', status: 'cancelled' } })
  h.runtime.submitExternalInput([{ type: 'text', text: '【主驾】打开车窗\n【副驾】我也要' }])
  await until(() => f.inputs.length === 1)
  f.emit({ type: 'response.created', response: { id: 'merged' } })
  const mergedCall = call('merged', 'merged-call', 'front')
  f.emit(mergedCall)
  await until(() => executions.length === 1)
  f.emit(mergedCall)
  await tick()
  assert.deepEqual(executions, [{ tool: name, args: { action: 'open', window: 'front' } }])
  assert.equal(h.frontends.length, 1, 'collection uses the same central connection')
})

test('muted clients receive assistant text without waiting for an impossible playback receipt', async t => {
  const h = harness(t)
  h.runtime.start()
  h.send({ type: Input.CONNECT, inputEnabled: false, outputEnabled: false }, {
    capabilitiesNegotiated: true, capabilities: ['input.text', GatewayClientCapability.PLAYBACK_RECEIPTS],
  })
  h.send({ type: Input.TEXT_MESSAGE, text: '【副驾】打开我的车窗' })
  await until(() => h.frontends[0]?.inputs.length === 1)
  const f = h.frontends[0]
  f.emit({ type: 'response.created', response: { id: 'muted-text' } })
  f.emit({ type: 'response.audio.delta', response_id: 'muted-text', delta: 'AAAA' })
  f.emit({ type: 'response.audio_transcript.done', response_id: 'muted-text', transcript: '副驾车窗已打开。' })
  f.emit({ type: 'response.done', response: { id: 'muted-text', status: 'completed' } })
  assert.equal(h.events.find(event => event.type === 'transcript.final' && event.role === 'assistant')?.content, '副驾车窗已打开。')
})

test('negotiated receipt-less audio keeps result notifications pending while tasks and conversation work', async t => {
  const h = harness(t)
  const f = await h.connect({}, { capabilitiesNegotiated: true, capabilities: ['input.audio', 'input.text'] })
  h.send({ type: Input.TEXT_MESSAGE, text: 'hello' })
  await until(() => f.inputs.length === 1)
  f.emit({ type: 'response.created', response: { id: 'r' } })
  f.emit({ type: 'response.audio.delta', response_id: 'r', delta: 'AAA=' })
  f.emit({ type: 'response.audio_transcript.done', response_id: 'r', transcript: 'hello there' })
  f.emit({ type: 'response.done', response: { id: 'r', status: 'completed' } })
  assert.equal(h.events.find(e => e.type === 'transcript.final' && e.role === 'assistant').content, 'hello there')
  const task = h.request('background work')
  await until(() => h.runs.has(task.id))
  h.runs.get(task.id).resolve({ content: 'completed work' })
  await h.manager.wait(task.id)
  await tick()
  assert.equal(h.manager.get(task.id).status, 'completed')
  assert.equal(h.manager.get(task.id).notificationStatus, 'pending')
  assert.equal(f.deliveries.some(d => d.origin === 'announcement'), false)
  assert.ok(h.tasks.some(e => e.task?.id === task.id))
  assert.ok(h.conversationSync.frontendContext({ ownerId: h.ownerId, sessionId: h.sessionId })
    .some(message => message.content === 'hello there'))
})

test('negotiated text-only clients still receive and confirm task notifications without audio receipts', async t => {
  const h = harness(t)
  const f = await h.connect({ textOnly: true, inputEnabled: false }, {
    capabilitiesNegotiated: true, capabilities: ['input.text'],
  })
  const task = h.request('text-only work')
  await until(() => h.runs.has(task.id))
  h.runs.get(task.id).resolve({ content: 'text result' })
  await h.manager.wait(task.id)
  await until(() => f.deliveries.some(d => d.origin === 'announcement'))
  const delivery = f.deliveries.find(d => d.origin === 'announcement')
  f.emit({ type: 'response.created', response: { id: 'text-result' },
    __voiceOrigin: delivery.origin, __voiceContext: delivery.context })
  f.emit({ type: 'response.text.done', response_id: 'text-result', text: 'text result' })
  f.emit({ type: 'response.done', response: { id: 'text-result', status: 'completed' } })
  assert.equal(h.manager.get(task.id).notificationStatus, 'delivered')
})

test('invalid speech releases a completed task without another user turn', async t => {
  const h = harness(t)
  const f = await h.connect()
  const task = h.request('diagnostic work')
  await until(() => h.runs.has(task.id))
  f.emit({ type: 'input_audio_buffer.speech_started', item_id: 'noise' })
  f.emit({ type: 'input_audio_buffer.speech_stopped', item_id: 'noise', reason: 'turn_invalid' })
  h.runs.get(task.id).resolve({ content: 'diagnostic result' })
  await h.manager.wait(task.id)
  assert.equal(h.events.findLast(e => e.type === 'voice.state').state, 'idle')
  await until(() => f.deliveries.some(d => d.origin === 'announcement'))
})

test('a turn the reply watchdog gives up on no longer holds Gateway requests', async t => {
  const h = harness(t)
  h.provider.responseStartTimeoutMs = 20
  const f = await h.connect()
  const task = h.request('diagnostic work')
  await until(() => h.runs.has(task.id))
  f.emit({ type: 'input_audio_buffer.speech_started', item_id: 'unanswered' })
  f.emit({ type: 'input_audio_buffer.speech_stopped', item_id: 'unanswered' })
  await until(() => h.frontends.length === 2 && h.frontends[1].ready)
  h.runs.get(task.id).resolve({ content: 'diagnostic result' })
  await h.manager.wait(task.id)
  await until(() => h.frontends[1].deliveries.some(d => d.origin === 'announcement'))
})

// A user turn on the frontend: speech, then its transcript when given.
function speak(f, item, transcript) {
  f.emit({ type: 'input_audio_buffer.speech_started', item_id: item })
  f.emit({ type: 'input_audio_buffer.speech_stopped', item_id: item })
  if (transcript) f.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: item, transcript })
}

test('a turn left unanswered on a full-duplex frontend is released, not treated as a stall', async t => {
  const h = harness(t)
  h.provider.responseStartTimeoutMs = 20
  const f = await h.connect()
  f.capabilities = { concurrentVoicePlayback: true }
  const task = h.request('diagnostic work')
  await until(() => h.runs.has(task.id))
  speak(f, 'unanswered')
  // The model may leave a turn unanswered: once the watchdog fires, the turn
  // stops holding Gateway work and goes idle, with no error and no reconnect.
  await until(() => h.events.some(event => event.type === 'voice.state' && event.state === 'idle'))
  h.runs.get(task.id).resolve({ content: 'diagnostic result' })
  await h.manager.wait(task.id)
  await until(() => f.deliveries.some(delivery => delivery.origin === 'announcement'))
  assert.equal(h.events.some(event => event.message?.includes('没有开始回复')), false)
  assert.equal(h.frontends.length, 1, 'no reconnect')
})

test('interruption clears old audio without requiring a client cancellation receipt', async t => {
  const h = harness(t)
  const f = await h.connect()
  const task = h.request('diagnostic work')
  await until(() => h.runs.has(task.id))
  h.send({ type: Input.TEXT_MESSAGE, text: 'hello' })
  await until(() => f.inputs.length === 1)
  f.emit({ type: 'response.created', response: { id: 'old-audio' } })
  f.emit({ type: 'response.audio.delta', response_id: 'old-audio', delta: 'AAA=', sampleRate: 24000 })
  f.emit({ type: 'response.done', response: { id: 'old-audio', status: 'completed' } })
  h.runs.get(task.id).resolve({ content: 'diagnostic result' })
  await h.manager.wait(task.id)
  // Generation completion is not playback completion: keep waiting normally.
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(f.deliveries.length, 0)
  assert.equal(h.manager.get(task.id).notificationStatus, 'delivering')
  h.send({ type: Input.INTERRUPT })
  assert.equal(h.events.at(-1).type, 'playback.clear')
  await until(() => f.deliveries.some(d => d.origin === 'announcement'))
})

test('a frontend whose model plays out interrupted speech is announced, and the stop button clears no playback', async t => {
  for (const playsOut of [false, true]) {
    const h = harness(t)
    if (playsOut) h.provider.capabilities.interruptionPlaysOut = true
    const f = await h.connect()
    assert.equal(h.events.find(event => event.type === 'voice.ready')?.interruptionPlaysOut, playsOut ? true : undefined)
    h.send({ type: Input.INTERRUPT })
    assert.equal(f.cancels, 1, 'the frontend is told either way')
    assert.equal(h.events.some(event => event.type === 'playback.clear'), !playsOut)
  }
})

test('a frontend whose speech arrives at playback speed is announced, so clients play it from a reserve', async t => {
  for (const paced of [false, true]) {
    const h = harness(t)
    if (paced) h.provider.capabilities.pacedOutputAudio = true
    await h.connect()
    assert.equal(h.events.find(event => event.type === 'voice.ready')?.pacedOutputAudio, paced ? true : undefined)
  }
})

test('playback timing is logged as numeric metadata without affecting receipts or model input', async t => {
  const h = harness(t)
  const f = await h.connect()
  const audioDiagnostics = { chunkCount: 8, pcmDurationMs: 160, maxReceiveGapMs: 24, scheduleGapCount: 2 }
  for (const type of [Input.PLAYBACK_ENDED, Input.PLAYBACK_CANCELLED]) {
    const id = `timing-${type}`
    f.emit({ type: 'response.created', response: { id } })
    f.emit({ type: 'response.audio.delta', response_id: id, delta: 'AAA=', sampleRate: 24000 })
    h.send({ type: Input.PLAYBACK_STARTED, responseId: id, audioDiagnostics: {
      ...audioDiagnostics, audio: 'secret-pcm', transcript: 'private-speech',
    } })
    h.send({ type, responseId: id, audioDiagnostics })
    const recorded = h.logs.filter(log => log.fields.responseId === id && log.event.startsWith('realtime.playback.'))
    assert.equal(recorded.length, 2)
    for (const log of recorded) assert.deepEqual(log.fields.audioDiagnostics, audioDiagnostics)
    assert.equal(recorded[1].fields.accepted, true)
  }
  h.send({ type: Input.PLAYBACK_ENDED, responseId: 'unknown', audioDiagnostics: { chunkCount: -1 } })
  assert.equal(h.logs.at(-1).fields.audioDiagnostics, undefined)
  assert.equal(f.inputs.length, 0)
  assert.equal(f.deliveries.length, 0)
  assert.equal(JSON.stringify(h.logs).includes('secret-pcm'), false)
  assert.equal(JSON.stringify(h.logs).includes('private-speech'), false)
  f.diagnose({ event: 'realtime.audio.transport', inputChunks: 50 })
  assert.equal(h.logs.at(-1).level, 'info', 'routine summaries are not warnings')
})

for (const sourceDoneFirst of [false, true]) {
  test(`tool output failure releases task delivery (source done first: ${sourceDoneFirst})`, async t => {
    const h = harness(t)
    const f = await h.connect()
    let rejectOutput
    f.sendFunctionOutput = () => new Promise((_resolve, reject) => { rejectOutput = reject })
    h.send({ type: Input.TEXT_MESSAGE, text: 'run a background task' })
    await until(() => f.inputs.length === 1)
    f.emit({ type: 'response.created', response: { id: 'failed-tool-output' } })
    f.emit({ type: 'response.function_call_arguments.done', response_id: 'failed-tool-output',
      call_id: 'diagnostic-spawn', name: 'spawn_thinking', arguments: '{"objective":"diagnostic task"}' })
    await until(() => rejectOutput)
    const done = () => f.emit({ type: 'response.done', response: { id: 'failed-tool-output', status: 'completed' } })
    if (sourceDoneFirst) done()
    rejectOutput(new Error('tool output transport failure'))
    await until(() => h.events.some(e => e.type === 'error' && e.message.includes('tool output transport failure')))
    if (!sourceDoneFirst) done()
    const task = h.manager.list({ active: true })[0]
    await until(() => h.runs.has(task.id))
    h.runs.get(task.id).resolve({ content: 'diagnostic completed result' })
    await h.manager.wait(task.id)
    await until(() => f.deliveries.some(d => d.origin === 'announcement'))
  })
}

test('a tool call that fails without an output is answered as failed on the frontend', async t => {
  const h = harness(t)
  const f = await h.connect()
  const released = []
  f.failCall = async (callId, output) => released.push([callId, output.error_code])
  f.sendFunctionOutput = async () => { throw new Error('tool output transport failure') }
  h.send({ type: Input.TEXT_MESSAGE, text: 'run a background task' })
  await until(() => f.inputs.length === 1)
  f.emit({ type: 'response.created', response: { id: 'failed-call' } })
  f.emit({ type: 'response.function_call_arguments.done', response_id: 'failed-call',
    call_id: 'failed-spawn', name: 'spawn_thinking', arguments: '{"objective":"task"}' })
  await until(() => released.length === 1)
  assert.deepEqual(released, [['failed-spawn', 'tool_failed']])
  f.emit({ type: 'response.done', response: { id: 'failed-call', status: 'completed' } })
  const task = h.manager.list({ active: true })[0]
  await until(() => h.runs.has(task.id))
  h.runs.get(task.id).resolve({ content: 'completed result' })
  await h.manager.wait(task.id)
})

test('failure to request a tool continuation releases task delivery', async t => {
  const h = harness(t)
  const f = await h.connect()
  f.ensureResponse = async () => { throw new Error('continuation transport failure') }
  h.send({ type: Input.TEXT_MESSAGE, text: 'run a background task' })
  await until(() => f.inputs.length === 1)
  f.emit({ type: 'response.created', response: { id: 'failed-follow-up' } })
  f.emit({ type: 'response.function_call_arguments.done', response_id: 'failed-follow-up',
    call_id: 'spawn', name: 'spawn_thinking', arguments: '{"objective":"task"}' })
  await until(() => f.outputs.length === 1)
  f.emit({ type: 'response.done', response: { id: 'failed-follow-up', status: 'completed' } })
  await until(() => h.events.some(e => e.type === 'error' && e.message === 'continuation transport failure'))
  const task = h.manager.list({ active: true })[0]
  await until(() => h.runs.has(task.id))
  h.runs.get(task.id).resolve({ content: 'completed result' })
  await h.manager.wait(task.id)
  await until(() => f.deliveries.some(d => d.origin === 'announcement'))
})

test('an older tool output failure cannot release a newer user turn', async t => {
  const h = harness(t)
  const f = await h.connect()
  let rejectOutput
  f.sendFunctionOutput = () => new Promise((_resolve, reject) => { rejectOutput = reject })
  h.send({ type: Input.TEXT_MESSAGE, text: 'run a background task' })
  await until(() => f.inputs.length === 1)
  f.emit({ type: 'response.created', response: { id: 'old-tool' } })
  f.emit({ type: 'response.function_call_arguments.done', response_id: 'old-tool',
    call_id: 'spawn', name: 'spawn_thinking', arguments: '{"objective":"task"}' })
  await until(() => rejectOutput)
  f.emit({ type: 'response.done', response: { id: 'old-tool', status: 'completed' } })
  h.send({ type: Input.TEXT_MESSAGE, text: 'another question' })
  await until(() => f.inputs.length === 2)
  rejectOutput(new Error('old tool output failed'))
  await until(() => h.events.some(e => e.type === 'error' && e.message === 'old tool output failed'))
  const task = h.manager.list({ active: true })[0]
  await until(() => h.runs.has(task.id))
  h.runs.get(task.id).resolve({ content: 'completed result' })
  await h.manager.wait(task.id)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(f.deliveries.length, 0)
  f.emit({ type: 'response.created', response: { id: 'new-reply' } })
  f.emit({ type: 'response.done', response: { id: 'new-reply', status: 'completed' } })
  await until(() => f.deliveries.some(d => d.origin === 'announcement'))
})

test('speech clears old audio and invalid speech does not leave task delivery blocked', async t => {
  const h = harness(t)
  const f = await h.connect()
  const task = h.request('work')
  await until(() => h.runs.has(task.id))
  h.send({ type: Input.TEXT_MESSAGE, text: 'hello' })
  await until(() => f.inputs.length === 1)
  f.emit({ type: 'response.created', response: { id: 'old-audio' } })
  f.emit({ type: 'response.audio.delta', response_id: 'old-audio', delta: 'AAA=', sampleRate: 24000 })
  f.emit({ type: 'response.done', response: { id: 'old-audio', status: 'completed' } })
  f.emit({ type: 'input_audio_buffer.speech_started', item_id: 'noise' })
  h.runs.get(task.id).resolve({ content: 'completed result' })
  await h.manager.wait(task.id)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(f.deliveries.length, 0, 'speech must still block delivery')
  f.emit({ type: 'input_audio_buffer.speech_stopped', item_id: 'noise', reason: 'turn_invalid' })
  await until(() => f.deliveries.some(d => d.origin === 'announcement'))
})

test('frontend runtime chats without backend, socket, handshake or provider network', async t => {
  const h = harness(t, { backend: false })
  const f = await h.connect()
  assert.equal(f.initialContext.frontend.backendConfigured, false)
  h.send({ type: Input.TEXT_MESSAGE, text: 'hello' })
  await until(() => f.inputs.length === 1)
  f.emit({ type: 'response.created', response: { id: 'reply' } })
  f.emit({ type: 'response.audio_transcript.done', response_id: 'reply', transcript: 'hello back' })
  f.emit({ type: 'response.done', response: { id: 'reply', status: 'completed' } })
  assert.ok(h.events.some(event => event.type === 'transcript.final' && event.content === 'hello back'))
  assert.deepEqual(h.done, [{ id: 'reply', status: 'completed' }])
  assert.equal(h.manager.list({}).length, 0)
})

test('Seed Realtime: transcripts leave speech playing; only a matching cancellation clears it', async t => {
  const h = harness(t, { backend: false })
  const session = await h.connect()
  const frontend = new RealtimeFrontend({
    provider: REALTIME_PROVIDERS['doubao-seed-realtime'],
    onEvent: event => session.emit(event),
  })
  t.after(() => frontend.close())
  session.modelCapabilities = frontend.modelCapabilities
  const receive = event => frontend.handleProviderEvent(event)
  const audio = response_id => receive({
    type: 'response.output_audio.delta', response_id, delta: Buffer.alloc(960).toString('base64'),
  })
  const clears = () => h.events.filter(e => e.type === 'playback.clear').length
  receive({ type: 'response.created', question_id: 'q1' })
  audio('r1')
  const first = h.events.findLast(e => e.type === 'audio.delta').responseId
  h.send({ type: Input.PLAYBACK_STARTED, responseId: first })
  const before = clears()
  h.send({ type: Input.TEXT_MESSAGE, text: 'unsupported' })
  assert.match(h.events.at(-1).message, /仅支持语音/)
  receive({ type: 'conversation.item.input_audio_transcription.started', item_id: 'u2' })
  receive({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'u2', delta: '接着' })
  receive({ type: 'input_audio_buffer.committed', item_id: 'u2' })
  receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u2', transcript: '接着讲' })
  assert.ok(h.events.some(e => e.type === 'transcript.final' && e.content === '接着讲'))
  audio('r1')
  assert.equal(h.events.filter(e => e.type === 'audio.delta' && e.responseId === first).length, 2)
  assert.equal(session.cancels, 0)
  assert.equal(clears(), before)
  receive({ type: 'response.canceled', question_id: 'q1' })
  audio('r1')
  receive({ type: 'response.done' })
  assert.equal(clears(), before + 1)
  assert.deepEqual(h.done, [{ id: first, status: 'cancelled' }])
  receive({ type: 'response.created', question_id: 'q2' })
  audio('r1')
  receive({ type: 'response.done', response_id: 'r1' })
  audio('r2')
  receive({ type: 'response.canceled', question_id: 'q1' })
  audio('r1')
  audio('r2')
  receive({ type: 'response.done' })
  assert.equal(clears(), before + 1)
  assert.equal(h.events.filter(e => e.type === 'audio.delta').length, 4)
  assert.equal(h.done.length, 2)
  assert.equal(h.done[1].status, 'completed')
  assert.notEqual(first, h.done[1].id)
})

for (const [alreadyPlaying, samePacket] of [[false, false], [true, true]]) {
  test(`Google Live interruption clears ${alreadyPlaying ? 'scheduled' : 'buffered'} audio`, async t => {
    const h = harness(t, { backend: false })
    const session = await h.connect()
    const scheduled = []
    const stopped = []
    const queue = createPcmPlaybackQueue({ remote: true, onFlush: items => scheduled.push(...items) })
    const frontend = new RealtimeFrontend({
      provider: REALTIME_PROVIDERS['google-live'],
      onEvent: event => session.emit(event),
    })
    t.after(() => frontend.close())
    let cursor = h.events.length
    const receive = content => {
      frontend.handleProviderEvent({ serverContent: content })
      for (const event of h.events.slice(cursor)) {
        if (event.type === 'audio.delta') {
          const samples = decodePcm(event.audio)
          queue.push({
            responseId: event.responseId,
            samples,
            sampleRate: event.sampleRate,
            duration: samples.length / event.sampleRate,
          })
        } else if (event.type === 'audio.done') {
          queue.finish()
        } else if (event.type === 'playback.clear') {
          queue.reset()
          stopped.push(...scheduled.splice(0))
        }
      }
      cursor = h.events.length
    }
    const data = Buffer.alloc(alreadyPlaying ? 24000 : 9600).toString('base64')
    const audio = { modelTurn: { parts: [{ inlineData: { data } }] } }
    receive(audio)
    const oldId = h.events.findLast(e => e.type === 'audio.delta').responseId
    assert.equal(scheduled.length, alreadyPlaying ? 1 : 0)
    if (alreadyPlaying) h.send({ type: Input.PLAYBACK_STARTED, responseId: oldId })
    const beforeInterrupt = h.events.length
    receive(samePacket ? { ...audio, interrupted: true, turnComplete: true } : { interrupted: true })
    assert.deepEqual(queue.responseIds(), [])
    assert.equal(scheduled.length, 0)
    assert.equal(stopped.length, alreadyPlaying ? 1 : 0)
    if (!samePacket) {
      assert.ok(frontend.activeResponses.has(oldId))
      receive({ interrupted: true, ...audio })
      receive({ turnComplete: true })
    }
    assert.deepEqual(h.done, [{ id: oldId, status: 'cancelled' }])
    assert.equal(frontend.activeResponses.size, 0)
    const interruptionEvents = h.events.slice(beforeInterrupt)
    assert.equal(interruptionEvents.filter(e => e.type === 'playback.clear').length, 1)
    assert.equal(interruptionEvents.some(e => ['audio.delta', 'audio.done'].includes(e.type)), false)
    assert.equal(session.cancels, 0)
    receive({ ...audio, turnComplete: true })
    assert.equal(scheduled.length, 1)
    assert.notEqual(scheduled[0].responseId, oldId)
  })
}

test('Google Live records split audio transcripts across interruption and consecutive turns', async t => {
  const h = harness(t, { backend: false })
  const session = await h.connect({}, {
    capabilitiesNegotiated: true, capabilities: ['input.audio', 'input.text'],
  })
  const frontend = new RealtimeFrontend({
    provider: REALTIME_PROVIDERS['google-live'],
    onEvent: event => session.emit(event),
  })
  t.after(() => frontend.close())
  const activity = type => frontend.handleProviderEvent({ voiceActivity: { type } })
  const receive = content => frontend.handleProviderEvent({ serverContent: content })
  activity('ACTIVITY_START')
  const first = receive({ inputTranscription: { text: '帮我' } })
  const second = receive({ inputTranscription: { text: '播放音乐' } })
  assert.equal(first.at(-1).item_id, second.at(-1).item_id)
  activity('ACTIVITY_END')
  receive({ outputTranscription: { text: '好的' } })
  activity('ACTIVITY_START')
  receive({ inputTranscription: { text: '换一首' } })
  receive({ interrupted: true })
  receive({ turnComplete: true })
  assert.deepEqual(h.events.filter(e => e.type === 'transcript.final').map(e => e.content), ['帮我播放音乐'])

  activity('ACTIVITY_END')
  receive({ outputTranscription: { text: '你好' } })
  receive({ outputTranscription: { text: '，世界', finished: true } })
  receive({ outputTranscription: { text: '，世界', finished: true } })
  receive({ turnComplete: true })
  const userTurns = h.events.filter(e => e.type === 'turn.started').map(e => e.turnId)
  assert.equal(userTurns.length, 2)
  assert.notEqual(userTurns[0], userTurns[1])
  assert.deepEqual(h.events.filter(e => e.type === 'transcript.delta' && e.role === 'user')
    .map(e => [e.content, e.turnId, e.replace]), [
    ['帮我', userTurns[0], true],
    ['帮我播放音乐', userTurns[0], true],
    ['换一首', userTurns[1], true],
  ])
  assert.deepEqual(h.events.filter(e => e.type === 'transcript.final')
    .map(e => [e.role, e.content, e.turnId]), [
    ['user', '帮我播放音乐', userTurns[0]],
    ['user', '换一首', userTurns[1]],
    ['assistant', '你好，世界', userTurns[1]],
  ])
  assert.equal(session.cancels, 0)
  const history = h.conversationSync.frontendContext(h)
  assert.equal(history.filter(e => e.content === '换一首').length, 1)
  assert.equal(history.filter(e => e.content === '你好，世界').length, 1)
})

for (const withVoiceActivity of [false, true]) {
  test(`Google Live retains late input transcription (voice activity: ${withVoiceActivity})`, async t => {
    const h = harness(t, { backend: false })
    const session = await h.connect()
    const frontend = new RealtimeFrontend({
      provider: REALTIME_PROVIDERS['google-live'],
      onEvent: event => session.emit(event),
    })
    t.after(() => frontend.close())
    const activity = type => frontend.handleProviderEvent({ voiceActivity: { type } })
    const receive = content => frontend.handleProviderEvent({ serverContent: content })
    if (withVoiceActivity) activity('ACTIVITY_START')
    receive({ inputTranscription: { text: 'hello', finished: false } })
    if (withVoiceActivity) activity('ACTIVITY_END')
    receive({ outputTranscription: { text: 'hi' }, turnComplete: true })
    const turnId = h.events.find(e => e.type === 'turn.started').turnId
    assert.equal(h.events.find(e => e.type === 'response.started').turnId, turnId)
    assert.equal(h.events.some(e => e.type === 'transcript.final' && e.role === 'user'), false)
    receive({ inputTranscription: { text: ' again', finished: true } })
    receive({ inputTranscription: { text: ' again', finished: true } })
    assert.deepEqual(h.events.filter(e => e.type === 'transcript.final' && e.role === 'user')
      .map(e => [e.content, e.turnId]), [['hello again', turnId]])
    assert.equal(h.conversationSync.frontendContext(h)
      .filter(e => e.role === 'user' && e.content === 'hello again').length, 1)
  })
}

test('DashScope early transcript cannot bind the next voice response to the previous turn', async t => {
  const h = harness(t, { backend: false })
  const session = await h.connect()
  const { audioProvider, realtimeModel } = config
  config.audioProvider = 'dashscope'
  config.realtimeModel = DASHSCOPE_AUDIO_30_REALTIME_MODEL
  t.after(() => Object.assign(config, { audioProvider, realtimeModel }))
  const frontend = new RealtimeFrontend({
    provider: REALTIME_PROVIDERS.dashscope,
    onEvent: session.emit,
  })
  const receive = event => frontend.handleProviderEvent(event)
  t.mock.timers.enable({ apis: ['setTimeout'] })

  receive({ type: 'input_audio_buffer.speech_started', item_id: 'previous-input' })
  receive({ type: 'input_audio_buffer.speech_stopped', item_id: 'previous-input' })
  receive({ type: 'response.created', response: { id: 'previous-response' } })
  receive({ type: 'response.done', response: { id: 'previous-response', status: 'completed' } })
  const previousTurn = h.events.findLast(event => event.type === 'turn.started').turnId

  const responseId = 'next-response'
  receive({ type: 'input_audio_buffer.speech_started', item_id: 'next-input' })
  const nextTurn = h.events.findLast(event => event.type === 'turn.started').turnId
  assert.notEqual(nextTurn, previousTurn)
  receive({ type: 'response.audio_transcript.delta', response_id: responseId, delta: "'re" })
  receive({ type: 'input_audio_buffer.speech_stopped', item_id: 'next-input' })
  receive({ type: 'input_audio_buffer.committed', item_id: 'next-input' })
  receive({ type: 'response.created', response: { id: responseId } })
  receive({ type: 'response.audio_transcript.delta', response_id: responseId, delta: 'You' })
  receive({ type: 'response.audio_transcript.delta', response_id: responseId, delta: "'re" })
  receive({ type: 'response.audio.delta', response_id: responseId, delta: 'AA==' })
  t.mock.timers.tick(12_000)

  assert.deepEqual({
    started: h.events.filter(event => event.type === 'response.started' && event.responseId === responseId)
      .map(event => event.turnId),
    audio: h.events.filter(event => event.type === 'audio.delta' && event.responseId === responseId)
      .map(event => event.turnId),
    timedOut: h.events.some(event => event.type === 'error' && /没有开始回复/.test(event.message)),
  }, { started: [nextTurn], audio: [nextTurn], timedOut: false })
})

test('DashScope late final transcript keeps its completed turn without reopening the response slot', async t => {
  const h = harness(t, { backend: false })
  const session = await h.connect({}, {
    capabilitiesNegotiated: true, capabilities: ['input.audio', 'input.text'],
  })
  const { audioProvider, realtimeModel } = config
  config.audioProvider = 'dashscope'
  config.realtimeModel = DASHSCOPE_AUDIO_30_REALTIME_MODEL
  t.after(() => Object.assign(config, { audioProvider, realtimeModel }))
  const frontend = new RealtimeFrontend({
    provider: REALTIME_PROVIDERS.dashscope,
    onEvent: session.emit,
  })
  t.after(() => frontend.close())
  const receive = event => frontend.handleProviderEvent(event)

  receive({ type: 'input_audio_buffer.speech_started', item_id: 'first-input' })
  receive({ type: 'input_audio_buffer.speech_stopped', item_id: 'first-input' })
  receive({ type: 'response.created', response: { id: 'first-response' } })
  receive({ type: 'response.audio.delta', response_id: 'first-response', delta: 'AA==' })
  receive({ type: 'response.done', response: { id: 'first-response', status: 'completed' } })
  const firstTurn = h.events.findLast(event => event.type === 'turn.started').turnId
  assert.equal(frontend.activeResponses.size, 0)

  receive({ type: 'input_audio_buffer.speech_started', item_id: 'next-input' })
  receive({ type: 'input_audio_buffer.speech_stopped', item_id: 'next-input' })
  const nextTurn = h.events.findLast(event => event.type === 'turn.started').turnId
  assert.notEqual(nextTurn, firstTurn)
  frontend.responseSlot.occupy()
  const startedBeforeFinal = h.events.filter(event => event.type === 'response.started').length
  receive({
    type: 'response.audio_transcript.done', response_id: 'first-response', transcript: 'first answer',
  })

  const final = h.events.findLast(event => event.type === 'transcript.final' && event.role === 'assistant')
  assert.equal(final?.content, 'first answer')
  assert.equal(final.turnId, firstTurn)
  assert.equal(h.events.filter(event => event.type === 'response.started').length, startedBeforeFinal)
  assert.equal(frontend.activeResponses.size, 0, 'a final transcript must not resurrect the completed response')
  assert.equal(frontend.responseSlot.phase, 'pending', 'the next response still owns the pending slot')
  assert.ok(h.conversationSync.frontendContext(h)
    .some(message => message.role === 'assistant' && message.content === 'first answer' && message.turnId === firstTurn))
  assert.deepEqual(h.done, [{ id: 'first-response', status: 'completed' }])

  receive({ type: 'response.created', response: { id: 'next-response' } })
  assert.equal(frontend.responseSlot.phase, 'idle')
  assert.deepEqual([...frontend.activeResponses], ['next-response'])
  receive({ type: 'response.done', response: { id: 'next-response', status: 'completed' } })
})

for (const hadAudio of [false, true]) {
  test(`DashScope final text cannot recreate a cleaned response context (had audio: ${hadAudio})`, async t => {
    const h = harness(t, { backend: false })
    const session = await h.connect({}, {
      capabilitiesNegotiated: true, capabilities: ['input.audio', 'input.text'],
    })
    const { audioProvider, realtimeModel } = config
    config.audioProvider = 'dashscope'
    config.realtimeModel = DASHSCOPE_AUDIO_30_REALTIME_MODEL
    t.after(() => Object.assign(config, { audioProvider, realtimeModel }))
    const frontend = new RealtimeFrontend({
      provider: REALTIME_PROVIDERS.dashscope,
      onEvent: session.emit,
    })
    t.after(() => frontend.close())
    const receive = event => frontend.handleProviderEvent(event)
    t.mock.timers.enable({ apis: ['setTimeout'] })

    receive({ type: 'input_audio_buffer.speech_started', item_id: 'old-input' })
    receive({ type: 'input_audio_buffer.speech_stopped', item_id: 'old-input' })
    receive({ type: 'response.created', response: { id: 'old-response' } })
    if (hadAudio) receive({ type: 'response.audio.delta', response_id: 'old-response', delta: 'AA==' })
    receive({ type: 'response.done', response: { id: 'old-response', status: 'completed' } })
    // Silent replies are cleaned immediately; receipt-less audio retains its
    // original turn for final text only until the context cleanup deadline.
    if (hadAudio) t.mock.timers.tick(30_000)

    receive({ type: 'input_audio_buffer.speech_started', item_id: 'new-input' })
    receive({ type: 'input_audio_buffer.speech_stopped', item_id: 'new-input' })
    receive({ type: 'response.created', response: { id: 'new-response' } })
    const eventsBeforeFinal = h.events.length
    const delivered = receive({
      type: 'response.audio_transcript.done', response_id: 'old-response', transcript: 'too late',
    })

    assert.equal(delivered.length, 1, 'the provider forwards the late final for the Gateway to correlate')
    assert.equal(h.events.length, eventsBeforeFinal, 'an expired response must not emit new turn or transcript events')
    assert.deepEqual([...frontend.activeResponses], ['new-response'])
    assert.equal(h.conversationSync.frontendContext(h).some(message => message.content === 'too late'), false)
    receive({ type: 'response.done', response: { id: 'new-response', status: 'completed' } })
  })
}

test('spawn receipt is asynchronous; ongoing work does not prevent further chat, interruption or close', async t => {
  const h = harness(t)
  const f = await h.connect()
  h.send({ type: Input.TEXT_MESSAGE, text: 'read memory' })
  await until(() => f.inputs.length === 1)
  f.emit({ type: 'response.created', response: { id: 'spawn-response' } })
  f.emit({ type: 'response.function_call_arguments.done', response_id: 'spawn-response',
    call_id: 'spawn-call', name: 'spawn_thinking', arguments: '{"objective":"read memory"}' })
  await until(() => f.outputs.length === 1)
  const receipt = f.outputs[0].result
  assert.equal(receipt.status, 'accepted')
  assert.match(receipt.task_id, /^task_\d+$/u)
  await until(() => h.runs.has(receipt.task_id))
  f.emit({ type: 'response.done', response: { id: 'spawn-response', status: 'completed' } })
  h.send({ type: Input.TEXT_MESSAGE, text: 'how are you?' })
  await until(() => f.inputs.length === 2)
  h.send({ type: Input.INTERRUPT })
  h.runtime.close()
  assert.equal(h.manager.get(receipt.task_id).status, 'running')
  assert.equal(h.runs.get(receipt.task_id).signal.aborted, false)
  const sent = h.events.length
  f.emit({ type: 'response.function_call_arguments.done', call_id: 'late', name: 'spawn_thinking', arguments: '{"objective":"late"}' })
  h.runs.get(receipt.task_id).resolve({ content: '24 GB' })
  await h.manager.wait(receipt.task_id)
  await tick()
  assert.equal(h.manager.list({}).length, 1, 'late provider events cannot create work after close')
  assert.equal(h.manager.get(receipt.task_id).notificationStatus, 'pending')
  assert.equal(h.events.length, sent)
})

test('microphone mute and host suspension do not close the model or cancel work', async t => {
  const h = harness(t)
  const f = await h.connect()
  const task = h.request('work')
  await until(() => h.runs.has(task.id))
  h.send({ type: Input.AUDIO_APPEND, audio: 'first' })
  h.send({ type: Input.INPUT_MUTE })
  h.send({ type: Input.AUDIO_APPEND, audio: 'muted' })
  h.send({ type: Input.INPUT_UNMUTE })
  h.runtime.applyInputSuspension({ suspended: true, owner: 'recorder' })
  h.send({ type: Input.AUDIO_APPEND, audio: 'suspended' })
  h.runtime.applyInputSuspension({ suspended: false })
  h.send({ type: Input.AUDIO_APPEND, audio: 'resumed' })
  assert.deepEqual(f.audio, ['first', 'resumed'])
  assert.deepEqual(f.mutes, [false, true, false, true, false])
  assert.equal(f.ready, true)
  assert.equal(h.manager.get(task.id).status, 'running')
  h.operations.cancel(task.id, { ownerId: h.ownerId })
  await h.manager.wait(task.id)
  assert.equal(h.manager.get(task.id).status, 'cancelled', 'only explicit Task cancellation stops work')
})

test('image buffering does not infer client state; only explicit environment events update context', async t => {
  const h = harness(t)
  const f = await h.connect({ inputEnabled: false })
  const frame = { type: Input.IMAGE_APPEND, image: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64') }
  h.send({ type: Input.IMAGE_APPEND, image: 'invalid-frame' })
  await tick()
  assert.equal(f.deliveries.length, 0, 'invalid frames must not announce active vision')
  h.send(frame)
  await tick()
  assert.equal(f.images.length, 1)
  assert.equal(f.audio.length, 0)
  assert.equal(f.deliveries.length, 0, 'a frame is not an environment state event')
  const router = new GatewayEventRouter()
  const publish = async state => {
    const result = await router.publish({
      event_id: `visual-${state}`, text: state === 'active' ? '已开启实时视觉输入' : '已停止实时视觉输入，当前无法看到新的画面',
    })
    h.runtime.handleClientDelivery(result)
    await tick()
  }
  await publish('active')
  assert.match(f.deliveries[0].text, /已开启实时视觉输入/)
  h.send({ type: Input.INPUT_MUTE })
  await tick()
  assert.equal(f.deliveries.length, 1, 'muting audio must not stop vision')
  h.send({ type: Input.IMAGE_CLEAR })
  h.send({ type: Input.IMAGE_CLEAR })
  await tick()
  assert.equal(f.deliveries.length, 1, 'clearing a buffer must not report camera shutdown')
  await publish('inactive')
  assert.equal(f.deliveries.length, 2)
  assert.match(f.deliveries[1].text, /已停止实时视觉输入/)
  assert.ok(f.deliveries.every(value => value.settings.route === 'context'))
  assert.equal(f.cancels, 0)
  h.send(frame)
  await tick()
  assert.equal(f.images.length, 2)
  assert.equal(f.deliveries.length, 2, 'new frames do not substitute for explicit state changes')
  h.runtime.applyInputSuspension({ suspended: true, owner: 'test' })
  h.send(frame)
  await tick()
  assert.equal(f.images.length, 2, 'host suspension still gates camera frames')
  assert.equal(f.deliveries.length, 2)
})

test('a tool continuation ending without a response releases the permission announcement window', async t => {
  const h = harness(t)
  const f = await h.connect()
  f.emit({ type: 'input_audio_buffer.speech_started', item_id: 'input-pending' })
  f.emit({ type: 'input_audio_buffer.speech_stopped', item_id: 'input-pending' })
  const turnId = h.events.findLast(event => event.type === 'turn.started').turnId
  const task = h.request('read file')
  await until(() => h.runs.has(task.id))
  h.runs.get(task.id).onEvent({ type: 'backend.permission.requested', permission: {
    id: 'auth-pending', status: 'pending', summary: 'read a file',
  } })
  await tick()
  assert.equal(f.deliveries.some(delivery => delivery.origin === 'permission'), false)
  f.settle({ origin: 'agent', context: { turnId }, outcome: { timedOut: true, phase: 'start' } })
  await until(() => f.deliveries.some(delivery => delivery.origin === 'permission'))
})

test('permission delivery and resolution keep the initial tool set even on input-busy retry', async t => {
  const h = harness(t)
  const f = await h.connect()
  assert.ok(frontendTools(f.initialContext).some(tool => tool.function.name === 'respond_permission'))
  const initialUpdates = f.updates.length
  const task = h.request('read file')
  await until(() => h.runs.has(task.id))
  h.runs.get(task.id).onEvent({ type: 'backend.permission.requested', permission: {
    id: 'auth_1', status: 'pending', summary: 'read a file',
  } })
  await until(() => f.deliveries.some(delivery => delivery.origin === 'permission'))
  const permissionDelivery = f.deliveries.find(delivery => delivery.origin === 'permission')
  assert.equal(permissionDelivery.text, [
    '<permission_request>',
    'permission_id=auth_1',
    `task_id=${task.id}`,
    'recipient=customer; state=waiting_for_customer; nothing_is_completed_by_this_request',
    'kind=authorization',
    'operation=read a file',
    'allowed_decisions=task,always,reject',
    '</permission_request>',
  ].join('\n'))
  assert.equal(permissionDelivery.settings.instructions, permissionResponseInstructions)
  assert.equal(permissionDelivery.settings.contextTiming, 'immediate')
  assert.equal(f.updates.length, initialUpdates)
  assert.doesNotThrow(() => f.emit({ type: 'error', __voiceOrigin: 'permission', error: { message: 'input busy' } }))
  assert.equal(h.manager.get(task.id).authorization.status, 'pending')
  assert.ok(!h.events.some(event => event.type === 'error'))
  h.runs.get(task.id).onEvent({ type: 'backend.permission.resolved', permission: { id: 'auth_1', status: 'approved' } })
  assert.equal(h.manager.get(task.id).authorization, null)
  assert.equal(f.updates.length, initialUpdates)
})

// A real frontend on a fake socket, so shouldCreate is checked as in production.
function wiredFrontend(t) {
  const sent = []
  const frontend = new RealtimeFrontend({ provider: REALTIME_PROVIDERS.dashscope, onDiagnostic() {} })
  frontend.ready = true
  frontend.ws = { readyState: 1, send: raw => sent.push(JSON.parse(raw)) }
  t.after(() => frontend.resetResponses())
  return { frontend, creates: () => sent.filter(event => event.type === 'response.create').length }
}

// The user answers a pending permission by voice; returns the runtime's
// fallback request once it fires.
async function spokenPermissionAnswer(t) {
  const h = harness(t)
  const f = await h.connect()
  const requested = []
  f.ensureResponse = async (context, options) => { requested.push({ context, options }) }
  const task = h.request('write a file')
  await until(() => h.runs.has(task.id))
  h.runs.get(task.id).onEvent({ type: 'backend.permission.requested', permission: {
    id: 'auth_spoken', status: 'pending', summary: 'write a file',
  } })
  await until(() => f.deliveries.some(delivery => delivery.origin === 'permission'))
  f.emit({ type: 'input_audio_buffer.speech_started', item_id: 'answer' })
  f.emit({ type: 'input_audio_buffer.speech_stopped', item_id: 'answer' })
  f.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'answer', transcript: '同意' })
  await until(() => requested.length === 1)
  return { h, f, task, request: requested[0] }
}

test('a spoken permission answer without an automatic reply sends one response.create', async t => {
  const { h, task, request } = await spokenPermissionAnswer(t)
  const wired = wiredFrontend(t)
  wired.frontend.ensureResponse(request.context, request.options).catch(() => {})
  await until(() => wired.creates() > 0)
  await tick()
  assert.equal(wired.creates(), 1)
  assert.equal(h.manager.get(task.id).authorization.status, 'pending')
})

test('an automatic reply that starts before the fallback is sent takes over its turn', async t => {
  const { f, request } = await spokenPermissionAnswer(t)
  f.emit({ type: 'response.created', response: { id: 'automatic' } })
  const wired = wiredFrontend(t)
  assert.equal((await wired.frontend.ensureResponse(request.context, request.options)).skipped, true)
  assert.equal(wired.creates(), 0)
})

test('the pending-permission gate decides once and skips a stale or refused request', async t => {
  const gate = state => permissionResponseGate({
    isCandidate: () => state.candidate,
    hasPendingPermission: () => state.pending,
    claim: () => { state.candidate = false; state.claims += 1 },
  })
  // Still pending at the pre-send re-check: one request goes out and stays
  // wanted once the backend has settled the permission.
  const open = { candidate: true, pending: true, claims: 0 }
  const a = wiredFrontend(t)
  const shouldCreate = gate(open)
  a.frontend.ensureResponse({ turnId: 'turn-1' }, { shouldCreate }).catch(() => {})
  await until(() => a.creates() === 1)
  assert.equal(open.claims, 1)
  open.pending = false
  assert.equal(shouldCreate(), true)
  // Settled while the frontend waited for an active response: nothing is sent
  // and the turn is never claimed.
  const settled = { candidate: true, pending: true, claims: 0 }
  const b = wiredFrontend(t)
  b.frontend.handleLifecycle({ type: 'response.created', response: { id: 'busy' } })
  const skipped = b.frontend.ensureResponse({ turnId: 'turn-1' }, { shouldCreate: gate(settled) })
  await tick()
  settled.pending = false
  b.frontend.handleLifecycle({ type: 'response.done', response: { id: 'busy', status: 'completed' } })
  assert.equal((await skipped).skipped, true)
  assert.equal(b.creates(), 0)
  assert.equal(settled.claims, 0)
  // Refused as busy because the model answered on its own: once that reply has
  // settled the permission, the retry is dropped instead of asking again.
  const raced = { candidate: true, pending: true, claims: 0 }
  const c = wiredFrontend(t)
  const retried = c.frontend.ensureResponse({ turnId: 'turn-1' }, { shouldCreate: gate(raced) })
  await until(() => c.creates() === 1)
  c.frontend.handleLifecycle({ type: 'response.created', response: { id: 'auto-1' } })
  c.frontend.handleLifecycle({ type: 'error', error: { type: 'invalid_request_error', message: 'Conversation already has an active response' } })
  raced.pending = false
  c.frontend.handleLifecycle({ type: 'response.done', response: { id: 'auto-1', status: 'completed' } })
  // A second request would wait for its own response.created; fail fast instead.
  const outcome = await Promise.race([retried, new Promise(resolve => setTimeout(resolve, 500, 'resent'))])
  assert.equal(outcome.skipped, true)
  assert.equal(c.creates(), 1)
})

// A task whose backend accepts decisions, with helpers for its requests and the model's calls.
async function answerableTask(t, { fullDuplex = true } = {}) {
  const h = harness(t, { respondAuthorization: async () => {}, respondInput: async () => {} })
  const f = await h.connect()
  if (fullDuplex) f.capabilities = { concurrentVoicePlayback: true }
  const requested = []
  f.ensureResponse = async (...args) => { requested.push(args) }
  const task = h.request('write a file')
  await until(() => h.runs.has(task.id))
  const backend = h.runs.get(task.id)
  const call = async (response, name, args) => {
    f.emit({ type: 'response.created', response: { id: response } })
    f.emit({ type: 'response.function_call_arguments.done', response_id: response,
      call_id: `call-${response}`, name, arguments: JSON.stringify(args) })
    await until(() => f.outputs.some(output => output.callId === `call-${response}`))
    return f.outputs.find(output => output.callId === `call-${response}`).result
  }
  const asked = origin => until(() => f.deliveries.some(delivery => delivery.origin === origin))
  // Each request kind: raise it, or let the model answer it with the user's answer, if any.
  const permission = {
    raise: () => backend.onEvent({ type: 'backend.permission.requested',
      permission: { id: 'auth_late', status: 'pending', summary: 'write a file' } }),
    ask: () => { permission.raise(); return asked('permission') },
    answer: (response, decision) => call(response, 'respond_permission', { decision }),
  }
  const input = {
    raise: () => backend.onEvent({ type: 'backend.input.requested', input: { id: 'ask-file', prompt: '写到哪个文件？' } }),
    ask: () => { input.raise(); return asked('backend-input') },
    answer: (response, userAnswer = '说说今天几号') => call(response, 'update_agent_task', { task_id: task.id, instruction: userAnswer }),
    userAnswer: '写到 a.txt', refused: 'input_not_answered', accepted: 'accepted',
  }
  const reply = id => {
    f.emit({ type: 'response.created', response: { id } })
    f.emit({ type: 'response.done', response: { id, status: 'completed' } })
  }
  return { h, f, task, requested, asked, permission, input, reply }
}

for (const fullDuplex of [true, false]) {
  test(`the model can answer a permission without ASR or a user turn (full duplex: ${fullDuplex})`, async t => {
    const { permission } = await answerableTask(t, { fullDuplex })
    await permission.ask()
    const receipt = await permission.answer('approval', 'task')
    assert.equal(receipt.status, 'submitted')
    assert.equal(receipt.permission_id, 'auth_late')
  })

  test(`only structured questions require a later turn on full-duplex frontends (full duplex: ${fullDuplex})`, async t => {
    const { h, f, reply, input } = await answerableTask(t, { fullDuplex })
    speak(f, 'talk-on', '顺便说说今天几号')
    reply('reply')
    await input.ask()
    assert.match(f.deliveries.find(delivery => delivery.origin === 'backend-input')?.settings.instructions, /update_agent_task/u)
    const early = await input.answer('early')
    if (!fullDuplex) {
      assert.equal(early.status, input.accepted)
      return
    }
    assert.equal(early.error_code, input.refused)
    h.send({ type: Input.INTERRUPT })
    assert.equal((await input.answer('after-stop')).error_code, input.refused)
    speak(f, 'answer', input.userAnswer)
    assert.equal((await input.answer('later', input.userAnswer)).status, input.accepted)
  })
}

test('a full-duplex permission does not require a turn after the prompt', async t => {
  const { f, reply, permission } = await answerableTask(t)
  speak(f, 'question', '帮我写个文件')
  reply('reply')
  await permission.ask()
  assert.equal((await permission.answer('answer', 'reject')).status, 'submitted')
})

test('only a turn begun after the Gateway asks can answer a structured question', async t => {
  const { f, reply, asked, input } = await answerableTask(t)
  // The user speaks again before the Gateway asks the backend question.
  speak(f, 'question', '帮我写个文件')
  input.raise()
  speak(f, 'meanwhile', '顺便说说今天几号')
  assert.equal((await input.answer('input')).error_code, 'input_not_answered')
  assert.equal(f.deliveries.length, 0, 'the Gateway has not asked yet')
  reply('reply')
  await asked('backend-input')
  assert.equal((await input.answer('early')).error_code, 'input_not_answered')
  speak(f, 'answer', input.userAnswer)
  assert.equal((await input.answer('later', input.userAnswer)).status, 'accepted')
})

test('a turn begun while the question waits to be sent cannot answer it', async t => {
  const { f, asked, input } = await answerableTask(t)
  // The question is queued behind earlier output; the user talks on meanwhile.
  const inject = f.injectDelivery.bind(f)
  let send
  f.injectDelivery = (...args) => new Promise(resolve => { send = () => resolve(inject(...args)) })
  input.raise()
  await until(() => send)
  speak(f, 'meanwhile', '顺便说说今天几号')
  send()
  await asked('backend-input')
  assert.equal((await input.answer('early')).error_code, 'input_not_answered')
  speak(f, 'answer', input.userAnswer)
  assert.equal((await input.answer('later', input.userAnswer)).status, 'accepted')
})

test('a question that did not go out leaves no turn able to answer it', async t => {
  const { f, input } = await answerableTask(t)
  let attempts = 0
  f.injectDelivery = async () => { attempts += 1; return { completed: false } }
  input.raise()
  await until(() => attempts)
  speak(f, 'unasked', input.userAnswer)
  assert.equal((await input.answer('early', input.userAnswer)).error_code, 'input_not_answered')
})

test('a spoken answer to a permission raised mid-utterance still gets the fallback response request on other frontends', async t => {
  const { h, f, task, requested, permission } = await answerableTask(t, { fullDuplex: false })
  f.emit({ type: 'input_audio_buffer.speech_started', item_id: 'answer' })
  permission.raise()
  await until(() => h.manager.get(task.id).authorization?.status === 'pending')
  f.emit({ type: 'input_audio_buffer.speech_stopped', item_id: 'answer' })
  f.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'answer', transcript: '同意' })
  await until(() => requested.length === 1)
})

test('on a full-duplex frontend only an answer begun after a permission request gets the fallback response request', async t => {
  const { f, requested, asked, permission } = await answerableTask(t)
  // The backend asks while the user is still speaking about something else.
  f.emit({ type: 'input_audio_buffer.speech_started', item_id: 'talk-on' })
  permission.raise()
  f.emit({ type: 'input_audio_buffer.speech_stopped', item_id: 'talk-on' })
  f.emit({ type: 'response.created', response: { id: 'say-0' }, __voicePlayback: true })
  f.emit({ type: 'response.done', response: { id: 'say-0', status: 'completed' }, __voicePlayback: true })
  await asked('permission')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  f.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'talk-on', transcript: '顺便说说今天几号' })
  t.mock.timers.tick(5_000)
  assert.equal(requested.length, 0)
  t.mock.timers.reset()
  // The user answers; the voice layer acknowledges on its own stream and never delegates.
  speak(f, 'answer')
  f.emit({ type: 'response.created', response: { id: 'say-1' }, __voicePlayback: true })
  f.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'answer', transcript: '同意' })
  await until(() => requested.length === 1)
  const { shouldCreate } = requested[0][1]
  assert.equal(shouldCreate(), true, 'claims the turn')
  assert.equal(shouldCreate(), true, 'still wanted when the frontend re-checks before sending')
})

test('a transport reconnect restores an unresolved permission without restarting backend work', async t => {
  const h = harness(t)
  const f = await h.connect()
  const task = h.request('read memory')
  await until(() => h.runs.has(task.id))
  h.runs.get(task.id).onEvent({ type: 'backend.permission.requested', permission: {
    id: 'auth-reconnect', status: 'pending', summary: 'read memory',
  } })
  await until(() => f.deliveries.some(delivery => delivery.origin === 'permission'))
  const old = f.deliveries.find(delivery => delivery.origin === 'permission')
  f.disconnect()
  assert.equal(old.settings.shouldRespond(), false)
  await until(() => h.frontends.length === 2 && h.frontends[1].deliveries.some(delivery => delivery.origin === 'permission'))
  assert.ok(h.frontends[1].initialContext.frontend.capabilities.includes('permission.respond'))
  assert.equal(h.manager.get(task.id).authorization.status, 'pending')
  assert.equal(h.runs.size, 1)
})

test('deactivation receives only holder metadata and stops frontend activity, not backend work', async t => {
  const h = harness(t)
  const f = await h.connect()
  const task = h.request('keep working')
  await until(() => h.runs.has(task.id))
  const holder = { type: 'mobile', instanceId: 'replacement' }
  h.runtime.deactivate(holder)
  assert.equal(f.ready, false)
  assert.equal(h.runtime.status().state, 'disconnected')
  assert.deepEqual(h.events.find(event => event.type === 'voice.deactivated').holder, holder)
  h.send({ type: Input.AUDIO_APPEND, audio: 'inactive' })
  assert.deepEqual(f.audio, [])
  assert.equal(h.runs.get(task.id).signal.aborted, false)
  h.runtime.close()
  assert.equal(h.manager.get(task.id).status, 'running')
})

test('runtime-owned context/profile/voice updates stay isolated across connections', async t => {
  const h = harness(t), other = harness(t)
  const f = await h.connect(), otherFrontend = await other.connect()
  h.runtime.setAssistantProfile('brief answers')
  assert.equal(f.updates.at(-1).context.assistantProfile, 'brief answers')
  assert.equal(otherFrontend.updates.length, 0)
  for (const listener of h.memoryListeners) listener({ ownerId: h.ownerId, sessionId: 'other', source: 'client' })
  assert.equal(f.updates.at(-1).settings.refreshSession, true)
  const voice = h.runtime.updateOutputVoice('new-voice')
  assert.equal(voice.reconnecting, true)
  await until(() => h.frontends.length === 2 && h.runtime.status().state === 'connected')
  assert.equal(h.frontends[1].sessionOptions.voice, 'new-voice')
  assert.equal(h.frontends[1].initialContext.assistantProfile, 'brief answers')
  assert.equal(other.frontends.length, 1)
  h.runtime.close()
  h.runtime.close()
  assert.equal(h.memoryListeners.size, 0)
  assert.equal(h.observations.filter(event => event.closed).length, 1)
  assert.equal(otherFrontend.ready, true)
})

test('client sleep actions retain the model session and wake without rebuilding it', async t => {
  const h = harness(t)
  const f = await h.connect()
  h.send({ type: Input.CONNECT, inputEnabled: true, outputEnabled: true }, {
    descriptor: { type: 'desktop', instanceId: 'desktop' },
    capabilities: [clientActionCapabilities()[ClientActionName.ENTER_SLEEP]],
  })
  await tick()
  h.send({ type: Input.SLEEP })
  await until(() => h.events.some(event => event.type === 'client.action.request'))
  const action = h.events.find(event => event.type === 'client.action.request')
  assert.equal(h.runtime.receiveActionResult({ type: 'client.action.result', event_id: 'sleep-done',
    request_event_id: action.event_id, name: action.name, status: 'completed', output: {} }), true)
  await until(() => h.runtime.status().state === 'sleeping')
  assert.equal(f.ready, true)
  h.send({ type: Input.AUDIO_APPEND, audio: 'asleep' })
  assert.equal(f.audio.length, 0)
  h.send({ type: Input.WAKE })
  assert.equal(h.runtime.status().state, 'connected')
  assert.equal(h.frontends.length, 1)
  assert.deepEqual(f.mutes, [false], 'non-opted-in providers retain their existing sleep protocol')
})

test('opted-in sleep mutes the cloud once and tolerates either wake event ordering', async t => {
  for (const inputFirst of [true, false]) {
    const h = harness(t)
    h.provider.capabilities.inputMuteOnSleep = true
    const f = await h.connect()
    h.runtime.updateClientPresence('sleeping')
    h.runtime.updateClientPresence('sleeping')
    assert.deepEqual(f.mutes, [false, true])
    h.send({ type: Input.AUDIO_APPEND, audio: 'asleep' })
    assert.deepEqual(f.audio, [])
    assert.equal(f.ready, true)
    if (inputFirst) h.send({ type: Input.INPUT_UNMUTE })
    else h.runtime.updateClientPresence('active')
    assert.deepEqual(f.mutes, [false, true], 'one input gate is still closed')
    if (inputFirst) h.runtime.updateClientPresence('active')
    else h.send({ type: Input.INPUT_UNMUTE })
    assert.deepEqual(f.mutes, [false, true, false])
    h.send({ type: Input.AUDIO_APPEND, audio: 'awake' })
    assert.deepEqual(f.audio, ['awake'])
    assert.equal(h.frontends.length, 1)
  }
})

test('opted-in sleep action mutes before the client confirms hiding', async t => {
  const h = harness(t)
  h.provider.capabilities.inputMuteOnSleep = true
  const f = await h.connect({}, {
    capabilities: [clientActionCapabilities()[ClientActionName.ENTER_SLEEP]],
  })
  h.send({ type: Input.SLEEP })
  await until(() => h.events.some(event => event.type === 'client.action.request'))
  assert.deepEqual(f.mutes, [false, true])
  const action = h.events.find(event => event.type === 'client.action.request')
  h.runtime.receiveActionResult({type: 'client.action.result', event_id: 'sleep-confirmed',
    request_event_id: action.event_id, name: action.name, status: 'completed', output: {}})
  await until(() => h.runtime.status().state === 'sleeping')
  assert.deepEqual(f.mutes, [false, true])
  assert.equal(f.ready, true)
})

test('opted-in wake does not override manual mute or an active input suspension', async t => {
  const h = harness(t)
  h.provider.capabilities.inputMuteOnSleep = true
  const f = await h.connect()
  h.send({ type: Input.INPUT_MUTE })
  h.runtime.updateClientPresence('sleeping')
  h.runtime.updateClientPresence('active')
  assert.deepEqual(f.mutes, [false, true])
  h.runtime.applyInputSuspension({suspended: true, owner: 'recorder'})
  h.send({ type: Input.INPUT_UNMUTE })
  assert.deepEqual(f.mutes, [false, true])
  h.runtime.updateClientPresence('sleeping')
  h.send({ type: Input.INPUT_UNMUTE })
  h.runtime.applyInputSuspension({suspended: false})
  assert.deepEqual(f.mutes, [false, true], 'ending suspension must not bypass sleep')
  h.runtime.updateClientPresence('active')
  assert.deepEqual(f.mutes, [false, true, false])
})

test('opted-in sleeping reconnect restores mute without opening the microphone', async t => {
  const h = harness(t)
  h.provider.capabilities.inputMuteOnSleep = true
  const f = await h.connect()
  h.runtime.updateClientPresence('sleeping')
  f.disconnect()
  await until(() => h.frontends.length === 2 && h.frontends[1].ready)
  const restored = h.frontends[1]
  assert.equal(h.runtime.status().state, 'sleeping')
  assert.deepEqual(restored.mutes, [true])
  h.send({type: Input.AUDIO_APPEND, audio: 'asleep'})
  assert.deepEqual(restored.audio, [])
  h.runtime.updateClientPresence('active')
  assert.deepEqual(restored.mutes, [true])
  h.send({type: Input.INPUT_UNMUTE})
  assert.deepEqual(restored.mutes, [true, false])
})

test('opted-in hidden startup connects only when woken even if unmute arrives first', async t => {
  for (const inputEnabled of [false, true]) {
    const h = harness(t)
    h.provider.capabilities.inputMuteOnSleep = true
    h.runtime.start()
    h.send({type: Input.CONNECT, wakeWordOnly: true, inputEnabled, outputEnabled: true}, {
      descriptor: {type: 'desktop', instanceId: 'hidden'}, capabilities: ['client.presence'],
    })
    await until(() => h.runtime.status().state === 'sleeping')
    assert.equal(h.frontends.length, 0)
    h.send({type: Input.INPUT_UNMUTE})
    assert.equal(h.frontends.length, 0)
    h.runtime.updateClientPresence('active')
    await until(() => h.frontends[0]?.ready)
    assert.deepEqual(h.frontends[0].mutes, [false])
  }
})

test('client-owned sleep tool forwards once, records success silently, and presence gates input independently', async t => {
  const h = harness(t)
  h.runtime.start()
  h.send({ type: Input.CONNECT, inputEnabled: true, outputEnabled: true, clientTools: desktopClientTools }, {
    descriptor: { type: 'desktop', instanceId: 'desktop' }, capabilities: ['client.tools', 'client.presence'],
  })
  await until(() => h.frontends.length === 1 && h.runtime.status().state === 'connected')
  const f = h.frontends[0]
  assert.equal(f.initialContext.frontend.tools[0].function.name, 'enter_sleep')
  h.send({ type: Input.TEXT_MESSAGE, text: '请休息' })
  await until(() => f.inputs.length === 1)
  f.emit({ type: 'response.created', response: { id: 'sleep-response' } })
  f.emit({ type: 'response.function_call_arguments.done', response_id: 'sleep-response',
    call_id: 'sleep-call', name: 'enter_sleep', arguments: '{}' })
  await until(() => h.events.some(event => event.type === 'client.action.request'))
  const action = h.events.find(event => event.type === 'client.action.request')
  assert.equal(action.name, 'client.tool.enter_sleep')
  assert.equal(h.runtime.status().state, 'connected', 'a request is not a successful operation')
  h.runtime.receiveActionResult({ type: 'client.action.result', event_id: 'sleep-result',
    request_event_id: action.event_id, status: 'completed', output: { state: 'hidden' } })
  await until(() => f.outputs.length === 1)
  assert.equal(f.outputs[0].settings.createResponse, false)
  h.runtime.updateClientPresence('sleeping')
  assert.equal(h.runtime.status().state, 'sleeping')
  h.send({ type: Input.AUDIO_APPEND, audio: 'asleep' })
  assert.deepEqual(f.audio, [])
  assert.equal(f.ready, true)
  const notice = await new GatewayEventRouter().publish({ event_id: 'sleep-info', text: '客户端已休眠。' })
  h.runtime.handleClientDelivery(notice)
  await tick()
  assert.match(f.deliveries.at(-1).text, /客户端已休眠/)
  h.runtime.updateClientPresence('active')
  assert.equal(h.runtime.status().state, 'connected')
  assert.equal(h.frontends.length, 1)
  assert.equal(h.events.filter(event => event.type === 'client.action.request').length, 1)
  assert.deepEqual(f.mutes, [false], 'presence changes do not add mute commands for other providers')
})

test('closing before tool discovery or inactivity timeout cannot start a new model or action', async t => {
  let ready
  const h = harness(t, { frontendToolSourcesReady: new Promise(resolve => { ready = resolve }) })
  h.runtime.start()
  h.send({ type: Input.CONNECT, outputEnabled: true })
  h.runtime.handleClientDelivery({ name: 'desktop.presence.sleep_requested' })
  h.runtime.close()
  ready()
  const count = h.events.length
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(h.frontends.length, 0)
  assert.equal(h.events.length, count)
})

test('normal transport closure is informational while abnormal closure keeps warning details', async t => {
  const h = harness(t)
  const f = await h.connect()
  for (const [code, level] of [[1000, 'info'], [1005, 'warn'], [1006, 'warn'], [1011, 'warn']]) {
    const fields = { provider: 'test', code, reason: 'synthetic close reason' }
    f.diagnose({ event: 'realtime.transport_closed', ...fields })
    assert.deepEqual(h.logs.at(-1), { level, event: 'realtime.transport_closed', fields })
  }
  f.diagnose({ event: 'realtime.response_timeout', provider: 'test', phase: 'inactivity' })
  assert.equal(h.logs.at(-1).level, 'warn', 'other diagnostic warnings must not be downgraded')
  assert.equal(h.events.some(event => event.type === 'error'), false, 'logging alone must not change client state')
  assert.equal(h.runtime.status().state, 'connected')
})

test('native progress diagnostics stay debug while request and result receipts are informational', async t => {
  const h = harness(t)
  const f = await h.connect()
  for (const event of ['realtime.delegation.update_sent', 'realtime.delegation.update_acknowledged']) {
    for (const updateKind of ['progress', 'input', 'result']) {
      const fields = { provider: 'test', connectionId: 'diagnostic-connection', providerSessionId: 'diagnostic-session',
        taskId: 'diagnostic-task', delegationId: 'diagnostic-delegation', updateKind,
        taskRequestId: updateKind === 'input' ? 'diagnostic-permission' : null,
        requestKind: updateKind === 'input' ? 'permission' : null,
        requestId: `wire-${event}-${updateKind}`, eventType: updateKind === 'progress' ? 'session.thinking.append' : 'session.commentary.append',
        ...(event.endsWith('acknowledged') ? { elapsedMs: 9 } : {}),
      }
      f.diagnose({ event, ...fields })
      assert.deepEqual(h.logs.at(-1), { level: updateKind === 'progress' ? 'debug' : 'info', event, fields })
    }
  }
  f.diagnose({ event: 'realtime.response_timeout', provider: 'test', phase: 'inactivity' })
  assert.equal(h.logs.at(-1).level, 'warn', 'new success events must not downgrade unrelated warnings')
  assert.equal(h.events.some(event => event.type === 'error'), false)
  assert.equal(h.manager.list().length, 0, 'diagnostics alone do not create tasks or mark results as delivered')
  assert.equal(h.runtime.status().state, 'connected')
})

test('failed response completion exposes nested provider errors and preserves their diagnostic details', async t => {
  const h = harness(t)
  const f = await h.connect()
  const error = { code: 'model_inference_error', type: 'server_error', message: 'Synthetic model inference failure' }
  f.emit({ type: 'response.created', response: { id: 'failed-response' } })
  f.emit({ type: 'response.done', response: {
    id: 'failed-response', status: 'failed', status_details: { type: 'failed', error },
  } })
  const errors = h.events.filter(event => event.type === 'error')
  assert.equal(errors.length, 1, 'a failed completion must not be silently presented as an idle response')
  assert.ok(errors[0].message.includes(error.code))
  assert.ok(errors[0].message.includes(error.message))
  const failureLog = h.logs.find(log => log.event === 'realtime.response.failed')
  assert.ok(failureLog, 'provider response failures must remain available in logs')
  assert.equal(failureLog.fields.responseId, 'failed-response')
  assert.equal(failureLog.fields.provider, 'test')
  assert.ok(failureLog.fields.errorMessage.includes(error.code))
  assert.ok(failureLog.fields.errorMessage.includes(error.type))
  assert.ok(failureLog.fields.errorMessage.includes(error.message))
  assert.deepEqual(h.done, [{ id: 'failed-response', status: 'failed' }])
  assert.equal(h.runtime.status().state, 'connected', 'a nonfatal response error does not block the session')
})

test('failed response completion without provider details still reports an error', async t => {
  const h = harness(t)
  const f = await h.connect()
  f.emit({ type: 'response.created', response: { id: 'undetailed-failure' } })
  f.emit({ type: 'response.done', response: { id: 'undetailed-failure', status: 'failed' } })
  const errors = h.events.filter(event => event.type === 'error')
  assert.equal(errors.length, 1)
  assert.ok(errors[0].message.trim())
  assert.deepEqual(h.done, [{ id: 'undetailed-failure', status: 'failed' }])
})

test('fatal errors in failed response completions block later close and audio reconnects', async t => {
  const h = harness(t)
  const error = { code: 'Model.AccessDenied', message: 'Synthetic model access denial' }
  h.provider.classifyError = message => message.includes(error.code) ? 'fatal' : 'other'
  const f = await h.connect()
  f.emit({ type: 'response.created', response: { id: 'fatal-response' } })
  f.emit({ type: 'response.done', response: {
    id: 'fatal-response', status: 'failed', status_details: { type: 'failed', error },
  } })
  assert.equal(h.runtime.status().state, 'unavailable')
  assert.equal(f.ready, false)
  const unavailable = h.events.findLast(event => event.type === 'voice.connection' && event.state === 'unavailable')
  assert.ok(unavailable.message.includes(error.code))
  assert.ok(unavailable.message.includes(error.message))
  assert.ok(h.logs.some(log => log.event === 'realtime.blocked' && log.fields.classification === 'fatal'))
  f.disconnect()
  h.send({ type: Input.AUDIO_APPEND, audio: 'AAAA' })
  await new Promise(resolve => setTimeout(resolve, 600))
  assert.equal(h.frontends.length, 1, 'the provider close following a fatal failure must not start a reconnect loop')
  assert.equal(h.runtime.status().state, 'unavailable')
})

for (const status of ['cancelled', 'completed']) {
  test(`${status} response completion does not report a nested error or block the session`, async t => {
    const h = harness(t)
    h.provider.classifyError = () => 'fatal'
    const f = await h.connect()
    f.emit({ type: 'response.created', response: { id: `${status}-response` } })
    f.emit({ type: 'response.done', response: {
      id: `${status}-response`, status,
      status_details: { error: { code: 'synthetic_detail', message: 'Not a failed response' } },
    } })
    assert.equal(h.events.some(event => event.type === 'error'), false)
    assert.equal(h.logs.some(log => log.event === 'realtime.blocked'), false)
    assert.equal(h.runtime.status().state, 'connected')
    assert.deepEqual(h.done, [{ id: `${status}-response`, status }])
  })
}

test('a failed suppressed response does not surface an error or block a newer turn', async t => {
  const h = harness(t)
  h.provider.classifyError = () => 'fatal'
  const f = await h.connect()
  h.send({ type: Input.TEXT_MESSAGE, text: 'old question' })
  await until(() => f.inputs.length === 1)
  f.emit({ type: 'response.created', response: { id: 'old-response' } })
  f.emit({ type: 'response.audio.delta', response_id: 'old-response', delta: 'AAA=' })
  h.send({ type: Input.INTERRUPT })
  h.send({ type: Input.TEXT_MESSAGE, text: 'new question' })
  await until(() => f.inputs.length === 2)
  f.emit({ type: 'response.created', response: { id: 'new-response' } })
  f.emit({ type: 'response.done', response: {
    id: 'old-response', status: 'failed',
    status_details: { error: { code: 'Model.AccessDenied', message: 'Synthetic old response error' } },
  } })
  assert.equal(h.events.some(event => event.type === 'error'), false)
  assert.equal(h.logs.some(log => log.event === 'realtime.blocked'), false)
  assert.equal(h.runtime.status().state, 'connected')
  assert.ok(h.logs.some(log => log.event === 'realtime.response.done'
    && log.fields.responseId === 'old-response' && log.fields.suppressed === true))
  f.emit({ type: 'response.text.done', response_id: 'new-response', text: 'new answer' })
  f.emit({ type: 'response.done', response: { id: 'new-response', status: 'completed' } })
  assert.ok(h.events.some(event => event.type === 'transcript.final' && event.content === 'new answer'))
})

test('failed response content-safety recovery keeps the failed turn after response cleanup', async t => {
  const h = harness(t)
  const f = await h.connect()
  h.send({ type: Input.TEXT_MESSAGE, text: 'rejected question' })
  await until(() => f.inputs.length === 1)
  const rejectedTurn = f.inputs[0].context.turnId
  f.emit({ type: 'response.created', response: { id: 'rejected-response' } })
  // No audio has played, so this older response has not been suppressed by
  // playback cancellation. Its own turn, not the current one, must be excluded.
  h.send({ type: Input.TEXT_MESSAGE, text: 'keep this question' })
  await until(() => f.inputs.length === 2)
  const currentTurn = f.inputs[1].context.turnId
  assert.notEqual(rejectedTurn, currentTurn)
  f.emit({ type: 'response.done', response: {
    id: 'rejected-response', status: 'failed', status_details: { error: { message: 'unsafe' } },
  } })
  await until(() => h.frontends.length === 2 && h.frontends[1].deliveries.length > 0)
  const recoveryLog = h.logs.find(log => log.event === 'realtime.content_safety_recovery')
  assert.equal(recoveryLog.fields.excludedTurnId, rejectedTurn)
  const restored = h.frontends[1].initialContext.recentMessages
  assert.equal(restored.some(message => message.turnId === rejectedTurn), false)
  assert.ok(restored.some(message => message.turnId === currentTurn && message.content === 'keep this question'))
  assert.ok(h.conversationSync.frontendContext(h).some(message => message.turnId === rejectedTurn),
    'recovery must not delete the visible conversation history')
  assert.deepEqual(h.done, [{ id: 'rejected-response', status: 'failed' }])
})

test('content-safety reconnect recovers frontend context without rerunning backend work', async t => {
  const h = harness(t)
  const f = await h.connect()
  const task = h.request('continue working')
  await until(() => h.runs.has(task.id))
  f.emit({ type: 'error', error: { message: 'unsafe' } })
  assert.equal(h.events.some(event => event.message?.includes('已自动恢复')), false)
  await until(() => h.frontends.length === 2 && h.frontends[1].deliveries.length > 0)
  assert.equal(h.runs.size, 1)
  assert.equal(h.manager.get(task.id).status, 'running')
  assert.ok(h.events.some(event => event.reason === 'provider_content_safety'))
  assert.ok(h.events.some(event => event.message?.includes('已自动恢复')))
})

test('rejected restoration quarantines only replay context and stops repeated reconnects', async t => {
  const h = harness(t)
  h.conversationSync.restore({ ownerId: h.ownerId, sessionId: h.sessionId, messages: [
    { id: 'u1', role: 'user', source: 'text-user', content: 'previous question' },
    { id: 'a1', role: 'assistant', source: 'realtime-direct', content: 'previous answer' },
  ] })
  const first = await h.connect()
  assert.equal(first.initialContext.recentMessages.length, 2)
  first.emit({ type: 'error', __voiceOrigin: 'restore', error: { message: 'unsafe' } })
  await until(() => h.frontends.length === 2)
  assert.deepEqual(h.frontends[1].initialContext.recentMessages, [])
  assert.equal(h.conversationSync.frontendContext(h).length, 2)
  h.frontends[1].emit({ type: 'error', error: { message: 'unsafe' } })
  await until(() => h.frontends.length === 3)
  h.frontends[2].emit({ type: 'error', error: { message: 'unsafe' } })
  assert.equal(h.runtime.status().state, 'unavailable')
  // Even incoming microphone data and late errors cannot reopen a blocked session.
  first.emit({ type: 'error', error: { message: 'unsafe' } })
  h.send({ type: Input.AUDIO_APPEND, audio: 'AAAA' })
  await new Promise(resolve => setTimeout(resolve, 600))
  assert.equal(h.frontends.length, 3)
  assert.ok(h.events.some(e => e.message?.includes('自动恢复已停止')))
})

for (const completesAfterClose of [true, false]) {
  test(`new session does not announce previous session results (completes after close: ${completesAfterClose})`, async t => {
    const a = harness(t, { ownerId: 'user_personal', sessionId: 'call-A' })
    const frontendA = await a.connect()
    const task = a.request('private task for A')
    await until(() => a.runs.has(task.id))
    if (completesAfterClose) a.runtime.close()
    a.runs.get(task.id).resolve({ content: 'private result for A' })
    await a.manager.wait(task.id)
    if (!completesAfterClose) {
      await until(() => frontendA.deliveries.some(delivery => delivery.origin === 'announcement'))
      assert.equal(a.manager.get(task.id).notificationStatus, 'delivering')
      a.runtime.close()
    }
    assert.equal(a.manager.get(task.id).notificationStatus, 'pending')
    const b = harness(t, { ownerId: 'user_personal', sessionId: 'call-B', taskManager: a.manager })
    const frontendB = await b.connect()
    // Allow the zero-delay announcement batch timer to run if onReady claimed it.
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(frontendB.deliveries.length, 0)
    assert.equal(a.manager.get(task.id).notificationStatus, 'pending')
    b.runtime.close()
    const resumed = harness(t, { ownerId: 'user_personal', sessionId: 'call-A', taskManager: a.manager })
    const frontendResumed = await resumed.connect()
    await until(() => frontendResumed.deliveries.some(delivery => delivery.origin === 'announcement'))
    assert.match(frontendResumed.deliveries[0].text, /private result for A/u)
  })
}

test('input state separates client mute, host suspension and deactivation', async t => {
  const h = harness(t, { backend: false })
  await h.connect()
  assert.deepEqual(h.runtime.inputState(), { inputEnabled: true, inputSuspended: false, inputActive: true })
  h.send({ type: Input.INPUT_MUTE })
  assert.deepEqual(h.runtime.inputState(), { inputEnabled: false, inputSuspended: false, inputActive: false })
  h.runtime.applyInputSuspension({ suspended: true, owner: 'host', reason: 'test' })
  assert.deepEqual(h.runtime.inputState(), { inputEnabled: false, inputSuspended: true, inputActive: false })
  h.send({ type: Input.INPUT_UNMUTE })
  assert.deepEqual(h.runtime.inputState(), { inputEnabled: true, inputSuspended: true, inputActive: false })
  h.runtime.applyInputSuspension({ suspended: false })
  assert.deepEqual(h.runtime.inputState(), { inputEnabled: true, inputSuspended: false, inputActive: true })
  h.runtime.deactivate({ type: 'replacement' })
  assert.deepEqual(h.runtime.inputState(), { inputEnabled: false, inputSuspended: false, inputActive: false })
  h.runtime.close()
  assert.equal(h.runtime.inputState().inputActive, false)
})

const audioProvider = { key: 'dashscope', model: () => 'qwen-audio-3.1-realtime-plus' }

async function desktopIsolationHarness(t, {
  createAsr,
  enabled = false,
  fast = ({ steps }) => steps.length ? { op: 'check' } : { op: 'click', x: 6, y: 8 },
  report = () => ({ op: 'report', outcome: 'completed', text: 'verified' }),
} = {}) {
  const port = new EventEmitter()
  const actions = []
  port.postMessage = message => {
    if (message.type !== 'pixel-request') return
    actions.push(message.action.op)
    queueMicrotask(() => port.emit('message', { data: { ...message, type: 'pixel-reply',
      value: { width: 100, height: 100, data: 'fake-image' } } }))
  }
  const h = harness(t, {
    realtimeProviderRegistry: { resolve: () => audioProvider },
    createInteraction: createSkydiveInteractionFactory({
      port, enabled, createAsr, env: {},
      createModel: () => async request => {
        if (request.periodic) return { op: 'progress' }
        return request.role === 'slow' ? report() : fast(request)
      },
    }),
  })
  const mode = (enabled, silent = false) => port.emit('message', { data: { type: 'computer-mode', enabled, silent } })
  const f = await h.connect({}, { descriptor: { type: 'desktop', instanceId: 'desktop' } })
  return { h, f, mode, actions }
}

function assertComputerUpdates(deliveries, expected) {
  assert.deepEqual(deliveries.map(d => d.text), expected.map(([kind, text]) =>
    `<computer_update>${JSON.stringify({ kind, text })}</computer_update>`))
  for (const [index, { origin, settings }] of deliveries.entries()) {
    assert.equal(origin, 'agent')
    assert.equal(settings.route, expected[index][2] ?? 'context')
    assert.equal(settings.contextTiming, 'immediate')
    assert.equal(settings.injectContext, true)
    assert.equal(settings.allowTools, false)
  }
}

test('desktop computer mode routes ASR to the controller, suppresses images and switches off live', async t => {
  const contexts = []
  const { h, f, mode, actions: ops } = await desktopIsolationHarness(t, {
    enabled: true,
    fast({ messages }) {
      contexts.push(JSON.stringify(messages))
      return { op: 'check' }
    },
  })
  const profile = f.initialContext.frontend.sessionProfile
  assert.deepEqual(profile.tools.map(tool => tool.function.name), ['delegated'])
  assert.equal(profile.tools[0].type, 'function')
  assert.deepEqual(profile.tools[0].function.parameters, {
    type: 'object', properties: {}, additionalProperties: false,
  })
  assert.match(profile.instructions, /delegated/)
  const initialUpdates = f.updates.length
  h.send({ type: Input.IMAGE_APPEND, image: '/9j/2Q==' })
  assert.equal(f.images.length, 0)
  const speak = item_id => {
    f.emit({ type: 'input_audio_buffer.speech_started', item_id })
    f.emit({ type: 'input_audio_buffer.speech_stopped', item_id })
    f.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id, transcript: '检查桌面' })
  }
  speak('first')
  const cancels = f.cancels
  await until(() => ops.includes('stop'))
  assertComputerUpdates(f.deliveries, [['completed', 'verified', 'respond']])
  const queued = f.deliveries[0].settings.shouldRespond
  assert.equal(queued(), true)
  assert.equal(f.updates.length, initialUpdates, 'turns and execution phases must not refresh the session prompt')
  assert.equal(f.cancels, cancels)
  const captures = ops.length
  f.emit({ type: 'input_audio_buffer.speech_started', item_id: 'status' })
  assert.equal(queued(), false)
  f.emit({ type: 'input_audio_buffer.speech_stopped', item_id: 'status' })
  f.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'status', transcript: '现在做到哪了？' })
  await tick()
  assert.equal(ops.length, captures)
  assert.equal(f.updates.length, initialUpdates)
  assert.equal(f.deliveries.length, 1, 'asking for status must not reinject the last result')
  assert.equal(queued(), false)
  h.send({ type: Input.INPUT_MUTE })
  h.send({ type: Input.INPUT_UNMUTE })
  speak('followup')
  await until(() => contexts.length === 2 && ops.filter(op => op === 'stop').length === 2)
  assert.match(contexts[1], /runEnd/)
  mode(false)
  assert.equal(f.updates.at(-1).context.frontend.sessionProfile, undefined)
  assert.ok(!frontendTools(f.updates.at(-1).context).some(tool => tool.function.name === 'delegated'))
  const before = ops.length
  speak('second')
  await tick()
  assert.equal(ops.length, before)
  mode(true)
  speak('fresh')
  await until(() => contexts.length === 3)
  assert.doesNotMatch(contexts[2], /runEnd/)
})

test('desktop only submits the latest ASR snapshot for a valid speech stop', async t => {
  const goals = []
  const { f, mode, actions } = await desktopIsolationHarness(t, {
    enabled: true,
    fast({ history }) {
      goals.push(history.at(-1).user)
      return { op: 'check' }
    },
  })
  const start = item_id => f.emit({ type: 'input_audio_buffer.speech_started', item_id })
  const delta = (item_id, text, stash) => f.emit({ type: 'conversation.item.input_audio_transcription.delta', item_id, text, stash })
  const stop = (item_id, reason) => f.emit({ type: 'input_audio_buffer.speech_stopped', item_id, reason })

  start('noise')
  delta('noise', '退出', '浏览器')
  stop('noise', 'turn_invalid')
  f.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'noise', transcript: '退出浏览器。' })
  await tick()
  assert.deepEqual(actions, [])
  assert.deepEqual(f.deliveries, [])

  start('valid')
  delta('valid', '', '情')
  delta('valid', '请打开', '论文')
  await tick()
  assert.deepEqual(actions, [])
  stop('valid')
  await until(() => actions.includes('stop'))
  assert.deepEqual(goals, ['请打开论文'])

  start('old')
  delta('old', '旧指令', '')
  mode(false)
  stop('old')
  await tick()
  assert.deepEqual(goals, ['请打开论文'])
})

test('skydive / an early final waits for VAD validation, while ASR without VAD still submits directly', async t => {
  const { f, mode, actions } = await desktopIsolationHarness(t)
  mode(true)
  for (const item_id of ['vad-first', 'asr-first']) {
    if (item_id === 'asr-first') f.emit({ type: 'conversation.item.input_audio_transcription.started', item_id })
    f.emit({ type: 'input_audio_buffer.speech_started', item_id })
    f.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id, transcript: 'click' })
    f.emit({ type: 'input_audio_buffer.speech_stopped', item_id, reason: 'turn_invalid' })
    await tick()
    assert.deepEqual(actions, [])
  }

  f.emit({ type: 'conversation.item.input_audio_transcription.started', item_id: 'no-vad' })
  f.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'no-vad', transcript: 'click' })
  await until(() => actions.includes('stop'))
  assert.equal(actions.filter(op => op === 'click').length, 1)
})

test('skydive / repeated plans send one silent summary and only the verified result requests speech', async t => {
  const summary = '已找到设计稿。'
  const result = '设计稿已打开。'
  const reports = [
    { op: 'plan', summary, text: 'private plan' },
    { op: 'plan', summary, text: 'revised private plan' },
    { op: 'report', outcome: 'completed', text: result, evidence: 'private evidence' },
  ]
  const { h, f, mode, actions } = await desktopIsolationHarness(t, { report: () => reports.shift() })
  mode(true)
  const initialUpdates = f.updates.length
  h.send({ type: Input.TEXT_MESSAGE, text: '打开设计稿' })
  await until(() => actions.includes('stop'))
  assert.equal(reports.length, 0)
  assertComputerUpdates(f.deliveries, [['progress', summary], ['completed', result, 'respond']])
  const { instructions, shouldRespond } = f.deliveries[1].settings
  assert.match(instructions, /一句/)
  assert.ok(!instructions.includes(result))
  assert.equal(shouldRespond(), true)
  assert.equal(f.updates.length, initialUpdates)
  assert.deepEqual(f.nativeUpdates, [])
  mode(false)
  assert.equal(shouldRespond(), false)
})

test('skydive / a final fast idle keeps the verified result silent even after an action', async t => {
  const { h, f, actions } = await desktopIsolationHarness(t, {
    enabled: true,
    fast: ({ steps }) => steps.length ? { op: 'idle' } : { op: 'click', x: 6, y: 8 },
  })
  h.send({ type: Input.TEXT_MESSAGE, text: '打开文件' })
  await until(() => actions.includes('stop'))
  assert.ok(actions.includes('click'))
  assertComputerUpdates(f.deliveries, [['completed', 'verified']])
})

for (const waitingForASR of [false, true]) {
  test('skydive / a result stays silent during ' + (waitingForASR ? 'pending ASR' : 'new speech'), async t => {
    const verification = Promise.withResolvers()
    const reviewing = Promise.withResolvers()
    const { f, mode, actions } = await desktopIsolationHarness(t, {
      report() {
        reviewing.resolve()
        return verification.promise
      },
    })
    mode(true)
    f.emit({ type: 'input_audio_buffer.speech_started', item_id: 'first' })
    f.emit({ type: 'input_audio_buffer.speech_stopped', item_id: 'first' })
    f.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'first', transcript: '打开文件' })
    await reviewing.promise
    f.emit({ type: 'input_audio_buffer.speech_started', item_id: 'next' })
    if (waitingForASR) f.emit({ type: 'input_audio_buffer.speech_stopped', item_id: 'next' })
    verification.resolve({ op: 'report', outcome: 'completed', text: '文件已打开。' })
    await until(() => actions.includes('stop'))
    assertComputerUpdates(f.deliveries, [['completed', '文件已打开。']])
  })
}

test('skydive / a new typed instruction expires a queued completion even with an identical result', async t => {
  const { h, f, mode } = await desktopIsolationHarness(t)
  mode(true)
  h.send({ type: Input.TEXT_MESSAGE, text: '打开文件' })
  await until(() => f.deliveries.length === 1)
  const previous = f.deliveries[0].settings.shouldRespond
  assert.equal(previous(), true)
  h.send({ type: Input.TEXT_MESSAGE, text: '再打开第二个文件' })
  await until(() => f.deliveries.length === 2)
  assert.equal(previous(), false)
  assert.equal(f.deliveries[1].settings.shouldRespond(), true)
})

test('skydive / a failed verification writes only a safe description into context', async t => {
  const { h, f, mode, actions } = await desktopIsolationHarness(t, {
    report() { throw Error('Invalid computer_use decision') },
  })
  mode(true)
  h.send({ type: Input.TEXT_MESSAGE, text: '打开文件' })
  await until(() => actions.includes('stop'))
  assertComputerUpdates(f.deliveries, [['failed', '没能解析下一步桌面操作，执行已停止。']])
})

test('skydive / switching off discards an outstanding verification without updating the ordinary frontend', async t => {
  const verification = Promise.withResolvers()
  const reviewing = Promise.withResolvers()
  const { h, f, mode, actions } = await desktopIsolationHarness(t, {
    report() {
      reviewing.resolve()
      return verification.promise
    },
  })
  mode(true)
  h.send({ type: Input.TEXT_MESSAGE, text: '打开文件' })
  await reviewing.promise
  mode(false)
  verification.resolve({ op: 'report', outcome: 'completed', text: 'late result' })
  await until(() => actions.includes('stop'))
  assert.equal(f.updates.at(-1).context.frontend.sessionProfile, undefined)
  assert.deepEqual(f.deliveries, [])
})

test('skydive / only needs_input asks the original question once and expires on new speech', async t => {
  const question = '有两份设计稿，要打开中文版还是英文版？'
  const reports = [
    { op: 'report', outcome: 'needs_input', text: question, evidence: 'private screen detail' },
    { op: 'report', outcome: 'blocked', text: '文件无法打开。' },
  ]
  const { h, f, mode, actions } = await desktopIsolationHarness(t, { report: () => reports.shift() })
  mode(true)
  const start = item_id => f.emit({ type: 'input_audio_buffer.speech_started', item_id })
  const finish = (item_id, transcript) => {
    f.emit({ type: 'input_audio_buffer.speech_stopped', item_id })
    f.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id, transcript })
  }
  start('request')
  finish('request', '请打开设计稿')
  await until(() => actions.includes('stop'))
  assert.equal(f.deliveries.length, 1)
  const { text, origin, context, settings } = f.deliveries[0]
  assert.equal(origin, 'agent')
  assert.ok(context.turnId)
  assert.equal(text, `<computer_question>${JSON.stringify({ question })}</computer_question>`)
  assert.doesNotMatch(f.updates.at(-1).context.frontend.sessionProfile.instructions, /我没听清|private screen detail/)
  assert.equal(settings.route, 'respond')
  assert.equal(settings.injectContext, true)
  assert.equal(settings.allowTools, false)
  assert.match(settings.instructions, /\S/)
  assert.doesNotMatch(settings.instructions, /我没听清|private screen detail/)
  assert.ok(!settings.instructions.includes(question))
  assert.equal(settings.shouldRespond(), true)
  assert.equal(actions.filter(op => op === 'start').length, 1)
  start('answer')
  assert.equal(settings.shouldRespond(), false)
  finish('answer', '中文版')
  await until(() => actions.filter(op => op === 'stop').length === 2)
  assert.equal(settings.shouldRespond(), false)
  assertComputerUpdates(f.deliveries.slice(1), [['blocked', '文件无法打开。']])
  assert.equal(h.runs.size, 0)
  assert.deepEqual(f.nativeUpdates, [])
})

test('skydive isolation / delegated acknowledges once without replaying ASR or speaking', async t => {
  const { h, f, mode, actions } = await desktopIsolationHarness(t)
  const continuations = []
  f.ensureResponse = f.continueToolResults = async (...args) => { continuations.push(args) }
  mode(true)
  const item_id = 'voice-click'
  f.emit({ type: 'input_audio_buffer.speech_started', item_id })
  f.emit({ type: 'conversation.item.input_audio_transcription.delta', item_id, text: 'click', stash: '' })
  f.emit({ type: 'input_audio_buffer.speech_stopped', item_id })
  await until(() => actions.includes('stop'))
  const response_id = 'desktop-command'
  f.emit({ type: 'response.created', response: { id: response_id } })
  const beforeCall = h.events.length
  const call = { type: 'response.function_call_arguments.done', response_id,
    call_id: 'silent-receipt', name: 'delegated', arguments: '{}' }
  f.emit(call)
  f.emit({ ...call })
  f.emit({ type: 'response.audio.delta', response_id, delta: 'AAA=' })
  f.emit({ type: 'response.audio_transcript.done', response_id, transcript: '好的' })
  f.emit({ type: 'response.done', response: { id: response_id, status: 'completed' } })
  f.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id, transcript: 'click.' })
  await tick()
  assert.equal(f.outputs.length, 1)
  assert.equal(f.outputs[0].callId, call.call_id)
  assert.deepEqual(f.outputs[0].result, { silent: true })
  assert.equal(f.outputs[0].settings.createResponse, false)
  assert.deepEqual(continuations, [])
  assert.equal(h.runs.size, 0)
  assert.equal(actions.filter(op => op === 'start').length, 1)
  assert.equal(actions.filter(op => op === 'click').length, 1)
  const feedback = h.events.slice(beforeCall)
  assert.ok(!feedback.some(e => e.type === 'audio.delta' || (e.type === 'transcript.final' && e.role === 'assistant')))
  assert.equal(feedback.findLast(e => e.type === 'voice.state')?.state, 'idle')
  f.emit({ type: 'response.created', response: { id: 'chat' } })
  f.emit({ type: 'response.audio.delta', response_id: 'chat', delta: 'AAA=' })
  f.emit({ type: 'response.done', response: { id: 'chat', status: 'completed' } })
  assert.ok(h.events.some(e => e.type === 'audio.delta' && e.responseId === 'chat'))
})

test('skydive isolation / silent tool starts before arguments finish and stays local after switch-off', async t => {
  const { h, f, mode, actions } = await desktopIsolationHarness(t)
  mode(true)
  const response_id = 'before-switch'
  f.emit({ type: 'response.created', response: { id: response_id } })
  f.emit({ type: 'response.output_item.added', response_id,
    item: { type: 'function_call', name: 'delegated', call_id: 'early' } })
  f.emit({ type: 'response.audio.delta', response_id, delta: 'AAA=' })
  mode(false)
  f.emit({ type: 'response.function_call_arguments.done', response_id,
    call_id: 'early', name: 'delegated', arguments: '{}' })
  f.emit({ type: 'response.done', response: { id: response_id, status: 'completed' } })
  await tick()
  assert.ok(!h.events.some(e => e.type === 'audio.delta'))
  assert.deepEqual(f.outputs.map(o => o.result), [{ silent: true }])
  assert.deepEqual(actions, [])
  assert.equal(h.runs.size, 0)
})

for (const switching of [false, true]) {
  test('skydive isolation / ordinary response receives a tool receipt, switch=' + switching, async t => {
    const { h, f, mode } = await desktopIsolationHarness(t)
    h.send({ type: Input.TEXT_MESSAGE, text: 'read memory' })
    await until(() => f.inputs.length === 1)
    f.emit({ type: 'response.created', response: { id: 'ordinary' } })
    if (switching) mode(true)
    f.emit({ type: 'response.function_call_arguments.done', response_id: 'ordinary',
      call_id: 'ordinary-spawn', name: 'spawn_thinking', arguments: '{"objective":"read memory"}' })
    f.emit({ type: 'response.done', response: { id: 'ordinary', status: 'completed' } })
    if (switching) mode(false)
    await tick()
    await tick()
    assert.equal(f.outputs.filter(o => o.callId === 'ordinary-spawn').length, 1,
      'A call from the original response must be acknowledged, even if explicitly rejected')
  })
}

for (const [origin, event] of [
  ['permission', { type: 'backend.permission.requested',
    permission: { id: 'permission-switch', status: 'pending', summary: 'read a file' } }],
  ['backend-input', { type: 'backend.input.requested', input: { id: 'file-switch', prompt: 'Which file?' } }],
]) {
  test('skydive isolation / restore pending ' + origin + ' when switching back', async t => {
    const { h, f, mode } = await desktopIsolationHarness(t)
    const task = h.request('read a file')
    await until(() => h.runs.has(task.id))
    mode(true)
    h.runs.get(task.id).onEvent(event)
    const matches = () => f.deliveries.filter(d => d.origin === origin)
    await tick()
    assert.equal(matches().length, 0)
    mode(false)
    await until(() => matches().length > 0)
    assert.equal(matches().length, 1)
    assert.equal(h.runs.size, 1)
  })
}

test('skydive isolation / do not route a late ordinary transcript to the desktop', async t => {
  const { f, mode, actions } = await desktopIsolationHarness(t)
  const item_id = 'before-switch'
  f.emit({ type: 'input_audio_buffer.speech_started', item_id })
  f.emit({ type: 'input_audio_buffer.speech_stopped', item_id })
  mode(true)
  // ASR may signal a second start for the same VAD item after the switch.
  f.emit({ type: 'conversation.item.input_audio_transcription.started', item_id })
  f.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id, transcript: 'click' })
  await tick()
  await tick()
  assert.deepEqual(actions, [])
})

test('skydive isolation / late final after mute cannot replay the completed click', async t => {
  const { h, f, mode, actions } = await desktopIsolationHarness(t)
  const item_id = 'one-click'
  mode(true)
  f.emit({ type: 'input_audio_buffer.speech_started', item_id })
  f.emit({ type: 'conversation.item.input_audio_transcription.delta', item_id, text: 'click', stash: '' })
  f.emit({ type: 'input_audio_buffer.speech_stopped', item_id })
  await until(() => actions.includes('stop'))
  assert.equal(actions.filter(op => op === 'click').length, 1)
  h.send({ type: Input.INPUT_MUTE })
  assert.equal(h.runtime.inputState().inputActive, false)
  f.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id, transcript: 'click.' })
  await tick()
  await tick()
  assert.equal(actions.filter(op => op === 'click').length, 1)
  assert.equal(actions.filter(op => op === 'start').length, 1)
})

for (const initiallySkydive of [true, false]) {
  test('skydive isolation / switch before the first response event, initial=' + initiallySkydive, async t => {
    const { h, f, mode, actions } = await desktopIsolationHarness(t)
    const speak = (item_id, transcript) => {
      f.emit({ type: 'input_audio_buffer.speech_started', item_id })
      f.emit({ type: 'conversation.item.input_audio_transcription.delta', item_id, text: transcript, stash: '' })
      f.emit({ type: 'input_audio_buffer.speech_stopped', item_id })
      f.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id, transcript })
    }
    const reply = (response_id, name, objective) => {
      f.emit({ type: 'response.created', response: { id: response_id } })
      f.emit({ type: 'response.function_call_arguments.done', response_id,
        call_id: response_id, name, arguments: JSON.stringify({ objective }) })
      f.emit({ type: 'response.done', response: { id: response_id, status: 'completed' } })
    }
    mode(initiallySkydive)
    speak('first', 'click')
    if (initiallySkydive) await until(() => actions.includes('click'))
    mode(!initiallySkydive)
    reply('late', 'spawn_thinking', 'click')
    await tick()
    await tick()
    assert.equal(h.runs.size, initiallySkydive ? 0 : 1)
    assert.deepEqual(f.outputs.map(o => o.callId), initiallySkydive ? [] : ['late'])

    speak('next', 'open second')
    reply('new', initiallySkydive ? 'spawn_thinking' : 'delegated', initiallySkydive ? 'open second' : undefined)
    await until(() => actions.includes('click') && h.runs.size === 1 && f.outputs.some(o => o.callId === 'new'))
    assert.equal(actions.filter(op => op === 'click').length, 1)
    assert.deepEqual(h.manager.list().map(task => task.objective), [initiallySkydive ? 'open second' : 'click'])
  })
}

test('skydive isolation / typed input keeps its mode when arguments are the first response event', async t => {
  const { h, f, mode, actions } = await desktopIsolationHarness(t)
  mode(true)
  h.send({ type: Input.TEXT_MESSAGE, text: 'click' })
  await until(() => actions.includes('click') && f.inputs.length === 1)
  mode(false)
  f.emit({ type: 'response.function_call_arguments.done', response_id: 'late-typed',
    __voiceContext: f.inputs[0].context, call_id: 'late-delegated', name: 'delegated', arguments: '{}' })
  assert.deepEqual(f.outputs.map(o => o.result), [{ silent: true }])
  assert.equal(h.runs.size, 0)
})

test('skydive isolation / late function arguments cannot launch a normal backend after switch-off', async t => {
  const { h, f, mode } = await desktopIsolationHarness(t)
  mode(true)
  f.emit({ type: 'response.created', response: { id: 'desktop-only' } })
  mode(false)
  f.emit({ type: 'response.function_call_arguments.done', response_id: 'desktop-only',
    call_id: 'stale-spawn', name: 'spawn_thinking', arguments: '{"objective":"read memory"}' })
  f.emit({ type: 'response.done', response: { id: 'desktop-only', status: 'completed' } })
  await tick()
  await tick()
  assert.equal(h.runs.size, 0)
  assert.equal(f.outputs.length, 0)
})

test('skydive isolation / muted audio without a VAD start is not treated as a typed command', async t => {
  const { h, f, mode, actions } = await desktopIsolationHarness(t)
  mode(true)
  h.send({ type: Input.INPUT_MUTE })
  const item_id = 'no-vad'
  f.emit({ type: 'conversation.item.input_audio_transcription.started', item_id })
  f.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id, transcript: 'click' })
  await tick()
  assert.deepEqual(actions, [])
  h.send({ type: Input.TEXT_MESSAGE, text: 'click' })
  await until(() => actions.includes('stop'))
  assert.equal(actions.filter(op => op === 'click').length, 1)
})

// Typed input whose request stays pending until the test settles it, like a
// provider request that has not started its response yet.
function deferredTypedInput(f) {
  const requests = []
  f.sendUserInput = (parts, context) => new Promise((resolve, reject) => {
    requests.push({ parts, context, resolve, reject })
  })
  return requests
}

const speechAccepted = (h, f, itemId) => {
  const before = h.events.filter(event => event.type === 'turn.started').length
  f.emit({ type: 'input_audio_buffer.speech_started', item_id: itemId })
  const accepted = h.events.filter(event => event.type === 'turn.started').length > before
  f.emit({ type: 'input_audio_buffer.speech_stopped', item_id: itemId })
  return accepted
}

test('stopping a typed turn before its reply starts lets the next spoken turn through', async t => {
  const h = harness(t)
  const f = await h.connect()
  const requests = deferredTypedInput(f)
  h.send({ type: Input.TEXT_MESSAGE, text: '帮我查一下明天天气' })
  await until(() => requests.length === 1)
  assert.equal(speechAccepted(h, f, 'voice-while-typed'), false, 'typed turn still owns the input')

  h.send({ type: Input.INTERRUPT })
  // The cancelled request settles later; speech right after stop must already work.
  assert.equal(speechAccepted(h, f, 'voice-right-after-stop'), true)
  requests[0].resolve({ cancelled: true })
  await tick()
  assert.equal(speechAccepted(h, f, 'voice-after-settlement'), true)
})

test('stopping a typed turn while its reply is speaking still lets the next spoken turn through', async t => {
  const h = harness(t)
  const f = await h.connect()
  h.send({ type: Input.TEXT_MESSAGE, text: '帮我查一下明天天气' })
  await until(() => f.inputs.length === 1)
  f.emit({ type: 'response.created', response: { id: 'typed-1' }, __voiceContext: f.inputs[0].context })
  f.emit({ type: 'response.audio.delta', response_id: 'typed-1', delta: 'AAA=' })
  h.send({ type: Input.INTERRUPT })
  f.emit({ type: 'response.done', response: { id: 'typed-1', status: 'cancelled' } })
  await tick()
  assert.equal(speechAccepted(h, f, 'voice-after-stop'), true)
})

for (const outcome of ['cancelled', 'timedOut', 'failed']) {
  test(`a stopped typed turn settling late (${outcome}) does not release the next typed turn`, async t => {
    const h = harness(t)
    const f = await h.connect()
    const requests = deferredTypedInput(f)
    h.send({ type: Input.TEXT_MESSAGE, text: '帮我查一下明天天气' })
    await until(() => requests.length === 1)
    h.send({ type: Input.INTERRUPT })
    h.send({ type: Input.TEXT_MESSAGE, text: '换成查后天的' })
    await until(() => requests.length === 2)

    if (outcome === 'failed') requests[0].reject(new Error('late failure of typed #1'))
    else requests[0].resolve({ [outcome]: true })
    await tick()
    assert.equal(speechAccepted(h, f, 'voice-after-settlement'), false, 'typed #2 still owns the input')

    f.emit({ type: 'response.created', response: { id: 'typed-2' }, __voiceContext: requests[1].context })
    assert.equal(speechAccepted(h, f, 'voice-after-typed-2-reply'), true)
  })
}

test('muting and unmuting after a typed turn that never replied lets the next spoken turn through', async t => {
  const h = harness(t)
  const f = await h.connect()
  const requests = deferredTypedInput(f)
  h.send({ type: Input.TEXT_MESSAGE, text: '帮我查一下明天天气' })
  await until(() => requests.length === 1)
  h.send({ type: Input.MUTE })
  h.send({ type: Input.UNMUTE })
  await until(() => h.runtime.status().state === 'connected')
  const current = h.frontends.at(-1)
  assert.equal(speechAccepted(h, current, 'voice-after-unmute'), true)
})

test('switching to external input interrupts a pending typed turn and releases it', async t => {
  const h = harness(t)
  const f = await h.connect()
  const requests = deferredTypedInput(f)
  h.send({ type: Input.TEXT_MESSAGE, text: '帮我查一下明天天气' })
  await until(() => requests.length === 1)
  h.runtime.setExternalInput(true)
  h.runtime.setExternalInput(false)
  requests[0].resolve({ cancelled: true })
  await tick()
  assert.equal(speechAccepted(h, f, 'voice-after-external-input'), true)
})

test('silent Skydive sends PCM only to ASR, forwards speech directly and restores conversation', async t => {
  const audio = [], goals = []
  let callbacks, closed = false
  const { h, f, mode, actions } = await desktopIsolationHarness(t, {
    enabled: true,
    createAsr(options) {
      callbacks = options
      return { append: data => audio.push(data), close() { closed = true } }
    },
    fast({ history, silent }) {
      goals.push({ history, silent })
      return { op: 'check' }
    },
  })
  mode(true, true)
  assert.equal(f.ready, false)
  h.send({ type: Input.AUDIO_APPEND, audio: 'pcm' })
  assert.deepEqual(audio, ['pcm'])
  assert.deepEqual(f.audio, [])
  callbacks.onReady({ model: 'test-asr', provider: 'test-input', inputSampleRate: 24000 })
  assert.deepEqual(h.events.findLast(e => e.type === 'voice.ready'), {
    type: 'voice.ready', provider: 'test-input', inputSampleRate: 24000,
  })
  callbacks.onText('click settings', 'b')
  await until(() => actions.includes('stop'))
  assert.equal(goals[0].silent, true)
  assert.deepEqual(goals[0].history.map(item => item.user), ['click settings'])
  assert.deepEqual(f.deliveries, [])
  h.send({ type: Input.TEXT_MESSAGE, text: 'open folder' })
  await until(() => actions.filter(op => op === 'stop').length === 2)
  assert.equal(h.frontends.length, 1)
  assert.deepEqual(f.inputs, [])
  mode(true, false)
  assert.equal(closed, true)
  await until(() => h.frontends.length === 2 && h.frontends[1].ready)
  h.send({ type: Input.AUDIO_APPEND, audio: 'normal' })
  assert.deepEqual(h.frontends[1].audio, ['normal'])
  h.send({ type: Input.TEXT_MESSAGE, text: 'next' })
  await until(() => goals.length === 3)
  assert.equal(goals[2].silent, false)
  assert.deepEqual(goals[2].history.map(item => item.user), ['click settings', 'open folder', 'next'])
})

test('silent Skydive forwards repeated instructions and progress queries during work', async t => {
  let feed
  const goals = []
  const { h, mode, actions } = await desktopIsolationHarness(t, {
    enabled: true,
    createAsr({ onText }) { feed = onText; return { append() {}, close() {} } },
    fast({ history }) {
      goals.push(history.at(-1).user)
      return goals.length < 3 ? new Promise(() => {}) : { op: 'check' }
    },
  })
  mode(true, true)
  h.send({ type: Input.AUDIO_APPEND, audio: 'pcm' })
  feed('点一下', 'a')
  await until(() => goals.length === 1)
  feed('点一下', 'b')
  await until(() => goals.length === 2)
  feed('进度如何', 'c')
  await until(() => actions.includes('stop'))
  assert.deepEqual(goals, ['点一下', '点一下', '进度如何'])
  assert.equal(actions.filter(op => op === 'start').length, 1)
  mode(true, false)
  mode(true, true)
  feed('late', 'd')
  await tick()
  assert.equal(actions.filter(op => op === 'start').length, 1)
})

test('silent input keeps ownership through mute and reconnect and rejects retired streams', async t => {
  const streams = [], audio = []
  const { h, mode, actions } = await desktopIsolationHarness(t, {
    enabled: true,
    createAsr(callbacks) {
      const stream = { ...callbacks, closed: false }
      streams.push(stream)
      return { append: packet => audio.push(packet), close() { stream.closed = true } }
    },
  })
  mode(true, true)
  const sendAudio = audio => h.send({ type: Input.AUDIO_APPEND, audio })
  sendAudio('first')
  h.send({ type: Input.INPUT_MUTE })
  assert.equal(streams[0].closed, true)
  sendAudio('muted')
  h.send({ type: Input.INPUT_UNMUTE })
  sendAudio('second')
  h.send({ type: Input.CONNECT, inputEnabled: true, outputEnabled: true }, {
    descriptor: { type: 'desktop', instanceId: 'desktop' },
  })
  await tick()
  assert.equal(streams[1].closed, true)
  sendAudio('third')
  assert.equal(streams.length, 3)
  assert.deepEqual(audio, ['first', 'second', 'third'])
  assert.equal(h.frontends.length, 1)
  const before = h.events.length
  for (const stream of streams.slice(0, 2)) {
    stream.onReady({ provider: 'old', model: 'old', inputSampleRate: 8000 })
    stream.onText('late instruction', 'late')
    stream.onError(new Error('retired'))
  }
  await tick()
  assert.deepEqual(h.events.slice(before), [])
  assert.deepEqual(actions, [])
  mode(false)
  assert.equal(streams[2].closed, true)
  await until(() => h.frontends.length === 2 && h.frontends[1].ready)
  sendAudio('normal')
  assert.deepEqual(h.frontends[1].audio, ['normal'])
})

test('switching the input route does not retire a running desktop task', async t => {
  const pending = Promise.withResolvers()
  let signal
  const { h, mode, actions } = await desktopIsolationHarness(t, {
    enabled: true,
    fast(request) {
      signal = request.signal
      return pending.promise
    },
  })
  h.send({ type: Input.TEXT_MESSAGE, text: 'keep working' })
  await until(() => signal)
  mode(true, true)
  await tick()
  assert.equal(signal.aborted, false)
  mode(true, false)
  await until(() => h.frontends.length === 2 && h.frontends[1].ready)
  assert.equal(signal.aborted, false)
  pending.resolve({ op: 'done', text: 'finished' })
  await until(() => actions.includes('stop'))
  assert.equal(actions.filter(op => op === 'start').length, 1)
})

// A background result is delivered only once the client reports
// playback.started. If the user interrupts before that receipt, the result was
// never heard and must be announced again at the next safe window.
const waitMs = ms => new Promise(resolve => setTimeout(resolve, ms))

async function announceResult(h, f, objectives = ['查一下明天的天气']) {
  const tasks = objectives.map(objective => h.request(objective))
  for (const task of tasks) {
    await until(() => h.runs.has(task.id))
    h.runs.get(task.id).resolve({ content: `${task.objective}：完成` })
    await h.manager.wait(task.id)
  }
  await until(() => f.deliveries.some(d => d.origin === 'announcement'))
  return {
    tasks,
    delivery: f.deliveries.find(d => d.origin === 'announcement'),
    count: () => f.deliveries.filter(d => d.origin === 'announcement').length,
    statuses: () => tasks.map(task => h.manager.get(task.id).notificationStatus),
  }
}

function emitAnnouncement(f, id, delivery, { audio = true } = {}) {
  f.emit({ type: 'response.created', response: { id }, __voiceContext: { ...delivery.context }, __voiceOrigin: 'announcement' })
  if (audio) f.emit({ type: 'response.audio.delta', response_id: id, delta: 'AAA=', sampleRate: 24000 })
}

async function answerInterruptingTurn(h, f, { cancelledResponseId } = {}) {
  f.emit({ type: 'input_audio_buffer.speech_stopped', item_id: 'user-2' })
  f.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'user-2', transcript: '顺便问一下现在几点' })
  if (cancelledResponseId) f.emit({ type: 'response.done', response: { id: cancelledResponseId, status: 'cancelled' } })
  f.emit({ type: 'response.created', response: { id: 'reply-2' } })
  f.emit({ type: 'response.audio.delta', response_id: 'reply-2', delta: 'AAA=', sampleRate: 24000 })
  f.emit({ type: 'response.done', response: { id: 'reply-2', status: 'completed' } })
  h.send({ type: 'playback.started', responseId: 'reply-2' })
  h.send({ type: 'playback.ended', responseId: 'reply-2' })
}

async function playReplayedAnnouncement(h, f, announced) {
  await until(() => announced.count() >= 2)
  const replay = f.deliveries.filter(d => d.origin === 'announcement').at(-1)
  emitAnnouncement(f, 'replay-1', replay)
  f.emit({ type: 'response.done', response: { id: 'replay-1', status: 'completed' } })
  h.send({ type: 'playback.started', responseId: 'replay-1' })
  h.send({ type: 'playback.ended', responseId: 'replay-1' })
  await until(() => announced.statuses().every(status => status === 'delivered'))
}

const interruptions = {
  speech: (h, f) => f.emit({ type: 'input_audio_buffer.speech_started', item_id: 'user-2' }),
  'stop button': h => h.send({ type: Input.INTERRUPT }),
  'typed input': h => h.send({ type: Input.TEXT_MESSAGE, text: '顺便问一下现在几点' }),
}

for (const [phase, audio] of [['while the result is being generated', false], ['while its audio is queued but not played', true]]) {
  for (const [name, interrupt] of Object.entries(interruptions)) {
    test(`replays a background result interrupted ${phase} by ${name}`, async t => {
      const h = harness(t)
      const f = await h.connect()
      const announced = await announceResult(h, f)
      if (phase !== 'while the result is being generated' || audio) {
        emitAnnouncement(f, 'result-1', announced.delivery, { audio })
      }
      await waitMs(20)
      assert.deepEqual(announced.statuses(), ['delivering'])

      interrupt(h, f)
      await waitMs(30)
      assert.deepEqual(announced.statuses(), ['delivering'], 'an unheard result is postponed, not consumed')

      await answerInterruptingTurn(h, f, { cancelledResponseId: 'result-1' })
      await playReplayedAnnouncement(h, f, announced)
      await waitMs(50)
      assert.deepEqual(announced.statuses(), ['delivered'])
    })
  }
}

test('does not replay a background result interrupted after playback started', async t => {
  const h = harness(t)
  const f = await h.connect()
  const announced = await announceResult(h, f)
  emitAnnouncement(f, 'result-1', announced.delivery)
  h.send({ type: 'playback.started', responseId: 'result-1' })
  await waitMs(20)
  assert.deepEqual(announced.statuses(), ['delivered'])

  interruptions.speech(h, f)
  h.send({ type: 'playback.cancelled', responseId: 'result-1', reason: 'user_interruption' })
  await answerInterruptingTurn(h, f, { cancelledResponseId: 'result-1' })
  await waitMs(1300)
  assert.equal(announced.count(), 1)
  assert.deepEqual(announced.statuses(), ['delivered'])
})

test('replays a queued full-duplex background result interrupted before playback started', async t => {
  const h = harness(t)
  h.provider.capabilities.concurrentVoicePlayback = true
  const f = await h.connect()
  f.capabilities = { ...f.capabilities, concurrentVoicePlayback: true }
  const announced = await announceResult(h, f)
  emitAnnouncement(f, 'result-1', announced.delivery)
  await waitMs(20)
  assert.deepEqual(announced.statuses(), ['delivering'])

  interruptions.speech(h, f)
  await waitMs(30)
  assert.deepEqual(announced.statuses(), ['delivering'])
  await answerInterruptingTurn(h, f)
  await playReplayedAnnouncement(h, f, announced)
})

test('replays every result of a batch interrupted before playback started', async t => {
  const h = harness(t)
  const f = await h.connect()
  const announced = await announceResult(h, f, ['查一下明天的天气', '查一下今天的日程'])
  emitAnnouncement(f, 'result-1', announced.delivery)
  await waitMs(20)
  // Both results share one announcement response.
  assert.deepEqual(announced.statuses(), ['delivering', 'delivering'])

  interruptions['stop button'](h, f)
  await waitMs(30)
  assert.notDeepEqual(announced.statuses(), ['delivered', 'delivered'])
  await answerInterruptingTurn(h, f, { cancelledResponseId: 'result-1' })
  await until(() => announced.count() >= 2)
  // Play replays until both results are confirmed.
  for (let i = 1; i <= 3 && !announced.statuses().every(s => s === 'delivered'); i += 1) {
    const replay = f.deliveries.filter(d => d.origin === 'announcement').at(-1)
    const id = `replay-${i}`
    emitAnnouncement(f, id, replay)
    f.emit({ type: 'response.done', response: { id, status: 'completed' } })
    h.send({ type: 'playback.started', responseId: id })
    h.send({ type: 'playback.ended', responseId: id })
    await waitMs(60)
    if (!announced.statuses().every(s => s === 'delivered')) await until(() => announced.count() >= i + 2)
  }
  assert.deepEqual(announced.statuses(), ['delivered', 'delivered'])
})

test('replays a text-only result interrupted before its response completed', async t => {
  const h = harness(t)
  const f = await h.connect({ textOnly: true, inputEnabled: false }, {
    capabilitiesNegotiated: true, capabilities: ['input.text'],
  })
  const announced = await announceResult(h, f, ['text-only work'])
  f.emit({ type: 'response.created', response: { id: 'text-result' }, __voiceOrigin: 'announcement', __voiceContext: announced.delivery.context })
  f.emit({ type: 'response.text.delta', response_id: 'text-result', delta: '结果' })
  await waitMs(20)
  assert.deepEqual(announced.statuses(), ['delivering'])

  h.send({ type: Input.TEXT_MESSAGE, text: '另一个问题' })
  await waitMs(30)
  assert.deepEqual(announced.statuses(), ['delivering'])
  f.emit({ type: 'response.done', response: { id: 'text-result', status: 'cancelled' } })
  f.emit({ type: 'response.created', response: { id: 'reply-2' } })
  f.emit({ type: 'response.text.done', response_id: 'reply-2', text: '回答' })
  f.emit({ type: 'response.done', response: { id: 'reply-2', status: 'completed' } })
  await until(() => announced.count() >= 2)
  const replay = f.deliveries.filter(d => d.origin === 'announcement').at(-1)
  f.emit({ type: 'response.created', response: { id: 'replay-1' }, __voiceOrigin: 'announcement', __voiceContext: replay.context })
  f.emit({ type: 'response.text.done', response_id: 'replay-1', text: '结果' })
  f.emit({ type: 'response.done', response: { id: 'replay-1', status: 'completed' } })
  await until(() => announced.statuses()[0] === 'delivered')
})
