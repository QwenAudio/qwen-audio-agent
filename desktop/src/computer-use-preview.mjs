import { randomUUID } from 'node:crypto'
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
  capture: 'qwen-audio-agent:computer-use-preview-capture',
  captured: 'qwen-audio-agent:computer-use-preview-captured',
}

const isWindowId = id => Number.isInteger(id) && id > 0 && id <= 0xffffffff
const isFrameData = data => typeof data === 'string'
  && data.length <= 1_300_000 && /^[A-Za-z0-9+/]+={0,2}$/.test(data)

export function previewWindowSource(sources, windowId) {
  if (!isWindowId(windowId)) return null
  const id = `window:${windowId}:0`
  return sources.some(source => source.id === id) ? id : null
}

export class ComputerUsePreview {
  constructor({ BrowserWindow, desktopCapturer, ipcMain, systemPreferences,
    getOrb, getSkin, onAppearanceChange, canDock, reserveDock, translate, logger }) {
    Object.assign(this, { BrowserWindow, desktopCapturer, systemPreferences,
      getOrb, getSkin, onAppearanceChange, canDock, reserveDock, translate, logger })
    this.connections = new Set()
    this.captures = new Map()
    this.captureSequence = 0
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
      const capture = this.captureFor(event.sender)
      if (capture) this.sendCapture(capture)
      if (event.sender !== this.window?.webContents) return
      this.previewReady = true
      this.renderFrame()
    })
    ipcMain.on(channels.captured, (event, id, sourceId, data) => {
      const capture = this.captureFor(event.sender)
      if (!capture || id !== capture.id || sourceId !== capture.sourceId) return
      capture.finish(isFrameData(data) ? data : null)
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
    const directory = process.platform === 'win32' ? null : await mkdtemp('/tmp/qwa-cua-')
    const path = directory ? join(directory, 'events.sock') : `\\\\.\\pipe\\qwa-cua-${randomUUID()}`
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
      if (directory) await rm(directory, { recursive: true, force: true })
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
    if (event && Object.hasOwn(event, 'captureWindowId')) {
      void this.captureFrame(event.captureWindowId).then(data => {
        if (socket.writable) socket.end(`${JSON.stringify({ data })}\n`)
      })
      return
    }
    if (!event || !Object.hasOwn(actions, event.action) || typeof event.app !== 'string'
      || !Number.isSafeInteger(event.id) || !['running', 'completed', 'failed'].includes(event.phase)) return
    if (event.phase === 'running') {
      const reuse = this.current?.socket === socket && this.current.app === event.app
      this.current = {
        socket, id: event.id, action: event.action, app: event.app.slice(0, 150), phase: event.phase,
        image: reuse ? this.current.image : null,
        windowId: reuse ? this.current.windowId : null,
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
          && isFrameData(frame.data)
          ? `data:${frame.mimeType};base64,${frame.data}`
          : null
        this.current.windowTitle = typeof event.windowTitle === 'string' ? event.windowTitle.slice(0, 250) : ''
        this.current.appName = typeof event.appName === 'string' ? event.appName.slice(0, 150) : ''
        this.current.windowId = isWindowId(event.windowId) ? event.windowId : null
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
    const window = this.createWindow({
      ...bounds,
      parent: this.getOrb(), alwaysOnTop: true,
      transparent: true, backgroundColor: '#00000000', title: this.translate('桌面操作预览'),
      skipTaskbar: true, resizable: false, fullscreenable: false, maximizable: false, minimizable: false,
    })
    this.window = window
    this.previewReady = false
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    window.once('ready-to-show', () => {
      if (this.window === window) window.showInactive()
    })
    window.once('closed', () => {
      if (this.window !== window) return
      this.previewRequested = false
      this.refresh()
    })
    void this.loadWindow(window)
      .catch(error => {
        if (this.window !== window) return
        this.logger.warn('computer_use.preview_window_failed', { error })
        this.previewRequested = false
        this.refresh()
      })
  }

  createWindow(options) {
    const window = new this.BrowserWindow({
      ...options,
      show: false, frame: false,
      webPreferences: {
        sandbox: true, contextIsolation: true, nodeIntegration: false,
        backgroundThrottling: false, partition: 'qwa-computer-use-preview',
        preload: fileURLToPath(new URL('./computer-use-preview-preload.cjs', import.meta.url)),
      },
    })
    const { session } = window.webContents
    const canCapture = sender => (
      Boolean(this.captureFor(sender)?.sourceId)
      || (sender === this.window?.webContents && Boolean(this.source?.id))
    )
    // Older Electron reports display requests as media with no camera or microphone type.
    session.setPermissionCheckHandler((sender, permission, _origin, details) => canCapture(sender) && (
      permission === 'display-capture' || (permission === 'media' && details?.mediaType === 'unknown')
    ))
    session.setPermissionRequestHandler((sender, permission, callback, details) => callback(
      canCapture(sender) && (
        (permission === 'display-capture' && !details?.mediaTypes?.includes('audio'))
        || (permission === 'media' && details?.mediaTypes?.length === 0)
      ),
    ))
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', event => event.preventDefault())
    return window
  }

  loadWindow(window) {
    return window.loadFile(fileURLToPath(new URL('./computer-use-preview.html', import.meta.url)))
  }

  async findSource(windowId) {
    if (!isWindowId(windowId) || this.systemPreferences.getMediaAccessStatus('screen') !== 'granted') return null
    const sources = await this.desktopCapturer.getSources({
      types: ['window'], thumbnailSize: { width: 0, height: 0 },
    })
    return previewWindowSource(sources, windowId)
  }

  captureFrame(windowId) {
    if (!isWindowId(windowId)) return Promise.resolve(null)
    const pending = this.captures.get(windowId)
    if (pending) return pending.result
    if (this.captures.size >= 4) return Promise.resolve(null)
    const capture = { id: ++this.captureSequence }
    capture.result = new Promise(resolve => {
      capture.finish = data => {
        if (this.captures.get(windowId) !== capture) return
        clearTimeout(timer)
        this.captures.delete(windowId)
        if (data && capture.window === this.window) {
          this.source = { key: windowId, id: capture.sourceId }
        }
        capture.window?.removeListener('closed', capture.cancel)
        if (capture.hidden && capture.window && !capture.window.isDestroyed()) capture.window.destroy()
        resolve(data)
      }
      const timer = setTimeout(() => capture.finish(null), 4_000)
    })
    this.captures.set(windowId, capture)
    void this.findSource(windowId).then(sourceId => {
      if (this.captures.get(windowId) !== capture) return
      if (!sourceId) return capture.finish(null)
      capture.sourceId = sourceId
      const docked = this.window && !this.captureFor(this.window.webContents)
      capture.hidden = !docked
      capture.window = docked ? this.window : this.createWindow({ width: 320, height: 240, skipTaskbar: true })
      capture.cancel = () => capture.finish(null)
      capture.window.once('closed', capture.cancel)
      if (capture.hidden) void this.loadWindow(capture.window).catch(() => capture.finish(null))
      else if (this.previewReady) this.sendCapture(capture)
    }).catch(() => capture.finish(null))
    return capture.result
  }

  captureFor(sender) {
    if (!sender) return null
    for (const capture of this.captures.values()) {
      if (capture.window?.webContents === sender) return capture
    }
    return null
  }

  sendCapture(capture) {
    capture.window.webContents.send(channels.capture, { id: capture.id, sourceId: capture.sourceId })
  }

  renderFrame() {
    const window = this.window
    const current = this.current
    if (!this.previewReady || !window || !current) return
    const key = current.windowId
    if (this.source?.key !== key) {
      const source = { key, id: null }
      this.source = source
      void this.findSource(key).then(id => {
        if (!id || this.source !== source || this.window !== window) return
        source.id = id
        this.renderFrame()
      }).catch(() => { /* the latest captured frame is still available */ })
    }
    const { label, phase } = this.activity()
    const snapshotLabel = current.image ? '最近画面'
      : current.windowId && this.systemPreferences.getMediaAccessStatus('screen') !== 'granted'
        ? '需要屏幕录制权限' : '等待窗口画面'
    window.webContents.send(channels.frame, {
      label, phase, ...this.appearance(),
      image: current.image,
      sourceId: this.captureFor(window.webContents)?.sourceId ?? this.source?.id ?? null,
      closeLabel: this.translate('关闭桌面预览'),
      liveLabel: this.translate('实时窗口'),
      snapshotLabel: this.translate(snapshotLabel),
    })
  }

  closeWindow() {
    const window = this.window
    this.window = null
    this.previewReady = false
    this.source = null
    if (window && !window.isDestroyed()) {
      const capture = this.captureFor(window.webContents)
      if (capture) {
        capture.hidden = true
        window.hide()
      } else {
        window.destroy()
      }
    }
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
    for (const capture of this.captures.values()) capture.finish(null)
    for (const socket of this.connections) socket.destroy()
  }

  async close() {
    await this.starting?.catch(() => {})
    this.reset()
    await new Promise(resolve => this.server ? this.server.close(resolve) : resolve())
    if (this.directory) await rm(this.directory, { recursive: true, force: true })
  }
}
