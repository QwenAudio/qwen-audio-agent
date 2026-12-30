import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import test from 'node:test'
import {
  REALTIME_PROVIDERS, mergeRealtimeEnvironment, mergeRealtimeSettings,
  realtimeRuntimeEnvironment, realtimeSettingsFromEnvironment,
} from '../shared/realtime-provider-definitions.mjs'
import { resolveRealtimeFrontendConfiguration } from '../shared/realtime-provider-catalog.mjs'
import { showConfig, updateRealtimeModelConfig } from '../cli/src/config-command.mjs'

const services = [
  { provider: 'google', aliases: ['google-live', 'gemini-live', 'googlelive'], model: 'gemini-3.8-live', adapter: 'google-live', prefix: 'GOOGLE_LIVE_REALTIME', key: 'GOOGLE_API_KEY' },
  { provider: 'volcengine', aliases: ['doubao-seeduplex', 'doubao', 'seeduplex'], model: '1.2.6.1', adapter: 'doubao-seeduplex', prefix: 'DOUBAO_SEEDUPLEX_REALTIME', key: 'DOUBAO_API_KEY' },
]

for (const service of services) {
  for (const alias of service.aliases) {
    test(`${alias} normalizes to ${service.provider} without changing the connection`, () => {
      const saved = {
        QWEN_AUDIO_REALTIME_PROVIDER: alias,
        [service.key]: 'saved-service-key',
        [service.prefix + '_MODEL']: service.model,
        [service.prefix + '_URL']: 'wss://custom.example/voice',
        [service.prefix + '_VOICE']: 'saved-voice',
      }
      const before = resolveRealtimeFrontendConfiguration(saved)
      assert.equal(before.active.provider, service.provider)
      assert.equal(before.active.adapter, service.adapter)
      assert.equal(before.active.model, service.model)
      assert.equal(before.active.endpoint, 'wss://custom.example/voice')
      assert.equal(before.active.voice, 'saved-voice')
      assert.equal(before.credential, 'saved-service-key')
      assert.deepEqual(resolveRealtimeFrontendConfiguration(mergeRealtimeEnvironment(saved, {
        QWEN_AUDIO_REALTIME_PROVIDER: service.provider,
      })), before)
      const settings = realtimeSettingsFromEnvironment(saved)
      assert.deepEqual(mergeRealtimeSettings(settings, { realtimeProvider: alias }), settings)
      const canonical = realtimeRuntimeEnvironment(settings)
      assert.equal(canonical.QWEN_AUDIO_REALTIME_PROVIDER, service.provider)
      assert.deepEqual(resolveRealtimeFrontendConfiguration(canonical), before)
    })

    test(`CLI saves ${alias} as ${service.provider} while preserving protocol settings`, t => {
      const root = mkdtempSync(join(tmpdir(), 'qwaudio-service-selection-'))
      t.after(() => rmSync(root, { recursive: true, force: true }))
      const configPath = join(root, 'config.env')
      const saved = {
        QWEN_AUDIO_REALTIME_PROVIDER: alias,
        QWEN_AUDIO_REALTIME_API_KEY: 'saved-key',
        QWEN_AUDIO_REALTIME_URL: 'wss://custom.example/voice',
        QWEN_AUDIO_REALTIME_VOICE: 'saved-voice',
        BACKEND_CUSTOM_SETTING: 'untouched',
      }
      writeFileSync(configPath, Object.entries(saved).map(([key, value]) => `${key}=${value}`).join('\n') + '\n')
      updateRealtimeModelConfig(configPath, service.model)
      const after = parseEnv(readFileSync(configPath, 'utf8'))
      assert.equal(after.QWEN_AUDIO_REALTIME_PROVIDER, service.provider)
      assert.equal(after.QWEN_AUDIO_REALTIME_MODEL, service.model)
      assert.equal(after.QWEN_AUDIO_REALTIME_API_KEY, saved.QWEN_AUDIO_REALTIME_API_KEY)
      assert.equal(after.QWEN_AUDIO_REALTIME_URL, saved.QWEN_AUDIO_REALTIME_URL)
      assert.equal(after.QWEN_AUDIO_REALTIME_VOICE, saved.QWEN_AUDIO_REALTIME_VOICE)
      assert.equal(after.BACKEND_CUSTOM_SETTING, 'untouched')
      assert.equal(resolveRealtimeFrontendConfiguration(after).active.adapter, service.adapter)
      assert.match(showConfig({ configPath }), new RegExp(`Realtime 前台：${service.provider}\\n`))
    })
  }
}

test('each service declares connection requirements and editable settings', () => {
  const expected = {
    dashscope: ['realtimeApiKey', ['model', 'credential', 'endpoint', 'voice']],
    stepfun: ['realtimeApiKey', ['model', 'credential', 'endpoint', 'voice']],
    openai: ['realtimeApiKey', ['model', 'credential', 'endpoint', 'voice']],
    google: ['realtimeApiKey', ['model', 'credential', 'endpoint', 'voice']],
    volcengine: ['realtimeApiKey', ['model', 'credential', 'endpoint', 'voice']],
    'speech-to-speech': ['realtimeUrl', ['credential', 'endpoint']],
    modelbest: ['realtimeUrl', ['model', 'credential', 'endpoint']],
  }
  assert.deepEqual(REALTIME_PROVIDERS.map(provider => provider.key), Object.keys(expected))
  for (const service of REALTIME_PROVIDERS) {
    const [requiredField, fields] = expected[service.key]
    assert.equal(service.requiredConfiguration.field, requiredField)
    assert.deepEqual(service.settings.map(field => field.slot), fields)
    const configuration = resolveRealtimeFrontendConfiguration({
      QWEN_AUDIO_REALTIME_PROVIDER: service.key, QWEN_AUDIO_REALTIME_API_KEY: '',
    })
    assert.equal(configuration.active.configured, requiredField === 'realtimeUrl')
    if (requiredField === 'realtimeUrl') {
      assert.equal(configuration.active.model, service.key === 'modelbest' ? 'openbmb/MiniCPM-o-4_5' : null)
      assert.equal(configuration.active.voice, '')
      assert.equal(service.settings.find(field => field.slot === 'credential').placeholder, '可选，用于 Bearer 认证')
    }
  }
})
