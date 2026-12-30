import {
  COMPUTER_BACKEND, desktopBackendReport, skydiveFrontendAvailable, SKYDIVE_FRONTEND_REQUIRED,
} from './backend/desktop-selection.mjs'
import {
  backendOptionStates,
  backendSelectionAvailable,
  backendRuntimePhase,
  backendRuntimeReady,
  initialBackendSelection,
} from './backend/options.mjs'
import {
  gatewayStatusLabel,
  realtimeConnectionStatus,
  realtimeRuntimeLabel,
  realtimeStatusLabel,
} from './realtime-status.mjs'
import { realtimeSettingsValues } from '../../shared/realtime-provider-definitions.mjs'
import { backendDefinition } from '../../shared/backend/catalog.mjs'
import { backendVoiceConnection, voiceReuseBackend } from '../../shared/backend/voice-reuse.mjs'
import { createRealtimeSettingsForm } from './realtime-settings-form.mjs'
import { updaterButtonState, updaterStatusText } from './update-status.mjs'
import { isLoopbackUrl } from './security.mjs'
import {
  desktopTranslator,
  effectiveDesktopLanguage,
  localizeDesktopDocument,
  localizeDesktopError,
} from './i18n.mjs'

const form = document.querySelector('#settings-form')
const gatewayUrl = document.querySelector('#gateway-url')
const orbSkinSelect = document.querySelector('#orb-style')
const importSkinButton = document.querySelector('#import-skin')
const removeSkinButton = document.querySelector('#remove-skin')
const autoHideSeconds = document.querySelector('#auto-hide-seconds')
const wakeShortcut = document.querySelector('#wake-shortcut')
const recordWakeShortcut = document.querySelector('#record-wake-shortcut')
const resetWakeShortcut = document.querySelector('#reset-wake-shortcut')
const micToggleShortcut = document.querySelector('#mic-toggle-shortcut')
const recordMicToggleShortcut = document.querySelector(
  '#record-mic-toggle-shortcut',
)
const resetMicToggleShortcut = document.querySelector(
  '#reset-mic-toggle-shortcut',
)
const wakeWordEnabled = document.querySelector('#wake-word-enabled')
const wakeWord = document.querySelector('#wake-word')
const resetWakeWord = document.querySelector('#reset-wake-word')
const wakeWordHint = document.querySelector('#wake-word-hint')
const desktopLanguage = document.querySelector('#desktop-language')
const backendList = document.querySelector('#backend-list')
const backendPicker = document.querySelector('.backend-picker')
const backendPickerTrigger = document.querySelector('#backend-picker-trigger')
const backendPickerPopover = document.querySelector('#backend-picker-popover')
const backendPickerName = document.querySelector('#backend-picker-name')
const backendPickerStatus = document.querySelector('#backend-picker-status')
const backendPickerEmpty = document.querySelector('#backend-picker-empty')
const backendInstallStatus = document.querySelector('#backend-install-status')
const backendInstallTitle = document.querySelector('#backend-install-title')
const backendInstallDetail = document.querySelector('#backend-install-detail')
const backendInstallRetry = document.querySelector('#backend-install-retry')
const setupInstalledBackend = document.querySelector('#setup-installed-backend')
const backendSearch = document.querySelector('#backend-search')
const refreshBackends = document.querySelector('#refresh-backends')
const settingsFooter = form.querySelector('footer')
const computerFields = [...document.querySelectorAll('[data-computer-field]')]
const computerSettings = document.querySelector('#computer-settings')
let computerAvailable = false
let activeBackend = 'none'
function computerPatch() {
  if (!settings || selectedBackend() !== COMPUTER_BACKEND || destinationIsRemote()) return {}
  const patch = {}
  for (const input of computerFields) {
    const field = input.dataset.computerField
    const value = input.value.trim()
    if (value !== String(settings[field] ?? '') || settings.invalidComputerFields?.includes(field)) {
      patch[field] = value
    }
  }
  // Save a newly entered key with the endpoint shown, even if it was prefilled.
  if (patch.computerApiKey) patch.computerBaseUrl ??= settings.computerBaseUrl
  return patch
}

const backendModel = document.querySelector('#backend-model')
const backendVoiceReuseNote = document.querySelector('#backend-voice-reuse')
const backendUseVoice = document.querySelector('#backend-use-voice')
const backendRecovery = document.querySelector('#backend-recovery')
const backendRecoveryMessage = document.querySelector('#backend-recovery-message')
const backendChangeModel = document.querySelector('#backend-change-model')
const backendManualRecovery = document.querySelector('#backend-manual-recovery')
const backendVoiceOnly = document.querySelector('#backend-voice-only')
const backendOwnership = document.querySelector('#backend-ownership')
const backendUrl = document.querySelector('#backend-url')
const backendCredential = document.querySelector('#backend-credential')
const backendConnectionRow = document.querySelector('.backend-connection-row')
const backendUrlRow = document.querySelector('.backend-url-row')
const backendCredentialRow = document.querySelector('.backend-credential-row')
const nodePathInput = document.querySelector('#node-path')
const applyNodePath = document.querySelector('#apply-node-path')
const nodePathRow = document.querySelector('.node-path-row')
const message = document.querySelector('#message')
const currentRealtime = document.querySelector('#current-realtime')
const currentGateway = document.querySelector('#current-gateway')
const currentBackend = document.querySelector('#current-backend')
const updaterStatus = document.querySelector('#updater-status')
const checkUpdates = document.querySelector('#check-updates')
const openLogs = document.querySelector('#open-logs')
const submit = document.querySelector('#apply-settings')
const settingsTabs = [...document.querySelectorAll('[data-settings-tab]')]
const settingsPanels = [...document.querySelectorAll('[data-settings-panel]')]
const setupGuide = document.querySelector('#setup-guide')
const setupProgress = document.querySelector('#setup-progress')
const setupPanels = [...document.querySelectorAll('[data-setup-panel]')]
const settingsChrome = ['#settings-header', '#runtime-status', '.settings-tabs', '#settings-groups']
  .map(selector => document.querySelector(selector))
const setupContinue = document.querySelector('#setup-continue')
const setupExit = document.querySelector('#setup-exit')
const setupBack = document.querySelector('#setup-back')
const setupVoiceOnly = document.querySelector('#setup-voice-only')
const openSetupGuide = document.querySelector('#open-setup-guide')
const gatewayDetails = document.querySelector('#setup-gateway')
const permissionList = document.querySelector('#desktop-permissions')
const permissionError = document.querySelector('#permission-error')
const accessibilityRecovery = document.querySelector('#accessibility-recovery')
const screenRecovery = document.querySelector('#screen-recovery')
const permissionRows = [...permissionList.querySelectorAll('[data-desktop-permission]')]
const setupControls = [
  ['.realtime-settings-card', '#setup-voice-controls'],
  ['.backend-settings-card', '#setup-backend-controls'],
  ['#gateway-settings-row', '#setup-gateway'],
  ['#desktop-permissions', '#setup-permissions-controls'],
].map(([source, destination]) => {
  const control = document.querySelector(source)
  return {
    control,
    parent: control.parentElement,
    next: control.nextElementSibling,
    destination: document.querySelector(destination),
  }
})

function renderOrbAppearance(appearance) {
  document.body.dataset.orbSkin = appearance?.skin || 'fluid'
  if (appearance?.skinColor) document.body.style.setProperty('--orb-skin-color', appearance.skinColor)
  else document.body.style.removeProperty('--orb-skin-color')
}

window.qwenAudioAgentDesktop.onSettingsOrbAppearance(renderOrbAppearance)

let setupStep = ''
let permissionRequest = ''
let permissionRead = 0
let accessibilitySettingsOpened = false
let screenSettingsOpened = false

const systemLanguage = new URLSearchParams(window.location.search).get('systemLanguage') || navigator.language
let translate = desktopTranslator('auto', systemLanguage)
const t = (text, params) => translate(text, params)

function applyLanguage(value) {
  translate = desktopTranslator(value, systemLanguage)
  const effective = effectiveDesktopLanguage(value, systemLanguage)
  localizeDesktopDocument(document, translate, effective)
  document.title = t(setupStep ? '设置向导' : '设置')
}

applyLanguage('auto')

let settings
// Read-only main-process snapshot, separate from editable settings/drafts.
let realtimeModelCatalogs
let realtimeConfigurationPending = false
let skins = []
let runtime
let backendReport = null
let pendingBackendConfiguration = ''
let backendVoiceReuse = ''
let nativeBackends = new Set()
let appliedFingerprint = ''
let applying = false
let refreshingRuntime = false
let recordingMicToggleShortcut = false
let updaterState = null
const defaultMicToggleShortcut = 'CommandOrControl+Shift+M'
let startupError = null
let recordingWakeShortcut = false
const defaultWakeShortcut = 'CommandOrControl+Shift+Space'
const defaultWakeWord = '你好千问'
const macPlatform = /Mac|iPhone|iPad/.test(navigator.platform)

const realtimeForm = createRealtimeSettingsForm({
  pickerRoot: document.querySelector('#realtime-provider'),
  panel: document.querySelector('#realtime-settings-panel'),
  translate: t,
  openExternal: url => window.qwenAudioAgentDesktop.openExternal(url),
  onChange: refreshBackendVoiceReuse,
})

function selectSettingsTab(value, { focus = false } = {}) {
  const selected = settingsTabs.some(tab => !tab.hidden && tab.dataset.settingsTab === value)
    ? value
    : 'voice'
  for (const tab of settingsTabs) {
    const active = tab.dataset.settingsTab === selected
    tab.classList.toggle('active', active)
    tab.setAttribute('aria-selected', String(active))
    tab.tabIndex = active ? 0 : -1
    if (active && focus) tab.focus()
  }
  for (const panel of settingsPanels) {
    panel.hidden = panel.dataset.settingsPanel !== selected
  }
  if (selected !== 'backend') setBackendPickerOpen(false)
  localStorage.setItem('qwen-audio-agent.settings-tab', selected)
  if (settings && selected === 'app') void refreshPermissions()
}

