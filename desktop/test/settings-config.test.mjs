import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  applySettingsEnvironment,
  mergeSettingsPatch,
  normalizeSettings,
  parseSettings,
  realtimeSettingsConfigured,
  realtimeSettingsConfiguration,
  updateSettingsContent,
} from '../src/settings-config.mjs'
import { DEFAULT_OPENAI_REALTIME_URL, DEFAULT_GPT_LIVE_1_REALTIME_URL } from '../../shared/realtime-provider-definitions.mjs'

const REALTIME_DEFAULTS = {
  wakeShortcut: 'CommandOrControl+Shift+Space',
  micToggleShortcut: 'CommandOrControl+Shift+M',
  wakeWordEnabled: false,
  wakeWord: '你好千问',
  realtimeProvider: 'dashscope',
  realtimeUrl: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',
  realtimeModel: 'qwen-audio-3.1-realtime-plus',
  realtimeVoice: '',
}

const BACKEND_CONNECTION_DEFAULTS = {
  backendOwnership: 'owned',
  backendUrl: '',
  backendCredential: '',
}

const DESKTOP_LANGUAGE_DEFAULT = { language: 'auto' }

test('Google and Volcengine legacy aliases preserve the full connection when saved canonically', () => {
  for (const [canonical, model, aliases] of [
    ['google', 'gemini-3.8-live', ['google-live', 'gemini-live', 'googlelive']],
    ['volcengine', '1.2.6.1', ['doubao-seeduplex', 'doubao', 'seeduplex']],
  ]) {
    for (const alias of aliases) {
      const expected = {
        realtimeProvider: canonical, realtimeModel: model,
        realtimeApiKey: `${canonical}-key`, realtimeUrl: `wss://${canonical}.example/realtime`,
        realtimeVoice: `${canonical}-voice`,
      }
      const content = [
        `QWEN_AUDIO_REALTIME_PROVIDER=${alias}`, `QWEN_AUDIO_REALTIME_MODEL=${model}`,
        `QWEN_AUDIO_REALTIME_API_KEY=${expected.realtimeApiKey}`, `QWEN_AUDIO_REALTIME_URL=${expected.realtimeUrl}`,
        `QWEN_AUDIO_REALTIME_VOICE=${expected.realtimeVoice}`, '',
      ].join('\n')
      const loaded = parseSettings(content)
      const saved = updateSettingsContent(content, { realtimeProvider: canonical })
      for (const settings of [loaded, parseSettings(saved), normalizeSettings({ ...expected, realtimeProvider: alias })]) {
        for (const [key, value] of Object.entries(expected)) assert.equal(settings[key], value, `${alias}: ${key}`)
      }
      assert.match(saved, new RegExp(`^QWEN_AUDIO_REALTIME_PROVIDER=${canonical}$`, 'm'))
      assert.equal(realtimeSettingsConfigured(loaded), true)
    }
  }
})

test('OpenAI legacy provider names preserve their model and connection across loading and saving', () => {
  for (const [alias, model, endpoint] of [
    ['gpt-live', 'gpt-realtime-2.1', DEFAULT_OPENAI_REALTIME_URL],
    ['openai-realtime', 'gpt-realtime-2.1', DEFAULT_OPENAI_REALTIME_URL],
    ['gpt-live-1', 'gpt-live-1', DEFAULT_GPT_LIVE_1_REALTIME_URL],
    ['openai-live', 'gpt-live-1', DEFAULT_GPT_LIVE_1_REALTIME_URL],
  ]) {
    const content = `QWEN_AUDIO_REALTIME_PROVIDER=${alias}\nQWEN_AUDIO_REALTIME_API_KEY=saved-key\n`
    const parsed = parseSettings(content)
    const fromEnvironment = parseSettings('', {
      QWEN_AUDIO_REALTIME_PROVIDER: alias, QWEN_AUDIO_REALTIME_API_KEY: 'saved-key',
    })
    const normalized = normalizeSettings({ realtimeProvider: alias, realtimeApiKey: 'saved-key' })
    const saved = updateSettingsContent(content, { realtimeVoice: 'selected-voice' })
    for (const settings of [parsed, fromEnvironment, normalized, parseSettings(saved)]) {
      assert.equal(settings.realtimeProvider, 'openai', alias)
      assert.equal(settings.realtimeModel, model, alias)
      assert.equal(settings.realtimeUrl, endpoint, alias)
      assert.equal(settings.realtimeApiKey, 'saved-key', alias)
    }
    assert.match(saved, /^QWEN_AUDIO_REALTIME_PROVIDER=openai$/m)
  }
})

test('OpenAI model edits keep the service key but reset endpoint and voice when the API changes', () => {
  const initial = normalizeSettings({
    realtimeProvider: 'openai', realtimeModel: 'gpt-realtime-2.1',
    realtimeApiKey: 'openai-key', realtimeUrl: 'wss://proxy.example/v1/realtime', realtimeVoice: 'marin',
  })
  const live = mergeSettingsPatch(initial, { realtimeModel: 'gpt-live-1' })
  assert.equal(live.realtimeProvider, 'openai')
  assert.equal(live.realtimeApiKey, 'openai-key')
  assert.equal(live.realtimeUrl, DEFAULT_GPT_LIVE_1_REALTIME_URL)
  assert.equal(live.realtimeVoice, '')
  const back = mergeSettingsPatch(live, { realtimeModel: 'gpt-realtime-2.1' })
  assert.equal(back.realtimeApiKey, 'openai-key')
  assert.equal(back.realtimeUrl, DEFAULT_OPENAI_REALTIME_URL)

  const explicit = mergeSettingsPatch(initial, {
    realtimeModel: 'gpt-live-1', realtimeUrl: 'wss://proxy.example/v1/live/sessions', realtimeVoice: 'live-voice',
  })
  assert.equal(explicit.realtimeUrl, 'wss://proxy.example/v1/live/sessions')
  assert.equal(explicit.realtimeVoice, 'live-voice')
  assert.equal(explicit.realtimeApiKey, 'openai-key')

  const content = updateSettingsContent('', initial)
  const saved = parseSettings(updateSettingsContent(content, { realtimeModel: 'gpt-live-1' }))
  assert.equal(saved.realtimeApiKey, 'openai-key')
  assert.equal(saved.realtimeUrl, DEFAULT_GPT_LIVE_1_REALTIME_URL)
  assert.equal(saved.realtimeVoice, '')
  const env = applySettingsEnvironment(initial, {})
  applySettingsEnvironment({ realtimeModel: 'gpt-live-1' }, env)
  assert.equal(env.QWEN_AUDIO_REALTIME_API_KEY, 'openai-key')
  assert.equal(env.QWEN_AUDIO_REALTIME_URL, DEFAULT_GPT_LIVE_1_REALTIME_URL)
  assert.equal(env.QWEN_AUDIO_REALTIME_VOICE, '')
})

