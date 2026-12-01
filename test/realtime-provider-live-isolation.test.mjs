import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { REALTIME_PROVIDERS, mergeRealtimeEnvironment, mergeRealtimeSettings, realtimeRuntimeEnvironment, realtimeSettingsFromEnvironment } from '../shared/realtime-provider-definitions.mjs'
import { resolveRealtimeFrontendConfiguration } from '../shared/realtime-provider-catalog.mjs'

const profiles = [
  { provider: 'volcengine', alias: 'seeduplex', modelValue: '1.2.6.1' },
  { provider: 'openai', alias: 'openai', modelValue: 'gpt-realtime-2.1' },
  { provider: 'openai', alias: 'openai-live', modelValue: 'gpt-live-1' },
  { provider: 'google', alias: 'gemini-live', modelValue: 'gemini-3.8-live' },
]

test('legacy OpenAI Realtime names normalize without switching APIs or clearing the connection', () => {
  assert.equal(REALTIME_PROVIDERS.find(provider => provider.key === 'openai').label, 'OpenAI')
  assert.equal(REALTIME_PROVIDERS.filter(provider => provider.key.startsWith('openai')).length, 1)
  assert.equal(REALTIME_PROVIDERS.some(provider => provider.key === 'gpt-live'), false)
  for (const alias of ['gpt-live', 'openai-realtime', 'openai', 'gptlive', 'gpt-realtime']) {
    const saved = {
      QWEN_AUDIO_REALTIME_PROVIDER: alias,
      QWEN_AUDIO_REALTIME_API_KEY: 'realtime-only',
      QWEN_AUDIO_REALTIME_MODEL: 'gpt-realtime-2.1',
      QWEN_AUDIO_REALTIME_URL: 'wss://realtime.example/v1/realtime',
      QWEN_AUDIO_REALTIME_VOICE: 'marin',
    }
    const before = resolveRealtimeFrontendConfiguration(saved)
    const renamed = mergeRealtimeEnvironment(saved, { QWEN_AUDIO_REALTIME_PROVIDER: 'openai' })
    assert.deepEqual(resolveRealtimeFrontendConfiguration(renamed), before)
    assert.equal(before.active.provider, 'openai')
    assert.equal(before.active.adapter, 'openai-realtime')
    assert.equal(before.active.modelProfile.family, 'openai-realtime')
    assert.equal(before.credential, 'realtime-only')
    const serialized = realtimeRuntimeEnvironment(realtimeSettingsFromEnvironment(saved))
    assert.equal(serialized.QWEN_AUDIO_REALTIME_PROVIDER, 'openai')
    assert.equal(serialized.QWEN_AUDIO_REALTIME_URL, saved.QWEN_AUDIO_REALTIME_URL)
    const live = resolveRealtimeFrontendConfiguration(mergeRealtimeEnvironment(saved, {
      QWEN_AUDIO_REALTIME_PROVIDER: 'openai-live',
    }))
    assert.equal(live.active.provider, 'openai')
    assert.equal(live.active.adapter, 'openai-live')
    assert.equal(live.active.model, 'gpt-live-1')
    assert.equal(live.active.endpoint, 'wss://api.openai.com/v1/live/sessions')
    assert.equal(live.active.voice, '')
    assert.equal(live.credential, 'realtime-only')
  }
})

test('legacy Live provider defaults survive migration and serialization without a model field', () => {
  for (const alias of ['gpt-live-1', 'gptlive1', 'openai-live']) {
    const settings = realtimeSettingsFromEnvironment({
      QWEN_AUDIO_REALTIME_PROVIDER: alias, OPENAI_API_KEY: 'openai-key',
    })
    assert.equal(settings.realtimeProvider, 'openai')
    assert.equal(settings.realtimeModel, 'gpt-live-1')
    assert.equal(settings.realtimeUrl, 'wss://api.openai.com/v1/live/sessions')
    const serialized = realtimeRuntimeEnvironment(settings)
    assert.equal(serialized.QWEN_AUDIO_REALTIME_PROVIDER, 'openai')
    assert.equal(resolveRealtimeFrontendConfiguration(serialized).active.adapter, 'openai-live')
    const blank = resolveRealtimeFrontendConfiguration({
      QWEN_AUDIO_REALTIME_PROVIDER: alias, QWEN_AUDIO_REALTIME_MODEL: '',
      OPENAI_REALTIME_URL: 'wss://legacy.example/realtime', OPENAI_REALTIME_VOICE: 'marin',
    })
    assert.equal(blank.active.adapter, 'openai-live')
    assert.equal(blank.active.endpoint, 'wss://api.openai.com/v1/live/sessions')
    assert.equal(blank.active.voice, '')
  }
})

