import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BUILTIN_REALTIME_MODEL_CATALOGS,
  DASHSCOPE_AUDIO_30_REALTIME_MODEL,
  DASHSCOPE_AUDIO_31_REALTIME_MODEL,
  DASHSCOPE_AUDIO_31_FLASH_REALTIME_MODEL,
  DASHSCOPE_AUDIO_4_LIVE_MODEL,
  DASHSCOPE_AUDIO_31_LIVE_MODEL,
  DASHSCOPE_AUDIO_FLASH_REALTIME_MODEL,
  DASHSCOPE_OMNI_38_FLASH_REALTIME_MODEL,
  DASHSCOPE_OMNI_FLASH_REALTIME_MODEL,
  DASHSCOPE_OMNI_PLUS_REALTIME_MODEL,
  DASHSCOPE_REALTIME_MODEL_PROFILES,
  DEFAULT_DASHSCOPE_REALTIME_MODEL,
  DEFAULT_DASHSCOPE_REALTIME_VOICE,
  DEFAULT_DOUBAO_SEEDUPLEX_REALTIME_MODEL,
  DEFAULT_DOUBAO_SEEDUPLEX_REALTIME_VOICE,
  DOUBAO_SEED_REALTIME_MODEL,
  DEFAULT_GOOGLE_LIVE_REALTIME_MODEL,
  DEFAULT_OPENAI_REALTIME_MODEL,
  DEFAULT_GPT_LIVE_1_REALTIME_MODEL,
  DEFAULT_STEPFUN_REALTIME_MODEL,
  REALTIME_MODEL_BUILTINS,
  listDashScopeRealtimeModelProfiles,
  realtimeModelCatalog,
  resolveDashScopeRealtimeModelProfile,
  resolveRealtimeModelProfile,
} from '../shared/realtime-model-catalog.mjs'

const audioCapabilities = {
  textInput: true, audioInput: true, imageInput: false, videoInput: false,
  textOutput: true, audioOutput: true, functionCalling: true,
}
const visualCapabilities = { ...audioCapabilities, imageInput: true, videoInput: true }
const audioTransport = { textInput: true, audioInput: true, imageInput: false, imageBufferInput: false }
const visualTransport = { ...audioTransport, imageBufferInput: true }
const adapterEndpoints = {
  'minicpm-o': 'ws://127.0.0.1:8006/v1/realtime?mode=audio',
  'minicpm-o-55': 'wss://api.modelbest.cn/v1/realtime?model=MiniCPM-o-5.5&mode=audio',
  'openai-live': 'wss://api.openai.com/v1/live/sessions',
  'openai-realtime': 'wss://api.openai.com/v1/realtime',
  'doubao-seed-realtime': 'wss://openspeech.bytedance.com/api/v3/realtime',
}

function assertDeepFrozen(value) {
  if (!value || typeof value !== 'object') return
  assert.equal(Object.isFrozen(value), true)
  for (const child of Object.values(value)) assertDeepFrozen(child)
}

