import { DesktopConversationStore, SkydiveAgent, createComputerModel } from '../../../packages/skydive/src/index.mjs'
import { computerModelConnection, configuredComputerModel, supportsSkydiveFrontend } from '../../../shared/computer-settings.mjs'
import { GatewayServerEvent as Event } from '../../../shared/protocol/realtime-events.mjs'
import { desktopChannel } from './desktop-channel.mjs'
import { delegatedTool, skydiveProfile, skydiveQuestion } from './skydive-profile.mjs'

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
  let generation
  let released = Promise.resolve()
  return function createInteraction({ clientType, provider, ...session }) {
    if (clientType !== 'desktop' || provider.key !== 'dashscope'
      || !supportsSkydiveFrontend(provider.key, provider.model?.())) return null

    const interaction = new SkydiveInteraction({
      ...session, conversations, createModel,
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
      interaction.select(enabled, reason, changed)
    }
    interaction.detach = () => port.off('message', onMessage)
    port.on('message', onMessage)
    interaction.select(enabled, 'connect')
    port.postMessage({ type: 'computer-mode-query' })
    return interaction
  }
}

const withoutPunctuation = text => text.replace(/[。！？，,.!?\s]+$/u, '')

// Only a turn admitted by this interaction may submit or amend a task.
// Disabling, muting or changing the connection invalidates its late ASR events.
export class SkydiveInteraction {
  active = false
  silentToolName = delegatedTool.function.name
  state = null
  generation = 0
  constructor({ ownerId, sessionId, conversations, createModel, createHost, retire, logger,
    canSubmit, refresh, modeChanged, ask, onError, onSettled }) {
    Object.assign(this, { ownerId, sessionId, conversations, createModel, createHost, retire, logger,
      canSubmit, refresh, modeChanged, ask, onError, onSettled })
  }

  get running() { return this.agent?.running === true }
  profile(context) { return skydiveProfile(context, this.state) }

  select(enabled, reason, changed = false) {
    if (enabled === this.active && !changed) return
    this.pause(reason)
    this.active = enabled
    if (reason !== 'connect') this.modeChanged()
  }

  pause(reason) {
    this.turn = null
    this.state = null
    this.generation++
    const previous = this.agent
    this.agent = null
    if (previous) this.retire(previous, reason)
  }

  close(reason) {
    this.detach?.()
    this.active = false
    this.pause(reason)
  }

  onSpeechStarted({ turnId }) {
    if (!this.active || !this.canSubmit(true)) return
    this.turn = { turnId, content: '', updates: 0, voice: true }
    this.refresh({ refreshSession: 'immediate' })
  }

  onSpeechStopped({ turnId, reason }) {
    const turn = this.turn
    if (!turn?.voice || turn.turnId !== turnId || turn.stopped) return
    turn.stopped = true
    const source = turn.content ? 'stream' : 'no_stream_text'
    this.logger.info('computer_use.transcript', {
      turnId, source, updates: turn.updates, characters: turn.content.length, reason,
    })
    if (turn.content) this.dispatch(turn, turn.content)
  }

  onInput({ type, turnId, role, content }, { source } = {}) {
    if (!this.active || !turnId) return
    if (type === Event.TURN_STARTED) {
      // A missing VAD event doesn't make a transcription a typed command.
      if (this.turn?.turnId === turnId) return
      const voice = source !== 'manual'
      this.turn = this.canSubmit(voice) ? { turnId, voice, content: '', updates: 0 } : null
      return
    }
    const turn = this.turn
    if (role !== 'user' || turn?.turnId !== turnId) return
    if (type === Event.TRANSCRIPT_DISCARD) {
      this.turn = null
    } else if (type === Event.TRANSCRIPT_DELTA && turn.voice && !turn.stopped) {
      turn.content = content
      turn.updates++
    } else if (type === Event.TRANSCRIPT_FINAL && content?.trim()) {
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
    if (isProgressQuery(text)) {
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
          infer: this.createModel(), host: this.createHost(active), logger: this.logger, active,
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

  publish({ phase, summary, reason, text }) {
    const next = { phase }
    if (phase === 'running' || phase === 'checking') next.summary = summary || this.state?.summary
    if (phase === 'reported' || phase === 'paused') next.text = text
    // Only forward known failure descriptions. Raw provider errors may contain private data.
    if (phase === 'failed' && reason === 'input_permission_denied') {
      next.text = '桌面应用缺少 macOS 辅助功能权限，无法操作键盘和鼠标。'
    }
    if (phase === 'failed' && reason === 'invalid_decision') {
      next.text = '没能解析下一步桌面操作，执行已停止。'
    }
    if (this.state?.phase === phase && this.state.summary === next.summary && this.state.text === next.text) return
    this.state = next
    this.refresh()
    if (phase !== 'paused' || reason !== 'needs_input' || !text?.trim()) return

    // A new utterance or mode change makes an enqueued question obsolete.
    const turn = this.turn
    if (turn?.voice && !turn.stopped) return
    const current = () => this.active && this.state === next && this.turn === turn && this.canSubmit(false)
    void this.ask(skydiveQuestion(text), current).then(result => {
      this.logger.info('computer_use.clarification', {
        turnId: turn?.turnId, responseId: result?.responseId,
        completed: result?.completed === true, skipped: Boolean(result?.skipped || result?.blocked),
      })
    }).catch(() => this.logger.warn('computer_use.clarification_failed', { turnId: turn?.turnId }))
  }
}
