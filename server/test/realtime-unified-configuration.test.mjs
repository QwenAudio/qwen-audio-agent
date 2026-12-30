import assert from 'node:assert/strict'
import test from 'node:test'
import { config } from '../src/core/config.mjs'
import { resolveRealtimeFrontendConfiguration } from '../../shared/realtime-provider-catalog.mjs'
import { realtimeModelCatalog } from '../../shared/realtime-model-catalog.mjs'
import { REALTIME_PROVIDERS } from '../../shared/realtime-provider-definitions.mjs'
import { defaultRealtimeProviderRegistry, describeActiveRealtime } from '../src/voice/providers/registry.mjs'
import { providerRuntimeConfiguration } from '../src/voice/providers/runtime-configuration.mjs'
import { RealtimeProviderSession } from '../src/voice/realtime-provider-session.mjs'

function applyFrontend(t, env) {
  const resolved = resolveRealtimeFrontendConfiguration(env)
  const values = {
    audioProvider: resolved.active.provider,
    realtimeModelCatalogs: resolved.modelCatalogs,
    realtimeModel: resolved.active.model,
    realtimeVoice: resolved.active.voice,
    realtimeEndpoint: resolved.active.endpoint,
    realtimeCredential: resolved.credential,
  }
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, config[key]]))
  Object.assign(config, values)
  t.after(() => Object.assign(config, previous))
  return defaultRealtimeProviderRegistry.resolve(resolved.active.provider)
}

for (const { key, label, aliases, settings } of REALTIME_PROVIDERS) {
  test(`${key}: the same connection fields configure only the active adapter`, t => {
    const model = realtimeModelCatalog(key)?.defaultModel
    const provider = applyFrontend(t, {
      QWEN_AUDIO_REALTIME_PROVIDER: key,
      QWEN_AUDIO_REALTIME_MODEL: model || '',
      QWEN_AUDIO_REALTIME_API_KEY: 'frontend-test-secret',
      QWEN_AUDIO_REALTIME_URL: 'wss://realtime.invalid/native?marker=preserved',
      QWEN_AUDIO_REALTIME_VOICE: model ? 'custom-voice' : '',
      // Backend credentials must not replace explicit frontend credentials.
      DASHSCOPE_API_KEY: 'backend-only-dashscope',
      OPENAI_API_KEY: 'backend-only-openai',
    })
    assert.equal(provider.isConfigured(), true)
    assert.equal(provider.voice(), settings.some(field => field.slot === 'voice') ? 'custom-voice' : null)
    if (model) assert.equal(provider.model(), model)
    const url = new URL(provider.url())
    assert.equal(url.origin, 'wss://realtime.invalid')
    assert.equal(url.searchParams.get('marker'), 'preserved')
    if (key === 'google') {
      assert.equal(url.searchParams.get('key'), 'frontend-test-secret')
      assert.deepEqual(provider.headers(), {})
    } else if (key === 'volcengine') {
      assert.deepEqual(provider.headers(), { 'X-Api-Key': 'frontend-test-secret' })
    } else {
      assert.deepEqual(provider.headers(), { Authorization: 'Bearer frontend-test-secret' })
    }
    const description = describeActiveRealtime()
    assert.equal(description.provider, key)
    assert.equal(description.label, label)
    assert.equal(description.adapter, provider.key)
    if (model) assert.equal(description.modelProfile.adapter, provider.key)
    assert.deepEqual(description.providers.map(item => item.key), [key])
    assert.doesNotMatch(JSON.stringify(description), /frontend-test-secret|backend-only/)
    for (const alias of aliases) assert.equal(defaultRealtimeProviderRegistry.resolve(alias), provider)
    const connection = new RealtimeProviderSession({ providerRegistry: defaultRealtimeProviderRegistry, defaultProvider: key })
    assert.equal(connection.providerKey, key)
    assert.equal(connection.provider(), provider)
    assert.equal(connection.status().provider, key)
    for (const other of defaultRealtimeProviderRegistry.list().filter(item => item !== provider)) {
      const inactive = providerRuntimeConfiguration(other.key, { provider: other.provider || other.key })
      assert.equal(inactive.credential, '')
      assert.equal(inactive.endpoint, '')
      assert.equal(other.isConfigured(), false)
      assert.doesNotMatch(JSON.stringify(other.headers()), /frontend-test-secret|backend-only/)
    }
  })
}

for (const key of ['dashscope', 'stepfun', 'openai', 'google', 'volcengine', 'modelbest']) {
  test(`${key}: unsupported models are rejected before selecting the adapter`, t => {
    const provider = applyFrontend(t, { QWEN_AUDIO_REALTIME_PROVIDER: key, QWEN_AUDIO_REALTIME_API_KEY: 'test-key' })
    config.realtimeModel = 'unsupported-model'
    assert.throws(() => defaultRealtimeProviderRegistry.resolve(key), /unsupported-model.*不属于/)
    assert.equal(provider.isConfigured(), false)
    assert.equal(provider.modelProfile().family, 'unknown')
  })
}

