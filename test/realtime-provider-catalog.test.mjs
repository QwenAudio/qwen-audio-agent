import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DASHSCOPE_AUDIO_31_REALTIME_MODEL,
  DASHSCOPE_AUDIO_31_FLASH_REALTIME_MODEL,
  DASHSCOPE_AUDIO_4_LIVE_MODEL,
  DASHSCOPE_AUDIO_31_LIVE_MODEL,
  DASHSCOPE_REALTIME_MODEL_PROFILES,
  DEFAULT_DASHSCOPE_REALTIME_MODEL,
  DEFAULT_DASHSCOPE_REALTIME_VOICE,
  DEFAULT_DOUBAO_SEEDUPLEX_REALTIME_MODEL,
  resolveDashScopeRealtimeVoiceOverride,
  listDashScopeRealtimeModelProfiles,
  resolveDashScopeRealtimeModelProfile,
  resolveRealtimeFrontendConfiguration,
  resolveRealtimeModelProfile,
} from '../shared/realtime-provider-catalog.mjs'

const OMNI_FLASH_ID = 'qwen3.5-omni-flash-realtime'
const OMNI_38_FLASH_ID = 'qwen3.8-omni-flash-realtime'
const OMNI_PLUS_ID = 'qwen3.5-omni-plus-realtime'
const AUDIO_31_PLUS_ID = 'qwen-audio-3.1-realtime-plus'
const AUDIO_31_FLASH_ID = 'qwen-audio-3.1-realtime-flash'
const AUDIO_PLUS_ID = 'qwen-audio-3.0-realtime-plus'
const AUDIO_FLASH_ID = 'qwen-audio-3.0-realtime-flash'

test('resolves one provider-neutral active realtime profile', () => {
  const env = {
    QWEN_AUDIO_REALTIME_PROVIDER: 'stepfun',
    STEPFUN_API_KEY: 'step-test',
    STEPFUN_REALTIME_URL: 'wss://api.stepfun.com/v1/realtime',
    STEPFUN_REALTIME_MODEL: 'stepaudio-3-realtime-preview',
    STEPFUN_REALTIME_VOICE: 'step-voice',
  }
  const configuration = resolveRealtimeFrontendConfiguration(env)
  assert.equal(configuration.active.provider, 'stepfun')
  assert.equal(configuration.active.model, 'stepaudio-3-realtime-preview')
  assert.equal(configuration.active.voice, 'step-voice')
  assert.equal(configuration.active.endpoint, 'wss://api.stepfun.com/v1/realtime')
  assert.equal(configuration.active.credentialConfigured, true)
  assert.equal(Object.hasOwn(configuration.active, 'credential'), false)
  assert.equal(Object.isFrozen(configuration.active), true)
  assert.equal(configuration.credential, 'step-test')
  assert.notEqual(configuration.active.signature, resolveRealtimeFrontendConfiguration({
    ...env, STEPFUN_REALTIME_URL: 'wss://proxy.example/v1/realtime',
  }).active.signature)
  assert.equal(resolveRealtimeModelProfile(configuration.active.model, 'stepfun').modelCapabilities.functionCalling, true)
  assert.equal(resolveRealtimeModelProfile('stepaudio-future', 'stepfun').family, 'unknown')
})

test('OpenAI Realtime and Google Live resolve independent credentials and models', () => {
  const gpt = resolveRealtimeFrontendConfiguration({
    QWEN_AUDIO_REALTIME_PROVIDER: 'openai',
    OPENAI_API_KEY: 'openai-test',
    GPT_LIVE_REALTIME_URL: 'wss://api.openai.com/v1/realtime?region=test',
  })
  assert.equal(gpt.active.provider, 'openai')
  assert.equal(gpt.active.adapter, 'openai-realtime')
  assert.equal(gpt.active.configured, true)
  assert.equal(gpt.active.model, 'gpt-realtime-2.1')
  assert.equal(gpt.active.endpoint, 'wss://api.openai.com/v1/realtime?region=test')
  assert.equal(resolveRealtimeModelProfile(gpt.active.model, 'openai').family, 'openai-realtime')

  const google = resolveRealtimeFrontendConfiguration({
    QWEN_AUDIO_REALTIME_PROVIDER: 'gemini-live',
    GEMINI_API_KEY: 'google-test',
    GEMINI_LIVE_REALTIME_MODEL: 'gemini-3.8-live',
  })
  assert.equal(google.active.provider, 'google')
  assert.equal(google.active.adapter, 'google-live')
  assert.equal(google.active.configured, true)
  assert.equal(google.credential, 'google-test')
  assert.equal(google.active.model, 'gemini-3.8-live')
  assert.equal(resolveRealtimeModelProfile(google.active.model, 'google').family, 'google-live')
})

