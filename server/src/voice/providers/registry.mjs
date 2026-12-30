import { config } from '../../core/config.mjs'
import {
  listDashScopeRealtimeModelProfiles,
  normalizeRealtimeProvider,
  realtimeModelCatalog,
  resolveRealtimeModelProfile,
} from '../../../../shared/realtime-provider-catalog.mjs'
import { dashscopeProvider } from './dashscope.mjs'
import { dashscopeLiveProvider } from './dashscope-live.mjs'
import { openaiRealtimeProvider } from './openai-realtime.mjs'
import { openaiLiveProvider } from './openai-live.mjs'
import { googleLiveProvider } from './google-live.mjs'
import { doubaoSeeduplexProvider } from './doubao-seeduplex.mjs'
import { doubaoSeedRealtimeProvider } from './doubao-seed-realtime.mjs'
import { s2sProvider } from './s2s.mjs'
import { miniCpm55Provider } from './minicpm-o-55.mjs'
import { miniCpmOProvider } from './minicpm-o.mjs'
import { stepfunProvider } from './stepfun.mjs'
import { RealtimeProviderRegistry } from './provider-registry.mjs'

export {
  createRealtimeProviderRegistry,
  RealtimeProviderRegistry,
  validateRealtimeProtocol,
  validateRealtimeProvider,
} from './provider-registry.mjs'

// SDK registries keep their direct key/alias contract. Built-in service selection
// additionally routes a model to its declared protocol adapter.
class BuiltinRealtimeProviderRegistry extends RealtimeProviderRegistry {
  resolve(requested = config.audioProvider) {
    const adapter = super.resolve(requested)
    const provider = adapter.provider || adapter.key
    const catalog = realtimeModelCatalog(provider, config.realtimeModelCatalogs)
    // Catalog-backed services always use the model's binding, even when the
    // original adapter shares the service name. Upstream-managed models keep
    // their direct adapter selection.
    if (!catalog) return adapter
    let activeProvider
    try { activeProvider = normalizeRealtimeProvider(config.audioProvider) } catch { /* custom SDK provider */ }
    if (activeProvider !== provider && requested !== provider) return adapter
    const model = activeProvider === provider ? config.realtimeModel : catalog.defaultModel
    const profile = resolveRealtimeModelProfile(model, provider, config.realtimeModelCatalogs)
    if (!profile.adapter) throw new Error(`${model} 不属于 ${provider} 支持的模型；请选择列表中的模型`)
    return super.resolve(profile.adapter)
  }
}

export const defaultRealtimeProviderRegistry = new BuiltinRealtimeProviderRegistry({
  providers: [
    dashscopeProvider,
    dashscopeLiveProvider,
    stepfunProvider,
    openaiRealtimeProvider,
    openaiLiveProvider,
    googleLiveProvider,
    doubaoSeeduplexProvider,
    doubaoSeedRealtimeProvider,
    s2sProvider,
    miniCpmOProvider,
    miniCpm55Provider,
  ],
})

export function resolveRealtimeProvider(requested) {
  return defaultRealtimeProviderRegistry.resolve(
    requested || config.audioProvider,
  )
}

function providerDescriptor(provider) {
  const key = provider.provider || provider.key
  return {
    key,
    label: provider.label,
    model: provider.model(),
    realtimeModelIds: provider.modelCatalog?.().map(profile => profile.id)
      ?? (provider.key === 'dashscope'
        ? listDashScopeRealtimeModelProfiles(config.realtimeModelCatalogs).map(profile => profile.id)
        : null),
    configured: provider.isConfigured(),
  }
}

export function listRealtimeProviders({
  registry = defaultRealtimeProviderRegistry,
  includeGatewayOnly = false,
} = {}) {
  return registry.list({ includeGatewayOnly, configuredOnly: true })
    .map(providerDescriptor)
}

export function describeActiveRealtime(requested, {
  registry = defaultRealtimeProviderRegistry,
} = {}) {
  const provider = registry.resolve(requested || config.audioProvider)
  const modelProfile = provider.modelProfile?.() || null
  return {
    provider: provider.provider || provider.key,
    adapter: provider.key,
    label: provider.label,
    model: provider.model(),
    modelProfile,
    modelCapabilities: modelProfile?.modelCapabilities || null,
    transportCapabilities: modelProfile?.transportCapabilities || null,
    modelCatalog: provider.modelCatalog?.()
      ?? (provider.key === 'dashscope'
        ? listDashScopeRealtimeModelProfiles(config.realtimeModelCatalogs)
        : []),
    voice: provider.voice(),
    inputSampleRate: provider.inputSampleRate,
    configured: provider.isConfigured(),
    configurationSignature: provider.configurationSignature?.()
      || config.realtimeConfigSignature,
    providers: listRealtimeProviders({ registry }),
  }
}

/**
 * Compatibility snapshot for callers that import the built-in providers.
 * Runtime extensions belong in a RealtimeProviderRegistry instance instead.
 */
export const REALTIME_PROVIDERS = Object.freeze({
  dashscope: dashscopeProvider,
  'dashscope-live': dashscopeLiveProvider,
  stepfun: stepfunProvider,
  'openai-realtime': openaiRealtimeProvider,
  'gpt-live': openaiRealtimeProvider,
  openai: openaiRealtimeProvider,
  gptlive: openaiRealtimeProvider,
  'gpt-realtime': openaiRealtimeProvider,
  'gpt-live-1': openaiLiveProvider,
  gptlive1: openaiLiveProvider,
  'openai-live': openaiLiveProvider,
  'google-live': googleLiveProvider,
  google: googleLiveProvider,
  'gemini-live': googleLiveProvider,
  'doubao-seeduplex': doubaoSeeduplexProvider,
  'doubao-seed-realtime': doubaoSeedRealtimeProvider,
  doubao: doubaoSeeduplexProvider,
  seeduplex: doubaoSeeduplexProvider,
  volcengine: doubaoSeeduplexProvider,
  'speech-to-speech': s2sProvider,
  qwen: dashscopeProvider,
  s2s: s2sProvider,
  modelbest: miniCpmOProvider,
  'minicpm-o-55': miniCpm55Provider,
  'minicpm-o': miniCpmOProvider,
  minicpmo: miniCpmOProvider,
})
