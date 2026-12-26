import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createContext, runInContext } from 'node:vm'
import {
  COMPUTER_BACKEND, desktopBackendReport, skydiveFrontendAvailable, SKYDIVE_FRONTEND_REQUIRED,
} from '../src/backend/desktop-selection.mjs'
import { backendOptionStates, backendRuntimeReady, backendSelectionAvailable } from '../src/backend/options.mjs'
import { publicComputerSettings } from '../../shared/computer-settings.mjs'

// Exercise the shipped renderer callbacks with isolated DOM/IPC ports. These
// regressions do not launch Electron or change the user's real settings.
const source = readFileSync(new URL('../src/settings.js', import.meta.url), 'utf8')
  .replace(/\r\n/g, '\n')

function sourceBetween(startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start)
  assert.ok(start >= 0 && end > start, `renderer boundary: ${startMarker}`)
  return source.slice(start, end)
}

function element(value = '') {
  const listeners = new Map()
  const classes = new Set()
  return {
    value, disabled: false,
    blur() {},
    classList: {
      toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name) },
      remove(name) { classes.delete(name) },
      contains(name) { return classes.has(name) },
    },
    addEventListener(type, listener) {
      listeners.set(type, [...listeners.get(type) || [], listener])
    },
    async dispatch(type, event = {}) {
      for (const listener of listeners.get(type) || []) {
        await listener({ preventDefault() {}, stopPropagation() {}, ...event })
      }
    },
  }
}

const WAKE = 'CommandOrControl+Shift+Space'
const MIC = 'CommandOrControl+Shift+M'

function fixture({ save = async value => ({
  settings: value,
  realtimeModelCatalogs: {},
  runtime: { gatewayConnected: true },
  wakeShortcutRegistered: true,
  micToggleShortcutRegistered: true,
}) } = {}) {
  const saves = []
  const messages = []
  const registrations = []
  const window = element()
  window.qwenAudioAgentDesktop = {
    async saveSettings(value) { saves.push(value); return save(value) },
    async pauseWakeShortcut() { registrations.push('pause-wake'); return true },
    async resumeWakeShortcut() { registrations.push('resume-wake'); return true },
    async pauseMicToggleShortcut() { registrations.push('pause-mic'); return true },
    async resumeMicToggleShortcut() { registrations.push('resume-mic'); return true },
  }
  const context = createContext({
    window,
    document: { querySelectorAll: () => [] },
    form: element(), submit: element(), gatewayUrl: element('http://127.0.0.1:18888'),
    setupStep: '', installingBackend: '', backendInstall: null,
    openSetupGuide: element(), setupBack: element(), setupExit: element(), setupContinue: element(),
    COMPUTER_BACKEND: 'computer_use', computerSettings: element(), computerFields: [],
    activeBackend: 'none', backendUrl: element(), syncBackendSettings() {},
    backendModel: { closest: () => element() },
    wakeShortcut: element(WAKE), micToggleShortcut: element(MIC),
    recordWakeShortcut: element(), resetWakeShortcut: element(),
    recordMicToggleShortcut: element(), resetMicToggleShortcut: element(),
    defaultWakeShortcut: WAKE, defaultMicToggleShortcut: MIC, macPlatform: false,
    recordingWakeShortcut: false, recordingMicToggleShortcut: false, applying: false,
    settings: {}, realtimeModelCatalogs: {}, realtimeConfigurationPending: false,
    runtime: {}, backendReport: {}, appliedFingerprint: 'saved',
    destinationIsRemote: () => false, backendSelectionAvailable: () => true,
    backendOptionStates: () => [], canReuseVoice: () => false, activeVoiceReuse: () => null, voiceReuseBackend: () => '',
    backendVoiceReuse: '', nativeBackends: new Set(), backendVoiceReuseNote: element(),
    backendUseVoice: element(), voiceReuseOption: () => null,
    needsBackendAuthentication: () => false, renderBackendRecovery() {},
    selectedBackend: () => 'none', fingerprint: () => 'edited',
    formSettings: () => ({ wakeShortcut: WAKE, micToggleShortcut: MIC }),
    t: value => value, friendlyError: error => error.message,
    showMessage: (...args) => messages.push(args), render() {}, renderOrbAppearance() {},
  })
  runInContext([
    sourceBetween('function renderWakeShortcutStatus(', '// 更新状态由主进程推送'),
    sourceBetween('function updateApplyState()', '\nfunction setBackendStatus('),
    sourceBetween("form.addEventListener('submit'", '\nwindow.qwenAudioAgentDesktop.loadSettings()'),
  ].join('\n'), context)
  return { context, saves, messages, registrations }
}

