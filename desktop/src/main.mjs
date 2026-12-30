import {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  safeStorage,
  screen,
  shell,
  systemPreferences,
  Tray,
} from 'electron'
import {
  existsSync,
  readFileSync,
} from 'node:fs'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseEnv, promisify } from 'node:util'
import {
  loadRuntimeEnvironment,
} from '../../shared/runtime-environment.mjs'
import { mergeSearchPath } from '../../shared/path-environment.mjs'
import { createLogger } from '../../shared/logger.mjs'
import {
  desktopOrbUrl,
  isLoopbackUrl,
  isSafeExternalUrl,
  isSameOrigin,
  validateAppUrl,
} from './security.mjs'
import {
  desktopTranslator,
  effectiveDesktopLanguage,
} from './i18n.mjs'
import { readGatewayHealth } from '../../shared/gateway/http-client.mjs'
import { GatewayConnectionProfileStore } from '../../shared/gateway/connection-profiles.mjs'
import {
  desktopGatewayCredential,
  desktopGatewayTransport,
  parseDesktopGatewayInput,
  prepareDesktopGatewayConnection,
} from './gateway-connection.mjs'
import {
  findRunningGateway,
} from '../../shared/gateway/lease.mjs'
import {
  desktopGatewayCompatibility,
  desktopGatewayEnvironment,
  EmbeddedGateway,
  resolveBorrowedGatewayAttachment,
} from './gateway-process.mjs'
import {
  DESKTOP_ORB_HEIGHT,
  DESKTOP_ORB_WIDTH,
  desktopConversationPanelBounds,
  desktopOrbAnchorFromPanel,
  desktopOrbBounds,
  desktopSurfaceLayout,
} from './desktop-surface-layout.mjs'
import { createOrbPlacement } from './orb-placement.mjs'
import { bindOrbShell, configureOrbWindow } from './orb-shell.mjs'
import {
  COMPUTER_BACKEND, createDesktopSelection, gatewaySettingsPatch,
  skydiveFrontendAvailable, validateSkydiveSettings,
} from './backend/desktop-selection.mjs'
import { loadSkydiveHost } from './backend/skydive-host.mjs'
import { computerKeys, publicComputerSettings } from '../../shared/computer-settings.mjs'
import { createSettingsStore } from './settings-store.mjs'
import { desktopClientPaths } from './client-paths.mjs'
import { createDesktopBackendManagement } from './backend/management.mjs'
import {
  clientSettingsPatch,
  realtimeSettingsConfigured,
  realtimeSettingsConfiguration,
  realtimeSettingsChanged,
  updateSettingsContent,
  validateBackendVoiceReuse,
} from './settings-config.mjs'
import { runtimePathEnvironment, userConfigDirectory } from '../../shared/runtime-paths.mjs'
import { assertRealtimeFrontendModel } from '../../shared/realtime-provider-catalog.mjs'
import { DesktopWakeWordRuntime } from './wake-word/runtime.mjs'
import { validateWakeWordForModel } from './wake-word/model-manager.mjs'
import {
  effectiveOrbSkin as resolveEffectiveOrbSkin,
  importSkin,
  listSkins,
  removeSkin,
} from './skin-store.mjs'
import {
  BUILTIN_ORB_SKINS,
} from '../../shared/orb-skin-catalog.mjs'
import {
  startDesktopRendererServer,
} from './renderer-server.mjs'
import {
  expandProcessPath,
} from './process-path.mjs'
import {
  createDesktopUpdater,
} from './updater.mjs'
import { createGracefulShutdown } from './graceful-shutdown.mjs'
import { DesktopPresence } from './desktop-presence.mjs'
import { createElectronGatewayCredentialStore } from './gateway-credential-store.mjs'
import { ComputerUsePreview } from './computer-use-preview.mjs'
import { computerUseAccessibility, desktopComputerUseExecutable } from './computer-use-permissions.mjs'
import { desktopPermissionStatus, requestDesktopPermission } from './onboarding-permissions.mjs'

// Gateway paths belong to the Gateway; Electron's userData holds only client
// preferences, credentials, presentation assets and local caches.
app.setName('Qwen Audio Agent')
const clientPaths = desktopClientPaths(app.getPath('userData'))

const here = dirname(fileURLToPath(import.meta.url))
const sourceRoot = resolve(here, '../..')
const runtimeRoot = app.isPackaged
  ? resolve(process.resourcesPath, 'runtime')
  : sourceRoot
const expectedConfigPath = resolve(
  userConfigDirectory(process.env),
  'config.env',
)
const configExistedAtLaunch = existsSync(expectedConfigPath)
const runtimeEnvironment = loadRuntimeEnvironment({
  root: runtimeRoot,
  defaultStateDirectory: 'state/desktop',
  prepareBackendRuntime: false,
  generateSecret: false,
})
// Child Gateway processes must use the selected Gateway state root.
process.env.QWAUDIO_STATE_DIR = runtimeEnvironment.stateDirectory
expandProcessPath({ cacheFile: clientPaths.pathCacheFile })
const logger = createLogger({
  component: 'desktop',
  fileName: 'desktop.log',
  directory: clientPaths.logDirectory,
})
const skinsRoot = clientPaths.skinsDirectory
// 设置表单读写共享配置目录的 config.env；悬浮球摆位等
// 窗口状态是桌面专属，经 ui-state.json 留在桌面版自己的数据目录。
const desktopSettingsStore = createSettingsStore({
  configDir: runtimeEnvironment.configDirectory,
  clientDir: clientPaths.directory,
})
const desktopGatewayCredentials = createElectronGatewayCredentialStore({
  filePath: clientPaths.credentialsPath,
  safeStorage,
})
const desktopGatewayProfiles = new GatewayConnectionProfileStore({
  filePath: clientPaths.connectionsPath,
  credentialStore: desktopGatewayCredentials,
})
let desktopConversationSessionId = desktopSettingsStore.conversationSession.load()
const desktopGatewayClientInstanceId = desktopSettingsStore.gatewayClientInstance.load()
const orbPlacement = createOrbPlacement({
  getDisplays: () => screen.getAllDisplays(),
  orbSize: { width: DESKTOP_ORB_WIDTH, height: DESKTOP_ORB_HEIGHT },
  loadState: () => desktopSettingsStore.orbPosition.load(),
  saveState: state => desktopSettingsStore.orbPosition.save(state),
})

// 生效皮肤：内置 id 直接用；导入皮肤缺包时回退 fluid（skin-store 单一实现）。
function effectiveOrbSkin(orbSkin) {
  return resolveEffectiveOrbSkin(orbSkin, { skinsRoot })
}
logger.info('desktop.starting', {
  version: app.getVersion(),
  packaged: app.isPackaged,
  platform: process.platform,
  arch: process.arch,
})
const fallbackPage = resolve(here, 'orb-unavailable.html')
const fallbackUrl = pathToFileURL(fallbackPage).href
const settingsPage = resolve(here, 'settings.html')
const webRoot = resolve(sourceRoot, 'web/dist')
const initialSettings = desktopSettingsStore.load()
let desktopLanguage = initialSettings.language
let desktopWakeWordEnabled = initialSettings.wakeWordEnabled
let desktopWakeWordPhrase = initialSettings.wakeWord

function systemDesktopLanguage() {
  // Chromium's locale may disagree with the macOS language preference.
  const preferred = process.platform === 'darwin' ? app.getPreferredSystemLanguages()[0] : ''
  return effectiveDesktopLanguage('auto', preferred || app.getLocale())
}

const desktopText = (text, params) => desktopTranslator(
  desktopLanguage,
  systemDesktopLanguage(),
)(text, params)
let configuredGatewayOrigin = validateAppUrl(initialSettings.gatewayUrl)
let appOrigin = configuredGatewayOrigin
let setupRequired = (
  !configExistedAtLaunch
  || (
    isLoopbackUrl(configuredGatewayOrigin)
    && !desktopSettingsStore.ready()
  )
)
const preloadPath = resolve(here, 'preload.cjs')