test('model overrides from the config file reset another OpenAI API inherited from the environment', () => {
  const parsed = parseSettings('QWEN_AUDIO_REALTIME_MODEL=gpt-live-1\n', {
    QWEN_AUDIO_REALTIME_PROVIDER: 'openai', QWEN_AUDIO_REALTIME_MODEL: 'gpt-realtime-2.1',
    QWEN_AUDIO_REALTIME_API_KEY: 'environment-key', QWEN_AUDIO_REALTIME_URL: DEFAULT_OPENAI_REALTIME_URL,
    QWEN_AUDIO_REALTIME_VOICE: 'marin',
  })
  assert.equal(parsed.realtimeProvider, 'openai')
  assert.equal(parsed.realtimeModel, 'gpt-live-1')
  assert.equal(parsed.realtimeApiKey, 'environment-key')
  assert.equal(parsed.realtimeUrl, DEFAULT_GPT_LIVE_1_REALTIME_URL)
  assert.equal(parsed.realtimeVoice, '')
})

test('round-trips StepFun settings and detects only active provider changes', () => {
  const content = updateSettingsContent('QWEN_AUDIO_REALTIME_API_KEY=keep\n', {
    realtimeProvider: 'stepfun', realtimeApiKey: 'step-test',
    realtimeVoice: 'custom-voice',
  })
  const settings = parseSettings(content)
  assert.equal(settings.realtimeApiKey, 'step-test')
  assert.equal(settings.realtimeVoice, 'custom-voice')
  assert.equal(realtimeSettingsConfigured(settings), true)
  assert.equal(realtimeSettingsConfigured({ ...settings, realtimeApiKey: '' }), false)
  assert.equal(realtimeSettingsConfigured({ ...settings, realtimeUrl: 'https://example.com' }), false)
  const signature = value => realtimeSettingsConfiguration(value).active.signature
  assert.notEqual(signature(settings), signature({ ...settings, realtimeVoice: 'new-voice' }))
  assert.notEqual(signature(settings), signature({ ...settings, realtimeApiKey: 'new-key' }))
  const env = applySettingsEnvironment(settings, {})
  assert.equal(env.QWEN_AUDIO_REALTIME_API_KEY, 'step-test')
  assert.equal(env.QWEN_AUDIO_REALTIME_MODEL, 'stepaudio-3-realtime-preview')
  applySettingsEnvironment({ realtimeApiKey: '' }, env)
  assert.equal(env.QWEN_AUDIO_REALTIME_API_KEY, '')
})

test('reads desktop-owned settings with friendly defaults', () => {
  assert.deepEqual(parseSettings(''), {
    gatewayUrl: 'http://127.0.0.1:3101',
    orbStyle: 'fluid',
    orbSkin: 'fluid',
    autoHideSeconds: 60,
    realtimeApiKey: '',
    ...REALTIME_DEFAULTS,
    agentProtocol: 'none',
    backendModel: '',
    backendVoiceReuse: '',
    backendNativePreferences: '',
    ...BACKEND_CONNECTION_DEFAULTS,
    nodePath: '',
    ...DESKTOP_LANGUAGE_DEFAULT,
  })
})

test('shows effective client settings when user config is empty', () => {
  assert.deepEqual(parseSettings('', {
    QWEN_AUDIO_AGENT_URL: 'http://127.0.0.1:3200',
    QWEN_AUDIO_ORB_STYLE: 'goo',
    QWEN_AUDIO_REALTIME_API_KEY: 'sk-from-env',
  }), {
    gatewayUrl: 'http://127.0.0.1:3200',
    orbStyle: 'goo',
    orbSkin: 'goo',
    autoHideSeconds: 60,
    realtimeApiKey: 'sk-from-env',
    ...REALTIME_DEFAULTS,
    agentProtocol: 'none',
    backendModel: '',
    backendVoiceReuse: '',
    backendNativePreferences: '',
    ...BACKEND_CONNECTION_DEFAULTS,
    nodePath: '',
    ...DESKTOP_LANGUAGE_DEFAULT,
  })
})

test('keeps profile defaults out of persisted desktop voice overrides', () => {
  const settings = parseSettings(
    'QWEN_AUDIO_REALTIME_MODEL=qwen3.5-omni-plus-realtime\n',
  )

  assert.equal(settings.realtimeModel, 'qwen3.5-omni-plus-realtime')
  assert.equal(settings.realtimeVoice, '')
  assert.equal(
    normalizeSettings({
      realtimeModel: 'qwen3.5-omni-flash-realtime',
    }).realtimeVoice,
    '',
  )
})

test('Audio 3.1 settings round-trip without persisting the default voice', () => {
  const content = updateSettingsContent('', {
    realtimeModel: 'qwen-audio-3.1-realtime-plus',
    realtimeApiKey: 'audio-31-test-key',
  })
  const settings = parseSettings(content)
  assert.equal(settings.realtimeModel, 'qwen-audio-3.1-realtime-plus')
  assert.equal(settings.realtimeVoice, '')
  assert.match(content, /^QWEN_AUDIO_REALTIME_VOICE=$/m)
  assert.doesNotMatch(content, /longanqian_v3\.1/)
  assert.equal(realtimeSettingsConfigured(settings), true)
  assert.equal(realtimeSettingsConfiguration(settings).active.voice, '')
  const overridden = parseSettings(updateSettingsContent(content, {
    realtimeVoice: 'custom-audio-31',
  }))
  assert.equal(realtimeSettingsConfiguration(overridden).active.voice, 'custom-audio-31')
  assert.equal(applySettingsEnvironment(overridden, {}).QWEN_AUDIO_REALTIME_VOICE, 'custom-audio-31')
})