for (const tab of settingsTabs) {
  tab.addEventListener('click', () => selectSettingsTab(tab.dataset.settingsTab))
  tab.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return
    event.preventDefault()
    const visible = settingsTabs.filter(item => !item.hidden)
    const current = visible.indexOf(tab)
    const offset = event.key === 'ArrowRight' ? 1 : -1
    const next = (current + offset + visible.length) % visible.length
    selectSettingsTab(visible[next].dataset.settingsTab, { focus: true })
  })
}
selectSettingsTab(localStorage.getItem('qwen-audio-agent.settings-tab'))

function renderWakeShortcutStatus(registered) {
  recordWakeShortcut.classList.toggle('invalid', registered === false)
  recordWakeShortcut.title = registered === false
    ? t('这个显示快捷键已被其他应用占用，点击重新设置')
    : t('点击后按下新的快捷键')
}

function wakeShortcutLabel(value, fallback = defaultWakeShortcut) {
  const labels = {
    CommandOrControl: macPlatform ? 'Command' : 'Ctrl',
    Alt: macPlatform ? 'Option' : 'Alt',
    Shift: 'Shift',
    Space: 'Space',
    Up: 'Arrow Up',
    Down: 'Arrow Down',
    Left: 'Arrow Left',
    Right: 'Arrow Right',
  }
  return String(value || fallback)
    .split('+')
    .map(part => labels[part] || part)
    .join(' + ')
}

const micToggleShortcutLabel = value => (
  wakeShortcutLabel(value, defaultMicToggleShortcut)
)

function renderWakeShortcut() {
  recordWakeShortcut.textContent = recordingWakeShortcut
    ? t('请按快捷键…')
    : wakeShortcutLabel(wakeShortcut.value)
  recordWakeShortcut.classList.toggle('recording', recordingWakeShortcut)
  resetWakeShortcut.hidden = wakeShortcut.value === defaultWakeShortcut
}

async function restoreWakeShortcutRegistration() {
  try {
    const registered = await window.qwenAudioAgentDesktop.resumeWakeShortcut()
    renderWakeShortcutStatus(registered)
  } catch {
    renderWakeShortcutStatus(false)
  }
}

function capturedWakeShortcut(event) {
  let key = event.key
  if (key === ' ') key = 'Space'
  if (key.startsWith('Arrow')) key = key.slice(5)
  if (key.length === 1 && /^[a-z0-9]$/i.test(key)) key = key.toUpperCase()
  const functionKey = /^F(?:[1-9]|1\d|2[0-4])$/.test(key)
  const regularKey = (
    key === 'Space'
    || /^[A-Z0-9]$/.test(key)
    || ['Up', 'Down', 'Left', 'Right'].includes(key)
  )
  if (!functionKey && !regularKey) return ''
  const command = event.metaKey || event.ctrlKey
  if (!functionKey && !command && !event.altKey) return ''
  const shortcut = [
    command ? 'CommandOrControl' : '',
    event.altKey ? 'Alt' : '',
    event.shiftKey ? 'Shift' : '',
    key,
  ].filter(Boolean).join('+')
  if (['CommandOrControl+Q', 'CommandOrControl+W'].includes(shortcut)) {
    return ''
  }
  return shortcut
}

function renderMicToggleShortcutStatus(registered) {
  recordMicToggleShortcut.classList.toggle('invalid', registered === false)
  recordMicToggleShortcut.title = registered === false
    ? t('这个麦克风快捷键已被其他应用占用，点击重新设置')
    : t('点击后按下新的快捷键')
}

function renderMicToggleShortcut() {
  recordMicToggleShortcut.textContent = recordingMicToggleShortcut
    ? t('请按快捷键…')
    : micToggleShortcutLabel(micToggleShortcut.value)
  recordMicToggleShortcut.classList.toggle('recording', recordingMicToggleShortcut)
  resetMicToggleShortcut.hidden = micToggleShortcut.value === defaultMicToggleShortcut
}

async function restoreMicToggleShortcutRegistration() {
  try {
    const registered = await window.qwenAudioAgentDesktop.resumeMicToggleShortcut()
    renderMicToggleShortcutStatus(registered)
  } catch {
    renderMicToggleShortcutStatus(false)
  }
}

async function stopWakeShortcutRecording() {
  if (!recordingWakeShortcut) return
  recordingWakeShortcut = false
  renderWakeShortcut()
  updateApplyState()
  await restoreWakeShortcutRegistration()
}

async function stopMicToggleShortcutRecording() {
  if (!recordingMicToggleShortcut) return
  recordingMicToggleShortcut = false
  renderMicToggleShortcut()
  updateApplyState()
  await restoreMicToggleShortcutRegistration()
}

recordWakeShortcut.addEventListener('click', async () => {
  if (recordingWakeShortcut) {
    recordingWakeShortcut = false
    renderWakeShortcut()
    updateApplyState()
    await restoreWakeShortcutRegistration()
    return
  }
  await stopMicToggleShortcutRecording()
  try {
    await window.qwenAudioAgentDesktop.pauseWakeShortcut()
    recordingWakeShortcut = true
    recordWakeShortcut.blur()
    renderWakeShortcut()
    updateApplyState()
  } catch (error) {
    showMessage(friendlyError(error, t('无法开始录制显示快捷键')), 'error')
  }
})

resetWakeShortcut.addEventListener('click', () => {
  const wasRecording = recordingWakeShortcut
  recordingWakeShortcut = false
  wakeShortcut.value = defaultWakeShortcut
  recordWakeShortcut.classList.remove('invalid')
  showMessage('')
  renderWakeShortcut()
  updateApplyState()
  if (wasRecording) void restoreWakeShortcutRegistration()
})

recordMicToggleShortcut.addEventListener('click', async () => {
  if (recordingMicToggleShortcut) {
    recordingMicToggleShortcut = false
    renderMicToggleShortcut()
    updateApplyState()
    await restoreMicToggleShortcutRegistration()
    return
  }
  await stopWakeShortcutRecording()
  try {
    await window.qwenAudioAgentDesktop.pauseMicToggleShortcut()
    recordingMicToggleShortcut = true
    recordMicToggleShortcut.blur()
    renderMicToggleShortcut()
    updateApplyState()
  } catch (error) {
    showMessage(friendlyError(error, t('无法开始录制麦克风快捷键')), 'error')
  }
})

resetMicToggleShortcut.addEventListener('click', () => {
  const wasRecording = recordingMicToggleShortcut
  recordingMicToggleShortcut = false
  micToggleShortcut.value = defaultMicToggleShortcut
  recordMicToggleShortcut.classList.remove('invalid')
  showMessage('')
  renderMicToggleShortcut()
  updateApplyState()
  if (wasRecording) void restoreMicToggleShortcutRegistration()
})

window.addEventListener('keydown', event => {
  if (!recordingWakeShortcut) return
  event.preventDefault()
  event.stopPropagation()
  if (event.key === 'Escape') {
    recordingWakeShortcut = false
    renderWakeShortcut()
    updateApplyState()
    void restoreWakeShortcutRegistration()
    return
  }
  if (['Meta', 'Control', 'Alt', 'Shift'].includes(event.key)) return
  const shortcut = capturedWakeShortcut(event)
  if (!shortcut) {
    showMessage(t('请使用 Command/Ctrl 或 Alt 组合键，也可以直接使用 F1–F24。'), 'error')
    return
  }
  wakeShortcut.value = shortcut
  recordingWakeShortcut = false
  recordWakeShortcut.classList.remove('invalid')
  showMessage('')
  renderWakeShortcut()
  updateApplyState()
  void restoreWakeShortcutRegistration()
}, true)

window.addEventListener('keydown', event => {
  if (!recordingMicToggleShortcut) return
  event.preventDefault()
  event.stopPropagation()
  if (event.key === 'Escape') {
    recordingMicToggleShortcut = false
    renderMicToggleShortcut()
    updateApplyState()
    void restoreMicToggleShortcutRegistration()
    return
  }
  if (['Meta', 'Control', 'Alt', 'Shift'].includes(event.key)) return
  const shortcut = capturedWakeShortcut(event)
  if (!shortcut) {
    showMessage(t('请使用 Command/Ctrl 或 Alt 组合键，也可以直接使用 F1–F24。'), 'error')
    return
  }
  micToggleShortcut.value = shortcut
  recordingMicToggleShortcut = false
  recordMicToggleShortcut.classList.remove('invalid')
  showMessage('')
  renderMicToggleShortcut()
  updateApplyState()
  void restoreMicToggleShortcutRegistration()
}, true)

// 更新状态由主进程推送（onUpdaterStatus）与打开时拉取（loadUpdaterStatus）
// 共同驱动；下载完成前按钮禁用，完成后变为“重启更新”。
function renderUpdater(status) {
  if (!status) return
  updaterState = status
  updaterStatus.textContent = localizeUpdaterStatus(status)
  updaterStatus.title = status.phase === 'error' ? status.message : ''
  const button = updaterButtonState(status)
  checkUpdates.textContent = t(button.label)
  checkUpdates.disabled = button.disabled
}

checkUpdates.addEventListener('click', () => {
  if (updaterState?.phase === 'downloaded') {
    void window.qwenAudioAgentDesktop.installUpdate()
    return
  }
  checkUpdates.disabled = true
  window.qwenAudioAgentDesktop.checkUpdates()
    .then(renderUpdater)
    .catch(() => {
      checkUpdates.disabled = false
    })
})

openLogs.addEventListener('click', () => {
  window.qwenAudioAgentDesktop.openLogs().catch(error => {
    showMessage(friendlyError(error, t('无法打开日志目录')), 'error')
  })
})

window.qwenAudioAgentDesktop.onUpdaterStatus(renderUpdater)
window.qwenAudioAgentDesktop.loadUpdaterStatus()
  .then(renderUpdater)
  .catch(() => {})

function showMessage(text, kind = '') {
  message.textContent = text
  message.className = kind
}

function friendlyError(error, fallback) {
  const text = String(error?.message || fallback).replace(
    /^Error invoking remote method '[^']+': Error:\s*/,
    '',
  )
  return localizeDesktopError(text, t)
}

function localizeUpdaterStatus(status) {
  if (effectiveDesktopLanguage(desktopLanguage?.value, systemLanguage) !== 'en') {
    return updaterStatusText(status)
  }
  const version = status?.currentVersion || ''
  if (status?.phase === 'checking') return `${version} · Checking for updates…`
  if (status?.phase === 'downloading') {
    const percent = status.percent > 0 ? ` ${status.percent}%` : ''
    return `Version ${status.updateVersion} found, downloading${percent}…`
  }
  if (status?.phase === 'downloaded') return `Version ${status.updateVersion} is ready`
  if (status?.phase === 'current') return `${version} · Up to date`
  if (status?.phase === 'error') return `${version} · ${status.message || 'Update check failed'}`
  return version
}

