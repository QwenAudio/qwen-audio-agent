import { randomUUID } from 'node:crypto'

const id = prefix => `${prefix}_${randomUUID().replaceAll('-', '')}`
const record = value => value && typeof value === 'object' && !Array.isArray(value)
const text = value => typeof value === 'string' ? value.trim() : ''
const identifier = value => typeof value === 'string' && value.trim() === value && value.length <= 512 ? value : ''
const PLAYBACK = { __voicePlayback: true, __voiceAutomatic: true }
const INPUT_IDLE = 'qwen-live.input_idle'
const OUTPUT_IDLE = 'qwen-live.output_idle'
const AUDIO_CLOCK_MS = 100
const INPUT_CLOCK_JITTER_MS = 50
const SILENT_AUDIO = Buffer.alloc(16000 * 2 * AUDIO_CLOCK_MS / 1000).toString('base64')
const MAX_DELEGATIONS = 1024
const MAX_CONTROL_IDS = 4096
const UPDATE_TYPES = Object.freeze({
  progress: 'session.thinking.append',
  // Questions are material to present, not session instructions. The task
  // remains input-required until the client submits an explicit answer.
  input: 'session.commentary.append',
  result: 'session.commentary.append',
})
const OUTGOING_TYPES = new Set([
  'session.update', 'session.close', 'session.item.create',
  'session.input_audio.append', 'session.input_audio.mute', 'session.input_audio.unmute',
  ...Object.values(UPDATE_TYPES),
])

function delegationTargets(event, operation) {
  if (operation === 'created') return []
  if (Object.hasOwn(event, 'target_delegation_id')) {
    if (operation === 'get' || Object.hasOwn(event, 'target_delegation_ids')) return []
    const target = identifier(event.target_delegation_id)
    return target ? [target] : []
  }
  if (operation === 'update' || !Array.isArray(event.target_delegation_ids)) return []
  const targets = event.target_delegation_ids.map(identifier)
  if (operation === 'cancel' && targets.length < 2) return []
  return targets.every(Boolean) && new Set(targets).size === targets.length ? targets : []
}

function delegationInput(unit) {
  let objective = text(unit.summary)
  if (!objective && typeof unit.arguments === 'string') {
    try { objective = text(JSON.parse(unit.arguments)?.summary) } catch { /* Invalid compatibility arguments are not executable input. */ }
  }
  const context = record(unit.context) ? unit.context : {}
  const messages = Array.isArray(context.messages) ? context.messages : []
  return { objective, instruction: [
    objective,
    text(context.summary),
    ...messages.filter(record).map(message => text(message.content)
      ? `${message.role === 'user' ? '用户' : message.role === 'assistant' ? '助手' : '对话记录'}：${message.content}` : ''),
  ].filter(Boolean).join('\n') }
}

// The model receives request facts, not UI labels or executable permission
// instructions. Only the client's correlated answer can resume a pending task.
function inputRequestText(request) {
  if (!record(request) || !['permission', 'input'].includes(request.kind) || !text(request.prompt)) {
    throw new TypeError('Qwen Live input update requires a valid task request')
  }
  const properties = request.schema?.properties
  const questions = record(properties) ? Object.entries(properties).slice(0, 32).map(([name, field]) => {
    const question = text(field?.description) || text(field?.title) || name
    const choices = Array.isArray(field?.oneOf)
      ? field.oneOf.map(option => option?.title ?? option?.const)
      : Array.isArray(field?.enum) ? field.enum : []
    const options = choices.filter(value => value != null).slice(0, 32).map(String)
    return [question, ...(options.length ? [`选项：${options.join(' / ')}`] : [])].join('\n')
  }) : []
  return [
    request.kind === 'permission'
      ? '任务等待权限确认；只有客户端的明确授权才能继续。'
      : '任务等待用户补充信息；需要通过客户端提交回答，尚未完成。',
    ...questions,
    request.prompt,
    ...(text(request.url) ? [`链接：${request.url}`] : []),
  ].join('\n')
}

function pcmHasSpeech(delta) {
  const bytes = Buffer.from(typeof delta === 'string' ? delta : '', 'base64')
  const samples = bytes.length >> 1
  if (!samples) return false
  let energy = 0
  for (let index = 0; index < samples; index++) energy += bytes.readInt16LE(index * 2) ** 2
  return Math.sqrt(energy / samples) >= 100
}