test('GPT-Live 1 shares the OpenAI key without borrowing Realtime endpoint or model settings', () => {
  const env = {
    QWEN_AUDIO_REALTIME_PROVIDER: 'openai-live',
    OPENAI_API_KEY: 'openai-key', DASHSCOPE_API_KEY: 'dash-key',
    GPT_LIVE_REALTIME_MODEL: 'gpt-realtime-2.1',
    GPT_LIVE_REALTIME_URL: 'wss://realtime.example/v1/realtime',
  }
  const inherited = resolveRealtimeFrontendConfiguration(env)
  assert.equal(inherited.active.provider, 'openai')
  assert.equal(inherited.active.adapter, 'openai-live')
  assert.equal(inherited.active.model, 'gpt-live-1')
  assert.equal(inherited.active.endpoint, 'wss://api.openai.com/v1/live/sessions')
  assert.equal(inherited.active.modelProfile.family, 'openai-live')
  assert.equal(inherited.active.modelProfile.sessionDefaults.turnDetection, null)
  assert.equal(inherited.credential, 'openai-key')
  assert.equal(inherited.active.configured, true)

  const configured = resolveRealtimeFrontendConfiguration({ ...env, QWEN_AUDIO_REALTIME_API_KEY: 'live-key' })
  assert.equal(configured.credential, 'live-key')
  assert.equal(configured.active.configured, true)
  assert.equal(Object.hasOwn(configured.active, 'credential'), false)
})

test('Doubao Seeduplex resolves aliases, endpoint, model and voice independently', () => {
  const configuration = resolveRealtimeFrontendConfiguration({
    QWEN_AUDIO_REALTIME_PROVIDER: 'doubao',
    DOUBAO_API_KEY: 'doubao-test',
  })

  assert.equal(configuration.active.provider, 'volcengine')
  assert.equal(configuration.active.adapter, 'doubao-seeduplex')
  assert.equal(configuration.active.configured, true)
  assert.equal(configuration.credential, 'doubao-test')
  assert.equal(configuration.active.model, DEFAULT_DOUBAO_SEEDUPLEX_REALTIME_MODEL)
  assert.equal(configuration.active.voice, '')
  assert.equal(configuration.active.modelProfile.sessionDefaults.voice, 'zh_female_vv_jupiter_bigtts')
  assert.equal(resolveRealtimeModelProfile(
    configuration.active.model,
    'volcengine',
  ).family, 'doubao-seeduplex')
  assert.equal(
    resolveRealtimeModelProfile('1.2.6.2', 'volcengine').family,
    'unknown',
  )
})

test('Seed Realtime shares the Volcengine key but not legacy Seeduplex endpoint and voice fields', () => {
  const env = {
    QWEN_AUDIO_REALTIME_PROVIDER: 'volcengine',
    QWEN_AUDIO_REALTIME_MODEL: '1.3.0.0',
    DOUBAO_API_KEY: 'doubao-test',
    DOUBAO_SEEDUPLEX_REALTIME_URL: 'wss://legacy.example/duplex',
    DOUBAO_SEEDUPLEX_REALTIME_VOICE: 'legacy-voice',
  }
  const { active, credential } = resolveRealtimeFrontendConfiguration(env)
  assert.equal(active.adapter, 'doubao-seed-realtime')
  assert.equal(active.endpoint, 'wss://openspeech.bytedance.com/api/v3/realtime')
  assert.equal(active.voice, '')
  assert.equal(credential, 'doubao-test')
  const custom = resolveRealtimeFrontendConfiguration({
    ...env, QWEN_AUDIO_REALTIME_URL: 'wss://router.example/realtime', QWEN_AUDIO_REALTIME_VOICE: 'seed-voice',
  })
  assert.equal(custom.active.endpoint, 'wss://router.example/realtime')
  assert.equal(custom.active.voice, 'seed-voice')
})

const omniModelCapabilities = {
  textInput: true,
  audioInput: true,
  imageInput: true,
  videoInput: true,
  textOutput: true,
  audioOutput: true,
  functionCalling: true,
}

const omniTransportCapabilities = {
  textInput: true,
  audioInput: true,
  imageInput: false,
  imageBufferInput: true,
}

