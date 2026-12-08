import { createRealtimeFrontend } from './realtime-provider.mjs'
import { ReconnectBackoff } from './reconnect-backoff.mjs'
import { RealtimeConfigurationError } from './realtime-errors.mjs'
import { realtimeConnectionStatus } from './realtime-connection-status.mjs'

/**
 * Owns one provider-facing realtime Session lifecycle.
 *
 * The Gateway decides whether the client should be active, sleeping or waking;
 * this runtime performs provider selection, connection/reconnection, bounded
 * audio buffering and fatal-error blocking without knowing UI policy.
 */
export class RealtimeProviderSession {
  constructor({
    providerRegistry,
    defaultProvider,
    getAgentContext,
    getSessionOptions = () => ({}),
    shouldReconnect,
    onEvent,
    onDiagnostic,
    onResponseSettled,
    onConnected,
    onReady,
    onDisconnected,
    onReconnected,
    onConnectionState,
    onError,
    onReconnectError,
    logger,
    maxPendingAudioChunks = 30,
    stableConnectionMs = 10_000,
    createFrontend = createRealtimeFrontend,
    reconnectBackoff = new ReconnectBackoff(),
  }) {
    this.providerRegistry = providerRegistry
    const initialProvider = providerRegistry.resolve(defaultProvider)
    // Registry keys identify adapters; public supplier IDs need not be aliases
    // in an SDK registry, and can be shared by several different adapters.
    this.adapterKey = initialProvider.key
    this.providerKey = initialProvider.provider || initialProvider.key
    this.getAgentContext = getAgentContext
    this.getSessionOptions = getSessionOptions
    this.shouldReconnect = shouldReconnect
    this.onEvent = onEvent
    this.onDiagnostic = onDiagnostic
    this.onResponseSettled = onResponseSettled
    this.onConnected = onConnected
    this.onReady = onReady
    this.onDisconnected = onDisconnected
    this.onReconnected = onReconnected
    this.onConnectionState = onConnectionState
    this.onError = onError
    this.onReconnectError = onReconnectError
    this.logger = logger
    this.maxPendingAudioChunks = maxPendingAudioChunks
    this.stableConnectionMs = stableConnectionMs
    this.createFrontend = createFrontend
    this.reconnectBackoff = reconnectBackoff
    this.frontend = null
    this.connectPromise = null
    this.pendingAudio = []
    this.pendingAudioSince = null
    this.pendingAudioDropped = 0
    this.pendingImage = null
    this.scheduledReconnect = null
    this.connectedAt = 0
    this.blockedError = ''
    this.inputMuted = false
  }

  get ready() {
    return this.frontend?.ready === true
  }

  get connecting() {
    return Boolean(this.connectPromise)
  }

  get reconnectScheduled() {
    return Boolean(this.scheduledReconnect)
  }

  status({ sleeping = false, waking = false } = {}) {
    return realtimeConnectionStatus({
      provider: this.providerKey,
      blockedError: this.blockedError,
      sleeping,
      waking,
      ready: this.ready,
      connecting: this.connecting,
    })
  }

  provider() {
    return this.frontend?.provider
      ?? this.providerRegistry.resolve(this.adapterKey)
  }

  classifyError(message) {
    return this.provider().classifyError?.(message) ?? 'other'
  }

  switchProvider(providerName) {
    const requested = this.providerRegistry.resolve(providerName)
    if (requested.key === this.adapterKey) return false
    this.adapterKey = requested.key
    this.providerKey = requested.provider || requested.key
    this.blockedError = ''
    this.detach({ clearAudio: false })
    return true
  }

  reportError(error) {
    if (error?.realtimeConnectionReported) return
    if (error) error.realtimeConnectionReported = true
    this.onError(error)
  }

  block(errorMessage) {
    this.blockedError = String(errorMessage || '')
    this.clearPendingAudio()
    this.clearPendingImage()
    this.detach()
  }

  clearPendingAudio() {
    this.pendingAudio = []
    this.pendingAudioSince = null
    this.pendingAudioDropped = 0
  }

  clearPendingImage() {
    this.pendingImage = null
    this.frontend?.clearPendingImage?.()
  }

  setInputMuted(muted) {
    this.inputMuted = muted === true
    this.frontend?.setInputMuted?.(this.inputMuted)
  }

  cancelResponse() {
    this.frontend?.cancel()
  }

  // options 必须一并转发：底层靠 { refreshSession: false } 决定是否重发
  // session.update。这一层若吞掉第二个参数，调用方的意图会被静默丢弃 ——
  // 不报错、测试也照样绿，只是前缀缓存白白失效。
  updateAgentContext(context, options) {
    return this.frontend?.updateAgentContext(context, options)
  }

