import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { backendEnvironment } from '../../shared/backend/environment.mjs'
import {
  BAILIAN_REUSE_ENV,
  CODEBUDDY_BAILIAN_KEY_ENV,
  MINIMAX_BAILIAN_KEY_ENV,
  MUSE_BAILIAN_KEY_ENV,
} from '../../shared/backend/bailian-reuse.mjs'
import {
  VOICE_REUSE_ENV,
  VOICE_REUSE_KEY_ENV,
  backendVoiceReuse,
} from '../../shared/backend/voice-reuse.mjs'
import { codeBuddyBackendDriver } from '../src/backend/adapters/acp/drivers/codebuddy.mjs'
import { deepSeekHarnessBackendDriver } from '../src/backend/adapters/acp/drivers/deepseek-harness.mjs'
import { genericAcpBackendDriver } from '../src/backend/adapters/acp/drivers/generic-acp.mjs'
import { localAcpBackendDrivers } from '../src/backend/adapters/acp/drivers/local-acp.mjs'
import { piBackendDriver } from '../src/backend/adapters/acp/drivers/pi.mjs'
import { createMuseBailianProfile } from '../src/backend/adapters/muse/bailian-profile.mjs'

const env = {
  PATH: '/usr/bin',
  HOME: '/home/user',
  LANG: 'zh_CN.UTF-8',
  DASHSCOPE_API_KEY: 'dashscope-secret',
  DEEPSEEK_API_KEY: 'deepseek-secret',
  ANTHROPIC_API_KEY: 'anthropic-secret',
  OPENCLAW_GATEWAY_TOKEN: 'openclaw-secret',
  QWEN_AUDIO_AGENT_AUTH_SECRET: 'identity-secret',
  QWEN_AUDIO_REALTIME_API_KEY: 'realtime-secret',
  QWEN_AUDIO_MEMORY_API_KEY: 'memory-secret',
  SPEECH_TO_SPEECH_AUTH_TOKEN: 'speech-secret',
}

test('projects only operating-system and selected backend environment', () => {
  const deepseek = backendEnvironment('deepseek', { env })
  assert.equal(deepseek.PATH, '/usr/bin')
  assert.equal(deepseek.DEEPSEEK_API_KEY, 'deepseek-secret')
  assert.equal(deepseek.DASHSCOPE_API_KEY, undefined)
  assert.equal(deepseek.OPENCLAW_GATEWAY_TOKEN, undefined)
  assert.equal(deepseek.QWEN_AUDIO_AGENT_AUTH_SECRET, undefined)
  assert.equal(deepseek.QWEN_AUDIO_REALTIME_API_KEY, undefined)
  assert.equal(deepseek.QWEN_AUDIO_MEMORY_API_KEY, undefined)
  assert.equal(deepseek.SPEECH_TO_SPEECH_AUTH_TOKEN, undefined)
})

test('keeps each backend credential namespace isolated', () => {
  assert.equal(
    backendEnvironment('claude', { env }).ANTHROPIC_API_KEY,
    'anthropic-secret',
  )
  assert.equal(
    backendEnvironment('openclaw', { env }).OPENCLAW_GATEWAY_TOKEN,
    'openclaw-secret',
  )
  assert.equal(
    backendEnvironment('opencode', { env }).DASHSCOPE_API_KEY,
    'dashscope-secret',
  )
  assert.equal(
    backendEnvironment('claude', { env }).DEEPSEEK_API_KEY,
    undefined,
  )
})

test('projects MiniMax Code variables without importing unrelated credentials', () => {
  const projected = backendEnvironment('minimax', {
    env: {
      ...env,
      MINIMAX_API_KEY: 'minimax-secret',
    },
  })
  assert.equal(projected.MINIMAX_API_KEY, 'minimax-secret')
  assert.equal(projected.ANTHROPIC_API_KEY, undefined)
  assert.equal(projected.DEEPSEEK_API_KEY, undefined)
  assert.equal(projected.QWEN_AUDIO_AGENT_AUTH_SECRET, undefined)
})