const omniSessionDefaults = {
  voice: 'Ethan',
  turnDetection: { type: 'semantic_vad' },
}

const legacySessionDefaults = {
  voice: 'longanqian',
  turnDetection: { type: 'smart_turn' },
}

test('lists the exact DashScope realtime model catalog in product order', () => {
  assert.deepEqual(listDashScopeRealtimeModelProfiles(), [
    {
      id: OMNI_38_FLASH_ID,
      api: 'omni-v2',
      sessionConstraints: { workspaceEndpoint: true },
      label: 'Qwen3.8 Omni Flash Realtime',
      family: 'omni',
      sessionDefaults: { voice: 'Tina', turnDetection: { type: 'semantic_vad' } },
      modelCapabilities: omniModelCapabilities,
      transportCapabilities: omniTransportCapabilities,
    },
    {
      id: OMNI_FLASH_ID,
      api: 'omni',
      sessionConstraints: { unsupportedVoices: ['Cherry'] },
      label: 'Qwen3.5 Omni Flash Realtime',
      family: 'omni',
      sessionDefaults: omniSessionDefaults,
      modelCapabilities: omniModelCapabilities,
      transportCapabilities: omniTransportCapabilities,
    },
    {
      id: OMNI_PLUS_ID,
      api: 'omni',
      sessionConstraints: { unsupportedVoices: ['Cherry'] },
      label: 'Qwen3.5 Omni Plus Realtime',
      family: 'omni',
      sessionDefaults: omniSessionDefaults,
      modelCapabilities: omniModelCapabilities,
      transportCapabilities: omniTransportCapabilities,
    },
    {
      id: DASHSCOPE_AUDIO_4_LIVE_MODEL,
      api: 'live',
      sessionConstraints: { workspaceEndpoint: true },
      label: 'Qwen Audio 4 Live',
      family: 'dashscope-live',
      sessionDefaults: { voice: 'zhixia', turnDetection: { type: 'duplex' } },
      modelCapabilities: {
        textInput: true, audioInput: true, imageInput: false, videoInput: false,
        textOutput: true, audioOutput: true, functionCalling: false,
      },
      transportCapabilities: {
        textInput: true, audioInput: true, imageInput: false, imageBufferInput: false,
      },
    },
    {
      id: DASHSCOPE_AUDIO_31_LIVE_MODEL,
      api: 'live',
      sessionConstraints: { workspaceEndpoint: true },
      label: 'Qwen Audio 3.1 Live',
      family: 'dashscope-live',
      sessionDefaults: { voice: 'yunshu', turnDetection: { type: 'duplex' } },
      modelCapabilities: {
        textInput: true, audioInput: true, imageInput: false, videoInput: false,
        textOutput: true, audioOutput: true, functionCalling: false,
      },
      transportCapabilities: {
        textInput: true, audioInput: true, imageInput: false, imageBufferInput: false,
      },
    },
    {
      id: AUDIO_31_PLUS_ID,
      api: 'audio',
      sessionConstraints: {},
      label: 'Qwen Audio 3.1 Realtime Plus',
      family: 'audio',
      sessionDefaults: {
        voice: 'longanqian_v3.1',
        turnDetection: { type: 'smart_turn_v2' },
      },
      modelCapabilities: {
        textInput: true,
        audioInput: true,
        imageInput: false,
        videoInput: false,
        textOutput: true,
        audioOutput: true,
        functionCalling: true,
      },
      transportCapabilities: {
        textInput: true,
        audioInput: true,
        imageInput: false,
        imageBufferInput: false,
      },
    },
    {
      id: AUDIO_31_FLASH_ID,
      api: 'audio',
      sessionConstraints: {},
      label: 'Qwen Audio 3.1 Realtime Flash',
      family: 'audio',
      sessionDefaults: {
        voice: 'longanqian_v3.1',
        turnDetection: { type: 'smart_turn_v2' },
      },
      modelCapabilities: {
        textInput: true,
        audioInput: true,
        imageInput: false,
        videoInput: false,
        textOutput: true,
        audioOutput: true,
        functionCalling: true,
      },
      transportCapabilities: {
        textInput: true,
        audioInput: true,
        imageInput: false,
        imageBufferInput: false,
      },
    },
    {
      id: AUDIO_PLUS_ID,
      api: 'audio',
      sessionConstraints: {},
      label: 'Qwen Audio 3.0 Realtime Plus',
      family: 'audio',
      sessionDefaults: legacySessionDefaults,
      modelCapabilities: {
        textInput: true,
        audioInput: true,
        imageInput: false,
        videoInput: false,
        textOutput: true,
        audioOutput: true,
        functionCalling: true,
      },
      transportCapabilities: {
        textInput: true,
        audioInput: true,
        imageInput: false,
        imageBufferInput: false,
      },
    },
    {
      id: AUDIO_FLASH_ID,
      api: 'audio',
      sessionConstraints: {},
      label: 'Qwen Audio 3.0 Realtime Flash',
      family: 'audio',
      sessionDefaults: legacySessionDefaults,
      modelCapabilities: {
        textInput: true,
        audioInput: true,
        imageInput: false,
        videoInput: false,
        textOutput: true,
        audioOutput: true,
        functionCalling: true,
      },
      transportCapabilities: {
        textInput: true,
        audioInput: true,
        imageInput: false,
        imageBufferInput: false,
      },
    },
  ].map(profile => ({ ...profile, adapter: profile.api === 'live' ? 'dashscope-live' : 'dashscope', endpoint: null })))
})