test('model switches retain service credentials and reset only protocol-specific settings', () => {
  const current = {
    realtimeProvider: 'openai', realtimeApiKey: 'openai-key',
    realtimeModel: 'gpt-realtime-2.1', realtimeUrl: 'wss://proxy.example/realtime', realtimeVoice: 'marin',
  }
  const live = mergeRealtimeSettings(current, { realtimeModel: 'gpt-live-1' })
  assert.equal(live.realtimeProvider, 'openai')
  assert.equal(live.realtimeApiKey, 'openai-key')
  assert.equal(live.realtimeUrl, 'wss://api.openai.com/v1/live/sessions')
  assert.equal(live.realtimeVoice, '')
  const realtime = mergeRealtimeSettings(live, { realtimeModel: 'gpt-realtime-2.1' })
  assert.equal(realtime.realtimeApiKey, 'openai-key')
  assert.equal(realtime.realtimeUrl, 'wss://api.openai.com/v1/realtime')
  assert.deepEqual(mergeRealtimeSettings(current, { realtimeModel: current.realtimeModel }), current)
  const custom = mergeRealtimeSettings(current, {
    realtimeModel: 'gpt-live-1', realtimeUrl: 'wss://proxy.example/live', realtimeVoice: 'live-voice',
  })
  assert.equal(custom.realtimeUrl, 'wss://proxy.example/live')
  assert.equal(custom.realtimeVoice, 'live-voice')
  const differentService = mergeRealtimeSettings(current, { realtimeProvider: 'stepfun' })
  assert.equal(differentService.realtimeApiKey, '')
})

test('layered environment switches adapters without reusing the prior endpoint', () => {
  const base = {
    QWEN_AUDIO_REALTIME_PROVIDER: 'openai', QWEN_AUDIO_REALTIME_API_KEY: 'openai-key',
    QWEN_AUDIO_REALTIME_MODEL: 'gpt-realtime-2.1',
    QWEN_AUDIO_REALTIME_URL: 'wss://proxy.example/realtime', QWEN_AUDIO_REALTIME_VOICE: 'marin',
    GPT_LIVE_REALTIME_URL: 'wss://legacy.example/realtime', GPT_LIVE_REALTIME_VOICE: 'old-voice',
  }
  const liveEnv = mergeRealtimeEnvironment(base, { QWEN_AUDIO_REALTIME_MODEL: 'gpt-live-1' })
  const live = resolveRealtimeFrontendConfiguration(liveEnv)
  assert.equal(live.credential, 'openai-key')
  assert.equal(live.active.adapter, 'openai-live')
  assert.equal(live.active.endpoint, 'wss://api.openai.com/v1/live/sessions')
  assert.equal(live.active.voice, '')
  assert.deepEqual(resolveRealtimeFrontendConfiguration(mergeRealtimeEnvironment(liveEnv, {})), live)
  const custom = resolveRealtimeFrontendConfiguration(mergeRealtimeEnvironment(base, {
    QWEN_AUDIO_REALTIME_MODEL: 'gpt-live-1', QWEN_AUDIO_REALTIME_URL: 'wss://proxy.example/live',
    QWEN_AUDIO_REALTIME_VOICE: 'live-voice',
  }))
  assert.equal(custom.active.endpoint, 'wss://proxy.example/live')
  assert.equal(custom.active.voice, 'live-voice')
  const back = resolveRealtimeFrontendConfiguration(mergeRealtimeEnvironment(liveEnv, {
    QWEN_AUDIO_REALTIME_MODEL: 'gpt-realtime-2.1',
  }))
  assert.equal(back.active.endpoint, 'wss://api.openai.com/v1/realtime')
  assert.equal(back.credential, 'openai-key')
})

test('unknown model protocols do not trigger implicit endpoint changes', () => {
  for (const { provider, modelValue } of profiles) {
    const current = {
      realtimeProvider: provider, realtimeModel: 'old-unsupported-model',
      realtimeUrl: 'wss://router.example/custom/voice', realtimeApiKey: 'router-key',
    }
    const repaired = mergeRealtimeSettings(current, { realtimeModel: modelValue })
    assert.equal(repaired.realtimeUrl, current.realtimeUrl)
    assert.equal(repaired.realtimeApiKey, current.realtimeApiKey)
    const unknown = mergeRealtimeSettings(repaired, { realtimeModel: 'another-unknown-model' })
    assert.equal(unknown.realtimeUrl, current.realtimeUrl)
    const explicit = mergeRealtimeSettings(current, {
      realtimeModel: modelValue, realtimeUrl: 'wss://new.example/voice',
    })
    assert.equal(explicit.realtimeUrl, 'wss://new.example/voice')
  }
})

