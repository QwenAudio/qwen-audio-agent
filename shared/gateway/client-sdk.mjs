import {
  GATEWAY_CLIENT_OCCUPIED_CLOSE_CODE,
  GATEWAY_CLIENT_PROTOCOL_VERSION,
  GATEWAY_CLIENT_REPLACED_CLOSE_CODE,
  GATEWAY_CLIENT_REVOKED_CLOSE_CODE,
  GatewayClientCapability,
  GatewayClientProtocolEvent,
  createGatewayClientProtocolMessage,
  createGatewaySessionHello,
  parseGatewayServerProtocolMessage,
} from '../protocol/gateway-client-protocol.mjs'

const RESULT_TYPES = new Set([
  GatewayClientProtocolEvent.CLIENT_EVENT_PUBLISH_RESULT,
  GatewayClientProtocolEvent.SESSION_OUTPUT_VOICE_UPDATED,
  GatewayClientProtocolEvent.TASK_CREATE_RESULT,
  GatewayClientProtocolEvent.TASK_UPDATE_RESULT,
  GatewayClientProtocolEvent.TASK_GET_RESULT,
  GatewayClientProtocolEvent.TASK_LIST_RESULT,
  GatewayClientProtocolEvent.TASK_CANCEL_RESULT,
  GatewayClientProtocolEvent.PERMISSION_RESPOND_RESULT,
  GatewayClientProtocolEvent.INPUT_RESPOND_RESULT,
  GatewayClientProtocolEvent.CONVERSATION_HISTORY_RESULT,
  GatewayClientProtocolEvent.SESSION_REPLAY_RESULT,
  'error',
])

function addSocketListener(socket, type, listener) {
  if (typeof socket.addEventListener === 'function') {
    socket.addEventListener(type, listener)
    return
  }
  socket.on(type, listener)
}

function socketPayload(value) {
  return value?.data === undefined ? value : value.data
}

function socketOpen(socket) {
  return socket?.readyState === 1
}

function decodeMessage(raw) {
  const value = socketPayload(raw)
  return JSON.parse(typeof value === 'string' ? value : value.toString())
}

function connectionConfiguration(value = {}) {
  if (!value || typeof value !== 'object') return undefined
  return {
    ...(value.voiceEnabled === undefined ? {} : { voice_enabled: value.voiceEnabled === true }),
    ...(value.inputEnabled === undefined ? {} : { input_enabled: value.inputEnabled === true }),
    ...(value.outputEnabled === undefined ? {} : { output_enabled: value.outputEnabled === true }),
    ...(value.textOnly === undefined ? {} : { text_only: value.textOnly === true }),
    ...(value.wakeWordOnly === undefined ? {} : { wake_word_only: value.wakeWordOnly === true }),
    ...(value.provider ? { provider: String(value.provider) } : {}),
    ...(value.outputVoice ? { output_voice: String(value.outputVoice) } : {}),
    ...(value.workingDirectory ? { working_directory: String(value.workingDirectory) } : {}),
    ...(Array.isArray(value.clientStates) ? { client_states: value.clientStates } : {}),
  }
}

export class GatewayClient {
  constructor({
    url,
    createSocket,
    clientType = 'web',
    clientVersion,
    clientInstanceId,
    clientLabel,
    accessToken,
    takeover = false,
    capabilities = [],
    tools = [],
    locale,
    timeZone,
    configure,
    reconnect = true,
    reconnectMinMs = 500,
    reconnectMaxMs = 5_000,
    requestTimeoutMs = 10_000,
    connectTimeoutMs = 10_000,
    handshakeTimeoutMs = 10_000,
    onEvent,
    onStatus,
    onAction,
    onRecovery,
  } = {}) {
    if (!url) throw new TypeError('url is required')
    if (typeof createSocket !== 'function') throw new TypeError('createSocket is required')
    this.url = String(url)
    this.createSocket = createSocket
    this.client = {
      type: clientType,
      version: clientVersion,
      instanceId: clientInstanceId,
      label: clientLabel,
    }
    this.accessToken = String(accessToken || '').trim()
    this.takeover = takeover === true
    this.tools = tools
    this.requestedCapabilities = [...new Set([
      ...capabilities,
      ...(tools.length ? [GatewayClientCapability.CLIENT_TOOLS] : []),
      ...(takeover ? [GatewayClientCapability.SESSION_TAKEOVER] : []),
    ])]
    this.locale = locale
    this.timeZone = timeZone
    this.configure = configure
    this.reconnect = reconnect !== false
    this.reconnectMinMs = Math.max(50, Number(reconnectMinMs) || 500)
    this.reconnectMaxMs = Math.max(this.reconnectMinMs, Number(reconnectMaxMs) || 5_000)
    this.requestTimeoutMs = Math.max(100, Number(requestTimeoutMs) || 10_000)
    this.connectTimeoutMs = Math.max(100, Number(connectTimeoutMs) || 10_000)
    this.handshakeTimeoutMs = Math.max(100, Number(handshakeTimeoutMs) || 10_000)
    this.onEvent = onEvent
    this.onStatus = onStatus
    this.onAction = onAction
    this.onRecovery = onRecovery
    this.socket = null
    this.stopped = true
    this.ready = false
    this.negotiatedCapabilities = []
    this.reconnectDelay = this.reconnectMinMs
    this.reconnectTimer = null
    this.connectTimer = null
    this.handshakeTimer = null
    this.pending = new Map()
    this.lastSequence = 0
    this.activeReplay = null
  }

