const { contextBridge, ipcRenderer } = require('electron')

function sendPoint(channel, x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return
  ipcRenderer.send(channel, { x, y })
}

contextBridge.exposeInMainWorld('qwenAudioAgentDesktop', {
  dragStart: (x, y) => sendPoint('qwen-audio-agent:drag-start', x, y),
  dragMove: (x, y) => sendPoint('qwen-audio-agent:drag-move', x, y),
  dragEnd: () => ipcRenderer.send('qwen-audio-agent:drag-end'),
  setTaskCardCount: count => ipcRenderer.send(
    'qwen-audio-agent:task-card-count',
    count,
  ),
  onTaskCardPlacement: callback => {
    if (typeof callback !== 'function') return () => {}
    const listener = (_event, layout) => {
      callback({
        placement: layout?.placement === 'above' ? 'above' : 'below',
        orbOffsetX: Number.isFinite(layout?.orbOffsetX)
          ? layout.orbOffsetX
          : 0,
        previewInset: Number.isFinite(layout?.previewInset) ? layout.previewInset : 0,
      })
    }
    ipcRenderer.on('qwen-audio-agent:task-card-placement', listener)
    return () => ipcRenderer.removeListener(
      'qwen-audio-agent:task-card-placement',
      listener,
    )
  },
  openSettings: () => ipcRenderer.send('qwen-audio-agent:open-settings'),
  loadSurface: () => ipcRenderer.invoke('qwen-audio-agent:surface-load'),
  loadComputerUseActivity: () => ipcRenderer.invoke('qwen-audio-agent:computer-use-load'),
  setComputerUsePreview: visible => ipcRenderer.send('qwen-audio-agent:computer-use-set-preview', visible === true),
  setComputerUseSkinColor: (skin, color) => ipcRenderer.send('qwen-audio-agent:computer-use-skin-color', skin, color),
  onComputerUseActivity: callback => {
    if (typeof callback !== 'function') return () => {}
    const channel = 'qwen-audio-agent:computer-use-activity'
    const listener = (_event, activity) => callback(activity)
    ipcRenderer.on(channel, listener)
    return () => ipcRenderer.removeListener(channel, listener)
  },
  setSurface: mode => ipcRenderer.invoke(
    'qwen-audio-agent:surface-set',
    mode,
  ),
  setConversationSession: sessionId => ipcRenderer.invoke(
    'qwen-audio-agent:conversation-session-set',
    sessionId,
  ),
  enterHide: options => ipcRenderer.invoke(
    'qwen-audio-agent:enter-hide',
    options,
  ),
  wake: () => ipcRenderer.send('qwen-audio-agent:wake'),
  acceptWakeWordAudio: (audio, sampleRate) => ipcRenderer.send(
    'qwen-audio-agent:wake-word-audio',
    { audio, sampleRate },
  ),
  lifecycleReady: () => ipcRenderer.send('qwen-audio-agent:lifecycle-ready'),
  loadLifecycle: () => ipcRenderer.invoke('qwen-audio-agent:lifecycle-load'),
  pauseWakeShortcut: () => ipcRenderer.invoke(
    'qwen-audio-agent:wake-shortcut-pause',
  ),
  resumeWakeShortcut: () => ipcRenderer.invoke(
    'qwen-audio-agent:wake-shortcut-resume',
  ),
  pauseMicToggleShortcut: () => ipcRenderer.invoke(
    'qwen-audio-agent:mic-toggle-shortcut-pause',
  ),
  resumeMicToggleShortcut: () => ipcRenderer.invoke(
    'qwen-audio-agent:mic-toggle-shortcut-resume',
  ),
  onMicToggle: callback => {
    if (typeof callback !== 'function') return () => {}
    const listener = () => callback()
    ipcRenderer.on('qwen-audio-agent:mic-toggle', listener)
    return () => ipcRenderer.removeListener(
      'qwen-audio-agent:mic-toggle',
      listener,
    )
  },
  onLifecycle: callback => {
    if (typeof callback !== 'function') return () => {}
    const listener = (_event, lifecycle) => callback(lifecycle)
    ipcRenderer.on('qwen-audio-agent:lifecycle', listener)
    return () => ipcRenderer.removeListener(
      'qwen-audio-agent:lifecycle',
      listener,
    )
  },
  onClientSettings: callback => {
    if (typeof callback !== 'function') return () => {}
    const listener = (_event, settings) => callback(settings || {})
    ipcRenderer.on('qwen-audio-agent:client-settings', listener)
    return () => ipcRenderer.removeListener(
      'qwen-audio-agent:client-settings',
      listener,
    )
  },
  loadSettings: () => ipcRenderer.invoke('qwen-audio-agent:settings-load'),
  computerSilent: value => ipcRenderer.invoke('qwen-audio-agent:orb-computer-silent', value),
  loadComputerMode: () => ipcRenderer.invoke('qwen-audio-agent:orb-computer-mode-read'),
  setComputerMode: enabled => ipcRenderer.invoke('qwen-audio-agent:orb-computer-mode', enabled),
  onComputerActivity: callback => {
    const channel = 'qwen-audio-agent:computer-activity'
    const listener = (_event, working) => callback(working === true)
    ipcRenderer.on(channel, listener)
    return () => ipcRenderer.removeListener(channel, listener)
  },
  onComputerModeChanged: callback => {
    const channel = 'qwen-audio-agent:computer-mode-changed'
    const listener = (_event, enabled, silent) => callback(enabled, silent)
    ipcRenderer.on(channel, listener)
    return () => ipcRenderer.removeListener(channel, listener)
  },
  onSettingsOrbAppearance: callback => {
    if (typeof callback !== 'function') return () => {}
    const channel = 'qwen-audio-agent:settings-orb-appearance'
    const listener = (_event, appearance) => callback(appearance)
    ipcRenderer.on(channel, listener)
    return () => ipcRenderer.removeListener(channel, listener)
  },
  loadRuntimeStatus: () => ipcRenderer.invoke(
    'qwen-audio-agent:settings-runtime-status',
  ),
  loadDesktopPermissions: () => ipcRenderer.invoke('qwen-audio-agent:settings-permissions'),
  requestDesktopPermission: kind => ipcRenderer.invoke('qwen-audio-agent:settings-permission-request', kind),
  retryScreenPermission: () => ipcRenderer.invoke('qwen-audio-agent:settings-screen-permission-retry'),
  revealAccessibilityHelper: () => ipcRenderer.invoke('qwen-audio-agent:settings-reveal-accessibility-helper'),
  openSetupAssistant: () => ipcRenderer.invoke('qwen-audio-agent:settings-open-assistant'),
  detectBackends: options => ipcRenderer.invoke(
    'qwen-audio-agent:settings-detect-backends',
    { force: options?.force === true },
  ),
  installBackend: backend => ipcRenderer.invoke(
    'qwen-audio-agent:backend-install',
    { backend },
  ),
  configureBackend: (backend, options) => ipcRenderer.invoke(
    'qwen-audio-agent:backend-configure',
    { backend, native: options?.native === true },
  ),
  onBackendInstallProgress: callback => {
    if (typeof callback !== 'function') return () => {}
    const listener = (_event, progress) => callback(progress)
    ipcRenderer.on('qwen-audio-agent:backend-install-progress', listener)
    return () => ipcRenderer.removeListener(
      'qwen-audio-agent:backend-install-progress',
      listener,
    )
  },
  loadUpdaterStatus: () => ipcRenderer.invoke(
    'qwen-audio-agent:updater-status',
  ),
  checkUpdates: () => ipcRenderer.invoke('qwen-audio-agent:updater-check'),
  installUpdate: () => ipcRenderer.invoke('qwen-audio-agent:updater-install'),
  openLogs: () => ipcRenderer.invoke('qwen-audio-agent:open-logs'),
  onUpdaterStatus: callback => {
    if (typeof callback !== 'function') return () => {}
    const listener = (_event, status) => callback(status)
    ipcRenderer.on('qwen-audio-agent:updater-status', listener)
    return () => ipcRenderer.removeListener(
      'qwen-audio-agent:updater-status',
      listener,
    )
  },
  saveSettings: settings => ipcRenderer.invoke(
    'qwen-audio-agent:settings-save',
    settings,
  ),
  importSkin: () => ipcRenderer.invoke('qwen-audio-agent:skin-import'),
  removeSkin: id => ipcRenderer.invoke('qwen-audio-agent:skin-remove', id),
  setNodePath: nodePath => ipcRenderer.invoke(
    'qwen-audio-agent:set-node-path',
    nodePath,
  ),
  openExternal: url => {
    if (typeof url !== 'string') return
    ipcRenderer.send('qwen-audio-agent:open-external', url)
  },
  quit: () => ipcRenderer.send('qwen-audio-agent:quit'),
})