let mainWindow = null
let settingsWindow = null
let rendererServer = null
let desktopTaskCount = 0
let desktopTaskPlacement = 'below'
let desktopOrbOffsetX = 0
// Panel expansion can clamp away the orb's original position. Restore that
// anchor on collapse unless the panel has since moved.
let desktopOrbAnchor = null
let desktopPanelBounds = null
let desktopPreviewInset = 0
let desktopPreviewBounds = null
let desktopPreviewOrigin = null
let desktopSurfaceMode = 'orb'
let reconnectTimer = null
let embeddedGateway = null
let borrowedGatewayOrigin = ''
let gatewayCrashCount = 0
let lastRuntimeError = ''
let desktopUpdater = null
let tray = null
let pixels
const pixelHost = await loadSkydiveHost({
  platform: process.platform, packaged: app.isPackaged, resourcesPath: process.resourcesPath,
  BrowserWindow, ipcMain,
}).catch(error => {
  logger.warn('skydive.desktop_unavailable', { code: error.code })
  return null
})
const computerAvailable = Boolean(pixelHost)
let computerGeneration = 0
let computerSilent = false
function setComputerSilent(value) {
  if (computerShortcutState() !== true || typeof value !== 'boolean') throw Error('Skydive is inactive')
  computerSilent = value
  embeddedGateway.child.postMessage({
    type: 'computer-mode', enabled: true, silent: value, generation: computerGeneration,
  })
  logger.info('computer_use.silent', { enabled: value })
  refreshComputerShortcuts()
  return value
}
const backendSelection = createDesktopSelection(initialSettings.agentProtocol)
function computerShortcutState() {
  if (!computerAvailable || !embeddedGateway?.child) return null
  return skydiveFrontendAvailable(desktopSettingsStore.load()) ? backendSelection.computer : null
}
function refreshComputerShortcuts() {
  if (!computerAvailable) return
  createTray()
  const mode = computerShortcutState()
  for (const win of [mainWindow, settingsWindow]) {
    if (win && !win.isDestroyed()) {
      win.webContents.send('qwen-audio-agent:computer-mode-changed', mode, computerSilent)
    }
  }
}
function ensurePixelHost() {
  if (pixels) return
  pixels = pixelHost({
    screen, desktopCapturer, systemPreferences, globalShortcut,
    onOverlayChange: fields => logger.info('computer_use.overlay_change', fields),
    onEmergency: () => switchComputerMode(false, 'emergency_stop'),
    onActivity: working => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('qwen-audio-agent:computer-activity', working)
      }
    },
    tray: { setTitle: title => tray?.setTitle(title) },
    onReady: granted => logger.info('pixel.input_ready', {
      owner: app.isPackaged ? app.getName() : 'Electron',
      granted, screen: systemPreferences.getMediaAccessStatus('screen'),
      microphone: systemPreferences.getMediaAccessStatus('microphone'),
    }),
  })
}
function switchComputerMode(enabled, reason = 'mode_switch') {
  if (enabled) {
    try {
      validateSkydiveSettings(desktopSettingsStore.load(), configuredGatewayEnvironment())
    } catch (error) {
      dialog.showErrorBox('Skydive', desktopText(error.message))
      createTray()
      return
    }
  }
  selectDesktopBackend(enabled ? COMPUTER_BACKEND : backendSelection.previous, reason)
}

function selectDesktopBackend(id, reason) {
  if (id === backendSelection.current) return
  const enabled = id === COMPUTER_BACKEND
  const changed = enabled !== backendSelection.computer
  if (enabled && !embeddedGateway?.child) {
    dialog.showErrorBox('Computer Use', '双脑模式需要当前桌面应用启动的内置 Gateway。')
    createTray()
    return
  }
  if (enabled) {
    try {
      ensurePixelHost()
    } catch (error) {
      if (reason === 'settings') throw error
      dialog.showErrorBox('Skydive', desktopText(error.message))
      createTray()
      return
    }
  }
  if (backendSelection.computer && !enabled) computerGeneration++
  backendSelection.select(id)
  if (!changed) return
  if (!enabled) {
    computerSilent = false
    pixels?.close('mode_off')
    pixels = undefined
  }
  embeddedGateway?.child?.postMessage({ type: 'computer-mode', enabled, reason, generation: computerGeneration })
  logger.info('computer_use.mode', { enabled, reason })
  // Only a user selection may raise the OS prompt. Startup and ordinary
  // sessions never request input access on behalf of Skydive.
  if (enabled && app.isPackaged) {
    const host = pixels
    void host.permission(false).then(status => {
      if (host === pixels && status === 'not-determined') return host.permission(true)
    })
  }
  updateDesktopTaskSurface(desktopTaskCount)
  refreshComputerShortcuts()
}
let gatewayAccessToken = String(
  process.env.QWEN_AUDIO_GATEWAY_CLIENT_TOKEN
  || process.env.QWEN_AUDIO_AGENT_ACCESS_TOKEN
  || '',
).trim()
let gatewayTransport = { fetchImpl: fetch, getTlsOptions: async () => ({}) }
let pendingGatewayPairingCode = null

const computerUsePreview = new ComputerUsePreview({
  BrowserWindow, desktopCapturer, ipcMain, systemPreferences,
  getOrb: () => mainWindow,
  getSkin: () => effectiveOrbSkin(desktopSettingsStore.load().orbSkin),
  onAppearanceChange: appearance => {
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.webContents.send('qwen-audio-agent:settings-orb-appearance', appearance)
    }
  },
  canDock: () => desktopSurfaceMode === 'orb' && mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible(),
  reserveDock: reserveDesktopPreview,
  translate: desktopText, logger,
})

// Global voice on/off shortcut: forwards an IPC message to the orb window so
// the renderer toggles the microphone through the same state machine as
// clicking the mic button (mute / enable / waiting-for-voice-release).
let micToggleShortcut = ''
let micToggleShortcutRegistered = false
let micToggleShortcutPaused = false

function registerMicToggleShortcut(accelerator) {
  if (micToggleShortcut === accelerator && micToggleShortcutRegistered) return true
  const registered = globalShortcut.register(accelerator, () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('qwen-audio-agent:mic-toggle')
    }
  })
  if (!registered) return false
  if (micToggleShortcut && micToggleShortcut !== accelerator) {
    globalShortcut.unregister(micToggleShortcut)
  }
  micToggleShortcut = accelerator
  micToggleShortcutRegistered = true
  return true
}

function pauseMicToggleShortcut() {
  if (micToggleShortcut && micToggleShortcutRegistered) {
    globalShortcut.unregister(micToggleShortcut)
  }
  micToggleShortcutPaused = true
  micToggleShortcutRegistered = false
}

function resumeMicToggleShortcut() {
  micToggleShortcutPaused = false
  micToggleShortcutRegistered = registerMicToggleShortcut(micToggleShortcut)
  return micToggleShortcutRegistered
}

const desktopPresence = new DesktopPresence({
  getWindow: () => mainWindow,
  globalShortcut,
  logger,
})

const desktopWakeWord = new DesktopWakeWordRuntime({
  modelRoot: clientPaths.wakeWordModelDirectory,
  wakeWord: desktopWakeWordPhrase,
  onDetected: () => desktopPresence.wake('wake-word'),
  onError: error => logger.warn('wake_word.failed', { error }),
})
desktopWakeWord.setEnabled(desktopWakeWordEnabled)

ipcMain.on('qwen-audio-agent:wake-word-audio', (event, payload) => {
  if (
    !desktopWakeWordEnabled
    || desktopPresence.state !== 'hidden'
    || !mainWindow
    || mainWindow.isDestroyed()
    || event.sender !== mainWindow.webContents
  ) return
  const audio = typeof payload?.audio === 'string' ? payload.audio : ''
  const sampleRate = Number(payload?.sampleRate)
  if (!audio || audio.length > 128 * 1024 || sampleRate !== 16_000) return
  desktopWakeWord.accept(audio, sampleRate)
})

const MAX_GATEWAY_CRASH_RESTARTS = 3

function configuredOrigin() {
  const settings = desktopSettingsStore.load()
  return {
    origin: validateAppUrl(settings.gatewayUrl),
    settings,
  }
}

async function selectDesktopGatewayCredential(origin) {
  gatewayTransport = await desktopGatewayTransport(origin, desktopGatewayProfiles)
  gatewayAccessToken = await desktopGatewayCredential(
    origin, desktopGatewayProfiles, process.env.QWEN_AUDIO_GATEWAY_CLIENT_TOKEN || '',
  )
  return gatewayAccessToken
}

function readDesktopGatewayHealth(origin) {
  return readGatewayHealth(origin, gatewayTransport.fetchImpl, { accessToken: gatewayAccessToken })
}

function configuredGatewayEnvironment() {
  const raw = readFileSync(runtimeEnvironment.configPath, 'utf8')
  const configured = parseEnv(raw)
  // 自动休眠超时必须与 orb 前端一致：客户端配置可能缺省（首次安装），
  // 这里总是注入归一化后的有效值，避免前端 60 秒隐藏
  // 而网关 sleepTimeoutMs=0 永不休眠的分歧。
  const settings = desktopSettingsStore.load()
  return desktopGatewayEnvironment({
    env: process.env,
    configured: {
      ...configured,
      ...runtimePathEnvironment(runtimeEnvironment),
      QWEN_AUDIO_DESKTOP_AUTO_HIDE_SECONDS: String(settings.autoHideSeconds),
      QWEN_AUDIO_COMPUTER_USE: computerAvailable ? (backendSelection.computer ? '1' : '0') : '',
      QWEN_AUDIO_DESKTOP_COMPUTER_USE_SOCKET: computerUsePreview.socketPath || '',
      ...(process.platform === 'darwin' && { QWEN_AUDIO_DESKTOP_COMPUTER_USE_NATIVE: computerUseExecutable() || '' }),
    },
    runtimeRoot,
    sourceRoot,
  })
}

function gatewayPort(origin) {
  const port = Number(new URL(origin).port)
  return Number.isInteger(port) && port > 0 ? port : 3101
}

