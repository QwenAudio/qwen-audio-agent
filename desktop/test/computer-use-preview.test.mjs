import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createConnection } from 'node:net'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { ComputerUsePreview, previewWindowSource } from '../src/computer-use-preview.mjs'

class MockWindow extends EventEmitter {
  constructor(options) {
    super()
    this.options = options
    this.sent = []
    this.webContents = Object.assign(new EventEmitter(), {
      send: (channel, payload) => {
        this.sent.push([channel, payload])
        this.emit(channel, payload)
      },
      setWindowOpenHandler() {},
      session: {
        setPermissionCheckHandler(handler) { this.check = handler },
        setPermissionRequestHandler(handler) { this.request = handler },
      },
    })
  }

  setVisibleOnAllWorkspaces() {}
  showInactive() { this.shown = true }
  hide() { this.shown = false }
  loadFile() { return Promise.resolve() }
  getBounds() { return this.options }
  setBounds(bounds) { this.options = { ...this.options, ...bounds } }
  isDestroyed() { return Boolean(this.destroyed) }
  destroy() { this.destroyed = true; this.emit('closed') }
}

function setup({ sources = [], permission = 'granted', getSkin = () => 'fluid', onAppearanceChange } = {}) {
  const orb = new MockWindow({ x: 30, y: 40, width: 172, height: 204 })
  const ipc = new EventEmitter()
  const handlers = new Map()
  ipc.handle = (name, handler) => handlers.set(name, handler)
  const preview = new ComputerUsePreview({
    BrowserWindow: MockWindow,
    desktopCapturer: { getSources: async () => sources },
    systemPreferences: { getMediaAccessStatus: () => permission },
    ipcMain: ipc,
    getOrb: () => orb,
    getSkin,
    onAppearanceChange,
    canDock: () => true,
    reserveDock: visible => visible ? { x: -12, y: 250, width: 256, height: 174 } : null,
    translate: label => label,
    logger: { warn() {} },
  })
  const socket = { writable: true, sent: [], write(message) { this.sent.push(message) } }
  const start = (id, app = 'TextEdit') => preview.receive(socket, { id, app, action: 'click', phase: 'running' })
  const finish = (id, app = 'TextEdit') => preview.receive(socket, {
    id, app, action: 'click', phase: 'completed', windowId: 42, windowTitle: 'Fixture',
    image: { mimeType: 'image/png', data: 'aW1hZ2U=' },
  })
  return { orb, ipc, preview, socket, start, finish }
}

test('selects a Computer Use source by window ID even with duplicate titles', () => {
  const target = { name: 'Fixture', id: 'window:42:0' }
  const other = { name: 'Other', id: 'window:43:0' }
  assert.equal(previewWindowSource([target, other], 42), target.id)
  assert.equal(previewWindowSource([target, { ...target, id: 'window:44:0' }], 44), 'window:44:0')
  assert.equal(previewWindowSource([{ ...target, id: 'screen:42:0' }, { ...target, id: 'window:42:1' }], 42), null)
  assert.equal(previewWindowSource([target], '42'), null)
})

test('shows operation status in PiP before upgrading from a native frame to a live source', async t => {
  const { orb, ipc, preview, socket, start, finish } = setup({ sources: [{ name: 'Fixture', id: 'window:42:0' }] })
  t.after(() => preview.clearActivity())
  start(1)
  assert.equal(orb.sent.at(-1)[1].label, '正在点击')
  const window = preview.window
  assert.equal(window.options.parent, orb)
  assert.equal(window.options.y, orb.getBounds().y + orb.getBounds().height + 6)
  preview.reposition({ x: 24, y: 280, width: 256, height: 174 })
  assert.equal(window.getBounds().y, 280)
  window.emit('ready-to-show')
  assert.equal(window.shown, true)
  ipc.emit('qwen-audio-agent:computer-use-preview-ready', { sender: window.webContents })
  assert.equal(window.sent.at(-1)[1].label, '正在点击')
  assert.equal(window.sent.at(-1)[1].phase, 'running')
  assert.equal(window.sent.at(-1)[1].image, null)
  finish(1)
  assert.equal(preview.window, window)
  assert.equal(window.sent.at(-1)[1].label, '已点击')
  assert.equal(window.sent.at(-1)[1].phase, 'completed')
  assert.equal(window.sent.at(-1)[1].image, 'data:image/png;base64,aW1hZ2U=')
  assert.equal(window.sent.at(-1)[1].sourceId, null)
  assert.equal(window.webContents.session.check(window.webContents, 'display-capture'), false)
  await setImmediate()
  assert.equal(window.sent.at(-1)[1].sourceId, 'window:42:0')
  assert.equal(window.webContents.session.check(window.webContents, 'display-capture'), true)
  assert.equal(window.webContents.session.check(orb.webContents, 'display-capture'), false)
  assert.equal(window.webContents.session.check(window.webContents, 'media'), false)
  window.webContents.session.request(window.webContents, 'display-capture', allowed => {
    assert.equal(allowed, false)
  }, { mediaTypes: ['audio'] })
  window.webContents.session.request(window.webContents, 'media', allowed => {
    assert.equal(allowed, true)
  }, { mediaTypes: [] })
  window.webContents.session.request(window.webContents, 'media', allowed => {
    assert.equal(allowed, false)
  }, { mediaTypes: ['video'] })
  preview.finishActivity()
  assert.deepEqual(socket.sent, ['turn-ended\n'])
  assert.equal(window.destroyed, true)
  assert.equal(orb.sent.at(-1)[1], null)
})

