const MIN_INTERVAL_MS = 5_000

// PCM16 length from base64 size. Never decode, retain, or report media.
function pcmBytes(base64) {
  if (typeof base64 !== 'string' || !base64.length) return 0
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor(base64.length * 3 / 4) - padding)
}

function windowCounters() {
  return { packets: 0, bytes: 0, gapCount: 0, gapTotalMs: 0, gapMaxMs: 0 }
}

/** Numeric observations, independent of provider event names. Input includes
 * synthetic silence accepted by the WebSocket, not confirmed remote receipt.
 * Output measures normalized PCM, excluding native packets filtered by adapters.
 * Regular reports are bounded to one per five seconds; close flushes the tail.
 */
export function createAudioStreamDiagnostics({
  inputSampleRate,
  outputSampleRate,
  onReport,
  getBufferedAmount = () => 0,
  intervalMs = MIN_INTERVAL_MS,
  now = () => performance.now(),
  schedule = (callback, delay) => setInterval(callback, delay),
  cancel = timer => clearInterval(timer),
} = {}) {
  const periodMs = Math.max(MIN_INTERVAL_MS, Number(intervalMs) || MIN_INTERVAL_MS)
  let active = false
  let timer = null
  let startedAt = 0
  let windowStartedAt = 0
  let nextTickAt = 0
  let monitorTickDelayMs = 0
  let input = windowCounters()
  let clientInput = windowCounters()
  let output = windowCounters()
  let lastInputAt = null
  let lastClientInputAt = null
  let lastOutputAt = null
  let bufferedBytesPeak = 0

  const sampleBuffer = () => {
    let value = 0
    try { value = Number(getBufferedAmount()) || 0 } catch { /* Observation is optional. */ }
    value = Number.isFinite(value) ? Math.max(0, value) : 0
    bufferedBytesPeak = Math.max(bufferedBytesPeak, value)
    return value
  }
  const audioMs = (bytes, rate) => Number.isFinite(rate) && rate > 0
    ? Math.round(bytes / (2 * rate) * 1_000) : null
  const meanGap = counters => counters.gapCount ? Math.round(counters.gapTotalMs / counters.gapCount) : null
  const report = reason => {
    if (!active) return
    const at = now()
    const bufferedBytes = sampleBuffer()
    const fields = {
      reason,
      inputScope: 'sent_pcm',
      outputScope: 'normalized_pcm',
      windowMs: Math.round(Math.max(0, at - windowStartedAt)),
      sessionAgeMs: Math.round(Math.max(0, at - startedAt)),
      monitorTickDelayMs,
      inputPackets: input.packets,
      inputPcmBytes: input.bytes,
      inputAudioMs: audioMs(input.bytes, inputSampleRate),
      inputGapMaxMs: Math.round(input.gapMaxMs),
      inputGapMeanMs: meanGap(input),
      clientInputPackets: clientInput.packets,
      clientInputAudioMs: audioMs(clientInput.bytes, inputSampleRate),
      lastClientInputAgeMs: lastClientInputAt === null ? null : Math.round(Math.max(0, at - lastClientInputAt)),
      outputPackets: output.packets,
      outputPcmBytes: output.bytes,
      outputAudioMs: audioMs(output.bytes, outputSampleRate),
      outputGapMaxMs: Math.round(output.gapMaxMs),
      outputGapMeanMs: meanGap(output),
      lastInputAgeMs: lastInputAt === null ? null : Math.round(Math.max(0, at - lastInputAt)),
      lastOutputAgeMs: lastOutputAt === null ? null : Math.round(Math.max(0, at - lastOutputAt)),
      bufferedBytes,
      bufferedBytesPeak,
    }
    input = windowCounters()
    clientInput = windowCounters()
    output = windowCounters()
    windowStartedAt = at
    bufferedBytesPeak = bufferedBytes
    try { onReport?.(fields) } catch { /* Diagnostics never control audio or transport. */ }
  }
  const observe = (counters, base64, previousAt) => {
    if (!active) return previousAt
    const bytes = pcmBytes(base64)
    if (!bytes) return previousAt
    const at = now()
    counters.packets++
    counters.bytes += bytes
    if (previousAt !== null) {
      const gap = Math.max(0, at - previousAt)
      counters.gapCount++
      counters.gapTotalMs += gap
      counters.gapMaxMs = Math.max(counters.gapMaxMs, gap)
    }
    sampleBuffer()
    return at
  }

  return {
    start() {
      if (active) return
      active = true
      startedAt = windowStartedAt = now()
      nextTickAt = startedAt + periodMs
      monitorTickDelayMs = 0
      input = windowCounters()
      clientInput = windowCounters()
      output = windowCounters()
      lastInputAt = lastClientInputAt = lastOutputAt = null
      bufferedBytesPeak = 0
      timer = schedule(() => {
        const at = now()
        monitorTickDelayMs = Math.round(Math.max(0, at - nextTickAt))
        nextTickAt = at + periodMs
        report('interval')
      }, periodMs)
      timer?.unref?.()
    },
    input(base64) { lastInputAt = observe(input, base64, lastInputAt) },
    clientInput(base64) { lastClientInputAt = observe(clientInput, base64, lastClientInputAt) },
    output(base64) { lastOutputAt = observe(output, base64, lastOutputAt) },
    sampleBuffer,
    stop() {
      if (!active) return
      cancel(timer)
      timer = null
      report('closed')
      active = false
    },
  }
}