function attachRunningGateway(active, environment, event = 'gateway.reused') {
  const attachment = resolveBorrowedGatewayAttachment(active, environment)
  borrowedGatewayOrigin = attachment.origin
  const fields = {
    origin: attachment.origin,
    instanceId: active.lease.instanceId,
    owner: active.lease.owner,
    configurationMatch: attachment.compatibility.compatible,
  }
  if (attachment.compatibility.compatible) {
    logger.info(event, fields)
  } else {
    logger.warn(`${event}_with_runtime_configuration`, {
      ...fields,
      mismatch: attachment.compatibility.code,
      reason: attachment.compatibility.reason,
    })
  }
  return attachment.origin
}

async function startLocalGateway(origin, accessToken = gatewayAccessToken) {
  if (!isLoopbackUrl(origin)) return origin
  if (embeddedGateway?.running) return embeddedGateway.start()
  if (await readGatewayHealth(origin, fetch, { accessToken })) {
    borrowedGatewayOrigin = origin
    return origin
  }
  const environment = configuredGatewayEnvironment()
  const active = await findRunningGateway(runtimeEnvironment.stateDirectory, {
    readHealth: readGatewayHealth,
  })
  if (active) {
    return attachRunningGateway(active, environment)
  }
  borrowedGatewayOrigin = ''
  if (!embeddedGateway) {
    if (process.platform === 'darwin') {
      await computerUsePreview.start().catch(error => logger.warn('computer_use.preview_unavailable', { error }))
    }
    if (embeddedGateway) return embeddedGateway.start()
    embeddedGateway = new EmbeddedGateway({
      preferredPort: gatewayPort(origin),
      envFactory: configuredGatewayEnvironment,
      logger: logger.child({ subsystem: 'embedded_gateway' }),
    })
    embeddedGateway.onGatewayMessage = message => {
      if (message?.type === 'computer-mode-query' && computerAvailable) {
        embeddedGateway?.child?.postMessage({ type: 'computer-mode', enabled: backendSelection.computer, silent: computerSilent, generation: computerGeneration })
        return
      }
      if (message?.type === 'pixel-request' && computerAvailable && embeddedGateway?.child) {
        if (!backendSelection.computer || !pixels) {
          embeddedGateway.child.postMessage({ type: 'pixel-reply', id: message.id, seq: message.seq, error: 'Computer mode disabled' })
        } else {
          void pixels.handle(embeddedGateway.child, message)
        }
        return
      }
      if (message?.type === 'qwen-audio-agent:computer-use-idle') {
        computerUsePreview.finishActivity()
        return
      }
      if (message?.type !== 'qwen-audio-agent:offline-notification') return
      const task = message.task || {}
      new Notification({
        title: '千问 Audio 提醒',
        body: String(task.result || task.objective || ''),
      }).show()
    }
    embeddedGateway.onUnexpectedExit = () => {
      pixels?.stop()
      computerUsePreview.reset()
      lastRuntimeError = '内置 Gateway 意外退出'
      if (gatewayCrashCount >= MAX_GATEWAY_CRASH_RESTARTS) return
      gatewayCrashCount += 1
      const gateway = embeddedGateway
      setTimeout(() => {
        if (embeddedGateway !== gateway || gateway.running) return
        gateway.start().then(restarted => {
          lastRuntimeError = ''
          appOrigin = restarted
          process.env.QWEN_AUDIO_AGENT_URL = restarted
          if (
            mainWindow
            && !mainWindow.isDestroyed()
            && desktopPresence.state !== 'hidden'
          ) {
            void loadQwenAudioAgent(mainWindow)
          }
        }).catch(error => {
          lastRuntimeError = error?.message || String(error)
          logger.error('gateway.restart_failed', { error })
        })
      }, 1000)
    }
  }
  let started
  try {
    started = await embeddedGateway.start({
      preferredPort: gatewayPort(origin),
    })
  } catch (error) {
    const winner = await findRunningGateway(
      runtimeEnvironment.stateDirectory,
      {
        readHealth: readGatewayHealth,
        timeoutMs: 3000,
      },
    )
    if (!winner) throw error
    embeddedGateway = null
    return attachRunningGateway(
      winner,
      environment,
      'gateway.reused_after_race',
    )
  }
  borrowedGatewayOrigin = ''
  gatewayCrashCount = 0
  return started
}

async function ensureDesktopUi() {
  if (!rendererServer) {
    rendererServer = await startDesktopRendererServer({
      webRoot,
      target: () => appOrigin,
      skinsRoot,
      accessToken: () => gatewayAccessToken,
      tlsOptions: () => gatewayTransport.getTlsOptions(),
    })
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createWindow()
  }
}

async function startConfiguredRuntime(settings = configuredOrigin().settings) {
  configuredGatewayOrigin = validateAppUrl(settings.gatewayUrl)
  await selectDesktopGatewayCredential(configuredGatewayOrigin)
  appOrigin = isLoopbackUrl(configuredGatewayOrigin)
    ? await startLocalGateway(configuredGatewayOrigin)
    : configuredGatewayOrigin
  if (backendSelection.computer && !embeddedGateway?.child) {
    switchComputerMode(false)
    dialog.showErrorBox('Computer Use', '当前连接不是内置 Gateway，已保留普通模式。')
  }
  refreshComputerShortcuts()
  process.env.QWEN_AUDIO_AGENT_URL = appOrigin
  process.env.QWEN_AUDIO_ORB_STYLE = settings.orbStyle
  process.env.QWEN_AUDIO_ORB_SKIN = settings.orbSkin
  await ensureDesktopUi()
  lastRuntimeError = ''
  return appOrigin
}

async function runtimeStatus(target = appOrigin) {
  const health = await readDesktopGatewayHealth(target)
  return {
    gatewayConnected: Boolean(health),
    gatewayUrl: String(target || ''),
    realtimeProvider: health?.realtimeProvider || null,
    realtimeLabel: health?.realtimeLabel || null,
    realtimeModel: health?.realtimeModel || null,
    realtimeModelProfile: health?.realtimeModelProfile || null,
    realtimeConfigurationSignature: health?.realtimeConfigurationSignature || '',
    voiceConfigured: health?.voiceConfigured === true,
    realtimeConnection: health?.voiceClients?.realtime || null,
    backend: health?.backend && health.backend.enabled !== false
      ? {
          protocol: health.backend.kind || health.backend.protocol || null,
          label: health.backend.label || null,
          baseUrl: health.backend.baseUrl || null,
          model: health.backend.model || null,
          connected: health.backend.ok === true,
          status: health.backend.status || null,
          code: health.backend.code || null,
          error: health.backend.error || null,
          modelVerification: health.backend.modelVerification || null,
        }
      : null,
  }
}

function isDesktopRendererUrl(value) {
  return Boolean(
    rendererServer
    && isSameOrigin(value, rendererServer.origin),
  )
}

function configurePermissions(window) {
  const electronSession = window.webContents.session
  electronSession.setPermissionCheckHandler((
    _webContents,
    permission,
    requestingOrigin,
    details,
  ) => {
    const origin = details?.securityOrigin || requestingOrigin
    return permission === 'media' && isDesktopRendererUrl(origin)
  })
  electronSession.setPermissionRequestHandler((
    webContents,
    permission,
    callback,
    details,
  ) => {
    const source = details?.requestingUrl
      || details?.securityOrigin
      || webContents.getURL()
    const mediaTypes = details?.mediaTypes || []
    const audioOnly = !mediaTypes.length
      || mediaTypes.every(type => type === 'audio')
    callback(
      permission === 'media'
      && audioOnly
      && isDesktopRendererUrl(source),
    )
  })
}

async function showUnavailable(window) {
  if (window.isDestroyed()) return
  const { skin, skinColor } = computerUsePreview.appearance()
  await window.loadFile(fallbackPage, {
    query: { target: appOrigin, skin, ...(skinColor ? { skinColor } : {}) },
  })
  clearTimeout(reconnectTimer)
  reconnectTimer = setTimeout(() => {
    if (mainWindow === window && !window.isDestroyed()) {
      void loadQwenAudioAgent(window)
    }
  }, 3000)
}

async function loadQwenAudioAgent(window) {
  try {
    if (!rendererServer) throw new Error('desktop renderer is unavailable')
    const settings = desktopSettingsStore.load()
    await window.loadURL(desktopOrbUrl(rendererServer.baseUrl, {
      orbSkin: effectiveOrbSkin(settings.orbSkin),
      autoHideSeconds: settings.autoHideSeconds,
      wakeWordEnabled: settings.wakeWordEnabled,
      language: effectiveDesktopLanguage(settings.language, systemDesktopLanguage()),
      surfaceMode: desktopSurfaceMode,
      sessionId: desktopConversationSessionId,
    }))
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  } catch {
    await showUnavailable(window)
  }
}

function sendDesktopClientSettings(window, settings) {
  if (!window || window.isDestroyed()) return
  window.webContents.send('qwen-audio-agent:client-settings', {
    orbSkin: effectiveOrbSkin(settings.orbSkin),
    autoHideSeconds: settings.autoHideSeconds,
    wakeWordEnabled: settings.wakeWordEnabled,
    language: effectiveDesktopLanguage(settings.language, systemDesktopLanguage()),
  })
  computerUsePreview.renderFrame()
}

