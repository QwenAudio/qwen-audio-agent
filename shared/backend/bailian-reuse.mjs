import { DEFAULT_DASHSCOPE_REALTIME_URL } from '../realtime-provider-definitions.mjs'

export const BAILIAN_REUSE_ENV = 'QWEN_AUDIO_AGENT_BAILIAN_REUSE_BACKEND'
export const BAILIAN_BACKEND_MODELS = Object.freeze(['qwen3.7-plus', 'qwen3.7-max', 'qwen3.8-flash'])
export const BAILIAN_MANAGED_PROVIDER = 'qwaudio-bailian'
export const MINIMAX_BAILIAN_KEY_ENV = 'MINIMAX_QWAUDIO_DASHSCOPE_API_KEY'
export const CODEBUDDY_BAILIAN_KEY_ENV = 'CODEBUDDY_QWAUDIO_DASHSCOPE_API_KEY'
export const MUSE_BAILIAN_KEY_ENV = 'MUSE_QWAUDIO_DASHSCOPE_API_KEY'

const supported = new Set(['opencode', 'openclaw', 'qwen', 'codex', 'claude', 'kimi', 'minimax', 'hermes', 'deepseek', 'pi', 'codebuddy', 'muse', 'acp', 'llm'])
const providers = new Map([
  ['dashscope.aliyuncs.com', 'alibaba-cn'],
  ['dashscope-intl.aliyuncs.com', 'alibaba'],
])
const workspaceRegions = new Map([
  ['cn-beijing', 'alibaba-cn'],
  ['ap-southeast-1', 'alibaba'],
])

export function supportsBailianVoiceKey(id) {
  return supported.has(id)
}

export function bailianVoiceConnection(id, settings) {
  if (!supportsBailianVoiceKey(id) || settings.realtimeProvider !== 'dashscope'
    || settings.backendOwnership === 'external') return null
  const apiKey = String(settings.realtimeApiKey || '').trim()
  if (!apiKey) return null
  let endpoint
  try {
    endpoint = new URL(settings.realtimeUrl || DEFAULT_DASHSCOPE_REALTIME_URL)
  } catch {
    return null
  }
  const workspace = endpoint.hostname.match(/^[a-z0-9-]+\.([a-z0-9-]+)\.maas\.aliyuncs\.com$/)
  const provider = providers.get(endpoint.hostname) || workspaceRegions.get(workspace?.[1])
  if (!provider || endpoint.protocol !== 'wss:' || endpoint.port
    || endpoint.username || endpoint.password) return null
  const origin = `https://${endpoint.hostname}`
  return {
    apiKey,
    provider,
    openAiUrl: `${origin}/compatible-mode/v1`,
    anthropicUrl: `${origin}/apps/anthropic`,
  }
}
