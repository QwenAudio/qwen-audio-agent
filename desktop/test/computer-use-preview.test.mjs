import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { ComputerUsePreview, previewWindowSource } from '../src/computer-use-preview.mjs'

class MockWindow extends EventEmitter {
  constructor(options) {
    super()
    this.options = options
    this.sent = []
    this.webContents = Object.assign(new EventEmitter(), {
      send: (channel, payload) => this.sent.push([channel, payload]),
      setWindowOpenHandler() {},
      session: {
        setPermissionCheckHandler(handler) { this.check = handler },
        setPermissionRequestHandler(handler) { this.request = handler },
      },
    })
  }

  setVisibleOnAllWorkspaces() {}
  showInactive() { this.shown = true }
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
    id, app, action: 'click', phase: 'completed', windowTitle: 'Fixture',
    image: { mimeType: 'image/png', data: 'aW1hZ2U=' },
  })
  return { orb, ipc, preview, socket, start, finish }
}

test('selects just the unambiguous Computer Use window and never a display or the preview itself', () => {
  const target = { name: 'Fixture', id: 'window:42:0' }
  const other = { name: 'Other', id: 'window:43:0' }
  assert.equal(previewWindowSource([target, other], 'Fixture'), target.id)
  assert.equal(previewWindowSource([target, { ...target, id: 'window:44:0' }], 'Fixture'), null)
  assert.equal(previewWindowSource([{ ...target, id: 'screen:1:0' }, { ...target, id: 'window:42:1' }], 'Fixture'), null)
  assert.equal(previewWindowSource([target], ''), null)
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
  await Promise.resolve()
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
