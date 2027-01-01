import { randomUUID } from 'node:crypto'
import { GatewayServerEvent } from '../../../shared/protocol/realtime-events.mjs'
import {
  displayInputText,
  inputFileParts,
  inputText,
  normalizeInputParts,
  withAttachmentAnchors,
} from '../../../shared/input-parts.mjs'
import { streamingInputTranscript } from './input-transcript.mjs'

const PROVIDER_INPUT_EVENTS = new Set([
  'input_audio_buffer.speech_started',
  'input_audio_buffer.speech_stopped',
  'input_audio_buffer.committed',
  'conversation.item.ambient_audio_transcription.completed',
  'conversation.item.input_audio_transcription.started',
  'conversation.item.input_audio_transcription.delta',
  'conversation.item.input_audio_transcription.text',
  'conversation.item.input_audio_transcription.completed',
  'conversation.item.input_audio_transcription.failed',
])

/**
 * Owns user-input lifecycle semantics for one realtime connection.
 *
 * It translates provider VAD/transcription events and discrete text/file
 * submissions into the same Gateway turn model. Response, playback, task and
 * provider-connection lifecycles remain outside this boundary.
 */
export class RealtimeInputRuntime {
  constructor({
    ownerId,
    sessionId,
    turns,
    transcripts,
    inputAssets,
    conversationSync,
    announcementWindow,
    announcements,
    send,
    getFrontend,
    ensureFrontend,
    submitUserInput,
    clearResponseCandidate,
    expectResponseFor,
    shouldEnsurePermissionResponse,
    ensurePermissionResponseFor,
    reportFrontendError,
    onSpeechStarted = () => {},
    onSpeechStopped = () => {},
    createInputTurnId = () => `text_${randomUUID().replaceAll('-', '')}`,
  }) {
    this.ownerId = ownerId
    this.sessionId = sessionId
    this.turns = turns
    this.transcripts = transcripts
    this.inputAssets = inputAssets
    this.conversationSync = conversationSync
    this.announcementWindow = announcementWindow
    this.announcements = announcements
    this.send = send
    this.getFrontend = getFrontend
    this.ensureFrontend = ensureFrontend
    this.submitUserInput = submitUserInput || ((parts, context) => this.getFrontend().sendUserInput(parts, context))
    this.clearResponseCandidate = clearResponseCandidate
    this.expectResponseFor = expectResponseFor
    this.shouldEnsurePermissionResponse = shouldEnsurePermissionResponse
    this.ensurePermissionResponseFor = ensurePermissionResponseFor
    this.reportFrontendError = reportFrontendError
    this.onSpeechStarted = onSpeechStarted
    this.onSpeechStopped = onSpeechStopped
    this.createInputTurnId = createInputTurnId
  }

  handles(event) {
    return PROVIDER_INPUT_EVENTS.has(event?.type)
  }

  handleProviderEvent(event) {
    if (!this.handles(event)) return false

    if (event.type === 'input_audio_buffer.speech_started') {
      this.#startSpeech(event)
    } else if (event.type === 'input_audio_buffer.speech_stopped') {
      this.#stopSpeech(event)
    } else if (event.type === 'input_audio_buffer.committed') {
      this.#commitAudio(event)
    } else if (event.type === 'conversation.item.ambient_audio_transcription.completed') {
      this.turns.completeInput(event.item_id)
    } else if (event.type === 'conversation.item.input_audio_transcription.started') {
      this.#startTranscript(event)
    } else if (
      event.type === 'conversation.item.input_audio_transcription.delta'
      || event.type === 'conversation.item.input_audio_transcription.text'
    ) {
      this.#streamTranscript(event)
    } else if (event.type === 'conversation.item.input_audio_transcription.completed') {
      this.#completeTranscript(event)
    } else if (event.type === 'conversation.item.input_audio_transcription.failed') {
      const failedInput = this.turns.completeInput(event.item_id)
      if (failedInput.duplicate) return true
      this.send({
        type: GatewayServerEvent.TRANSCRIPT_DISCARD,
        role: 'user',
        turnId: failedInput.context?.turnId,
      })
    }
    return true
  }

