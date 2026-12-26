import assert from 'node:assert/strict'
import test from 'node:test'
import {
  backendOptionStates,
  backendSelectionAvailable,
  backendRuntimePhase,
  backendRuntimeReady,
  initialBackendSelection,
} from '../src/backend/options.mjs'

function report(backends) {
  return { selected: '', readOnly: true, backends }
}

function backend(overrides) {
  return {
    id: 'x',
    label: 'X',
    ready: false,
    selected: false,
    issues: [],
    install: { supported: false },
    ...overrides,
  }
}

test('always offers the none option first, even without a report', () => {
  const states = backendOptionStates(null)
  assert.deepEqual(states, [{
    id: 'none',
    label: '不使用后台 Agent',
    ready: true,
    selectable: true,
    installable: false,
    requiresConfirmation: false,
    configurationRequired: false,
    configurable: false,
    reason: '',
    title: '',
  }])
})

test('softly prefers Qwen Code only during first-run desktop setup', () => {
  assert.equal(initialBackendSelection({
    configuredBackend: 'none',
    firstRun: true,
  }), 'qwen')
  assert.equal(initialBackendSelection({
    configuredBackend: 'none',
    firstRun: false,
  }), 'none')
  assert.equal(initialBackendSelection({
    configuredBackend: 'opencode',
    firstRun: true,
  }), 'opencode')
})

test('orders Qwen Code first without adding a recommendation state', () => {
  const states = backendOptionStates(report([
    backend({ id: 'opencode', label: 'OpenCode', ready: true }),
    backend({ id: 'pi', label: 'Pi', ready: true }),
    backend({ id: 'qwen', label: 'Qwen Code', ready: true }),
  ]))
  assert.deepEqual(states.map(state => state.id), [
    'none', 'qwen', 'opencode', 'pi',
  ])
  assert.equal('recommended' in states[1], false)
})

test('requires the preferred backend to be configured before applying', () => {
  assert.equal(backendSelectionAvailable(null, 'none'), true)
  assert.equal(backendSelectionAvailable(null, 'qwen'), false)
  assert.equal(backendSelectionAvailable(report([
    backend({ id: 'qwen', ready: false }),
  ]), 'qwen'), false)
  assert.equal(backendSelectionAvailable(report([
    backend({
      id: 'qwen',
      ready: true,
      onboarding: {
        configuration: { required: true, status: 'unauthenticated' },
      },
    }),
  ]), 'qwen'), false)
  assert.equal(backendSelectionAvailable(report([
    backend({
      id: 'qwen',
      ready: true,
      onboarding: {
        configuration: { required: false, status: 'authenticated' },
      },
    }),
  ]), 'qwen'), true)
})

test('ready backends are selectable and never installable', () => {
  const states = backendOptionStates(report([
    backend({
      id: 'opencode',
      label: 'OpenCode',
      ready: true,
      install: { supported: true, requiresConfirmation: false, steps: [] },
    }),
  ]))
  assert.deepEqual(states[1], {
    id: 'opencode',
    label: 'OpenCode',
    ready: true,
    selectable: true,
    installable: false,
    installLabel: '安装',
    requiresConfirmation: false,
    configurationRequired: false,
    configurationReady: false,
    configurable: false,
    configurationLabel: '配置',
    configurationHint: '',
    onboardingState: 'installed',
    statusLabel: '已安装',
    reason: '',
    title: '',
  })
})

test('passes external service capabilities to the renderer state', () => {
  const states = backendOptionStates(report([
    backend({
      id: 'openclaw',
      label: 'OpenClaw',
      ready: true,
      externalService: {
        supported: true,
        defaultBaseUrl: 'http://127.0.0.1:18789',
        credential: true,
      },
    }),
  ]))
  assert.deepEqual(states[1].externalService, {
    supported: true,
    defaultBaseUrl: 'http://127.0.0.1:18789',
    credential: true,
  })
})

test('unavailable installable backends show a short reason and full title', () => {
  const states = backendOptionStates(report([
    backend({
      id: 'claude',
      label: 'Claude Code',
      issues: ['未找到 Claude Code，请先安装并完成原生配置'],
      install: { supported: true, requiresConfirmation: false, steps: [{ component: 'backend' }] },
    }),
  ]))
  assert.equal(states[1].label, 'Claude Code')
  assert.equal(states[1].selectable, false)
  assert.equal(states[1].installable, true)
  assert.equal(states[1].reason, '未安装')
  assert.equal(states[1].title, '未找到 Claude Code，请先安装并完成原生配置')
})

