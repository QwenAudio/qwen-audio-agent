import WebSocket from 'ws'

const model = 'qwen3-asr-flash-realtime'
const inputSampleRate = 16000

// Use the selected DashScope workspace. Never fall back to a speaking model.
export function silentAsr({ provider, onText, onReady, onError, Socket = WebSocket }) {
  const url = new URL(provider.url())
  url.searchParams.set('model', model)
  let socket, timer, ready = false, retryAt = 0
  const pending = []
  const completed = new Set()
  function close() {
    clearTimeout(timer)
    ready = false
    pending.length = 0
    const previous = socket
    socket = null
    previous?.terminate()
  }
  function connect() {
    const ws = socket = new Socket(url, { headers: provider.headers(), handshakeTimeout: 8000 })
    const fail = () => {
      if (socket !== ws) return
      close()
      retryAt = Date.now() + 3000
      onError(new Error('静默模式语音转写连接失败，将重试。'))
    }
    timer = setTimeout(fail, 10000)
    ws.on('error', fail)
    ws.on('close', fail)
    ws.on('open', () => {
      if (socket !== ws) return
      ws.send(JSON.stringify({ type: 'session.update', session: {
        modalities: ['text'], input_audio_format: 'pcm', sample_rate: inputSampleRate,
        input_audio_transcription: {},
        turn_detection: { type: 'server_vad', threshold: 0.3, silence_duration_ms: 500 },
      } }))
    })
    ws.on('message', raw => {
      if (socket !== ws) return
      let event
      try { event = JSON.parse(raw) } catch { return fail() }
      if (event.type === 'error' || event.type === 'conversation.item.input_audio_transcription.failed') return fail()
      if (event.type === 'session.updated' && !ready) {
        clearTimeout(timer)
        ready = true
        for (const packet of pending.splice(0)) ws.send(packet)
        onReady({ provider: provider.key, inputSampleRate, model })
      }
      if (event.type !== 'conversation.item.input_audio_transcription.completed') return
      const text = event.transcript?.trim()
      const id = event.item_id || event.event_id
      if (!text || !id || completed.has(id)) return
      completed.add(id)
      if (completed.size > 128) completed.delete(completed.values().next().value)
      onText(text, id)
    })
  }
  return {
    append(audio) {
      if (Date.now() < retryAt) return
      if (!socket) connect()
      const packet = JSON.stringify({ type: 'input_audio_buffer.append', audio })
      if (ready) socket.send(packet)
      else {
        pending.push(packet)
        if (pending.length > 1500) pending.shift()
      }
    },
    close,
  }
}