function truncate(text, max = 80) {
  const value = String(text || '').trim()
  return value.length > max ? `${value.slice(0, max)}…` : value
}

let installingBackend = ''
let pendingNodePathBackend = ''
let pendingNodePathManual = false
let backendInstall = null

const installStatusCopy = {
  preparing: ['准备安装…', '正在准备安装 {backend}', '正在检查本机环境。'],
  installing: ['正在安装…', '正在安装 {backend}', '安装可能需要几分钟，请保持应用打开。'],
  verifying: ['正在检查…', '正在检查 {backend}', '安装步骤已结束，正在确认后台可以使用。'],
  installed: ['已安装', '{backend} 已安装。', '你可以从列表中选择它。'],
  applying: ['正在应用…', '{backend} 已安装，正在应用设置', '保存后即可把它用作后台 Agent。'],
  applied: ['已安装', '已将 {backend} 设为后台 Agent。', ''],
  'apply-failed': ['应用失败', '{backend} 已安装，但应用设置失败', '请再次应用设置。'],
  failed: ['安装失败', '{backend} 安装未完成', '请检查网络连接后重试。'],
  cancelled: ['安装已取消', '{backend} 安装已取消', '你可以随时重试。'],
}

function renderBackendInstallStatus() {
  backendInstallStatus.hidden = !backendInstall
  if (!backendInstall) return
  const { id, phase, step, totalSteps, detail, retry } = backendInstall
  const [badge, title, defaultDetail] = installStatusCopy[phase]
  const localizedDetail = t(detail ?? defaultDetail)
  const nextDetail = phase === 'installing' && totalSteps > 1
    ? `${t('第 {step} 步，共 {total} 步。', { step, total: totalSteps })} ${localizedDetail}`
    : localizedDetail
  backendInstallStatus.dataset.state = phase
  backendInstallStatus.classList.toggle('busy', Boolean(installingBackend) || phase === 'applying')
  const nextTitle = t(title, { backend: backendLabel(id) })
  if (backendInstallTitle.textContent !== nextTitle) backendInstallTitle.textContent = nextTitle
  if (backendInstallDetail.textContent !== nextDetail) backendInstallDetail.textContent = nextDetail
  backendInstallRetry.hidden = !retry
  const badgeText = t(badge)
  const row = backendList.querySelector('.backend-row.with-install-status .backend-progress')
  if (row) {
    row.closest('.backend-row').dataset.installState = phase
    if (row.textContent !== badgeText) row.textContent = badgeText
  }
  if ((installingBackend && backendInstall.showInPicker)
    || (phase === 'applying' && selectedBackend() === id)) {
    backendPickerStatus.textContent = badgeText
    backendPickerStatus.title = badgeText
    backendPickerStatus.className = 'installing'
  }
}

backendInstallRetry.addEventListener('click', () => {
  if (backendInstall?.retry) void installBackendRow(backendInstall.id, { manual: backendInstall.manual })
})

function setBackendPickerOpen(open, { focus = false } = {}) {
  if (open) {
    backendSearch.value = ''
    renderBackendOptions(selectedBackend())
    backendList.scrollTop = 0
  }
  backendPickerPopover.hidden = !open
  backendPickerTrigger.setAttribute('aria-expanded', String(open))
  if (open) {
    sizeBackendPicker({ keepVisible: true })
    if (focus) backendSearch.focus({ preventScroll: true })
  }
}

function sizeBackendPicker({ keepVisible = false } = {}) {
  if (backendPickerPopover.hidden || !backendList.childElementCount) return
  const room = () => window.innerHeight - settingsFooter.offsetHeight
    - backendList.getBoundingClientRect().top - 16
  const minimum = 144
  if (keepVisible && room() < minimum) {
    backendList.style.setProperty('--backend-list-height', `${minimum}px`)
    window.scrollBy(0, minimum - room())
  }
  backendList.style.setProperty('--backend-list-height', `${Math.min(296, Math.max(72, room()))}px`)
}

function selectedBackend() {
  return backendPickerTrigger.dataset.backend || 'none'
}

function selectedRuntimeBackend() {
  if (activeBackend !== COMPUTER_BACKEND) return runtime?.backend
  // The Gateway's ordinary backend remains configured while Skydive runs.
  // Its connection and model verification belong to that backend only.
  return { connected: Boolean(runtime?.gatewayConnected && runtime.voiceConfigured && skydiveFrontendAvailable(runtime)) }
}

function voiceReuseOption(state) {
  if (!state || destinationIsRemote() || state.voiceReuseAvailable === false) return null
  return backendVoiceConnection(state.id, realtimeForm.values())
}

function canReuseVoice(state) {
  return state?.ready || state?.id === 'llm' ? voiceReuseOption(state) : null
}

function activeVoiceReuse(id) {
  if (voiceReuseBackend(backendVoiceReuse) !== id || backendOwnership.value === 'external'
    || nativeBackends.has(id) || destinationIsRemote()) return null
  const reuse = backendVoiceConnection(id, realtimeForm.values())
  return reuse?.marker === backendVoiceReuse ? reuse : null
}

function refreshBackendVoiceReuse() {
  showMessage('')
  const id = selectedBackend()
  if (voiceReuseBackend(backendVoiceReuse) === id) {
    const voice = realtimeForm.values()
    const reuse = backendVoiceConnection(id, voice)
    if (reuse && backendVoiceReuse !== reuse.marker) {
      backendVoiceReuse = reuse.marker
      backendModel.value = reuse.models[0]
    } else if (reuse && !backendModel.value.trim()) {
      backendModel.value = reuse.models[0]
    } else if (!reuse && backendVoiceReuse !== `${id}:${voice.realtimeProvider}`) {
      backendModel.value = ''
    }
  }
  renderBackendOptions(id)
  renderBackendConnection()
  updateApplyState()
  if (id === COMPUTER_BACKEND && !skydiveFrontendAvailable(realtimeForm.values())) {
    showMessage(t(SKYDIVE_FRONTEND_REQUIRED), 'error')
  }
}

function needsBackendAuthentication(state) {
  return state?.configurationRequired || state?.authenticationStatus === 'unauthenticated'
}

function backendSetupLabel(state, runtimeReady) {
  if (state.id === 'none') return ''
  if (state.id === COMPUTER_BACKEND) {
    if (!state.ready) return t(SKYDIVE_FRONTEND_REQUIRED)
    return runtimeReady ? t('桌面控制 · 已就绪') : t('桌面控制')
  }
  if (!state.ready && !state.installable && state.id !== 'llm') return state.statusLabel || state.reason || ''
  const reuse = canReuseVoice(state) || (state.installable && voiceReuseOption(state))
  if (!nativeBackends.has(state.id) && reuse) {
    return t(state.id === 'acp' ? '尝试复用 {provider}' : '默认复用 {provider}', { provider: t(reuse.label) })
  }
  if (needsBackendAuthentication(state)) return t('需要登录或认证')
  if (nativeBackends.has(state.id)) return t('使用后台原生配置')
  if (runtimeReady || state.configurationReady) return t('已就绪')
  if (state.id === 'llm') return t('需要填写模型配置')
  if (state.manualConfiguration) return t('使用后台原生配置')
  return state.statusLabel || state.reason || ''
}

function renderBackendConnection() {
  const id = selectedBackend()
  const state = backendOptionStates(backendReport)
    .find(option => option.id === id)
  const externalService = state?.externalService
  const supported = externalService?.supported === true
  backendConnectionRow.hidden = !supported
  if (state && !supported && id !== COMPUTER_BACKEND) backendOwnership.value = 'owned'
  const external = supported && backendOwnership.value === 'external'
  const manualLlm = id === 'llm' && !activeVoiceReuse(id)
  backendUrlRow.hidden = !external && !manualLlm
  backendCredentialRow.hidden = !(
    manualLlm || (external && externalService?.credential)
  )
  backendUrl.placeholder = manualLlm ? 'https://example.com/v1' : externalService?.defaultBaseUrl || ''
  backendCredentialRow.querySelector('label').textContent = t(manualLlm ? '模型 API Key' : '访问令牌')
  backendCredential.placeholder = manualLlm ? '' : t('留空表示不使用令牌')
}

// 按本机检测结果重建后台 Agent 列表：每行 = 单选钮 + 名称 + 状态徽标
// + 安装按钮（仅“不可用且支持一键安装”时显示）；当前生效的值即使
// 不可用也保留可选，避免列表丢值。
function renderBackendOptions(currentValue) {
  backendReport = desktopBackendReport(backendReport, computerAvailable, realtimeForm.values())
  const states = backendOptionStates(backendReport)
  const requestedValue = currentValue
  if (requestedValue && !states.some(state => state.id === requestedValue)) {
    states.push({
      id: requestedValue,
      label: backendLabel(requestedValue),
      ready: false,
      selectable: true,
      installable: false,
      requiresConfirmation: false,
      configurationRequired: false,
      configurable: false,
      reason: t('当前不可用'),
      title: '',
    })
  }
  const selected = requestedValue || 'none'
  const selectedState = states.find(state => state.id === selected) || states[0]
  const selectedRuntimeReady = selectedState && backendRuntimeReady(selectedState, {
    selectedBackend: activeBackend,
    runtimeBackend: selectedRuntimeBackend(),
  })
  const pendingChoice = installingBackend && backendInstall?.showInPicker
  backendPickerName.textContent = pendingChoice
    ? backendLabel(installingBackend) : t(selectedState.label || backendLabel(selected))
  backendPickerName.title = backendPickerName.textContent
  backendPickerTrigger.dataset.backend = selected
  const selectedReuse = activeVoiceReuse(selected)
  backendPickerStatus.textContent = selectedReuse
    ? t('复用 {provider}', { provider: t(selectedReuse.label) })
    : nativeBackends.has(selected) && selectedState.ready
      ? t('使用后台原生配置') : backendSetupLabel(selectedState, selectedRuntimeReady)
  backendPickerStatus.title = backendPickerStatus.textContent
  backendPickerStatus.className = !selectedReuse && needsBackendAuthentication(selectedState)
    ? 'attention' : selectedRuntimeReady || selectedState.configurationReady ? 'ready' : ''

  const query = backendSearch.value.trim().toLocaleLowerCase()
  const visibleStates = states.filter(state => {
    if (!query) return true
    const aliases = state.id === COMPUTER_BACKEND ? ['Computer Use', '桌面控制', '电脑控制', '电脑操作'] : []
    return [state.label, state.id, state.statusLabel, state.reason, backendSetupLabel(state, false), ...aliases]
      .some(value => String(value || '').toLocaleLowerCase().includes(query))
  })
  // Built-in Skydive stays near the top even when the selected voice
  // provider is incompatible. The disabled row explains how to enable it.
  const standalone = ['deepseek', COMPUTER_BACKEND, 'none']
    .map(id => visibleStates.find(state => state.id === id)).filter(Boolean)
  const otherBackends = visibleStates.filter(state => !standalone.includes(state))
  const installed = otherBackends.filter(state => state.ready || canReuseVoice(state))
  const available = otherBackends.filter(state => state.installable)
  const unavailable = otherBackends.filter(state => !state.installable && !state.ready && !canReuseVoice(state))
  const children = []
  const appendGroup = (label, items) => {
    if (!items.length) return
    if (label) {
      const heading = document.createElement('div')
      heading.className = 'backend-group-label'
      heading.textContent = label
      children.push(heading)
    }
    children.push(...items.map(state => renderBackendRow(state, pendingChoice ? '' : selected)))
  }
  appendGroup('', standalone)
  appendGroup(t('已安装'), installed)
  appendGroup(t('可安装'), available)
  appendGroup(t('当前不可用'), unavailable)
  backendList.replaceChildren(...children)
  backendPickerEmpty.hidden = visibleStates.length > 0
  renderBackendInstallStatus()
  sizeBackendPicker()
  renderBackendConnection()
}