test('Volcengine selects only the Seed Realtime connection when its audio model is chosen', t => {
  const seed = applyFrontend(t, {
    QWEN_AUDIO_REALTIME_PROVIDER: 'volcengine',
    QWEN_AUDIO_REALTIME_MODEL: '1.3.0.0',
    QWEN_AUDIO_REALTIME_API_KEY: 'seed-test-only',
  })
  assert.equal(seed.key, 'doubao-seed-realtime')
  assert.equal(seed.url(), 'wss://openspeech.bytedance.com/api/v3/realtime')
  assert.deepEqual(seed.headers(), { 'X-Api-Key': 'seed-test-only' })
  const legacy = defaultRealtimeProviderRegistry.list().find(p => p.key === 'doubao-seeduplex')
  assert.equal(legacy.isConfigured(), false)
  assert.equal(legacy.url(), '')
  assert.equal(legacy.headers()['X-Api-Key'], '')
  assert.deepEqual(describeActiveRealtime().providers.map(p => p.key), ['volcengine'])
})

for (const key of ['dashscope', 'stepfun']) {
  test(`${key}: a second protocol uses the declared adapter and isolates the original one`, t => {
    const original = applyFrontend(t, {
      QWEN_AUDIO_REALTIME_PROVIDER: key,
      QWEN_AUDIO_REALTIME_API_KEY: 'test-key',
      QWEN_AUDIO_REALTIME_URL: 'wss://test.invalid/second-protocol',
    })
    const originalModel = original.model()
    const adapterKey = `test-${key}-protocol`
    const profile = { ...original.modelProfile(), id: 'opaque-model-id', adapter: adapterKey }
    const catalog = realtimeModelCatalog(key, config.realtimeModelCatalogs)
    config.realtimeModelCatalogs = {
      ...config.realtimeModelCatalogs,
      [key]: { ...catalog, profiles: [...catalog.profiles, profile] },
    }
    config.realtimeModel = profile.id
    const connection = providerRuntimeConfiguration(adapterKey, { provider: key })
    const alternate = {
      ...original,
      key: adapterKey,
      provider: key,
      aliases: [],
      model: () => connection.model,
      modelProfile: () => profile,
      isConfigured: () => connection.configured,
      url: () => connection.endpoint,
      headers: () => ({ Authorization: `Bearer ${connection.credential}` }),
    }
    defaultRealtimeProviderRegistry.register(alternate)
    t.after(() => {
      defaultRealtimeProviderRegistry.providers.delete(adapterKey)
      defaultRealtimeProviderRegistry.aliases.delete(adapterKey)
    })

    for (const name of [key, ...(original.aliases || []), adapterKey]) {
      assert.equal(defaultRealtimeProviderRegistry.resolve(name), alternate)
    }
    assert.equal(alternate.model(), profile.id)
    assert.equal(alternate.isConfigured(), true)
    assert.deepEqual(alternate.headers(), { Authorization: 'Bearer test-key' })
    assert.equal(alternate.url(), 'wss://test.invalid/second-protocol')
    assert.equal(original.isConfigured(), false)
    assert.equal(original.model(), originalModel)
    assert.deepEqual(original.headers(), { Authorization: 'Bearer ' })
    assert.deepEqual(describeActiveRealtime().providers.map(provider => provider.key), [key])

    config.realtimeModel = originalModel
    assert.equal(defaultRealtimeProviderRegistry.resolve(key), original)
    assert.equal(original.isConfigured(), true)
    assert.equal(alternate.isConfigured(), false)
    assert.deepEqual(alternate.headers(), { Authorization: 'Bearer ' })
    assert.equal(alternate.url(), '')
  })
}

test('DashScope URL construction replaces existing model arguments and preserves other query parameters', t => {
  const provider = applyFrontend(t, {
    QWEN_AUDIO_REALTIME_PROVIDER: 'dashscope',
    QWEN_AUDIO_REALTIME_MODEL: 'qwen-audio-3.1-realtime-plus',
    QWEN_AUDIO_REALTIME_API_KEY: 'test-key',
    QWEN_AUDIO_REALTIME_URL: 'wss://proxy.example/realtime?model=old&region=test&model=duplicate',
  })
  const url = new URL(provider.url())
  assert.equal(url.origin, 'wss://proxy.example')
  assert.equal(url.pathname, '/realtime')
  assert.deepEqual(url.searchParams.getAll('model'), ['qwen-audio-3.1-realtime-plus'])
  assert.equal(url.searchParams.get('region'), 'test')
})

for (const key of ['speech-to-speech']) {
  test(`${key}: upstream owns model and voice and authentication remains optional`, t => {
    const provider = applyFrontend(t, {
      QWEN_AUDIO_REALTIME_PROVIDER: key,
      QWEN_AUDIO_REALTIME_MODEL: 'not-an-upstream-model-selection',
      QWEN_AUDIO_REALTIME_VOICE: 'not-an-upstream-voice-selection',
      QWEN_AUDIO_REALTIME_API_KEY: '',
    })
    assert.equal(provider.isConfigured(), true)
    assert.equal(provider.voice(), null)
    assert.deepEqual(provider.headers(), {})
    const session = provider.buildSession({ configured: false })
    assert.doesNotMatch(JSON.stringify(session), /not-an-upstream/)
    assert.ok(provider.url().startsWith('ws://127.0.0.1:'))
  })
}
