import { resolveRealtimeModelProfile } from './realtime-model-catalog.mjs'

export const DEFAULT_COMPUTER_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
export const DEFAULT_COMPUTER_MODEL = 'deepseek-v4.1-flash-1214'
export const LEGACY_COMPUTER_MODEL_KEY = 'QWEN_AUDIO_COMPUTER_FAST_MODEL'

// The picker, desktop host and Gateway must agree on this capability. A
// DashScope account can also run Omni or Live, with different event contracts.
export function supportsSkydiveFrontend(adapterKey, model) {
  if (adapterKey !== 'dashscope' || typeof model !== 'string' || !model.trim()) return false
  const profile = resolveRealtimeModelProfile(model, adapterKey)
  return profile.adapter === adapterKey && profile.api === 'audio'
}

const advancedKeys = {
  computerSlowModel: 'QWEN_AUDIO_COMPUTER_SLOW_MODEL',
  computerFastFrames: 'QWEN_AUDIO_COMPUTER_FAST_FRAMES',
  computerSlowFrames: 'QWEN_AUDIO_COMPUTER_SLOW_FRAMES',
}

export const computerKeys = {
  computerControlMode: 'QWEN_AUDIO_COMPUTER_CONTROL_MODE',
  computerModel: 'QWEN_AUDIO_COMPUTER_MODEL',
  computerBaseUrl: 'QWEN_AUDIO_COMPUTER_BASE_URL',
  computerApiKey: 'QWEN_AUDIO_COMPUTER_API_KEY',
  ...advancedKeys,
}

export function configuredComputerModel(env) {
  return env[computerKeys.computerModel] ?? env[LEGACY_COMPUTER_MODEL_KEY]
}

export function frameLimit(value, fallback) {
  const n = Number(value ?? fallback)
  if (!Number.isInteger(n) || n < 1 || n > 32) throw Error('截图数量应为 1 到 32 的整数。')
  return n
}

function computerField(field, value) {
  const text = String(value).trim()
  if (/[\r\n\0]/.test(text)) throw Error('Computer Use 配置不能包含换行。')
  if (field.endsWith('Frames')) return frameLimit(text)
  if (field === 'computerControlMode' && !['control', 'guide'].includes(text)) throw Error('请选择有效的操作模式。')
  if (field === 'computerModel' && !text) throw Error('请填写视觉模型名称。')
  if (field === 'computerBaseUrl' && text) {
    let url
    try { url = new URL(text) } catch { /* validated below */ }
    if (url?.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      throw Error('请填写不含凭据和参数的 HTTPS 服务地址。')
    }
    return text.replace(/\/+$/, '')
  }
  return text
}

export function computerFields(settings) {
  return Object.fromEntries(Object.keys(computerKeys)
    .filter(field => settings[field] !== undefined)
    .map(field => [field, computerField(field, settings[field])]))
}

// A dormant Skydive setting must not block ordinary Desktop startup or saves.
// Remember which fields need correction without exposing their original values.
export function readComputerSettings(values, fallback = {}) {
  const result = {}
  for (const [field, key] of Object.entries(computerKeys)) {
    const value = field === 'computerModel'
      ? configuredComputerModel(values) ?? configuredComputerModel(fallback)
      : values[key] ?? fallback[key]
    if (value === undefined) continue
    try { result[field] = computerField(field, value) } catch {
      result.invalidComputerFields ??= []
      result.invalidComputerFields.push(field)
    }
  }
  return result
}

export function hasInvalidComputerOverrides(env) {
  return readComputerSettings(env).invalidComputerFields?.some(field => Object.hasOwn(advancedKeys, field))
}

export function computerControlMode(settings) {
  if (settings.invalidComputerFields?.includes('computerControlMode')) return 'guide'
  return settings.computerControlMode ?? 'control'
}

function dashScopeBaseUrl(env) {
  return env.DASHSCOPE_BASE_URL?.trim() || DEFAULT_COMPUTER_BASE_URL
}

export function computerModelConnection(env) {
  const custom = Boolean(env.QWEN_AUDIO_COMPUTER_BASE_URL || env.QWEN_AUDIO_COMPUTER_API_KEY)
  const base = custom ? env.QWEN_AUDIO_COMPUTER_BASE_URL : dashScopeBaseUrl(env)
  const key = custom ? env.QWEN_AUDIO_COMPUTER_API_KEY : env.DASHSCOPE_API_KEY
  if (!base?.trim() || !key?.trim()) throw Error('请同时设置服务地址和 API Key。')
  return { base: computerField('computerBaseUrl', base), key: computerField('computerApiKey', key) }
}

export function publicComputerSettings(settings, env = {}) {
  const { computerApiKey, ...rest } = settings
  for (const field of Object.keys(advancedKeys)) delete rest[field]
  const custom = Boolean(settings.computerBaseUrl || computerApiKey || settings.invalidComputerFields?.includes('computerBaseUrl'))
  let base = settings.computerBaseUrl || ''
  if (!custom) {
    // A malformed fallback must neither leak credentials nor block ordinary settings.
    try { base = computerField('computerBaseUrl', dashScopeBaseUrl(env)) } catch { base = '' }
  }
  return {
    ...rest, computerModel: settings.computerModel || DEFAULT_COMPUTER_MODEL,
    computerControlMode: computerControlMode(settings),
    computerBaseUrl: base,
    computerKeyConfigured: Boolean(custom ? computerApiKey : env.DASHSCOPE_API_KEY?.trim()),
  }
}
