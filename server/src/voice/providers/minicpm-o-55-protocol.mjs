import { randomUUID } from 'node:crypto'
import { openAiCompatibleProtocol } from './openai-compatible-protocol.mjs'
import { float32Base64ToPcm16, pcm16Base64ToFloat32 } from './minicpm-pcm.mjs'

const UNIT_BYTES = 16000 * 2
const SILENCE = Buffer.alloc(16000 * 4).toString('base64')

function startResponse(id) {
  return { type: 'response.created', response_id: id, response: { id, status: 'in_progress' } }
}

function finishResponse(id) {
  return { type: 'response.done', response_id: id, response: { id, status: 'completed' } }
}

// ModelBest audio FC duplex. A speech turn can span multiple one-second
// Units. Tool call IDs are scoped to one socket and may restart at reconnect.
export function createMiniCpm55Protocol({ connectionId = randomUUID(), send } = {}) {
  const prefix = connectionId + ':'
  const calls = new Set()
  const unit = Buffer.alloc(UNIT_BYTES)
  let filled = 0
  let index = 0
  let ready = false
  let speech
  let spokenRequestId = ''
  let silenceTimer

  function inputUnit(audio) {
    return {
      type: 'input.append',
      input: { input_id: 'unit_' + String(index++).padStart(6, '0'), audio_base64: audio },
    }
  }

  function inputUnmute() {
    clearInterval(silenceTimer)
    silenceTimer = undefined
  }

  function reset() {
    inputUnmute()
    ready = false
    speech = null
    spokenRequestId = ''
    filled = 0
    calls.clear()
  }

  function audioAppend(base64) {
    if (!ready || silenceTimer) return null
    const pcm = Buffer.from(base64, 'base64')
    if (pcm.length % 2 || pcm.length > UNIT_BYTES) {
      throw new Error('MiniCPM-o 5.5 要求不超过一秒的 PCM16 音频片段')
    }
    const copied = pcm.copy(unit, filled)
    filled += copied
    if (filled < UNIT_BYTES) return null
    const audio = pcm16Base64ToFloat32(unit.toString('base64'))
    filled = pcm.copy(unit, 0, copied)
    return inputUnit(audio)
  }

  function toolCall(event) {
    const key = event.tool_call_id
    if (typeof key !== 'string' || !key || calls.has(key)) return null
    calls.add(key)
    if (calls.size > 512) calls.delete(calls.values().next().value)
    const id = 'resp_' + randomUUID()
    const args = event.call?.arguments
    return [
      startResponse(id),
      {
        type: 'response.function_call_arguments.done', response_id: id,
        call_id: prefix + key, name: event.call?.name || '',
        // Route parse failures through normal argument validation. An empty
        // object might be a valid command with side effects.
        arguments: event.error ? 'null' : typeof args === 'string' ? args : JSON.stringify(args ?? null),
      },
      finishResponse(id),
    ]
  }

  function delta(event) {
    const text = (Array.isArray(event.steps) ? event.steps : [])
      .filter(step => step?.kind === 'text' && typeof step.text === 'string')
      .map(step => step.text).join('')
    if (!event.audio && !text) return null
    const events = []
    if (!speech) {
      speech = { id: 'resp_' + randomUUID(), text: '' }
      const started = startResponse(speech.id)
      if (spokenRequestId) started.__voiceRequestId = spokenRequestId
      spokenRequestId = ''
      events.push(started)
    }
    if (text) {
      speech.text += text
      events.push({ type: 'response.audio_transcript.delta', response_id: speech.id, delta: text })
    }
    if (event.audio) {
      events.push({
        type: 'response.audio.delta', response_id: speech.id,
        delta: float32Base64ToPcm16(event.audio), sampleRate: 24000,
      })
    }
    return events
  }

  function normalizeIncoming(event) {
    if (event.type === 'session.created') {
      ready = true
      // session.init was already sent on socket open.
      return { type: 'session.updated', session: { id: event.session_id } }
    }
    if (event.type === 'error' || event.type === 'session.closed') {
      reset()
      if (event.reason === 'client_closed') return null
      const code = event.code || event.reason
      const message = event.message || event.error?.message || 'MiniCPM-o 5.5 会话结束'
      return { type: 'error', error: { code, message: [code, message].filter(Boolean).join(' ') } }
    }
    if (!ready) return null
    switch (event.type) {
      case 'response.tool_call.done':
        return toolCall(event)
      case 'response.spoken.delta':
        return delta(event)
      case 'response.spoken.end':
        // Terminal text can precede the final PCM packet, even across
        // unit.committed. The next Unit brackets that packet.
        if (speech && ['turn_eos', 'listen'].includes(event.reason)) {
          speech.final = event.full_text || speech.text
        }
        return null
      case 'response.unit.started': {
        // Only the Unit echoes the request ID. Carry it onto the start of
        // speech in this Unit, never onto tool calls or a later user turn.
        spokenRequestId = event.standalone_events?.at(-1)?.event_id || ''
        if (speech?.final === undefined) return null
        const { id, final } = speech
        speech = null
        const events = []
        if (final) events.push({ type: 'response.audio_transcript.done', response_id: id, transcript: final })
        events.push(finishResponse(id))
        return events
      }
      // Queue notifications, private reasoning, and incomplete calls stay local.
      default:
        return null
    }
  }

  return {
    ...openAiCompatibleProtocol,
    connectionMessages: ({ session }) => [{
      type: 'session.init',
      payload: {
        fc_duplex: true, generate_audio: true,
        system: { segments: [{ kind: 'text', text: session.instructions }], tools: session.tools },
      },
    }],
    encodeOutgoing: frame => frame,
    normalizeIncoming,
    audioAppend,
    inputMute() {
      if (!ready || silenceTimer) return
      filled = 0
      // Tool results and trailing speech advance on the next real-time Unit.
      silenceTimer = setInterval(() => send?.(inputUnit(SILENCE), { correlate: false }), 1000)
      silenceTimer.unref?.()
    },
    inputUnmute,
    responseCreate(response) {
      const content = [response?.instructions, response?.content].filter(Boolean).join('\n')
      return content ? { type: 'response.create', response: { content } } : false
    },
    correlateResponseCreate: ({ response }, requestId) => ({
      type: 'input.standalone_event', event_id: requestId, content: response.content,
    }),
    responseCorrelationId: event => event.__voiceRequestId || '',
    conversationItemCreate(item) {
      if (item.type !== 'function_call_output') return null
      if (!item.call_id.startsWith(prefix)) throw new Error('MiniCPM-o 工具调用所属连接已关闭')
      const key = item.call_id.slice(prefix.length)
      if (!calls.has(key)) throw new Error('未知 MiniCPM-o 工具调用')
      return { type: 'input.tool_result', tool_call_id: key, content: item.output }
    },
    imageAppend: () => null,
    sessionUpdate: () => null,
    responseCancel: () => null,
    sessionClose() {
      reset()
      return { type: 'session.close' }
    },
  }
}