test('layered model repairs retain connection overrides unless explicitly replaced', () => {
  for (const { provider, alias, modelValue } of profiles) {
    const base = {
      QWEN_AUDIO_REALTIME_PROVIDER: alias, QWEN_AUDIO_REALTIME_MODEL: 'old-unsupported-model',
      QWEN_AUDIO_REALTIME_URL: 'wss://router.example/custom/voice',
      QWEN_AUDIO_REALTIME_API_KEY: 'router-key', QWEN_AUDIO_REALTIME_VOICE: 'saved-voice',
    }
    const repairedEnv = mergeRealtimeEnvironment(base, { QWEN_AUDIO_REALTIME_MODEL: modelValue })
    const repaired = resolveRealtimeFrontendConfiguration(repairedEnv)
    assert.equal(repaired.active.provider, provider)
    assert.equal(repaired.active.model, modelValue)
    assert.equal(repaired.active.endpoint, base.QWEN_AUDIO_REALTIME_URL)
    assert.equal(repaired.active.voice, 'saved-voice')
    assert.equal(repaired.credential, 'router-key')
    assert.deepEqual(resolveRealtimeFrontendConfiguration(mergeRealtimeEnvironment(repairedEnv, {})), repaired)
    const explicit = resolveRealtimeFrontendConfiguration(mergeRealtimeEnvironment(base, {
      QWEN_AUDIO_REALTIME_MODEL: modelValue, QWEN_AUDIO_REALTIME_URL: 'wss://new.example/voice',
      QWEN_AUDIO_REALTIME_VOICE: '',
    }))
    assert.equal(explicit.active.endpoint, 'wss://new.example/voice')
    assert.equal(explicit.active.voice, '')
    assert.equal(explicit.credential, 'router-key')
    const unknown = resolveRealtimeFrontendConfiguration(mergeRealtimeEnvironment(repairedEnv, {
      QWEN_AUDIO_REALTIME_MODEL: 'another-unknown-model',
    }))
    assert.equal(unknown.active.endpoint, base.QWEN_AUDIO_REALTIME_URL)
    assert.equal(unknown.active.voice, 'saved-voice')
  }
})

test('legacy model variables select Live before resolving model-specific connection fallbacks', () => {
  for (const modelKey of ['OPENAI_REALTIME_MODEL', 'GPT_LIVE_REALTIME_MODEL']) {
    const overrides = {
      [modelKey]: 'gpt-live-1', OPENAI_API_KEY: 'openai-key',
      GPT_LIVE_API_KEY: 'realtime-only', OPENAI_REALTIME_URL: 'wss://legacy.example/realtime',
      GPT_LIVE_REALTIME_VOICE: 'marin',
    }
    for (const env of [
      { QWEN_AUDIO_REALTIME_PROVIDER: 'openai', ...overrides },
      mergeRealtimeEnvironment({ QWEN_AUDIO_REALTIME_PROVIDER: 'openai' }, overrides),
    ]) {
      const result = resolveRealtimeFrontendConfiguration(env)
      assert.equal(result.active.adapter, 'openai-live')
      assert.equal(result.active.endpoint, 'wss://api.openai.com/v1/live/sessions')
      assert.equal(result.active.voice, '')
      assert.equal(result.credential, 'openai-key')
    }
  }
})

test('blank model overrides retain the historical default of a legacy provider', () => {
  const base = {
    QWEN_AUDIO_REALTIME_PROVIDER: 'openai-live', QWEN_AUDIO_REALTIME_MODEL: 'gpt-realtime-2.1',
    QWEN_AUDIO_REALTIME_API_KEY: 'key', QWEN_AUDIO_REALTIME_URL: 'wss://proxy.example/realtime',
  }
  const cleared = resolveRealtimeFrontendConfiguration(mergeRealtimeEnvironment(base, { QWEN_AUDIO_REALTIME_MODEL: '' }))
  assert.equal(cleared.active.model, 'gpt-live-1')
  assert.equal(cleared.active.endpoint, 'wss://api.openai.com/v1/live/sessions')
  assert.equal(cleared.credential, 'key')
})

for(const entry of profiles) {
  test(`${entry.provider} preserves aliases, clearing, isolation and environment round trips`, () => {
    const env = {
      QWEN_AUDIO_REALTIME_PROVIDER: entry.alias,
      DASHSCOPE_API_KEY: 'dash-not-live', STEPFUN_API_KEY: 'step-not-live',
      QWEN_AUDIO_REALTIME_MODEL: entry.modelValue,
      QWEN_AUDIO_REALTIME_API_KEY: 'live-key', QWEN_AUDIO_REALTIME_VOICE: 'live-voice',
      QWEN_AUDIO_REALTIME_URL: 'wss://live.example/realtime',
    }
    const result = resolveRealtimeFrontendConfiguration(env)
    assert.equal(result.active.provider, entry.provider)
    assert.equal(result.active.model, entry.modelValue)
    assert.equal(result.active.voice, 'live-voice')
    assert.equal(result.credential, 'live-key')
    assert.equal(result.active.endpoint, 'wss://live.example/realtime')
    assert.deepEqual(resolveRealtimeFrontendConfiguration(realtimeRuntimeEnvironment(realtimeSettingsFromEnvironment(env))), result)
    const cleared = resolveRealtimeFrontendConfiguration({ ...env, QWEN_AUDIO_REALTIME_API_KEY: '', QWEN_AUDIO_REALTIME_VOICE: '' })
    assert.equal(cleared.credential, '')
    assert.equal(cleared.active.voice, '')
    assert.equal(cleared.active.configured, false)
  })
}

