import { fileURLToPath } from 'node:url'
import { createInput } from './pixel-control.mjs'
import { markCounts, updateMarks } from './pixel-marks.mjs'

const preload = fileURLToPath(new URL('./pixel-pointer-preload.cjs', import.meta.url))
const page = fileURLToPath(new URL('./pixel-pointer.html', import.meta.url))
const inkOps = new Set(['draw_screen', 'annotate_screen', 'explain_screen'])

// The caller supplies the native function from the process that owns input
// permission. This module owns its overlay, never the host application's lifetime.
export function createHostInput({ BrowserWindow, screen, ipcMain, post, onOverlayChange,
  owner = 'Qwen Audio Agent' }) {
  let closed = false, epoch = 0, seq = 0
  let work = Promise.resolve()
  let overlay, loading, rendering, expiry
  let pointerVisible = false, marks = []

  const input = createInput(post, event => {
    if (!overlay.isVisible()) overlay.showInactive()
    overlay.webContents.send('pointer', event)
    pointerVisible = true
  }, () => screen.getCursorScreenPoint(), owner)

  function replaceMarks(next, reason, requestId, source = 'system', durationSeconds = 0) {
    const before = markCounts(marks)
    const removed = marks.filter(mark => !next.includes(mark)).length
    marks = next
    const change = { reason, before, after: markCounts(marks), removed, durationSeconds, requestId, source }
    if (requestId || removed) onOverlayChange?.(change)
    return change
  }

  function hideIfEmpty() {
    if (!marks.length && !pointerVisible) overlay?.hide()
  }

  function scheduleExpiry() {
    clearTimeout(expiry)
    const deadline = Math.min(...marks.map(mark => mark.expiresAt || Infinity))
    if (!Number.isFinite(deadline)) return
    expiry = setTimeout(() => {
      replaceMarks(marks.filter(mark => !mark.expiresAt || mark.expiresAt > Date.now()), 'expiry')
      overlay.webContents.send('ink', { marks })
      hideIfEmpty()
      scheduleExpiry()
    }, Math.max(0, deadline - Date.now()))
  }

  function clearMarks(reason, id, source) {
    clearTimeout(expiry)
    const overlayChange = replaceMarks([], reason, id, source)
    overlay?.webContents.send('ink', { marks })
    hideIfEmpty()
    return { rendered: true, ...overlayChange.after, overlayChange }
  }

  function displayChanged() {
    release()
    clearMarks('display_changed')
    overlay.setBounds(screen.getPrimaryDisplay().bounds)
  }

  function rendered(event, id, count, boxes, callouts) {
    if (event.sender !== overlay.webContents || !rendering || id !== rendering.id) return
    rendering.resolve({ rendered: true, count, boxes, callouts, strokes: count - boxes })
  }

  function disposeOverlay(reason) {
    const window = overlay
    if (!window) return
    overlay = null
    screen.off('display-metrics-changed', displayChanged)
    ipcMain.off('ink-rendered', rendered)
    clearTimeout(expiry)
    pointerVisible = false
    rendering?.reject(Error('Overlay closed'))
    loading?.reject(Error('Overlay closed'))
    replaceMarks([], reason)
    if (!window.isDestroyed()) window.destroy()
  }

  // Loading is lazy. Checking a permission or typing never creates a window.
  // Keep load and render deadlines shorter than the desktop RPC timeout.
  async function ensureOverlay() {
    if (overlay) return
    const window = overlay = new BrowserWindow({
      enableLargerThanScreen: true, ...screen.getPrimaryDisplay().bounds,
      show: false, frame: false, transparent: true, focusable: false,
      hasShadow: false, skipTaskbar: true, resizable: false,
      webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false, preload },
    })
    const pending = loading = Promise.withResolvers()
    const timer = setTimeout(() => pending.reject(Error('Overlay load timeout')), 2500)
    const lost = () => {
      if (window !== overlay) return
      disposeOverlay('overlay_closed')
      release()
    }
    try {
      window.once('closed', lost)
      window.webContents.once('render-process-gone', lost)
      window.setIgnoreMouseEvents(true)
      window.setAlwaysOnTop(true, 'screen-saver')
      window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
      window.loadFile(page).then(pending.resolve, pending.reject)
      await pending.promise
      if (window !== overlay) throw Error('Overlay closed')
      screen.on('display-metrics-changed', displayChanged)
      ipcMain.on('ink-rendered', rendered)
    } catch (error) {
      loading = null
      disposeOverlay('load_failed')
      throw error
    } finally {
      clearTimeout(timer)
      loading = null
    }
  }

  async function draw(action, view, source, id) {
    const next = updateMarks(marks, action, view)
    const expiresAt = next.seconds ? Date.now() + next.seconds * 1000 : 0
    for (const mark of next.marks) {
      if (!marks.includes(mark)) mark.expiresAt = expiresAt
    }
    const reason = action.action === 'show' ? 'replace' : action.action === 'clear' ? 'explicit_clear' : 'add'
    const overlayChange = replaceMarks(next.marks, reason, id, source, next.seconds)
    scheduleExpiry()
    if (!overlay.isVisible()) overlay.showInactive()
    const pending = rendering = { ...Promise.withResolvers(), id }
    const timer = setTimeout(() => pending.reject(Error('Overlay render timeout')), 1800)
    try {
      overlay.webContents.send('ink', { id, marks })
      hideIfEmpty()
      return { ...await pending.promise, overlayChange }
    } finally {
      clearTimeout(timer)
      rendering = null
    }
  }

  function execute(action, view, source = 'model', id = ++seq) {
    const generation = epoch
    const valid = () => !closed && epoch === generation
    const result = work.then(async () => {
      if (!valid()) throw Error('Session changed')
      if (action.op === 'clear_annotations') return clearMarks('explicit_clear', id, source)
      if (inkOps.has(action.op) || ['move', 'click', 'drag'].includes(action.op)
        || (action.op === 'scroll' && (action.x != null || action.y != null))) {
        await ensureOverlay()
      }
      if (!valid()) throw Error('Session changed')
      const display = screen.getPrimaryDisplay()
      if (!view || display.id !== view.display || display.size.width !== view.w || display.size.height !== view.h) {
        throw Error('Display changed')
      }
      if (inkOps.has(action.op)) return draw(action, view, source, id)
      return input.execute(action, view, valid)
    })
    work = result.catch(() => {})
    return result
  }

  function release(keepPointer = false) {
    epoch++
    rendering?.reject(Error('Session changed'))
    input.release()
    if (keepPointer || !pointerVisible) return
    pointerVisible = false
    overlay.webContents.send('pointer', { kind: 'clear' })
    hideIfEmpty()
  }

  return {
    owner, execute, release,
    async permission(request) {
      if (closed) return 'unknown'
      return post(request ? -1 : 0) ? 'granted' : 'not-determined'
    },
    close(reason = 'host_closed') {
      if (closed) return
      closed = true
      try { release(true) } finally { disposeOverlay(reason) }
    },
  }
}