test('settings submit saves before reading the returned shortcut status and releases the busy state', async () => {
  let finishSave
  const ui = fixture({ save: value => new Promise(resolve => {
    finishSave = () => resolve({
      settings: value, realtimeModelCatalogs: {}, runtime: { gatewayConnected: true },
      wakeShortcutRegistered: true, micToggleShortcutRegistered: true,
    })
  }) })
  const pending = ui.context.form.dispatch('submit')
  assert.equal(ui.saves.length, 1)
  assert.equal(ui.context.applying, true)
  assert.equal(ui.context.submit.disabled, true)
  finishSave()
  await pending
  assert.equal(ui.context.applying, false)
  assert.equal(ui.context.submit.disabled, false)
  assert.equal(ui.context.recordWakeShortcut.classList.contains('invalid'), false)
  assert.equal(ui.context.recordMicToggleShortcut.classList.contains('invalid'), false)
  assert.deepEqual(ui.messages.at(-1), ['已应用。', 'success'])
})

test('settings submit respects the actual registration status returned by main', async () => {
  const ui = fixture({ save: async value => ({
    settings: value, runtime: { gatewayConnected: true },
    wakeShortcutRegistered: true, micToggleShortcutRegistered: false,
  }) })
  await ui.context.form.dispatch('submit')
  assert.equal(ui.context.recordWakeShortcut.classList.contains('invalid'), false)
  assert.equal(ui.context.recordMicToggleShortcut.classList.contains('invalid'), true)
  assert.equal(ui.context.applying, false)
})

test('Skydive saves a new key with the displayed endpoint and leaves untouched settings alone', () => {
  const model = { dataset: { computerField: 'computerModel' }, value: '' }
  const base = { dataset: { computerField: 'computerBaseUrl' }, value: '' }
  const key = { dataset: { computerField: 'computerApiKey' }, value: '' }
  const ui = createContext({
    selectedBackend: () => COMPUTER_BACKEND, COMPUTER_BACKEND, destinationIsRemote: () => false,
    computerFields: [model, base, key], settings: publicComputerSettings({ computerSlowModel: 'review' }),
  })
  runInContext(sourceBetween('function computerPatch()', 'const backendModel ='), ui)
  base.value = ui.settings.computerBaseUrl
  model.value = ui.settings.computerModel
  assert.equal(base.value, 'https://dashscope.aliyuncs.com/compatible-mode/v1')
  assert.deepEqual({ ...ui.computerPatch() }, {})
  model.value = 'different-vision-model'
  assert.deepEqual({ ...ui.computerPatch() }, { computerModel: model.value })
  model.value = ui.settings.computerModel
  key.value = 'test-key'
  assert.deepEqual({ ...ui.computerPatch() }, { computerBaseUrl: base.value, computerApiKey: 'test-key' })
  base.value = 'https://example.test/v1'
  assert.equal(ui.computerPatch().computerBaseUrl, base.value)
})

test('a Skydive settings save does not inherit the previous backend connection error', async () => {
  const ui = fixture({ save: async value => ({
    settings: value,
    runtime: { gatewayConnected: true, backend: { connected: false, modelVerification: { state: 'failed' } } },
    wakeShortcutRegistered: true, micToggleShortcutRegistered: true,
  }) })
  ui.context.activeBackend = ui.context.COMPUTER_BACKEND
  await ui.context.form.dispatch('submit')
  assert.deepEqual(ui.messages.at(-1), ['已应用。', 'success'])
})

