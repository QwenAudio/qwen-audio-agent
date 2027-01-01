import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import test from 'node:test'
import {
  DASHSCOPE_AUDIO_31_LIVE_MODEL,
  DASHSCOPE_AUDIO_4_LIVE_MODEL,
  DEFAULT_DASHSCOPE_REALTIME_MODEL,
  assertRealtimeFrontendModel,
  normalizeRealtimeProvider,
  realtimeModelCatalog,
  resolveRealtimeFrontendConfiguration,
} from '../shared/realtime-provider-catalog.mjs'
import {
  REALTIME_PROVIDERS,
  mergeRealtimeEnvironment,
  mergeRealtimeSettings,
  realtimeRuntimeEnvironment,
  realtimeSettingsFromEnvironment,
} from '../shared/realtime-provider-definitions.mjs'
import { showConfig, updateRealtimeModelConfig } from '../cli/src/config-command.mjs'
import { createSettingsStore } from '../desktop/src/settings-store.mjs'
import { realtimeSettingsFields } from '../desktop/src/realtime-settings-form.mjs'

const liveEndpoint = 'wss://workspace-test.cn-beijing.maas.aliyuncs.com/api-ws/v1/live'
const liveEnvironment = {
  QWEN_AUDIO_REALTIME_PROVIDER: 'dashscope',
  QWEN_AUDIO_REALTIME_MODEL: DASHSCOPE_AUDIO_31_LIVE_MODEL,
  QWEN_AUDIO_REALTIME_API_KEY: 'test-only-key',
  QWEN_AUDIO_REALTIME_URL: liveEndpoint,
}

test('Qwen Live is a model of DashScope, not a new public provider or user-configurable adapter', () => {
  const { active } = resolveRealtimeFrontendConfiguration(liveEnvironment)
  assert.equal(active.provider, 'dashscope')
  assert.equal(active.adapter, 'dashscope-live')
  assert.equal(active.model, 'qwen-audio-3.1-live')
  assert.equal(active.modelProfile.api, 'live')
  assert.equal(active.modelProfile.family, 'dashscope-live')
  assert.equal(active.modelProfile.sessionDefaults.voice, 'yunshu')
  assert.deepEqual(active.modelProfile.sessionDefaults.turnDetection, { type: 'duplex' })
  assert.deepEqual(active.modelProfile.sessionConstraints, { workspaceEndpoint: true })
  assert.deepEqual(active.modelProfile.modelCapabilities, {
    textInput: true, audioInput: true, imageInput: false, videoInput: false,
    textOutput: true, audioOutput: true, functionCalling: false,
  })
  assert.deepEqual(active.modelProfile.transportCapabilities, {
    textInput: true, audioInput: true, imageInput: false, imageBufferInput: false,
  })
  assert.equal(active.voice, '', 'the model default is not a saved voice override')
  assert.doesNotThrow(() => assertRealtimeFrontendModel(active))
  assert.throws(() => normalizeRealtimeProvider('dashscope-live'), /不支持/)
  assert.equal(REALTIME_PROVIDERS.filter(provider => provider.key === 'dashscope').length, 1)
  assert.equal(realtimeModelCatalog('dashscope').defaultModel, DEFAULT_DASHSCOPE_REALTIME_MODEL)
})

test('Qwen Live uses the same five explicit connection fields and round-trips without private protocol fields', () => {
  const configuration = resolveRealtimeFrontendConfiguration({
    ...liveEnvironment, QWEN_AUDIO_REALTIME_VOICE: 'chosen-voice',
    QWEN_OMNI_REALTIME_VOICE: 'not-for-live', OPENAI_API_KEY: 'not-dashscope',
  })
  assert.equal(configuration.active.endpoint, liveEndpoint)
  assert.equal(configuration.credential, 'test-only-key')
  assert.equal(configuration.active.voice, 'chosen-voice')
  const serialized = realtimeRuntimeEnvironment(realtimeSettingsFromEnvironment({
    ...liveEnvironment, QWEN_AUDIO_REALTIME_VOICE: 'chosen-voice',
  }))
  assert.deepEqual(Object.keys(serialized).sort(), [
    'QWEN_AUDIO_REALTIME_API_KEY', 'QWEN_AUDIO_REALTIME_MODEL', 'QWEN_AUDIO_REALTIME_PROVIDER',
    'QWEN_AUDIO_REALTIME_URL', 'QWEN_AUDIO_REALTIME_VOICE',
  ])
  assert.deepEqual(resolveRealtimeFrontendConfiguration(serialized), configuration)
  assert.equal(resolveRealtimeFrontendConfiguration({
    ...liveEnvironment, QWEN_OMNI_REALTIME_VOICE: 'not-for-live',
  }).active.voice, '')
})

