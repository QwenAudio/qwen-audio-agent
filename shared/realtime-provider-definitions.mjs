// Browser-safe connection metadata. One active connection uses the same fields
// for every provider; model catalogs and wire adapters remain separate concerns.
import { realtimeModelCatalog, resolveRealtimeModelProfile } from './realtime-model-catalog.mjs'
import { DEFAULT_MINICPM_O_REALTIME_URL } from './realtime-models/modelbest.mjs'
import { DEFAULT_OPENAI_REALTIME_URL } from './realtime-models/openai.mjs'
import { legacyOmniVoiceFromEnvironment, legacyRealtimeEnvironment, legacyRealtimeModel } from './realtime-legacy-environment.mjs'
export { DEFAULT_MINICPM_O_REALTIME_URL }
export { DEFAULT_OPENAI_REALTIME_URL, DEFAULT_GPT_LIVE_1_REALTIME_URL } from './realtime-models/openai.mjs'

export const DEFAULT_REALTIME_PROVIDER = 'dashscope'
export const DEFAULT_DASHSCOPE_REALTIME_URL = 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime'
export const DEFAULT_STEPFUN_REALTIME_URL = 'wss://api.stepfun.com/v1/realtime'
export const DEFAULT_SPEECH_TO_SPEECH_REALTIME_URL = 'ws://127.0.0.1:8765/v1/realtime'
export const DEFAULT_GOOGLE_LIVE_REALTIME_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'
export const DEFAULT_DOUBAO_SEEDUPLEX_REALTIME_URL = 'wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue'

export const REALTIME_SETTING_SLOTS = Object.freeze([
  { slot: 'model', key: 'realtimeModel', label: '模型', type: 'model', environment: ['QWEN_AUDIO_REALTIME_MODEL'] },
  { slot: 'credential', key: 'realtimeApiKey', label: 'API Key', type: 'password', environment: ['QWEN_AUDIO_REALTIME_API_KEY'] },
  { slot: 'endpoint', key: 'realtimeUrl', label: '服务地址', type: 'url', environment: ['QWEN_AUDIO_REALTIME_URL'] },
  { slot: 'voice', key: 'realtimeVoice', label: '音色', type: 'text', environment: ['QWEN_AUDIO_REALTIME_VOICE'] },
].map(field => Object.freeze({ ...field, environment: Object.freeze(field.environment) })))

const MODEL_CONNECTION_FIELDS = Object.freeze(['model', 'credential', 'endpoint', 'voice'])
const SERVICE_CONNECTION_FIELDS = Object.freeze(['credential', 'endpoint'])

// Connection requirements are service declarations, not consequences of having
// a model catalog. A self-hosted service can expose models without requiring a key.
function defineProvider({ endpoint, helpUrl, required, fields, ...definition }) {
  const catalog = realtimeModelCatalog(definition.key)
  const requiredField = REALTIME_SETTING_SLOTS.find(field => field.slot === required)
  if (!requiredField || !fields.includes(required)) throw new TypeError('Invalid connection settings: ' + definition.key)
  return Object.freeze({
    ...definition,
    aliases: Object.freeze(definition.aliases || []),
    requiredConfiguration: Object.freeze({ field: requiredField.key, key: requiredField.environment[0] }),
    settings: Object.freeze(REALTIME_SETTING_SLOTS
      .filter(field => fields.includes(field.slot))
      .map(field => Object.freeze({
        ...field,
        default: field.slot === 'model' ? catalog?.defaultModel || '' : field.slot === 'endpoint' ? endpoint : '',
        ...(field.slot === 'credential' ? { helpUrl, placeholder: required === 'credential' ? 'API Key' : '可选，用于 Bearer 认证' } : {}),
      }))),
  })
}