test('preserves every built-in ID, label, family, voice, capability and order', () => {
  const expected = [
    ['dashscope', 'QWEN_AUDIO_REALTIME_MODEL', DEFAULT_DASHSCOPE_REALTIME_MODEL, [
      [DASHSCOPE_OMNI_38_FLASH_REALTIME_MODEL, 'Qwen3.8 Omni Flash Realtime', 'omni-v2', 'omni', 'Tina', 'semantic_vad', true],
      [DASHSCOPE_OMNI_FLASH_REALTIME_MODEL, 'Qwen3.5 Omni Flash Realtime', 'omni', 'omni', 'Ethan', 'semantic_vad', true],
      [DASHSCOPE_OMNI_PLUS_REALTIME_MODEL, 'Qwen3.5 Omni Plus Realtime', 'omni', 'omni', 'Ethan', 'semantic_vad', true],
      [DASHSCOPE_AUDIO_4_LIVE_MODEL, 'Qwen Audio 4 Live', 'live', 'dashscope-live', 'zhixia', 'duplex', false],
      [DASHSCOPE_AUDIO_31_LIVE_MODEL, 'Qwen Audio 3.1 Live', 'live', 'dashscope-live', 'yunshu', 'duplex', false],
      [DASHSCOPE_AUDIO_31_REALTIME_MODEL, 'Qwen Audio 3.1 Realtime Plus', 'audio', 'audio', 'longanqian_v3.1', 'smart_turn_v2', false],
      [DASHSCOPE_AUDIO_31_FLASH_REALTIME_MODEL, 'Qwen Audio 3.1 Realtime Flash', 'audio', 'audio', 'longanqian_v3.1', 'smart_turn_v2', false],
      [DASHSCOPE_AUDIO_30_REALTIME_MODEL, 'Qwen Audio 3.0 Realtime Plus', 'audio', 'audio', 'longanqian', 'smart_turn', false],
      [DASHSCOPE_AUDIO_FLASH_REALTIME_MODEL, 'Qwen Audio 3.0 Realtime Flash', 'audio', 'audio', 'longanqian', 'smart_turn', false],
    ]],
    ['stepfun', 'QWEN_AUDIO_REALTIME_MODEL', DEFAULT_STEPFUN_REALTIME_MODEL, [
      [DEFAULT_STEPFUN_REALTIME_MODEL, 'StepAudio 3 Realtime Preview', 'stepfun', 'stepaudio', null, 'server_vad', false],
    ]],
    ['openai', 'QWEN_AUDIO_REALTIME_MODEL', DEFAULT_OPENAI_REALTIME_MODEL, [
      [DEFAULT_OPENAI_REALTIME_MODEL, 'GPT Realtime 2.1', 'realtime', 'openai-realtime', null, 'server_vad', false],
      [DEFAULT_GPT_LIVE_1_REALTIME_MODEL, 'GPT-Live 1', 'live', 'openai-live', null, null, false],
    ]],
    ['google', 'QWEN_AUDIO_REALTIME_MODEL', DEFAULT_GOOGLE_LIVE_REALTIME_MODEL, [
      [DEFAULT_GOOGLE_LIVE_REALTIME_MODEL, 'Gemini 3.8 Live', 'google-live', 'google-live', null, 'server_vad', true],
      ['gemini-4-live', 'Gemini 4 Live', 'google-live', 'google-live', null, 'server_vad', true],
      ['gemini-3.1-flash-live-preview', 'Gemini 3.1 Flash Live Preview', 'google-live', 'google-live', null, 'server_vad', true],
      ['gemini-2.5-flash-native-audio-preview-12-2025', 'Gemini 2.5 Flash Native Audio Preview 12-2025', 'google-live', 'google-live', null, 'server_vad', true],
    ]],
    ['volcengine', 'QWEN_AUDIO_REALTIME_MODEL', DEFAULT_DOUBAO_SEEDUPLEX_REALTIME_MODEL, [
      [DEFAULT_DOUBAO_SEEDUPLEX_REALTIME_MODEL, 'Doubao Seeduplex 3.0 Realtime', 'doubao-seeduplex', 'doubao-seeduplex', DEFAULT_DOUBAO_SEEDUPLEX_REALTIME_VOICE, 'server_vad', false],
      [DOUBAO_SEED_REALTIME_MODEL, 'Doubao Seed Realtime 1.0', 'doubao-seed-realtime', 'doubao-seed-realtime', DEFAULT_DOUBAO_SEEDUPLEX_REALTIME_VOICE, null, false, false],
    ]],
    ['modelbest', 'QWEN_AUDIO_REALTIME_MODEL', 'openbmb/MiniCPM-o-4_5', [
      ['openbmb/MiniCPM-o-4_5', 'MiniCPM-o 4.5', 'minicpm-o', 'minicpm-o', null, null, true, false],
      ['MiniCPM-o-5.5', 'MiniCPM-o 5.5', 'minicpm-o-55', 'minicpm-o-55', null, null, false, false],
    ]],
  ]
  assert.equal(DEFAULT_DASHSCOPE_REALTIME_MODEL, 'qwen-audio-3.1-realtime-plus')
  assert.equal(DEFAULT_DASHSCOPE_REALTIME_VOICE, 'longanqian_v3.1')
  assert.deepEqual(Object.keys(BUILTIN_REALTIME_MODEL_CATALOGS), expected.map(([provider]) => provider))
  for (const [provider, environment, defaultModel, models] of expected) {
    const catalog = realtimeModelCatalog(provider)
    assert.equal(catalog.environment, environment)
    assert.equal(catalog.defaultModel, defaultModel)
    assert.deepEqual(catalog.profiles.map(profile => profile.id), models.map(([id]) => id))
    for (const [id, label, api, family, voice, vad, visual, textInput = true] of models) {
      const profile = resolveRealtimeModelProfile(id, provider)
      const adapter = ['openai', 'google', 'volcengine', 'modelbest'].includes(provider) || api === 'live' ? family : provider
      assert.deepEqual(profile, {
        id, label, api, family, adapter,
        endpoint: adapterEndpoints[adapter] ?? null,
        sessionDefaults: { voice, turnDetection: vad ? { type: vad } : null },
        modelCapabilities: {
          ...(visual ? visualCapabilities : audioCapabilities), textInput, functionCalling: !['live', 'minicpm-o'].includes(api),
        },
        transportCapabilities: { ...(visual ? visualTransport : audioTransport), textInput },
        sessionConstraints: api === 'omni' ? { unsupportedVoices: ['Cherry'] }
          : api === 'omni-v2' || family === 'dashscope-live' ? { workspaceEndpoint: true }
            : api === 'minicpm-o-55' ? { requiresApiKey: true, isolateCredentials: true } : {},
      })
    }
  }
  assert.equal(listDashScopeRealtimeModelProfiles(), DASHSCOPE_REALTIME_MODEL_PROFILES)
  assert.equal(resolveDashScopeRealtimeModelProfile(), resolveRealtimeModelProfile(undefined))
  assert.equal(resolveDashScopeRealtimeModelProfile('   ').id, DEFAULT_DASHSCOPE_REALTIME_MODEL)
  assert.equal(resolveRealtimeModelProfile('   ').family, 'unknown')
})