function showDesktop(reason = 'tray') {
  if (setupRequired) {
    showSettings()
    return
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    desktopPresence.wake(reason)
    return
  }
  startConfiguredRuntime().then(() => {
    desktopPresence.wake(reason)
  }).catch(error => {
    lastRuntimeError = error?.message || String(error)
    logger.error('runtime.show_failed', { error })
    showSettings()
  })
}

let checkingComputerUsePermissions = false

function computerUseExecutable() {
  return desktopComputerUseExecutable({
    platform: process.platform, packaged: app.isPackaged, resourcesPath: process.resourcesPath, sourceRoot,
  })
}

async function requestMacScreenRecording() {
  app.focus({ steal: true })
  const [major, minor] = process.getSystemVersion().split('.').map(Number)
  if (app.isPackaged && (major > 12 || (major === 12 && minor >= 3))) {
    try {
      // ScreenCaptureKit can register the app even if the older CoreGraphics
      // request used by desktopCapturer returns denied without a prompt.
      const require = createRequire(import.meta.url)
      const native = require(resolve(process.resourcesPath, 'runtime/native/screen-permission.node'))
      await native.requestScreenRecording()
      return
    } catch (error) {
      logger.warn('desktop.screen_permission_request_failed', { error })
    }
  }
  // Electron requests permission in the host process on older systems.
  await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } })
}

const desktopPermissionOptions = {
  systemPreferences,
  desktopCapturer,
  shell,
  requestScreenRecording: requestMacScreenRecording,
  resetScreenRecording: app.isPackaged ? () => promisify(execFile)('/usr/bin/tccutil', [
    'reset', 'ScreenCapture', 'ai.qwenaudio.agent',
  ]) : undefined,
  getAccessibility: request => pixels ? Promise.resolve(pixels.permission(request)) : computerUseAccessibility(computerUseExecutable(), request).catch(error => {
    logger.warn('computer_use.accessibility_check_failed', { error })
    return 'unknown'
  }),
}

async function showComputerUsePermissions() {
  if (checkingComputerUsePermissions) return
  checkingComputerUsePermissions = true
  try {
    const permissions = await desktopPermissionStatus('darwin', desktopPermissionOptions)
    const owners = [
      ['screen', '屏幕录制 · Qwen Audio Agent'],
      ['accessibility', pixels && !app.isPackaged ? '辅助功能 · Electron' : '辅助功能 · Qwen Audio Agent'],
    ]
    const missing = owners.filter(([kind]) => permissions[kind].action)
    const statusLabel = kind => desktopText({
      granted: '已授权', denied: '未授权', restricted: '系统限制', 'not-determined': '待授权',
    }[permissions[kind].status] || '状态未知')
    const { response } = await dialog.showMessageBox({
      type: 'info',
      message: desktopText('桌面操作权限…'),
      detail: owners.map(([kind, label]) => `${desktopText(label)} (${statusLabel(kind)})`).join('\n'),
      buttons: [...missing.map(([, label]) => desktopText(label)), desktopText(missing.length ? '取消' : '确定')],
      cancelId: missing.length,
    })
    if (missing[response]) await requestDesktopPermission('darwin', missing[response][0], desktopPermissionOptions)
  } catch (error) {
    logger.warn('computer_use.permissions_open_failed', { error })
    dialog.showErrorBox(desktopText('桌面操作权限…'), desktopText('暂时无法读取桌面操作权限。'))
  } finally {
    checkingComputerUsePermissions = false
  }
}

function createTray() {
  if (!tray) {
    const iconPath = resolve(
      sourceRoot,
      process.platform === 'darwin'
        ? 'desktop/build/trayTemplate.png'
        : 'desktop/build/icon.png',
    )
    let icon = nativeImage.createFromPath(iconPath)
    if (process.platform !== 'darwin' && !icon.isEmpty()) {
      icon = icon.resize({ width: 18, height: 18 })
    }
    if (process.platform === 'darwin') icon.setTemplateImage(true)
    tray = new Tray(icon)
    tray.setToolTip('Qwen Audio Agent')
  }
  const computerUse = pixels || computerUseExecutable()
  tray.setContextMenu(Menu.buildFromTemplate([
    {
      label: desktopText('显示悬浮球'),
      click: () => showDesktop('tray'),
    },
    {
      label: desktopText('设置…'),
      click: () => showSettings(),
    },
    ...(computerAvailable ? [{
      label: 'Skydive · Computer Use',
      type: 'checkbox',
      checked: backendSelection.computer,
      enabled: computerShortcutState() !== null,
      click: item => switchComputerMode(item.checked),
    }] : []),
    ...(backendSelection.computer && pixels ? [{
      label: desktopText('静默模式'),
      type: 'checkbox',
      checked: computerSilent,
      click: item => setComputerSilent(item.checked),
    }, {
      label: desktopText('清除屏幕绘画和标注'),
      click: () => void pixels?.clearMarks().catch(() => dialog.showErrorBox('Computer Use', desktopText('清除标注失败'))),
    }] : []),
    ...(computerUse ? [{
      label: desktopText('桌面操作权限…'),
      click: () => void showComputerUsePermissions(),
    }] : []),
    { type: 'separator' },
    {
      label: desktopText('退出 Qwen Audio Agent'),
      click: () => app.quit(),
    },
  ]))
  return tray
}

function createWindow() {
  const { workArea } = screen.getPrimaryDisplay()
  const width = DESKTOP_ORB_WIDTH
  const height = DESKTOP_ORB_HEIGHT
  const initialPosition = orbPlacement.initialPosition()
  const window = new BrowserWindow({
    width,
    height,
    minWidth: width,
    minHeight: height,
    maxWidth: workArea.width,
    maxHeight: workArea.height,
    x: initialPosition.x,
    y: initialPosition.y,
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    title: 'qwen-audio-agent',
    autoHideMenuBar: true,
    skipTaskbar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // The floating window is normally unfocused. Keep its renderer timers
      // aligned with Web Audio so playback receipts are not delayed and retried.
      backgroundThrottling: false,
      preload: preloadPath,
    },
  })

  // 悬浮层级与全屏空间可见性统一走 orb-shell 契约（与嵌入宿主同一配方）。
  configureOrbWindow(window)
  configurePermissions(window)

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event, url) => {
    if (isDesktopRendererUrl(url) || url.startsWith(fallbackUrl)) return
    event.preventDefault()
    if (isSafeExternalUrl(url)) void shell.openExternal(url)
  })
  window.once('ready-to-show', () => window.show())
  window.on('move', repositionDesktopPreview)
  window.on('show', () => computerUsePreview.refresh())
  window.on('hide', () => computerUsePreview.refresh())
  window.on('blur', () => {
    orbShell.cancelDrag()
  })
  window.on('closed', () => {
    if (mainWindow === window) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
      mainWindow = null
      desktopTaskCount = 0
      desktopTaskPlacement = 'below'
      desktopOrbOffsetX = 0
      desktopPreviewInset = 0
      desktopPreviewBounds = null
      desktopPreviewOrigin = null
      desktopSurfaceMode = 'orb'
      desktopOrbAnchor = null
      desktopPanelBounds = null
      computerUsePreview.refresh()
    }
  })

  loadQwenAudioAgent(window)
  return window
}

function createSettingsWindow() {
  const { width: workAreaWidth, height: workAreaHeight } = screen
    .getDisplayNearestPoint(screen.getCursorScreenPoint())
    .workAreaSize
  const settingsWindowWidth = Math.max(
    460,
    Math.min(600, workAreaWidth - 48),
  )
  const settingsWindowHeight = Math.max(
    600,
    Math.min(800, workAreaHeight - 48),
  )
  const window = new BrowserWindow({
    width: settingsWindowWidth,
    height: settingsWindowHeight,
    minWidth: 460,
    minHeight: 600,
    title: desktopText('设置'),
    backgroundColor: '#f4f7fb',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: preloadPath,
    },
  })
  window.setMenuBarVisibility(false)
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  window.once('ready-to-show', () => window.show())
  window.on('closed', () => {
    if (settingsWindow === window) {
      settingsWindow = null
      if (desktopPresence.shortcutPaused) desktopPresence.resumeShortcut()
      if (micToggleShortcutPaused) resumeMicToggleShortcut()
    }
  })
  void window.loadFile(settingsPage, { query: { systemLanguage: systemDesktopLanguage() } })
  return window
}

function showSettings() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    if (settingsWindow.isMinimized()) settingsWindow.restore()
    settingsWindow.show()
    settingsWindow.focus()
    return
  }
  settingsWindow = createSettingsWindow()
}

