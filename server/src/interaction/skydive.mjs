import { silentAsr } from './silent-asr.mjs'
import { DesktopConversationStore, SkydiveAgent, createComputerModel } from '../../../packages/skydive/src/index.mjs'
import { computerModelConnection, configuredComputerModel, supportsSkydiveFrontend } from '../../../shared/computer-settings.mjs'
import { GatewayServerEvent as Event } from '../../../shared/protocol/realtime-events.mjs'
import { desktopChannel } from './desktop-channel.mjs'
import { delegatedTool, skydiveCompletion, skydiveProfile, skydiveQuestion, skydiveUpdate } from './skydive-profile.mjs'

// Avoid starting capture for a standalone status question while idle.
function isProgressQuery(text) {
  const query = text.trim().toLowerCase().replace(/[，。！？?!,.'’\s]/gu, '')
    .replace(/^(?:请问|我想问一下)?(?:你)?(?:现在|目前)?(?:你)?/u, '')
    .replace(/[啊呀呢]$/u, '')
  return [
    /^进度(?:如何|怎么样了?|到哪了|到哪里了)?$/u,
    /^(?:做|弄|执行|处理|进行|操作)到(?:哪一步|哪里|哪|什么程度)了?$/u,
    /^(?:做|弄|执行|处理|操作)(?:完|好)了?(?:吗|没|没有)$/u,
    /^(?:完成|搞定|好)了?(?:吗|没|没有)$/u,
    /^还在(?:做|执行|处理|操作|跑)吗$/u,
    /^(?:做|弄|处理|执行|进行)得?怎么样了?$/u,
    /^(?:怎么样了|在做什么|在干什么|在干嘛|有进展吗|有进度吗|还要多久|什么进度|什么情况)$/u,
    /^(?:howisitgoing|anyupdates?|areyoudone|whatstheprogress|status|areyoustillworking)$/u,
  ].some(pattern => pattern.test(query))
}

// The application owns configuration, the Electron IPC transport and the
// conversation store. No process-global mode or model lives in the Agent.
export function createSkydiveInteractionFactory({
  env = process.env,
  port,
  enabled = env.QWEN_AUDIO_COMPUTER_USE === '1',
  createAsr = silentAsr,
  createModel = () => createComputerModel({
    ...computerModelConnection(env),
    fastModel: configuredComputerModel(env)?.trim() || undefined,
    slowModel: env.QWEN_AUDIO_COMPUTER_SLOW_MODEL?.trim() || undefined,
  }),
} = {}) {
  if (!port) return null
  const conversations = new DesktopConversationStore({
    fastFrames: env.QWEN_AUDIO_COMPUTER_FAST_FRAMES,
    slowFrames: env.QWEN_AUDIO_COMPUTER_SLOW_FRAMES,
  })
  // Keep the most recent selection across transport reconnects. The desktop
  // sends a generation even when it was toggled while nobody was connected.
  let silent = false
  let generation
  let released = Promise.resolve()
  return function createInteraction({ clientType, provider, ...session }) {
    if (clientType !== 'desktop' || provider.key !== 'dashscope'
      || !supportsSkydiveFrontend(provider.key, provider.model?.())) return null

    const interaction = new SkydiveInteraction({
      ...session, conversations, createModel,
      createAsr: options => createAsr({ provider, ...options }),
      createHost: active => desktopChannel(port, { released, active }),
      retire(agent, reason) {
        const closed = agent.close(reason).catch(() => session.logger.warn('computer_use.close_failed', {}))
        released = Promise.all([released, closed]).then(() => {})
      },
    })
    function onMessage({ data }) {
      if (data?.type !== 'computer-mode') return
      const changed = data.generation !== undefined && generation !== undefined && data.generation !== generation
      generation = data.generation ?? generation
      enabled = data.enabled === true
      const reason = data.reason === 'emergency_stop' ? 'emergency_stop' : 'mode_off'
      if (changed || !enabled) conversations.reset(reason, session.logger)
      silent = enabled && data.silent === true
      interaction.select(enabled, reason, changed, silent)
    }
    interaction.detach = () => port.off('message', onMessage)
    port.on('message', onMessage)
    interaction.select(enabled, 'connect', false, silent)
    port.postMessage({ type: 'computer-mode-query' })
    return interaction
  }
}

const withoutPunctuation = text => text.replace(/[。！？，,.!?\s]+$/u, '')

// Select only user-facing facts. Never forward plans, actions, screenshots
// or raw failure messages from the host or model provider.
function userFacingUpdate({ phase, reason, summary, text }) {
  if (phase === 'paused' && reason === 'guide_only') {
    return { kind: 'needs_input', text: '仅指引模式已阻止键盘或鼠标操作。需要我在屏幕上标出下一步吗？' }
  }
  if (phase === 'failed') {
    let message = '电脑操作未能完成。'
    if (reason === 'input_permission_denied') message = '桌面应用缺少 macOS 辅助功能权限，无法操作键盘和鼠标。'
    if (reason === 'invalid_decision') message = '没能解析下一步桌面操作，执行已停止。'
    return { kind: 'failed', text: message }
  }
  const message = (phase === 'running' ? summary : text)?.trim()
  if (!message) return
  if (phase === 'running') return { kind: 'progress', text: message }
  if (phase === 'reported') return { kind: reason === 'completed' ? 'completed' : 'result', text: message }
  if (phase === 'paused') return { kind: reason === 'needs_input' ? 'needs_input' : 'blocked', text: message }
}

// Only a turn admitted by this interaction may submit or amend a task.
// Disabling, muting or changing the connection invalidates its late ASR events.
export class SkydiveInteraction {
  inputRoute = null
  get silent() { return this.inputRoute !== null }
  active = false
  silentToolName = delegatedTool.function.name
  lastUpdate = null
  generation = 0
  constructor({ ownerId, sessionId, conversations, createModel, createHost, retire, logger,
    createAsr, onInputReady, canSubmit, appendContext, modeChanged, requestSpeech, onError, onSettled }) {
    Object.assign(this, { ownerId, sessionId, conversations, createModel, createHost, retire, logger,
      createAsr, onInputReady, canSubmit, appendContext, modeChanged, requestSpeech, onError, onSettled })
  }

  get running() { return this.agent?.running === true }
  profile(context) { return skydiveProfile(context) }

  select(enabled, reason, changed = false, silent = false) {
    const routeChanged = this.silent !== silent
    if (enabled === this.active && !changed && !routeChanged) return
    if (enabled !== this.active || changed) this.pause(reason)
    else this.resetSpeech()
    this.active = enabled
    this.inputRoute = silent ? { appendAudio: audio => this.#appendSilentAudio(audio) } : null
    if (reason !== 'connect') this.modeChanged({ routeChanged })
  }

  resetSpeech() {
    const previous = this.asr
    this.asr = null
    previous?.close()
    this.turn = null
    this.lastUpdate = null
  }

  #appendSilentAudio(audio) {
    if (!this.silent || !this.canSubmit(true)) return
    if (!this.asr) {
      const stream = this.createAsr({
        onReady: ({ model, provider, inputSampleRate }) => {
          if (stream !== this.asr) return
          this.logger.info('computer_use.silent_asr_ready', { model })
          this.onInputReady?.({ provider, inputSampleRate })
        },
        onError: error => { if (stream === this.asr) this.onError(error) },
        onText: (text, turnId) => {
          if (stream !== this.asr || !this.silent || !this.canSubmit(true) || !text?.trim()) return
          this.logger.info('computer_use.transcript', {
            turnId, source: 'silent_final', characters: text.length,
          })
          this.turn = { turnId, voice: true, stopped: true }
          this.dispatch(this.turn, text)
        },
      })
      this.asr = stream
    }
    this.asr.append(audio)
  }

  pause(reason) {
    // Releasing the conversational provider is intentional when ASR takes over.
    if (reason === 'provider_disconnected' && this.silent) return
    this.resetSpeech()
    this.generation++
    const previous = this.agent
    this.agent = null
    if (previous) this.retire(previous, reason)
  }

  close(reason) {
    this.detach?.()
    this.active = false
    this.inputRoute = null
    this.pause(reason)
  }

  beginTurn(turnId, voice) {
    if (this.turn?.turnId === turnId) return
    this.turn = this.active && this.canSubmit(voice) ? { turnId, voice, content: '', updates: 0 } : null
  }

  onSpeechStarted({ turnId, knownTurn }) {
    // ASR can start before VAD. Preserve its text without reviving a discarded turn.
    if (this.silent) return
    if (!knownTurn) this.beginTurn(turnId, true)
    if (this.turn?.turnId === turnId) this.turn.vad = true
  }

  onSpeechStopped({ turnId, reason }) {
    const turn = this.turn
    if (!turn?.voice || turn.turnId !== turnId || turn.stopped) return
    turn.stopped = true
    const text = turn.final ?? turn.content
    const source = turn.final ? 'final' : text ? 'stream' : 'no_stream_text'
    this.logger.info('computer_use.transcript', {
      turnId, source, updates: turn.updates, characters: text.length, reason,
    })
    if (reason === 'turn_invalid') {
      this.turn = null
      return
    }
    if (text) this.dispatch(turn, text)
  }

  onInput({ type, turnId, role, content }, { source } = {}) {
    if (!this.active || !turnId) return
    if (type === Event.TURN_STARTED) {
      // A missing VAD event doesn't make a transcription a typed command.
      if (this.silent && source !== 'manual') return
      return this.beginTurn(turnId, source !== 'manual')
    }
    const turn = this.turn
    if (role !== 'user' || turn?.turnId !== turnId) return
    if (type === Event.TRANSCRIPT_DISCARD) {
      this.turn = null
    } else if (type === Event.TRANSCRIPT_DELTA && turn.voice && !turn.stopped) {
      turn.content = content
      turn.updates++
    } else if (type === Event.TRANSCRIPT_FINAL && content?.trim()) {
      // An early final does not validate a turn while VAD is still listening.
      if (turn.vad && !turn.stopped) {
        turn.final = content
        return
      }
      turn.stopped = true
      const duplicate = turn.sent && withoutPunctuation(turn.sent) === withoutPunctuation(content)
      this.logger.info('computer_use.transcript', {
        turnId, characters: content.length, source: duplicate ? 'duplicate' : turn.sent ? 'revision' : 'final',
      })
      if (!duplicate) this.dispatch(turn, content)
    }
  }

  dispatch(turn, text) {
    if (!this.active || !this.canSubmit(turn.voice)) return
    const { turnId } = turn
    if (!this.silent && isProgressQuery(text)) {
      this.logger.info('computer_use.progress_query', { turnId })
      return
    }
    const revision = Boolean(turn.sent)
    turn.sent = text
    if (revision) {
      // Corrections can change a running task, never restart a completed one.
      this.agent?.steer(text, { turnId })
      return
    }
    try {
      if (!this.agent) {
        const generation = this.generation
        const active = () => this.active && generation === this.generation && this.canSubmit(false)
        this.agent = new SkydiveAgent({
          conversation: this.conversations.select(this.ownerId, this.sessionId, this.logger),
          infer: this.createModel(), isSilent: () => this.silent, host: this.createHost(active), logger: this.logger, active,
          publish: state => { if (active()) this.publish(state) },
          onError: error => { if (active()) this.onError(error) },
        })
      }
      const agent = this.agent
      const work = agent.submit(text, { turnId })
      if (work) void work.then(() => { if (agent === this.agent) this.onSettled() })
    } catch (error) {
      this.logger.warn('computer_use.exit', { reason: 'initialization_error', round: 0, actionCount: 0 })
      this.publish({ phase: 'failed' })
      this.onError(error)
    }
  }

  publish(state) {
    if (this.silent) return
    // A new run or correction may legitimately have the same summary.
    if (state.phase === 'observing' || state.phase === 'idle') this.lastUpdate = null
    const next = userFacingUpdate(state)
    if (!next || (this.lastUpdate?.kind === next.kind && this.lastUpdate.text === next.text)) return
    this.lastUpdate = next
    const turn = this.turn
    const sent = turn?.sent
    // A newer turn may still be speaking, waiting for ASR, or asking for progress.
    // Only a submitted instruction can own the completion of the running task.
    const completion = next.kind === 'completed' && (!turn || Boolean(sent))
      && state.lastFastDecision != null && state.lastFastDecision !== 'idle'
    if (!completion && next.kind !== 'needs_input') {
      void this.appendContext(skydiveUpdate(next.kind, next.text)).catch(() => {
        this.logger.warn('computer_use.context_failed', { kind: next.kind })
      })
      return
    }

    if (turn?.voice && !turn.stopped) return
    const message = completion ? skydiveCompletion(next.text) : skydiveQuestion(next.text)
    const event = completion ? 'computer_use.completion' : 'computer_use.clarification'
    // Recheck queued speech even for a correction within the same ASR turn.
    const current = () => !this.silent && this.active && this.lastUpdate === next && this.turn === turn && this.canSubmit(false)
      && (!completion || turn?.sent === sent)
    void this.requestSpeech(message, current).then(result => {
      this.logger.info(event, {
        turnId: turn?.turnId, responseId: result?.responseId,
        completed: result?.completed === true, skipped: Boolean(result?.skipped || result?.blocked || result?.cancelled),
      })
    }).catch(() => this.logger.warn(event + '_failed', { turnId: turn?.turnId }))
  }
}
