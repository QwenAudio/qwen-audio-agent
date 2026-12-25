import { DesktopConversationStore } from './computer-session.mjs'
import { ComputerController } from './computer-controller.mjs'
import { createComputerModel } from './computer-model.mjs'
import { desktopChannel } from './pixel-stream.mjs'
import { randomUUID } from 'node:crypto'
import { normalizeInputParts } from '../../../shared/input-parts.mjs'
import { GatewayClientEvent, GatewayServerEvent } from '../../../shared/protocol/realtime-events.mjs'
import { GatewayClientCapability } from '../../../shared/protocol/gateway-client-protocol.mjs'
import { normalizeAudioPlaybackDiagnostics } from '../../../shared/protocol/gateway-events.mjs'
import { AnnouncementWindow } from './announcement/announcement-window.mjs'
import { normalizeClientContext } from '../conversation/frontend-agent-context.mjs'
import { realtimeEventErrorMessage } from './realtime-provider.mjs'
import { SessionTaskCoordinator } from '../orchestration/session-task-coordinator.mjs'
import { NativeDelegationRuntime } from './native-delegation-runtime.mjs'
import { createRealtimeTaskPresentation } from './realtime-task-presentation.mjs'
import { recordTaskResult } from '../conversation/task-result-projector.mjs'
import { ToolCallHandler } from '../frontend/tools/tool-call-handler.mjs'
import { buildFrontendToolContext } from '../frontend/tools/frontend-tool-context.mjs'
import { TurnTranscripts } from '../frontend/tools/turn-transcripts.mjs'
import { TurnCitations } from './turn-citations.mjs'
import { RealtimeInputRuntime } from './realtime-input-runtime.mjs'
import { acceptsPlaybackReceipt, RealtimePresentationRuntime } from './realtime-presentation-runtime.mjs'
import { RealtimeTurnState } from './realtime-turn-state.mjs'
import { clientVoiceCapabilities } from '../client/active-voice-clients.mjs'
import { RealtimeProviderSession } from './realtime-provider-session.mjs'
import { VisualInputBuffer } from './visual-input-buffer.mjs'
import { RealtimeRecoveryContext } from './realtime-recovery-context.mjs'
import { SleepController } from './sleep-controller.mjs'
import { isResponseActivityEvent, realtimeResponseId } from './response-lifecycle.mjs'
import { frontendSourceToolDefinitions } from '../frontend/tools/frontend-tool-source.mjs'
import { createGatewaySystemEventDelivery, GatewaySystemEvent } from '../delivery/gateway-system-event.mjs'
import { RealtimeAgentDeliveryRuntime } from './realtime-agent-delivery-runtime.mjs'
import { ClientActionName, ClientActionPort } from '../client/client-action-port.mjs'
import { PresenceController } from '../client/presence-controller.mjs'
import { ClientToolSource } from '../frontend/tools/client-tool-source.mjs'
import { frontendToolRegistry } from '../frontend/frontend-tools.mjs'

const MAX_PENDING_AUDIO_CHUNKS = 30
const RESPONSE_START_WATCHDOG_MS = 12000
const PERMISSION_RESPONSE_GRACE_MS = 800
const RESPONSE_CONTEXT_CLEANUP_MS = 30000
const REALTIME_STABLE_CONNECTION_MS = 10000

function playbackDiagnosticFields(event) {
  const audioDiagnostics = normalizeAudioPlaybackDiagnostics(event.audioDiagnostics)
  return audioDiagnostics ? { audioDiagnostics } : {}
}

function gatewayTurnId() {
  return `gateway_${randomUUID().replaceAll('-', '')}`
}

export function isSleepActivityEvent(event = {}) {
  return isResponseActivityEvent(event) || [
    'input_audio_buffer.speech_started',
    'input_audio_buffer.speech_stopped',
    'conversation.item.input_audio_transcription.delta',
    'conversation.item.input_audio_transcription.completed',
  ].includes(event.type)
}

// The frontend checks shouldCreate on enqueue and again before sending: decide
// once. A busy-refused request never ran, so retry it only while the
// permission is still pending.
export function permissionResponseGate({ isCandidate, hasPendingPermission, claim }) {
  let decided = null
  return ({ refused = false } = {}) => {
    if (decided === null) {
      decided = isCandidate() && hasPendingPermission()
      if (decided) claim()
    }
    return refused ? decided && hasPendingPermission() : decided
  }
}

/**
 * One frontend conversation runtime per client connection.
 * Receives decoded semantic input plus trusted identity; emits internal events.
 * It never owns a socket, protocol handshake, credential or connection lease.
 * Task policy stays in orchestration; providers, turns and playback stay here.
 */