test('generic ACP forwards additional names only when explicitly requested', () => {
  const projected = backendEnvironment('acp', {
    env: {
      ...env,
      CUSTOM_AGENT_TOKEN: 'custom-secret',
      QWEN_AUDIO_AGENT_ACP_FORWARD_ENV: 'CUSTOM_AGENT_TOKEN',
    },
  })
  assert.equal(projected.CUSTOM_AGENT_TOKEN, 'custom-secret')
  assert.equal(projected.DASHSCOPE_API_KEY, undefined)
  assert.equal(projected.QWEN_AUDIO_AGENT_ACP_FORWARD_ENV, undefined)
})

test('OpenCode reuses the voice key in its region, preserving other provider configuration', () => {
  const source = {
    ...env,
    AGENT_PROTOCOL: 'opencode',
    [BAILIAN_REUSE_ENV]: 'opencode',
    QWEN_AUDIO_AGENT_BACKEND_MODEL: 'qwen3.7-plus',
    QWEN_AUDIO_REALTIME_URL: 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime',
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { openai: { name: 'Existing provider' } } }),
  }
  const projected = backendEnvironment('opencode', { env: source })
  assert.equal(projected.DASHSCOPE_API_KEY, 'realtime-secret')
  assert.equal(projected.QWEN_AUDIO_REALTIME_API_KEY, undefined)
  assert.equal(projected.OPENCODE_MODEL, 'alibaba/qwen3.7-plus')
  assert.deepEqual(JSON.parse(projected.OPENCODE_CONFIG_CONTENT), {
    model: 'alibaba/qwen3.7-plus',
    provider: {
      openai: { name: 'Existing provider' },
      alibaba: { options: {
        baseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        apiKey: '{env:DASHSCOPE_API_KEY}',
      } },
    },
  })
  assert.equal(backendEnvironment('qwen', { env: source }).OPENAI_API_KEY, undefined)
  const workspace = backendEnvironment('opencode', { env: {
    ...source,
    QWEN_AUDIO_REALTIME_URL: 'wss://llm-workspace.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime',
  } })
  assert.equal(workspace.OPENCODE_MODEL, 'alibaba-cn/qwen3.7-plus')
  assert.equal(JSON.parse(workspace.OPENCODE_CONFIG_CONTENT).provider['alibaba-cn'].options.baseURL,
    'https://llm-workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1')
  for (const overrides of [
    { [BAILIAN_REUSE_ENV]: '' },
    { AGENT_PROTOCOL: 'llm' },
    { QWEN_AUDIO_AGENT_BACKEND_OWNERSHIP: 'external' },
    { QWEN_AUDIO_REALTIME_URL: 'wss://dashscope.example/api-ws/v1/realtime' },
  ]) {
    const native = backendEnvironment('opencode', { env: { ...source, ...overrides } })
    assert.equal(native.DASHSCOPE_API_KEY, 'dashscope-secret')
    assert.equal(native.OPENCODE_CONFIG_CONTENT, source.OPENCODE_CONFIG_CONTENT)
  }
})

test('supported harnesses receive only their own runtime credential and endpoint', () => {
  const chatUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
  const anthropicUrl = 'https://dashscope.aliyuncs.com/apps/anthropic'
  const expectations = {
    openclaw: { DASHSCOPE_API_KEY: 'realtime-secret', QWEN_AUDIO_AGENT_OPENCLAW_BAILIAN_BASE_URL: anthropicUrl },
    qwen: { OPENAI_API_KEY: 'realtime-secret', OPENAI_BASE_URL: chatUrl },
    codex: { DASHSCOPE_API_KEY: 'realtime-secret' },
    claude: { ANTHROPIC_AUTH_TOKEN: 'realtime-secret', ANTHROPIC_API_KEY: undefined, ANTHROPIC_BASE_URL: anthropicUrl },
    kimi: { KIMI_MODEL_API_KEY: 'realtime-secret', KIMI_MODEL_PROVIDER_TYPE: 'openai', KIMI_MODEL_BASE_URL: chatUrl },
    minimax: { [MINIMAX_BAILIAN_KEY_ENV]: 'realtime-secret' },
    hermes: { DASHSCOPE_API_KEY: 'realtime-secret', DASHSCOPE_BASE_URL: chatUrl },
    deepseek: { DASHSCOPE_API_KEY: 'realtime-secret' },
    pi: { DASHSCOPE_API_KEY: 'realtime-secret' },
  }
  for (const [id, expected] of Object.entries(expectations)) {
    const projected = backendEnvironment(id, {
      env: { ...env, AGENT_PROTOCOL: id, [BAILIAN_REUSE_ENV]: id, QWEN_AUDIO_AGENT_BACKEND_MODEL: 'qwen3.7-plus' },
    })
    for (const [name, value] of Object.entries(expected)) assert.equal(projected[name], value, `${id} ${name}`)
    assert.equal(projected.QWEN_AUDIO_REALTIME_API_KEY, undefined)
  }
})