  appendAudio(audio) {
    if (this.blockedError) return
    if (this.ready) {
      this.frontend.appendAudio(audio)
      return
    }
    if (this.pendingAudioSince === null) this.pendingAudioSince = performance.now()
    this.pendingAudio.push(audio)
    if (this.pendingAudio.length > this.maxPendingAudioChunks) {
      this.pendingAudioDropped += this.pendingAudio.length - this.maxPendingAudioChunks
      this.pendingAudio.splice(
        0,
        this.pendingAudio.length - this.maxPendingAudioChunks,
      )
    }
    if (!this.connectPromise && !this.scheduledReconnect) {
      this.ensure().catch(error => this.reportError(error))
    }
  }

  appendImage(image) {
    if (this.blockedError) return false
    if (this.ready) return this.frontend.appendImage(image)
    this.pendingImage = image
    if (!this.connectPromise && !this.scheduledReconnect) {
      this.ensure().catch(error => this.reportError(error))
    }
    return true
  }

  ensure() {
    if (this.blockedError) return Promise.reject(new Error(this.blockedError))
    if (this.ready) return Promise.resolve()
    if (this.connectPromise) return this.connectPromise
    if (this.scheduledReconnect) return this.scheduledReconnect.promise
    return this.connectNow()
  }

  connectNow() {
    if (this.blockedError) return Promise.reject(new Error(this.blockedError))
    if (this.ready) return Promise.resolve()
    if (this.connectPromise) return this.connectPromise
    // Built-in registries may resolve a different adapter after a model change.
    const selected = this.providerRegistry.resolve(this.adapterKey)
    this.adapterKey = selected.key
    this.providerKey = selected.provider || selected.key
    this.onConnectionState({
      state: 'connecting',
      provider: this.providerKey,
    })
    const connectStartedAt = Date.now()
    this.logger.info('realtime.connecting', { provider: this.providerKey, adapter: this.adapterKey })
    let createdFrontend
    createdFrontend = this.createFrontend({
      providerName: this.adapterKey,
      providerRegistry: this.providerRegistry,
      agentContext: this.getAgentContext(),
      sessionOptions: this.getSessionOptions(),
      onEvent: event => {
        if (this.frontend === createdFrontend) this.onEvent(event)
      },
      onDiagnostic: this.onDiagnostic,
      onResponseSettled: event => {
        if (this.frontend === createdFrontend) this.onResponseSettled?.(event)
      },
      onError: error => this.#handleProviderError(createdFrontend, error),
      onClose: () => this.#handleClose(createdFrontend),
    })
    this.frontend = createdFrontend
    let createdConnectPromise
    createdConnectPromise = createdFrontend.connect()
      .then(() => {
        if (this.frontend !== createdFrontend) return
        this.blockedError = ''
        this.connectedAt = Date.now()
        this.logger.info('realtime.connected', {
          provider: createdFrontend.provider.provider || createdFrontend.provider.key,
          adapter: createdFrontend.provider.key,
          durationMs: this.connectedAt - connectStartedAt,
        })
        this.onConnectionState({
          state: 'connected',
          provider: createdFrontend.provider.provider || createdFrontend.provider.key,
        })
        this.onConnected(createdFrontend)
        // Opted-in sleep protocols must restore mute before any buffered input.
        // Other providers keep their existing connect/flush ordering.
        const muteBeforeAudio = this.inputMuted && createdFrontend.provider.capabilities?.inputMuteOnSleep === true
        if (muteBeforeAudio) {
          createdFrontend.setInputMuted?.(true)
          this.clearPendingAudio()
        }
        if (this.pendingAudio.length) {
          // Describe the bounded reconnect buffer, never the audio itself.
          // This is the buffering window, not the age of the oldest retained
          // frame: overflow may already have discarded earlier frames.
          try {
            const sampleRate = createdFrontend.provider.inputSampleRate
            this.logger.info('realtime.audio.input_buffer_flushed', {
              provider: createdFrontend.provider.provider || createdFrontend.provider.key,
              adapter: createdFrontend.provider.key,
              retainedChunks: this.pendingAudio.length,
              droppedChunks: this.pendingAudioDropped,
              bufferingMs: this.pendingAudioSince === null ? 0 : Math.round(performance.now() - this.pendingAudioSince),
              ...(Number.isFinite(sampleRate) && sampleRate > 0 ? {
                retainedPcmDurationMs: Math.round(this.pendingAudio.reduce((bytes, audio) =>
                  bytes + Buffer.byteLength(audio, 'base64'), 0) / (sampleRate * 2) * 1000),
              } : {}),
            })
          } catch { /* Diagnostics must not interrupt audio recovery. */ }
        }
        this.pendingAudio.forEach(audio => createdFrontend.appendAudio(audio))
        this.clearPendingAudio()
        if (this.pendingImage) createdFrontend.appendImage(this.pendingImage)
        this.pendingImage = null
        if (!muteBeforeAudio) createdFrontend.setInputMuted?.(this.inputMuted)
        this.onReady(createdFrontend)
      })
      .catch(error => {
        if (this.frontend !== createdFrontend) return
        this.logger.error('realtime.connect_failed', {
          provider: createdFrontend.provider.provider || createdFrontend.provider.key,
          adapter: createdFrontend.provider.key,
          durationMs: Date.now() - connectStartedAt,
          error,
        })
        const classification = error instanceof RealtimeConfigurationError
          ? 'fatal'
          : createdFrontend.provider.classifyError(error.message)
        if (classification === 'fatal') {
          this.blockedError = error.message
          this.clearPendingAudio()
          this.clearPendingImage()
        }
        if (classification !== 'capacity_busy') {
          this.onConnectionState({
            state: 'unavailable',
            provider: createdFrontend.provider.provider || createdFrontend.provider.key,
            message: error.message,
          })
        }
        throw error
      })
      .finally(() => {
        if (this.connectPromise === createdConnectPromise) {
          this.connectPromise = null
        }
      })
    this.connectPromise = createdConnectPromise
    return createdConnectPromise
  }