export function createRealtimeSessionRuntime({
  ownerId, sessionId, send, logger: connectionLogger, observers,
  voiceAccess, actionCapabilities, initialInputSuspension = null,
  onTaskEvent, onResponseDone = () => {},
  frontendToolSourcesReady = Promise.resolve(),
  memoryService, sessionDigests, notesStore,
  taskManager, taskOperations, backendRuntime, backendAvailability, backendComputerUse,
  respondAuthorization, respondInput, permissionPolicy,
  inputAssets, conversationSync, config, realtimeProviderRegistry,
  defaultRealtimeProvider, realtimeFrontendFactory,
  frontendRetrieval, frontendKnowledge, frontendToolSources,
  spawnThinkingDescription, taskAnnouncementFactory,
  computerPort = process.platform === 'darwin' && ['0', '1'].includes(process.env.QWEN_AUDIO_COMPUTER_USE)
    ? process.parentPort : null,
  computerModelFactory = createComputerModel,
  desktopConversations = new DesktopConversationStore(),
}) {
  let closed = false
  let started = false
  let presentationRuntime
  let desktopController
  let computerState = null
  let modeEnabled = Boolean(computerPort) && process.env.QWEN_AUDIO_COMPUTER_USE !== '0'
  const dualBrain = () => modeEnabled && descriptor.type === 'desktop'
    && realtimeSession?.adapterKey === 'dashscope'
  // DashScope streams replacement snapshots, not concatenated tokens. Keep
  // desktop input separate from the speaker's accept/discard decision.
  let computerDraft, spokenTurn, speechGeneration = 0
  const stopComputer = reason => {
    computerDraft = spokenTurn = undefined
    void desktopController?.close(reason).catch(() => {})
    desktopController = undefined
    computerState = null
  }
  const computerEvent = event => {
    if (event.role !== 'user' || event.type !== GatewayServerEvent.TRANSCRIPT_FINAL) return
    const active = () => !closed && dualBrain() && !inputSuspended && !inputCollecting
      && !sleeping && !waking && voiceAccess.isActive() && outputEnabled
    if (!active()) return
    const onError = error => {
      if (!closed) send({ type: GatewayServerEvent.ERROR, message: 'Computer Use: ' + error.message })
    }
    try {
      desktopController ||= new ComputerController({
        conversation: desktopConversations.select(ownerId, sessionId, connectionLogger),
        infer: computerModelFactory(), host: desktopChannel(computerPort),
        onError, active, logger: connectionLogger,
        // Never speak model-provided task text. Only a fixed request to repeat
        // is allowed to enqueue audio, and only while this result is current.
        publish: state => {
          if (!active()) return
          const { phase, text, summary } = state
          const clarify = phase === 'paused' && state.reason === 'needs_input'
          const next = { phase }
          if (phase === 'running' || phase === 'checking') {
            next.summary = summary || computerState?.summary
          } else if (phase === 'reported' || phase === 'paused') {
            next.text = clarify ? '我没听清，能再说一遍吗？' : text
          }
          if (computerState?.phase === phase && computerState.summary === next.summary
            && computerState.text === next.text) return
          computerState = next
          realtimeSession.updateAgentContext({ computerState })
          if (clarify && !computerDraft && realtimeSession.frontend?.speak) {
            const generation = speechGeneration
            const shouldSpeak = () => active() && computerState === next
              && generation === speechGeneration && !turns.userSpeaking
            void realtimeSession.frontend.speak(next.text, 'agent', { turnId: gatewayTurnId() }, { shouldSpeak })
              .then(result => connectionLogger.info('computer_use.clarification', {
                completed: result?.completed === true, skipped: result?.skipped === true,
              })).catch(() => connectionLogger.warn('computer_use.clarification_failed', {}))
          }
        },
      })
      const task = desktopController.receive(event)
      if (task) void task.then(() => sleepController?.recordActivity())
    } catch (error) {
      connectionLogger.warn('computer_use.exit', { reason: 'initialization_error', round: 0, actionCount: 0 })
      onError(error)
    }
  }
  const emit = event => {
    if (closed) return
    if (event.type === GatewayServerEvent.PLAYBACK_CLEAR) {
      presentationRuntime?.clearPlayback({ reason: event.reason })
    }
    if (modeEnabled && event.role === 'user' && dualBrain()) {
      if (event.type === GatewayServerEvent.TRANSCRIPT_DELTA && computerDraft && computerDraft.turnId === event.turnId) {
        computerDraft.content = event.content
        computerDraft.updates++
      } else if (event.type === GatewayServerEvent.TRANSCRIPT_FINAL) {
        if (computerDraft?.turnId === event.turnId) computerDraft = undefined
        // Ignore punctuation-only changes. A substantive revision can steer
        // the same running task but must never launch it a second time.
        const sameTurn = spokenTurn && spokenTurn.turnId === event.turnId
        const duplicate = sameTurn && spokenTurn.content.replace(/[。！？，,.!?\s]+$/u, '')
          === event.content.replace(/[。！？，,.!?\s]+$/u, '')
        connectionLogger.info('computer_use.transcript', {
          turnId: event.turnId, characters: event.content.length,
          source: duplicate ? 'duplicate' : sameTurn ? 'revision' : 'final',
        })
        if (!duplicate) computerEvent(event)
        if (sameTurn) spokenTurn = undefined
      } else if (event.type === GatewayServerEvent.TRANSCRIPT_DISCARD) {
        if (computerDraft?.turnId === event.turnId) computerDraft = undefined
        if (spokenTurn?.turnId === event.turnId) spokenTurn = undefined
      }
    }
    send(event)
  }
  let inputEnabled = false
  let externalInput = false
  let externalAudioInput = false
  let inputCollecting = false
  const realtimeEventListeners = new Set()
  const pendingProviderInputs = new Map()
  let outputEnabled = false
  // Set only by host arbitration. Unlike inputEnabled (which the client
  // declares about itself) this means the client has been ordered to stop
  // capturing, so nothing here may re-enable audio on its own.
  let inputSuspended = initialInputSuspension?.suspended === true
  let nonVoiceClient = false
  let playbackReceipts = true
  let descriptor = { type: 'unknown', instanceId: null }
  let responseTurnCandidate = null
  let responseStartWatchdog = null
  let permissionResponseTimer = null
  let sleeping = false
  let waking = false
  let sleepController
  const clientActionCapabilities = new Set()
  const toolScope = new AbortController()
  const clientActions = new ClientActionPort({
    send: emit,
    getCapabilities: () => [...clientActionCapabilities],
    capabilityForAction: name => clientTools.supportsAction(name) ? 'client.tools' : actionCapabilities[name],
  })
  const clientTools = new ClientToolSource({
    actions: clientActions,
    reservedNames: [
      ...frontendToolRegistry.names(),
      ...frontendSourceToolDefinitions(frontendToolSources).map(tool => tool.function.name),
    ],
  })
  // Never mutate the shared host sources: offered client tools belong only to
  // this connection and disappear on disconnect/takeover.
  const sessionToolSources = [...frontendToolSources, clientTools]
  const presenceController = new PresenceController({
    clientActions,
    beforeSleep: async () => {
      inputEnabled = false
      realtimeSession.clearPendingAudio()
      syncProviderInputMute()
    },
    onSleeping: () => enterSleep(),
    onFailure: ({ error }) => connectionLogger.warn('presence.sleep_failed', {
      code: String(error?.code || 'client_action_failed'),
      error: String(error?.message || error),
    }),
  })
  const announcementWindow = new AnnouncementWindow()
  let clientContext = normalizeClientContext()
  let sessionAssistantProfile = ''
  let sessionOutputVoice = ''
  const turns = new RealtimeTurnState()
  const transcripts = new TurnTranscripts()
  const turnCitations = new TurnCitations()
  let realtimeSession
  let nativeDelegations
  // Only opted-in protocols need a cloud mute for client sleep. Derive their
  // state from all input gates so wake/unmute event ordering cannot reopen it.
  const syncProviderInputMute = requestedMuted => {
    const sleepAware = realtimeSession.provider()?.capabilities?.inputMuteOnSleep === true
    if (!sleepAware && requestedMuted === undefined) return
    const muted = sleepAware ? sleeping || inputSuspended || !inputEnabled : requestedMuted
    if (!sleepAware || muted !== realtimeSession.inputMuted) realtimeSession.setInputMuted(muted)
  }
  let visualInput
  const clearVisualInput = () => {
    realtimeSession?.clearPendingImage?.()
    visualInput?.reset?.()
  }
  const agentDeliveries = new RealtimeAgentDeliveryRuntime({
    getFrontend: () => realtimeSession?.frontend,
    isDeliveryBlocked: delivery => (
      closed
      || inputCollecting
      || !realtimeSession?.ready
      || (delivery.mode !== 'context' && (sleeping || waking || !outputEnabled))
    ),
  })
  const observeSessionAudio = event => observers.emit('onAudio', {
    ownerId, sessionId, event, logger: connectionLogger,
  })
  // Recovery changes only the provider-facing history projection, never the
  // visible/durable conversation or backend work.
  const realtimeRecoveryContext = new RealtimeRecoveryContext()
  let contentRecoveryGeneration = 0
  const frontendRecentMessages = () => realtimeRecoveryContext.project(
    conversationSync.frontendContext({ ownerId, sessionId }),
  )
  const getAgentContext = () => ({
    client: clientContext,
    computerState,
    frontend: {
      ...(dualBrain() ? { dualBrain: true } : {}),
      ...(spawnThinkingDescription ? { spawnThinkingDescription } : {}),
      ...(backendComputerUse ? { computerUse: true } : {}),
      ...buildFrontendToolContext({
        disabledTools: config.frontendDisabledTools || [],
        backendAvailability,
        frontendRetrieval,
        frontendKnowledge,
        memoryService,
        sessionDigests,
        permissionPending: taskCoordinator.hasPendingPermission(),
        inputPending: taskCoordinator.hasPendingInput(),
      }),
      tools: frontendSourceToolDefinitions(sessionToolSources),
    },
    memories: memoryService?.list(ownerId, { limit: 64 }) || [],
    recentMessages: frontendRecentMessages(),
    ...(sessionAssistantProfile
      ? { assistantProfile: sessionAssistantProfile }
      : {}),
  })
  const taskCoordinator = new SessionTaskCoordinator({
    taskManager,
    ownerId,
    sessionId,
    retryMs: config.announcementQuietMs,
    presentation: createRealtimeTaskPresentation({
      getState: () => ({
        ready: realtimeSession?.ready === true,
        outputEnabled: outputEnabled && !dualBrain(), sleeping, waking,
        nativeTaskDelivery: realtimeSession?.provider()?.capabilities?.nativeDelegation === true,
        notificationDeliverySupported: realtimeSession?.frontend?.capabilities?.clientResponses !== false
          && (nonVoiceClient || playbackReceipts),
        windowBlocked: announcementWindow.isBlocked(),
        busy: turns.userSpeaking || announcementWindow.isBlocked(),
      }),
      getFrontend: () => realtimeSession?.frontend,
      deliveryRuntime: agentDeliveries,
      updateContext: () => realtimeSession.updateAgentContext(getAgentContext()),
      cancelPermission: id => presentationRuntime.cancelPermission(id),
      taskAnnouncementFactory,
      config,
      onError: message => emit({ type: 'error', message }),
      onProgressError: error => connectionLogger.warn('progress.injection_failed', {
        error: error.message,
      }),
      onPresentRequest: requestId => {
        if (realtimeSession.frontend?.capabilities?.concurrentVoicePlayback) turns.noteRequest(requestId)
      },
    }),
    onTaskEvent,
    onResult: task => recordTaskResult({ conversationSync, ownerId, sessionId, task }),
    onWake: () => wakeFromSleep(),
  })
  const { results: announcements, progress: progressAnnouncements } = taskCoordinator.announcements
  const reportFrontendError = error => {
    if (error?.realtimeConnectionReported) return
    if (error) error.realtimeConnectionReported = true
    emit({ type: GatewayServerEvent.ERROR, message: error?.message || String(error) })
  }
  realtimeSession = new RealtimeProviderSession({
    providerRegistry: realtimeProviderRegistry,
    defaultProvider: defaultRealtimeProvider,
    getAgentContext,
    getSessionOptions: () => ({
      ...(sessionOutputVoice ? { voice: sessionOutputVoice } : {}),
    }),
    shouldReconnect: () => inputEnabled || outputEnabled,
    onEvent: event => handleEvent(event),
    onDiagnostic: diagnostic => {
      const { event, ...fields } = diagnostic
      const delegationUpdate = ['realtime.delegation.update_sent', 'realtime.delegation.update_acknowledged'].includes(event)
      if (delegationUpdate && fields.updateKind === 'progress') {
        connectionLogger.debug(event, fields)
        return
      }
      const informational = ['realtime.response_requested', 'realtime.response_started', 'realtime.audio.transport'].includes(event)
        || delegationUpdate
        || (event === 'realtime.transport_closed' && fields.code === 1000)
      if (informational) connectionLogger.info(event, fields)
      else connectionLogger.warn(event, fields)
    },
    onResponseSettled: ({ origin, context, outcome }) => {
      if (origin !== 'agent' || outcome.completed) return
      // A tool continuation may end before receiving any response event. Do
      // not leave the user turn blocking permissions/results indefinitely.
      announcementWindow.responseDone({ turnId: context.turnId, origin, failed: true })
      taskCoordinator.announcePendingPermissions()
      taskCoordinator.announcePendingInputs()
      announcements.flush()
    },
    onConnected: () => {
      nativeDelegations?.syncTaskState()
      taskCoordinator.announcePendingPermissions()
      taskCoordinator.announcePendingInputs()
    },
    onReady: createdFrontend => {
      const resumedFromSleep = waking
      waking = false
      if (outputEnabled) taskCoordinator.claimPendingNotifications()
      emit({
        type: GatewayServerEvent.VOICE_READY,
        inputSampleRate: createdFrontend.provider.inputSampleRate,
        provider: createdFrontend.provider.provider || createdFrontend.provider.key,
        providerLabel: createdFrontend.provider.label,
        ...(createdFrontend.capabilities?.interruptionPlaysOut ? { interruptionPlaysOut: true } : {}),
        ...(createdFrontend.capabilities?.pacedOutputAudio ? { pacedOutputAudio: true } : {}),
      })
      sleepController.recordActivity()
      progressAnnouncements.flush()
      if (resumedFromSleep) {
        emit({
          type: GatewayServerEvent.VOICE_SLEEP,
          state: 'awake',
        })
        taskCoordinator.announcePendingPermissions()
        taskCoordinator.announcePendingInputs()
        taskCoordinator.claimPendingNotifications()
        announcements.flush()
      }
    },
    onDisconnected: () => {
      computerDraft = spokenTurn = undefined
      nativeDelegations?.detach()
      pendingProviderInputs.clear()
      for (const listener of realtimeEventListeners) listener({ type: 'session.disconnected' })
      taskCoordinator.resetPresentation()
      clearVisualInput()
      clearResponseCandidate()
      announcementWindow.reset()
      emit({
        type: GatewayServerEvent.VOICE_STATE,
        state: 'idle',
      })
    },
    onReconnected: () => {
      announcements.flush()
      progressAnnouncements.flush()
    },
    onConnectionState: event => emit({
      type: GatewayServerEvent.VOICE_CONNECTION,
      ...event,
    }),
    onError: reportFrontendError,
    onReconnectError: error => emit({
      type: GatewayServerEvent.ERROR,
      message: `实时语音连接恢复失败：${error.message}`,
    }),
    logger: connectionLogger,
    maxPendingAudioChunks: MAX_PENDING_AUDIO_CHUNKS,
    stableConnectionMs: REALTIME_STABLE_CONNECTION_MS,
    ...(realtimeFrontendFactory
      ? { createFrontend: realtimeFrontendFactory }
      : {}),
  })
  nativeDelegations = new NativeDelegationRuntime({
    taskManager, taskOperations, ownerId, sessionId, backendAvailability, inputAssets,
    getFrontend: () => realtimeSession.frontend,
    getTurn: () => turns.committed(),
    getInputContext: itemId => turns.resolveInput(itemId, { fallbackToCurrent: false }),
    onResult: task => recordTaskResult({ conversationSync, ownerId, sessionId, task }),
    onPresentRequest: requestId => turns.noteRequest(requestId),
    onError: (error, fields = {}) => {
      connectionLogger.warn('realtime.delegation.delivery_failed', { ...fields,
        ...(typeof error.requestId === 'string' ? { requestId: error.requestId } : {}),
        ...(typeof error.eventType === 'string' ? { eventType: error.eventType } : {}),
        ...(typeof error.code === 'string' ? { errorCode: error.code } : {}),
        ...(Number.isFinite(error.elapsedMs) ? { elapsedMs: error.elapsedMs } : {}),
        error: error.message })
      emit({ type: GatewayServerEvent.ERROR, message: `Live 任务消息未确认送达：${error.message}` })
    },
  })
  visualInput = new VisualInputBuffer({
    onFrame: image => realtimeSession.appendImage(image),
  })
  const onComputerMode = ({ data }) => {
    if (closed || data?.type !== 'computer-mode') return
    const reason = data.reason === 'emergency_stop' ? 'emergency_stop' : 'mode_off'
    // An off/on cycle can happen while the desktop socket is disconnected.
    const changed = data.generation !== undefined && desktopConversations.generation !== undefined
      && desktopConversations.generation !== data.generation
    if (data.generation !== undefined) desktopConversations.generation = data.generation
    if (!data.enabled || changed) desktopConversations.reset(reason, connectionLogger)
    if (data.enabled === modeEnabled && !changed) return
    modeEnabled = data.enabled === true
    if (modeEnabled) connectionLogger.info('computer_use.models', {
      fast: process.env.QWEN_AUDIO_COMPUTER_FAST_MODEL,
      slow: process.env.QWEN_AUDIO_COMPUTER_SLOW_MODEL,
    })
    if (!modeEnabled || changed) stopComputer(reason)
    if (descriptor.type === 'desktop') {
      if (modeEnabled) desktopConversations.select(ownerId, sessionId, connectionLogger)
      clearVisualInput()
      // session.update replaces instructions and the tool list atomically.
      // Off restores the original profile and drops every desktop-only rule.
      realtimeSession.updateAgentContext(getAgentContext())
      if (!modeEnabled) {
        taskCoordinator.claimPendingNotifications()
        announcements.flush()
      }
    }
  }
  computerPort?.on('message', onComputerMode)
  computerPort?.postMessage({ type: 'computer-mode-query' })
  const applyInputSuspension = status => {
    if (closed) return
    const suspend = status.suspended === true
    if (suspend === inputSuspended) return
    inputSuspended = suspend
    if (suspend) {
      stopComputer('input_suspended')
      // Buffered audio predates the suspension and is no longer wanted.
      realtimeSession.clearPendingAudio()
      syncProviderInputMute(true)
      clearVisualInput()
      sleepController?.disable()
      realtimeSession.cancelResponse()
      emit({ type: GatewayServerEvent.PLAYBACK_CLEAR, reason: 'input_suspended' })
      emit({
        type: GatewayServerEvent.INPUT_SUSPEND,
        owner: status.owner,
        reason: status.reason,
        expiresAt: status.expiresAt,
      })
      return
    }
    if (inputEnabled) syncProviderInputMute(false)
    emit({ type: GatewayServerEvent.INPUT_RESUME })
  }
  const deactivate = holder => {
    if (closed) return
    sleeping = false
    waking = false
    presenceController.wake()
    sleepController?.disable()
    releaseVoiceClient()
    clearVisualInput()
    announcementWindow.reset()
    announcements.pause()
    realtimeSession.close({ notifyDisconnected: true })
    emit({ type: 'playback.clear' })
    emit({
      type: 'voice.deactivated',
      holder: holder || null,
    })
  }
  const activateVoiceClient = ({
    enableInput = true,
    enableOutput = true,
  } = {}) => {
    const result = voiceAccess.claim()
    inputEnabled = result.granted && enableInput
    outputEnabled = result.granted && enableOutput
    voiceAccess.changed()
    return result.granted
  }
  const releaseVoiceClient = () => {
    stopComputer('voice_released')
    inputEnabled = false
    outputEnabled = false
    progressAnnouncements.clear()
    if (voiceAccess.release()) {
      voiceAccess.changed()
    }
  }
  const toolCallTimings = new Map()
  // Client-side edits are not present in the model's conversation. Refresh
  // the owner's live memory snapshot after persistence, including deletion.
  // Same-session tool writes already return the new documents to the model;
  // retain their existing cache-only path to avoid a redundant prompt update.
  const unsubscribeMemory = typeof memoryService?.subscribe === 'function'
    ? memoryService.subscribe(event => {
        if (event.ownerId !== ownerId) return
        // Persistence changes invalidate the client view regardless of their
        // source or whether this session needs a model-instruction refresh.
        emit({ type: GatewayServerEvent.MEMORY_CHANGED })
        realtimeSession.updateAgentContext({
          memories: memoryService.list(ownerId, { limit: 64 }),
        }, {
          refreshSession: event.source !== 'realtime-tool' || event.sessionId !== sessionId,
        })
      })
    : () => {}
  // Full duplex: only a turn that began after the Gateway asked answers a request.
  const answersRequest = (turnId, requestId) => (
    !realtimeSession.frontend?.capabilities?.concurrentVoicePlayback
    || turns.beganAfterRequest(turnId, requestId)
  )
  const toolCalls = new ToolCallHandler({
    taskManager,
    taskOperations,
    ownerId,
    sessionId,
    transcripts,
    getFrontend: () => realtimeSession.frontend,
    getTurnId: () => turns.committedTurnId,
    getTurnGeneration: () => turns.committedTurnGeneration,
    isUserTurnSinceBoundary: context => turns.isUserTurnSinceBoundary(context),
    userTurnBeganAfter: (laterId, turnId) => turns.beganAfterTurn(laterId, turnId),
    answersRequest,
    memoryService,
    notesStore,
    getClientContext: () => clientContext,
    getConversationContext: () => conversationSync.frontendContext({
      ownerId,
      sessionId,
    }),
    // 记忆写入只刷新缓存，不重发 session.update：改 instructions 等于改 prompt
    // 前缀，会让整场会话的前缀缓存失效，而用户刚说过的内容本来就在上下文里，
    // 不必靠 instructions 再讲一遍。新值在下一个新会话生效。
    onMemoryChanged: () => {
      realtimeSession.updateAgentContext({
        memories: memoryService?.list(ownerId, { limit: 64 }) || [],
      }, { refreshSession: false })
      if (typeof memoryService?.subscribe !== 'function') {
        emit({ type: GatewayServerEvent.MEMORY_CHANGED })
      }
    },
    backendRuntime,
    backendAvailability,
    respondAuthorization,
    respondInput,
    permissionPolicy,
    // The permission decision was accepted locally but never reached the
    // backend: the authorization is still pending there, so clear the
    // announced mark and let the standard re-announce path ask again.
    onPermissionDeliveryFailed: ({ authorizationId, error }) => {
      connectionLogger.warn('permission.delivery_failed', {
        authorizationId,
        error,
      })
      if (realtimeSession.frontend?.capabilities?.nativeDelegation) nativeDelegations.retryPermission(authorizationId)
      else taskCoordinator.retryPermission(authorizationId)
    },
    onToolResultReady: ({ callId, turnId, toolName, failed, errorCode }) => {
      const timing = toolCallTimings.get(callId)
      if (!timing || timing.resultReady) return
      timing.resultReady = true
      connectionLogger.info('realtime.tool_call.result_ready', {
        ...timing.fields,
        turnId: turnId || timing.fields.turnId,
        toolName: toolName || timing.fields.toolName,
        failed: failed === true,
        ...(errorCode ? { errorCode } : {}),
        durationMs: Math.max(0, Date.now() - timing.startedAt),
      })
    },
    onToolResponseFailed: context => {
      connectionLogger.warn('realtime.tool_follow_up.failed', context)
      presentationRuntime.failToolResponse(context)
    },
    onToolCallDebug: event => {
      const { startedAt: _startedAt, ...publicEvent } = event || {}
      emit({
        type: GatewayServerEvent.TOOL_CALL,
        ...publicEvent,
      })
    },
    onAgentActivity: activity => emit({
      type: GatewayServerEvent.AGENT_ACTIVITY,
      ...activity,
    }),
    inputAssets,
    frontendRetrieval,
    frontendKnowledge,
    disabledTools: config.frontendDisabledTools || [],
    frontendToolSources: sessionToolSources,
    externalToolContext: {
      ownerId,
      sessionId,
      signal: toolScope.signal,
      supportsClientAction: name => clientActions.supports(name),
      requestClientAction: (name, args, options) => clientActions.request(name, args, {
        ...options,
        signal: options?.signal || toolScope.signal,
      }),
      registerInputs: (parts, turnId) => inputAssets.metadataForParts(inputAssets.registerParts({
        ownerId, sessionId, turnId, parts: normalizeInputParts(parts),
      })),
      deliver: (delivery, options) => agentDeliveries.deliver(delivery, options),
    },
    turnCitations,
    sessionDigests,
  })
  const clearResponseWatchdog = () => {
    clearTimeout(responseStartWatchdog)
    responseStartWatchdog = null
  }
  const clearResponseCandidate = () => {
    clearResponseWatchdog()
    clearTimeout(permissionResponseTimer)
    permissionResponseTimer = null
    responseTurnCandidate = null
  }

  const ensurePermissionResponseFor = context => {
    clearTimeout(permissionResponseTimer)
    const hasPendingPermission = () => (realtimeSession.frontend?.capabilities?.concurrentVoicePlayback
      ? taskCoordinator.activeTasks().some(({ authorization }) => (
        authorization?.status === 'pending' && turns.beganAfterRequest(context.turnId, authorization.id)
      ))
      : taskCoordinator.hasPendingPermission())
    if (!hasPendingPermission()) return
    permissionResponseTimer = setTimeout(() => {
      permissionResponseTimer = null
      realtimeSession.frontend?.ensureResponse({
        turnId: context.turnId,
        turnGeneration: context.turnGeneration,
      }, {
        shouldCreate: permissionResponseGate({
          isCandidate: () => responseTurnCandidate === context,
          hasPendingPermission,
          claim: clearResponseCandidate,
        }),
      }).catch(error => emit({
        type: 'error',
        message: `暂时无法处理权限回答：${error.message}`,
      }))
    }, PERMISSION_RESPONSE_GRACE_MS)
    permissionResponseTimer.unref?.()
  }
  const expectResponseFor = context => {
    clearResponseCandidate()
    responseTurnCandidate = context
    responseStartWatchdog = setTimeout(() => {
      if (responseTurnCandidate !== context) return
      clearResponseCandidate()
      // The turn is given up: Gateway requests no longer wait for its reply.
      announcementWindow.responseDone({ turnId: context.turnId, failed: true })
      // A full-duplex model may leave a turn unanswered: not a stall.
      if (realtimeSession.frontend?.capabilities?.concurrentVoicePlayback) {
        if (!turns.userSpeaking) emit({ type: 'voice.state', state: 'idle', turnId: context.turnId, origin: 'model' })
        return
      }
      emit({
        type: 'error',
        message: '实时模型没有开始回复，语音连接已自动恢复，请再说一次。',
      })
      emit({
        type: 'voice.state',
        state: 'idle',
        turnId: context.turnId,
        origin: 'model',
      })
      realtimeSession.reconnect().catch(error => emit({
        type: 'error',
        message: error.message,
      }))
    }, realtimeSession.frontend?.provider.responseStartTimeoutMs
      ?? RESPONSE_START_WATCHDOG_MS)
    responseStartWatchdog.unref?.()
  }

  const inputs = new RealtimeInputRuntime({
    ownerId,
    sessionId,
    turns,
    transcripts,
    inputAssets,
    conversationSync,
    announcementWindow,
    announcements,
    send: event => emit(event),
    getFrontend: () => realtimeSession.frontend,
    ensureFrontend: () => realtimeSession.ensure(),
    submitUserInput: async (parts, context) => {
      const frontend = realtimeSession.frontend
      if (!frontend?.capabilities?.nativeDelegation || frontend.capabilities.automaticUserResponses) {
        return frontend.sendUserInput(parts, context)
      }
      // Services without native typed requests leave execution to the local
      // backend. Mirror context without creating a second cloud delegation.
      await frontend.appendUserInputContext(parts)
      if (!nativeDelegations.handleUserInput({ parts, context })) {
        throw new Error('未受理本次输入，请检查后台任务或连接状态。')
      }
      expectResponseFor(context)
      return { delegated: true }
    },
    clearResponseCandidate,
    expectResponseFor,
    shouldEnsurePermissionResponse: context => responseTurnCandidate === context,
    ensurePermissionResponseFor,
    reportFrontendError,
    onSpeechStarted: fields => {
      if (dualBrain()) {
        speechGeneration++
        computerDraft = { turnId: fields.turnId, content: '', updates: 0 }
        spokenTurn = undefined
        realtimeSession.updateAgentContext({ computerState }, { refreshSession: 'speechStart' })
      }
      connectionLogger.info('realtime.provider.speech_started', fields)
      observeSessionAudio({ type: 'speech_started', ...fields })
    },
    onSpeechStopped: fields => {
      connectionLogger.info('realtime.provider.speech_stopped', fields)
      observeSessionAudio({ type: 'speech_stopped', ...fields })
      const draft = computerDraft
      if (!dualBrain() || !draft || draft.turnId !== fields.turnId) return
      computerDraft = undefined
      connectionLogger.info('computer_use.transcript', {
        turnId: fields.turnId, source: draft.content ? 'stream' : 'no_stream_text',
        updates: draft.updates, characters: draft.content.length, reason: fields.reason,
      })
      if (!draft.content) return
      spokenTurn = draft
      computerEvent({ type: GatewayServerEvent.TRANSCRIPT_FINAL, role: 'user',
        turnId: draft.turnId, content: draft.content })
    },
  })

  presentationRuntime = new RealtimePresentationRuntime({
    ownerId,
    sessionId,
    turns,
    conversationSync,
    announcementWindow,
    announcements,
    toolCalls,
    send: event => emit(event),
    getFrontend: () => realtimeSession.frontend,
    getOutputEnabled: () => outputEnabled,
    getNonVoiceClient: () => nonVoiceClient,
    getPlaybackReceipts: () => playbackReceipts && outputEnabled,
    getResponseTurnCandidate: () => responseTurnCandidate,
    clearResponseCandidate,
    clearResponseWatchdog,
    announcementQuietMs: config.announcementQuietMs,
    responseContextCleanupMs: RESPONSE_CONTEXT_CLEANUP_MS,
    turnCitations,
  })

  taskCoordinator.start()

  const handleEvent = event => {
    if (closed) return
    if (event.type === 'input_audio_buffer.speech_started') {
      pendingProviderInputs.set(event.item_id, { events: [event], suppressed: externalInput, ended: false })
    } else if (inputs.handles(event)) {
      const pending = pendingProviderInputs.get(event.item_id)
      if (pending) {
        pending.events = pending.events.filter(previous => previous.type !== event.type)
        pending.events.push(event)
        if (event.type === 'input_audio_buffer.speech_stopped') {
          pending.ended = true
          if (event.reason === 'turn_invalid') pendingProviderInputs.delete(event.item_id)
        }
      }
    }
    let cancelAutomaticResponse = false
    if (event.type === 'response.created' && !event.__voiceContext?.turnId) {
      for (const [id, pending] of pendingProviderInputs) {
        if (!pending.ended) continue
        cancelAutomaticResponse ||= pending.suppressed
        pendingProviderInputs.delete(id)
      }
      cancelAutomaticResponse ||= externalInput
      if (cancelAutomaticResponse) event.__voiceContext = { ...event.__voiceContext, suppressed: true }
    }
    for (const listener of realtimeEventListeners) listener(event)
    if (event.type === 'delegation.created') {
      if (!inputCollecting && !externalInput) nativeDelegations.handle(event)
      return
    }
    if (externalInput && inputs.handles(event)) return
    if ((inputCollecting && isResponseActivityEvent(event))
      || (externalInput && event.type === 'response.created' && !event.__voiceContext?.turnId)) {
      event.__voiceContext = { ...event.__voiceContext, suppressed: true }
    }
    // A late final may finish an existing presentation, never create a new turn
    // after its original response context has already expired or been removed.
    if (event.__voiceLateFinal && !presentationRuntime.has(realtimeResponseId(event))) return
    if (isSleepActivityEvent(event)) sleepController?.recordActivity()
    if (isResponseActivityEvent(event)) presentationRuntime.begin(event)
    if (cancelAutomaticResponse) realtimeSession.cancelResponse()
    if (inputs.handleProviderEvent(event)) return
    const responseFailed = event.type === 'response.done' && event.response?.status === 'failed'
    // Terminal handling may remove or suppress the context; retain its original
    // identity for error reporting and content-safety recovery afterwards.
    const responseContext = responseFailed ? presentationRuntime.get(realtimeResponseId(event)) : null
    const failedContext = responseContext ? { ...responseContext } : null
    if (event.type === 'response.done') {
      const responseId = realtimeResponseId(event)
      const context = presentationRuntime.get(responseId)
      if (event.response?.status === 'completed' && context?.origin === 'model') {
        realtimeRecoveryContext.recordSuccessfulTurn()
      }
      connectionLogger.info('realtime.response.done', {
        responseId,
        turnId: context?.turnId || '',
        status: event.response?.status || '',
        hasAudio: Boolean(context?.hasAudio),
        hasFunctionCall: Boolean(context?.hasFunctionCall),
        suppressed: Boolean(context?.suppressed),
      })
      if (responseFailed) {
        connectionLogger.warn('realtime.response.failed', {
          provider: realtimeSession.providerKey,
          responseId,
          turnId: context?.turnId || '',
          errorMessage: realtimeEventErrorMessage(event),
        })
      }
    }
    if (event.type === 'response.function_call_arguments.done') {
      if (dualBrain()) return
      const id = realtimeResponseId(event)
      const callContext = presentationRuntime.get(id)
        || { turnId: '', turnGeneration: -1 }
      const callFields = {
        responseId: id,
        callId: event.call_id || event.item?.call_id || '',
        toolName: event.name || event.item?.name || '',
        turnId: callContext.turnId || '',
      }
      connectionLogger.info('realtime.tool_call.received', callFields)
      presentationRuntime.markFunctionCall(id)
      const startedAt = Date.now()
      toolCallTimings.set(callFields.callId, {
        fields: callFields,
        startedAt,
        resultReady: false,
      })
      toolCalls.handle(event, {
        ...callContext, responseId: id,
        ...(inputCollecting || callContext.suppressed ? { turnGeneration: -1 } : {}),
      })
        .catch(error => {
          connectionLogger.warn('realtime.tool_call.failed', {
            ...callFields,
            durationMs: Math.max(0, Date.now() - startedAt),
            error,
          })
          emit({ type: 'error', message: error.message })
        })
        .finally(() => toolCallTimings.delete(callFields.callId))
    } else if (presentationRuntime.handle(event)) {
      // Alternative transports distinguish generation from audio delivery.
      // Existing client events stay unchanged.
      if (event.type === 'response.done') {
        onResponseDone({
          id: realtimeResponseId(event),
          status: event.response?.status || 'unknown',
        })
      }
      // A failed response is also an error, not only a playback terminal.
      // Cancelled/incomplete and superseded responses remain silent.
      if (!responseFailed || failedContext?.suppressed) return
    }
    if (event.type === 'error' || responseFailed) {
      // A response refused by a busy single-slot provider is retried by the
      // frontend transparently; nothing user-facing happened.
      if (event.__voiceRetried) return
      const errorMessage = realtimeEventErrorMessage(event)
      const providerError = realtimeSession.classifyError(errorMessage)
      const recoverableInactivity = providerError === 'inactivity'
      const errorOrigin = event.__voiceOrigin || failedContext?.origin
      // A local or otherwise capacity-bounded provider can still be draining
      // the previous Session. Its close event drives the shared reconnect
      // backoff, so this transient refusal is neither a response failure nor
      // a user-facing error.
      if (providerError === 'capacity_busy') return
      const permissionSpeechCollision = (
        errorOrigin === 'permission'
        && providerError === 'input_busy'
      )
      if (permissionSpeechCollision) {
        taskCoordinator.scheduleRetry()
        return
      }
      // 取消撞上已完成响应的良性竞态:提供方回"无进行中响应",对用户无意义,
      // 也不应触发失败簿记(此时本就没有响应在跑)。
      const benignCancelRace = providerError === 'no_active_response'
      if (benignCancelRace) return
      if (providerError === 'content_safety') {
        const recentMessages = conversationSync.frontendContext({ ownerId, sessionId })
        const restoring = ['restore', 'session'].includes(errorOrigin)
        const rejectedContext = restoring ? {} : (
          failedContext || presentationRuntime.get(realtimeResponseId(event)) || {
            turnId: turns.committedTurnId || turns.turnId,
          }
        )
        const generation = ++contentRecoveryGeneration
        const canRecover = realtimeRecoveryContext.beginRecovery(rejectedContext, recentMessages)
        clearResponseCandidate()
        if (!responseFailed) presentationRuntime.failResponse(event)
        emit({
          type: GatewayServerEvent.PLAYBACK_CLEAR,
          reason: 'provider_content_safety',
        })
        emit({
          type: GatewayServerEvent.VOICE_STATE,
          state: 'idle',
          origin: 'model',
        })
        connectionLogger.warn('realtime.content_safety_recovery', {
          provider: realtimeSession.providerKey,
          excludedTurnId: rejectedContext.turnId || '',
          origin: errorOrigin || 'response',
          errorMessage,
          responseId: realtimeResponseId(event),
          attempt: realtimeRecoveryContext.attempts,
          canRecover,
        })
        if (!canRecover) {
          const message = '语音服务持续拒绝当前上下文，自动恢复已停止。请检查服务配置或新建对话后重试。'
          realtimeSession.block(message)
          emit({
            type: GatewayServerEvent.VOICE_CONNECTION,
            state: 'unavailable',
            provider: realtimeSession.providerKey,
            message,
          })
          emit({ type: 'error', message })
          return
        }
        // Rejected buffered audio must not immediately poison the replacement.
        realtimeSession.clearPendingAudio()
        emit({
          type: 'error',
          message: '这次内容未能处理，正在恢复语音会话。',
        })
        const recoveryTurnId = gatewayTurnId()
        const recoveryDelivery = createGatewaySystemEventDelivery(
          GatewaySystemEvent.REALTIME_CONTENT_REJECTED,
          {
            id: `content_recovery_${recoveryTurnId}`,
            correlation: { turnId: recoveryTurnId },
          },
        )
        realtimeSession.reconnect()
          .then(() => {
            if (closed || generation !== contentRecoveryGeneration || !realtimeSession.ready) return
            return agentDeliveries.deliver(recoveryDelivery)
          })
          .then(outcome => {
            if (closed || generation !== contentRecoveryGeneration || !realtimeSession.ready) return
            emit({
              type: 'error',
              message: '这次内容未能处理，语音会话已自动恢复，请换个说法再试。',
            })
            if (outcome?.completed) return
            connectionLogger.warn('realtime.content_safety_delivery_skipped', {
              provider: realtimeSession.providerKey,
              blocked: outcome?.blocked === true,
              unavailable: outcome?.unavailable === true,
            })
          })
          .catch(error => {
            if (closed || generation !== contentRecoveryGeneration) return
            emit({ type: 'error', message: `实时语音连接恢复失败：${error.message}` })
          })
        return
      }
      if (providerError === 'fatal') {
        connectionLogger.error('realtime.blocked', {
          provider: realtimeSession.providerKey,
          classification: providerError,
          errorMessage,
        })
        realtimeSession.block(errorMessage)
        emit({
          type: GatewayServerEvent.VOICE_CONNECTION,
          state: 'unavailable',
          provider: realtimeSession.providerKey,
          message: errorMessage,
        })
      }
      if (!responseFailed) presentationRuntime.failResponse(event)
      // A provider may close an inactive response scope while a delegated
      // backend task is still running. The task remains healthy, and any
      // pending announcement has already returned to the retry queue, so this
      // provider housekeeping event is not user-facing.
      if (!recoverableInactivity && providerError !== 'fatal') {
        emit({ type: 'error', message: errorMessage })
      }
    }
  }

  const enterSleep = () => {
    if (sleeping) return
    clearVisualInput()
    sleeping = true
    stopComputer('sleep')
    waking = false
    syncProviderInputMute()
    announcementWindow.reset()
    progressAnnouncements.clear()
    emit({
      type: GatewayServerEvent.VOICE_SLEEP,
      state: 'sleeping',
    })
  }

  // Sleep is a Client presence transition: mute input and hide the surface,
  // but retain the Realtime connection and its conversation context.
  // Desktop decides when it is safe to hide because only the client knows
  // about visible work, permission prompts and playback.
  const requestExplicitSleep = (source = 'client') => {
    presenceController.requestSleep({ source }).catch(error => {
      emit({
        type: GatewayServerEvent.ERROR,
        message: `休眠没有完成：${error.message}`,
      })
    })
    return true
  }

  const wakeFromSleep = () => {
    if (!sleeping || waking) return
    sleeping = false
    waking = false
    syncProviderInputMute()
    presenceController.wake()
    sleepController.wake()
    if (realtimeSession.provider()?.capabilities?.inputMuteOnSleep && (inputEnabled || outputEnabled)) {
      realtimeSession.ensure().catch(reportFrontendError)
    }
    emit({
      type: GatewayServerEvent.VOICE_SLEEP,
      state: 'awake',
    })
    taskCoordinator.announcePendingPermissions()
    taskCoordinator.announcePendingInputs()
    taskCoordinator.claimPendingNotifications()
    announcements.flush()
    progressAnnouncements.flush()
  }

  sleepController = new SleepController({
    timeoutMs: config.sleepTimeoutMs,
    canSleep: () => (
      inputEnabled
      && !desktopController?.current
      && voiceAccess.isActive()
      && realtimeSession.ready
      && !turns.userSpeaking
      && !announcementWindow.isBlocked()
      && !realtimeSession.connecting
      && !waking
    ),
    onSleep: () => presenceController.requestSleep({
      source: 'timeout',
      requireClientAction: false,
    }).catch(error => connectionLogger.warn('presence.timeout_failed', {
      error: error.message,
    })),
  })

  const updateSessionOutputVoice = voice => {
    if (closed) throw new Error('Frontend session is closed')
    const nextVoice = String(voice || '').trim()
    const provider = realtimeSession.provider()
    if (provider.capabilities?.sessionOutputVoice !== true) {
      const error = new Error(
        `${provider.label} does not support session output voice updates`,
      )
      error.code = 'output_voice_unsupported'
      throw error
    }
    if (nextVoice === sessionOutputVoice) {
      return {
        voice: nextVoice,
        changed: false,
        reconnecting: false,
      }
    }

    sessionOutputVoice = nextVoice
    const hasUpstreamSession = realtimeSession.ready || realtimeSession.connecting
    if (hasUpstreamSession) {
      realtimeSession.cancelResponse()
      emit({
        type: GatewayServerEvent.PLAYBACK_CLEAR,
        reason: 'output_voice_changed',
      })
      // Realtime providers apply voice selection when a Session is created.
      // Rebuild only that provider Session; the GCP client and Gateway
      // conversation remain connected and keep their state.
      realtimeSession.detach({ clearAudio: false })
    }
    const reconnecting = hasUpstreamSession && (inputEnabled || outputEnabled)
    if (reconnecting) realtimeSession.ensure().catch(reportFrontendError)
    return {
      voice: nextVoice,
      changed: true,
      reconnecting,
    }
  }
  const handleClientDelivery = result => {
    if (closed) return
    if (!result.duplicate && result.delivery) {
      agentDeliveries.deliver(result.delivery).then(outcome => {
        if (outcome?.completed || outcome?.handled) return
        connectionLogger.warn('client_event.delivery_skipped', {
          name: result.name,
          mode: result.delivery.mode,
          blocked: outcome?.blocked === true,
          unavailable: outcome?.unavailable === true,
        })
      }).catch(error => connectionLogger.warn('client_event.delivery_failed', {
        name: result.name,
        error: error.message,
      }))
    }
  }

  const handleClientEvent = (event, { descriptor: nextDescriptor = descriptor, capabilities: negotiatedCapabilities = [], capabilitiesNegotiated = false } = {}) => {
    if (closed) return
    if (event.type === GatewayClientEvent.CONNECT) {
      stopComputer('reconnect')
      descriptor = nextDescriptor
      if (computerPort && descriptor.type === 'desktop' && modeEnabled) desktopConversations.select(ownerId, sessionId, connectionLogger)
      connectionLogger.info('voice_client.configured', {
        clientType: descriptor.type,
        clientLabel: descriptor.label,
        requestedProvider: event.provider || realtimeSession.providerKey,
        inputEnabled: event.inputEnabled === true,
        outputEnabled: event.outputEnabled === true,
        textOnly: event.textOnly === true,
      })
      nonVoiceClient = event.textOnly === true
      // Legacy clients predate negotiation and already send playback receipts.
      playbackReceipts = !capabilitiesNegotiated
        || negotiatedCapabilities.includes(GatewayClientCapability.PLAYBACK_RECEIPTS)
      sessionOutputVoice = String(event.outputVoice || '').trim()
      // The client may pick a realtime front end per session. An unknown
      // name is reported instead of silently falling back, so a typo does
      // not look like a working session on the wrong provider.
      if (event.provider && event.provider !== realtimeSession.providerKey) {
        try {
          realtimeSession.switchProvider(event.provider)
        } catch (error) {
          emit({ type: 'error', message: error.message })
          return
        }
      }
      const capabilities = clientVoiceCapabilities({
        voiceEnabled: event.voiceEnabled,
        inputEnabled: event.inputEnabled,
        outputEnabled: event.outputEnabled,
        textOnly: nonVoiceClient,
      })
      if (capabilities.participatesInVoiceArbitration) {
        activateVoiceClient({
          enableInput: capabilities.inputEnabled,
          enableOutput: capabilities.outputEnabled,
        })
      } else {
        releaseVoiceClient()
        inputEnabled = capabilities.inputEnabled
        outputEnabled = capabilities.outputEnabled
        voiceAccess.changed()
      }
      clientContext = normalizeClientContext({
        timeZone: event.timeZone,
        locale: event.locale,
        workingDirectory: event.workingDirectory,
      })
      clientContext.states = (
        descriptor.type === 'desktop'
        && Array.isArray(event.clientStates)
        && event.clientStates.includes('sleeping')
      ) ? ['sleeping'] : []
      clientActionCapabilities.clear()
      if (negotiatedCapabilities.includes('client.tools')) {
        try {
          if (event.clientTools !== undefined) clientTools.configure(event.clientTools)
        } catch (error) {
          reportFrontendError(error)
          return
        }
        clientActionCapabilities.add('client.tools')
      } else {
        clientTools.configure([])
      }
      for (const capability of Object.values(actionCapabilities)) {
        if (negotiatedCapabilities.includes(capability)) clientActionCapabilities.add(capability)
      }
      if (
        negotiatedCapabilities.includes(
          actionCapabilities[ClientActionName.ENTER_SLEEP],
        )
        || clientContext.states.includes('sleeping')
      ) {
        clientActionCapabilities.add(
          actionCapabilities[ClientActionName.ENTER_SLEEP],
        )
      }
      clientContext.actions = Object.keys(actionCapabilities).filter(name => clientActions.supports(name))
      clientContext.inputCapabilities = (
        event.inputCapabilities
        && typeof event.inputCapabilities === 'object'
      ) ? {
          text: event.inputCapabilities.text === true,
          audio: event.inputCapabilities.audio === true,
          image: event.inputCapabilities.image === true,
          resource: event.inputCapabilities.resource === true,
        }
        : null
      // Presence-aware clients own inactivity. The legacy timer is only for
      // older clients that ask Gateway to manage the environment transition.
      sleepController.setTimeoutMs(
        negotiatedCapabilities.includes('client.presence') || clientActions.supports(ClientActionName.ENTER_SLEEP)
          ? 0
          : config.sleepTimeoutMs,
      )
      frontendToolSourcesReady.then(() => {
        if (closed) return
        realtimeSession.updateAgentContext(getAgentContext())
        if (sleeping) {
          sleeping = false
          waking = true
          presenceController.wake()
          sleepController.wake()
        }
        if (event.wakeWordOnly === true) {
          if (negotiatedCapabilities.includes('client.presence')) enterSleep()
          else requestExplicitSleep()
        } else if (inputEnabled || outputEnabled) {
          syncProviderInputMute()
          realtimeSession.ensure().catch(reportFrontendError)
        }
      }).catch(reportFrontendError)
    } else if (event.type === GatewayClientEvent.UNMUTE) {
      if (nonVoiceClient) {
        inputEnabled = false
        outputEnabled = true
        voiceAccess.changed()
      } else {
        activateVoiceClient()
      }
      syncProviderInputMute(false)
      realtimeSession.ensure()
        .then(() => {
          taskCoordinator.announcePendingPermissions()
          taskCoordinator.announcePendingInputs()
          taskCoordinator.claimPendingNotifications()
          announcements.flush()
        })
        .catch(reportFrontendError)
    } else if (event.type === GatewayClientEvent.INPUT_UNMUTE) {
      if (nonVoiceClient) return
      if (voiceAccess.isActive()) {
        inputEnabled = true
        outputEnabled = true
        voiceAccess.changed()
      } else {
        activateVoiceClient()
      }
      syncProviderInputMute(false)
      if (sleeping) {
        return
      }
      realtimeSession.ensure()
        .then(() => {
          taskCoordinator.announcePendingPermissions()
          taskCoordinator.announcePendingInputs()
          taskCoordinator.claimPendingNotifications()
          announcements.flush()
        })
        .catch(reportFrontendError)
    } else if (event.type === GatewayClientEvent.AUDIO_APPEND) {
      if (sleeping) return
      if (
        !inputEnabled
        // Defence in depth: a client that has not yet acted on the suspension
        // must not be able to feed audio through it.
        || inputSuspended
        || (externalInput && !externalAudioInput)
        || !voiceAccess.isActive()
      ) {
        return
      }
      realtimeSession.appendAudio(event.audio)
      observeSessionAudio({
        type: 'chunk',
        audio: event.audio,
        sampleRate: Number(realtimeSession.provider()?.inputSampleRate) || 16_000,
      })
    } else if (event.type === GatewayClientEvent.IMAGE_APPEND) {
      if (dualBrain()) return
      if (
        sleeping
        || !outputEnabled
        || inputSuspended
        || !voiceAccess.isActive()
      ) return
      try {
        visualInput.append({
          image: event.image,
          mediaType: event.media_type,
          occurredAt: event.occurred_at,
        })
      } catch (error) {
        emit({
          type: GatewayServerEvent.ERROR,
          message: error.message,
        })
      }
    } else if (event.type === GatewayClientEvent.IMAGE_CLEAR) {
      if (!voiceAccess.isActive()) return
      clearVisualInput()
    } else if (
      event.type === GatewayClientEvent.TEXT_MESSAGE
      || event.type === GatewayClientEvent.INPUT_MESSAGE
    ) {
      if (externalInput) return
      if (sleeping || waking) {
        emit({
          type: 'error',
          message: '当前客户端已休眠，请先唤醒后再继续。',
        })
        return
      }
      sleepController.recordActivity()
      inputs.submit(event)
    } else if (event.type === GatewayClientEvent.INTERRUPT) {
      sleepController.recordActivity()
      turns.advanceBoundary()
      announcementWindow.interrupt()
      announcements.dismissActive()
      realtimeSession.cancelResponse()
      // A frontend whose model finishes the speech it already generated plays it out, then stops.
      if (!realtimeSession.frontend?.capabilities?.interruptionPlaysOut) {
        emit({ type: GatewayServerEvent.PLAYBACK_CLEAR, reason: 'user_interruption' })
      }
    } else if (event.type === GatewayClientEvent.PLAYBACK_STARTED) {
      const id = String(event.responseId || '')
      const playbackContext = presentationRuntime.get(id)
      if (acceptsPlaybackReceipt({
        outputEnabled,
        active: voiceAccess.isActive(),
        responseKnown: presentationRuntime.has(id),
      })) {
        connectionLogger.info('realtime.playback.started', {
          responseId: id,
          turnId: playbackContext?.turnId || '',
          origin: playbackContext?.origin || 'model',
          ...playbackDiagnosticFields(event),
        })
        presentationRuntime.startPlayback(id)
      }
    } else if (event.type === GatewayClientEvent.PLAYBACK_ENDED) {
      const id = String(event.responseId || '')
      const accepted = acceptsPlaybackReceipt({
        outputEnabled,
        active: voiceAccess.isActive(),
        responseKnown: presentationRuntime.has(id),
      })
      connectionLogger.info('realtime.playback.ended', { responseId: id, accepted, ...playbackDiagnosticFields(event) })
      if (accepted) presentationRuntime.finishPlayback(id)
    } else if (event.type === GatewayClientEvent.PLAYBACK_CANCELLED) {
      const id = String(event.responseId || '')
      const accepted = acceptsPlaybackReceipt({
        outputEnabled,
        active: voiceAccess.isActive(),
        responseKnown: presentationRuntime.has(id),
      })
      connectionLogger.info('realtime.playback.cancelled', {
        responseId: id, accepted, reason: String(event.reason || ''),
        ...playbackDiagnosticFields(event),
      })
      if (accepted) {
        presentationRuntime.cancelPlayback(id, {
          reason: String(event.reason || ''),
        })
      }
    } else if (event.type === GatewayClientEvent.MUTE) {
      clearVisualInput()
      releaseVoiceClient()
      sleeping = false
      waking = false
      presenceController.wake()
      sleepController?.disable()
      turns.advanceBoundary()
      announcementWindow.reset()
      progressAnnouncements.clear()
      realtimeSession.close({ notifyDisconnected: true })
    } else if (event.type === GatewayClientEvent.INPUT_MUTE) {
      stopComputer('mic_muted')
      inputEnabled = false
      realtimeSession.clearPendingAudio()
      syncProviderInputMute(true)
    } else if (event.type === GatewayClientEvent.SLEEP) {
      requestExplicitSleep('client')
    } else if (event.type === GatewayClientEvent.WAKE) {
      // 桌面快捷键/托盘唤起恢复可见性和输入；Realtime 连接在休眠期间保持。
      if (sleeping) wakeFromSleep()
      else sleepController.recordActivity()
    } else if (event.type === GatewayClientEvent.INPUT_SUSPEND_ACK) {
      connectionLogger.debug('input.suspend_acknowledged', {
        clientType: descriptor.type,
        owner: String(event.owner || '') || null,
      })
    }
  }

  return {
    start() {
      if (closed || started) return
      started = true
      emit({ type: GatewayServerEvent.VOICE_STATE, state: 'idle' })
      if (inputSuspended) emit({
        type: GatewayServerEvent.INPUT_SUSPEND,
        owner: initialInputSuspension.owner,
        reason: initialInputSuspension.reason,
        expiresAt: initialInputSuspension.expiresAt,
      })
    },
    handleClientEvent,
    handleClientDelivery,
    applyInputSuspension,
    deactivate,
    status: () => realtimeSession.status({ sleeping, waking }),
    inputState: () => ({
      inputEnabled,
      inputSuspended,
      inputActive: inputEnabled && !inputSuspended && !sleeping && !closed && voiceAccess.isActive(),
    }),
    updateOutputVoice: updateSessionOutputVoice,
    // Trusted extensions observe native input or collect external turns.
    // Business batching stays outside the framework; submission reuses the
    // ordinary user-turn lifecycle without replacing provider turn detection.
    setExternalInput(enabled, { audioInput = false } = {}) {
      const next = enabled === true
      if (closed) return
      externalAudioInput = next && audioInput === true
      if (next === externalInput) return
      externalInput = next
      if (!externalAudioInput) realtimeSession.clearPendingAudio()
      if (externalInput) {
        for (const pending of pendingProviderInputs.values()) pending.suppressed = true
        handleClientEvent({ type: GatewayClientEvent.INTERRUPT })
      }
      connectionLogger.info('realtime.input_mode.changed', {
        externalInput, audioInput: externalAudioInput, rebuild: false, provider: realtimeSession.providerKey,
      })
    },
    onRealtimeEvent(listener) {
      realtimeEventListeners.add(listener)
      for (const pending of pendingProviderInputs.values()) {
        for (const event of pending.events) listener(event)
      }
      return () => realtimeEventListeners.delete(listener)
    },
    setInputCollecting(active) {
      if (closed || inputCollecting === (active === true)) return
      inputCollecting = active === true
      if (inputCollecting) {
        stopComputer('input_collecting')
        if (sleeping) wakeFromSleep()
        handleClientEvent({ type: GatewayClientEvent.INTERRUPT })
        announcementWindow.beginTurn(gatewayTurnId())
      } else {
        announcementWindow.reset()
      }
    },
    submitExternalInput(parts) {
      if (closed || sleeping || waking) throw new Error('Frontend session is unavailable')
      if (inputCollecting) throw new Error('External input is not ready')
      sleepController.recordActivity()
      inputs.submit({ parts })
    },
    setAssistantProfile(profile) {
      if (closed) return
      sessionAssistantProfile = String(profile || '').trim()
      realtimeSession.updateAgentContext(getAgentContext())
    },
    receiveActionResult: message => !closed && clientActions.receive(message),
    updateClientPresence: state => {
      if (closed) return
      if (state === 'sleeping') {
        inputEnabled = false
        realtimeSession.clearPendingAudio()
        enterSleep()
      } else if (state === 'active') {
        wakeFromSleep()
      }
    },
    close() {
      if (closed) return
      closed = true
      computerPort?.off('message', onComputerMode)
      stopComputer('disconnect')
      realtimeEventListeners.clear()
      pendingProviderInputs.clear()
      toolScope.abort(new Error('Client disconnected'))
      releaseVoiceClient()
      taskCoordinator.close()
      nativeDelegations.close()
      unsubscribeMemory()
      clearResponseCandidate()
      turns.close()
      transcripts.close()
      turnCitations.clear()
      announcementWindow.reset()
      presentationRuntime.clear()
      clearVisualInput()
      sleepController?.close()
      presenceController.close()
      clientTools.close()
      realtimeSession.close()
      observeSessionAudio({ type: 'session_ended' })
      observers.emit('onSessionClosed', { ownerId, sessionId, logger: connectionLogger })
    },
  }
}