test('delivers a host snapshot over the socket using the same source as live preview', async t => {
  const { orb, ipc, preview, start, finish } = setup({ sources: [{ name: 'Fixture', id: 'window:42:0' }] })
  const path = await preview.start()
  t.after(() => preview.close())
  start(1)
  const window = preview.window
  ipc.emit('qwen-audio-agent:computer-use-preview-ready', { sender: window.webContents })
  const ipcCapture = once(window, 'qwen-audio-agent:computer-use-preview-capture', { signal: AbortSignal.timeout(2_000) })
  const request = captureFromSocket(path, 42)
  const [{ id, sourceId }] = await ipcCapture
  assert.equal(sourceId, 'window:42:0')
  const captured = (sender, source) => ipc.emit('qwen-audio-agent:computer-use-preview-captured', { sender }, id, source, 'aW1hZ2U=')
  captured(orb.webContents, sourceId)
  captured(window.webContents, 'window:43:0')
  assert.ok(preview.captures.has(42))
  captured(window.webContents, sourceId)
  assert.deepEqual(await request, { data: 'aW1hZ2U=' })
  assert.equal(preview.window, window)
  finish(1)
  assert.equal(window.sent.filter(([channel]) => channel.endsWith('-frame')).at(-1)[1].sourceId, sourceId)
})

test('captures with a hidden window when live preview is closed and skips capture without host permission', async t => {
  const { ipc, preview } = setup({ sources: [{ id: 'window:42:0' }] })
  t.after(() => preview.reset())
  const result = preview.captureFrame(42)
  await setImmediate()
  const window = preview.captures.get(42).window
  assert.equal(preview.window, undefined)
  assert.equal(window.options.show, false)
  ipc.emit('qwen-audio-agent:computer-use-preview-ready', { sender: window.webContents })
  const [, { id, sourceId }] = window.sent.at(-1)
  ipc.emit('qwen-audio-agent:computer-use-preview-captured', { sender: window.webContents }, id, sourceId, 'aW1hZ2U=')
  assert.equal(await result, 'aW1hZ2U=')
  assert.equal(window.destroyed, true)
  assert.equal(await preview.captureFrame(43), null)
  const denied = setup({ sources: [{ id: 'window:42:0' }], permission: 'denied' }).preview
  assert.equal(await denied.captureFrame(42), null)
})

test('keeps simultaneous captures isolated to their target windows', async t => {
  const { ipc, preview, start } = setup({ sources: [{ id: 'window:42:0' }, { id: 'window:43:0' }] })
  t.after(() => preview.reset())
  start(1)
  const docked = preview.window
  ipc.emit('qwen-audio-agent:computer-use-preview-ready', { sender: docked.webContents })
  const first = preview.captureFrame(42)
  const second = preview.captureFrame(43)
  await setImmediate()
  const hidden = preview.captures.get(43).window
  assert.notEqual(hidden, docked)
  ipc.emit('qwen-audio-agent:computer-use-preview-ready', { sender: hidden.webContents })
  for (const [window, id, data] of [[hidden, 43, 'aW1hZ2Uy'], [docked, 42, 'aW1hZ2Ux']]) {
    const request = window.sent.find(([channel]) => channel.endsWith('-capture'))[1]
    assert.equal(request.sourceId, `window:${id}:0`)
    ipc.emit('qwen-audio-agent:computer-use-preview-captured', { sender: window.webContents }, request.id, request.sourceId, data)
  }
  assert.deepEqual(await Promise.all([first, second]), ['aW1hZ2Ux', 'aW1hZ2Uy'])
  assert.equal(hidden.destroyed, true)
  assert.equal(docked.isDestroyed(), false)
})

