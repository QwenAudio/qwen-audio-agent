import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { StringDecoder } from 'node:string_decoder'

const actions = {
  get_app_state: ['正在查看窗口', '已查看窗口'],
  click: ['正在点击', '已点击'],
  drag: ['正在拖动', '已拖动'],
  scroll: ['正在滚动', '已滚动'],
  type_text: ['正在输入', '已输入'],
  press_key: ['正在按键', '已按键'],
  set_value: ['正在填写', '已填写'],
  perform_secondary_action: ['正在操作控件', '已操作控件'],
}
const permissionLabels = {
  accessibility: '需要辅助功能权限',
  screenRecording: '需要屏幕录制权限',
}
const channels = {
  activity: 'qwen-audio-agent:computer-use-activity',
  load: 'qwen-audio-agent:computer-use-load',
  set: 'qwen-audio-agent:computer-use-set-preview',
  skinColor: 'qwen-audio-agent:computer-use-skin-color',
  frame: 'qwen-audio-agent:computer-use-preview-frame',
  ready: 'qwen-audio-agent:computer-use-preview-ready',
  close: 'qwen-audio-agent:computer-use-preview-close',
}

export function previewWindowSource(sources, title) {
  if (!title) return null
  const matches = sources.filter(source => (
    /^window:\d+:0$/.test(source.id) && source.name === title
  ))
  return matches.length === 1 ? matches[0].id : null
}