export const REALTIME_PROVIDERS = Object.freeze([
  defineProvider({
    key: 'dashscope', label: 'DashScope', aliases: ['qwen'],
    required: 'credential', fields: MODEL_CONNECTION_FIELDS,
    description: 'Qwen Realtime / Live · DashScope',
    endpoint: DEFAULT_DASHSCOPE_REALTIME_URL,
    helpUrl: 'https://bailian.console.aliyun.com/?tab=model#/api-key',
  }),
  defineProvider({
    key: 'stepfun', label: 'StepFun', description: 'StepAudio 3 Realtime · 阶跃星辰',
    required: 'credential', fields: MODEL_CONNECTION_FIELDS,
    endpoint: DEFAULT_STEPFUN_REALTIME_URL,
  }),
  defineProvider({
    key: 'openai', label: 'OpenAI',
    required: 'credential', fields: MODEL_CONNECTION_FIELDS,
    aliases: ['gpt-live', 'openai-realtime', 'gptlive', 'gpt-realtime', 'gpt-live-1', 'gptlive1', 'openai-live'],
    description: 'OpenAI · Realtime / Live', endpoint: DEFAULT_OPENAI_REALTIME_URL,
    helpUrl: 'https://platform.openai.com/api-keys',
  }),
  defineProvider({
    key: 'google', label: 'Google', aliases: ['google-live', 'gemini-live', 'googlelive'],
    required: 'credential', fields: MODEL_CONNECTION_FIELDS,
    description: 'Gemini Live API · Google AI', endpoint: DEFAULT_GOOGLE_LIVE_REALTIME_URL,
    helpUrl: 'https://aistudio.google.com/apikey',
  }),
  defineProvider({
    key: 'volcengine', label: 'Volcengine', displayLabel: '火山引擎', aliases: ['doubao-seeduplex', 'doubao', 'seeduplex'],
    required: 'credential', fields: MODEL_CONNECTION_FIELDS,
    description: 'Doubao Seeduplex 3.0 / Seed Realtime 1.0',
    endpoint: DEFAULT_DOUBAO_SEEDUPLEX_REALTIME_URL,
    helpUrl: 'https://console.volcengine.com/speech/app',
  }),
  defineProvider({
    key: 'speech-to-speech', label: 'Speech-to-Speech', aliases: ['s2s'],
    required: 'endpoint', fields: SERVICE_CONNECTION_FIELDS,
    description: 'Speech-to-Speech · Hugging Face · 需单独启动本地服务',
    endpoint: DEFAULT_SPEECH_TO_SPEECH_REALTIME_URL,
  }),
  defineProvider({
    key: 'modelbest', label: 'ModelBest', displayLabel: '面壁智能', aliases: ['minicpm-o', 'minicpmo'],
    required: 'endpoint', fields: ['model', ...SERVICE_CONNECTION_FIELDS],
    description: 'MiniCPM-o 4.5 · 本地服务 / 5.5 · 云端语音',
    endpoint: DEFAULT_MINICPM_O_REALTIME_URL,
  }),
])

export function realtimeRequiredConfiguration(provider, profile) {
  if (!profile?.sessionConstraints?.requiresApiKey) return provider.requiredConfiguration
  const field = provider.settings.find(field => field.slot === 'credential')
  return { field: field.key, key: field.environment[0] }
}

export const REALTIME_SETTING_FIELDS = Object.freeze(['realtimeProvider', ...REALTIME_SETTING_SLOTS.map(field => field.key)])
export function realtimeProfileFieldKey(field) { return field.slot }

function settingsProvider(value = DEFAULT_REALTIME_PROVIDER) {
  const key = String(value || DEFAULT_REALTIME_PROVIDER).trim().toLowerCase()
  const provider = REALTIME_PROVIDERS.find(item => item.key === key || item.aliases.includes(key))
  if (!provider) throw new Error('Unsupported realtime provider: ' + key)
  return provider
}

export function realtimeCredentialFromEnvironment(env = {}, providerName = env.QWEN_AUDIO_REALTIME_PROVIDER) {
  return realtimeSettingsFromEnvironment({ ...env, QWEN_AUDIO_REALTIME_PROVIDER: providerName }).realtimeApiKey
}

// Normalize legacy names at the input boundary only. Never rewrite credentials
// belonging to backend Agents, MCP servers or other modules sharing config.env.
export function migrateRealtimeFileEnvironment(input = {}, providerName = input.QWEN_AUDIO_REALTIME_PROVIDER) {
  const provider = settingsProvider(providerName)
  return { ...input, ...legacyRealtimeEnvironment({ ...input, QWEN_AUDIO_REALTIME_PROVIDER: providerName }, provider.key) }
}