// Qwen Live owns response scheduling and acoustic interruption. Its continuous
// media events have no response.done. These local boundaries only segment the
// transcript/playback UI; they never acknowledge delivery of a task result.
export function createQwenLiveProtocol({
  emit, send, diagnose, connectionId = id('connection'), inputIdleMs = 2000,
  outputIdleMs = 1500, inputSegmentGapMs = 1200, live4 = false,
} = {}) {
  let sessionId = ''
  let input = null
  let output = null
  let inputTimer
  let outputTimer
  let audioClock
  let lastInputAt = -Infinity
  let lastInputDurationMs = 0
  let inputMuted = false
  let pendingMuteId = ''
  let muteAcknowledged = false
  let inputGeneration = 0
  let outputGeneration = 0
  let closed = false
  const privateEvents = new WeakSet()
  const seenEvents = new Set()
  const seenDelegationEvents = new Set()
  const seenCallIds = new Set()
  const delegations = new Set()
  const recentInputs = new Map()

  const remember = (map, key, value, limit = 256) => {
    if (map instanceof Set) map.add(key)
    else map.set(key, value)
    while (map.size > limit) map.delete(map.keys().next().value)
  }
  const idleEvent = (type, generation) => {
    const event = { type, generation }
    privateEvents.add(event)
    emit(event)
  }
  const armInput = () => {
    clearTimeout(inputTimer)
    const generation = ++inputGeneration
    if (typeof emit === 'function' && inputIdleMs > 0) {
      inputTimer = setTimeout(() => idleEvent(INPUT_IDLE, generation), inputIdleMs)
      inputTimer.unref?.()
    }
  }
  const armOutput = () => {
    clearTimeout(outputTimer)
    const generation = ++outputGeneration
    if (typeof emit === 'function' && outputIdleMs > 0) {
      outputTimer = setTimeout(() => idleEvent(OUTPUT_IDLE, generation), outputIdleMs)
      outputTimer.unref?.()
    }
  }
  const finishInput = events => {
    clearTimeout(inputTimer)
    inputGeneration++
    if (!input) return
    events.push({ type: 'conversation.item.input_audio_transcription.completed', item_id: input.id, transcript: input.text })
    remember(recentInputs, input.id, input, 32)
    input = null
  }
  const finishOutput = (events, status = 'completed') => {
    clearTimeout(outputTimer)
    outputGeneration++
    if (!output) return
    if (output.text) events.push({ type: 'response.output_audio_transcript.done', response_id: output.id, transcript: output.text })
    events.push({ type: 'response.done', response_id: output.id, response: { id: output.id, status }, ...PLAYBACK })
    output = null
  }
  const ensureOutput = events => {
    if (output) return output
    // In duplex mode assistant speech can overlap an unfinished user input.
    // Only the input timeline/idle boundary may finalize that transcript.
    output = { id: id('voice'), text: '' }
    events.push({ type: 'response.created', response_id: output.id, response: { id: output.id, status: 'in_progress' }, ...PLAYBACK })
    return output
  }
  const cleanup = () => {
    closed = true
    clearTimeout(inputTimer)
    clearTimeout(outputTimer)
    clearInterval(audioClock)
    audioClock = undefined
    pendingMuteId = ''
    muteAcknowledged = false
    inputGeneration++
    outputGeneration++
    input = output = null
    delegations.clear()
    seenEvents.clear()
    seenDelegationEvents.clear()
    seenCallIds.clear()
    recentInputs.clear()
  }
  const rememberControl = (set, key, limit) => {
    if (set.has(key)) return false
    if (set.size >= limit) {
      cleanup()
      throw new Error('Qwen Live control history limit exceeded; reconnect required')
    }
    set.add(key)
    return true
  }
  const acceptSession = value => {
    const next = identifier(value) || sessionId || connectionId
    if (sessionId && next !== sessionId) {
      cleanup()
      throw new Error('Qwen Live session identity changed; reconnect required')
    }
    sessionId = next
  }
  const startAudioClock = () => {
    if (audioClock !== undefined || typeof send !== 'function') return
    // The verified duplex service advances even text/result inference on its
    // media timeline. Fill gaps until the service confirms it owns the muted
    // timeline; never synthesize a user utterance or duplicate microphone PCM.
    audioClock = setInterval(() => {
      if (muteAcknowledged) return
      if (Date.now() - lastInputAt < Math.max(AUDIO_CLOCK_MS, lastInputDurationMs) + INPUT_CLOCK_JITTER_MS) return
      try {
        if (!send({ type: 'session.input_audio.append', audio: SILENT_AUDIO }, { audio: true, correlate: false })) cleanup()
      } catch {
        // The transport owns failure reporting/reconnection. Stop all local
        // timers and bindings as soon as this connection can no longer send.
        cleanup()
      }
    }, AUDIO_CLOCK_MS)
    audioClock.unref?.()
  }
  // Wire item IDs are service-owned. Use audio timestamps only when they
  // identify an observed utterance, never treat them as Gateway item IDs.
  const inputForDelegation = context => {
    const messages = Array.isArray(context?.messages) ? context.messages : []
    const message = messages.findLast(message => message?.role === 'user')
    if (!Number.isFinite(message?.audio_start_ms) || !Number.isFinite(message?.audio_end_ms)) return ''
    const inputs = [...recentInputs.values(), ...(input ? [input] : [])]
    const matched = inputs.filter(item => Number.isFinite(item.startMs) && Number.isFinite(item.endMs)
      && item.startMs <= message.audio_end_ms && item.endMs >= message.audio_start_ms)
    return matched.length === 1 ? matched[0].id : ''
  }

  return Object.freeze({
    encodeOutgoing: payload => {
      if (!payload || !OUTGOING_TYPES.has(payload.type)) return null
      const message = { event_id: id('event'), ...payload }
      if (message.type === 'session.input_audio.mute') {
        pendingMuteId = identifier(message.event_id)
        muteAcknowledged = false
      }
      return message
    },
    normalizeIncoming: raw => {
      if (closed || !record(raw)) return []
      if (raw.type === INPUT_IDLE || raw.type === OUTPUT_IDLE) {
        if (!privateEvents.delete(raw)) return []
        const events = []
        if (raw.type === INPUT_IDLE && raw.generation === inputGeneration) finishInput(events)
        if (raw.type === OUTPUT_IDLE && raw.generation === outputGeneration) finishOutput(events)
        return events
      }
      // Private lifecycle markers can only originate in this adapter.
      const event = Object.fromEntries(Object.entries(raw).filter(([key]) => !key.startsWith('__')))
      if (identifier(event.event_id) && event.type !== 'session.delegation.created') {
        if (seenEvents.has(event.event_id)) return []
        remember(seenEvents, event.event_id)
      }
      const events = []
      switch (event.type) {
        case 'session.created':
          acceptSession(event.session?.id)
          return event
        case 'session.updated':
          acceptSession(event.session?.id)
          startAudioClock()
          return event
        case 'session.input_audio.muted':
          if (inputMuted && pendingMuteId && event.client_event_id === pendingMuteId) {
            pendingMuteId = ''
            muteAcknowledged = true
          }
          return []
        case 'session.event': {
          const item = event.event?.item
          if (event.event?.type !== 'response.output_item.done' || item?.type !== 'function_call') return []
          const callId = identifier(item.call_id)
          if (!identifier(event.event_id) || !callId || !rememberControl(seenCallIds, callId, MAX_CONTROL_IDS)) return []
          // No frontend tools are registered. Report a call once without exposing its arguments.
          diagnose?.({ event: 'realtime.frontend_tool.ignored', reason: 'tools_disabled' })
          return []
        }
        case 'session.delegation.update':
        case 'session.delegation.get':
        case 'session.delegation.cancel':
        case 'session.delegation.created': {
          const operation = event.type.split('.').at(-1)
          if (!live4 && operation !== 'created') return []
          const delegationId = identifier(event.delegation_id)
          const eventId = identifier(event.event_id)
          if (!delegationId || !eventId) return []
          if (!rememberControl(seenDelegationEvents, eventId, MAX_CONTROL_IDS)) return []
          if (!rememberControl(delegations, delegationId, MAX_DELEGATIONS) && live4) return []
          const inputItemId = inputForDelegation(event.context)
          // Delegation can begin before the user's utterance is over. Keep
          // ASR open independently; its turn was already registered at start.
          events.push({
            type: 'delegation.created', delegationId, providerSessionId: sessionId || connectionId, eventId,
            ...(live4 ? { operation, targets: delegationTargets(event, operation) } : {}),
            inputItemId,
            input: delegationInput(event),
            additions: Array.isArray(event.supplements) ? event.supplements.filter(record).map(delegationInput) : [],
          })
          return events
        }
        // Recognize legacy instruction receipts without generating new ones.
        case 'session.thinking.appended':
        case 'session.instructions.appended':
        case 'session.commentary.appended':
          return identifier(event.client_event_id)
            ? [{ type: 'delegation.update.acknowledged', requestId: event.client_event_id }]
            : []
        case 'session.input_transcript.delta': {
          const delta = typeof event.delta === 'string' ? event.delta : ''
          if (!delta) return []
          const startMs = Number.isFinite(event.start_ms) ? event.start_ms : NaN
          const endMs = Number.isFinite(event.end_ms) ? event.end_ms : startMs
          const previous = [...recentInputs.values()].findLast(item => Number.isFinite(startMs)
            && Number.isFinite(item.startMs) && startMs >= item.startMs && startMs <= item.endMs)
          if (previous && (!input || startMs < input.startMs)) {
            previous.text += delta
            if (Number.isFinite(endMs)) previous.endMs = Math.max(previous.endMs, endMs)
            return [{ type: 'conversation.item.input_audio_transcription.completed', item_id: previous.id, transcript: previous.text, __transcriptRevision: true }]
          }
          // A changed fragment timestamp alone is not a new utterance.
          if (input && Number.isFinite(startMs) && Number.isFinite(input.endMs)
            && startMs - input.endMs > inputSegmentGapMs) finishInput(events)
          if (!input) {
            input = { id: id('input'), text: '', startMs, endMs }
            // Late ASR is not an acoustic interruption / buffer-clear signal.
            events.push({ type: 'conversation.item.input_audio_transcription.started', item_id: input.id })
          }
          if (Number.isFinite(endMs)) input.endMs = Number.isFinite(input.endMs) ? Math.max(input.endMs, endMs) : endMs
          input.text += delta
          events.push({ type: 'conversation.item.input_audio_transcription.delta', item_id: input.id, delta, text: input.text })
          armInput()
          return events
        }
        case 'session.output_transcript.delta': {
          const delta = typeof event.delta === 'string' ? event.delta : ''
          if (!delta) return []
          const response = ensureOutput(events)
          response.text += delta
          events.push({ type: 'response.output_audio_transcript.delta', response_id: response.id, delta })
          armOutput()
          return events
        }
        case 'session.output_audio.delta': {
          const speech = pcmHasSpeech(event.delta)
          if (!speech && !output) return []
          const response = ensureOutput(events)
          events.push({ type: 'response.output_audio.delta', response_id: response.id, delta: event.delta || '' })
          if (speech) armOutput()
          return events
        }
        case 'session.closed':
          finishInput(events)
          finishOutput(events, 'incomplete')
          cleanup()
          events.push({ type: 'error', error: { code: 'session_closed', message: `Qwen Live 会话已关闭：${text(event.reason) || 'unknown'}` } })
          return events
        case 'error':
          if (pendingMuteId && event.error?.event_id === pendingMuteId) {
            pendingMuteId = ''
            muteAcknowledged = false
          }
          return { type: 'error', error: event.error || { message: 'Qwen Live error' },
            ...(identifier(event.error?.event_id) ? { requestId: event.error.event_id } : {}) }
        default:
          // Neither hosted Responses events nor unexpected frontend tool calls
          // are executable in this Client-only, tool-free session.
          return []
      }
    },
    sessionUpdate: session => ({ type: 'session.update', session }),
    sessionClose: () => { cleanup(); return { type: 'session.close' } },
    audioAppend: audio => {
      if (closed || inputMuted) return null
      lastInputAt = Date.now()
      lastInputDurationMs = Buffer.from(typeof audio === 'string' ? audio : '', 'base64').length / 32
      return { type: 'session.input_audio.append', audio }
    },
    inputMute: () => {
      inputMuted = true
      pendingMuteId = ''
      muteAcknowledged = false
      lastInputAt = -Infinity
      return { type: 'session.input_audio.mute' }
    },
    inputUnmute: () => {
      inputMuted = false
      pendingMuteId = ''
      muteAcknowledged = false
      return { type: 'session.input_audio.unmute' }
    },
    delegationUpdate: ({ delegationId, kind, content, error, request } = {}) => {
      if (closed || !delegations.has(delegationId)) throw new Error('Qwen Live delegation is not active on this connection')
      let type = Object.hasOwn(UPDATE_TYPES, kind) ? UPDATE_TYPES[kind] : null
      if (!type) throw new TypeError('Unsupported Qwen Live delegation update kind')
      if (request !== undefined) {
        if (kind !== 'input') throw new TypeError('Qwen Live task requests require an input update')
        content = inputRequestText(request)
        // Permission is pending task state, not a result. Keep it quiet until
        // the client resolves it; commentary is left for the execution result.
        if (request.kind === 'permission') type = UPDATE_TYPES.progress
      }
      if (!text(content)) throw new TypeError('Qwen Live delegation update requires nonempty content')
      return { type, delegation_id: delegationId, content, ...(kind === 'result' && record(error) ? { error } : {}) }
    },
    imageAppend: () => null,
    conversationItemId: () => id('item'),
    conversationItemCreate: (item, { contextOnly = false } = {}) => {
      if (contextOnly || item?.type !== 'message' || item.role !== 'user') return null
      const content = (Array.isArray(item.content) ? item.content : [])
        .filter(part => part?.type === 'input_text' && typeof part.text === 'string')
        .map(part => part.text).filter(Boolean).join('\n')
      return content ? { type: 'session.item.create', item: {
        type: 'message', role: 'user', content: [{ type: 'input_text', text: content }],
      } } : null
    },
    responseCreate: () => null,
    correlateResponseCreate: payload => payload,
    responseCorrelationId: () => '',
    responseCancel: () => null,
    // No documented explicit output cancellation command exists. Never turn
    // an application stop into a manufactured user instruction.
    interruptPlayback: () => null,
    userTextItem: text => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }),
    functionOutputItem: () => null,
  })
}