test('OpenCode sends each voice key to its own service and uses the matching model', () => {
  for (const [provider, model, endpoint] of [
    ['openai', 'gpt-5-mini', 'https://api.openai.com/v1'],
    ['google', 'gemini-3.5-flash-lite', 'https://generativelanguage.googleapis.com/v1beta/openai'],
    ['stepfun', 'step-3.5-flash', 'https://api.stepfun.com/v1'],
  ]) {
    const source = {
      AGENT_PROTOCOL: 'opencode',
      [VOICE_REUSE_ENV]: `opencode:${provider}`,
      QWEN_AUDIO_AGENT_BACKEND_MODEL: model,
      QWEN_AUDIO_REALTIME_PROVIDER: provider,
      QWEN_AUDIO_REALTIME_API_KEY: `${provider}-fixture-key`,
    }
    const projected = backendEnvironment('opencode', { env: source })
    const modelProvider = `qwaudio-${provider}`
    assert.equal(projected[VOICE_REUSE_KEY_ENV], source.QWEN_AUDIO_REALTIME_API_KEY)
    assert.equal(projected.DASHSCOPE_API_KEY, undefined)
    assert.equal(projected.QWEN_AUDIO_REALTIME_API_KEY, undefined)
    assert.equal(projected.OPENCODE_MODEL, `${modelProvider}/${model}`)
    const config = JSON.parse(projected.OPENCODE_CONFIG_CONTENT)
    assert.equal(config.model, projected.OPENCODE_MODEL)
    assert.deepEqual(config.provider[modelProvider].options, {
      baseURL: endpoint, apiKey: `{env:${VOICE_REUSE_KEY_ENV}}`,
    })
    assert.ok(!projected.OPENCODE_CONFIG_CONTENT.includes(source.QWEN_AUDIO_REALTIME_API_KEY))
    for (const overrides of [
      { [VOICE_REUSE_ENV]: 'opencode:dashscope' },
      { QWEN_AUDIO_REALTIME_URL: 'wss://voice-proxy.example/v1/realtime' },
      { QWEN_AUDIO_AGENT_BACKEND_OWNERSHIP: 'external' },
      { [VOICE_REUSE_ENV]: '', [BAILIAN_REUSE_ENV]: 'opencode' },
    ]) {
      const native = backendEnvironment('opencode', { env: { ...source, ...overrides } })
      assert.equal(native[VOICE_REUSE_KEY_ENV], undefined)
      assert.equal(native.OPENCODE_CONFIG_CONTENT, undefined)
    }
  }
})

test('reuse requires a compatible API and leaves independently configured keys available', () => {
  for (const [id, provider] of [
    ['claude', 'openai'], ['codex', 'google'], ['muse', 'stepfun'],
    ['opencode', 'volcengine'], ['qwen', 'speech-to-speech'],
    ['codebuddy', 'openai'], ['qoder', 'dashscope'],
  ]) {
    const source = {
      AGENT_PROTOCOL: id,
      [VOICE_REUSE_ENV]: `${id}:${provider}`,
      QWEN_AUDIO_AGENT_BACKEND_MODEL: 'fixture-model',
      QWEN_AUDIO_REALTIME_PROVIDER: provider,
      QWEN_AUDIO_REALTIME_API_KEY: 'fixture-key',
      ANTHROPIC_API_KEY: 'native-key',
    }
    assert.equal(backendVoiceReuse(id, source), null, `${id} / ${provider}`)
    const projected = backendEnvironment(id, { env: source })
    assert.ok(!Object.values(projected).includes('fixture-key'))
    if (id === 'claude') assert.equal(projected.ANTHROPIC_API_KEY, 'native-key')
  }
})

