import { conversationItem, doubaoOutput, doubaoWire, id } from './doubao-protocol.mjs'

const FRAME_MS = 20
const FRAME_BYTES = 16_000 * 2 * FRAME_MS / 1000

// Worklets send tiny slices; a reconnect may instead flush many at once.
// Keep the wire near real time without padding a muted microphone.
function microphone(send) {
  let pcm = Buffer.alloc(0)
  let due = 0
  let timer
  function schedule() {
    if (!send || timer || pcm.length < FRAME_BYTES) return
    timer = setTimeout(() => {
      timer = undefined
      send(next(), { audio: true })
    }, Math.max(0, due - performance.now()))
    timer.unref?.()
  }
  function next() {
    const frame = pcm.toString('base64', 0, FRAME_BYTES)
    pcm = pcm.subarray(FRAME_BYTES)
    const now = performance.now()
    // Absorb small timer drift, but never catch up with a burst after a pause.
    due = (Math.abs(now - due) <= 2 ? due : now) + FRAME_MS
    schedule()
    return doubaoWire.audioAppend(frame)
  }
  return {
    append(audio) {
      const chunk = Buffer.from(audio, 'base64')
      pcm = pcm.length ? Buffer.concat([pcm, chunk]) : chunk
      // Limit delayed input to the most recent half second.
      if (pcm.length > FRAME_BYTES * 25) pcm = pcm.subarray(-FRAME_BYTES * 25)
      if (pcm.length < FRAME_BYTES || timer) return null
      if (due <= performance.now() || !send) return next()
      schedule()
      return null
    },
    reset() {
      clearTimeout(timer)
      timer = undefined
      pcm = Buffer.alloc(0)
      due = 0
    },
  }
}

// Seed 1.3 owns interruption. ASR is a parallel transcript, not a VAD signal.
export function createDoubaoSeedRealtimeProtocol({ send } = {}) {
  const input = microphone(send)
  let active = null
  const ended = new Set()
  let asrItem = ''
  let muted = false
  const toolBatches = new Map()

  function finish(event, interrupted = false) {
    const response_id = active.id
    if (active.wireId) {
      ended.add(active.wireId)
      if (ended.size > 32) ended.delete(ended.values().next().value)
    }
    active = null
    const done = doubaoOutput({
      ...event,
      type: 'response.done',
      ...(interrupted ? { response: { ...event.response, status: 'cancelled' } } : {}),
    }, response_id)
    if (interrupted) done.unshift({ type: 'response.interrupted', response_id })
    return done
  }

  function transcript(event) {
    if (event.type.endsWith('.started')) asrItem = event.item_id || id('item')
    const item_id = event.item_id || asrItem
    if (event.type.endsWith('.delta')) {
      return { ...event, item_id, text: '', stash: event.delta || event.text || '' }
    }
    if (event.type.endsWith('.completed')) {
      return { ...event, item_id, transcript: event.transcript || event.text || '' }
    }
    return { ...event, item_id }
  }

  function normalizeIncoming(event) {
    if (event?.type === 'error') {
      active = null
      toolBatches.clear()
      return event
    }
    if (event?.type === 'input_audio_buffer.committed') return null
    if (event?.type?.startsWith('conversation.item.input_audio_transcription.')) return transcript(event)
    if (!event?.type?.startsWith('response.')) return event

    // created/canceled can carry only question_id. Output has its own
    // response_id, and a usage-only done may carry neither.
    const question = event.question_id
    const wireId = event.response_id || event.response?.id
    // A late delta must not bind the previous wire id to a new question.
    if (wireId && ended.has(wireId)) return null
    if (event.type === 'response.created') {
      if (active && (wireId ? active.wireId === wireId : question && active.question === question)) return null
      const events = active ? finish({}, true) : []
      active = { id: wireId || id('response'), question, wireId }
      events.push({ ...event, response: { ...event.response, id: active.id } })
      return events
    }
    if (!active || (question && active.question && question !== active.question)) return null
    if (wireId && active.wireId && wireId !== active.wireId) return null
    active.wireId ||= wireId
    if (event.type === 'response.canceled') return finish(event, true)
    if (event.type === 'response.done') return finish(event)
    const events = doubaoOutput(event, active.id)
    if (event.type === 'response.function_call_arguments.done' && events.length > 1) {
      // The cloud waits for all outputs in one items array. Keep collection
      // local to this connection; independent batches may finish out of order.
      const batch = new Map(events.map(call => [call.call_id, null]))
      for (const callId of batch.keys()) toolBatches.set(callId, batch)
    }
    return events
  }

  return Object.freeze({
    ...doubaoWire,
    normalizeIncoming,
    audioAppend: audio => muted ? null : input.append(audio),
    inputMute() {
      if (muted) return null
      muted = true
      input.reset()
      return doubaoWire.inputMute()
    },
    inputUnmute() {
      if (!muted) return null
      muted = false
      return doubaoWire.inputUnmute()
    },
    conversationItemCreate(item) {
      const entry = conversationItem(item)
      if (!entry) return null
      if (entry.role !== 'tool') {
        // History is a sequence of complete QA pairs. A context receipt is
        // not a user decision, a spoken response or completion of the task.
        const receipt = {
          type: 'message', id: id('item'), role: 'assistant',
          content: [{ type: 'input_text', text: '已收到上下文。' }],
        }
        return { type: 'conversation.item.create', items: [entry, receipt] }
      }
      const output = { type: 'message', ...entry }
      const batch = toolBatches.get(output.call_id)
      if (!batch) return { type: 'conversation.item.create', items: [output] }
      batch.set(output.call_id, output)
      const items = [...batch.values()]
      if (items.includes(null)) return null
      for (const callId of batch.keys()) toolBatches.delete(callId)
      return { type: 'conversation.item.create', items }
    },
    // This is literal TTS, never a user query or response instructions.
    responseCreate: response => response?.speechText
      ? { type: 'speech_text_buffer.commit', speech_id: id('speech'), text: response.speechText }
      : null,
    responseCancel: () => null,
    sessionClose() {
      input.reset()
      active = null
      ended.clear()
      toolBatches.clear()
      return doubaoWire.sessionClose()
    },
  })
}
