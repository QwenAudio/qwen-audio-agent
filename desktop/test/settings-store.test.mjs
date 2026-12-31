import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parseEnv } from 'node:util'
import { publicComputerSettings } from '../../shared/computer-settings.mjs'
import { desktopGatewayEnvironment } from '../src/gateway-process.mjs'
import { createSettingsStore, SETTINGS_FILE, UI_STATE_FILE } from '../src/settings-store.mjs'

function temporaryRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'qwaudio-store-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('requires an explicit configDir', () => {
  assert.throws(() => createSettingsStore({}), error => {
    assert.equal(error.code, 'QWAUDIO_GATEWAY_CONFIG_DIR_REQUIRED')
    return true
  })
})

test('requires an explicit clientDir instead of defaulting to Gateway storage', () => {
  assert.throws(() => createSettingsStore({ configDir: '/gateway' }), /clientDir/)
})

test('reading never creates the config directory', t => {
  const root = temporaryRoot(t)
  const store = createSettingsStore({
    configDir: join(root, 'never-created'),
    clientDir: join(root, 'client'),
    env: {},
  })
  assert.equal(store.ready(), false)
  assert.deepEqual(store.loadUiState(), {})
  assert.throws(() => statSync(join(root, 'never-created')), /ENOENT/)
})

test('store readiness and saved patches do not promote unrelated backend keys to the frontend', t => {
  const root = temporaryRoot(t)
  writeFileSync(join(root, SETTINGS_FILE), 'DASHSCOPE_API_KEY=backend-only\n')
  const env = { QWEN_AUDIO_REALTIME_PROVIDER: 'stepfun' }
  const store = createSettingsStore({ configDir: root, clientDir: join(root, 'client'), env })
  assert.equal(store.load().realtimeApiKey, '')
  assert.equal(store.ready(), false)
  store.save({ realtimeVoice: 'step-voice' })
  assert.equal(store.ready(), false)
  assert.equal(env.QWEN_AUDIO_REALTIME_API_KEY, '')
  assert.match(readFileSync(store.path, 'utf8'), /DASHSCOPE_API_KEY=backend-only/)
})

test('save persists 0600, applies the environment, and satisfies the gate', t => {
  const root = temporaryRoot(t)
  const env = {}
  const store = createSettingsStore({ configDir: join(root, 'data'), clientDir: join(root, 'client'), env })

  assert.equal(store.status().ready, false)
  assert.equal(store.status().missing[0].key, 'QWEN_AUDIO_REALTIME_API_KEY')

  const saved = store.save({ realtimeApiKey: 'sk-host' })
  assert.equal(saved.realtimeApiKey, 'sk-host')
  // The same truth the startup gate reads.
  assert.equal(store.ready(), true)
  // An in-process restart must observe what was just written.
  assert.equal(env.QWEN_AUDIO_REALTIME_API_KEY, 'sk-host')
  // Windows has no POSIX permission bits; the private mode is only
  // assertable where chmod means something.
  if (process.platform !== 'win32') {
    const mode = statSync(store.path).mode & 0o777
    assert.equal(mode, 0o600)
  }
  assert.match(readFileSync(store.path, 'utf8'), /QWEN_AUDIO_REALTIME_API_KEY=sk-host/)
  assert.ok(store.path.endsWith(SETTINGS_FILE))
})

test('the stored file outweighs nothing but the live environment', t => {
  const root = temporaryRoot(t)
  const store = createSettingsStore({ configDir: join(root, 'data'), clientDir: join(root, 'client'), env: {} })
  store.save({ realtimeApiKey: 'sk-stored' })
  // A second store over the same directory sees the stored credential even
  // with an empty environment — how a host process asks after a restart.
  const reread = createSettingsStore({ configDir: join(root, 'data'), clientDir: join(root, 'client'), env: {} })
  assert.equal(reread.ready(), true)
})

test('ui state merges patches and survives corruption', t => {
  const root = temporaryRoot(t)
  const store = createSettingsStore({ configDir: join(root, 'data'), clientDir: join(root, 'client'), env: {} })
  store.saveUiState({ a: 1 })
  const merged = store.saveUiState({ b: 2 })
  assert.deepEqual(merged, { a: 1, b: 2 })
  assert.ok(store.uiStatePath.endsWith(UI_STATE_FILE))
  if (process.platform !== 'win32') {
    const mode = statSync(store.uiStatePath).mode & 0o777
    assert.equal(mode, 0o600)
  }

  chmodSync(store.uiStatePath, 0o600)
  writeFileSync(store.uiStatePath, 'not json')
  assert.deepEqual(store.loadUiState(), {})
})