// A self-hosted token and a cloud API key must never cross the adapter boundary.
export function isolateRealtimeCredentials(before, after) {
  return before.adapter !== after.adapter
    && Boolean(before.sessionConstraints.isolateCredentials || after.sessionConstraints.isolateCredentials)
}

// Sources are merged low-to-high. A provider switch must not carry another
// provider's generic credential, URL, model or voice into the new connection.
export function mergeRealtimeEnvironment(base = {}, overrides = {}) {
  const previous = settingsProvider(base.QWEN_AUDIO_REALTIME_PROVIDER)
  const selected = settingsProvider(overrides.QWEN_AUDIO_REALTIME_PROVIDER ?? previous.key)
  const previousSettings = realtimeSettingsFromEnvironment(base)
  const projectedOverrides = legacyRealtimeEnvironment(overrides, selected.key, {
    deferModelVoice: true,
    model: overrides.QWEN_AUDIO_REALTIME_MODEL || legacyRealtimeModel(overrides.QWEN_AUDIO_REALTIME_PROVIDER)
      || (previous.key === selected.key ? previousSettings.realtimeModel : undefined),
  })
  const result = { ...base, ...legacyRealtimeEnvironment(base, previous.key, { deferModelVoice: true }) }
  if (previous.key !== selected.key) {
    for (const field of REALTIME_SETTING_SLOTS) delete result[field.environment[0]]
  } else if (projectedOverrides.QWEN_AUDIO_REALTIME_MODEL !== undefined) {
    const next = mergeRealtimeSettings(previousSettings, {
      realtimeProvider: overrides.QWEN_AUDIO_REALTIME_PROVIDER ?? base.QWEN_AUDIO_REALTIME_PROVIDER,
      realtimeModel: projectedOverrides.QWEN_AUDIO_REALTIME_MODEL,
    })
    const before = resolveRealtimeModelProfile(previousSettings.realtimeModel, previous.key)
    const after = resolveRealtimeModelProfile(next.realtimeModel, selected.key)
    const isolate = isolateRealtimeCredentials(before, after)
    if (isolate || (before.adapter && after.adapter && before.adapter !== after.adapter)) {
      result.QWEN_AUDIO_REALTIME_VOICE = next.realtimeVoice
      result.QWEN_AUDIO_REALTIME_URL = next.realtimeUrl
      if (isolate) result.QWEN_AUDIO_REALTIME_API_KEY = ''
    }
  }
  Object.assign(result, overrides, projectedOverrides)
  // A higher-priority legacy Omni voice (including blank) overrides a lower
  // canonical voice only for Omni. An explicit canonical value in the same
  // source still wins. Use the merged model when that source only sets voice.
  if (selected.key === 'dashscope'
    && overrides.QWEN_AUDIO_REALTIME_VOICE === undefined
    && legacyOmniVoiceFromEnvironment(overrides, result.QWEN_AUDIO_REALTIME_MODEL) !== undefined) {
    delete result.QWEN_AUDIO_REALTIME_VOICE
  }
  // Normalize each source before overlaying so a higher-priority legacy value
  // can still override a lower-priority canonical value of the same provider.
  // Keep model-dependent aliases in their original fields until final settings
  // resolution: another source may switch Omni to Audio (and back) afterwards.
  return {
    ...result,
    ...legacyRealtimeEnvironment(result, selected.key, { deferModelVoice: true }),
    ...projectedOverrides,
  }
}

export function realtimeSettingsFromEnvironment(env = {}, drafts = {}) {
  const requested = env.QWEN_AUDIO_REALTIME_PROVIDER ?? drafts.realtimeProvider
  const provider = settingsProvider(requested)
  const sameProvider = settingsProvider(drafts.realtimeProvider).key === provider.key
  const normalized = migrateRealtimeFileEnvironment(env, requested)
  const values = { realtimeProvider: requested }
  for (const field of provider.settings) {
    const raw = normalized[field.environment[0]]
    if (raw !== undefined) values[field.key] = String(raw ?? '').trim()
  }
  return sameProvider ? mergeRealtimeSettings(drafts, values) : realtimeSettingsValues(values)
}

