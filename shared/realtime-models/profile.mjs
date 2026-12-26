// Browser-safe helpers for code-owned provider metadata. No configuration I/O.
export function compactRealtimeModelLabel(label) {
  // Keep versioned names such as "Seed Realtime 1.0" intact.
  return label.replace(/\s+Realtime\b(?!\s+\d)/gi, '').trim()
}

export function apiProfile(family, turnDetection, {
  visual = false, textInput = true, functionCalling = true, sessionConstraints = {}, adapter, endpoint,
} = {}) {
  return Object.freeze({
    family,
    ...(adapter ? { adapter } : {}),
    ...(endpoint ? { endpoint } : {}),
    turnDetection: turnDetection ? Object.freeze({ type: turnDetection }) : null,
    defaultModelCapabilities: Object.freeze({
      textInput, audioInput: true, imageInput: visual, videoInput: visual,
      textOutput: true, audioOutput: true, functionCalling,
    }),
    transportCapabilities: Object.freeze({
      textInput, audioInput: true, imageInput: false, imageBufferInput: visual,
    }),
    sessionConstraints: Object.freeze(sessionConstraints),
  })
}

export function defineProviderModels(defaultModel, apis, models) {
  return Object.freeze({
    environment: 'QWEN_AUDIO_REALTIME_MODEL',
    defaultModel,
    apis: Object.freeze(apis),
    models: Object.freeze(Object.fromEntries(
      Object.entries(models).map(([id, model]) => [id, Object.freeze(model)]),
    )),
  })
}