test('script-based installs mark the row as requiring confirmation', () => {
  const states = backendOptionStates(report([
    backend({
      id: 'hermes',
      label: 'Hermes',
      issues: ['未找到 Hermes'],
      install: { supported: true, requiresConfirmation: true, steps: [{ component: 'backend' }] },
    }),
  ]))
  assert.equal(states[1].installable, true)
  assert.equal(states[1].requiresConfirmation, true)
})

test('offers backend-owned configuration only after an Agent is installed', () => {
  const states = backendOptionStates(report([
    backend({
      id: 'qoder',
      ready: true,
      onboarding: {
        state: 'configuration-required',
        configuration: {
          required: true,
          status: 'unauthenticated',
          actionAvailable: true,
          action: {
            kind: 'terminal',
            label: '配置',
            hint: '完成官方配置',
          },
        },
      },
    }),
    backend({
      id: 'codebuddy',
      ready: true,
      onboarding: { configuration: { required: false, action: null } },
    }),
  ]))
  assert.equal(states[1].configurationRequired, true)
  assert.equal(states[1].configurable, true)
  assert.equal(states[1].configurationLabel, '配置')
  assert.equal(states[1].configurationHint, '完成官方配置')
  assert.equal(states[1].statusLabel, '待配置')
  assert.equal(states[2].configurationRequired, false)
  assert.equal(states[2].configurable, false)
})

test('offers configuration when backend-owned status is inconclusive', () => {
  const states = backendOptionStates(report([
    backend({
      id: 'kimi',
      ready: true,
      onboarding: {
        configuration: {
          required: false,
          actionAvailable: true,
          status: 'unknown',
          action: { kind: 'terminal', label: '配置' },
        },
      },
    }),
  ]))
  assert.equal(states[1].configurable, true)
  assert.equal(states[1].configurationLabel, '配置')
  assert.equal(states[1].statusLabel, '已安装')
})

test('reports a positively authenticated installed backend as ready', () => {
  const states = backendOptionStates(report([
    backend({
      id: 'pi',
      ready: true,
      onboarding: {
        configuration: {
          required: false,
          actionAvailable: false,
          status: 'authenticated',
          action: { kind: 'terminal', label: '配置' },
        },
      },
    }),
  ]))
  assert.equal(states[1].configurationReady, true)
  assert.equal(states[1].configurable, false)
  assert.equal(states[1].statusLabel, '已就绪')
})

test('does not expose the generic ACP backend in desktop options', () => {
  const states = backendOptionStates(report([
    backend({
      id: 'acp',
      label: 'ACP Agent',
      issues: ['ACP_COMMAND 指定的命令不可用：missing-agent'],
      install: {
        supported: false,
        reason: '通用 ACP 后台需自行安装，并通过 ACP_COMMAND 配置',
      },
    }),
  ]))
  assert.equal(states.length, 1)
  assert.equal(states[0].id, 'none')
})

test('missing install information falls back to not installable', () => {
  const states = backendOptionStates(report([
    {
      id: 'qoder',
      label: 'Qoder',
      ready: false,
      selected: false,
      issues: ['未找到 Qoder CLI'],
    },
  ]))
  assert.equal(states[1].installable, false)
  assert.equal(states[1].reason, '未安装')
})

test('keeps the selected backend selectable even when unavailable', () => {
  const states = backendOptionStates(report([
    backend({
      id: 'claude',
      selected: true,
      issues: ['未找到 Claude Code，请先安装并完成原生配置'],
      install: { supported: true, requiresConfirmation: false, steps: [{ component: 'backend' }] },
    }),
  ]))
  assert.equal(states[1].selectable, true)
  assert.equal(states[1].installable, true)
})