test('workspace shortcut selects the declared Live API path and respects explicit endpoints', () => {
  const environment = {
    QWEN_AUDIO_REALTIME_PROVIDER: 'dashscope',
    QWEN_AUDIO_REALTIME_MODEL: DASHSCOPE_AUDIO_31_LIVE_MODEL,
    DASHSCOPE_WORKSPACE_ID: 'workspace-test', DASHSCOPE_API_KEY: 'test-only-key',
  }
  assert.equal(resolveRealtimeFrontendConfiguration(environment).active.endpoint, liveEndpoint)
  const live4 = resolveRealtimeFrontendConfiguration({
    ...environment, QWEN_AUDIO_REALTIME_MODEL: DASHSCOPE_AUDIO_4_LIVE_MODEL,
  }).active
  assert.equal(live4.endpoint, liveEndpoint)
  assert.equal(live4.adapter, 'dashscope-live')
  assert.equal(live4.modelProfile.sessionDefaults.voice, 'zhixia')
  assert.equal(resolveRealtimeFrontendConfiguration(environment).credential, 'test-only-key')
  assert.equal(resolveRealtimeFrontendConfiguration({
    ...environment, QWEN_AUDIO_REALTIME_URL: 'wss://router.example/custom/live',
  }).active.endpoint, 'wss://router.example/custom/live')
  assert.equal(resolveRealtimeFrontendConfiguration({
    ...environment, QWEN_AUDIO_REALTIME_MODEL: 'qwen3.8-omni-flash-realtime',
  }).active.endpoint, liveEndpoint.replace('/live', '/realtime'))
  assert.equal(resolveRealtimeFrontendConfiguration({
    ...environment, QWEN_AUDIO_REALTIME_MODEL: DEFAULT_DASHSCOPE_REALTIME_MODEL,
  }).active.endpoint, liveEndpoint.replace('/live', '/realtime'))
})

test('switching DashScope APIs clears the previous voice and routing, while explicit new values win', () => {
  const before = realtimeSettingsFromEnvironment({
    ...liveEnvironment, QWEN_AUDIO_REALTIME_MODEL: 'qwen3.8-omni-flash-realtime',
    QWEN_AUDIO_REALTIME_URL: 'wss://old-router.example/realtime', QWEN_AUDIO_REALTIME_VOICE: 'Tina',
  })
  const selected = mergeRealtimeSettings(before, { realtimeModel: DASHSCOPE_AUDIO_31_LIVE_MODEL })
  assert.equal(selected.realtimeProvider, 'dashscope')
  assert.equal(selected.realtimeApiKey, before.realtimeApiKey)
  assert.notEqual(selected.realtimeUrl, before.realtimeUrl)
  assert.equal(selected.realtimeVoice, '')
  const explicit = mergeRealtimeSettings(before, {
    realtimeModel: DASHSCOPE_AUDIO_31_LIVE_MODEL, realtimeUrl: liveEndpoint, realtimeVoice: 'live-voice',
  })
  assert.equal(explicit.realtimeUrl, liveEndpoint)
  assert.equal(explicit.realtimeVoice, 'live-voice')
  const fromEnvironment = resolveRealtimeFrontendConfiguration(mergeRealtimeEnvironment(
    realtimeRuntimeEnvironment(before), liveEnvironment,
  ))
  assert.equal(fromEnvironment.active.adapter, 'dashscope-live')
  assert.equal(fromEnvironment.active.endpoint, liveEndpoint)
  assert.equal(fromEnvironment.active.voice, '')
  const realtime = mergeRealtimeSettings(explicit, { realtimeModel: DEFAULT_DASHSCOPE_REALTIME_MODEL })
  assert.equal(realtime.realtimeUrl, 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime')
  assert.equal(realtime.realtimeVoice, '')
  assert.equal(realtime.realtimeApiKey, before.realtimeApiKey)
})

test('CLI and desktop list and persist Qwen Live from the shared catalog with unchanged settings fields', t => {
  const directory = mkdtempSync(join(tmpdir(), 'qwaudio-live-config-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const configPath = join(directory, 'config.env')
  writeFileSync(configPath, Object.entries(liveEnvironment).map(([key, value]) => `${key}=${value}`).join('\n'))
  assert.match(showConfig({ configPath }), /qwen-audio-3\.1-live（Qwen Audio 3\.1 Live）/)
  updateRealtimeModelConfig(configPath, DASHSCOPE_AUDIO_31_LIVE_MODEL)
  const settings = realtimeSettingsFromEnvironment(parseEnv(readFileSync(configPath, 'utf8')))
  const store = createSettingsStore({ configDir: directory, clientDir: join(directory, 'desktop'), env: {} })
  assert.equal(store.load().realtimeModel, DASHSCOPE_AUDIO_31_LIVE_MODEL)
  assert.equal(store.load().realtimeUrl, liveEndpoint)
  store.save({ realtimeVoice: 'explicit-live-voice' })
  const persisted = resolveRealtimeFrontendConfiguration(parseEnv(readFileSync(configPath, 'utf8')))
  assert.equal(persisted.active.adapter, 'dashscope-live')
  assert.equal(persisted.active.voice, 'explicit-live-voice')
  assert.equal(persisted.active.endpoint, liveEndpoint)
  const provider = REALTIME_PROVIDERS.find(provider => provider.key === 'dashscope')
  const fields = realtimeSettingsFields(provider, settings)
  assert.deepEqual(fields.map(field => field.key), ['realtimeModel', 'realtimeApiKey', 'realtimeUrl', 'realtimeVoice'])
  assert.equal(fields.at(-1).placeholder, 'yunshu')
})
