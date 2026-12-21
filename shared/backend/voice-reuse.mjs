import {
  DEFAULT_GOOGLE_LIVE_REALTIME_URL,
  DEFAULT_OPENAI_REALTIME_URL,
  DEFAULT_STEPFUN_REALTIME_URL,
  realtimeSettingsFromEnvironment,
} from '../realtime-provider-definitions.mjs'
import {
  BAILIAN_BACKEND_MODELS,
  BAILIAN_MANAGED_PROVIDER,
  BAILIAN_REUSE_ENV,
  bailianVoiceConnection,
} from './bailian-reuse.mjs'

export const VOICE_REUSE_ENV = 'QWEN_AUDIO_AGENT_VOICE_REUSE'
export const VOICE_REUSE_KEY_ENV = 'QWEN_AUDIO_AGENT_BACKEND_REUSE_API_KEY'

const chatBackends = ['opencode', 'openclaw', 'hermes', 'qwen', 'kimi', 'minimax', 'deepseek', 'pi', 'codebuddy', 'llm']
const services = {
  openai: {
    label: 'OpenAI',
    defaultEndpoint: DEFAULT_OPENAI_REALTIME_URL,
    modelBaseUrls: { 'api.openai.com': 'https://api.openai.com/v1' },
    models: ['gpt-5-mini'],
    backends: [...chatBackends, 'codex', 'muse', 'acp'],
  },
  google: {
    label: 'Google',
    defaultEndpoint: DEFAULT_GOOGLE_LIVE_REALTIME_URL,
    modelBaseUrls: {
      'generativelanguage.googleapis.com': 'https://generativelanguage.googleapis.com/v1beta/openai',
    },
    models: ['gemini-3.5-flash-lite'],
    backends: chatBackends,
  },
  stepfun: {
    label: '阶跃星辰',
    defaultEndpoint: DEFAULT_STEPFUN_REALTIME_URL,
    modelBaseUrls: { 'api.stepfun.com': 'https://api.stepfun.com/v1' },
    models: ['step-3.5-flash'],
    anthropicUrl: 'https://api.stepfun.com',
    backends: [...chatBackends, 'claude'],
  },
}

export function voiceReuseBackend(marker) {
  return String(marker || '').split(':')[0]
}

export function voiceReuseMarkerFromEnvironment(env) {
  return String(env[VOICE_REUSE_ENV]
    ?? (env[BAILIAN_REUSE_ENV] ? `${env[BAILIAN_REUSE_ENV]}:dashscope` : '')).trim()
}

export function backendVoiceConnection(id, settings) {
  if (settings.backendOwnership === 'external') return null
  const voiceProvider = settings.realtimeProvider
  const marker = `${id}:${voiceProvider}`
  if (voiceProvider === 'dashscope') {
    const connection = bailianVoiceConnection(id, settings)
    return connection && {
      ...connection, marker, label: '百炼', voiceProvider,
      models: BAILIAN_BACKEND_MODELS, managedProvider: BAILIAN_MANAGED_PROVIDER,
      keyEnvironment: 'DASHSCOPE_API_KEY',
    }
  }
  const service = Object.hasOwn(services, voiceProvider) ? services[voiceProvider] : null
  const apiKey = String(settings.realtimeApiKey || '').trim()
  if (!service?.backends.includes(id) || !apiKey) return null
  let endpoint
  try {
    endpoint = new URL(settings.realtimeUrl || service.defaultEndpoint)
  } catch {
    return null
  }
  if (endpoint.protocol !== 'wss:' || endpoint.port || endpoint.username || endpoint.password
    || !Object.hasOwn(service.modelBaseUrls, endpoint.hostname)) return null
  const provider = `qwaudio-${voiceProvider}`
  return {
    marker, voiceProvider, provider, managedProvider: provider, apiKey,
    label: service.label, models: service.models,
    openAiUrl: service.modelBaseUrls[endpoint.hostname],
    anthropicUrl: service.anthropicUrl, keyEnvironment: VOICE_REUSE_KEY_ENV,
  }
}

export function voiceReusePrerequisitesMet(id, env) {
  if (id === 'openclaw' && env.OPENCLAW_CONFIG_PATH) return false
  if (id === 'acp') return Boolean(String(env.ACP_COMMAND || '').trim())
  if (id === 'codebuddy') {
    // CodeBuddy authenticates its own session before contacting a custom model.
    // Enterprise editions take their account endpoint from their own settings.
    const edition = String(env.CODEBUDDY_INTERNET_ENVIRONMENT || 'public').trim().toLowerCase()
    return Boolean(String(env.CODEBUDDY_API_KEY || '').trim())
      && ['public', 'internal', 'ioa'].includes(edition)
      && env.CODEBUDDY_DISABLE_CUSTOM_MODELS_FILE !== '1'
  }
  return true
}

export function backendVoiceReuse(id, env) {
  const marker = voiceReuseMarkerFromEnvironment(env)
  if (!id || voiceReuseBackend(marker) !== id
    || (env.AGENT_PROTOCOL && env.AGENT_PROTOCOL !== id)
    || !voiceReusePrerequisitesMet(id, env)) return null
  const connection = backendVoiceConnection(id, {
    ...realtimeSettingsFromEnvironment(env),
    backendOwnership: env.QWEN_AUDIO_AGENT_BACKEND_OWNERSHIP,
  })
  const model = String(env.QWEN_AUDIO_AGENT_BACKEND_MODEL || '').trim().replace(/^[^/]+\//, '')
  return connection?.marker === marker && model && model.toLowerCase() !== 'auto'
    ? { ...connection, model } : null
}
