import { providerRuntimeConfiguration } from './runtime-configuration.mjs'
import { config } from '../../core/config.mjs'
import { realtimeModelCatalog, resolveRealtimeModelProfile } from '../../../../shared/realtime-model-catalog.mjs'

function classifyError(message) {
  if (/queue[_ -]?full|session.*queued|no available worker/i.test(message)) {
    return 'capacity_busy'
  }
  if (/unauthorized|forbidden|unexpected server response: (?:401|403)/i.test(message)) {
    return 'fatal'
  }
  return 'other'
}

export function createModelBestProvider({ key, capabilities, ...adapter }) {
  const connection = providerRuntimeConfiguration(key, { provider: 'modelbest' })
  return {
    key,
    provider: 'modelbest',
    label: 'ModelBest',
    inputSampleRate: 16000,
    outputSampleRate: 24000,
    connectTimeoutMs: 300_000,
    responseStartTimeoutMs: 120_000,
    capabilities: {
      acknowledgesSessionUpdate: true,
      conversationItems: false,
      clientResponses: false,
      mutableSession: false,
      ...capabilities,
    },
    model: () => connection.model,
    modelProfile: () => resolveRealtimeModelProfile(connection.model, 'modelbest', config.realtimeModelCatalogs),
    modelCatalog: () => realtimeModelCatalog('modelbest', config.realtimeModelCatalogs).profiles,
    voice: () => null,
    isConfigured: () => connection.configured,
    connectTimeoutMessage: '连接面壁智能 Realtime 服务超时，请检查服务地址和运行状态',
    url: () => connection.endpoint,
    headers: () => connection.credential ? { Authorization: `Bearer ${connection.credential}` } : {},
    classifyError,
    buildSpeakResponse: content => ({ content }),
    buildResultInjection: content => ({ item: { content }, response: {} }),
    buildPermissionInjection: permission => ({ item: permission, response: {} }),
    ...adapter,
  }
}