test('CodeBuddy reuses DashScope independently of its native API key', () => {
  const source = {
    ...env,
    AGENT_PROTOCOL: 'codebuddy',
    [BAILIAN_REUSE_ENV]: 'codebuddy',
    QWEN_AUDIO_AGENT_BACKEND_MODEL: 'qwen3.7-plus',
    CODEBUDDY_API_KEY: 'native-codebuddy-key',
    CODEBUDDY_MODEL_URL: 'https://codebuddy.example',
  }
  const projected = backendEnvironment('codebuddy', { env: source })
  assert.equal(projected.CODEBUDDY_API_KEY, 'native-codebuddy-key')
  assert.equal(projected[CODEBUDDY_BAILIAN_KEY_ENV], 'realtime-secret')
  assert.equal(projected.CODEBUDDY_MODEL_URL, undefined)
  assert.equal(projected.QWEN_AUDIO_REALTIME_API_KEY, undefined)
  for (const overrides of [
    { CODEBUDDY_API_KEY: '' },
    { CODEBUDDY_INTERNET_ENVIRONMENT: 'selfhosted' },
    { CODEBUDDY_DISABLE_CUSTOM_MODELS_FILE: '1' },
  ]) {
    const native = backendEnvironment('codebuddy', { env: { ...source, ...overrides } })
    assert.equal(native[CODEBUDDY_BAILIAN_KEY_ENV], undefined)
    assert.equal(native.CODEBUDDY_MODEL_URL, source.CODEBUDDY_MODEL_URL)
  }
})

test('Muse binds its managed bearer command to the DashScope endpoint', t => {
  const stateDirectory = mkdtempSync(join(tmpdir(), 'qwa-muse-bailian-'))
  t.after(() => rmSync(stateDirectory, { recursive: true, force: true }))
  const source = {
    ...env,
    AGENT_PROTOCOL: 'muse',
    [BAILIAN_REUSE_ENV]: 'muse',
    QWAUDIO_STATE_DIR: stateDirectory,
    QWEN_AUDIO_AGENT_BACKEND_MODEL: 'qwen3.7-plus',
    META_API_KEY: 'test-native-key',
  }
  const profile = createMuseBailianProfile(source, 'darwin')
  profile.prepare()
  const contents = readFileSync(join(profile.env.XDG_CONFIG_HOME, 'muse', 'settings.json'), 'utf8')
  const settings = JSON.parse(contents)
  assert.equal(settings.model, 'qwen3.7-plus')
  assert.equal(settings.endpoint_transport.base_url, 'https://dashscope.aliyuncs.com/compatible-mode/v1')
  assert.match(settings.endpoint_transport.bearer_command.at(-1), /MUSE_QWAUDIO_DASHSCOPE_API_KEY/)
  assert.ok(!contents.includes('realtime-secret'))
  const projected = backendEnvironment('muse', { env: source })
  assert.equal(projected[MUSE_BAILIAN_KEY_ENV], 'realtime-secret')
  assert.equal(projected.META_API_KEY, undefined)
  assert.equal(createMuseBailianProfile({ ...source, [BAILIAN_REUSE_ENV]: '' }), null)
})