test('all registered providers declare the same connection environment bindings', () => {
  assert.ok(REALTIME_PROVIDERS.length > 0)
  for (const provider of REALTIME_PROVIDERS) assert.ok(provider.settings.length > 0, provider.key)
  const bindings = REALTIME_PROVIDERS.flatMap(provider => provider.settings.map(field => field.environment[0]))
  assert.ok(bindings.every(Boolean))
  assert.deepEqual([...new Set(bindings)].sort(), [
    'QWEN_AUDIO_REALTIME_API_KEY', 'QWEN_AUDIO_REALTIME_MODEL',
    'QWEN_AUDIO_REALTIME_URL', 'QWEN_AUDIO_REALTIME_VOICE',
  ])
})

test('DashScope dedicated workspace routing stays provider-scoped', () => {
  const env = { DASHSCOPE_WORKSPACE_ID: 'dedicated-test', DASHSCOPE_API_KEY: 'dash-key', STEPFUN_API_KEY: 'step-key' }
  assert.equal(resolveRealtimeFrontendConfiguration(env).active.endpoint, 'wss://dedicated-test.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime')
  assert.equal(resolveRealtimeFrontendConfiguration({ ...env, QWEN_AUDIO_REALTIME_PROVIDER: 'stepfun' }).active.endpoint, 'wss://api.stepfun.com/v1/realtime')
  assert.equal(resolveRealtimeFrontendConfiguration({ ...env, QWEN_AUDIO_REALTIME_URL: 'wss://explicit.example/realtime' }).active.endpoint, 'wss://explicit.example/realtime')
})

test('server exposes one active frontend connection without changing backend credentials', t => {
  const root = mkdtempSync(join(tmpdir(), 'qwaudio-config-isolation-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = `
    import { config } from ${JSON.stringify(new URL('../server/src/core/config.mjs', import.meta.url).href)};
    import { providerRuntimeConfiguration } from ${JSON.stringify(new URL('../server/src/voice/providers/runtime-configuration.mjs', import.meta.url).href)};
    import { listRealtimeProviders } from ${JSON.stringify(new URL('../server/src/voice/providers/registry.mjs', import.meta.url).href)};
    process.stdout.write(JSON.stringify({
      provider: config.audioProvider, active: config.realtimeModel,
      credential: config.realtimeCredential, backendCredential: config.backends.llm.apiKey,
      providers: listRealtimeProviders().map(provider => provider.key),
      inactive: ['dashscope', 'openai-realtime', 'openai-live', 'google-live'].map(key => providerRuntimeConfiguration(key).credential),
    }));
  `
  const env = { ...process.env,
    QWAUDIO_CONFIG_DIR: join(root,'config'), QWAUDIO_DATA_DIR: join(root,'data'),
    QWAUDIO_STATE_DIR: join(root,'state'), QWAUDIO_CACHE_DIR: join(root,'cache'), QWAUDIO_WORKSPACE: join(root,'workspace'),
    QWEN_AUDIO_REALTIME_PROVIDER: 'stepfun',
    QWEN_AUDIO_REALTIME_API_KEY: 'step-key', QWEN_AUDIO_REALTIME_MODEL: 'stepaudio-3-realtime-preview',
    QWEN_AUDIO_REALTIME_URL: 'wss://frontend.invalid/realtime',
    QWEN_AUDIO_AGENT_LLM_API_KEY: 'backend-key',
    DASHSCOPE_API_KEY: 'dash-key', OPENAI_API_KEY: 'gpt-key', GOOGLE_API_KEY: 'google-key',
  }
  const result = JSON.parse(execFileSync(process.execPath, ['--input-type=module','-e',source], { env, encoding:'utf8' }))
  assert.equal(result.provider, 'stepfun')
  assert.equal(result.active, 'stepaudio-3-realtime-preview')
  assert.equal(result.credential, 'step-key')
  assert.equal(result.backendCredential, 'backend-key')
  assert.deepEqual(result.providers, ['stepfun'])
  assert.deepEqual(result.inactive, ['', '', '', ''])
})