  start() {
    if (!this.stopped) return this
    this.stopped = false
    this.#connect()
    return this
  }

  stop() {
    this.stopped = true
    this.ready = false
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.#clearConnectionTimers()
    this.#clearReplayState()
    this.#rejectPending('client_stopped', 'Gateway Client stopped')
    const socket = this.socket
    this.socket = null
    socket?.close?.()
  }

  supports(capability) {
    return this.negotiatedCapabilities.includes(capability)
  }

  get readyState() {
    return this.socket?.readyState ?? 3
  }

  // Expose the browser WebSocket send buffer so live audio clients can apply
  // backpressure without reaching through the SDK's socket abstraction.
  get bufferedAmount() {
    return this.socket?.bufferedAmount ?? 0
  }

  close() {
    this.stop()
  }

  send(event) {
    if (!socketOpen(this.socket)) return false
    try {
      const message = (
        event
        && typeof event === 'object'
        && typeof event.type === 'string'
        && !event.event_id
      )
        ? createGatewayClientProtocolMessage(event.type, Object.fromEntries(
          Object.entries(event).filter(([key]) => key !== 'type'),
        ))
        : event
      this.socket.send(typeof message === 'string' ? message : JSON.stringify(message))
      return true
    } catch {
      return false
    }
  }

  request(type, payload = {}, { timeoutMs = this.requestTimeoutMs } = {}) {
    if (!this.ready) {
      return Promise.reject(Object.assign(new Error('Gateway Client is not ready'), {
        code: 'client_not_ready',
      }))
    }
    const message = createGatewayClientProtocolMessage(type, payload)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(message.event_id)
        reject(Object.assign(new Error(`${type} timed out`), {
          code: 'request_timeout',
        }))
      }, Math.max(100, Number(timeoutMs) || this.requestTimeoutMs))
      timer.unref?.()
      this.pending.set(message.event_id, { resolve, reject, timer, type })
      if (!this.send(message)) {
        clearTimeout(timer)
        this.pending.delete(message.event_id)
        reject(Object.assign(new Error('Gateway connection is unavailable'), {
          code: 'connection_unavailable',
        }))
      }
    })
  }

  updateOutputVoice(voice, options) {
    if (!this.supports(GatewayClientCapability.SESSION_OUTPUT_VOICE)) {
      return Promise.reject(Object.assign(
        new Error('session.output_voice was not negotiated'),
        { code: 'capability_not_negotiated' },
      ))
    }
    return this.request(
      GatewayClientProtocolEvent.SESSION_OUTPUT_VOICE_UPDATE,
      { voice: String(voice || '').trim() },
      options,
    )
  }

  async recover() {
    const recovered = { events: [], tasks: [], messages: [] }
    if (this.supports(GatewayClientCapability.SESSION_REPLAY) && this.lastSequence > 0) {
      const replay = this.#beginReplay(this.socket)
      try {
        let cursor = this.lastSequence
        let hasMore = true
        while (hasMore) {
          const page = await this.request(GatewayClientProtocolEvent.SESSION_REPLAY, {
            after_sequence: cursor,
            limit: 200,
          })
          if (this.stopped || this.socket !== replay.socket) break
          for (const event of page.events || []) this.#dispatch(event, { replayed: true })
          recovered.events.push(...(page.events || []))
          cursor = page.next_sequence
          hasMore = page.has_more === true
        }
      } catch (error) {
        if (!['sequence_expired', 'session_expired'].includes(error.code)) {
          throw error
        }
        this.lastSequence = 0
      } finally {
        this.#finishReplay(replay)
      }
    }
    if (this.supports(GatewayClientCapability.TASK_COMMANDS)) {
      const result = await this.request(GatewayClientProtocolEvent.TASK_LIST, { limit: 100 })
      recovered.tasks = result.tasks || []
    }
    if (this.supports(GatewayClientCapability.CONVERSATION_HISTORY)) {
      const result = await this.request(GatewayClientProtocolEvent.CONVERSATION_HISTORY)
      recovered.messages = result.messages || []
    }
    this.onRecovery?.(recovered)
    return recovered
  }

  #connect() {
    if (this.stopped) return
    this.onStatus?.({ state: 'connecting' })
    let socket
    try {
      socket = this.createSocket(this.url, {
        headers: this.accessToken
          ? { Authorization: `Bearer ${this.accessToken}` }
          : {},
      })
    } catch (error) {
      this.onStatus?.({ state: 'unavailable', phase: 'connection', error })
      // Callers that own reconnects need the same terminal status as a timeout.
      if (this.stopped || this.socket !== null) return
      this.onStatus?.({ state: 'disconnected' })
      if (this.socket === null) this.#scheduleReconnect()
      return
    }
    this.socket = socket
    this.connectTimer = setTimeout(() => {
      if (this.socket !== socket || this.stopped) return
      this.#expireSocket(socket, 'connection', 'Gateway connection timed out')
    }, this.connectTimeoutMs)
    this.connectTimer.unref?.()
    addSocketListener(socket, 'open', () => {
      if (this.socket !== socket || this.stopped) return
      clearTimeout(this.connectTimer)
      this.connectTimer = null
      this.handshakeTimer = setTimeout(() => {
        if (this.socket !== socket || this.stopped || this.ready) return
        this.#expireSocket(socket, 'handshake', 'Gateway session handshake timed out')
      }, this.handshakeTimeoutMs)
      this.handshakeTimer.unref?.()
      this.onStatus?.({ state: 'connected' })
      const configured = typeof this.configure === 'function'
        ? this.configure()
        : this.configure
      this.send(createGatewaySessionHello({
        protocolMin: GATEWAY_CLIENT_PROTOCOL_VERSION,
        protocolMax: GATEWAY_CLIENT_PROTOCOL_VERSION,
        clientType: this.client.type,
        clientVersion: this.client.version,
        clientInstanceId: this.client.instanceId,
        clientLabel: this.client.label,
        capabilities: this.requestedCapabilities,
        tools: this.tools,
        locale: this.locale,
        timeZone: this.timeZone,
        connection: connectionConfiguration(configured),
        takeover: this.takeover,
      }))
    })
    addSocketListener(socket, 'message', raw => {
      if (this.socket !== socket || this.stopped) return
      let event
      try {
        event = parseGatewayServerProtocolMessage(decodeMessage(raw))
      } catch {
        return
      }
      this.#receive(event)
    })
    addSocketListener(socket, 'error', error => {
      if (this.socket !== socket || this.stopped) return
      this.onStatus?.({ state: 'unavailable', error })
    })
    addSocketListener(socket, 'close', eventOrCode => {
      if (this.socket !== socket) return
      this.#clearConnectionTimers()
      this.#clearReplayState()
      this.socket = null
      this.ready = false
      this.negotiatedCapabilities = []
      this.#rejectPending('connection_closed', 'Gateway connection closed')
      if (this.stopped) return
      const closeCode = typeof eventOrCode === 'number'
        ? eventOrCode
        : Number(eventOrCode?.code)
      if (
        closeCode === GATEWAY_CLIENT_REPLACED_CLOSE_CODE
        || closeCode === GATEWAY_CLIENT_OCCUPIED_CLOSE_CODE
        || closeCode === GATEWAY_CLIENT_REVOKED_CLOSE_CODE
      ) {
        // Retrying an occupied or superseded socket would either hammer the
        // active Client or make two instances evict each other forever.
        this.stopped = true
        this.onStatus?.({
          state: closeCode === GATEWAY_CLIENT_OCCUPIED_CLOSE_CODE
            ? 'occupied'
            : closeCode === GATEWAY_CLIENT_REVOKED_CLOSE_CODE
              ? 'revoked'
              : 'replaced',
        })
        return
      }
      this.onStatus?.({ state: 'disconnected' })
      if (!this.reconnect) return
      this.#scheduleReconnect()
    })
  }

  #clearConnectionTimers() {
    clearTimeout(this.connectTimer)
    clearTimeout(this.handshakeTimer)
    this.connectTimer = null
    this.handshakeTimer = null
  }

  #scheduleReconnect() {
    if (this.stopped || !this.reconnect || this.reconnectTimer !== null) return
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.#connect()
    }, this.reconnectDelay)
    this.reconnectTimer.unref?.()
    this.reconnectDelay = Math.min(this.reconnectMaxMs, this.reconnectDelay * 2)
  }

  #expireSocket(socket, phase, message) {
    if (this.socket !== socket || this.stopped) return
    const error = Object.assign(new Error(message), {
      code: `${phase}_timeout`,
    })
    this.#clearConnectionTimers()
    this.#clearReplayState()
    this.socket = null
    this.ready = false
    this.negotiatedCapabilities = []
    this.#rejectPending('connection_closed', 'Gateway connection closed')
    this.onStatus?.({ state: 'unavailable', phase, error })
    try { socket.close?.() } catch { /* The timeout must still schedule recovery. */ }
    // The expired socket's close event is ignored after clearing this.socket.
    // Callers such as the TUI own reconnects and still need the terminal status.
    if (this.stopped || this.socket !== null) return
    this.onStatus?.({ state: 'disconnected' })
    if (this.socket === null) this.#scheduleReconnect()
  }

  #receive(event) {
    if (event.type === GatewayClientProtocolEvent.SESSION_READY) {
      clearTimeout(this.handshakeTimer)
      this.handshakeTimer = null
      this.ready = true
      this.negotiatedCapabilities = [...event.capabilities]
      this.reconnectDelay = this.reconnectMinMs
      this.onStatus?.({ state: 'ready', event })
      this.recover().catch(error => this.onStatus?.({ state: 'recovery_failed', error }))
      return
    }
    if (
      event.type === GatewayClientProtocolEvent.SESSION_PING
      && this.supports(GatewayClientCapability.SESSION_HEARTBEAT)
    ) {
      this.send(createGatewayClientProtocolMessage(
        GatewayClientProtocolEvent.SESSION_PONG,
        { request_event_id: event.event_id },
      ))
      return
    }
    if (event.type === GatewayClientProtocolEvent.CLIENT_ACTION_REQUEST) {
      this.#handleAction(event)
      return
    }
    const pending = event.request_event_id
      ? this.pending.get(event.request_event_id)
      : null
    if (pending && RESULT_TYPES.has(event.type)) {
      clearTimeout(pending.timer)
      this.pending.delete(event.request_event_id)
      if (event.type === 'error') {
        pending.reject(Object.assign(new Error(event.error.message), {
          code: event.error.code,
        }))
      } else pending.resolve(event)
      return
    }
    const normalized = event.type === 'error' && event.error && !event.message
      ? { ...event, message: event.error.message }
      : event
    if (
      this.activeReplay
      && this.activeReplay.socket === this.socket
      && Number.isInteger(normalized.sequence)
    ) {
      this.activeReplay.buffered.push(normalized)
      return
    }
    this.#dispatch(normalized)
  }

  #beginReplay(socket) {
    if (this.activeReplay?.socket === socket) {
      this.activeReplay.depth += 1
      return this.activeReplay
    }
    const replay = { socket, depth: 1, buffered: [] }
    this.activeReplay = replay
    return replay
  }

  #finishReplay(replay) {
    if (this.activeReplay !== replay) return
    replay.depth -= 1
    if (replay.depth > 0) return
    this.activeReplay = null
    if (this.stopped || this.socket !== replay.socket) return
    for (const event of replay.buffered) {
      if (this.stopped || this.socket !== replay.socket) break
      this.#dispatch(event)
    }
  }

  #clearReplayState() {
    this.activeReplay = null
  }

  #dispatch(event, metadata = {}) {
    if (Number.isInteger(event.sequence)) {
      if (event.sequence <= this.lastSequence) return
      this.lastSequence = Math.max(this.lastSequence, event.sequence)
    }
    this.onEvent?.(event, metadata)
  }

  async #handleAction(event) {
    const socket = this.socket
    let result
    try {
      result = await this.onAction?.(event)
    } catch (error) {
      result = {
        status: 'failed',
        error: { code: 'client_action_failed', message: String(error?.message || error) },
      }
    }
    const normalized = result?.status ? result : {
      status: 'unsupported',
      error: {
        code: 'client_action_unsupported',
        message: `Unsupported Client Action: ${String(event.name || '')}`,
      },
    }
    // An Action may outlive the connection that delivered it. Never send its
    // result through a replacement socket: the new session did not request it
    // and may already have a different lease or client state.
    if (this.stopped || this.socket !== socket || !socketOpen(socket)) return
    this.send(createGatewayClientProtocolMessage(
      GatewayClientProtocolEvent.CLIENT_ACTION_RESULT,
      {
        request_event_id: event.event_id,
        status: normalized.status,
        ...(normalized.output === undefined ? {} : { output: normalized.output }),
        ...(normalized.error ? { error: normalized.error } : {}),
      },
    ))
  }

  #rejectPending(code, message) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(Object.assign(new Error(message), { code }))
    }
    this.pending.clear()
  }
}