test('local managed profiles write only endpoint, model and credential reference', t => {
  const state = mkdtempSync(join(tmpdir(), 'qwa-bailian-test-'))
  const audioKey = 'voice-key-for-local-test'
  const settings = {
    QWAUDIO_STATE_DIR: state,
    AGENT_PROTOCOL: '',
    [BAILIAN_REUSE_ENV]: '',
    QWEN_AUDIO_REALTIME_PROVIDER: 'dashscope',
    QWEN_AUDIO_REALTIME_URL: 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime',
    QWEN_AUDIO_REALTIME_API_KEY: audioKey,
    QWEN_AUDIO_AGENT_BACKEND_MODEL: 'qwen3.7-plus',
    QWEN_AUDIO_AGENT_BACKEND_OWNERSHIP: 'owned',
    CODEBUDDY_API_KEY: 'test-native-codebuddy-key',
    CODEBUDDY_INTERNET_ENVIRONMENT: 'public',
    CODEBUDDY_DISABLE_CUSTOM_MODELS_FILE: '0',
  }
  const previous = Object.fromEntries(Object.keys(settings).map(name => [name, process.env[name]]))
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(state, { recursive: true, force: true })
  })
  Object.assign(process.env, settings)
  const drivers = [
    [piBackendDriver, 'PI_CODING_AGENT_DIR', 'models.json', 'DASHSCOPE_API_KEY'],
    [deepSeekHarnessBackendDriver, 'DSH_HOME', 'bailian.yml', 'DASHSCOPE_API_KEY'],
    [localAcpBackendDrivers.find(driver => driver.id === 'minimax'), 'MINIMAX_DATA_DIR', 'config.yaml', MINIMAX_BAILIAN_KEY_ENV],
    [localAcpBackendDrivers.find(driver => driver.id === 'hermes'), 'HERMES_HOME', 'config.yaml', 'DASHSCOPE_API_KEY'],
    [codeBuddyBackendDriver, 'CODEBUDDY_CONFIG_DIR', 'models.json', CODEBUDDY_BAILIAN_KEY_ENV],
  ]
  for (const [driver, directoryEnv, fileName, keyEnv] of drivers) {
    process.env.AGENT_PROTOCOL = driver.id
    assert.equal(driver.createProfile({ root: state, directory: state }).acpConnection.prepare, undefined)
    process.env[BAILIAN_REUSE_ENV] = driver.id
    const { acpConnection } = driver.createProfile({ root: state, directory: state })
    acpConnection.prepare()
    const content = readFileSync(join(acpConnection.env[directoryEnv], fileName), 'utf8')
    assert.match(content, /https:\/\/dashscope-intl\.aliyuncs\.com\/compatible-mode\/v1/)
    assert.match(content, /qwen3\.7-plus/)
    assert.ok(!content.includes(audioKey), driver.id)
    assert.equal(acpConnection.env[keyEnv], audioKey)
    process.env[BAILIAN_REUSE_ENV] = ''
  }
})

test('generic ACP sends a model credential only after matching an advertised provider', async t => {
  const settings = {
    ACP_COMMAND: 'configured-agent',
    AGENT_PROTOCOL: 'acp',
    [BAILIAN_REUSE_ENV]: 'acp',
    QWEN_AUDIO_REALTIME_PROVIDER: 'dashscope',
    QWEN_AUDIO_REALTIME_URL: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',
    QWEN_AUDIO_REALTIME_API_KEY: 'test-voice-key',
    QWEN_AUDIO_AGENT_BACKEND_MODEL: 'qwen3.7-plus',
    QWEN_AUDIO_AGENT_BACKEND_OWNERSHIP: 'owned',
  }
  const previous = Object.fromEntries(Object.keys(settings).map(name => [name, process.env[name]]))
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  Object.assign(process.env, settings)
  const { acpConnection } = genericAcpBackendDriver.createProfile({ cliPath: settings.ACP_COMMAND })
  assert.ok(!Object.values(acpConnection.env).includes('test-voice-key'))
  const calls = []
  let active
  const connection = { request: async (method, params) => {
    calls.push(method)
    if (method === 'providers/list') {
      return { providers: [{ providerId: 'main', supported: ['openai'], required: true, current: active }] }
    }
    assert.deepEqual(params, {
      providerId: 'main',
      apiType: 'openai',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      headers: { Authorization: 'Bearer test-voice-key' },
    })
    active = { apiType: params.apiType, baseUrl: params.baseUrl }
    return {}
  } }
  await assert.rejects(acpConnection.configure(connection, {}), /未提供供应商配置/)
  assert.deepEqual(calls, [])
  await acpConnection.configure(connection, { agentCapabilities: { providers: {} } })
  assert.deepEqual(calls, ['providers/list', 'providers/set', 'providers/list'])
})
