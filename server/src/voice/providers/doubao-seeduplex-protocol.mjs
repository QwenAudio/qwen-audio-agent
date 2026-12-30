import { conversationItem, doubaoOutput, doubaoWire, id, textFromItem } from './doubao-protocol.mjs'

export function pcmFloat32Base64ToPcm16(value) {
  const input = Buffer.from(String(value || ''), 'base64')
  if (input.length % 4 !== 0) {
    throw new Error('Doubao Seeduplex 返回了无效的 Float32 PCM 音频')
  }
  const output = Buffer.allocUnsafe(input.length / 2)
  for (let source = 0, target = 0; source < input.length; source += 4, target += 2) {
    const sample = Math.max(-1, Math.min(1, input.readFloatLE(source)))
    const pcm = sample < 0
      ? Math.round(sample * 0x8000)
      : Math.round(sample * 0x7fff)
    output.writeInt16LE(pcm, target)
  }
  return output.toString('base64')
}

export function createDoubaoSeeduplexProtocol() {
  let activeResponseId = ''
  let pendingUserText = ''
  let activeAsrItemId = ''
  let endedAsrItemId = ''

  // 1.2 starts streaming output without an explicit response.created.
  const normalizeResponseEvent = event => {
    if (!event?.type?.startsWith('response.')) return event
    const current = activeResponseId || event.response_id || event.response?.id || id('response')
    const events = doubaoOutput(event, current, pcmFloat32Base64ToPcm16)
    if (!events) return event
    if (!activeResponseId) events.unshift({ type: 'response.created', response: { id: current } })
    activeResponseId = event.type === 'response.done' ? '' : current
    return events
  }

  return Object.freeze({
    ...doubaoWire,

    normalizeIncoming(event) {
      if (event?.type === 'error') return event
      if (event?.type === 'response.canceled') {
        return normalizeResponseEvent({
          ...event,
          type: 'response.done',
          response: { ...event.response, status: 'cancelled' },
        })
      }
      // Doubao ASR events arrive with item_id but the Gateway input pipeline
      // expects realtime-protocol field names and a paired speech boundary. The
      // live endpoint never emits input_audio_buffer.speech_started,
      // speech_stopped or committed, so both ends of one utterance are
      // synthesized from the transcription events of a single item_id.
      if (event?.type === 'conversation.item.input_audio_transcription.started') {
        const itemId = event.item_id || id('item')
        activeAsrItemId = itemId
        endedAsrItemId = ''
        return [{
          type: 'input_audio_buffer.speech_started',
          item_id: itemId,
          event_id: event.event_id,
        }]
      }
      if (event?.type === 'conversation.item.input_audio_transcription.delta') {
        return [{
          ...event,
          item_id: event.item_id || activeAsrItemId,
          text: '',
          stash: String(event.delta || ''),
        }]
      }
      const failed = event?.type === 'conversation.item.input_audio_transcription.failed'
      if (failed || event?.type === 'conversation.item.input_audio_transcription.completed') {
        const itemId = event.item_id || activeAsrItemId
        const open = itemId && itemId === activeAsrItemId && itemId !== endedAsrItemId
        const transcript = String(event.text || event.transcript || '')
        if (failed || !transcript.trim()) {
          // Seeduplex has no separate VAD end. Release the waiting turn
          // without arming a response watchdog or discarding a newer item.
          if (!open) return []
          endedAsrItemId = itemId
          return [
            { type: 'input_audio_buffer.speech_stopped', item_id: itemId, event_id: event.event_id, reason: 'turn_invalid' },
            { ...event, item_id: itemId },
          ]
        }
        const events = []
        // The close of an utterance is the only end boundary this provider
        // sends, so it is synthesized here from the final transcript of the
        // same item_id that opened the utterance above. Emitting it only for
        // the item that is still open keeps the pair 1:1: a final that belongs
        // to another (older) item stays transcript-only, so a late event can
        // never close the turn that is speaking now.
        // `input_audio_buffer.committed` rather than `speech_stopped` on
        // purpose: the input pipeline ends the turn for both, but only
        // `speech_stopped` arms the response-start watchdog, which would
        // report a missing reply and reconnect the session whenever a duplex
        // model answers late or stays silent.
        if (open) {
          endedAsrItemId = itemId
          events.push({
            type: 'input_audio_buffer.committed',
            item_id: itemId,
            event_id: event.event_id,
          })
        }
        events.push({
          ...event,
          item_id: itemId,
          transcript,
        })
        return events
      }
      return normalizeResponseEvent(event)
    },

    conversationItemCreate: (item, { contextOnly = true } = {}) => {
      const text = textFromItem(item)
      // Only interactive user input is deferred to speech_text_buffer.commit.
      // Context, restoration and permission identities must reach the service
      // immediately, even when no response is requested afterwards.
      if (!contextOnly && item?.role === 'user' && text) {
        pendingUserText = text
        return null
      }
      const normalized = conversationItem(item)
      return normalized ? { type: 'conversation.item.create', items: [normalized] } : null
    },

    responseCreate: response => {
      const text = String(response?.instructions || pendingUserText || '').trim()
      pendingUserText = ''
      return text ? { type: 'speech_text_buffer.commit', text } : null
    },

    responseCancel: () => ({
      type: 'response.cancel',
    }),
  })
}
