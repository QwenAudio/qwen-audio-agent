export class DesktopPresence {
  constructor({
    getWindow,
    globalShortcut,
    logger,
  } = {}) {
    this.getWindow = getWindow
    this.globalShortcut = globalShortcut
    this.logger = logger
    this.state = 'active'
    this.reason = ''
    this.shortcut = ''
    this.shortcutRegistered = false
    this.shortcutPaused = false
  }

  send(state, reason = '') {
    this.state = state
    this.reason = reason
    const window = this.getWindow?.()
    if (window && !window.isDestroyed()) {
      window.webContents.send('qwen-audio-agent:lifecycle', { state, reason })
    }
  }

  wake(reason = 'shortcut') {
    const window = this.getWindow?.()
    if (!window || window.isDestroyed()) return false
    this.logger?.info('desktop.wake_requested', { reason, previousState: this.state })
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
    if (this.state === 'hidden') {
      this.send('waking', reason)
    } else {
      window.webContents.send('qwen-audio-agent:lifecycle', {
        state: this.state,
        reason: 'activity',
      })
    }
    return true
  }

  hide(reason = 'inactivity') {
    const window = this.getWindow?.()
    if (!window || window.isDestroyed()) {
      throw new Error('Desktop window is unavailable')
    }
    // Explicit sleep can interrupt waking; only automatic idle hiding waits
    // for readiness. A late ready acknowledgement must not undo this choice.
    if (this.state !== 'active' && !(reason === 'requested' && this.state === 'waking')) {
      return this.state
    }
    window.hide()
    this.send('hidden', reason)
    this.logger?.info('desktop.hidden', { reason })
    return this.state
  }

  ready() {
    if (this.state !== 'waking') return false
    this.send('active', 'ready')
    this.logger?.info('desktop.visible')
    return true
  }

  registerShortcut(accelerator) {
    if (!accelerator) return false
    if (this.shortcut === accelerator && this.shortcutRegistered) return true
    const registered = this.globalShortcut.register(
      accelerator,
      () => this.wake('shortcut'),
    )
    if (!registered) {
      // Retain the startup key for resume without replacing a working binding.
      this.shortcut ||= accelerator
      return false
    }
    if (this.shortcutRegistered && this.shortcut !== accelerator) {
      this.globalShortcut.unregister(this.shortcut)
    }
    this.shortcut = accelerator
    this.shortcutRegistered = true
    return true
  }

  pauseShortcut() {
    if (this.shortcut && this.shortcutRegistered) {
      this.globalShortcut.unregister(this.shortcut)
    }
    this.shortcutPaused = true
    this.shortcutRegistered = false
  }

  resumeShortcut() {
    this.shortcutPaused = false
    this.shortcutRegistered = this.registerShortcut(this.shortcut)
    return this.shortcutRegistered
  }

  destroy() {
    this.globalShortcut.unregisterAll()
    this.shortcutRegistered = false
    this.shortcutPaused = false
  }
}
