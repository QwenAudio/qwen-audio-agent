import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { createHostInput } from '../desktop/host-input.mjs'

const view = { display: 3, w: 100, h: 100, width: 50, height: 50 }
const box = { op: 'annotate_screen', x: 4, y: 8, x2: 12, y2: 15 }
const click = { op: 'click', x: 2, y: 8 }

function setup(t, { load, grant = true, owner } = {}) {
  const screen = new EventEmitter(), ipcMain = new EventEmitter()
  const windows = [], posts = [], changes = []
  screen.getPrimaryDisplay = () => ({ id: 3, size: { width: 100, height: 100 }, bounds: { x: 0, y: 0 } })
  screen.getCursorScreenPoint = () => ({ x: 1, y: 2 })
  class BrowserWindow extends EventEmitter {
    webContents = new EventEmitter()
    messages = []
    constructor(options) {
      super()
      windows.push(this)
      this.options = options
      this.webContents.send = (...args) => this.messages.push(args)
    }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds(bounds) { this.bounds = bounds }
    async loadFile(path) { return load?.(path) }
    isDestroyed() { return this.destroyed }
    destroy() { this.destroyed = true; this.emit('closed') }
    isVisible() { return this.visible }
    showInactive() { this.visible = true }
    hide() { this.visible = false }
  }
  const create = () => {
    const input = createHostInput({
      screen, ipcMain, BrowserWindow, owner,
      post: (...args) => { posts.push(args); return grant },
      onOverlayChange: change => changes.push(change),
    })
    t.after(() => input.close())
    return input
  }
  return { create, input: create(), screen, ipcMain, windows, posts, changes }
}

test('packaged input checks and requests access in the host, without launching an overlay', async t => {
  const { input, windows, posts } = setup(t, { grant: false })
  assert.equal(await input.permission(false), 'not-determined')
  assert.equal(await input.permission(true), 'not-determined')
  await assert.rejects(input.execute({ op: 'press', key: 'enter' }, view), {
    code: 'input_permission_denied', message: /辅助功能.*Qwen Audio Agent/,
  })
  assert.deepEqual(posts, [[0], [-1], [0]])
  assert.equal(windows.length, 0)
})

test('closing a host releases keys and drops queued work without affecting other hosts', async t => {
  const { create, input, windows, posts } = setup(t)
  await input.execute({ op: 'hold', key: 'cmd' }, view)
  const queued = input.execute(click, view)
  input.close()
  input.close()
  await assert.rejects(queued, /Session changed/)
  assert.deepEqual(posts.map(([op]) => op), [0, 6, 7])
  assert.equal(await input.permission(true), 'unknown')
  assert.equal(windows.length, 0)
  const next = create()
  assert.equal(await next.permission(false), 'granted')
  await next.execute(click, view)
  next.release()
  assert.equal(windows.length, 0)
  assert.deepEqual(posts.slice(-4).map(([op]) => op), [0, 1, 2, 3])
})

test('native mouse actions never create a pointer overlay', async t => {
  const { input, windows, posts } = setup(t)
  await input.execute({ ...click, op: 'move' }, view)
  await input.execute(click, view)
  await input.execute({ ...click, op: 'drag', to_x: 9, to_y: 7 }, view)
  await input.execute({ ...click, op: 'scroll', dy: 400 }, view)
  assert.equal(windows.length, 0)
  for (const code of [1, 2, 3, 4, 5]) assert.ok(posts.some(([op]) => op === code))
})

test('overlay receipts only come from the current window and are detached on close', async t => {
  const { create, input, windows, screen, ipcMain, changes } = setup(t)
  const drawing = input.execute(box, view)
  await tick()
  const window = windows[0]
  assert.equal(window.options.focusable, false)
  assert.equal(window.options.webPreferences.sandbox, true)
  assert.match(window.options.webPreferences.preload, /pixel-pointer-preload.cjs$/)
  const [channel, { id, marks }] = window.messages[0]
  assert.equal(channel, 'ink')
  assert.deepEqual(marks[0].coords, [8, 16, 24, 30])
  ipcMain.emit('ink-rendered', { sender: {} }, id, 999, 1, 0)
  ipcMain.emit('ink-rendered', { sender: window.webContents }, id + 1, 999, 1, 0)
  ipcMain.emit('ink-rendered', { sender: window.webContents }, id, 1, 1, 0)
  const result = await drawing
  assert.equal(result.rendered, true)
  assert.equal(result.count, 1)
  assert.equal(result.overlayChange.source, 'model')
  assert.equal(result.overlayChange, changes[0])
  await input.execute(click, view)
  input.release()
  assert.equal(window.visible, true)
  assert.deepEqual(window.messages.map(([channel]) => channel), ['ink'])
  screen.emit('display-metrics-changed')
  assert.equal(changes.at(-1).reason, 'display_changed')
  assert.equal(window.visible, false)
  const pending = input.execute(box, view)
  await tick()
  input.close('mode_off')
  await assert.rejects(pending, /closed|Session changed/)
  assert.equal(changes.at(-1).reason, 'mode_off')
  assert.equal(window.destroyed, true)
  assert.equal(screen.listenerCount('display-metrics-changed'), 0)
  assert.equal(ipcMain.listenerCount('ink-rendered'), 0)
  const next = create()
  const fresh = next.execute(box, view)
  await tick()
  assert.equal(windows.length, 2)
  ipcMain.emit('ink-rendered', { sender: windows[1].webContents }, windows[1].messages[0][1].id, 1, 1, 0)
  await fresh
  assert.equal(ipcMain.listenerCount('ink-rendered'), 1)
  assert.equal(screen.listenerCount('display-metrics-changed'), 1)
})

test('failed annotation overlay loading does not block native mouse input', async t => {
  let attempts = 0
  const { input, posts, windows, ipcMain } = setup(t, {
    load: async () => { if (!attempts++) throw Error('Failed to load') },
  })
  await assert.rejects(input.execute(box, view), /Failed to load/)
  assert.deepEqual(posts, [])
  assert.equal(windows[0].destroyed, true)
  assert.equal(ipcMain.listenerCount('ink-rendered'), 0)
  await input.execute(click, view)
  assert.equal(windows.length, 1)
  assert.deepEqual(posts.map(([op]) => op), [0, 1, 2, 3])
})

test('closing while the page loads immediately cancels input and destroys the window', { timeout: 500 }, async t => {
  const { input, posts, windows } = setup(t, { load: () => new Promise(() => {}) })
  const command = input.execute(box, view)
  await tick()
  input.close()
  await assert.rejects(command, /Overlay closed/)
  assert.equal(windows[0].destroyed, true)
  assert.deepEqual(posts, [])
})