test('persists and explicitly clears one voice override', () => {
  const settings = {
    realtimeModel: 'qwen3.5-omni-plus-realtime',
    realtimeVoice: 'custom-omni',
  }
  const content = updateSettingsContent('', settings)
  assert.equal(parseSettings(content).realtimeVoice, 'custom-omni')
  assert.match(content, /QWEN_AUDIO_REALTIME_VOICE=custom-omni/)
  const cleared = updateSettingsContent(content, { realtimeVoice: '' })
  assert.equal(parseSettings(cleared, { QWEN_AUDIO_REALTIME_VOICE: 'stale' }).realtimeVoice, '')
})

test('updates client settings without changing Gateway-owned configuration', () => {
  const content = updateSettingsContent([
    '# local settings',
    'CUSTOM_SETTING=keep',
    'QWEN_AUDIO_REALTIME_API_KEY=secret',
    'QWEN_AUDIO_REALTIME_MODEL=realtime-model',
    'AGENT_PROTOCOL=qoder',
    'QWEN_AUDIO_AGENT_BACKEND_PERMISSION_MODE=full',
    '',
  ].join('\n'), {
    gatewayUrl: 'http://127.0.0.1:3200',
    orbStyle: 'goo',
    autoHideSeconds: 120,
  })

  assert.match(content, /CUSTOM_SETTING=keep/)
  assert.match(content, /QWEN_AUDIO_REALTIME_API_KEY=secret/)
  assert.match(content, /QWEN_AUDIO_REALTIME_MODEL=realtime-model/)
  assert.match(content, /AGENT_PROTOCOL=qoder/)
  assert.match(content, /QWEN_AUDIO_AGENT_BACKEND_PERMISSION_MODE=full/)
  assert.match(content, /QWEN_AUDIO_AGENT_URL=http:\/\/127\.0\.0\.1:3200/)
  assert.match(content, /QWEN_AUDIO_ORB_STYLE=goo/)
  assert.deepEqual(parseSettings(content), {
    gatewayUrl: 'http://127.0.0.1:3200',
    orbStyle: 'goo',
    orbSkin: 'goo',
    autoHideSeconds: 120,
    realtimeApiKey: 'secret',
    ...REALTIME_DEFAULTS,
    agentProtocol: 'qoder',
    realtimeModel: 'realtime-model',
    backendModel: '',
    backendVoiceReuse: '',
    backendNativePreferences: 'qoder',
    ...BACKEND_CONNECTION_DEFAULTS,
    nodePath: '',
    ...DESKTOP_LANGUAGE_DEFAULT,
  })
})

test('updates the DashScope key without touching other settings', () => {
  const content = updateSettingsContent([
    'QWEN_AUDIO_REALTIME_API_KEY=old-secret',
    'QWEN_AUDIO_AGENT_URL=http://127.0.0.1:3200',
    '',
  ].join('\n'), {
    realtimeApiKey: 'sk-new',
  })

  assert.match(content, /QWEN_AUDIO_REALTIME_API_KEY=sk-new/)
  assert.match(content, /QWEN_AUDIO_AGENT_URL=http:\/\/127\.0\.0\.1:3200/)
  assert.doesNotMatch(content, /old-secret/)
})

test('keeps the stored DashScope key when the field is not part of the update', () => {
  const content = updateSettingsContent('QWEN_AUDIO_REALTIME_API_KEY=secret\n', {
    gatewayUrl: 'http://127.0.0.1:3101',
    orbStyle: 'fluid',
    autoHideSeconds: 120,
  })

  assert.match(content, /QWEN_AUDIO_REALTIME_API_KEY=secret/)
})

test('clears the DashScope key when the field is emptied', () => {
  const content = updateSettingsContent('QWEN_AUDIO_REALTIME_API_KEY=secret\n', {
    realtimeApiKey: '',
  })

  assert.match(content, /QWEN_AUDIO_REALTIME_API_KEY=\n?/)
  assert.doesNotMatch(content, /secret/)
})

test('an explicitly empty key and backend override stale process values', () => {
  assert.deepEqual(parseSettings([
    'QWEN_AUDIO_REALTIME_API_KEY=',
    'AGENT_PROTOCOL=none',
    '',
  ].join('\n'), {
    QWEN_AUDIO_REALTIME_API_KEY: 'stale-key',
    AGENT_PROTOCOL: 'openclaw',
  }), {
    gatewayUrl: 'http://127.0.0.1:3101',
    orbStyle: 'fluid',
    orbSkin: 'fluid',
    autoHideSeconds: 60,
    realtimeApiKey: '',
    ...REALTIME_DEFAULTS,
    agentProtocol: 'none',
    backendModel: '',
    backendVoiceReuse: '',
    backendNativePreferences: '',
    ...BACKEND_CONNECTION_DEFAULTS,
    nodePath: '',
    ...DESKTOP_LANGUAGE_DEFAULT,
  })
})

test('reads, normalizes, and persists the desktop language', () => {
  assert.equal(parseSettings('QWEN_AUDIO_DESKTOP_LANGUAGE=en\n').language, 'en')
  assert.equal(parseSettings('QWEN_AUDIO_DESKTOP_LANGUAGE=zh-TW\n').language, 'zh-CN')
  assert.equal(parseSettings('QWEN_AUDIO_DESKTOP_LANGUAGE=invalid\n').language, 'auto')
  assert.match(
    updateSettingsContent('', { language: 'en' }),
    /QWEN_AUDIO_DESKTOP_LANGUAGE=en/,
  )
})