// 悬浮球 IPC（拖拽、生命周期、打开设置、请求退出）统一走 orb-shell 契约
// 绑定：桌面版与嵌入宿主共用同一份实现，防止两个外壳漂移。
const orbShell = bindOrbShell({
  ipc: ipcMain,
  getWindow: () => mainWindow,
  presence: desktopPresence,
  logger,
  onOpenSettings: () => showSettings(),
  onLoadSurface: () => desktopSurfaceMode,
  isComputerActive: () => Boolean(pixels?.active),
  onSetSurface: mode => {
    const selected = setDesktopSurfaceMode(mode)
    if (selected === 'panel') desktopPresence.wake('panel')
    return selected
  },
  onSetConversationSession: sessionId => {
    desktopConversationSessionId = desktopSettingsStore.conversationSession.save(sessionId)
    return desktopConversationSessionId
  },
  onQuit: () => app.quit(),
  onDragEnd: () => {
    if (desktopPreviewBounds) desktopPreviewOrigin = currentDesktopOrbBounds(mainWindow.getBounds())
    updateDesktopTaskSurface(desktopTaskCount)
    // Task cards and the preview can offset the surface from the orb itself.
    const orbBounds = desktopPreviewOrigin || currentDesktopOrbBounds(mainWindow.getBounds())
    desktopOrbAnchor = { x: orbBounds.x, y: orbBounds.y }
    orbPlacement.recordPosition(desktopOrbAnchor)
  },
})

function currentDesktopOrbBounds(bounds) {
  return desktopOrbBounds(bounds, {
    taskCount: desktopTaskCount,
    placement: desktopTaskPlacement,
    orbOffsetX: desktopOrbOffsetX,
    previewInset: desktopPreviewInset,
  })
}

function reserveDesktopPreview(visible) {
  const restore = visible ? null : desktopPreviewOrigin
  desktopPreviewOrigin = visible ? currentDesktopOrbBounds(mainWindow.getBounds()) : null
  return updateDesktopTaskSurface(desktopTaskCount, visible, restore)
}

function repositionDesktopPreview() {
  if (!desktopPreviewBounds || !mainWindow || mainWindow.isDestroyed()) return
  const orb = currentDesktopOrbBounds(mainWindow.getBounds())
  const { width, height } = desktopPreviewBounds
  const next = {
    x: orb.x - Math.max(0, Math.floor((width - orb.width) / 2)),
    y: orb.y + orb.height + desktopPreviewInset - height,
    width,
    height,
  }
  // Preserve native moves when opening the panel or releasing the dock.
  if (desktopPreviewOrigin && (next.x !== desktopPreviewBounds.x || next.y !== desktopPreviewBounds.y)) {
    desktopPreviewOrigin = orb
  }
  desktopPreviewBounds = next
  computerUsePreview.reposition(next)
}

function sendDesktopTaskPlacement() {
  mainWindow?.webContents.send(
    'qwen-audio-agent:task-card-placement',
    {
      placement: desktopTaskPlacement,
      orbOffsetX: desktopOrbOffsetX,
      previewInset: desktopPreviewInset,
    },
  )
}

function setDesktopSurfaceMode(requestedMode) {
  if (!mainWindow || mainWindow.isDestroyed()) return 'orb'
  const mode = requestedMode === 'panel' ? 'panel' : 'orb'
  if (mode === desktopSurfaceMode) return mode

  const bounds = mainWindow.getBounds()
  if (mode === 'panel') {
    const orbBounds = desktopPreviewOrigin || currentDesktopOrbBounds(bounds)
    const workArea = screen.getDisplayMatching(orbBounds).workArea
    // Capture the orb before panel expansion can clamp its position.
    desktopOrbAnchor = { x: orbBounds.x, y: orbBounds.y }
    desktopSurfaceMode = 'panel'
    computerUsePreview.refresh()
    orbShell.cancelDrag()
    mainWindow.setAlwaysOnTop(false)
    mainWindow.setVisibleOnAllWorkspaces(false)
    mainWindow.setSkipTaskbar(false)
    mainWindow.setHasShadow(true)
    mainWindow.setBounds(desktopConversationPanelBounds({
      orbBounds,
      workArea,
    }), false)
    // Use the actual bounds: the window manager may adjust the requested size
    // or position. A later native panel drag should follow its new position.
    desktopPanelBounds = mainWindow.getBounds()
    mainWindow.show()
    mainWindow.focus()
    return desktopSurfaceMode
  }

  // A stationary panel restores the original orb, even if expansion was
  // clamped at an edge. A moved panel keeps the existing follow-position behavior.
  let orbAnchor = null
  let anchorWorkArea = null
  if (
    desktopOrbAnchor
    && desktopPanelBounds?.x === bounds.x
    && desktopPanelBounds?.y === bounds.y
  ) {
    const anchorDisplay = orbPlacement.displayForPosition(desktopOrbAnchor)
    if (anchorDisplay) {
      const clamped = orbPlacement.clampToDisplay(desktopOrbAnchor, anchorDisplay)
      orbAnchor = {
        x: clamped.x,
        y: clamped.y,
        width: DESKTOP_ORB_WIDTH,
        height: DESKTOP_ORB_HEIGHT,
      }
      anchorWorkArea = anchorDisplay.workArea
    }
  }
  if (!orbAnchor) {
    const workArea = screen.getDisplayMatching(bounds).workArea
    orbAnchor = desktopOrbAnchorFromPanel({ bounds, workArea })
    anchorWorkArea = workArea
  }
  desktopSurfaceMode = 'orb'
  desktopPanelBounds = null
  mainWindow.setSkipTaskbar(true)
  mainWindow.setHasShadow(false)
  configureOrbWindow(mainWindow)
  orbPlacement.recordPosition(orbAnchor)
  const layout = desktopSurfaceLayout({
    bounds: orbAnchor,
    currentTaskCount: 0,
    taskCount: desktopTaskCount,
    placement: desktopTaskPlacement,
    workArea: anchorWorkArea,
    silentRow: backendSelection.computer,
  })
  desktopPreviewInset = layout.previewInset || 0
  desktopTaskPlacement = layout.placement
  desktopOrbOffsetX = layout.orbOffsetX
  sendDesktopTaskPlacement()
  mainWindow.setBounds(layout.bounds, false)
  computerUsePreview.refresh()
  return desktopSurfaceMode
}

function updateDesktopTaskSurface(value, previewOpen = Boolean(desktopPreviewBounds), restoreOrb = null) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const taskCount = Math.min(100, Math.max(0, Math.floor(Number(value) || 0)))
  if (desktopSurfaceMode === 'panel') {
    desktopTaskCount = taskCount
    desktopPreviewInset = 0
    desktopPreviewBounds = null
    return
  }
  const bounds = mainWindow.getBounds()
  const orbBounds = restoreOrb || currentDesktopOrbBounds(bounds)
  const workArea = screen.getDisplayMatching(orbBounds).workArea
  const layout = desktopSurfaceLayout({
    bounds: restoreOrb || bounds,
    currentTaskCount: restoreOrb ? 0 : desktopTaskCount,
    taskCount,
    placement: desktopTaskPlacement,
    orbOffsetX: desktopOrbOffsetX,
    workArea,
    previewOpen,
    silentRow: backendSelection.computer,
    currentPreviewInset: restoreOrb ? 0 : desktopPreviewInset,
  })
  desktopTaskCount = taskCount
  desktopTaskPlacement = layout.placement
  desktopOrbOffsetX = layout.orbOffsetX
  desktopPreviewInset = layout.previewInset || 0
  desktopPreviewBounds = layout.preview || null
  sendDesktopTaskPlacement()
  const next = layout.bounds
  if (
    bounds.x !== next.x
    || bounds.y !== next.y
    || bounds.width !== next.width
    || bounds.height !== next.height
  ) {
    // The orb is the visual anchor. Animating the transparent window bounds
    // makes the orb appear to slide before the renderer applies its offset.
    mainWindow.setBounds(next, false)
  }
  repositionDesktopPreview()
  return desktopPreviewBounds
}

ipcMain.on('qwen-audio-agent:task-card-count', (event, value) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return
  updateDesktopTaskSurface(value)
})

ipcMain.handle('qwen-audio-agent:wake-shortcut-pause', event => {
  if (!settingsWindow || event.sender !== settingsWindow.webContents) {
    throw new Error('无权修改显示快捷键')
  }
  desktopPresence.pauseShortcut()
  return true
})

ipcMain.handle('qwen-audio-agent:wake-shortcut-resume', event => {
  if (!settingsWindow || event.sender !== settingsWindow.webContents) {
    throw new Error('无权修改显示快捷键')
  }
  return desktopPresence.resumeShortcut()
})

ipcMain.handle('qwen-audio-agent:mic-toggle-shortcut-pause', event => {
  if (!settingsWindow || event.sender !== settingsWindow.webContents) {
    throw new Error('无权修改麦克风快捷键')
  }
  pauseMicToggleShortcut()
  return true
})

ipcMain.handle('qwen-audio-agent:mic-toggle-shortcut-resume', event => {
  if (!settingsWindow || event.sender !== settingsWindow.webContents) {
    throw new Error('无权修改麦克风快捷键')
  }
  return resumeMicToggleShortcut()
})

ipcMain.on('qwen-audio-agent:open-external', async (event, value) => {
  if (!settingsWindow || event.sender !== settingsWindow.webContents) return
  let target
  try {
    target = new URL(String(value))
  } catch {
    return
  }
  if (target.protocol !== 'https:') return
  const { response } = await dialog.showMessageBox(settingsWindow, {
    type: 'question',
    buttons: [desktopText('打开'), desktopText('取消')],
    defaultId: 0,
    cancelId: 1,
    title: desktopText('打开外部链接'),
    message: desktopText('即将在浏览器中打开：{url}', { url: target.href }),
  })
  if (response === 0) void shell.openExternal(target.href)
})

