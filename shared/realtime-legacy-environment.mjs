// Read-only compatibility at the config boundary. New settings are always
// written with the shared REALTIME_* names; legacy names are not runtime fields.
import { resolveDashScopeRealtimeModelProfile, resolveRealtimeModelProfile } from './realtime-model-catalog.mjs'
import { DEFAULT_OPENAI_REALTIME_MODEL, DEFAULT_GPT_LIVE_1_REALTIME_MODEL } from './realtime-models/openai.mjs'

const LEGACY_OPENAI_MODELS = Object.freeze({
  'gpt-live': DEFAULT_OPENAI_REALTIME_MODEL,
  'openai-realtime': DEFAULT_OPENAI_REALTIME_MODEL,
  gptlive: DEFAULT_OPENAI_REALTIME_MODEL,
  'gpt-realtime': DEFAULT_OPENAI_REALTIME_MODEL,
  'gpt-live-1': DEFAULT_GPT_LIVE_1_REALTIME_MODEL,
  'openai-live': DEFAULT_GPT_LIVE_1_REALTIME_MODEL,
  gptlive1: DEFAULT_GPT_LIVE_1_REALTIME_MODEL,
})

export function legacyRealtimeModel(provider) {
  return LEGACY_OPENAI_MODELS[String(provider || '').trim().toLowerCase()]
}

const LEGACY_FIELDS = {
  dashscope: {
    API_KEY: ['DASHSCOPE_API_KEY'], URL: ['QWEN_AUDIO_REALTIME_BASE_URL', 'QWEN_AUDIO_REALTIME_ENDPOINT'],
  },
  stepfun: {
    API_KEY: ['STEPFUN_API_KEY'], URL: ['STEPFUN_REALTIME_URL'],
    MODEL: ['STEPFUN_REALTIME_MODEL'], VOICE: ['STEPFUN_REALTIME_VOICE'],
  },
  openai: {
    API_KEY: ['OPENAI_API_KEY', 'GPT_LIVE_API_KEY'], URL: ['GPT_LIVE_REALTIME_URL', 'OPENAI_REALTIME_URL'],
    MODEL: ['GPT_LIVE_REALTIME_MODEL', 'OPENAI_REALTIME_MODEL'], VOICE: ['GPT_LIVE_REALTIME_VOICE', 'OPENAI_REALTIME_VOICE'],
  },
  google: {
    API_KEY: ['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_LIVE_API_KEY'], URL: ['GOOGLE_LIVE_REALTIME_URL', 'GEMINI_LIVE_REALTIME_URL'],
    MODEL: ['GOOGLE_LIVE_REALTIME_MODEL', 'GEMINI_LIVE_REALTIME_MODEL'], VOICE: ['GOOGLE_LIVE_REALTIME_VOICE', 'GEMINI_LIVE_REALTIME_VOICE'],
  },
  volcengine: {
    API_KEY: ['DOUBAO_API_KEY', 'SEEDUPLEX_API_KEY', 'VOLCENGINE_DOUBAO_API_KEY'], URL: ['DOUBAO_SEEDUPLEX_REALTIME_URL'],
    MODEL: ['DOUBAO_SEEDUPLEX_REALTIME_MODEL'], VOICE: ['DOUBAO_SEEDUPLEX_REALTIME_VOICE'],
  },
  'speech-to-speech': { API_KEY: ['SPEECH_TO_SPEECH_AUTH_TOKEN', 'S2S_API_KEY'], URL: ['SPEECH_TO_SPEECH_REALTIME_URL', 'S2S_REALTIME_URL'] },
  'minicpm-o': { API_KEY: ['MINICPM_O_AUTH_TOKEN'], URL: ['MINICPM_O_REALTIME_URL'] },
}

// New protocols reuse service keys, not legacy protocol-specific URLs or voices.
const LEGACY_ADAPTER_FIELDS = {
  'openai-live': { API_KEY: ['OPENAI_API_KEY'] },
  'doubao-seed-realtime': { API_KEY: LEGACY_FIELDS.volcengine.API_KEY },
}

export function legacyOmniVoiceFromEnvironment(env, model = env.QWEN_AUDIO_REALTIME_MODEL) {
  return resolveDashScopeRealtimeModelProfile(model).family === 'omni'
    ? env.QWEN_OMNI_REALTIME_VOICE : undefined
}

export function legacyRealtimeEnvironment(env, provider, { deferModelVoice = false, model = env.QWEN_AUDIO_REALTIME_MODEL } = {}) {
  const result = {}
  const legacyModel = legacyRealtimeModel(env.QWEN_AUDIO_REALTIME_PROVIDER)
  // Resolve the model before any model-specific fallback, including old model
  // variables. A legacy Live provider never inherits Realtime-only variables.
  const modelSource = ['QWEN_AUDIO_REALTIME_MODEL',
    ...(legacyModel === DEFAULT_GPT_LIVE_1_REALTIME_MODEL ? [] : LEGACY_FIELDS[provider]?.MODEL || []),
  ].find(name => env[name] !== undefined)
  if (modelSource) result.QWEN_AUDIO_REALTIME_MODEL = env[modelSource]
  else if (legacyModel) result.QWEN_AUDIO_REALTIME_MODEL = legacyModel
  const selectedModel = String(result.QWEN_AUDIO_REALTIME_MODEL ?? model ?? '').trim() || legacyModel || ''
  const adapter = resolveRealtimeModelProfile(selectedModel, provider).adapter
  const fields = LEGACY_ADAPTER_FIELDS[adapter] || LEGACY_FIELDS[provider]
  for (const suffix of ['API_KEY', 'URL', 'VOICE']) {
    const key = 'QWEN_AUDIO_REALTIME_' + suffix
    const source = [key, ...(fields?.[suffix] || [])].find(name => env[name] !== undefined)
    if (source) result[key] = env[source]
  }
  if (provider === 'dashscope') {
    if (result.QWEN_AUDIO_REALTIME_URL === undefined && String(env.DASHSCOPE_WORKSPACE_ID || '').trim()) {
      const api = resolveRealtimeModelProfile(selectedModel, provider).api === 'live' ? 'live' : 'realtime'
      result.QWEN_AUDIO_REALTIME_URL = 'wss://' + String(env.DASHSCOPE_WORKSPACE_ID).trim()
        + '.cn-beijing.maas.aliyuncs.com/api-ws/v1/' + api
    }
    const omniVoice = deferModelVoice ? undefined : legacyOmniVoiceFromEnvironment(env)
    if (result.QWEN_AUDIO_REALTIME_VOICE === undefined && omniVoice !== undefined) {
      result.QWEN_AUDIO_REALTIME_VOICE = omniVoice
    }
  }
  return result
}