test('Audio 3.1 turn detection does not mutate the shared API preset or other models', () => {
  const profile = resolveDashScopeRealtimeModelProfile(DASHSCOPE_AUDIO_31_REALTIME_MODEL)
  const preset = REALTIME_MODEL_BUILTINS.dashscope.apis.audio
  assert.equal(profile.api, 'audio')
  assert.deepEqual(profile.sessionDefaults.turnDetection, { type: 'smart_turn_v2' })
  assert.notEqual(profile.sessionDefaults.turnDetection, preset.turnDetection)
  assert.equal(Object.isFrozen(profile.sessionDefaults.turnDetection), true)
  assert.deepEqual(preset.turnDetection, { type: 'smart_turn' })
  for (const id of [DASHSCOPE_AUDIO_30_REALTIME_MODEL, DASHSCOPE_AUDIO_FLASH_REALTIME_MODEL]) {
    assert.deepEqual(resolveDashScopeRealtimeModelProfile(id).sessionDefaults.turnDetection, { type: 'smart_turn' })
  }
})

test('3.1 Flash and Plus share the fixed Audio API parameters', () => {
  const flash = resolveDashScopeRealtimeModelProfile(DASHSCOPE_AUDIO_31_FLASH_REALTIME_MODEL)
  const plus = resolveDashScopeRealtimeModelProfile(DASHSCOPE_AUDIO_31_REALTIME_MODEL)
  assert.deepEqual(flash, { ...plus, id: DASHSCOPE_AUDIO_31_FLASH_REALTIME_MODEL, label: 'Qwen Audio 3.1 Realtime Flash' })
})

test('provider declarations and catalogs are immutable and consistent', () => {
  for (const value of [BUILTIN_REALTIME_MODEL_CATALOGS, REALTIME_MODEL_BUILTINS]) {
    assertDeepFrozen(value)
  }
  for (const [provider, definition] of Object.entries(REALTIME_MODEL_BUILTINS)) {
    const catalog = realtimeModelCatalog(provider)
    assert.ok(Object.hasOwn(definition.models, definition.defaultModel))
    for (const [id, model] of Object.entries(definition.models)) {
      assert.ok(id.trim())
      assert.ok(model.label)
      const preset = definition.apis[model.api]
      assert.ok(preset, 'every model selects an implemented provider API')
      assert.ok(model.voice === null || typeof model.voice === 'string')
      const profile = resolveRealtimeModelProfile(id, provider)
      assert.ok(catalog.profiles.includes(profile))
      assert.equal(profile.modelCapabilities, preset.defaultModelCapabilities)
      assert.equal(profile.transportCapabilities, preset.transportCapabilities)
      assert.equal(profile.sessionConstraints, preset.sessionConstraints)
      assert.equal(profile.sessionDefaults.turnDetection?.type, model.turnDetection || preset.turnDetection?.type)
    }
  }
  const catalog = realtimeModelCatalog()
  assert.throws(() => catalog.profiles.push({}), TypeError)
  assert.throws(() => { catalog.profiles[0].sessionDefaults.voice = 'changed' }, TypeError)
  assert.throws(() => { catalog.profiles[0].modelCapabilities.imageInput = false }, TypeError)
  assert.throws(() => { REALTIME_MODEL_BUILTINS.dashscope.models[DASHSCOPE_AUDIO_31_FLASH_REALTIME_MODEL].turnDetection = 'smart_turn' }, TypeError)
  assert.throws(() => { REALTIME_MODEL_BUILTINS.dashscope.apis.omni.sessionConstraints.unsupportedVoices.push('new') }, TypeError)
})