test('orbPosition matches the placement storage contract', t => {
  const root = temporaryRoot(t)
  const store = createSettingsStore({ configDir: join(root, 'data'), clientDir: join(root, 'client'), env: {} })
  assert.equal(store.orbPosition.load(), null)
  store.orbPosition.save({ x: 12, y: 34, displayId: 1 })
  assert.deepEqual(store.orbPosition.load(), { x: 12, y: 34, displayId: 1 })
  // Position writes must not clobber unrelated ui state.
  store.saveUiState({ theme: 'dark' })
  store.orbPosition.save({ x: 56, y: 78, displayId: 2 })
  assert.equal(store.loadUiState().theme, 'dark')
})

test('conversation session survives restart and changes only when explicitly replaced', t => {
  const root = temporaryRoot(t)
  const directory = join(root, 'data')
  const first = createSettingsStore({ configDir: directory, clientDir: join(root, 'client'), env: {} })
  const initial = first.conversationSession.load()
  assert.match(initial, /^[0-9a-f-]{36}$/)
  assert.equal(first.conversationSession.load(), initial)

  const restarted = createSettingsStore({ configDir: directory, clientDir: join(root, 'client'), env: {} })
  assert.equal(restarted.conversationSession.load(), initial)
  assert.equal(restarted.conversationSession.save('next-session'), 'next-session')
  assert.equal(first.conversationSession.load(), 'next-session')
  assert.throws(
    () => first.conversationSession.save('bad\nsession'),
    /invalid/,
  )
})

test('Gateway configuration and client state use separately named directories', t => {
  const root = temporaryRoot(t)
  const store = createSettingsStore({
    configDir: join(root, 'shared'),
    clientDir: join(root, 'client'),
    env: {},
  })
  // The Gateway configuration never owns the client's UI state.
  assert.equal(store.path, join(root, 'shared', 'config.env'))
  assert.equal(store.uiStatePath, join(root, 'client', 'ui-state.json'))
  store.save({ realtimeApiKey: 'sk-test' })
  store.saveUiState({ theme: 'dark' })
  assert.ok(existsSync(join(root, 'shared', 'config.env')))
  assert.ok(existsSync(join(root, 'client', 'ui-state.json')))
  assert.equal(existsSync(join(root, 'shared', 'ui-state.json')), false)
  assert.equal(existsSync(join(root, 'client', 'config.env')), false)
})

test('the unified form persists Gateway settings and desktop preferences separately', t => {
  const root = temporaryRoot(t)
  const options = { configDir: join(root, 'gateway'), clientDir: join(root, 'desktop'), env: {} }
  const store = createSettingsStore(options)
  const saved = store.save({
    realtimeApiKey: 'sk-local', gatewayUrl: 'https://gateway.example',
    orbSkin: 'goo', language: 'en', wakeWordEnabled: true,
    autoHideSeconds: 300, wakeShortcut: 'CommandOrControl+Shift+Space',
  })
  const gateway = readFileSync(store.path, 'utf8')
  const client = readFileSync(store.clientSettingsPath, 'utf8')
  assert.match(gateway, /QWEN_AUDIO_REALTIME_API_KEY=sk-local/)
  assert.doesNotMatch(gateway, /ORB_|DESKTOP_|WAKE_|QWEN_AUDIO_AGENT_URL/)
  assert.doesNotMatch(client, /REALTIME_|AGENT_PROTOCOL/)
  assert.match(client, /QWEN_AUDIO_WAKE_WORD_ENABLED=true/)
  assert.match(client, /QWEN_AUDIO_AGENT_URL=https:\/\/gateway.example/)
  assert.deepEqual(createSettingsStore({ ...options, env: {} }).load(), saved)
  if (process.platform !== 'win32') {
    assert.equal(statSync(store.clientSettingsPath).mode & 0o777, 0o600)
  }

  // Changing client preferences must not rewrite the Gateway file or reset
  // other preferences. Conversely, a Gateway update must not rewrite client data.
  const gatewayMtime = statSync(store.path).mtimeMs
  store.save({ language: 'zh-CN' })
  assert.equal(statSync(store.path).mtimeMs, gatewayMtime)
  assert.equal(store.load().autoHideSeconds, 300)
  const clientMtime = statSync(store.clientSettingsPath).mtimeMs
  store.save({ realtimeApiKey: 'sk-updated' })
  assert.equal(statSync(store.clientSettingsPath).mtimeMs, clientMtime)
  assert.equal(store.load().language, 'zh-CN')
})