  #handleProviderError(createdFrontend, error) {
    if (this.frontend !== createdFrontend) return
    const classification = createdFrontend.provider.classifyError(error.message)
    // A rejected session.update arrives before the normal event lifecycle.
    // Route it through the same bounded recovery as a rejected conversation.
    if (classification === 'content_safety' && error.realtimeEvent) {
      this.onEvent({
        type: 'error',
        error: { message: error.message },
        __voiceOrigin: 'session',
      })
      return
    }
    if (classification !== 'inactivity') {
      this.logger.warn('realtime.provider_error', {
        provider: createdFrontend.provider.provider || createdFrontend.provider.key,
        adapter: createdFrontend.provider.key,
        classification,
        error,
      })
    }
    if (classification === 'fatal') {
      this.blockedError = error.message
      this.clearPendingAudio()
      this.clearPendingImage()
      error.realtimeConnectionReported = true
    }
    if (classification !== 'inactivity' && classification !== 'capacity_busy') {
      this.reportError(error)
    }
  }

  #handleClose(createdFrontend) {
    if (this.frontend !== createdFrontend) return
    const connectedMs = this.connectedAt ? Date.now() - this.connectedAt : 0
    this.logger.warn('realtime.closed', {
      provider: createdFrontend.provider.provider || createdFrontend.provider.key,
      adapter: createdFrontend.provider.key,
      connectedMs,
      blocked: Boolean(this.blockedError),
    })
    this.frontend = null
    this.onDisconnected()
    if (!this.shouldReconnect()) return
    this.onConnectionState({
      state: 'unavailable',
      provider: this.providerKey,
      ...(this.blockedError ? { message: this.blockedError } : {}),
    })
    if (this.blockedError) return
    if (connectedMs >= this.stableConnectionMs) this.reconnectBackoff.reset()
    this.connectedAt = 0
    this.scheduleReconnect()
      .then(() => this.onReconnected())
      .catch(error => this.onReconnectError(error))
  }

  scheduleReconnect() {
    if (this.blockedError || this.ready) return Promise.resolve()
    if (this.scheduledReconnect) return this.scheduledReconnect.promise
    let resolveScheduled
    let rejectScheduled
    const promise = new Promise((resolve, reject) => {
      resolveScheduled = resolve
      rejectScheduled = reject
    })
    const scheduled = {
      promise,
      resolve: resolveScheduled,
      reject: rejectScheduled,
      timer: null,
    }
    scheduled.timer = setTimeout(() => {
      if (this.scheduledReconnect !== scheduled) {
        scheduled.resolve()
        return
      }
      this.scheduledReconnect = null
      this.connectNow().then(scheduled.resolve, scheduled.reject)
    }, this.reconnectBackoff.next())
    scheduled.timer.unref?.()
    this.scheduledReconnect = scheduled
    return promise
  }

  cancelReconnect() {
    const scheduled = this.scheduledReconnect
    if (!scheduled) return
    this.scheduledReconnect = null
    clearTimeout(scheduled.timer)
    scheduled.resolve()
  }

  detach({ clearAudio = true, notifyDisconnected = false } = {}) {
    if (clearAudio) this.clearPendingAudio()
    // Visual frames are point-in-time context. Never carry one across a
    // provider rebuild, even when reconnecting preserves queued microphone
    // audio.
    this.clearPendingImage()
    this.cancelReconnect()
    const staleFrontend = this.frontend
    this.frontend = null
    this.connectPromise = null
    if (staleFrontend && notifyDisconnected) this.onDisconnected()
    staleFrontend?.close()
  }

  reconnect() {
    this.detach({ clearAudio: false })
    return this.scheduleReconnect()
  }

  close(options) {
    this.detach(options)
  }
}