ipcMain.handle('qwen-audio-agent:orb-computer-silent', (event, value) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw Error('Unauthorized')
  return value === undefined ? computerSilent : setComputerSilent(value)
})

ipcMain.handle('qwen-audio-agent:orb-computer-mode-read', event => {
  if (!mainWindow || event.sender !== mainWindow.webContents || !computerAvailable) return null
  return computerShortcutState()
})

ipcMain.handle('qwen-audio-agent:orb-computer-mode', (event, enabled) => {
  if (!mainWindow || event.sender !== mainWindow.webContents || !computerAvailable || typeof enabled !== 'boolean') {
    throw new Error('无法切换双脑桌面控制')
  }
  if (enabled !== backendSelection.computer) switchComputerMode(enabled)
  return computerShortcutState()
})

ipcMain.handle('qwen-audio-agent:settings-load', async event => {
  if (!settingsWindow || event.sender !== settingsWindow.webContents) {
    throw new Error('无权读取设置')
  }
  const settings = desktopSettingsStore.load()
  const modelCatalogs = desktopSettingsStore.modelCatalogs()
  const runtime = setupRequired
    ? {
        gatewayConnected: false,
        gatewayUrl: String(appOrigin || ''),
        realtimeProvider: null,
        realtimeLabel: null,
        realtimeModel: null,
        voiceConfigured: false,
        realtimeConnection: null,
        backend: null,
      }
    : await runtimeStatus()
  return {
    settings: publicComputerSettings(settings, process.env),
    computerAvailable: computerAvailable && !borrowedGatewayOrigin,
    activeBackend: backendSelection.current,
    orbAppearance: computerUsePreview.appearance(),
    realtimeModelCatalogs: modelCatalogs,
    realtimeConfigurationPending: Boolean(
      isLoopbackUrl(configuredGatewayOrigin)
      && runtime.realtimeConfigurationSignature
      && realtimeSettingsChanged(settings, settings, modelCatalogs, runtime.realtimeConfigurationSignature)
    ),
    skins: [...BUILTIN_ORB_SKINS, ...listSkins(skinsRoot)],
    runtime,
    setupRequired,
    firstRun: !configExistedAtLaunch,
    runtimeError: lastRuntimeError || null,
    wakeShortcutRegistered: desktopPresence.shortcutRegistered,
    micToggleShortcutRegistered: micToggleShortcutRegistered,
    restartRequired: false,
  }
})

ipcMain.handle('qwen-audio-agent:set-node-path', async (event, nodePath) => {
  if (!settingsWindow || event.sender !== settingsWindow.webContents) {
    throw new Error('无权设置 Node.js 路径')
  }
  const trimmed = String(nodePath || '').trim()
  if (!trimmed) throw new Error('路径不能为空')

  if (!existsSync(trimmed)) {
    throw new Error(`目录不存在：${trimmed}`)
  }

  // Node discovery is a local Gateway launch setting, persisted by the store.
  desktopSettingsStore.save({ nodePath: trimmed })

  // 立即生效：直接操作 PATH，不依赖 spawnSync（打包后可能不可用）
  process.env.QWEN_AUDIO_AGENT_NODE_PATH = trimmed
  process.env.PATH = mergeSearchPath(process.env.PATH, trimmed, {
    platform: process.platform,
    prepend: false,
  })

  // 再跑 expandProcessPath 利用 where/reg 补充其他路径（失败不影响已设置的路径）
  try {
    expandProcessPath({ cacheFile: clientPaths.pathCacheFile })
  } catch {
    logger.warn('node-path.expand-failed', { path: trimmed })
  }

  logger.info('node-path.set', { path: trimmed })
  return { ok: true }
})

ipcMain.handle('qwen-audio-agent:settings-runtime-status', async event => {
  if (!settingsWindow || event.sender !== settingsWindow.webContents) {
    throw new Error('无权读取运行状态')
  }
  return runtimeStatus()
})

ipcMain.handle('qwen-audio-agent:settings-permissions', event => {
  if (event.sender !== settingsWindow?.webContents) throw new Error('无权检查系统权限')
  return desktopPermissionStatus(process.platform, desktopPermissionOptions)
})

ipcMain.handle('qwen-audio-agent:settings-permission-request', (event, kind) => {
  const requestingWindow = settingsWindow
  if (event.sender !== requestingWindow?.webContents) throw new Error('无权请求系统权限')
  return requestDesktopPermission(process.platform, kind, {
    ...desktopPermissionOptions,
    onMicrophonePromptClosed: () => {
      if (settingsWindow !== requestingWindow || requestingWindow.isDestroyed()) return
      app.focus({ steal: true })
      showSettings()
    },
  })
})

ipcMain.handle('qwen-audio-agent:settings-screen-permission-retry', event => {
  if (event.sender !== settingsWindow?.webContents) throw new Error('无权请求系统权限')
  return requestDesktopPermission(process.platform, 'screen', desktopPermissionOptions, { retry: true })
})

ipcMain.handle('qwen-audio-agent:settings-reveal-accessibility-helper', event => {
  if (event.sender !== settingsWindow?.webContents) throw new Error('无权读取设置')
  const executable = pixels ? process.execPath : computerUseExecutable()
  if (!executable) throw new Error(desktopText('无法找到桌面操作组件。'))
  shell.showItemInFolder(resolve(executable, '../../..'))
})

ipcMain.handle('qwen-audio-agent:settings-open-assistant', event => {
  if (event.sender !== settingsWindow?.webContents || setupRequired || !mainWindow || mainWindow.isDestroyed()) {
    throw new Error('无法打开语音助手')
  }
  desktopPresence.wake('settings')
  settingsWindow.close()
})

ipcMain.handle('qwen-audio-agent:open-logs', async event => {
  if (!settingsWindow || event.sender !== settingsWindow.webContents) {
    throw new Error('无权打开日志目录')
  }
  logger.info('logs.opened', { directory: logger.directory })
  const failure = await shell.openPath(logger.directory)
  if (failure) throw new Error(`无法打开日志目录：${failure}`)
  return logger.directory
})

const backendManagement = createDesktopBackendManagement({
  configPath: runtimeEnvironment.configPath,
  pathCacheFile: clientPaths.pathCacheFile,
  confirmScript: async step => {
    if (!settingsWindow || settingsWindow.isDestroyed()) return false
    const { response } = await dialog.showMessageBox(settingsWindow, {
      type: 'warning',
      message: desktopText('即将执行官方安装脚本'),
      detail: desktopText(
        '该后台 Agent 没有 npm 安装包，主进程将执行官方安装脚本：\n\n{command}\n\n请确认你信任该脚本来源后再继续。',
        { command: step.command },
      ),
      buttons: [desktopText('执行'), desktopText('取消')],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    })
    return response === 0
  },
  onInstallProgress: progress => {
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.webContents.send(
        'qwen-audio-agent:backend-install-progress',
        progress,
      )
    }
  },
  onConfigured: ({ backend, result }) => {
    logger.info('backend.configuration_opened', {
      backend,
      action: result.action?.kind,
    })
  },
})

ipcMain.handle('qwen-audio-agent:settings-detect-backends', async (event, options) => {
  if (!settingsWindow || event.sender !== settingsWindow.webContents) {
    throw new Error('无权检测后台 Agent')
  }
  return backendManagement.detectBackends({ force: options?.force === true })
})

ipcMain.handle('qwen-audio-agent:backend-install', async (event, payload) => {
  if (!settingsWindow || event.sender !== settingsWindow.webContents) {
    throw new Error('无权安装后台 Agent')
  }
  return backendManagement.install(payload)
})

ipcMain.handle('qwen-audio-agent:backend-configure', async (event, payload) => {
  if (!settingsWindow || event.sender !== settingsWindow.webContents) {
    throw new Error('无权启动后台 Agent 配置')
  }
  return backendManagement.configure(payload)
})

ipcMain.handle('qwen-audio-agent:updater-status', event => {
  if (!settingsWindow || event.sender !== settingsWindow.webContents) {
    throw new Error('无权读取更新状态')
  }
  return desktopUpdater?.state() || null
})

ipcMain.handle('qwen-audio-agent:updater-check', async event => {
  if (!settingsWindow || event.sender !== settingsWindow.webContents) {
    throw new Error('无权检查更新')
  }
  return desktopUpdater ? desktopUpdater.check() : null
})

// 仅在安装包已下载完成时允许触发安装，避免误重启。
ipcMain.handle('qwen-audio-agent:updater-install', event => {
  if (!settingsWindow || event.sender !== settingsWindow.webContents) {
    throw new Error('无权安装更新')
  }
  if (desktopUpdater?.state().phase === 'downloaded') {
    desktopUpdater.install()
  }
})

ipcMain.handle('qwen-audio-agent:settings-save', async (event, settings) => {
  if (!settingsWindow || event.sender !== settingsWindow.webContents) {
    throw new Error('无权保存设置')
  }
  return applyDesktopSettings(settings)
})

