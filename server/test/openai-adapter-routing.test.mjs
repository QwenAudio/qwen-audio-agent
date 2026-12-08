import assert from 'node:assert/strict'
import test from 'node:test'
import { config } from '../src/core/config.mjs'
import {
  BUILTIN_REALTIME_MODEL_CATALOGS,
  resolveRealtimeModelProfile,
} from '../../shared/realtime-model-catalog.mjs'
import { resolveRealtimeFrontendConfiguration } from '../../shared/realtime-provider-catalog.mjs'
import { openaiRealtimeProvider } from '../src/voice/providers/openai-realtime.mjs'
import { openaiLiveProvider } from '../src/voice/providers/openai-live.mjs'
import {
  createRealtimeProviderRegistry,
  defaultRealtimeProviderRegistry,
  describeActiveRealtime,
  listRealtimeProviders,
} from '../src/voice/providers/registry.mjs'
import { RealtimeProviderSession } from '../src/voice/realtime-provider-session.mjs'

function configure(t, model) {
  const selected = resolveRealtimeFrontendConfiguration({
    QWEN_AUDIO_REALTIME_PROVIDER: 'openai',
    QWEN_AUDIO_REALTIME_MODEL: model,
    QWEN_AUDIO_REALTIME_API_KEY: 'test-openai-key',
  })
  const patch = {
    audioProvider: selected.active.provider,
    realtimeModel: selected.active.model,
    realtimeEndpoint: selected.active.endpoint,
    realtimeCredential: selected.credential,
    realtimeVoice: '',
    realtimeModelCatalogs: BUILTIN_REALTIME_MODEL_CATALOGS,
  }
  const previous = Object.fromEntries(Object.keys(patch).map(key => [key, config[key]]))
  Object.assign(config, patch)
  t.after(() => Object.assign(config, previous))
}

for (const { model, active, inactive, path, startType } of [
  { model: 'gpt-realtime-2.1', active: openaiRealtimeProvider, inactive: openaiLiveProvider, path: '/v1/realtime', startType: 'session.update' },
  { model: 'gpt-live-1', active: openaiLiveProvider, inactive: openaiRealtimeProvider, path: '/v1/live/sessions', startType: 'session.start' },
]) {
  test(`OpenAI ${model} selects its declared API and isolates inactive adapter credentials`, t => {
    configure(t, model)
    for (const name of ['openai', 'openai-realtime', 'openai-live', 'gpt-live', 'gpt-live-1']) {
      assert.equal(defaultRealtimeProviderRegistry.resolve(name), active)
    }
    assert.equal(new URL(active.url()).pathname, path)
    assert.equal(active.isConfigured(), true)
    assert.deepEqual(active.headers(), { Authorization: 'Bearer test-openai-key' })
    assert.equal(inactive.isConfigured(), false)
    assert.deepEqual(inactive.headers(), { Authorization: 'Bearer ' })
    const session = active.buildSession({ agentContext: {}, sessionOptions: {} })
    const protocol = active.createProtocol?.({}) || active.protocol
    const messages = protocol.connectionMessages?.({ session }) || [protocol.sessionUpdate(session)]
    assert.equal(messages[0].type, startType)
    if (startType === 'session.start') assert.deepEqual(session.delegation, { type: 'client' })
    else assert.equal(session.delegation, undefined)

    const description = describeActiveRealtime('openai')
    assert.equal(description.provider, 'openai')
    assert.equal(description.label, 'OpenAI')
    assert.equal(description.adapter, active.key)
    assert.equal(description.model, model)
    assert.deepEqual(description.modelCatalog.map(profile => profile.id), ['gpt-realtime-2.1', 'gpt-live-1'])
    const providers = listRealtimeProviders()
    assert.deepEqual(providers.map(provider => provider.key), ['openai'])
    assert.deepEqual(providers[0].realtimeModelIds, ['gpt-realtime-2.1', 'gpt-live-1'])
    const connection = new RealtimeProviderSession({ providerRegistry: defaultRealtimeProviderRegistry, defaultProvider: 'openai' })
    assert.equal(connection.providerKey, 'openai')
    assert.equal(connection.provider(), active)
    assert.equal(connection.status().provider, 'openai')
  })
}

test('OpenAI adapter routing follows declared metadata rather than a model-name prefix', t => {
  configure(t, 'gpt-live-1')
  const profile = resolveRealtimeModelProfile('gpt-live-1', 'openai')
  config.realtimeModel = 'opaque-deployment-id'
  config.realtimeModelCatalogs = {
    ...BUILTIN_REALTIME_MODEL_CATALOGS,
    openai: { defaultModel: config.realtimeModel, profiles: [{ ...profile, id: config.realtimeModel }] },
  }
  assert.equal(defaultRealtimeProviderRegistry.resolve('openai'), openaiLiveProvider)
  assert.equal(openaiLiveProvider.model(), 'opaque-deployment-id')
  assert.equal(openaiLiveProvider.isConfigured(), true)
  assert.equal(openaiRealtimeProvider.isConfigured(), false)
})

test('unknown OpenAI models fail before transport selection instead of falling back to Realtime', t => {
  configure(t, 'gpt-realtime-2.1')
  config.realtimeModel = 'gpt-live-unregistered'
  assert.throws(() => defaultRealtimeProviderRegistry.resolve('openai'), /gpt-live-unregistered.*不属于 openai/)
  for (const adapter of [openaiRealtimeProvider, openaiLiveProvider]) {
    assert.equal(adapter.modelProfile().family, 'unknown')
    assert.equal(adapter.isConfigured(), false)
    assert.deepEqual(adapter.headers(), { Authorization: 'Bearer ' })
  }
})

test('custom SDK registries preserve direct key and alias selection', t => {
  configure(t, 'gpt-live-1')
  const custom = { ...openaiRealtimeProvider, key: 'custom-voice', provider: undefined, aliases: ['custom'], model: () => 'gpt-realtime-2.1' }
  const registry = createRealtimeProviderRegistry({ providers: [custom], defaultProvider: 'custom-voice' })
  assert.equal(registry.resolve('custom'), custom)
  assert.equal(registry.resolve(), custom)
  assert.throws(() => registry.resolve('openai'), /不支持的 Realtime 前台/)
})

test('connection lifecycle exposes the service identity instead of its internal adapter', async t => {
  configure(t, 'gpt-live-1')
  const states = []
  const session = new RealtimeProviderSession({
    providerRegistry: defaultRealtimeProviderRegistry,
    defaultProvider: 'openai',
    getAgentContext: () => ({}),
    onConnectionState: state => states.push(state),
    onConnected() {}, onReady() {},
    logger: { info() {}, error() {} },
    createFrontend: ({ providerName, providerRegistry }) => ({
      provider: providerRegistry.resolve(providerName),
      connect: async () => {},
    }),
  })
  await session.ensure()
  assert.deepEqual(states.map(({ state, provider }) => ({ state, provider })), [
    { state: 'connecting', provider: 'openai' },
    { state: 'connected', provider: 'openai' },
  ])
  assert.equal(session.provider().label, 'OpenAI')
})