test('updates the selected backend while preserving unrelated configuration', () => {
  const content = updateSettingsContent([
    'AGENT_PROTOCOL=openclaw',
    'CUSTOM_SETTING=keep',
    '',
  ].join('\n'), {
    agentProtocol: 'opencode',
  })

  assert.match(content, /AGENT_PROTOCOL=opencode/)
  assert.match(content, /CUSTOM_SETTING=keep/)
})

test('reads, updates, and disables desktop auto hide', () => {
  const content = updateSettingsContent('', { autoHideSeconds: 300 })
  assert.match(content, /QWEN_AUDIO_DESKTOP_AUTO_HIDE_SECONDS=300/)
  assert.equal(parseSettings(content).autoHideSeconds, 300)
  assert.equal(parseSettings(
    'QWEN_AUDIO_DESKTOP_AUTO_HIDE_SECONDS=0\n',
  ).autoHideSeconds, 0)
  assert.equal(parseSettings(
    'QWEN_AUDIO_DESKTOP_AUTO_HIDE_SECONDS=5\n',
  ).autoHideSeconds, 60)
  assert.equal(parseSettings(
    'QWEN_AUDIO_DESKTOP_AUTO_SLEEP_SECONDS=300\n',
  ).autoHideSeconds, 300)
})

test('reads, updates, and falls back the orb skin selection', () => {
  // 新配置：QWEN_AUDIO_ORB_SKIN 直接生效，写回不碰旧 orbStyle 行。
  const content = updateSettingsContent(
    'QWEN_AUDIO_ORB_STYLE=goo\n',
    { orbSkin: 'firefly--lingxiaotian' },
  )
  assert.match(content, /QWEN_AUDIO_ORB_SKIN=firefly--lingxiaotian/)
  assert.match(content, /QWEN_AUDIO_ORB_STYLE=goo/)
  assert.equal(parseSettings(content).orbSkin, 'firefly--lingxiaotian')

  // 旧配置只有 orbStyle 时收敛为 orbSkin。
  assert.equal(parseSettings('QWEN_AUDIO_ORB_STYLE=goo\n').orbSkin, 'goo')

  // 非法 id 回退 fluid；空值回退 orbStyle。
  assert.equal(
    parseSettings('QWEN_AUDIO_ORB_SKIN=../escape\n').orbSkin,
    'fluid',
  )
  assert.equal(parseSettings([
    'QWEN_AUDIO_ORB_SKIN=',
    'QWEN_AUDIO_ORB_STYLE=goo',
    '',
  ].join('\n')).orbSkin, 'goo')
  assert.match(
    updateSettingsContent('', { orbSkin: 'bad id!' }),
    /QWEN_AUDIO_ORB_SKIN=fluid\n$/,
  )
})

test('reads and updates a supported desktop wake shortcut', () => {
  const content = updateSettingsContent('', {
    wakeShortcut: 'CommandOrControl+Alt+Space',
  })
  assert.match(
    content,
    /QWEN_AUDIO_DESKTOP_WAKE_SHORTCUT=CommandOrControl\+Alt\+Space/,
  )
  assert.equal(
    parseSettings(content).wakeShortcut,
    'CommandOrControl+Alt+Space',
  )
  assert.equal(
    parseSettings(
      'QWEN_AUDIO_DESKTOP_WAKE_SHORTCUT=CommandOrControl+Alt+Shift+J\n',
    ).wakeShortcut,
    'CommandOrControl+Alt+Shift+J',
  )
  assert.equal(
    parseSettings('QWEN_AUDIO_DESKTOP_WAKE_SHORTCUT=F13\n').wakeShortcut,
    'F13',
  )
  assert.equal(
    parseSettings('QWEN_AUDIO_DESKTOP_WAKE_SHORTCUT=invalid\n').wakeShortcut,
    'CommandOrControl+Shift+Space',
  )
  assert.equal(
    parseSettings(
      'QWEN_AUDIO_DESKTOP_WAKE_SHORTCUT=CommandOrControl+Space\n',
    ).wakeShortcut,
    'CommandOrControl+Shift+Space',
  )
})

test('reads and updates a supported desktop voice-toggle shortcut', () => {
  const content = updateSettingsContent('', {
    micToggleShortcut: 'CommandOrControl+Alt+M',
  })
  assert.match(
    content,
    /QWEN_AUDIO_DESKTOP_MIC_TOGGLE_SHORTCUT=CommandOrControl\+Alt\+M/,
  )
  assert.equal(
    parseSettings(content).micToggleShortcut,
    'CommandOrControl+Alt+M',
  )
  assert.equal(
    parseSettings(
      'QWEN_AUDIO_DESKTOP_MIC_TOGGLE_SHORTCUT=CommandOrControl+Shift+K\n',
    ).micToggleShortcut,
    'CommandOrControl+Shift+K',
  )
  assert.equal(
    parseSettings('QWEN_AUDIO_DESKTOP_MIC_TOGGLE_SHORTCUT=F14\n').micToggleShortcut,
    'F14',
  )
  assert.equal(
    parseSettings('QWEN_AUDIO_DESKTOP_MIC_TOGGLE_SHORTCUT=invalid\n').micToggleShortcut,
    'CommandOrControl+Shift+M',
  )
  assert.equal(
    parseSettings('QWEN_AUDIO_DESKTOP_MIC_TOGGLE_SHORTCUT=\n').micToggleShortcut,
    'CommandOrControl+Shift+M',
  )
})

