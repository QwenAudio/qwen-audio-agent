import { createHash } from 'node:crypto'
import {
  DEFAULT_DASHSCOPE_REALTIME_MODEL,
  BUILTIN_REALTIME_MODEL_CATALOGS,
  resolveDashScopeRealtimeModelProfile,
  realtimeModelCatalog,
  resolveRealtimeModelProfile,
} from './realtime-model-catalog.mjs'

export {
  DASHSCOPE_AUDIO_30_REALTIME_MODEL,
  DASHSCOPE_AUDIO_31_REALTIME_MODEL,
  DASHSCOPE_AUDIO_31_FLASH_REALTIME_MODEL,
  DASHSCOPE_AUDIO_31_LIVE_MODEL,
  DASHSCOPE_AUDIO_4_LIVE_MODEL,
  DASHSCOPE_AUDIO_FLASH_REALTIME_MODEL,
  DASHSCOPE_OMNI_38_FLASH_REALTIME_MODEL,
  DASHSCOPE_OMNI_FLASH_REALTIME_MODEL,
  DASHSCOPE_OMNI_PLUS_REALTIME_MODEL,
  DASHSCOPE_REALTIME_MODEL_PROFILES,
  DEFAULT_DASHSCOPE_REALTIME_MODEL,
  DEFAULT_DASHSCOPE_REALTIME_VOICE,
  DEFAULT_OPENAI_REALTIME_MODEL,
  DEFAULT_GPT_LIVE_1_REALTIME_MODEL,
  DEFAULT_GOOGLE_LIVE_REALTIME_MODEL,
  DEFAULT_DOUBAO_SEEDUPLEX_REALTIME_MODEL,
  DOUBAO_SEED_REALTIME_MODEL,
  DEFAULT_DOUBAO_SEEDUPLEX_REALTIME_VOICE,
  DEFAULT_STEPFUN_REALTIME_MODEL,
  realtimeModelCatalog,
  resolveRealtimeModelProfile,
  listDashScopeRealtimeModelProfiles,
  resolveDashScopeRealtimeModelProfile,
} from './realtime-model-catalog.mjs'

import {
  DEFAULT_REALTIME_PROVIDER,
  REALTIME_PROVIDERS,
  realtimeRuntimeEnvironment,
  realtimeRequiredConfiguration,
  realtimeSettingsConnection,
  realtimeSettingsFromEnvironment,
} from './realtime-provider-definitions.mjs'
export {
  DEFAULT_REALTIME_PROVIDER,
  DEFAULT_DASHSCOPE_REALTIME_URL,
  DEFAULT_OPENAI_REALTIME_URL,
  DEFAULT_GPT_LIVE_1_REALTIME_URL,
  DEFAULT_GOOGLE_LIVE_REALTIME_URL,
  DEFAULT_DOUBAO_SEEDUPLEX_REALTIME_URL,
  DEFAULT_STEPFUN_REALTIME_URL,
  DEFAULT_SPEECH_TO_SPEECH_REALTIME_URL,
  DEFAULT_MINICPM_O_REALTIME_URL,
} from './realtime-provider-definitions.mjs'

const PROVIDERS = Object.fromEntries(REALTIME_PROVIDERS.map(provider => [provider.key, provider]))

const PROVIDER_ALIASES = new Map()
for (const provider of Object.values(PROVIDERS)) {
  PROVIDER_ALIASES.set(provider.key, provider.key)
  for (const alias of provider.aliases) {
    PROVIDER_ALIASES.set(alias, provider.key)
  }
}

function clean(value) {
  return String(value || '').trim()
}

function withoutTrailing(value, pattern) {
  return clean(value).replace(pattern, '')
}

export function resolveDashScopeRealtimeVoiceOverride(
  model = DEFAULT_DASHSCOPE_REALTIME_MODEL,
  env = process.env,
) {
  const family = resolveDashScopeRealtimeModelProfile(model).family
  if (family !== 'audio' && family !== 'omni') return ''
  const settings = realtimeSettingsFromEnvironment({
    ...env,
    QWEN_AUDIO_REALTIME_PROVIDER: 'dashscope',
    QWEN_AUDIO_REALTIME_MODEL: model,
  })
  return settings.realtimeVoice
}

export function realtimeProviderNames() {
  return Object.keys(PROVIDERS)
}

export function normalizeRealtimeProvider(value, {
  fallback = DEFAULT_REALTIME_PROVIDER,
} = {}) {
  const requested = clean(value || fallback).toLowerCase()
  const provider = PROVIDER_ALIASES.get(requested)
  if (!provider) {
    throw new Error(
      `不支持的 Realtime 前台：${requested || value}`
      + `（可选 ${realtimeProviderNames().join('、')}）`,
    )
  }
  return provider
}

export function realtimeProviderDefinition(value) {
  const key = normalizeRealtimeProvider(value)
  return PROVIDERS[key]
}

export function assertRealtimeFrontendModel(active) {
  const catalog = realtimeModelCatalog(active.provider)
  const profile = active.modelProfile || resolveRealtimeModelProfile(active.model, active.provider)
  if (catalog && (profile.id !== active.model || profile.family === 'unknown')) {
    throw new Error(`${catalog.environment}=${active.model} 不属于 ${active.provider} 支持的模型；请选择列表中的模型，或升级框架以获取新模型支持`)
  }
}

export function resolveRealtimeFrontendConfiguration(env = process.env, {
  modelCatalogs = BUILTIN_REALTIME_MODEL_CATALOGS,
} = {}) {
  const provider = normalizeRealtimeProvider(env.QWEN_AUDIO_REALTIME_PROVIDER)
  const settings = realtimeSettingsFromEnvironment(env)
  const connection = realtimeSettingsConnection(settings)
  const runtime = realtimeRuntimeEnvironment(settings)
  const endpoint = withoutTrailing(connection.endpoint, /[/?]+$/)
  const model = connection.model
  const voice = connection.voice
  const credential = connection.credential
  const modelProfile = model ? resolveRealtimeModelProfile(model, provider, modelCatalogs) : null
  const required = realtimeRequiredConfiguration(PROVIDERS[provider], modelProfile)
  const configured = Boolean(runtime[required.key])
  const environmentAliases = PROVIDERS[provider].settings
    .find(field => field.key === required.field).environment
    .filter(key => key !== required.key)
  const identity = { provider, endpoint, model, voice, credential, modelProfile }
  const signature = createHash('sha256')
    .update(JSON.stringify(identity))
    .digest('hex')
  const active = Object.freeze({
    provider,
    adapter: modelProfile ? modelProfile.adapter : provider,
    label: PROVIDERS[provider].label,
    configured,
    endpoint,
    model: model || null,
    modelProfile,
    voice,
    credentialConfigured: Boolean(credential),
    requiredConfiguration: required,
    signature,
  })

  return {
    active,
    credential,
    modelCatalogs,
    missingConfigurationMessage: `缺少 ${required.key}`
      + (environmentAliases.length ? `（也支持 ${environmentAliases.join('、')}）` : '')
      + '。请运行 qwenaudio config 查看配置文件位置。',
  }
}