test('unknown models remain display-only without name-based API inference', () => {
  for (const provider of ['dashscope', 'stepfun', 'openai', 'google', 'volcengine', 'modelbest', 'no-provider']) {
    const profile = resolveRealtimeModelProfile('qwen3.8-omni-future', provider)
    assert.equal(profile.id, 'qwen3.8-omni-future')
    assert.equal(profile.label, profile.id)
    assert.equal(profile.api, null)
    assert.equal(profile.adapter, null)
    assert.equal(profile.endpoint, null)
    assert.equal(profile.family, 'unknown')
    assert.equal(profile.sessionDefaults.voice, null)
    assert.equal(profile.sessionDefaults.turnDetection, null)
    assert.equal(Object.values(profile.modelCapabilities).every(value => value === false), true)
    assert.equal(Object.values(profile.transportCapabilities).every(value => value === false), true)
    assert.deepEqual(profile.sessionConstraints, {})
    assertDeepFrozen(profile)
  }
  for (const provider of ['speech-to-speech', 'minicpm-o', '__proto__', 'constructor', 'toString']) {
    assert.equal(realtimeModelCatalog(provider), null)
  }
})

test('shared catalog only aggregates provider-owned model declarations', async () => {
  const modules = [
    ['dashscope', 'dashscopeModels'],
    ['stepfun', 'stepfunModels'],
    ['openai', 'openaiModels'],
    ['google', 'googleLiveModels'],
    ['volcengine', 'volcengineModels'],
    ['modelbest', 'modelbestModels'],
  ]
  for (const [provider, exportName] of modules) {
    const owned = await import('../shared/realtime-models/' + provider + '.mjs')
    assert.equal(REALTIME_MODEL_BUILTINS[provider], owned[exportName])
  }
  const publicApi = await import('../shared/realtime-model-catalog.mjs')
  assert.equal(Object.hasOwn(publicApi, 'createRealtimeModelCatalogs'), false)
})

test('Live and Realtime models retain separate APIs and turn-detection semantics', () => {
  const live = resolveRealtimeModelProfile('gpt-live-1', 'openai')
  const realtime = resolveRealtimeModelProfile(undefined, 'openai')
  assert.equal(live.id, DEFAULT_GPT_LIVE_1_REALTIME_MODEL)
  assert.equal(live.family, 'openai-live')
  assert.equal(live.adapter, 'openai-live')
  assert.equal(live.endpoint, 'wss://api.openai.com/v1/live/sessions')
  assert.equal(live.sessionDefaults.turnDetection, null)
  assert.equal(live.modelCapabilities.functionCalling, false)
  assert.equal(realtime.id, DEFAULT_OPENAI_REALTIME_MODEL)
  assert.equal(realtime.family, 'openai-realtime')
  assert.equal(realtime.adapter, 'openai-realtime')
  assert.equal(realtime.endpoint, 'wss://api.openai.com/v1/realtime')
  assert.deepEqual(realtime.sessionDefaults.turnDetection, { type: 'server_vad' })
  assert.equal(realtime.modelCapabilities.functionCalling, true)
  assert.equal(resolveRealtimeModelProfile(DEFAULT_GOOGLE_LIVE_REALTIME_MODEL, 'google').modelCapabilities.functionCalling, true)
  assert.equal(resolveRealtimeModelProfile('gpt-live-future', 'openai').adapter, null)
})