function renderBackendRow(state, selected) {
  const row = document.createElement('div')
  row.className = 'backend-row'
  row.classList.toggle('selected', state.id === selected)
  row.classList.toggle('installing', installingBackend === state.id)
  if (state.title) row.title = t(state.title)

  const choice = document.createElement('label')
  choice.className = 'backend-choice'
  const input = document.createElement('input')
  input.type = 'radio'
  input.name = 'agent-protocol'
  input.value = state.id
  input.checked = state.id === selected
  const canReuse = canReuseVoice(state)
  input.disabled = applying || Boolean(installingBackend) || (!state.selectable && !canReuse)
  const marker = document.createElement('span')
  marker.className = 'backend-radio-mark'
  marker.setAttribute('aria-hidden', 'true')
  const copy = document.createElement('span')
  copy.className = 'backend-row-copy'
  const name = document.createElement('span')
  name.className = 'backend-name'
  name.textContent = t(state.label)
  copy.append(name)
  choice.append(input, marker, copy)
  row.append(choice)

  const runtimeReady = backendRuntimeReady(state, {
    selectedBackend: activeBackend,
    runtimeBackend: selectedRuntimeBackend(),
  })
  const installPhase = backendInstall?.id === state.id ? backendInstall.phase : ''
  if (installPhase && !['installed', 'applied'].includes(installPhase)) {
    row.classList.add('with-install-status')
    row.dataset.installState = backendInstall.phase
    const progress = document.createElement('span')
    progress.className = 'backend-progress'
    copy.append(progress)
  }
  if (state.id !== 'none' && !row.classList.contains('with-install-status')) {
    const status = document.createElement('span')
    status.className = 'backend-status'
    const setupLabel = backendSetupLabel(state, runtimeReady)
    status.classList.toggle('attention', setupLabel === t('需要登录或认证'))
    status.classList.toggle('ready', Boolean(canReuse || runtimeReady || state.configurationReady))
    status.textContent = setupLabel
    copy.append(status)
  }

  const actions = document.createElement('div')
  actions.className = 'backend-row-actions'
  if (state.installable && state.id !== installingBackend) {
    const button = document.createElement('button')
    button.className = 'backend-install'
    button.type = 'button'
    button.dataset.backend = state.id
    button.disabled = applying || Boolean(installingBackend)
    button.textContent = t(setupStep === 'backend' && voiceReuseOption(state) && !nativeBackends.has(state.id)
      ? '安装并使用' : state.installLabel || '安装')
    button.title = state.requiresConfirmation
      ? t('该后台需要通过官方脚本安装，执行前会再次确认')
      : t('一键安装到本机')
    actions.append(button)
  }

  const otherOpenCodeProvider = state.id === 'opencode'
  const manualInSettings = state.id === 'acp' || state.id === 'llm'
  const installAndConfigure = state.installable && state.manualConfiguration && voiceReuseOption(state)
  if (state.id === 'llm' || (state.ready && (state.manualConfiguration || otherOpenCodeProvider || manualInSettings))
    || installAndConfigure) {
    const button = document.createElement('button')
    button.className = 'backend-configure'
    button.type = 'button'
    button.dataset.backend = state.id
    button.disabled = applying || Boolean(installingBackend)
    if (installAndConfigure) button.dataset.installFirst = 'true'
    button.textContent = t(installAndConfigure ? '安装后配置' : otherOpenCodeProvider ? '使用其他供应商' : '手动配置')
    button.title = t(
      state.configurationHint || (manualInSettings
        ? '在设置中使用后台自己的配置' : '打开该 Agent 自己提供的配置入口'),
    )
    actions.append(button)
  }
  for (const button of actions.children) {
    button.setAttribute('aria-label', `${t(state.label)} · ${button.textContent}`)
  }
  if (actions.childElementCount) row.append(actions)
  return row
}

// npm 缺失时的引导：错误文案 + 指定路径入口 + Node.js 下载链接。
function showNodejsInstallGuidance(text, backendId, manual) {
  showMessage(
    text || t('未找到 npm，请先安装 Node.js（自带 npm）后重试。'),
    'error',
  )
  // 记住是哪个后台 Agent 需要安装，路径确认后自动重试
  pendingNodePathBackend = backendId || ''
  pendingNodePathManual = manual
  // 指定路径入口
  if (nodePathRow && nodePathRow.hidden) {
    const specifyBtn = document.createElement('button')
    specifyBtn.type = 'button'
    specifyBtn.className = 'message-link'
    specifyBtn.textContent = t('指定 Node.js 路径')
    specifyBtn.addEventListener('click', () => {
      nodePathRow.hidden = false
      nodePathInput.focus()
    })
    message.append(' ', specifyBtn)
  }
  // 下载链接
  const link = document.createElement('button')
  link.type = 'button'
  link.className = 'message-link'
  link.textContent = t('下载 Node.js')
  link.addEventListener('click', () => {
    window.qwenAudioAgentDesktop.openExternal('https://nodejs.org/')
  })
  message.append(' ', link)
}

async function installBackendRow(id, { manual = false } = {}) {
  if (installingBackend || applying) return
  const state = backendOptionStates(backendReport).find(option => option.id === id)
  const useAfterInstall = !manual && !nativeBackends.has(id) && voiceReuseOption(state)
  const startingSetupStep = setupStep
  const focused = document.activeElement
  const startedInPicker = backendPickerPopover.contains(focused)
  let useInstalledBackend = false
  let configureInstalledBackend = false
  installingBackend = id
  backendInstall = {
    id, phase: 'preparing', manual,
    showInPicker: Boolean(useAfterInstall),
  }
  showMessage('')
  renderBackendOptions(selectedBackend())
  if (startedInPicker) backendSearch.focus({ preventScroll: true })
  else if (focused === backendInstallRetry) backendPickerTrigger.focus({ preventScroll: true })
  updateApplyState()
  sizeBackendPicker({ keepVisible: true })
  try {
    const result = await window.qwenAudioAgentDesktop.installBackend(id)
    if (result?.report) backendReport = result.report
    if (!result?.ok) {
      const code = result?.error?.code
      backendInstall.phase = ['DECLINED', 'CANCELLED'].includes(code) ? 'cancelled' : 'failed'
      backendInstall.retry = !['NPM_MISSING', 'UNSUPPORTED'].includes(code)
      const details = {
        NPM_MISSING: '请先安装 Node.js，或指定已安装的 Node.js 路径。',
        UNSUPPORTED: '当前系统不支持一键安装这个后台。',
        STEP_TIMEOUT: '安装超时。请检查网络连接后重试。',
        VERIFY_FAILED: '暂时无法运行后台命令。请重试检查。',
      }
      backendInstall.detail = details[code]
      if (code === 'NPM_MISSING') showNodejsInstallGuidance(result.error.message, id, manual)
      return
    }
    const installed = backendOptionStates(backendReport).find(option => option.id === id)
    useInstalledBackend = useAfterInstall && startingSetupStep === setupStep && canReuseVoice(installed)
    configureInstalledBackend = manual && startingSetupStep === setupStep && installed?.ready === true
    backendInstall.phase = 'installed'
    if (useInstalledBackend && !setupStep) {
      backendInstall.detail = '点击「应用」后即可使用。'
    } else if (result.authentication?.required) {
      backendInstall.detail = '请通过列表中的配置入口完成登录或认证。'
    }
  } catch (error) {
    backendInstall.phase = 'failed'
    backendInstall.retry = true
    showMessage(friendlyError(error, t('安装失败')), 'error')
  } finally {
    installingBackend = ''
    renderBackendOptions(selectedBackend())
    updateApplyState()
    sizeBackendPicker({ keepVisible: true })
  }
  if (useInstalledBackend) selectBackend(id)
  if (configureInstalledBackend) await openManualBackend(id)
}

window.qwenAudioAgentDesktop.onBackendInstallProgress(progress => {
  if (!installingBackend || progress?.backend !== installingBackend) return
  if (progress.phase === 'start') {
    backendInstall.phase = 'installing'
    backendInstall.step = progress.step + 1
    backendInstall.totalSteps = progress.totalSteps
  } else if (progress.phase === 'verify') {
    backendInstall.phase = 'verifying'
  } else {
    return
  }
  renderBackendInstallStatus()
  sizeBackendPicker({ keepVisible: true })
})

backendList.addEventListener('change', event => {
  if (!event.target.matches('input[name="agent-protocol"]')) return
  selectBackend(event.target.value)
})