test('reads, normalizes, validates, and falls back desktop wake word settings', () => {
  const content = updateSettingsContent('', {
    wakeWord: '  小爱同学，  Hey   Jarvis! , hey jarvis  ',
  })
  assert.match(content, /QWEN_AUDIO_WAKE_WORD="小爱同学, Hey Jarvis"/)
  assert.equal(parseSettings(content).wakeWord, '小爱同学, Hey Jarvis')

  assert.equal(parseSettings('QWEN_AUDIO_WAKE_WORD=\n').wakeWord, '你好千问')
  assert.equal(parseSettings('QWEN_AUDIO_WAKE_WORD="   "\n').wakeWord, '你好千问')
  assert.equal(parseSettings('QWEN_AUDIO_WAKE_WORD=12345\n').wakeWord, '你好千问')
  assert.equal(parseSettings('QWEN_AUDIO_WAKE_WORD="😀"\n').wakeWord, '你好千问')
  assert.equal(parseSettings('QWEN_AUDIO_WAKE_WORD="hey@jarvis"\n').wakeWord, '你好千问')
  assert.equal(
    parseSettings('QWEN_AUDIO_WAKE_WORD="a\x00b"\n').wakeWord,
    '你好千问',
  )
  assert.equal(normalizeSettings({ wakeWord: '' }).wakeWord, '你好千问')
  assert.equal(
    normalizeSettings({ wakeWord: '「小千」；你好小智！' }).wakeWord,
    '小千, 你好小智',
  )
  assert.equal(
    normalizeSettings({
      wakeWord: `${'nǐ hǎo'.normalize('NFD')}, ${'nǐ hǎo'.normalize('NFC')}`,
    }).wakeWord,
    'nǐ hǎo',
  )
  assert.throws(
    () => normalizeSettings({ wakeWord: '1,2,3,4,5,6,7,8,9' }),
    /数量不能超过/,
  )
  assert.throws(
    () => normalizeSettings({ wakeWord: '12345' }),
    /不支持的字符/,
  )
  assert.throws(
    () => normalizeSettings({ wakeWord: 'hey@jarvis' }),
    /不支持的字符/,
  )
  assert.throws(
    () => normalizeSettings({ wakeWord: '你'.repeat(65) }),
    /长度不能超过/,
  )
  assert.throws(
    () => normalizeSettings({ wakeWord: 'bad\x00word' }),
    /控制字符/,
  )
  const raw = 'L AY1 T AH1 P @LIGHT_UP'
  assert.equal(parseSettings(updateSettingsContent('', { wakeWord: raw })).wakeWord, raw)
  const unlabeledRaw = 'HH EY1 K W EH1 N HH EY1 K W EH1 N HH EY1 K W EH1 N HH EY1 K W EH1 N'
  assert.ok(unlabeledRaw.length > 64)
  assert.equal(normalizeSettings({ wakeWord: unlabeledRaw }).wakeWord, unlabeledRaw)
})

test('writes uniform endpoint, model and voice and clears a backend model', () => {
  const content = updateSettingsContent('QWEN_AUDIO_AGENT_BACKEND_MODEL=old\n', {
    realtimeUrl: 'wss://voice.example.test/v1/realtime',
    realtimeModel: 'qwen-audio-3.0-realtime-plus',
    realtimeVoice: 'custom-voice',
    backendModel: '',
  })
  const settings = parseSettings(content)
  assert.equal(settings.realtimeUrl, 'wss://voice.example.test/v1/realtime')
  assert.equal(settings.realtimeModel, 'qwen-audio-3.0-realtime-plus')
  assert.equal(settings.realtimeVoice, 'custom-voice')
  assert.equal(settings.backendModel, '')
  assert.match(content, /QWEN_AUDIO_REALTIME_URL=/)
  assert.match(content, /^QWEN_AUDIO_AGENT_BACKEND_MODEL=$/m)
})

test('imports legacy provider settings without sharing their endpoints or credentials', () => {
  const content = 'QWEN_AUDIO_REALTIME_BASE_URL=wss://legacy.example/realtime\nDASHSCOPE_API_KEY=legacy-dash\nSTEPFUN_API_KEY=legacy-step\n'
  const settings = parseSettings(content)
  assert.equal(settings.realtimeUrl, 'wss://legacy.example/realtime')
  assert.equal(settings.realtimeApiKey, 'legacy-dash')
  const switched = parseSettings('QWEN_AUDIO_REALTIME_PROVIDER=stepfun\n' + content)
  assert.equal(switched.realtimeUrl, 'wss://api.stepfun.com/v1/realtime')
  assert.equal(switched.realtimeApiKey, 'legacy-step')
})

test('legacy file keys are resolved against the effective provider, not the default provider', () => {
  const content = 'DASHSCOPE_API_KEY=backend-only\nQWEN_AUDIO_REALTIME_BASE_URL=wss://dash.example/realtime\n'
  const fallback = { QWEN_AUDIO_REALTIME_PROVIDER: 'stepfun', QWEN_AUDIO_REALTIME_API_KEY: 'step-key' }
  const settings = parseSettings(content, fallback)
  assert.equal(settings.realtimeProvider, 'stepfun')
  assert.equal(settings.realtimeApiKey, 'step-key')
  assert.equal(settings.realtimeUrl, 'wss://api.stepfun.com/v1/realtime')
  const withoutKey = parseSettings(content, { QWEN_AUDIO_REALTIME_PROVIDER: 'stepfun' })
  assert.equal(withoutKey.realtimeApiKey, '')
  assert.equal(realtimeSettingsConfigured(withoutKey), false)
})

test('reads and updates the Doubao Seeduplex desktop configuration', () => {
  const settings = parseSettings([
    'QWEN_AUDIO_REALTIME_PROVIDER=doubao',
    'QWEN_AUDIO_REALTIME_API_KEY=doubao-key',
    'QWEN_AUDIO_REALTIME_URL=wss://doubao.example/realtime',
    'QWEN_AUDIO_REALTIME_MODEL=1.2.6.1',
    'QWEN_AUDIO_REALTIME_VOICE=doubao-voice',
    '',
  ].join('\n'))

  assert.equal(settings.realtimeProvider, 'volcengine')
  assert.equal(settings.realtimeApiKey, 'doubao-key')
  assert.equal(settings.realtimeUrl, 'wss://doubao.example/realtime')
  assert.equal(settings.realtimeModel, '1.2.6.1')
  assert.equal(settings.realtimeVoice, 'doubao-voice')
  assert.equal(realtimeSettingsConfigured(settings), true)

  const content = updateSettingsContent('', settings)
  assert.match(content, /QWEN_AUDIO_REALTIME_PROVIDER=volcengine/)
  assert.match(content, /QWEN_AUDIO_REALTIME_API_KEY=doubao-key/)
  assert.match(content, /QWEN_AUDIO_REALTIME_URL=wss:\/\/doubao\.example\/realtime/)
  assert.match(content, /QWEN_AUDIO_REALTIME_VOICE=doubao-voice/)
})

