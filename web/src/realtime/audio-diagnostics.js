// Numeric, bounded diagnostics only. No PCM or transcript is retained here.
// Observations must never change or interrupt the playback path.
export function createPlaybackAudioDiagnostics({
  now = () => performance.now(),
  maxResponses = 64,
} = {}) {
  const responses = new Map()
  const limit = Number.isInteger(maxResponses) && maxResponses > 0 ? maxResponses : 64
  let context = null
  let contextState = ''
  let previousScheduled = null

  const safe = callback => (...args) => {
    try {
      return callback(...args)
    } catch {
      // Diagnostics are best effort, including unavailable browser clocks.
      return undefined
    }
  }
  const timestamp = () => {
    const value = now()
    if (!Number.isFinite(value)) throw new TypeError('Invalid diagnostic clock')
    return value
  }
  const milliseconds = seconds => Math.max(0, seconds * 1000)
  const observeContextState = safe(() => {
    const next = context?.state || ''
    if (next === 'suspended' && contextState !== next) {
      for (const record of responses.values()) record.contextSuspensionCount++
    }
    contextState = next
  })
  const reset = () => {
    responses.clear()
    previousScheduled = null
    const previousContext = context
    context = null
    contextState = ''
    previousContext?.removeEventListener?.('statechange', observeContextState)
  }

  return {
    setContext: safe(next => {
      if (context !== next) {
        reset()
        context = next
        contextState = next?.state || ''
        next?.addEventListener?.('statechange', observeContextState)
      } else {
        observeContextState()
      }
    }),
    receive: safe((responseId, durationSeconds) => {
      if (!responseId || !Number.isFinite(durationSeconds) || durationSeconds < 0) return
      const receivedAt = timestamp()
      let record = responses.get(responseId)
      if (!record) {
        if (responses.size >= limit) responses.delete(responses.keys().next().value)
        record = {
          firstReceivedAt: receivedAt,
          lastReceivedAt: receivedAt,
          chunkCount: 0,
          pcmDurationMs: 0,
          maxReceiveGapMs: 0,
          maxScheduledAheadMs: 0,
          scheduleGapCount: 0,
          maxScheduleGapMs: 0,
          contextSuspensionCount: contextState === 'suspended' ? 1 : 0,
          underrunCount: 0,
        }
        responses.set(responseId, record)
      }
      record.chunkCount++
      record.pcmDurationMs += milliseconds(durationSeconds)
      record.maxReceiveGapMs = Math.max(record.maxReceiveGapMs, receivedAt - record.lastReceivedAt)
      record.lastReceivedAt = receivedAt
    }),
    scheduled: safe((responseId, { start, end, currentTime }) => {
      if (![start, end, currentTime].every(Number.isFinite)) return
      const record = responses.get(responseId)
      if (record) {
        record.maxScheduledAheadMs = Math.max(record.maxScheduledAheadMs, milliseconds(end - currentTime))
        if (previousScheduled?.responseId === responseId) {
          const gapMs = milliseconds(start - previousScheduled.end)
          // Ignore sub-millisecond rounding and silence between replies.
          if (gapMs > 1) {
            record.scheduleGapCount++
            record.maxScheduleGapMs = Math.max(record.maxScheduleGapMs, gapMs)
          }
        }
      }
      previousScheduled = { responseId, end }
    }),
    underrun: safe(responseId => {
      // The queue stays warm between replies. A new reply after natural
      // silence is not an underrun of the preceding reply.
      const record = responses.get(responseId)
      if (record && previousScheduled?.responseId === responseId) record.underrunCount++
    }),
    snapshot: safe((responseId, { started = false, complete = false } = {}) => {
      const record = responses.get(responseId)
      if (!record) return undefined
      // This is the observed playback-start acknowledgement, not a claim
      // about the exact instant that sound reached the output device.
      if (started && record.startDelayMs === undefined) {
        record.startDelayMs = Math.max(0, timestamp() - record.firstReceivedAt)
      }
      const { firstReceivedAt: _first, lastReceivedAt: _last, ...metrics } = record
      if (complete) {
        responses.delete(responseId)
        if (previousScheduled?.responseId === responseId) previousScheduled = null
      }
      if (!Object.values(metrics).every(Number.isFinite)) return undefined
      return Object.fromEntries(Object.entries(metrics).map(([name, value]) => [
        name,
        Math.round(Math.max(0, value) * 1000) / 1000,
      ]))
    }),
    reset: safe(reset),
  }
}