function selectBackend(id, { manual = false, useVoice = false } = {}) {
  if (applying || installingBackend) return
  if (backendInstall?.id !== id) backendInstall = null
  const previous = backendPickerTrigger.dataset.backend
  showMessage('')
  backendSearch.value = ''
  setBackendPickerOpen(false)
  if (id === COMPUTER_BACKEND) {
    renderBackendOptions(id)
    backendPickerTrigger.focus()
    updateApplyState()
    return
  }
  if (manual) nativeBackends.add(id)
  if (useVoice) nativeBackends.delete(id)
  const state = backendOptionStates(backendReport).find(option => option.id === id)
  if (id !== previous) {
    const useSavedModel = settings?.agentProtocol === id && (!settings.backendVoiceReuse || !nativeBackends.has(id))
    backendModel.value = useSavedModel ? settings.backendModel || '' : ''
    backendOwnership.value = settings?.agentProtocol === id ? settings.backendOwnership || 'owned' : 'owned'
    backendUrl.value = settings?.agentProtocol === id ? settings.backendUrl || '' : ''
    backendCredential.value = settings?.agentProtocol === id ? settings.backendCredential || '' : ''
  }
  const reuse = !nativeBackends.has(id) && backendOwnership.value !== 'external' && canReuseVoice(state)
  if (reuse) {
    const modelFromCurrentVoice = [backendVoiceReuse, settings?.backendVoiceReuse].includes(reuse.marker)
    if (!modelFromCurrentVoice || !backendModel.value.trim()) backendModel.value = reuse.models[0]
    backendVoiceReuse = reuse.marker
    backendOwnership.value = 'owned'
  } else if (backendVoiceReuse) {
    if (voiceReuseBackend(backendVoiceReuse) === id) backendModel.value = ''
    backendVoiceReuse = ''
  }
  renderBackendOptions(id)
  backendPickerTrigger.focus()
  renderBackendConnection()
  updateApplyState()
  if (manual) {
    showMessage(t('手动配置后，点击应用或继续以保存。'), 'notice')
    return
  }
  if (!reuse && id === 'llm' && !state?.configurationReady) return
  if (!reuse && needsBackendAuthentication(state)) {
    showMessage(t('此后台需要登录或认证，请使用列表中的配置入口。'), 'notice')
    return
  }
  if (setupStep === 'backend' && !setupContinue.disabled && id !== 'none'
    && (reuse || backendSelectionAvailable(backendReport, id))) {
    form.requestSubmit(setupContinue)
  }
}

backendPickerTrigger.addEventListener('click', () => {
  setBackendPickerOpen(backendPickerPopover.hidden, { focus: true })
})

backendPickerTrigger.addEventListener('keydown', event => {
  if (event.key !== 'ArrowDown') return
  event.preventDefault()
  if (backendPickerPopover.hidden) setBackendPickerOpen(true, { focus: true })
  else backendSearch.focus()
})

backendSearch.addEventListener('input', () => {
  renderBackendOptions(selectedBackend())
  backendList.scrollTop = 0
})

backendPickerPopover.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    event.preventDefault()
    setBackendPickerOpen(false)
    backendPickerTrigger.focus()
    return
  }
  if (event.key === 'Enter' && event.target === backendSearch) {
    event.preventDefault()
    return
  }
  if (event.key === 'Enter' && event.target.matches('input[name="agent-protocol"]')) {
    event.preventDefault()
    event.target.click()
    return
  }
  if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return
  const choices = [backendSearch, ...backendList.querySelectorAll('input:not(:disabled), button:not(:disabled)')]
  const active = choices.indexOf(document.activeElement)
  if (active < 0) return
  event.preventDefault()
  const direction = event.key === 'ArrowDown' ? 1 : -1
  choices[(active + direction + choices.length) % choices.length].focus()
})

window.addEventListener('resize', () => sizeBackendPicker({ keepVisible: true }))

document.addEventListener('click', event => {
  const path = event.composedPath()
  if (!backendPickerPopover.hidden && !path.includes(backendPicker) && !path.includes(refreshBackends)) {
    setBackendPickerOpen(false)
  }
})

backendOwnership.addEventListener('change', () => {
  if (backendOwnership.value === 'external') {
    nativeBackends.add(selectedBackend())
    if (backendVoiceReuse) {
      backendVoiceReuse = ''
      backendModel.value = ''
    }
  }
  showMessage('')
  renderBackendConnection()
  updateApplyState()
})

backendList.addEventListener('click', event => {
  if (event.target.matches('input[name="agent-protocol"]') && event.target.value === selectedBackend()) {
    setBackendPickerOpen(false)
    backendPickerTrigger.focus()
    return
  }
  const button = event.target.closest('.backend-install')
  if (button && !button.disabled) {
    event.preventDefault()
    void installBackendRow(button.dataset.backend)
    return
  }
  const configuration = event.target.closest('.backend-configure')
  if (!configuration || configuration.disabled) return
  event.preventDefault()
  const id = configuration.dataset.backend
  if (configuration.dataset.installFirst === 'true') {
    void installBackendRow(id, { manual: true })
    return
  }
  void openManualBackend(id)
})

async function openManualBackend(id) {
  if (id === 'acp' || id === 'llm') {
    selectBackend(id, { manual: true })
    return
  }
  try {
    const result = await window.qwenAudioAgentDesktop.configureBackend(id, { native: true })
    pendingBackendConfiguration = id
    selectBackend(id, { manual: true })
    showMessage(result?.action?.hint
      ? t(result.action.hint)
      : t('已打开 {backend} 配置入口。', { backend: backendLabel(id) }), 'notice')
  } catch (error) {
    showMessage(friendlyError(error, t('无法打开配置入口')), 'error')
  }
}

function backendLabel(value) {
  if (value === COMPUTER_BACKEND) return 'Skydive'
  if (!value || value === 'none') return t('未配置')
  return backendDefinition(value)?.label || value
}

function formSettings() {
  const agentProtocol = selectedBackend()
  const reuse = activeVoiceReuse(agentProtocol === COMPUTER_BACKEND ? settings.agentProtocol : agentProtocol)
  return {
    gatewayUrl: gatewayUrl.value,
    orbSkin: orbSkinSelect.value,
    autoHideSeconds: Number(autoHideSeconds.value),
    wakeShortcut: wakeShortcut.value,
    micToggleShortcut: micToggleShortcut.value,
    wakeWordEnabled: wakeWordEnabled.checked,
    wakeWord: wakeWord.value,
    ...realtimeForm.values(),
    ...computerPatch(),
    agentProtocol,
    backendModel: backendModel.value,
    backendVoiceReuse: reuse?.marker || '',
    backendNativePreferences: [...nativeBackends].sort().join(','),
    backendOwnership: backendOwnership.value,
    ...(!reuse ? { backendUrl: backendUrl.value, backendCredential: backendCredential.value } : {}),
    nodePath: nodePathInput.value.trim(),
    language: desktopLanguage.value,
  }
}

function fingerprint(value) {
  return JSON.stringify({
    gatewayUrl: value.gatewayUrl,
    orbSkin: value.orbSkin,
    autoHideSeconds: value.autoHideSeconds,
    wakeShortcut: value.wakeShortcut,
    micToggleShortcut: value.micToggleShortcut,
    wakeWordEnabled: value.wakeWordEnabled,
    wakeWord: value.wakeWord,
    ...realtimeSettingsValues(value),
    computer: computerFields.map(input => value[input.dataset.computerField]),
    backendModel: value.backendModel,
    backendVoiceReuse: value.backendVoiceReuse || '',
    backendNativePreferences: value.backendNativePreferences || '',
    backendOwnership: value.backendOwnership,
    backendUrl: value.backendUrl,
    backendCredential: value.backendCredential,
    nodePath: value.nodePath,
    language: value.language,
  })
}

function renderPermissions(statuses) {
  const labels = {
    granted: '已授权',
    denied: '未授权',
    restricted: '系统限制',
    'not-determined': '待授权',
    'first-use': '使用时检查',
  }
  document.querySelector('#computer-use-permission-note').hidden = !statuses.screen?.action
  if (!statuses.screen?.action) {
    screenSettingsOpened = false
    screenRecovery.open = false
  }
  screenRecovery.hidden = !screenSettingsOpened
  if (!statuses.accessibility?.action) {
    accessibilitySettingsOpened = false
    accessibilityRecovery.open = false
  }
  accessibilityRecovery.hidden = !accessibilitySettingsOpened
  for (const row of permissionRows) {
    const kind = row.dataset.desktopPermission
    const access = statuses[kind]
    row.hidden = !access
    if (!access) continue
    const status = row.querySelector('.permission-state')
    const button = row.querySelector('button')
    status.dataset.status = access.status
    status.textContent = t(labels[access.status] || '状态未知')
    button.hidden = !access.action
    const requestLabel = { microphone: '允许麦克风', screen: '允许录屏', accessibility: '开启辅助功能' }[kind]
    const hasSpecificLabel = access.action === 'request' || kind === 'accessibility'
    button.textContent = t(hasSpecificLabel ? requestLabel : '打开系统设置')
    const permission = row.querySelector('h3').textContent.trim()
    button.setAttribute('aria-label', t(hasSpecificLabel ? requestLabel : '打开系统设置（{permission}）', { permission }))
  }
}

async function refreshPermissions() {
  if (permissionRequest || !permissionList.getClientRects().length) return
  const read = ++permissionRead
  try {
    const statuses = await window.qwenAudioAgentDesktop.loadDesktopPermissions()
    if (read !== permissionRead) return
    renderPermissions(statuses)
    permissionError.hidden = true
  } catch {
    if (read !== permissionRead) return
    permissionError.hidden = false
    permissionError.textContent = t('无法读取权限状态，请在系统设置中检查。')
  }
}

document.querySelector('#reveal-accessibility-helper').addEventListener('click', async () => {
  try {
    await window.qwenAudioAgentDesktop.revealAccessibilityHelper()
  } catch (error) {
    permissionError.hidden = false
    permissionError.textContent = friendlyError(error, t('无法找到桌面操作组件。'))
  }
})

