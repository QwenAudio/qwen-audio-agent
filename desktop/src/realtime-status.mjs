import { MINICPM_55_LABEL, MINICPM_55_MODEL } from '../../shared/minicpm-o-endpoint.mjs'
import { realtimeModelCatalog, resolveRealtimeModelProfile } from '../../shared/realtime-model-catalog.mjs'
import { compactRealtimeModelLabel } from '../../shared/realtime-models/profile.mjs'
import { REALTIME_PROVIDERS, DEFAULT_REALTIME_PROVIDER } from '../../shared/realtime-provider-definitions.mjs'

export function gatewayStatusLabel(value) {
  const text = String(value || '').trim()
  if (!text) return ''
  try {
    return new URL(text).host
  } catch {
    return text
  }
}

function realtimeProviderDefinition(provider) {
  const key = String(provider || DEFAULT_REALTIME_PROVIDER).trim().toLowerCase()
  return REALTIME_PROVIDERS.find(item => item.key === key || item.aliases.includes(key))
}

export function realtimeStatusLabel(provider) {
  const definition = realtimeProviderDefinition(provider)
  return definition?.displayLabel || definition?.label || provider
}

export function realtimeModelStatusLabel(model, provider = 'dashscope', runtimeProfile) {
  const value = String(model || '').trim()
  if (!value) return ''
  const definition = realtimeProviderDefinition(provider)
  const profile = runtimeProfile?.id === value && typeof runtimeProfile.label === 'string' && runtimeProfile.label.trim()
    ? runtimeProfile : resolveRealtimeModelProfile(value, definition?.key || provider)
  return profile.family === 'unknown' || definition?.key === 'openai'
    ? profile.label
    : compactRealtimeModelLabel(profile.label)
}

export function realtimeRuntimeLabel(provider, model, runtimeProfile) {
  const definition = realtimeProviderDefinition(provider)
  if (definition?.key === 'minicpm-o' && model === MINICPM_55_MODEL) return MINICPM_55_LABEL
  if (definition?.modelLabel) return definition.modelLabel
  if (!realtimeModelCatalog(definition?.key || provider)) return realtimeStatusLabel(provider)
  return realtimeModelStatusLabel(model, provider, runtimeProfile) || realtimeStatusLabel(provider)
}

export function realtimeModelRuntimeStatus(health, expectedModel = '') {
  const provider = realtimeProviderDefinition(health?.realtimeProvider)?.key || health?.realtimeProvider
  if (health?.realtimeProvider && !realtimeModelCatalog(provider)) {
    return { label: '', mismatch: false }
  }
  const actualModel = String(
    health?.realtimeModelProfile?.id || health?.realtimeModel || '',
  ).trim()
  const expected = String(expectedModel || '').trim()
  return {
    label: realtimeModelStatusLabel(actualModel, health?.realtimeProvider, health?.realtimeModelProfile),
    mismatch: Boolean(expected && actualModel && expected !== actualModel),
  }
}

function enabledInputs(capabilities, videoKey = 'videoInput') {
  return [
    capabilities?.textInput && '文字',
    capabilities?.audioInput && '语音',
    capabilities?.imageInput && '图片',
    capabilities?.[videoKey] && '视频',
  ].filter(Boolean).join(' / ')
}

export function realtimeModelPresentation(profile) {
  const modelInputs = enabledInputs(profile?.modelCapabilities)
  const desktopInputs = enabledInputs(profile?.transportCapabilities)
  return {
    optionHint: `模型：${modelInputs}`,
    selectedHint: `模型能力：${modelInputs} · Desktop 传输：${desktopInputs}（图片 / 视频未启用）`,
  }
}

export function realtimeConnectionStatus(status) {
  if (!status) return 'configured'
  if (status.connected > 0) return 'connected'
  if (status.connecting > 0) return 'connecting'
  return status.unavailable > 0 ? 'unavailable' : 'disconnected'
}