test('the desktop picker keeps Skydive visible, searchable and separate from the saved Gateway backend', () => {
  const { context: ui } = fixture()
  const voice = { realtimeProvider: 'dashscope', realtimeModel: 'qwen-audio-3.1-live' }
  const rows = []
  Object.assign(ui, {
    desktopBackendReport, skydiveFrontendAvailable, SKYDIVE_FRONTEND_REQUIRED,
    backendOptionStates, backendRuntimeReady, backendSelectionAvailable,
    computerAvailable: true, activeBackend: 'codex', settings: { agentProtocol: 'codex' },
    backendReport: { backends: ['deepseek', 'qwen', 'codex'].map(id => ({ id, ready: true })) },
    backendPickerName: element(), backendPickerTrigger: { dataset: {}, focus() {} },
    backendPickerStatus: element(), backendSearch: element(), backendPickerEmpty: element(),
    realtimeForm: { values: () => voice },
    backendList: { replaceChildren(...items) { rows.splice(0, rows.length, ...items.filter(row => row.id)) } },
    renderBackendRow: state => state, renderBackendConnection() {}, renderBackendInstallStatus() {},
    setBackendPickerOpen() {}, sizeBackendPicker() {},
  })
  ui.document.createElement = element
  runInContext([
    sourceBetween('function selectedBackend()', '\nfunction voiceReuseOption('),
    sourceBetween('function backendSetupLabel(', '\nfunction renderBackendConnection('),
    sourceBetween('function renderBackendOptions(', '\nfunction renderBackendRow('),
    sourceBetween('function selectBackend(', "\nbackendPickerTrigger.addEventListener('click'"),
    sourceBetween('function syncBackendSettings(', '\nwindow.qwenAudioAgentDesktop.onComputerModeChanged'),
  ].join('\n'), ui)
  ui.renderBackendOptions('codex')
  assert.deepEqual(rows.slice(0, 3).map(row => row.id), ['deepseek', COMPUTER_BACKEND, 'none'])
  assert.equal(rows[1].selectable, false)
  assert.equal(ui.backendSetupLabel(rows[1], false), SKYDIVE_FRONTEND_REQUIRED)
  voice.realtimeModel = 'qwen-audio-3.1-realtime-plus'
  for (const search of ['SkyDive', 'computer use', '桌面控制', '电脑控制', '电脑操作']) {
    ui.backendSearch.value = search
    ui.renderBackendOptions('codex')
    assert.deepEqual(rows.map(row => row.id), [COMPUTER_BACKEND])
    assert.equal(rows[0].selectable, true)
  }
  ui.selectBackend(COMPUTER_BACKEND)
  assert.equal(ui.backendPickerName.textContent, 'Skydive')
  assert.equal(ui.computerSettings.hidden, false)
  assert.equal(ui.submit.disabled, false)
  ui.syncBackendSettings({ computerAvailable: true, activeBackend: COMPUTER_BACKEND })
  ui.renderBackendOptions(ui.activeBackend)
  assert.equal(ui.selectedBackend(), COMPUTER_BACKEND)
  assert.equal(ui.settings.agentProtocol, 'codex')
  ui.syncBackendSettings({ computerAvailable: false, activeBackend: 'codex' })
  ui.renderBackendOptions(ui.activeBackend)
  assert.equal(ui.selectedBackend(), 'codex')
  assert.equal(rows.some(row => row.id === COMPUTER_BACKEND), false)
})

for (const [message, invalid] of [
  ['这个语音开关快捷键已被其他应用占用，请选择另一个', 'mic'],
  ['这个显示快捷键已被其他应用占用，请选择另一个', 'wake'],
  ['Unable to write settings', null],
]) {
  test(`settings submit recovers after failure and marks only the relevant field: ${invalid || 'save'}`, async () => {
    const ui = fixture({ save: async () => { throw new Error(message) } })
    await ui.context.form.dispatch('submit')
    assert.equal(ui.saves.length, 1)
    assert.equal(ui.context.applying, false)
    assert.equal(ui.context.submit.disabled, false)
    assert.equal(ui.context.recordWakeShortcut.classList.contains('invalid'), invalid === 'wake')
    assert.equal(ui.context.recordMicToggleShortcut.classList.contains('invalid'), invalid === 'mic')
    assert.deepEqual(ui.messages.at(-1), [message, 'error'])
  })
}

for (const [first, second] of [['MicToggle', 'Wake'], ['Wake', 'MicToggle']]) {
  test(`shortcut recording is exclusive when switching from ${first} to ${second}`, async () => {
    const ui = fixture()
    await ui.context[`record${first}Shortcut`].dispatch('click')
    assert.equal(ui.context.submit.disabled, true)
    await ui.context[`record${second}Shortcut`].dispatch('click')
    assert.equal(ui.context[`recording${first}Shortcut`], false)
    assert.equal(ui.context[`recording${second}Shortcut`], true)
    assert.equal(ui.context.submit.disabled, true)
    await ui.context.window.dispatch('keydown', { key: 'k', ctrlKey: true, altKey: true })
    assert.equal(ui.context.wakeShortcut.value, second === 'Wake' ? 'CommandOrControl+Alt+K' : WAKE)
    assert.equal(ui.context.micToggleShortcut.value, second === 'MicToggle' ? 'CommandOrControl+Alt+K' : MIC)
    assert.equal(ui.context.submit.disabled, false)
    assert.deepEqual(ui.registrations, first === 'MicToggle'
      ? ['pause-mic', 'resume-mic', 'pause-wake', 'resume-wake']
      : ['pause-wake', 'resume-wake', 'pause-mic', 'resume-mic'])
  })
}

test('canceling microphone shortcut recording keeps the value and restores registration', async () => {
  const ui = fixture()
  await ui.context.recordMicToggleShortcut.dispatch('click')
  assert.equal(ui.context.submit.disabled, true)
  await ui.context.window.dispatch('keydown', { key: 'Escape' })
  assert.equal(ui.context.recordingMicToggleShortcut, false)
  assert.equal(ui.context.micToggleShortcut.value, MIC)
  assert.equal(ui.context.submit.disabled, false)
  assert.deepEqual(ui.registrations, ['pause-mic', 'resume-mic'])
})