test('resolves Omni and Audio Flash and Plus profiles by exact model id', () => {
  for (const modelId of [
    OMNI_38_FLASH_ID,
    OMNI_FLASH_ID,
    OMNI_PLUS_ID,
    DASHSCOPE_AUDIO_4_LIVE_MODEL,
    DASHSCOPE_AUDIO_31_LIVE_MODEL,
    AUDIO_31_PLUS_ID,
    AUDIO_31_FLASH_ID,
    AUDIO_PLUS_ID,
    AUDIO_FLASH_ID,
  ]) {
    assert.equal(resolveDashScopeRealtimeModelProfile(modelId).id, modelId)
  }
  assert.equal(
    resolveDashScopeRealtimeModelProfile(OMNI_PLUS_ID).modelCapabilities.videoInput,
    true,
  )
  assert.equal(
    resolveDashScopeRealtimeModelProfile(OMNI_PLUS_ID)
      .transportCapabilities.imageBufferInput,
    true,
  )
})

test('defaults to Audio 3.1 while preserving explicitly selected Audio 3.0 profiles', () => {
  assert.equal(DEFAULT_DASHSCOPE_REALTIME_MODEL, AUDIO_31_PLUS_ID)
  assert.equal(DEFAULT_DASHSCOPE_REALTIME_VOICE, 'longanqian_v3.1')
  assert.equal(
    resolveDashScopeRealtimeModelProfile().id,
    DEFAULT_DASHSCOPE_REALTIME_MODEL,
  )
  assert.equal(resolveDashScopeRealtimeModelProfile().sessionDefaults.voice, DEFAULT_DASHSCOPE_REALTIME_VOICE)
  for (const modelId of [AUDIO_PLUS_ID, AUDIO_FLASH_ID]) {
    assert.deepEqual(resolveDashScopeRealtimeModelProfile(modelId).sessionDefaults, legacySessionDefaults)
  }
})

test('Audio 3.1 has its own session defaults and retains Audio capabilities', () => {
  assert.equal(DASHSCOPE_AUDIO_31_REALTIME_MODEL, AUDIO_31_PLUS_ID)
  assert.equal(DASHSCOPE_AUDIO_31_FLASH_REALTIME_MODEL, AUDIO_31_FLASH_ID)
  const legacy = resolveDashScopeRealtimeModelProfile(AUDIO_PLUS_ID)
  for (const id of [AUDIO_31_PLUS_ID, AUDIO_31_FLASH_ID]) {
    const profile = resolveRealtimeModelProfile(id, 'dashscope')
    assert.equal(profile.family, 'audio')
    assert.equal(profile.sessionDefaults.voice, 'longanqian_v3.1')
    assert.deepEqual(profile.sessionDefaults.turnDetection, { type: 'smart_turn_v2' })
    assert.deepEqual(profile.modelCapabilities, legacy.modelCapabilities)
    assert.deepEqual(profile.transportCapabilities, legacy.transportCapabilities)
  }
})