permissionList.addEventListener('click', async event => {
  const button = event.target.closest('.permission-button, #retry-screen-permission')
  if (!button || permissionRequest) return
  const retryScreen = button.id === 'retry-screen-permission'
  permissionRead += 1
  permissionRequest = retryScreen ? 'screen' : button.closest('[data-desktop-permission]').dataset.desktopPermission
  button.disabled = true
  permissionError.hidden = true
  try {
    const statuses = retryScreen
      ? await window.qwenAudioAgentDesktop.retryScreenPermission()
      : await window.qwenAudioAgentDesktop.requestDesktopPermission(permissionRequest)
    if (permissionRequest === 'accessibility') accessibilitySettingsOpened = true
    if (permissionRequest === 'screen') screenSettingsOpened = true
    renderPermissions(statuses)
    if (button.hidden && setupStep === 'permissions') setupContinue.focus()
  } catch {
    permissionError.hidden = false
    permissionError.textContent = t('无法打开权限设置，请在系统设置中检查。')
  } finally {
    permissionRequest = ''
    button.disabled = false
  }
})

window.addEventListener('focus', () => { void refreshPermissions() })

function destinationIsRemote() {
  return Boolean(gatewayUrl.value.trim() && !isLoopbackUrl(gatewayUrl.value))
}

function setSetupStep(step) {
  const changingMode = Boolean(setupStep) !== Boolean(step)
  setupStep = step
  if (step !== 'backend') setBackendPickerOpen(false)
  if (changingMode) {
    for (const { control, parent, next, destination } of setupControls) {
      if (step) destination.append(control)
      else parent.insertBefore(control, next)
    }
    for (const element of settingsChrome) element.hidden = Boolean(step)
    setupGuide.hidden = !step
    form.noValidate = Boolean(step)
    submit.hidden = Boolean(step)
    submit.type = step ? 'button' : 'submit'
    setupContinue.type = step ? 'submit' : 'button'
    realtimeForm.setGuided(Boolean(step))
    gatewayDetails.open = Boolean(step && destinationIsRemote())
    document.title = t(step ? '设置向导' : '设置')
  }
  for (const panel of setupPanels) {
    panel.hidden = panel.dataset.setupPanel !== step
    if (!panel.hidden) panel.querySelector('h1').focus()
  }
  if (!step) openSetupGuide.focus()
  showMessage('')
  updateApplyState()
  void refreshPermissions()
}

function renderSetupControls(remote, backendAvailable) {
  const done = setupStep === 'done'
  setupProgress.hidden = done
  const steps = ['permissions', 'voice', 'backend']
  for (const item of setupProgress.children) {
    const key = item.dataset.setupProgress
    item.hidden = remote && key === 'backend'
    item.dataset.completed = String(steps.indexOf(key) < steps.indexOf(setupStep))
    if (key === setupStep) item.setAttribute('aria-current', 'step')
    else item.removeAttribute('aria-current')
  }
  document.querySelector('#setup-local-intro').hidden = remote
  document.querySelector('#setup-remote-intro').hidden = !remote
  document.querySelector('#setup-connection-note').hidden = !remote || Boolean(runtime?.gatewayConnected)
  document.querySelector('#setup-shortcut').textContent = t('下次可按 {shortcut} 打开语音助手。', {
    shortcut: wakeShortcutLabel(settings.wakeShortcut),
  })
  document.querySelector('#setup-shortcut').hidden = recordWakeShortcut.classList.contains('invalid')
  setupBack.hidden = !['voice', 'backend'].includes(setupStep)
  setupExit.hidden = !setupBack.hidden
  setupContinue.hidden = false
  setupBack.disabled = setupExit.disabled = applying
  setupVoiceOnly.hidden = selectedBackend() === 'none' || !backendRecovery.hidden
  setupVoiceOnly.disabled = applying || Boolean(installingBackend)
  setupContinue.disabled = applying || (setupStep === 'backend' && (!backendAvailable || Boolean(installingBackend)))
  const labels = { voice: remote ? '连接 Gateway' : '继续', backend: '开始使用', done: '打开语音助手' }
  if (setupStep === 'backend' && installingBackend) {
    setupContinue.textContent = t('正在安装…')
  } else if (setupStep === 'backend' && backendInstall?.phase === 'applying') {
    setupContinue.textContent = t('正在应用…')
  } else {
    setupContinue.textContent = setupStep === 'backend' && selectedBackend() !== 'none'
      ? t('使用 {backend}', { backend: backendLabel(selectedBackend()) })
      : t(labels[setupStep] || '继续')
  }
}

openSetupGuide.addEventListener('click', () => setSetupStep('permissions'))
setupExit.addEventListener('click', () => {
  selectSettingsTab('app')
  setSetupStep('')
})
setupBack.addEventListener('click', () => setSetupStep(setupStep === 'backend' ? 'voice' : 'permissions'))
function continueWithVoiceOnly() {
  if (applying || installingBackend || recordingWakeShortcut || recordingMicToggleShortcut
    || destinationIsRemote()) return
  if (setupStep === 'done') setSetupStep('backend')
  selectBackend('none')
  const action = setupStep === 'backend' ? setupContinue : submit
  if (!action.disabled) form.requestSubmit(action)
}

setupVoiceOnly.addEventListener('click', continueWithVoiceOnly)
backendVoiceOnly.addEventListener('click', continueWithVoiceOnly)
backendUseVoice.addEventListener('click', () => {
  backendOwnership.value = 'owned'
  selectBackend(selectedBackend(), { useVoice: true })
})

function focusBackendSettings() {
  if (setupStep === 'done') setSetupStep('backend')
  else if (!setupStep) selectSettingsTab('backend')
}

backendChangeModel.addEventListener('click', () => {
  focusBackendSettings()
  backendModel.focus()
  backendModel.select()
})
backendManualRecovery.addEventListener('click', () => {
  focusBackendSettings()
  void openManualBackend(selectedBackend())
})

function validateSetupStep() {
  const panel = setupPanels.find(element => element.dataset.setupPanel === setupStep)
  const invalid = [...panel.querySelectorAll('input, select')].find(field => (
    field.willValidate && !field.closest('[hidden]') && (!field.validity.valid || (field.required && !field.value.trim()))
  ))
  if (!invalid) return true
  const details = invalid.closest('details')
  if (details) details.open = true
  if (invalid.validity.valid) {
    showMessage(t('请填写语音服务所需的配置。'), 'error')
    invalid.focus()
  } else {
    invalid.reportValidity()
  }
  return false
}

function renderBackendRecovery(state, { incompatible = false, needsAuthentication = false } = {}) {
  const id = state?.id
  const checkingCurrentBackend = id && id !== 'none' && runtime?.backend?.protocol === id
    && settings?.agentProtocol === id
    && backendModel.value.trim() === (settings.backendModel || '')
    && (activeVoiceReuse(id)?.marker || '') === (settings.backendVoiceReuse || '')
  const phase = checkingCurrentBackend && backendRuntimePhase(null, runtime.backend)
  const connectionFailed = phase === 'connection-failed' || phase === 'disconnected'
  const verification = checkingCurrentBackend && runtime.backend.modelVerification
  const failure = verification?.state === 'failed'
    ? {
        credentials: '后台模型认证失败，请检查 API Key 的模型访问权限。',
        model: '当前凭据无法使用所选后台模型。',
        quota: '后台模型的请求频率或额度已达上限。',
        connection: '后台无法连接模型服务。',
      }[verification.reason]
    : ''
  const problem = incompatible
    ? '当前语音服务无法与这个后台共用凭据。你可以先保存语音配置。'
    : needsAuthentication && (setupStep !== 'backend' || checkingCurrentBackend)
      ? '后台需要登录或认证。你可以先继续使用语音。'
      : failure || (connectionFailed ? '后台连接失败，你可以先继续使用语音。' : '')
  const visibleStep = !setupStep || ['backend', 'done'].includes(setupStep)
  backendRecovery.hidden = destinationIsRemote() || !visibleStep || !problem
  if (backendRecovery.hidden) return
  const detail = t(problem)
  if (backendRecoveryMessage.textContent !== detail) backendRecoveryMessage.textContent = detail
  backendChangeModel.hidden = !(failure || connectionFailed) || incompatible
  backendManualRecovery.hidden = !(state?.manualConfiguration || ['opencode', 'acp', 'llm'].includes(id))
  backendChangeModel.disabled = backendManualRecovery.disabled = backendVoiceOnly.disabled
    = applying || Boolean(installingBackend) || recordingWakeShortcut || recordingMicToggleShortcut
}

function updateApplyState() {
  const remote = destinationIsRemote()
  for (const section of document.querySelectorAll('[data-local-gateway-settings]')) {
    section.hidden = remote
    // Hidden URL fields must not fail browser form validation on a remote connect.
    section.querySelectorAll('input, select').forEach(input => {
      if (input.closest('#backend-list')) return
      input.disabled = remote || input.hasAttribute('data-setting-unavailable')
    })
  }
  for (const note of document.querySelectorAll('[data-remote-gateway-note]')) {
    note.hidden = !remote
  }
  const backend = selectedBackend()
  const computer = backend === COMPUTER_BACKEND
  computerSettings.hidden = remote || !computer
  for (const input of computerFields) input.disabled = computerSettings.hidden
  backendUrl.disabled = remote || computer
  const states = backendOptionStates(backendReport)
  const state = states.find(option => option.id === backend)
  const activeReuse = activeVoiceReuse(backend)
  const usesNative = nativeBackends.has(backend)
  const incompatible = !activeReuse && voiceReuseBackend(backendVoiceReuse) === backend
  const needsAuthentication = !activeReuse && needsBackendAuthentication(state)
  let backendAvailable = !incompatible && (Boolean(activeReuse)
    || (backendSelectionAvailable(backendReport, backend) && !needsAuthentication))
  if (backend === 'llm' && !activeReuse && !incompatible) {
    const model = backendModel.value.trim().toLowerCase()
    backendAvailable = Boolean(backendUrl.value.trim() && backendCredential.value.trim() && model && model !== 'auto')
  }
  const canReturnToVoice = usesNative && Boolean(canReuseVoice(state))
  backendUseVoice.hidden = remote || !canReturnToVoice
  backendUseVoice.disabled = applying || Boolean(installingBackend)
  backendVoiceReuseNote.hidden = remote || computer || !(usesNative || incompatible || needsAuthentication
    || state?.manualConfiguration || states.some(voiceReuseOption))
  let note = '兼容的后台可复用当前语音 API Key。'
  if (activeReuse) note = '使用 {provider} 的语音 API Key。'
  else if (incompatible) note = '当前语音服务无法与这个后台共用凭据。你可以先保存语音配置。'
  else if (needsAuthentication) note = '此后台需要登录或认证，请使用列表中的配置入口。'
  else if (usesNative || (state?.manualConfiguration && !canReuseVoice(state))) {
    note = '此后台使用原生配置。首次使用可从列表打开配置入口。'
  }
  backendVoiceReuseNote.textContent = t(note, { provider: t(activeReuse?.label || '') })
  renderBackendRecovery(state, { incompatible, needsAuthentication })
  openSetupGuide.disabled = !settings || applying || Boolean(installingBackend)
  backendModel.closest('.setting-row').hidden = computer || backend === 'none'
  if (setupStep) renderSetupControls(remote, backendAvailable)
  else setupBack.hidden = setupExit.hidden = setupContinue.hidden = true
  submit.disabled = (
    applying
    || Boolean(installingBackend)
    || recordingWakeShortcut
    || recordingMicToggleShortcut
    || (!remote && (incompatible || ((computer || gatewayUrl.value === settings?.gatewayUrl) && !backendAvailable)))
    || ((remote || backend === activeBackend) && fingerprint(formSettings()) === appliedFingerprint && (remote || !realtimeConfigurationPending))
  )
}