test('desktop clients sharing a Gateway keep independent preferences and identities', t => {
  const root = temporaryRoot(t)
  const configDir = join(root, 'gateway')
  const first = createSettingsStore({ configDir, clientDir: join(root, 'first'), env: {} })
  const second = createSettingsStore({ configDir, clientDir: join(root, 'second'), env: {} })
  first.save({ realtimeApiKey: 'sk-shared', language: 'en', orbSkin: 'goo' })
  assert.equal(second.load().realtimeApiKey, 'sk-shared')
  assert.equal(second.load().language, 'auto')
  assert.equal(second.load().orbSkin, 'fluid')
  assert.notEqual(first.gatewayClientInstance.load(), second.gatewayClientInstance.load())
  assert.notEqual(first.conversationSession.load(), second.conversationSession.load())
})

test('preview validates without persisting either settings file', t => {
  const root = temporaryRoot(t)
  const store = createSettingsStore({ configDir: join(root, 'gateway'), clientDir: join(root, 'desktop'), env: {} })
  assert.equal(store.preview({ language: 'en' }).language, 'en')
  assert.equal(existsSync(store.path), false)
  assert.equal(existsSync(store.clientSettingsPath), false)
  assert.throws(() => store.save({ gatewayUrl: 'file:///bad' }))
  assert.equal(existsSync(store.path), false)
  assert.equal(existsSync(store.clientSettingsPath), false)
})

test('Skydive displays the effective endpoint without exposing a fallback credential', () => {
  const env = { DASHSCOPE_BASE_URL: 'https://custom.test/v1/', DASHSCOPE_API_KEY: 'mock' }
  const view = publicComputerSettings({}, env)
  assert.equal(view.computerBaseUrl, 'https://custom.test/v1')
  assert.equal(view.computerKeyConfigured, true)
  assert.doesNotMatch(JSON.stringify(view), /mock/)
  const dedicated = publicComputerSettings({ computerBaseUrl: 'https://visual.test/v1' }, env)
  assert.equal(dedicated.computerBaseUrl, 'https://visual.test/v1')
  assert.equal(dedicated.computerKeyConfigured, false)
  assert.equal(publicComputerSettings({}, { DASHSCOPE_BASE_URL: 'https://user:secret@invalid.test/' }).computerBaseUrl, '')
})

test('Skydive keeps Guide Only across restarts and rejects an unknown control mode', t => {
  const root = temporaryRoot(t)
  const open = () => createSettingsStore({ configDir: root, clientDir: join(root, 'client'), env: {} })
  const store = open()
  assert.equal(publicComputerSettings(store.load()).computerControlMode, 'control')
  store.save({ computerControlMode: 'guide' })
  assert.equal(open().load().computerControlMode, 'guide')
  assert.throws(() => store.save({ computerControlMode: 'other' }), /操作模式/)
  assert.equal(open().load().computerControlMode, 'guide')
  writeFileSync(store.path, 'QWEN_AUDIO_COMPUTER_CONTROL_MODE=typo\n')
  assert.deepEqual(open().load().invalidComputerFields, ['computerControlMode'])
  assert.equal(publicComputerSettings(open().load()).computerControlMode, 'guide')
  store.save({ computerControlMode: 'control' })
  assert.equal(open().load().computerControlMode, 'control')
})

test('changing the vision model writes only the shared model and preserves explicit overrides', t => {
  const root = temporaryRoot(t)
  const env = { QWEN_AUDIO_COMPUTER_MODEL: 'from-shell' }
  const store = createSettingsStore({ configDir: root, clientDir: join(root, 'client'), env })
  const legacy = 'QWEN_AUDIO_COMPUTER_FAST_MODEL=legacy\nQWEN_AUDIO_COMPUTER_SLOW_MODEL=review\nQWEN_AUDIO_COMPUTER_FAST_FRAMES=7\n'
  writeFileSync(store.path, legacy)
  const view = publicComputerSettings(store.load())
  assert.equal(view.computerModel, 'legacy')
  assert.equal(view.computerSlowModel, undefined)
  assert.equal(view.computerFastFrames, undefined)
  assert.equal(desktopGatewayEnvironment({ env, configured: parseEnv(legacy) }).QWEN_AUDIO_COMPUTER_MODEL, 'legacy')
  assert.equal(readFileSync(store.path, 'utf8'), legacy)
  store.save({ computerModel: 'vision' })
  assert.deepEqual({ ...parseEnv(readFileSync(store.path, 'utf8')) }, {
    QWEN_AUDIO_COMPUTER_MODEL: 'vision', QWEN_AUDIO_COMPUTER_SLOW_MODEL: 'review', QWEN_AUDIO_COMPUTER_FAST_FRAMES: '7',
  })
  assert.equal(env.QWEN_AUDIO_COMPUTER_MODEL, 'vision')
  assert.equal(store.load().computerSlowModel, 'review')
  assert.throws(() => store.preview({ computerModel: ' ' }), /视觉模型/)
})