test('reads and updates the Speech-to-Speech desktop configuration', () => {
  const settings = parseSettings([
    'QWEN_AUDIO_REALTIME_PROVIDER=speech-to-speech',
    'QWEN_AUDIO_REALTIME_URL=wss://voice.example.test/v1/realtime',
    'QWEN_AUDIO_REALTIME_API_KEY=private-token',
    '',
  ].join('\n'))

  assert.equal(settings.realtimeProvider, 'speech-to-speech')
  assert.equal(
    settings.realtimeUrl,
    'wss://voice.example.test/v1/realtime',
  )
  assert.equal(settings.realtimeApiKey, 'private-token')
  assert.equal(realtimeSettingsConfigured(settings), true)

  const content = updateSettingsContent('', settings)
  assert.match(content, /QWEN_AUDIO_REALTIME_PROVIDER=speech-to-speech/)
  assert.match(
    content,
    /QWEN_AUDIO_REALTIME_URL=wss:\/\/voice\.example\.test\/v1\/realtime/,
  )
  assert.match(content, /QWEN_AUDIO_REALTIME_API_KEY=private-token/)
})

test('uses the standard Speech-to-Speech URL as an effective default', () => {
  const settings = parseSettings(
    'QWEN_AUDIO_REALTIME_PROVIDER=speech-to-speech\n',
  )

  assert.equal(
    settings.realtimeUrl,
    'ws://127.0.0.1:8765/v1/realtime',
  )
  assert.equal(realtimeSettingsConfigured(settings), true)
  assert.equal(realtimeSettingsConfigured({
    realtimeProvider: 'speech-to-speech',
    realtimeUrl: '',
  }), true)
})

test('reads the unified endpoint and token only into the selected provider', () => {
  const settings = parseSettings('QWEN_AUDIO_REALTIME_PROVIDER=speech-to-speech\nSPEECH_TO_SPEECH_REALTIME_URL=ws://127.0.0.1:9000/realtime\nSPEECH_TO_SPEECH_AUTH_TOKEN=local-token\n')
  assert.equal(settings.realtimeUrl, 'ws://127.0.0.1:9000/realtime')
  assert.equal(settings.realtimeApiKey, 'local-token')
})

test('reads and updates the MiniCPM-o desktop configuration', () => {
  const settings = parseSettings([
    'QWEN_AUDIO_REALTIME_PROVIDER=minicpmo',
    'QWEN_AUDIO_REALTIME_URL=ws://127.0.0.1:9000/v1/realtime?mode=audio',
    'QWEN_AUDIO_REALTIME_API_KEY=private-token',
    '',
  ].join('\n'))

  assert.equal(settings.realtimeProvider, 'modelbest')
  assert.equal(
    settings.realtimeUrl,
    'ws://127.0.0.1:9000/v1/realtime?mode=audio',
  )
  assert.equal(settings.realtimeApiKey, 'private-token')
  assert.equal(realtimeSettingsConfigured(settings), true)

  const content = updateSettingsContent('', settings)
  assert.match(content, /QWEN_AUDIO_REALTIME_PROVIDER=modelbest/)
  assert.match(
    content,
    /QWEN_AUDIO_REALTIME_URL="ws:\/\/127\.0\.0\.1:9000\/v1\/realtime\?mode=audio"/,
  )
  assert.match(content, /QWEN_AUDIO_REALTIME_API_KEY=private-token/)
})

test('uses the official MiniCPM-o loopback endpoint as an effective default', () => {
  const settings = parseSettings(
    'QWEN_AUDIO_REALTIME_PROVIDER=minicpm-o\n',
  )

  assert.equal(
    settings.realtimeUrl,
    'ws://127.0.0.1:8006/v1/realtime?mode=audio',
  )
  assert.equal(realtimeSettingsConfigured(settings), true)
})

test('requires the selected realtime provider configuration', () => {
  assert.equal(realtimeSettingsConfigured({
    realtimeProvider: 'dashscope',
    realtimeApiKey: '',
  }), false)
  assert.equal(realtimeSettingsConfigured({
    realtimeProvider: 'dashscope',
    realtimeApiKey: 'sk-valid',
  }), true)
  assert.equal(realtimeSettingsConfigured({
    realtimeProvider: 'dashscope',
    realtimeApiKey: 'sk-valid',
    realtimeUrl: 'https://voice.example.test/realtime',
  }), false)
  assert.equal(realtimeSettingsConfigured({
    realtimeProvider: 'speech-to-speech',
    realtimeUrl: 'not-a-websocket-url',
  }), false)
  assert.equal(realtimeSettingsConfigured({
    realtimeProvider: 'minicpm-o',
    realtimeUrl: 'http://127.0.0.1:8006/v1/realtime',
  }), false)
})