test('never reports an uninstalled backend ready from a stale runtime alone', () => {
  assert.equal(backendRuntimeReady({ id: 'codebuddy', ready: false }, {
    selectedBackend: 'codebuddy',
    runtimeBackend: { connected: true },
  }), false)
  assert.equal(backendRuntimeReady({ id: 'codebuddy', ready: true }, {
    selectedBackend: 'codebuddy',
    runtimeBackend: { connected: true },
  }), true)
  assert.equal(backendRuntimeReady({
    id: 'codebuddy',
    ready: true,
    configurationRequired: true,
  }, {
    selectedBackend: 'codebuddy',
    runtimeBackend: { connected: true },
  }), false)
})

test('distinguishes adapter-only installation from incompatible existing hosts', () => {
  const states = backendOptionStates(report([
    backend({ id: 'codex', install: { supported: true, steps: [{ component: 'adapter' }] } }),
    backend({ id: 'deepseek', issues: ['低于最低版本'], install: { supported: true, steps: [] } }),
  ]))
  assert.equal(states.find(item => item.id === 'codex').installLabel, '安装适配器')
  assert.equal(states.find(item => item.id === 'codex').installable, true)
  assert.equal(states.find(item => item.id === 'deepseek').installable, false)
  assert.equal(states.find(item => item.id === 'deepseek').statusLabel, '版本不兼容')
})

test('keeps installation, configuration, and runtime phases separate', () => {
  assert.equal(backendRuntimePhase({
    ready: true,
    configurationRequired: true,
  }, {
    connected: false,
    error: 'ACP connection closed',
  }), 'configuration-required')
  assert.equal(backendRuntimePhase({
    ready: true,
    configurationRequired: false,
  }, {
    connected: false,
    error: 'native backend failed',
  }), 'connection-failed')
  assert.equal(backendRuntimePhase({ ready: true }, {
    connected: true,
  }), 'connected')
  assert.equal(backendRuntimePhase({ ready: true }, {
    connected: false,
    status: 'starting',
    code: 'BACKEND_STARTING',
    error: 'OpenClaw Gateway 正在启动',
  }), 'starting')
  assert.equal(backendRuntimePhase({ ready: true }, null), 'not-configured')
})

test('classifies issue texts into short reasons', () => {
  const cases = [
    ['PATH 中未找到 OpenCode', '未安装'],
    ['未找到 Kimi Code，请先安装并完成原生配置', '未安装'],
    ['OpenCode 1.17.9 低于最低版本 1.18.0', '版本不兼容'],
    ['Kimi Code 版本不兼容；自动部署需要 DASHSCOPE_API_KEY', '版本不兼容'],
    ['无法确认 Kimi Code 版本', '版本不兼容'],
    ['缺少 DASHSCOPE_API_KEY 和 QWEN_AUDIO_AGENT_BACKEND_MODEL', '缺少百炼配置'],
    ['缺少 claude-code-acp，并且 npx 不可用', '需要 ACP 适配器'],
    ['ACP_COMMAND 指定的命令不可用：missing-agent', '需要配置'],
    ['', '当前不可用'],
  ]
  for (const [issue, reason] of cases) {
    const states = backendOptionStates(report([
      backend({ issues: [issue] }),
    ]))
    assert.equal(states[1].reason, reason, issue)
  }
})

test('preserves an env-selected ACP backend without claiming it is ready', () => {
  for (const ready of [true, false]) {
    const detection = report([backend({
      id: 'acp', label: 'ACP Agent', selected: true, ready,
      issues: ready ? [] : ['ACP_COMMAND 指定的命令不可用：missing-agent'],
    })])
    const state = backendOptionStates(detection).find(item => item.id === 'acp')
    assert.ok(state)
    assert.equal(state.selectable, true)
    assert.equal(state.ready, ready)
    assert.equal(state.installable, false)
    assert.equal(backendSelectionAvailable(detection, 'acp'), ready)
  }
})

test('offers an already configured generic ACP command even when another backend is selected', () => {
  const detection = report([backend({ id: 'acp', ready: true })])
  assert.equal(backendOptionStates(detection).some(item => item.id === 'acp'), true)
  assert.equal(backendSelectionAvailable(detection, 'acp'), true)
})