  #startSpeech(event) {
    const started = this.turns.beginVoice(event.item_id)
    if (!started.accepted) return
    this.clearResponseCandidate()
    this.onSpeechStarted({
      turnId: started.context.turnId,
      source: 'realtime_provider',
    })
    this.announcementWindow.beginTurn(started.context.turnId)
    this.announcements.dismissActive()
    this.#clearPlaybackForInterruption()
    this.send({
      type: GatewayServerEvent.TURN_STARTED,
      turnId: started.context.turnId,
    })
    this.send({
      type: GatewayServerEvent.VOICE_STATE,
      state: 'listening',
      turnId: started.context.turnId,
    })
    if (!event.providerHandlesInterruption) {
      this.getFrontend()?.cancel({ reason: 'user_interruption', speech: true })
    }
  }

  // A frontend whose model finishes the speech it already generated keeps playing.
  #clearPlaybackForInterruption() {
    if (this.getFrontend()?.capabilities?.interruptionPlaysOut) return
    this.send({
      type: GatewayServerEvent.PLAYBACK_CLEAR,
      reason: 'user_interruption',
    })
  }

  #startTranscript(event) {
    const started = this.turns.beginVoice(event.item_id)
    if (!started.accepted) return
    // Some providers deliver transcription without a VAD start. Associate
    // the text with a voice turn without interrupting ongoing playback.
    this.turns.endSpeech()
    this.turns.commit(started.context)
    this.clearResponseCandidate()
    this.send({ type: GatewayServerEvent.TURN_STARTED, turnId: started.context.turnId })
  }

  #stopSpeech(event) {
    const stoppedTurn = this.turns.resolveInput(event.item_id)
    if (
      this.turns.isInputInvalid(event.item_id)
      || this.turns.isStale(stoppedTurn)
    ) {
      this.turns.invalidateInput(event.item_id)
      return
    }
    this.onSpeechStopped({
      turnId: stoppedTurn.turnId,
      source: 'realtime_provider',
      ...(event.reason ? { reason: String(event.reason) } : {}),
    })
    this.turns.endSpeech()
    this.announcementWindow.endSpeech()
    if (event.reason === 'turn_invalid') {
      this.turns.invalidateInput(event.item_id)
      this.announcementWindow.responseDone({ turnId: stoppedTurn.turnId, failed: true })
      this.announcements.flush()
      this.send({
        type: GatewayServerEvent.TRANSCRIPT_DISCARD,
        role: 'user',
        turnId: stoppedTurn.turnId,
        reason: 'turn_invalid',
      })
      this.send({
        type: GatewayServerEvent.VOICE_STATE,
        state: 'idle',
        turnId: stoppedTurn.turnId,
        origin: 'model',
      })
      return
    }
    this.expectResponseFor(stoppedTurn)
    this.send({
      type: GatewayServerEvent.VOICE_STATE,
      state: 'processing',
      turnId: stoppedTurn.turnId,
      origin: 'model',
    })
  }

  #commitAudio(event) {
    const committedInputTurn = this.turns.resolveInput(event.item_id)
    if (
      this.turns.isInputInvalid(event.item_id)
      || this.turns.isStale(committedInputTurn)
    ) {
      this.turns.invalidateInput(event.item_id)
      return
    }
    this.turns.endSpeech()
    this.announcementWindow.endSpeech()
    this.send({
      type: GatewayServerEvent.VOICE_STATE,
      state: 'processing',
      turnId: committedInputTurn.turnId,
      origin: 'model',
    })
  }

  #streamTranscript(event) {
    if (this.turns.isInputInvalid(event.item_id)) return
    const transcriptTurn = this.turns.resolveInput(event.item_id)
    if (this.turns.isStale(transcriptTurn)) return
    const transcript = streamingInputTranscript(event)
    if (!transcriptTurn?.turnId || !transcript) return
    this.send({
      type: GatewayServerEvent.TRANSCRIPT_DELTA,
      role: 'user',
      content: transcript,
      turnId: transcriptTurn.turnId,
      replace: true,
    })
  }

  #completeTranscript(event) {
    const revision = event.__transcriptRevision === true
    let transcriptTurn
    if (revision) {
      // Only a provider's local segmentation may revise an already completed
      // item. Never fall back to the current turn or reopen a speech boundary.
      if (!this.turns.correlation.isComplete(event.item_id)
        || this.turns.isInputInvalid(event.item_id)) return
      transcriptTurn = this.turns.resolveInput(event.item_id, { fallbackToCurrent: false })
      if (!this.turns.isUserTurnSinceBoundary(transcriptTurn)) return
    } else {
      const completedInput = this.turns.completeInput(event.item_id)
      transcriptTurn = completedInput.context
      if (completedInput.invalid
        || completedInput.duplicate
        || this.turns.isStale(transcriptTurn)) return
    }
    const transcript = String(event.transcript || '').trim()
    if (!transcript) {
      if (revision) return
      this.send({
        type: GatewayServerEvent.TRANSCRIPT_DISCARD,
        role: 'user',
        turnId: transcriptTurn.turnId,
      })
      return
    }
    if (!revision) this.turns.commit(transcriptTurn)
    this.transcripts.record(transcriptTurn.turnId, transcript)
    if (!revision && this.shouldEnsurePermissionResponse(transcriptTurn)) {
      this.ensurePermissionResponseFor(transcriptTurn)
    }
    this.conversationSync.record({
      ownerId: this.ownerId,
      sessionId: this.sessionId,
      id: `voice:user:${transcriptTurn.turnId}`,
      role: 'user',
      content: transcript,
      source: 'voice-user',
      turnId: transcriptTurn.turnId,
      inputs: this.inputAssets.metadataForParts(
        this.transcripts.parts(transcriptTurn.turnId),
      ),
    })
    this.send({
      type: GatewayServerEvent.TRANSCRIPT_FINAL,
      role: 'user',
      content: transcript,
      turnId: transcriptTurn.turnId,
    })
  }

  submit(event, { localOnly = false } = {}) {
    if (this.getFrontend()?.modelCapabilities?.textInput === false) {
      this.send({ type: GatewayServerEvent.ERROR, message: '当前模型仅支持语音输入，请使用麦克风。' })
      return
    }
    let parts
    try {
      parts = withAttachmentAnchors(normalizeInputParts(
        event.parts,
        { fallbackText: event.text },
      ))
    } catch (error) {
      this.send({ type: GatewayServerEvent.ERROR, message: error.message })
      return
    }
    const inputTurnId = this.createInputTurnId()
    parts = this.inputAssets.registerParts({
      ownerId: this.ownerId,
      sessionId: this.sessionId,
      turnId: inputTurnId,
      parts,
    })
    const text = inputText(parts)
    const display = displayInputText(parts)
    const {
      context: inputContext,
      supersededVoiceTurn,
    } = this.turns.beginManual(inputTurnId)
    this.clearResponseCandidate()
    this.announcementWindow.beginTurn(inputTurnId)
    this.announcementWindow.endSpeech()
    this.announcements.dismissActive()
    this.#clearPlaybackForInterruption()
    if (supersededVoiceTurn?.turnId) {
      this.send({
        type: GatewayServerEvent.TRANSCRIPT_DISCARD,
        role: 'user',
        turnId: supersededVoiceTurn.turnId,
        reason: 'superseded_by_manual_input',
      })
    }
    // The local consumer must distinguish an explicit submission from a
    // transcription that arrived without speech_started. Keep the wire event unchanged.
    this.send({ type: GatewayServerEvent.TURN_STARTED, turnId: inputTurnId }, { source: 'manual' })
    this.send({
      type: GatewayServerEvent.VOICE_STATE,
      state: 'processing',
      turnId: inputTurnId,
      origin: 'model',
    })
    this.getFrontend()?.cancel({ reason: 'user_interruption' })
    this.transcripts.record(inputTurnId, text || display)
    this.transcripts.recordParts(inputTurnId, inputFileParts(parts))
    this.conversationSync.record({
      ownerId: this.ownerId,
      sessionId: this.sessionId,
      id: `voice:user:${inputTurnId}`,
      role: 'user',
      content: display,
      source: 'text-user',
      turnId: inputTurnId,
      inputs: this.inputAssets.metadataForParts(parts),
    })
    this.send({
      type: GatewayServerEvent.TRANSCRIPT_FINAL,
      role: 'user',
      content: display,
      turnId: inputTurnId,
    })
    if (localOnly) {
      this.turns.finishManualResponse(inputContext)
      this.send({ type: GatewayServerEvent.VOICE_STATE, state: 'idle', turnId: inputTurnId, origin: 'model' })
      return
    }
    // A rejected item or cancelled request may never produce response.created.
    // A timeout during an already-started reply must still be reported, but
    // late outcomes from a superseded turn must not reset the new turn.
    const failInput = error => {
      if (inputContext.turnGeneration !== this.turns.current().turnGeneration) return
      if (!this.turns.failManualInput(inputContext) && !error) return
      this.announcementWindow.responseDone({ turnId: inputTurnId, failed: true })
      this.send({
        type: GatewayServerEvent.VOICE_STATE,
        state: 'idle',
        turnId: inputTurnId,
        origin: 'model',
      })
      if (error) this.reportFrontendError(error)
      this.announcements.flush()
    }
    this.ensureFrontend()
      .then(() => this.submitUserInput(parts, inputContext))
      .then(outcome => {
        if (outcome?.timedOut) {
          failInput(new Error(outcome.phase === 'inactivity'
            ? '实时模型回复中断，请再试一次。'
            : '实时模型没有开始回复，请再试一次。'))
        } else if (outcome?.failed || outcome?.cancelled || outcome?.skipped) {
          // Provider errors already travel through the session error handler.
          failInput()
        } else if (this.getFrontend()?.capabilities?.automaticUserResponses) {
          // Native input scheduling does not reserve a Realtime response slot.
          this.turns.finishManualResponse(inputContext)
        }
      })
      .catch(failInput)
  }
}