test('ignores obsolete inactive settings in an IPC patch', () => {
  const content = updateSettingsContent('', {
    realtimeProvider: 'dashscope', realtimeApiKey: 'sk-valid',
    speechToSpeechRealtimeUrl: 'ws://127.0.0.1:8765/realtime',
    speechToSpeechAuthToken: 'inactive-secret',
  })
  const settings = parseSettings(content)
  assert.equal(settings.realtimeProvider, 'dashscope')
  assert.equal(settings.realtimeApiKey, 'sk-valid')
  assert.equal(settings.realtimeUrl, 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime')
  assert.doesNotMatch(content, /inactive-secret|SPEECH_TO_SPEECH/)
})

test('rejects invalid Speech-to-Speech service URLs', () => {
  assert.throws(() => updateSettingsContent('', {
    realtimeProvider: 'speech-to-speech',
    realtimeUrl: 'https://voice.example.test/realtime',
  }), /只支持 WS 或 WSS/)
})

test('rejects invalid Qwen Audio service URLs', () => {
  assert.throws(() => updateSettingsContent('', {
    realtimeUrl: 'https://voice.example.test/realtime',
  }), /服务地址只支持 WS 或 WSS/)
})

test('rejects invalid Gateway URLs', () => {
  assert.throws(() => updateSettingsContent('', {
    gatewayUrl: 'file:///tmp/gateway',
    orbStyle: 'fluid',
  }), /只支持 HTTP 或 HTTPS/)
})

test('desktop settings expose external backend connection controls', () => {
  const html = readFileSync(
    new URL('../src/settings.html', import.meta.url),
    'utf8',
  )
  assert.match(html, /id="current-realtime"/)
  assert.match(html, /id="current-backend"/)
  assert.match(html, /id="realtime-provider"/)
  assert.match(html, /id="realtime-settings-panel"/)
  assert.doesNotMatch(html, /data-provider-panel|provider-segment/)
  assert.match(html, />语音前台</)
  assert.match(html, />后台 Agent</)
  assert.match(html, /for="backend-model">后台模型</)
  assert.match(html, />应用</)
  assert.match(html, /role="tablist"/)
  assert.match(html, /data-settings-tab="voice"/)
  assert.match(html, /data-settings-tab="backend"/)
  assert.match(html, /data-settings-tab="app"/)
  assert.match(html, /role="tabpanel"/)
  assert.match(html, /id="backend-model"/)
  assert.match(html, /id="backend-ownership"/)
  assert.match(html, /id="backend-url"/)
  assert.match(html, /id="backend-credential"/)
  assert.match(html, /id="gateway-url"/)
  assert.doesNotMatch(html, /id="remote-access-status"/)
  assert.doesNotMatch(html, /id="enable-remote-access"/)
  assert.doesNotMatch(html, /id="invite-remote-client"/)
  assert.doesNotMatch(html, /id="disable-remote-access"/)
  assert.doesNotMatch(html, /id="gateway-pairing-dialog"/)
  assert.match(html, /id="auto-hide-seconds"/)
  assert.match(html, /id="wake-shortcut"/)
  assert.match(html, /id="record-wake-shortcut"/)
  assert.match(html, /id="reset-wake-shortcut"/)
  assert.match(html, /id="wake-word-enabled"/)
  assert.match(html, /id="wake-word-hint"/)
  assert.match(html, /id="wake-word"/)
  assert.match(html, /id="reset-wake-word"/)
  assert.match(html, />自动休眠</)
  assert.match(html, />显示快捷键</)
  assert.match(html, />语音唤醒</)
  assert.match(html, />唤醒词</)
  assert.doesNotMatch(html, />空闲休眠</)
  assert.doesNotMatch(html, />自动隐藏</)
  assert.doesNotMatch(html, />全局快捷键</)
  // 后台 Agent 选项按本机可用性动态渲染到可搜索选择器。
  assert.match(html, /id="backend-picker-trigger"/)
  assert.match(html, /aria-expanded="false"\s+aria-controls="backend-picker-popover"/)
  assert.match(html, /id="backend-search"/)
  assert.match(html, /<div\s+id="backend-list"\s+role="group"/)
  assert.match(html, /id="refresh-backends"/)
  const settingsRenderer = readFileSync(
    new URL('../src/settings.js', import.meta.url),
    'utf8',
  )
  assert.match(settingsRenderer, /backendPickerName\.title = backendPickerName\.textContent/)
  // 版本与自动更新状态由主进程推送渲染
  assert.match(html, /id="updater-status"/)
  assert.match(html, /id="check-updates"/)
  assert.match(html, /<script src="\.\/settings\.js" type="module"><\/script>/)
  assert.doesNotMatch(html, /<option value="kimi">/)
  for (const id of [
    'api-key',
    'backend-permission-mode',
  ]) {
    assert.doesNotMatch(html, new RegExp(`id="${id}"`))
  }
})

test('reads and updates an external OpenClaw connection', () => {
  const settings = parseSettings([
    'AGENT_PROTOCOL=openclaw',
    'QWEN_AUDIO_AGENT_BACKEND_OWNERSHIP=external',
    'OPENCLAW_BASE_URL=wss://openclaw.example.test',
    'OPENCLAW_GATEWAY_TOKEN=private-token',
    '',
  ].join('\n'))

  assert.equal(settings.backendOwnership, 'external')
  assert.equal(settings.backendUrl, 'wss://openclaw.example.test')
  assert.equal(settings.backendCredential, 'private-token')

  const content = updateSettingsContent('', {
    agentProtocol: 'openclaw',
    backendOwnership: 'external',
    backendUrl: 'https://openclaw.example.test/',
    backendCredential: 'new-token',
  })
  assert.match(content, /QWEN_AUDIO_AGENT_BACKEND_OWNERSHIP=external/)
  assert.match(content, /OPENCLAW_BASE_URL=https:\/\/openclaw\.example\.test/)
  assert.match(content, /OPENCLAW_GATEWAY_TOKEN=new-token/)
})

test('rejects external mode for unsupported backends and missing addresses', () => {
  assert.throws(() => normalizeSettings({
    agentProtocol: 'opencode',
    backendOwnership: 'external',
    backendUrl: 'http://127.0.0.1:4096',
  }), /不支持连接外部后台服务/)
  assert.throws(() => normalizeSettings({
    agentProtocol: 'openclaw',
    backendOwnership: 'external',
    backendUrl: '',
  }), /请填写外部后台服务地址/)
  assert.throws(() => normalizeSettings({
    agentProtocol: 'openclaw',
    backendOwnership: 'external',
    backendUrl: 'wss://user:secret@openclaw.example.test',
  }), /不能包含用户名或密码/)
})

test('applies a saved settings patch to the live environment', () => {
  const env = {
    QWEN_AUDIO_REALTIME_API_KEY: 'stale-key',
    QWEN_AUDIO_REALTIME_MODEL: 'old-model',
    UNRELATED: 'kept',
  }
  // 只写回本次保存的字段：config.env 只填充未设置的槽位，不同步会让
  // 本进程继续沿用首次加载的旧值，刚保存的 Key 看起来像被忽略。
  applySettingsEnvironment({ realtimeApiKey: 'fresh-key' }, env)
  assert.equal(env.QWEN_AUDIO_REALTIME_API_KEY, 'fresh-key')
  assert.equal(env.QWEN_AUDIO_REALTIME_MODEL, 'old-model')
  assert.equal(env.UNRELATED, 'kept')
})

test('a cleared setting releases its environment slot', () => {
  const env = { QWEN_AUDIO_AGENT_BACKEND_MODEL: 'pinned-model' }
  applySettingsEnvironment({ backendModel: '' }, env)
  assert.equal('QWEN_AUDIO_AGENT_BACKEND_MODEL' in env, false)
})

test('stores backend reuse without copying the voice key and drops it when switching backends', () => {
  const initial = 'QWEN_AUDIO_REALTIME_API_KEY=test-key\n'
  const saved = updateSettingsContent(initial, {
    agentProtocol: 'opencode',
    backendModel: 'qwen3.7-plus',
    backendVoiceReuse: 'opencode:dashscope',
  })
  assert.equal(saved.match(/test-key/g).length, 1)
  assert.equal(parseSettings(saved).backendVoiceReuse, 'opencode:dashscope')
  const next = normalizeSettings({ ...parseSettings(saved), agentProtocol: 'qoder' })
  assert.equal(next.backendVoiceReuse, '')
})

test('manual LLM settings use the existing backend credential and endpoint slots', () => {
  const draft = {
    agentProtocol: 'llm',
    backendModel: 'sample-model',
    backendVoiceReuse: '',
    backendOwnership: 'owned',
    backendUrl: 'https://gateway.example/v1/',
    backendCredential: 'model-key-for-test',
  }
  const stored = parseSettings(updateSettingsContent('', draft))
  assert.equal(stored.backendUrl, 'https://gateway.example/v1')
  assert.equal(stored.backendCredential, draft.backendCredential)
  assert.equal(stored.backendOwnership, 'owned')
  assert.throws(() => normalizeSettings({ ...draft, backendUrl: 'wss://gateway.example' }), /模型 API 地址只支持/)
})

test('backend native choices survive selecting a different backend and can be explicitly cleared', () => {
  const legacy = 'AGENT_PROTOCOL=opencode\nQWEN_AUDIO_AGENT_VOICE_REUSE=\n'
  assert.equal(parseSettings(legacy).backendNativePreferences, 'opencode')
  let stored = updateSettingsContent(legacy, {
    agentProtocol: 'qwen', backendNativePreferences: 'opencode,qwen,qwen,unknown,none',
  })
  assert.equal(parseSettings(stored).backendNativePreferences, 'opencode,qwen')
  stored = updateSettingsContent(stored, { agentProtocol: 'none' })
  assert.equal(parseSettings(stored).backendNativePreferences, 'opencode,qwen')
  stored = updateSettingsContent(stored, { agentProtocol: 'opencode', backendNativePreferences: '' })
  assert.equal(parseSettings(stored).backendNativePreferences, '')
  const env = { AGENT_PROTOCOL: 'opencode' }
  applySettingsEnvironment({ backendNativePreferences: '' }, env)
  assert.equal(parseSettings('', env).backendNativePreferences, '')
})

test('saved settings preserve literal backslashes, quotes and comment characters', () => {
  for (const nodePath of [
    String.raw`C:\Program Files\nodejs\node.exe`,
    String.raw`\\server\工具 (x64)\node.exe`,
    "C:\\Users\\O'Brien\\nodejs",
    'D:\\tools\\node "lts"',
    '/Users/a/`node` "lts"',
    '/tools/node #release',
  ]) {
    let content = ''
    for (let save = 0; save < 3; save += 1) {
      content = updateSettingsContent(content, { nodePath })
      assert.equal(parseSettings(content).nodePath, nodePath)
    }
  }
})

test('settings reject unrepresentable dotenv values rather than corrupting them', () => {
  for (const nodePath of ["/a'\"`b", 'a\nb', 'a\rb', 'a\0b']) {
    assert.throws(() => updateSettingsContent('', { nodePath }), /无法保存/)
  }
})

test('saved ModelBest model-only switches clear previous routing and credentials', () => {
  const local = [
    'QWEN_AUDIO_REALTIME_PROVIDER=minicpm-o',
    'MINICPM_O_REALTIME_URL=ws://localhost:8006/video?mode=video',
    'MINICPM_O_AUTH_TOKEN=local-token',
  ].join('\n')
  assert.equal(parseSettings(local).realtimeApiKey, 'local-token')
  const cloud = updateSettingsContent(local, { realtimeModel: 'MiniCPM-o-5.5' })
  assert.equal(parseSettings(cloud).realtimeApiKey, '')
  assert.equal(parseSettings(cloud).realtimeUrl, 'wss://api.modelbest.cn/v1/realtime?model=MiniCPM-o-5.5&mode=audio')
  assert.equal(realtimeSettingsConfigured(parseSettings(cloud)), false)
  const proxy = updateSettingsContent(cloud, { realtimeUrl: 'wss://proxy.example/audio', realtimeApiKey: 'cloud-token' })
  assert.equal(parseSettings(proxy).realtimeUrl, 'wss://proxy.example/audio')
  assert.equal(realtimeSettingsConfigured(parseSettings(proxy)), true)
  const restored = parseSettings(updateSettingsContent(proxy, { realtimeModel: 'openbmb/MiniCPM-o-4_5' }))
  assert.equal(restored.realtimeApiKey, '')
  assert.equal(restored.realtimeUrl, 'ws://127.0.0.1:8006/v1/realtime?mode=audio')
  assert.equal(realtimeSettingsConfigured(restored), true)
})