function setBackendStatus(text, connected) {
  currentBackend.textContent = text
  currentBackend.className = `connection-status ${
    connected === 'checking'
      ? 'checking'
      : connected ? 'connected' : 'disconnected'
  }`
}

function setRealtimeStatus(text, state) {
  currentRealtime.textContent = text
  currentRealtime.className = state === 'configured'
    ? ''
    : `connection-status ${state === 'connected' ? 'connected' : state === 'connecting' ? 'checking' : 'unavailable'}`
}

function renderRuntime() {
  if (!runtime?.gatewayConnected) {
    currentGateway.textContent = t('未连接')
    currentGateway.className = 'connection-status disconnected'
    setRealtimeStatus(t('Gateway 未连接'), 'disconnected')
    setBackendStatus(t('未连接'), false)
    return
  }

  currentGateway.textContent = [
    gatewayStatusLabel(runtime.gatewayUrl),
    t('已连接'),
  ].filter(Boolean).join(' · ')
  currentGateway.className = 'connection-status connected'
  const realtimeLabel = t(realtimeStatusLabel(runtime.realtimeProvider))
  if (!runtime.voiceConfigured) {
    setRealtimeStatus(`${realtimeLabel} · ${t('配置不完整')}`, 'disconnected')
  } else {
    const state = realtimeConnectionStatus(
      runtime.realtimeConnection?.byProvider?.[runtime.realtimeProvider],
    )
    const stateLabel = {
      connected: t('已连接'),
      connecting: t('正在连接'),
      unavailable: t('连接失败'),
      disconnected: t('连接异常'),
      configured: t('已配置'),
    }[state]
    setRealtimeStatus(
      [
        t(realtimeRuntimeLabel(runtime.realtimeProvider, runtime.realtimeModel, runtime.realtimeModelProfile)),
        stateLabel,
        state === 'unavailable'
          ? truncate(
            runtime.realtimeConnection?.byProvider?.[runtime.realtimeProvider]?.error,
          )
          : '',
      ]
        .filter(Boolean)
        .join(' · '),
      state,
    )
  }
  if (activeBackend === COMPUTER_BACKEND) {
    const ready = selectedRuntimeBackend().connected
    currentBackend.title = skydiveFrontendAvailable(runtime) ? '' : t(SKYDIVE_FRONTEND_REQUIRED)
    setBackendStatus(ready ? 'Skydive' : 'Skydive · ' + t('当前不可用'), ready)
    return
  }
  if (!runtime.backend) {
    setBackendStatus(t('未配置'), false)
    return
  }
  const label = runtime.backend.label
    || backendLabel(runtime.backend.protocol)
  const state = isLoopbackUrl(runtime.gatewayUrl)
    ? backendOptionStates(backendReport).find(option => option.id === runtime.backend.protocol)
    : null
  const phase = backendRuntimePhase(settings?.backendVoiceReuse ? null : state, runtime.backend)
  const verification = runtime.backend.modelVerification
  if (phase === 'connected' && verification?.state === 'failed') {
    currentBackend.title = ''
    setBackendStatus(`${label} · ${t('模型连接失败')}`, false)
    return
  }
  if (phase === 'configuration-required') {
    setBackendStatus(`${label} · ${t('待配置')}`, false)
    currentBackend.title = state?.configurationHint || ''
    return
  }
  if (phase === 'starting') {
    setBackendStatus(`${label} · ${t('正在启动…')}`, 'checking')
    currentBackend.title = String(runtime.backend.error || '')
    return
  }
  if (phase === 'connection-failed') {
    const reason = String(runtime.backend.error).trim()
    setBackendStatus(t('{label} 未连接：{reason}', {
      label,
      reason: truncate(reason),
    }), false)
    currentBackend.title = reason
    return
  }
  currentBackend.title = ''
  const connectedLabel = {
    verified: '模型已验证',
    untested: '等待首次任务验证模型',
  }[verification?.state] || '已就绪'
  setBackendStatus(`${label} · ${t(phase === 'connected' ? connectedLabel : '未连接')}`, phase === 'connected')
}

async function refreshRuntime() {
  if (refreshingRuntime || applying) return
  refreshingRuntime = true
  try {
    const appliedSettings = settings
    const nextRuntime = await window.qwenAudioAgentDesktop.loadRuntimeStatus()
    if (applying || settings !== appliedSettings) return
    runtime = nextRuntime
    renderRuntime()
    if (backendReport && !installingBackend && backendPickerPopover.hidden) {
      renderBackendOptions(selectedBackend() || settings?.agentProtocol)
    }
    updateApplyState()
    if (
      startupError
      && runtime.gatewayConnected
      && (!runtime.backend || runtime.backend.connected)
    ) {
      // 启动失败已被自动重启等机制恢复，清掉残留的错误提示，
      // 避免“显示报错”与“实际已连接”并存。
      startupError = null
      showMessage(t('Gateway 已自动恢复。'), 'success')
    } else if (
      !setupStep && runtime.gatewayConnected
      && (!runtime.backend || (runtime.backend.connected && runtime.backend.modelVerification?.state !== 'failed'))
      && message.className === 'notice'
    ) {
      showMessage(t('配置已应用，Gateway 已启动。'), 'success')
    }
  } catch {
    // A Gateway restart can briefly invalidate one poll. The next poll
    // updates the UI without turning a normal restart into a visible error.
  } finally {
    refreshingRuntime = false
  }
}

async function detectBackendOptions(force = false) {
  refreshBackends.disabled = true
  try {
    backendReport = await window.qwenAudioAgentDesktop.detectBackends(
      force ? { force: true } : undefined,
    )
    renderBackendOptions(selectedBackend() || settings?.agentProtocol)
    renderRuntime()
    updateApplyState()
    return backendReport
  } catch (error) {
    showMessage(friendlyError(error, t('检测后台 Agent 失败')), 'error')
    return null
  } finally {
    refreshBackends.disabled = false
  }
}

window.addEventListener('focus', () => {
  if (!pendingBackendConfiguration || installingBackend) return
  const id = pendingBackendConfiguration
  void detectBackendOptions(true).then(report => {
    if (!report) return
    const state = backendOptionStates(report)
      .find(option => option.id === id)
    if (!state?.configurationRequired) pendingBackendConfiguration = ''
  })
})

refreshBackends.addEventListener('click', () => {
  void detectBackendOptions(true)
})

function renderWakeWord() {
  const raw = wakeWord.value.trim()
  const display = raw || defaultWakeWord
  wakeWordHint.textContent = t('休眠后说出“{wakeWord}”即可唤醒', {
    wakeWord: display,
  })
  resetWakeWord.hidden = !raw || raw === defaultWakeWord
}

resetWakeWord.addEventListener('click', () => {
  wakeWord.value = defaultWakeWord
  showMessage('')
  renderWakeWord()
  updateApplyState()
})

function updateRemoveSkinState() {
  // 只有选中已导入的 sprite 皮肤时才可删除；内置外观不可。
  removeSkinButton.disabled = !skins.some(skin => (
    skin.type === 'sprite' && skin.id === orbSkinSelect.value
  ))
}

function renderSkinOptions(selected) {
  orbSkinSelect.textContent = ''
  const groups = [
    { label: t('内置'), type: 'theme' },
    { label: t('已导入皮肤'), type: 'sprite' },
  ]
  for (const group of groups) {
    const items = skins.filter(skin => skin.type === group.type)
    if (!items.length) continue
    const optgroup = document.createElement('optgroup')
    optgroup.label = group.label
    for (const skin of items) {
      const option = document.createElement('option')
      option.value = skin.id
      option.textContent = skin.displayName || skin.id
      optgroup.append(option)
    }
    orbSkinSelect.append(optgroup)
  }
  // 皮肤包被手动删除后配置仍可能指向它：保留选项让用户看到现状。
  if (selected && !skins.some(skin => skin.id === selected)) {
    const missing = document.createElement('option')
    missing.value = selected
    missing.textContent = `${selected}${t('（缺失）')}`
    orbSkinSelect.append(missing)
  }
  orbSkinSelect.value = selected || 'fluid'
  updateRemoveSkinState()
}