test('choosing a vision model never pins the review model or frame counts', t => {
  const root = temporaryRoot(t)
  const store = createSettingsStore({ configDir: root, clientDir: join(root, 'client'), env: {} })
  assert.equal(publicComputerSettings(store.load()).computerModel, 'deepseek-v4.1-flash-1214')
  store.save({ computerModel: 'vision-1' })
  store.save({ computerModel: 'vision-2' })
  assert.deepEqual({ ...parseEnv(readFileSync(store.path, 'utf8')) }, { QWEN_AUDIO_COMPUTER_MODEL: 'vision-2' })
})

test('computer settings persist independently of backend and do not copy the launch secret', t => {
  const root = temporaryRoot(t)
  const env = { QWEN_AUDIO_COMPUTER_API_KEY: 'test-only', QWEN_AUDIO_COMPUTER_BASE_URL: 'https://example.test/v1',
    QWEN_AUDIO_COMPUTER_FAST_MODEL: 'fast', QWEN_AUDIO_COMPUTER_SLOW_MODEL: 'slow' }
  const store = createSettingsStore({ configDir: root, clientDir: join(root, 'client'), env })
  const view = publicComputerSettings(store.load())
  assert.equal(view.computerKeyConfigured, true)
  assert.equal(view.computerApiKey, undefined)
  assert.equal(view.computerModel, 'fast')
  assert.equal(view.computerSlowModel, undefined)
  store.save({ backendModel: 'ordinary' })
  store.save({ computerFastFrames: '4', computerSlowFrames: '12', computerSlowModel: 'review' })
  const stored = store.load()
  assert.equal(stored.backendModel, 'ordinary')
  assert.equal(stored.computerFastFrames, 4)
  assert.equal(stored.computerSlowFrames, 12)
  assert.equal(stored.computerSlowModel, 'review')
  assert.equal(env.QWEN_AUDIO_COMPUTER_SLOW_FRAMES, '12')
  assert.doesNotMatch(readFileSync(join(root, SETTINGS_FILE), 'utf8'), /test-only|COMPUTER_API_KEY/)
  assert.throws(() => store.preview({ computerFastFrames: 0 }))
  assert.throws(() => store.preview({ computerBaseUrl: 'http://example.test' }))
})

test('invalid inactive Skydive options cannot block normal startup, backend changes or voice settings', async t => {
  const { validateSkydiveSettings } = await import('../src/backend/desktop-selection.mjs')
  const root = temporaryRoot(t)
  const env = { QWEN_AUDIO_COMPUTER_FAST_FRAMES: '0', QWEN_AUDIO_COMPUTER_SLOW_MODEL: 'review',
    DASHSCOPE_BASE_URL: 'https://example.test/v1', DASHSCOPE_API_KEY: 'mock' }
  const store = createSettingsStore({ configDir: root, clientDir: join(root, 'client'), env })
  const initial = store.load()
  assert.deepEqual(initial.invalidComputerFields, ['computerFastFrames'])
  assert.equal(initial.computerSlowModel, 'review')
  assert.throws(() => validateSkydiveSettings(initial, env), /config\.env/)
  assert.throws(() => validateSkydiveSettings(store.preview({ computerModel: 'vision' }), env), /config\.env/)
  store.save({ agentProtocol: 'codex', realtimeModel: 'qwen-audio-3.1-realtime-flash' })
  assert.equal(store.load().agentProtocol, 'codex')
  assert.equal(store.load().realtimeModel, 'qwen-audio-3.1-realtime-flash')
  assert.throws(() => store.preview({ computerFastFrames: 0 }))
  store.save({ computerFastFrames: 5 })
  assert.equal(store.load().invalidComputerFields, undefined)
  assert.doesNotThrow(() => validateSkydiveSettings(store.load(), env))
})

test('applying Computer Use fields keeps the original Gateway connection intact', async t => {
  const { gatewaySettingsPatch, COMPUTER_BACKEND } = await import('../src/backend/desktop-selection.mjs')
  const root = temporaryRoot(t)
  const store = createSettingsStore({ configDir: root, clientDir: join(root, 'client'), env: {} })
  const profile = {
    agentProtocol: 'llm', backendModel: 'ordinary',
    backendUrl: 'https://example.test/v1', backendCredential: 'test-value',
  }
  store.save(gatewaySettingsPatch(profile))
  store.save(gatewaySettingsPatch({
    agentProtocol: COMPUTER_BACKEND, backendModel: '', backendUrl: '', backendCredential: '',
    backendVoiceReuse: '', backendNativePreferences: '', backendOwnership: 'owned',
    computerFastFrames: '7',
  }))
  const restored = store.load()
  for (const [key, value] of Object.entries(profile)) assert.equal(restored[key], value, key)
  assert.equal(restored.computerFastFrames, 7)
})
