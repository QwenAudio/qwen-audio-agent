import { config } from '../../core/config.mjs'
import { realtimeModelCatalog, resolveRealtimeModelProfile } from '../../../../shared/realtime-model-catalog.mjs'
import { REALTIME_PROVIDERS, realtimeRequiredConfiguration } from '../../../../shared/realtime-provider-definitions.mjs'

// Only the selected adapter owns connection settings. Inactive adapters expose
// catalog defaults for registry validation, never another provider's credentials.
export function providerRuntimeConfiguration(adapter, { provider = adapter } = {}) {
  const definition = REALTIME_PROVIDERS.find(item => item.key === provider)
  const catalog = () => realtimeModelCatalog(provider, config.realtimeModelCatalogs)
  const selected = () => {
    const selected = String(config.audioProvider || '').trim().toLowerCase()
    return selected === provider || definition?.aliases.includes(selected)
  }
  const profile = () => resolveRealtimeModelProfile(config.realtimeModel, provider, config.realtimeModelCatalogs)
  const active = () => selected() && (catalog() ? profile().adapter === adapter : provider === adapter)
  const defaultModel = () => {
    const models = catalog()
    return models?.profiles.find(profile => profile.id === models.defaultModel && profile.adapter === adapter)?.id
      || models?.profiles.find(profile => profile.adapter === adapter)?.id || null
  }
  return {
    get model() {
      return active() || (selected() && profile().family === 'unknown') ? config.realtimeModel
        : defaultModel()
    },
    get voice() { return active() ? config.realtimeVoice : null },
    get endpoint() { return active() ? config.realtimeEndpoint : '' },
    get credential() { return active() ? config.realtimeCredential : '' },
    get configured() {
      return active() && Boolean(realtimeRequiredConfiguration(definition, profile()).field === 'realtimeUrl'
        ? this.endpoint : this.credential)
    },
  }
}