test('closing the preview while a screenshot is pending lets the capture finish', async t => {
  const { ipc, preview, start } = setup({ sources: [{ id: 'window:42:0' }] })
  t.after(() => preview.reset())
  start(1)
  const window = preview.window
  ipc.emit('qwen-audio-agent:computer-use-preview-ready', { sender: window.webContents })
  const result = preview.captureFrame(42)
  await setImmediate()
  const [, { id, sourceId }] = window.sent.at(-1)
  ipc.emit('qwen-audio-agent:computer-use-preview-close', { sender: window.webContents })
  assert.equal(preview.window, null)
  assert.equal(window.isDestroyed(), false)
  ipc.emit('qwen-audio-agent:computer-use-preview-captured', { sender: window.webContents }, id, sourceId, 'aW1hZ2U=')
  assert.equal(await result, 'aW1hZ2U=')
  assert.equal(window.destroyed, true)
})

async function captureFromSocket(path, id) {
  const connection = createConnection(path)
  connection.write(`${JSON.stringify({ captureWindowId: id })}\n`)
  let response = ''
  for await (const chunk of connection) response += chunk
  return JSON.parse(response)
}

test('refreshes an open preview with colors from the selected orb skin', t => {
  let skin = 'fluid'
  const changes = []
  const { orb, ipc, preview, start } = setup({ getSkin: () => skin, onAppearanceChange: appearance => changes.push(appearance) })
  t.after(() => preview.clearActivity())
  start(1)
  const window = preview.window
  ipc.emit('qwen-audio-agent:computer-use-preview-ready', { sender: window.webContents })
  const lastFrame = () => window.sent.at(-1)[1]
  const updateColor = (sender, id, color) => ipc.emit('qwen-audio-agent:computer-use-skin-color', { sender }, id, color)
  assert.equal(lastFrame().skin, 'fluid')
  assert.equal(lastFrame().skinColor, null)
  skin = 'preview-test'
  updateColor(window.webContents, skin, '#112233')
  updateColor(orb.webContents, 'preview-other', '#112233')
  updateColor(orb.webContents, skin, 'red')
  assert.equal(lastFrame().skin, 'fluid')
  updateColor(orb.webContents, skin, '#9c4d78')
  assert.equal(lastFrame().skin, skin)
  assert.equal(lastFrame().skinColor, '#9c4d78')
  assert.deepEqual(changes, [{ skin: 'preview-test', skinColor: '#9c4d78' }])
  assert.deepEqual(preview.appearance(), changes[0])
  skin = 'goo'
  preview.renderFrame()
  assert.equal(preview.window, window)
  assert.equal(lastFrame().skin, skin)
  assert.equal(lastFrame().skinColor, null)
  assert.deepEqual(preview.appearance(), { skin: 'goo', skinColor: null })
})

test('identifies the specific missing desktop permission in the preview header', t => {
  const { socket, ipc, preview, start, finish } = setup()
  t.after(() => preview.clearActivity())
  start(1)
  const window = preview.window
  ipc.emit('qwen-audio-agent:computer-use-preview-ready', { sender: window.webContents })
  preview.receive(socket, { id: 1, app: 'TextEdit', action: 'click', phase: 'failed', missingPermission: 'accessibility' })
  assert.equal(window.sent.at(-1)[1].label, '需要辅助功能权限')
  start(2)
  finish(2)
  assert.equal(window.sent.at(-1)[1].label, '已点击')
})

test('close stays closed across frames and a late response cannot replace the current app', async t => {
  const { orb, ipc, preview, start, finish } = setup({ permission: 'denied' })
  t.after(() => preview.clearActivity())
  start(1)
  finish(1)
  const firstWindow = preview.window
  ipc.emit('qwen-audio-agent:computer-use-preview-close', { sender: orb.webContents })
  assert.equal(preview.window, firstWindow)
  ipc.emit('qwen-audio-agent:computer-use-preview-close', { sender: firstWindow.webContents })
  start(2, 'Finder')
  finish(1)
  assert.equal(orb.sent.at(-1)[1].app, 'Finder')
  finish(2, 'Finder')
  assert.equal(preview.window, null)
  ipc.emit('qwen-audio-agent:computer-use-set-preview', { sender: orb.webContents }, true)
  const secondWindow = preview.window
  ipc.emit('qwen-audio-agent:computer-use-preview-ready', { sender: secondWindow.webContents })
  await Promise.resolve()
  assert.equal(secondWindow.sent.at(-1)[1].sourceId, null)
  assert.equal(secondWindow.sent.at(-1)[1].label, '已点击')
  assert.equal(Object.hasOwn(secondWindow.sent.at(-1)[1], 'windowTitle'), false)
})