function render() {
  gatewayUrl.value = settings.gatewayUrl
  renderSkinOptions(settings.orbSkin)
  const hideValue = String(settings.autoHideSeconds ?? 120)
  autoHideSeconds.querySelector('[data-custom]')?.remove()
  if (![...autoHideSeconds.options].some(option => option.value === hideValue)) {
    const custom = document.createElement('option')
    custom.value = hideValue
    custom.dataset.custom = 'true'
    custom.textContent = effectiveDesktopLanguage(desktopLanguage.value, systemLanguage) === 'en'
      ? `Custom · ${hideValue} seconds`
      : `自定义 · ${hideValue} 秒`
    autoHideSeconds.append(custom)
  }
  autoHideSeconds.value = hideValue
  wakeShortcut.value = settings.wakeShortcut
  micToggleShortcut.value = settings.micToggleShortcut
  wakeWordEnabled.checked = settings.wakeWordEnabled || false
  wakeWord.value = settings.wakeWord || defaultWakeWord
  desktopLanguage.value = settings.language || 'auto'
  applyLanguage(desktopLanguage.value)
  renderWakeWord()
  recordingWakeShortcut = false
  renderWakeShortcut()
  recordingMicToggleShortcut = false
  renderMicToggleShortcut()
  realtimeForm.load(settings, realtimeModelCatalogs)
  for (const input of computerFields) {
    const field = input.dataset.computerField
    input.value = settings[field] ?? ''
    if (field === 'computerApiKey') input.placeholder = settings.computerKeyConfigured
      ? t('已配置，留空保持不变') : t('未设置')
  }
  backendVoiceReuse = settings.backendVoiceReuse || ''
  nativeBackends = new Set((settings.backendNativePreferences || '').split(',').filter(Boolean))
  backendModel.value = settings.backendModel || ''
  backendOwnership.value = settings.backendOwnership || 'owned'
  backendUrl.value = settings.backendUrl || ''
  backendCredential.value = settings.backendCredential || ''
  renderBackendOptions(activeBackend)
  nodePathInput.value = settings.nodePath || ''
  renderRuntime()
  appliedFingerprint = fingerprint(formSettings())
  updateApplyState()
}

for (const control of [
  ...computerFields,
  gatewayUrl,
  orbSkinSelect,
  autoHideSeconds,
  backendModel,
  backendUrl,
  backendCredential,
  nodePathInput,
  wakeWordEnabled,
  wakeWord,
  desktopLanguage,
]) {
  control.addEventListener('input', () => {
    showMessage('')
    if (control === wakeWord) renderWakeWord()
    updateApplyState()
  })
  control.addEventListener('change', () => {
    showMessage('')
    if (control === desktopLanguage) {
      applyLanguage(control.value)
      renderWakeWord()
      renderWakeShortcut()
      renderUpdater(updaterState)
      renderBackendOptions(selectedBackend())
      renderSkinOptions(orbSkinSelect.value)
      realtimeForm.render()
      renderRuntime()
      void refreshPermissions()
    }
    updateApplyState()
  })
}

orbSkinSelect.addEventListener('change', updateRemoveSkinState)

importSkinButton.addEventListener('click', async () => {
  importSkinButton.disabled = true
  try {
    const imported = await window.qwenAudioAgentDesktop.importSkin()
    if (!imported) return
    skins = [
      ...skins.filter(skin => skin.id !== imported.id),
      { id: imported.id, type: 'sprite', displayName: imported.displayName },
    ]
    renderSkinOptions(imported.id)
    showMessage(t('已导入皮肤 {skin}，点击应用后生效。', {
      skin: imported.displayName,
    }), 'notice')
    updateApplyState()
  } catch (error) {
    showMessage(friendlyError(error, t('导入皮肤失败')), 'error')
  } finally {
    importSkinButton.disabled = false
    updateRemoveSkinState()
  }
})

removeSkinButton.addEventListener('click', async () => {
  const id = orbSkinSelect.value
  const skin = skins.find(item => item.type === 'sprite' && item.id === id)
  if (!skin) return
  removeSkinButton.disabled = true
  try {
    await window.qwenAudioAgentDesktop.removeSkin(id)
    skins = skins.filter(item => item.id !== id)
    // 删掉的可能正是当前皮肤：回到内置外观，由用户点应用持久化。
    renderSkinOptions('fluid')
    showMessage(t('已删除皮肤 {skin}，点击应用后生效。', {
      skin: skin.displayName,
    }), 'notice')
    updateApplyState()
  } catch (error) {
    showMessage(friendlyError(error, t('删除皮肤失败')), 'error')
  } finally {
    updateRemoveSkinState()
  }
})

// "确认"按钮：保存自定义 Node.js 路径后立即重检并重试安装
applyNodePath.addEventListener('click', async () => {
  const path = nodePathInput.value.trim()
  if (!path) {
    showMessage(t('请填写 Node.js 安装目录'), 'error')
    return
  }
  applyNodePath.disabled = true
  showMessage(t('正在保存路径…'))
  const retryId = pendingNodePathBackend
  const retryManual = pendingNodePathManual
  pendingNodePathBackend = ''
  pendingNodePathManual = false
  try {
    await window.qwenAudioAgentDesktop.setNodePath(path)
    nodePathRow.hidden = true
    showMessage(t('路径已保存，正在重新检测…'))
    await detectBackendOptions(true)
    // 自动重试之前失败的安装
    if (retryId) {
      showMessage(t('正在重新安装 {backend}…', {
        backend: backendLabel(retryId),
      }))
      await installBackendRow(retryId, { manual: retryManual })
    }
  } catch (err) {
    showMessage(
      err?.message || t('保存失败，请重试'),
      'error',
    )
  } finally {
    applyNodePath.disabled = false
  }
})

// Constraint validation runs before submit; reveal a hidden invalid model so
// the browser can focus its selector and show the model validation error.
form.addEventListener('invalid', event => {
  if (event.target.dataset.computerField) selectSettingsTab('backend')
  if (event.target.matches('[data-realtime-slot="model"]')) selectSettingsTab('voice')
}, true)

function syncBackendSettings(value) {
  computerAvailable = Boolean(value.computerAvailable)
  activeBackend = value.activeBackend === COMPUTER_BACKEND ? COMPUTER_BACKEND : settings.agentProtocol
}

window.qwenAudioAgentDesktop.onComputerModeChanged?.(enabled => {
  if (!settings || applying) return
  const follow = selectedBackend() === activeBackend
  activeBackend = enabled ? COMPUTER_BACKEND : settings.agentProtocol
  // Keep pending form edits intact when the shortcut changes the live backend.
  renderBackendOptions(follow ? activeBackend : selectedBackend())
  renderRuntime()
  updateApplyState()
})

form.addEventListener('submit', async event => {
  event.preventDefault()
  if (applying || installingBackend || !settings) return
  if (setupStep) {
    if (setupContinue.disabled || !validateSetupStep()) return
    if (setupStep === 'permissions') {
      setSetupStep('voice')
      return
    }
    if (setupStep === 'voice' && !destinationIsRemote()) {
      setSetupStep('backend')
      return
    }
    if (setupStep === 'done') {
      try {
        await window.qwenAudioAgentDesktop.openSetupAssistant()
      } catch {
        showMessage(t('无法打开语音助手'), 'error')
      }
      return
    }
  }
  const applyingInstalledBackend = ['installed', 'apply-failed'].includes(backendInstall?.phase)
    && backendInstall.id === selectedBackend() && !destinationIsRemote()
  applying = true
  if (applyingInstalledBackend) {
    backendInstall.phase = 'applying'
    delete backendInstall.detail
    renderBackendInstallStatus()
  }
  updateApplyState()
  showMessage(t('正在应用…'))
  try {
    const previousReuse = settings.backendVoiceReuse || ''
    const result = await window.qwenAudioAgentDesktop.saveSettings(formSettings())
    if (applyingInstalledBackend) backendInstall.phase = 'applied'
    settings = result.settings
    syncBackendSettings(result)
    renderOrbAppearance(result.orbAppearance || { skin: settings.orbSkin })
    realtimeModelCatalogs = result.realtimeModelCatalogs
    realtimeConfigurationPending = result.realtimeConfigurationPending === true
    runtime = result.runtime
    renderWakeShortcutStatus(result.wakeShortcutRegistered)
    renderMicToggleShortcutStatus(result.micToggleShortcutRegistered)
    render()
    if (previousReuse !== (settings.backendVoiceReuse || '')) void detectBackendOptions(true)
    if (setupStep) {
      setupInstalledBackend.hidden = !applyingInstalledBackend
      setupInstalledBackend.textContent = applyingInstalledBackend
        ? t(installStatusCopy.applied[1], { backend: backendLabel(settings.agentProtocol) }) : ''
      setSetupStep('done')
    } else if (!runtime.gatewayConnected) {
      showMessage(t('配置已保存，Gateway 正在启动…'), 'notice')
    } else if (activeBackend !== COMPUTER_BACKEND && runtime.backend?.modelVerification?.state === 'failed') {
      showMessage(t('设置已保存'), 'notice')
    } else if (activeBackend !== COMPUTER_BACKEND && runtime.backend && !runtime.backend.connected) {
      showMessage(t('Gateway 已启动，后台 Agent 正在连接…'), 'notice')
    } else {
      showMessage(
        t(result.restarted ? '已应用，Gateway 已启动。' : '已应用。'),
        'success',
      )
    }
  } catch (error) {
    if (applyingInstalledBackend) {
      backendInstall.phase = 'apply-failed'
    }
    if (
      String(error?.message || '').includes('快捷键')
      && String(error?.message || '').includes('占用')
    ) {
      if (String(error.message).includes('麦克风快捷键')) {
        renderMicToggleShortcutStatus(false)
      } else {
        renderWakeShortcutStatus(false)
      }
    }
    showMessage(friendlyError(error, t('应用失败')), 'error')
  } finally {
    applying = false
    if (applyingInstalledBackend) renderBackendOptions(selectedBackend())
    updateApplyState()
  }
})

window.qwenAudioAgentDesktop.loadSettings().then(value => {
  renderMicToggleShortcutStatus(value.micToggleShortcutRegistered)
  settings = value.settings
  renderOrbAppearance(value.orbAppearance || { skin: settings.orbSkin })
  realtimeModelCatalogs = value.realtimeModelCatalogs
  realtimeConfigurationPending = value.realtimeConfigurationPending === true
  const guidedSetup = value.setupRequired && !value.runtimeError
  settings.agentProtocol = initialBackendSelection({
    configuredBackend: settings.agentProtocol,
    firstRun: value.firstRun && value.setupRequired && !guidedSetup,
  })
  syncBackendSettings(value)
  skins = value.skins || []
  runtime = value.runtime
  renderWakeShortcutStatus(value.wakeShortcutRegistered)
  render()
  if (guidedSetup) setSetupStep('permissions')
  else void refreshPermissions()
  void detectBackendOptions()
  if (value.runtimeError) {
    startupError = value.runtimeError
    showMessage(t('当前配置启动失败：{error}', {
      error: localizeDesktopError(value.runtimeError, t),
    }), 'error')
  }
}).catch(error => {
  showMessage(friendlyError(error, t('读取设置失败')), 'error')
  submit.disabled = true
})

setInterval(() => {
  void refreshRuntime()
}, 2000)