test('Computer Use is a selectable desktop backend only on supported Gateways', async () => {
  const { desktopBackendReport, COMPUTER_BACKEND } = await import('../src/backend/desktop-selection.mjs')
  const base = report([backend({ id: 'codex', ready: true })])
  const voice = { realtimeProvider: 'dashscope', realtimeModel: 'qwen-audio-3.1-realtime-plus' }
  const available = desktopBackendReport(base, true, voice)
  const refreshed = desktopBackendReport(available, true, voice)
  const rows = backendOptionStates(refreshed).filter(row => row.id === COMPUTER_BACKEND)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].installable, false)
  assert.equal(rows[0].voiceReuseAvailable, false)
  assert.equal(backendSelectionAvailable(available, COMPUTER_BACKEND), true)
  assert.deepEqual(desktopBackendReport(available, false), base)
})

test('only the Qwen Audio Realtime adapter and model can select Skydive', async () => {
  const { desktopBackendReport, COMPUTER_BACKEND } = await import('../src/backend/desktop-selection.mjs')
  const { supportsSkydiveFrontend } = await import('../../shared/computer-settings.mjs')
  const base = report([backend({ id: 'codex', ready: true })])
  for (const [realtimeProvider, realtimeModel, enabled] of [
    ['dashscope', 'qwen-audio-3.1-realtime-plus', true],
    ['dashscope', 'qwen-audio-3.0-realtime-flash', true],
    ['dashscope-live', 'qwen-audio-3.1-live', false],
    ['dashscope', 'qwen-audio-3.1-live', false],
    ['dashscope', 'qwen3.8-omni-flash-realtime', false],
    ['openai', 'gpt-live-1', false],
    ['dashscope', 'qwen-audio-unknown-realtime-fake', false],
    ['dashscope', undefined, false],
  ]) {
    assert.equal(supportsSkydiveFrontend(realtimeProvider, realtimeModel), enabled)
    const options = desktopBackendReport(base, true, { realtimeProvider, realtimeModel })
    assert.equal(backendSelectionAvailable(options, COMPUTER_BACKEND), enabled)
    assert.equal(backendSelectionAvailable(options, 'codex'), true)
    assert.equal(backendOptionStates(options).find(row => row.id === COMPUTER_BACKEND).selectable, enabled)
  }
})

test('Skydive validates the visual endpoint and credential together only at activation', async () => {
  const { validateSkydiveSettings } = await import('../src/backend/desktop-selection.mjs')
  const { computerModelConnection } = await import('../../shared/computer-settings.mjs')
  const voice = { realtimeProvider: 'dashscope', realtimeModel: 'qwen-audio-3.1-realtime-flash' }
  const env = { DASHSCOPE_BASE_URL: 'https://example.test/v1/', DASHSCOPE_API_KEY: 'base-only' }
  assert.deepEqual(computerModelConnection({ DASHSCOPE_API_KEY: 'bailian' }), {
    base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', key: 'bailian',
  })
  assert.doesNotThrow(() => validateSkydiveSettings(voice, env))
  assert.deepEqual(computerModelConnection(env), { base: 'https://example.test/v1', key: 'base-only' })
  assert.throws(() => validateSkydiveSettings({ ...voice, realtimeModel: 'qwen-audio-3.1-live' }, env), /Qwen Audio Realtime/)
  assert.throws(() => validateSkydiveSettings(voice, {}), /API Key/)
  assert.throws(() => validateSkydiveSettings(voice, { ...env, QWEN_AUDIO_COMPUTER_BASE_URL: 'https://other.test' }), /API Key/)
  assert.throws(() => validateSkydiveSettings(voice, { ...env, QWEN_AUDIO_COMPUTER_API_KEY: 'different' }), /API Key/)
  assert.throws(() => validateSkydiveSettings(voice, { ...env, DASHSCOPE_BASE_URL: 'http://insecure.test' }), /HTTPS/)
})

test('desktop shortcut restores the latest non-computer choice, including voice only', async () => {
  const { createDesktopSelection, COMPUTER_BACKEND } = await import('../src/backend/desktop-selection.mjs')
  const selection = createDesktopSelection('codex', true)
  assert.equal(selection.computer, true)
  for (const id of ['codex', 'none', 'llm']) {
    selection.select(id)
    selection.select(COMPUTER_BACKEND)
    selection.select(COMPUTER_BACKEND)
    assert.equal(selection.current, COMPUTER_BACKEND)
    selection.select(selection.previous)
    assert.equal(selection.current, id)
    assert.equal(selection.computer, false)
  }
})