async function applyDesktopSettings(settings) {
  const target = parseDesktopGatewayInput(settings.gatewayUrl)
  const { origin: nextOrigin, remote } = target
  // Remote configuration belongs to its Gateway host. Only client preferences
  // are applied here; stale local model/backend fields must not block pairing.
  const useComputer = !remote && settings.agentProtocol === COMPUTER_BACKEND
  if (useComputer && (!computerAvailable || borrowedGatewayOrigin)) {
    throw Error('Computer Use 仅支持本机内置 Gateway。')
  }
  settings = { ...(remote ? clientSettingsPatch(settings) : gatewaySettingsPatch(settings)), gatewayUrl: nextOrigin }
  const current = readFileSync(runtimeEnvironment.configPath, 'utf8')
  const previous = desktopSettingsStore.load()
  const content = updateSettingsContent(current, settings, { scope: 'gateway', effectiveSettings: previous })
  const normalized = desktopSettingsStore.preview(settings)
  if (useComputer) {
    validateSkydiveSettings(normalized, { ...process.env, ...parseEnv(content) })
  }
  if (!remote) validateBackendVoiceReuse(normalized)
  const modelCatalogs = remote ? undefined : desktopSettingsStore.modelCatalogs()
  const connection = await prepareDesktopGatewayConnection(target, {
    profileStore: desktopGatewayProfiles,
    clientInstanceId: desktopGatewayClientInstanceId,
    label: app.getName(),
    fallbackAccessToken: process.env.QWEN_AUDIO_GATEWAY_CLIENT_TOKEN || '',
  })
  const credentialChanged = connection.credential !== gatewayAccessToken
  if (!remote && !connection.connected && !realtimeSettingsConfigured(normalized, modelCatalogs)) {
    const frontend = realtimeSettingsConfiguration(normalized, modelCatalogs)
    assertRealtimeFrontendModel(frontend.active)
    throw new Error(frontend.missingConfigurationMessage)
  }
  const gatewayChanged = nextOrigin !== configuredGatewayOrigin
  if (useComputer && connection.connected && nextOrigin !== embeddedGateway?.origin
    && (gatewayChanged || !embeddedGateway?.running)) {
    throw Error('Computer Use 仅支持本机内置 Gateway。')
  }
  const nextBackend = useComputer ? COMPUTER_BACKEND : normalized.agentProtocol
  // An owned Gateway may have selected another loopback port. Compare its
  // actual snapshot, not two settings views resolved against the new catalog.
  const runningSignature = connection.realtimeConfigurationSignature || (
    !remote && !gatewayChanged && embeddedGateway?.running
      ? (await readDesktopGatewayHealth(appOrigin))?.realtimeConfigurationSignature
      : ''
  )
  const realtimeChanged = !remote && realtimeSettingsChanged(
    previous, normalized, modelCatalogs, runningSignature,
  )
  const realtimeProviderChanged = (
    previous.realtimeProvider !== normalized.realtimeProvider
  )
  const backendChanged = previous.agentProtocol !== normalized.agentProtocol
  const backendModelChanged = previous.backendModel !== normalized.backendModel
  const backendReuseChanged = previous.backendVoiceReuse !== normalized.backendVoiceReuse
  const backendConnectionChanged = (
    previous.backendOwnership !== normalized.backendOwnership
    || previous.backendUrl !== normalized.backendUrl
    || previous.backendCredential !== normalized.backendCredential
    || backendReuseChanged
  )
  const orbSkinChanged = previous.orbSkin !== normalized.orbSkin
  const autoHideChanged = (
    previous.autoHideSeconds !== normalized.autoHideSeconds
  )
  const wakeShortcutChanged = previous.wakeShortcut !== normalized.wakeShortcut
  const micToggleShortcutChanged = (
    previous.micToggleShortcut !== normalized.micToggleShortcut
  )
  const wakeWordChanged = (
    previous.wakeWordEnabled !== normalized.wakeWordEnabled
    || previous.wakeWord !== normalized.wakeWord
  )
  const languageChanged = previous.language !== normalized.language
  const computerChanged = Object.keys(computerKeys).some(key => previous[key] !== normalized[key])
  if (computerChanged) {
    if (!computerAvailable || borrowedGatewayOrigin || remote) throw Error('Computer Use 仅支持本机内置 Gateway。')
    if (pixels?.active) throw Error('请先结束当前桌面任务，再更改 Computer Use 设置。')
    if (normalized.computerBaseUrl !== previous.computerBaseUrl && !settings.computerApiKey?.trim()) {
      throw Error('更换服务地址时请重新填写 API Key。')
    }
    if (Boolean(normalized.computerBaseUrl) !== Boolean(normalized.computerApiKey)) {
      throw Error('请同时设置服务地址和 API Key。')
    }
  }
  const gatewayRuntimeChanged = (
    computerChanged
    || gatewayChanged
    || realtimeChanged
    || backendChanged
    || backendModelChanged
    || backendConnectionChanged
  )
  if (
    previous.wakeWord !== normalized.wakeWord
    || (normalized.wakeWordEnabled && !previous.wakeWordEnabled)
  ) {
    normalized.wakeWord = validateWakeWordForModel(
      clientPaths.wakeWordModelDirectory,
      normalized.wakeWord,
    )
  }
  if (settings.wakeWord !== undefined) {
    settings = { ...settings, wakeWord: normalized.wakeWord }
  }
  if (!remote && connection.connected && gatewayChanged
    && nextOrigin !== embeddedGateway?.origin && backendReuseChanged && normalized.backendVoiceReuse) {
    throw new Error('当前 Gateway 由其他进程管理，请先停止它再切换后台凭据。')
  }
  if (!remote && nextOrigin === borrowedGatewayOrigin && gatewayRuntimeChanged) {
    const borrowedHealth = await readDesktopGatewayHealth(borrowedGatewayOrigin)
    if (borrowedHealth) {
      if (backendReuseChanged) {
        throw new Error('当前 Gateway 由其他进程管理，请先停止它再切换后台凭据。')
      }
      const nextEnvironment = desktopGatewayEnvironment({
        env: process.env,
        configured: parseEnv(content),
        runtimeRoot,
        sourceRoot,
      })
      const compatibility = desktopGatewayCompatibility(
        borrowedHealth,
        nextEnvironment,
      )
      if (!compatibility.compatible) {
        throw new Error(
          `${compatibility.reason}；当前 Gateway 由其他进程管理，请先停止它再应用该设置`,
        )
      }
    }
    if (!borrowedHealth) borrowedGatewayOrigin = ''
  }
  try {
    if (
      wakeShortcutChanged
      && !desktopPresence.registerShortcut(normalized.wakeShortcut)
    ) {
      throw new Error('这个显示快捷键已被其他应用占用，请选择另一个')
    }
    if (
      micToggleShortcutChanged
      && !registerMicToggleShortcut(normalized.micToggleShortcut)
    ) {
      throw new Error('这个麦克风快捷键已被其他应用占用，请选择另一个')
    }
    desktopSettingsStore.save(settings)
  } catch (error) {
    // Undo in reverse order: the new mic shortcut may occupy the old wake key.
    if (micToggleShortcutChanged) registerMicToggleShortcut(previous.micToggleShortcut)
    if (wakeShortcutChanged) desktopPresence.registerShortcut(previous.wakeShortcut)
    throw error
  }
  desktopLanguage = normalized.language
  desktopWakeWordEnabled = normalized.wakeWordEnabled
  desktopWakeWordPhrase = normalized.wakeWord
  desktopWakeWord.setWakeWord(desktopWakeWordPhrase)
  desktopWakeWord.setEnabled(desktopWakeWordEnabled)
  createTray()
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.setTitle(desktopText('设置'))
  }
  logger.info('settings.applied', {
    realtimeProvider: normalized.realtimeProvider,
    backend: nextBackend,
    remoteGateway: remote,
    changes: {
      gateway: gatewayChanged,
      realtime: realtimeChanged,
      realtimeProvider: realtimeProviderChanged,
      backend: backendChanged || nextBackend !== backendSelection.current,
      backendModel: backendModelChanged,
      backendConnection: backendConnectionChanged,
      orbSkin: orbSkinChanged,
      autoHide: autoHideChanged,
      wakeShortcut: wakeShortcutChanged,
      micToggleShortcut: micToggleShortcutChanged,
      wakeWord: wakeWordChanged,
      language: languageChanged,
    },
  })
  let restarted = false
  if (!useComputer) selectDesktopBackend(nextBackend, 'settings')
  configuredGatewayOrigin = nextOrigin
  if (remote || (connection.connected && gatewayChanged && nextOrigin !== embeddedGateway?.origin)) {
    if (embeddedGateway) {
      await embeddedGateway.stop()
      embeddedGateway = null
      computerUsePreview.reset()
    }
    borrowedGatewayOrigin = remote ? '' : nextOrigin
    appOrigin = nextOrigin
  } else if (
    embeddedGateway?.running
    && gatewayRuntimeChanged
  ) {
    computerUsePreview.reset()
    appOrigin = await embeddedGateway.restart({
      preferredPort: gatewayPort(nextOrigin),
    })
    restarted = true
  } else if (!embeddedGateway?.running) {
    appOrigin = await startLocalGateway(nextOrigin, connection.credential)
    restarted = !borrowedGatewayOrigin
  }
  setupRequired = false
  lastRuntimeError = ''
  gatewayAccessToken = connection.credential
  gatewayTransport = connection.transport || { fetchImpl: fetch, getTlsOptions: async () => ({}) }
  process.env.QWEN_AUDIO_AGENT_URL = appOrigin
  process.env.QWEN_AUDIO_ORB_STYLE = normalized.orbStyle
  process.env.QWEN_AUDIO_ORB_SKIN = normalized.orbSkin
  if (useComputer) selectDesktopBackend(nextBackend, 'settings')
  if (realtimeChanged || gatewayChanged) refreshComputerShortcuts()
  await ensureDesktopUi()
  const desktopRendererChanged = (
    (gatewayChanged || credentialChanged)
    && mainWindow
    && !mainWindow.isDestroyed()
  )
  if (desktopRendererChanged) {
    // Applying runtime settings is an explicit desktop interaction. A
    // previously auto-hidden orb must rejoin the new Gateway as an active
    // client instead of carrying its wake-word-only sleep state across the
    // restart.
    desktopPresence.wake('settings')
    void loadQwenAudioAgent(mainWindow)
  } else if (mainWindow && !mainWindow.isDestroyed()) {
    // Client-owned presentation and presence preferences are hot-applied in
    // the renderer. They must not replace the Gateway Client connection (and
    // therefore the Realtime Session) as a side effect of changing a skin,
    // language or idle policy.
    sendDesktopClientSettings(mainWindow, normalized)
  }
  const runtime = await runtimeStatus(appOrigin)
  return {
    settings: publicComputerSettings(normalized, process.env),
    activeBackend: backendSelection.current,
    computerAvailable: computerAvailable && !borrowedGatewayOrigin,
    orbAppearance: computerUsePreview.appearance(),
    realtimeModelCatalogs: desktopSettingsStore.modelCatalogs(),
    realtimeConfigurationPending: false,
    restarted,
    restartRequired: false,
    runtime,
    wakeShortcutRegistered: desktopPresence.shortcutRegistered,
    micToggleShortcutRegistered: micToggleShortcutRegistered,
  }
}