// A stable allowlisted active snapshot also serves form drafts and dirty checks.
export function realtimeSettingsValues(settings = {}) {
  const provider = settingsProvider(settings.realtimeProvider)
  const model = String(settings.realtimeModel || '').trim()
    || legacyRealtimeModel(settings.realtimeProvider) || realtimeModelCatalog(provider.key)?.defaultModel
  const profile = resolveRealtimeModelProfile(model, provider.key)
  const values = { realtimeProvider: provider.key, ...Object.fromEntries(REALTIME_SETTING_SLOTS.map(field => [field.key, ''])) }
  for (const field of provider.settings) {
    const value = String(settings[field.key] ?? '').trim()
    values[field.key] = field.slot === 'model' ? model
      : field.slot === 'endpoint' ? value || profile.endpoint || field.default : value
  }
  return values
}

// Selection changes retain shared service credentials, but not another API's endpoint
// or voice. Explicit values in the same edit always take precedence.
export function mergeRealtimeSettings(current = {}, patch = {}) {
  const before = realtimeSettingsValues(current)
  const requested = patch.realtimeProvider ?? before.realtimeProvider
  const selected = settingsProvider(requested)
  const changedProvider = before.realtimeProvider !== selected.key
  const modelPatch = patch.realtimeModel === undefined && patch.realtimeProvider !== undefined
    && legacyRealtimeModel(requested)
    ? { realtimeModel: legacyRealtimeModel(requested) } : {}
  const effectivePatch = { ...modelPatch, ...patch }
  const next = realtimeSettingsValues({
    ...(changedProvider ? { realtimeProvider: requested } : before), ...effectivePatch,
  })
  if (!changedProvider && next.realtimeModel !== before.realtimeModel) {
    const previousProfile = resolveRealtimeModelProfile(before.realtimeModel, before.realtimeProvider)
    const nextProfile = resolveRealtimeModelProfile(next.realtimeModel, next.realtimeProvider)
    const isolate = isolateRealtimeCredentials(previousProfile, nextProfile)
    if (isolate && patch.realtimeApiKey === undefined) next.realtimeApiKey = ''
    if (patch.realtimeVoice === undefined) next.realtimeVoice = ''
    // Preserve custom routing for unknown models unless the connection is isolated.
    const changedAdapter = previousProfile.adapter && nextProfile.adapter && previousProfile.adapter !== nextProfile.adapter
    if ((isolate || changedAdapter) && patch.realtimeUrl === undefined) {
      next.realtimeUrl = realtimeSettingsValues({ realtimeProvider: next.realtimeProvider, realtimeModel: next.realtimeModel }).realtimeUrl
    }
  }
  return next
}

// Provider drafts exist only in the settings form's memory, not in config.env.
export function realtimeSettingsProfileState(settings = {}) {
  const values = realtimeSettingsValues(settings)
  const provider = settingsProvider(values.realtimeProvider)
  return Object.freeze({
    activeProvider: provider.key,
    profiles: Object.freeze({
      [provider.key]: Object.freeze(Object.fromEntries(provider.settings.map(field => [field.slot, values[field.key]]))),
    }),
  })
}

export function realtimeSettingsFromProfileState(state = {}) {
  const provider = settingsProvider(state.activeProvider)
  return realtimeSettingsValues({
    realtimeProvider: provider.key,
    ...Object.fromEntries(provider.settings.map(field => [field.key, state.profiles?.[provider.key]?.[field.slot]])),
  })
}

export function realtimeRuntimeEnvironment(settings = {}) {
  const values = realtimeSettingsValues(settings)
  return {
    QWEN_AUDIO_REALTIME_PROVIDER: values.realtimeProvider,
    ...Object.fromEntries(REALTIME_SETTING_SLOTS.map(field => [field.environment[0], values[field.key]])),
  }
}

export function realtimeSettingsConnection(settings = {}) {
  const values = realtimeSettingsValues(settings)
  return {
    provider: values.realtimeProvider,
    ...Object.fromEntries(REALTIME_SETTING_SLOTS.map(field => [field.slot, values[field.key]])),
  }
}
