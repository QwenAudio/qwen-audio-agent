import { randomUUID } from 'node:crypto'

export function id(prefix) {
  return `${prefix}_${randomUUID().replaceAll('-', '')}`
}

export function textFromItem(item) {
  return (Array.isArray(item?.content) ? item.content : [])
    .map(part => String(part?.text || '').trim())
    .filter(Boolean)
    .join('\n')
    .trim()
}

function parseJson(value, fallback) {
  try {
    return JSON.parse(value)
  } catch {
    return fallback
  }
}

export function doubaoTools(tools = []) {
  return tools
    .map(tool => tool?.function ? { type: tool.type, ...tool.function } : tool)
    .filter(tool => tool?.name)
    .map(tool => ({
      type: 'function',
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      ...(tool.parameters ? { parameters: tool.parameters } : {}),
    }))
}

export function conversationItem(item) {
  if (item?.type === 'function_call_output') {
    const output = parseJson(item.output, item.output)
    return {
      call_id: String(item.call_id || ''),
      role: 'tool',
      content: [{
        type: 'input_text',
        text: typeof output === 'string' ? output : JSON.stringify(output),
      }],
    }
  }
  const text = textFromItem(item)
  if (!text) return null
  return {
    id: item.id,
    type: 'message',
    role: item.role || 'user',
    content: [{ type: 'input_text', text }],
  }
}

// Both Doubao connections expect one ordered items array for each parallel
// tool request. Different requests may finish in any order on one connection.
export function createDoubaoToolBatches() {
  const batches = new Map()
  return {
    expect(calls) {
      // A repeated request must not reset a result already collected. The
      // shared handler executes each call ID only once.
      if (calls.length < 2 || calls.some(call => batches.has(call.call_id))) return
      const batch = new Map(calls.map(call => [call.call_id, null]))
      // A malformed call without a unique ID cannot supply a matching result.
      if (batch.has('') || batch.size !== calls.length) return
      for (const callId of batch.keys()) batches.set(callId, batch)
    },
    output(item) {
      const batch = batches.get(item.call_id)
      if (!batch) return { type: 'conversation.item.create', items: [item] }
      batch.set(item.call_id, item)
      const items = [...batch.values()]
      if (items.includes(null)) return null
      for (const callId of batch.keys()) batches.delete(callId)
      return { type: 'conversation.item.create', items }
    },
    clear() { batches.clear() },
  }
}

export const doubaoWire = Object.freeze({
  encodeOutgoing: payload => ({
    event_id: id('event'),
    ...payload,
  }),

  connectionMessages: ({ session }) => [{
    type: 'session.create',
    session,
  }],

  sessionUpdate: session => ({
    type: 'session.update',
    session,
  }),

  sessionClose: () => ({ type: 'session.close' }),

  audioAppend: audio => ({
    type: 'input_audio_buffer.append',
    audio,
  }),

  inputMute: () => ({
    type: 'input_audio_mute.commit',
  }),

  inputUnmute: () => ({
    type: 'input_audio_unmute.commit',
  }),

  imageAppend: () => null,

  clearImageBuffer: () => {},

  conversationItemId: () => id('item'),

  correlateResponseCreate: payload => payload,
  responseCorrelationId: () => '',

  userTextItem: text => ({
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text }],
  }),

  functionOutputItem: (callId, output) => ({
    type: 'function_call_output',
    call_id: callId,
    output: JSON.stringify(output),
  }),
})

// The two APIs use the same output vocabulary but have different rules for
// opening/closing responses and negotiating the PCM encoding.
export function doubaoOutput(event, response_id, decodeAudio) {
  switch (event.type) {
    case 'response.output_text.delta':
      return [{ ...event, type: 'response.text.delta', response_id, delta: event.delta || event.text || '' }]
    case 'response.output_text.done':
      return [{ ...event, type: 'response.text.done', response_id, text: event.text || event.transcript || '' }]
    case 'response.output_audio.started':
      return [{ type: 'response.activity', response_id }]
    case 'response.output_audio.delta': {
      const audio = event.delta || event.audio || ''
      return [{ ...event, response_id, delta: decodeAudio ? decodeAudio(audio) : audio, sampleRate: 24000 }]
    }
    case 'response.output_audio.done':
      return [{ ...event, response_id }]
    case 'response.function_call_arguments.done':
      return (Array.isArray(event.items) ? event.items : [event]).map(item => ({
        type: event.type,
        response_id,
        call_id: item.call_id || event.call_id || '',
        name: item.name || event.name || '',
        arguments: item.arguments || event.arguments || '{}',
      }))
    case 'response.done':
      return [{
        ...event, response_id,
        response: { ...event.response, id: response_id, status: event.response?.status || 'completed' },
      }]
    default:
      return null
  }
}