export class ComputerUsePreview {
  constructor({ BrowserWindow, desktopCapturer, ipcMain, systemPreferences,
    getOrb, getSkin, onAppearanceChange, canDock, reserveDock, translate, logger }) {
    Object.assign(this, { BrowserWindow, desktopCapturer, systemPreferences,
      getOrb, getSkin, onAppearanceChange, canDock, reserveDock, translate, logger })
    this.connections = new Set()
    this.previewRequested = true
    ipcMain.handle(channels.load, event => (
      event.sender === this.getOrb()?.webContents ? this.activity() : null
    ))
    ipcMain.on(channels.set, (event, visible) => {
      if (event.sender !== this.getOrb()?.webContents || !this.current) return
      this.previewRequested = visible === true
      this.refresh()
    })
    ipcMain.on(channels.skinColor, (event, skin, color) => {
      if (event.sender !== this.getOrb()?.webContents || skin !== this.getSkin()) return
      if (color !== null && (typeof color !== 'string' || !/^#[a-f\d]{6}$/i.test(color))) return
      this.skinColor = { skin, color }
      this.onAppearanceChange?.(this.appearance())
      this.renderFrame()
    })
    ipcMain.on(channels.ready, event => {
      if (event.sender !== this.window?.webContents) return
      this.previewReady = true
      this.renderFrame()
    })
    ipcMain.on(channels.close, event => {
      if (event.sender !== this.window?.webContents) return
      this.previewRequested = false
      this.refresh()
    })
  }

  appearance() {
    const skin = this.getSkin()
    return { skin, skinColor: this.skinColor?.skin === skin ? this.skinColor.color : null }
  }

  async start() {
    if (this.socketPath) return this.socketPath
    this.starting ||= this.startSocket().finally(() => { this.starting = null })
    return this.starting
  }

  async startSocket() {
    // A short path fits sockaddr_un even when Darwin's per-user TMPDIR is long.
    const directory = await mkdtemp('/tmp/qwa-cua-')
    const path = join(directory, 'events.sock')
    const server = createServer(socket => this.connect(socket))
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(path, resolve)
      })
      this.directory = directory
      this.server = server
      this.socketPath = path
      server.on('error', error => this.logger.warn('computer_use.preview_socket_failed', { error }))
      return path
    } catch (error) {
      await rm(directory, { recursive: true, force: true })
      throw error
    }
  }

  connect(socket) {
    this.connections.add(socket)
    const decoder = new StringDecoder()
    let buffer = ''
    socket.on('data', chunk => {
      buffer += decoder.write(chunk)
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (line.length <= 1_350_000) {
          try { this.receive(socket, JSON.parse(line)) } catch { /* malformed event */ }
        }
        newline = buffer.indexOf('\n')
      }
      if (buffer.length > 1_350_000) socket.destroy()
    })
    socket.on('error', () => {})
    socket.on('close', () => {
      this.connections.delete(socket)
      if (this.current?.socket === socket) this.clearActivity()
    })
  }

  receive(socket, event) {
    if (!event || !Object.hasOwn(actions, event.action) || typeof event.app !== 'string'
      || !Number.isSafeInteger(event.id) || !['running', 'completed', 'failed'].includes(event.phase)) return
    if (event.phase === 'running') {
      const reuse = this.current?.socket === socket && this.current.app === event.app
      this.current = {
        socket, id: event.id, action: event.action, app: event.app.slice(0, 150), phase: event.phase,
        image: reuse ? this.current.image : null,
        windowTitle: reuse ? this.current.windowTitle : '',
        appName: reuse ? this.current.appName : '',
      }
    } else {
      if (this.current?.socket !== socket || this.current.id !== event.id) return
      this.current.phase = event.phase
      this.current.missingPermission = Object.hasOwn(permissionLabels, event.missingPermission)
        ? event.missingPermission : null
      if (event.phase === 'completed') {
        const frame = event.image
        this.current.image = frame && ['image/png', 'image/jpeg'].includes(frame.mimeType)
          && typeof frame.data === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(frame.data)
          ? `data:${frame.mimeType};base64,${frame.data}`
          : null
        this.current.windowTitle = typeof event.windowTitle === 'string' ? event.windowTitle.slice(0, 250) : ''
        this.current.appName = typeof event.appName === 'string' ? event.appName.slice(0, 150) : ''
      }
    }
    clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => this.clearActivity(), event.phase === 'running' ? 120_000 : 30_000)
    this.refresh()
  }

  activity() {
    if (!this.current) return null
    const { app, appName, windowTitle, action, phase, missingPermission } = this.current
    const status = phase === 'failed'
      ? permissionLabels[missingPermission] || '桌面操作失败'
      : actions[action][phase === 'completed' ? 1 : 0]
    return {
      app: appName || app, windowTitle, phase, label: this.translate(status),
      previewOpen: Boolean(this.window),
    }
  }

  refresh() {
    if (this.previewRequested && this.current && this.canDock()) {
      if (!this.window) {
        const bounds = this.reserveDock(true)
        if (bounds) this.openWindow(bounds)
      }
      this.renderFrame()
    } else {
      this.closeWindow()
    }
    const orb = this.getOrb()
    if (orb && !orb.isDestroyed()) orb.webContents.send(channels.activity, this.activity())
  }

  openWindow(bounds) {
    const window = new this.BrowserWindow({
      ...bounds,
      parent: this.getOrb(), show: false, frame: false, alwaysOnTop: true,
      transparent: true, backgroundColor: '#00000000', title: this.translate('桌面操作预览'),
      skipTaskbar: true, resizable: false, fullscreenable: false, maximizable: false, minimizable: false,
      webPreferences: {
        sandbox: true, contextIsolation: true, nodeIntegration: false,
        backgroundThrottling: false, partition: 'qwa-computer-use-preview',
        preload: fileURLToPath(new URL('./computer-use-preview-preload.cjs', import.meta.url)),
      },
    })
    this.window = window
    this.previewReady = false
    const session = window.webContents.session
    const canCapture = sender => (
      this.window === window && sender === window.webContents && Boolean(this.source?.id)
    )
    // Older Electron reports a display request as media with no camera or microphone type.
    session.setPermissionCheckHandler((sender, permission, _origin, details) => canCapture(sender) && (
      permission === 'display-capture' || (permission === 'media' && details?.mediaType === 'unknown')
    ))
    session.setPermissionRequestHandler((sender, permission, callback, details) => callback(
      canCapture(sender) && (
        (permission === 'display-capture' && !details?.mediaTypes?.includes('audio'))
        || (permission === 'media' && details?.mediaTypes?.length === 0)
      ),
    ))
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', event => event.preventDefault())
    window.once('ready-to-show', () => {
      if (this.window === window) window.showInactive()
    })
    window.once('closed', () => {
      if (this.window !== window) return
      this.previewRequested = false
      this.refresh()
    })
    void window.loadFile(fileURLToPath(new URL('./computer-use-preview.html', import.meta.url)))
      .catch(error => {
        if (this.window !== window) return
        this.logger.warn('computer_use.preview_window_failed', { error })
        this.previewRequested = false
        this.refresh()
      })
  }

  renderFrame() {
    const window = this.window
    const current = this.current
    if (!this.previewReady || !window || !current) return
    const key = `${current.app}\n${current.windowTitle}`
    if (this.source?.key !== key) {
      const source = { key, id: null }
      this.source = source
      // Never capture a display or guess between windows with the same title.
      if (current.windowTitle && this.systemPreferences.getMediaAccessStatus('screen') === 'granted') {
        void this.desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } })
          .then(sources => {
            if (this.source !== source || this.window !== window) return
            source.id = previewWindowSource(sources, current.windowTitle)
            if (source.id) this.renderFrame()
          }).catch(() => { /* the latest native frame is still available */ })
      }
    }
    const { label, phase } = this.activity()
    window.webContents.send(channels.frame, {
      label, phase, ...this.appearance(),
      image: current.image,
      sourceId: this.source.id,
      closeLabel: this.translate('关闭桌面预览'),
      liveLabel: this.translate('实时窗口'),
      snapshotLabel: current.image ? this.translate('最近画面') : this.translate('等待窗口画面'),
    })
  }

  closeWindow() {
    const window = this.window
    this.window = null
    this.previewReady = false
    this.source = null
    if (window && !window.isDestroyed()) window.destroy()
    if (window) this.reserveDock(false)
  }

  reposition(bounds) {
    if (!this.window || !bounds) return
    const current = this.window.getBounds()
    if (['x', 'y', 'width', 'height'].some(key => current[key] !== bounds[key])) {
      this.window.setBounds(bounds, false)
    }
  }

  clearActivity() {
    clearTimeout(this.idleTimer)
    this.current = null
    this.previewRequested = true
    this.refresh()
  }

  finishActivity() {
    if (this.current) {
      const { socket } = this.current
      if (socket.writable) socket.write('turn-ended\n')
    }
    this.clearActivity()
  }

  reset() {
    this.clearActivity()
    for (const socket of this.connections) socket.destroy()
  }

  async close() {
    await this.starting?.catch(() => {})
    this.reset()
    await new Promise(resolve => this.server ? this.server.close(resolve) : resolve())
    if (this.directory) await rm(this.directory, { recursive: true, force: true })
  }
}