ipcMain.handle('qwen-audio-agent:skin-import', async event => {
  if (!settingsWindow || event.sender !== settingsWindow.webContents) {
    throw new Error('无权导入皮肤')
  }
  const selection = await dialog.showOpenDialog(settingsWindow, {
    title: desktopText('导入皮肤'),
    // macOS 支持同时选文件与文件夹；其余平台选 zip 或皮肤包里的 pet.json。
    properties: process.platform === 'darwin'
      ? ['openFile', 'openDirectory']
      : ['openFile'],
    filters: [{ name: desktopText('皮肤包'), extensions: ['zip', 'json'] }],
  })
  if (selection.canceled || !selection.filePaths.length) return null
  const imported = await importSkin({
    source: selection.filePaths[0],
    skinsRoot,
  })
  logger.info('skin.imported', { id: imported.id })
  return imported
})

ipcMain.handle('qwen-audio-agent:skin-remove', async (event, id) => {
  if (!settingsWindow || event.sender !== settingsWindow.webContents) {
    throw new Error('无权删除皮肤')
  }
  const removed = removeSkin({ id, skinsRoot })
  if (removed) logger.info('skin.removed', { id: String(id) })
  return { removed }
})

function gatewayPairingCodeFromArguments(argv = []) {
  return argv.find(value => String(value || '').startsWith('qwaudio://connect')) || null
}

async function applyGatewayPairingCode(value) {
  const { settings } = await applyDesktopSettings({
    ...desktopSettingsStore.load(),
    gatewayUrl: value,
  })
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.webContents.reload()
  }
  logger.info('gateway.remote_paired', {
    gatewayUrl: settings.gatewayUrl,
  })
  return settings
}

async function consumeGatewayPairingCode(value) {
  if (!value) return
  try {
    await applyGatewayPairingCode(value)
    dialog.showMessageBox({
      type: 'info',
      title: desktopText('Gateway 已连接'),
      message: desktopText('远程 Gateway 连接凭证已保存。'),
    })
  } catch (error) {
    logger.warn('gateway.remote_pairing_failed', { error })
    dialog.showErrorBox(
      desktopText('Gateway 连接失败'),
      String(error?.message || error),
    )
  }
}

if (process.defaultApp && process.argv[1]) {
  app.setAsDefaultProtocolClient('qwaudio', process.execPath, [resolve(process.argv[1])])
} else {
  app.setAsDefaultProtocolClient('qwaudio')
}

app.on('open-url', (event, value) => {
  event.preventDefault()
  if (app.isReady()) void consumeGatewayPairingCode(value)
  else pendingGatewayPairingCode = value
})

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    const pairingCode = gatewayPairingCodeFromArguments(argv)
    if (pairingCode) {
      void consumeGatewayPairingCode(pairingCode)
      return
    }
    if (setupRequired || !mainWindow) {
      showSettings()
      return
    }
    desktopPresence.wake('second-instance')
  })

  app.whenReady().then(async () => {
    if (process.platform === 'darwin' && process.defaultApp) {
      app.setActivationPolicy('accessory')
      app.dock?.hide()
    }
    if (process.env.QWEN_AUDIO_COMPUTER_USE === '1' && !computerAvailable) {
      dialog.showErrorBox('Skydive', app.isPackaged
        ? 'Skydive 需要包含桌面输入组件的 macOS 安装包。'
        : 'Skydive 需要 macOS。请在仓库根目录运行 sh scripts/build-pixel-input.sh 编译原生组件。')
    }
    if (process.env.QWEN_AUDIO_COMPUTER_USE === '1' && computerAvailable
      && !setupRequired && isLoopbackUrl(initialSettings.gatewayUrl)) {
      try {
        validateSkydiveSettings(initialSettings, configuredGatewayEnvironment())
        ensurePixelHost()
        backendSelection.select(COMPUTER_BACKEND)
        logger.info('computer_use.mode', { enabled: true, reason: 'startup' })
      } catch (error) {
        dialog.showErrorBox('Skydive', desktopText(error.message))
      }
    }
    createTray()
    const launchPairingCode = pendingGatewayPairingCode
      || gatewayPairingCodeFromArguments(process.argv)
    pendingGatewayPairingCode = null
    if (launchPairingCode) {
      await consumeGatewayPairingCode(launchPairingCode)
    }
    const refreshDesktopTaskSurface = () => {
      updateDesktopTaskSurface(desktopTaskCount)
    }
    screen.on('display-added', refreshDesktopTaskSurface)
    screen.on('display-removed', refreshDesktopTaskSurface)
    screen.on('display-metrics-changed', refreshDesktopTaskSurface)
    if (!desktopPresence.registerShortcut(initialSettings.wakeShortcut)) {
      logger.warn('desktop.wake_shortcut_unavailable', {
        accelerator: initialSettings.wakeShortcut,
      })
    }
    if (!registerMicToggleShortcut(initialSettings.micToggleShortcut)) {
      logger.warn('desktop.mic_toggle_shortcut_unavailable', {
        accelerator: initialSettings.micToggleShortcut,
      })
    }
    desktopUpdater = createDesktopUpdater({
      currentVersion: app.getVersion(),
      enabled: app.isPackaged,
      notify: status => {
        if (settingsWindow && !settingsWindow.isDestroyed()) {
          settingsWindow.webContents.send(
            'qwen-audio-agent:updater-status',
            status,
          )
        }
      },
    })
    const startupSettings = configuredOrigin().settings
    if (setupRequired) {
      showSettings()
    } else {
      try {
        await startConfiguredRuntime(startupSettings)
      } catch (error) {
        lastRuntimeError = error?.message || String(error)
        setupRequired = true
        logger.error('runtime.start_failed', { error })
        showSettings()
      }
    }
    app.on('activate', () => {
      if (setupRequired) {
        showSettings()
        return
      }
      if (!BrowserWindow.getAllWindows().length) {
        void ensureDesktopUi().then(() => desktopPresence.wake('activate'))
        return
      }
      desktopPresence.wake('activate')
    })
  }).catch(error => {
    const message = error?.stack || error?.message || String(error)
    logger.fatal('desktop.start_failed', { error, message })
    dialog.showErrorBox('Qwen Audio Agent 无法启动', message)
    app.quit()
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('before-quit', createGracefulShutdown({
    app,
    cleanup: async () => {
      logger.info('desktop.stopping')
      desktopPresence.destroy()
      desktopWakeWord.stop()
      pixels?.close()
      tray?.destroy()
      tray = null
      const server = rendererServer
      rendererServer = null
      const gateway = embeddedGateway
      embeddedGateway = null
      await Promise.allSettled([
        server?.close(),
        gateway?.stop(),
        computerUsePreview.close(),
      ])
      await logger.flush?.()
    },
    onError: error => logger.error('desktop.stop_failed', { error }),
  }))
}