test('Omni 3.8 resolves a workspace endpoint and a unified voice override', () => {
  const endpoint = 'wss://workspace.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime'
  const configuration = resolveRealtimeFrontendConfiguration({
    QWEN_AUDIO_REALTIME_PROVIDER: 'dashscope',
    QWEN_AUDIO_REALTIME_MODEL: OMNI_38_FLASH_ID,
    QWEN_AUDIO_REALTIME_BASE_URL: endpoint,
    DASHSCOPE_API_KEY: 'workspace-key',
    QWEN_AUDIO_REALTIME_VOICE: 'workspace-voice',
  })
  assert.equal(configuration.active.model, OMNI_38_FLASH_ID)
  assert.equal(configuration.active.endpoint, endpoint)
  assert.equal(configuration.active.voice, 'workspace-voice')
  assert.equal(resolveRealtimeModelProfile(configuration.active.model, 'dashscope').sessionDefaults.voice, 'Tina')
  assert.equal(configuration.active.credentialConfigured, true)
  assert.equal(configuration.credential, 'workspace-key')
})

test('selects only the explicit voice override for the active model family', () => {
  const env = {
    QWEN_AUDIO_REALTIME_VOICE: 'custom-voice',
    QWEN_OMNI_REALTIME_VOICE: 'custom-voice',
  }

  assert.equal(resolveDashScopeRealtimeVoiceOverride(AUDIO_PLUS_ID, env), 'custom-voice')
  assert.equal(resolveDashScopeRealtimeVoiceOverride(AUDIO_31_PLUS_ID, env), 'custom-voice')
  assert.equal(resolveDashScopeRealtimeVoiceOverride(AUDIO_31_FLASH_ID, env), 'custom-voice')
  assert.equal(resolveDashScopeRealtimeVoiceOverride(AUDIO_FLASH_ID, env), 'custom-voice')
  assert.equal(resolveDashScopeRealtimeVoiceOverride(OMNI_PLUS_ID, env), 'custom-voice')
  assert.equal(resolveDashScopeRealtimeVoiceOverride(OMNI_FLASH_ID, env), 'custom-voice')
  assert.equal(resolveDashScopeRealtimeVoiceOverride(OMNI_38_FLASH_ID, env), 'custom-voice')
  assert.equal(resolveDashScopeRealtimeVoiceOverride(AUDIO_PLUS_ID, {}), '')
  assert.equal(resolveDashScopeRealtimeVoiceOverride(AUDIO_31_PLUS_ID, {}), '')
  assert.equal(resolveDashScopeRealtimeVoiceOverride(AUDIO_31_FLASH_ID, {}), '')
  assert.equal(resolveDashScopeRealtimeVoiceOverride(OMNI_PLUS_ID, {}), '')
  assert.equal(resolveDashScopeRealtimeVoiceOverride('future-model', env), '')
})

test('exposes immutable catalog profiles and nested capabilities', () => {
  assert.equal(Object.isFrozen(DASHSCOPE_REALTIME_MODEL_PROFILES), true)
  for (const profile of DASHSCOPE_REALTIME_MODEL_PROFILES) {
    assert.equal(Object.isFrozen(profile), true)
    assert.equal(Object.isFrozen(profile.sessionDefaults), true)
    assert.equal(Object.isFrozen(profile.sessionDefaults.turnDetection), true)
    assert.equal(Object.isFrozen(profile.modelCapabilities), true)
    assert.equal(Object.isFrozen(profile.transportCapabilities), true)
  }
  assert.throws(() => {
    listDashScopeRealtimeModelProfiles()[0].modelCapabilities.videoInput = false
  }, TypeError)
})

test('fails closed for unknown model ids without name-based capability inference', () => {
  const profile = resolveDashScopeRealtimeModelProfile(
    'qwen3.5-omni-plus-realtime-future',
  )

  assert.equal(profile.id, 'qwen3.5-omni-plus-realtime-future')
  assert.equal(profile.family, 'unknown')
  assert.deepEqual(profile.sessionDefaults, {
    voice: null,
    turnDetection: null,
  })
  assert.deepEqual(profile.modelCapabilities, {
    textInput: false,
    audioInput: false,
    imageInput: false,
    videoInput: false,
    textOutput: false,
    audioOutput: false,
    functionCalling: false,
  })
  assert.deepEqual(profile.transportCapabilities, {
    textInput: false,
    audioInput: false,
    imageInput: false,
    imageBufferInput: false,
  })
  assert.equal(Object.isFrozen(profile.modelCapabilities), true)
  assert.equal(Object.isFrozen(profile.transportCapabilities), true)
  assert.notEqual(
    profile.modelCapabilities,
    resolveDashScopeRealtimeModelProfile(AUDIO_PLUS_ID).modelCapabilities,
  )
  assert.notEqual(
    profile.transportCapabilities,
    resolveDashScopeRealtimeModelProfile(AUDIO_PLUS_ID).transportCapabilities,
  )
})
