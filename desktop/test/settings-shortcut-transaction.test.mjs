import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { DesktopPresence } from '../src/desktop-presence.mjs'

// Exercise the production registration/save transaction with an isolated
// Electron registry and settings store, without starting the desktop runtime.
const mainSource = readFileSync(new URL('../src/main.mjs', import.meta.url), 'utf8')
  .replace(/\r\n/g, '\n')

function sourceBetween(startMarker, endMarker, { afterStart = false } = {}) {
  const start = mainSource.indexOf(startMarker)
  const end = mainSource.indexOf(endMarker, start)
  assert.ok(start >= 0 && end > start, `production handler boundary: ${startMarker}`)
  return mainSource.slice(start + (afterStart ? startMarker.length : 0), end)
}

const micShortcutSource = sourceBetween(
  "let micToggleShortcut = ''",
  '\nconst desktopPresence =',
)
const saveTransactionSource = sourceBetween(
  "    if (!borrowedHealth) borrowedGatewayOrigin = ''\n  }\n",
  '\n  desktopLanguage = normalized.language',
  { afterStart: true },
)
const PREVIOUS = {
  wakeShortcut: 'CommandOrControl+Shift+Space',
  micToggleShortcut: 'CommandOrControl+Shift+M',
}
const NEXT = {
  wakeShortcut: 'CommandOrControl+Alt+W',
  micToggleShortcut: 'CommandOrControl+Alt+M',
}

function harness({ occupied = [], saveError = null } = {}) {
  const callbacks = new Map()
  const events = []
  const registrations = []
  const blocked = new Set(occupied)
  let saved = { ...PREVIOUS }
  let saveCalls = 0
  const globalShortcut = {
    register(key, callback) {
      registrations.push(key)
      if (blocked.has(key) || callbacks.has(key)) return false
      callbacks.set(key, callback)
      return true
    },
    unregister: key => callbacks.delete(key),
  }
  const window = {
    isDestroyed: () => false,
    isMinimized: () => false,
    show() {},
    focus() {},
    webContents: { send: channel => events.push(channel) },
  }
  const presence = new DesktopPresence({ getWindow: () => window, globalShortcut })
  const context = createContext({
    mainWindow: window,
    globalShortcut,
    desktopPresence: presence,
    desktopSettingsStore: {
      save(settings) {
        saveCalls += 1
        if (saveError) throw saveError
        saved = { ...saved, ...settings }
      },
    },
  })
  runInContext(micShortcutSource, context)
  assert.equal(presence.registerShortcut(PREVIOUS.wakeShortcut), !blocked.has(PREVIOUS.wakeShortcut))
  assert.equal(context.registerMicToggleShortcut(PREVIOUS.micToggleShortcut), !blocked.has(PREVIOUS.micToggleShortcut))
  registrations.length = 0

  return {
    callbacks,
    events,
    registrations,
    presence,
    blocked,
    pauseMic: () => context.pauseMicToggleShortcut(),
    resumeMic: () => context.resumeMicToggleShortcut(),
    saved: () => ({ ...saved }),
    saveCalls: () => saveCalls,
    activeMic: () => runInContext('micToggleShortcut', context),
    apply(patch) {
      context.previous = { ...saved }
      context.settings = patch
      context.normalized = { ...saved, ...patch }
      context.wakeShortcutChanged = saved.wakeShortcut !== context.normalized.wakeShortcut
      context.micToggleShortcutChanged = saved.micToggleShortcut !== context.normalized.micToggleShortcut
      runInContext(saveTransactionSource, context)
    },
  }
}

function assertRestored(desktop) {
  assert.deepEqual(desktop.saved(), PREVIOUS)
  assert.equal(desktop.presence.shortcut, PREVIOUS.wakeShortcut)
  assert.equal(desktop.activeMic(), PREVIOUS.micToggleShortcut)
  assert.deepEqual([...desktop.callbacks.keys()].sort(), Object.values(PREVIOUS).sort())
  desktop.callbacks.get(PREVIOUS.wakeShortcut)()
  desktop.callbacks.get(PREVIOUS.micToggleShortcut)()
  assert.deepEqual(desktop.events, [
    'qwen-audio-agent:lifecycle',
    'qwen-audio-agent:mic-toggle',
  ])
}

test('resuming after a startup conflict retries the configured wake and mic keys', () => {
  const desktop = harness({ occupied: Object.values(PREVIOUS) })
  desktop.presence.pauseShortcut()
  desktop.pauseMic()
  assert.equal(desktop.presence.resumeShortcut(), false)
  assert.equal(desktop.resumeMic(), false)
  assert.deepEqual(desktop.registrations, Object.values(PREVIOUS))

  desktop.blocked.clear()
  desktop.presence.pauseShortcut()
  desktop.pauseMic()
  assert.equal(desktop.presence.resumeShortcut(), true)
  assert.equal(desktop.resumeMic(), true)
  assertRestored(desktop)
})

test('replacing a shortcut after a failed resume leaves its new owner registered', () => {
  for (const action of Object.keys(PREVIOUS)) {
    const key = PREVIOUS[action]
    const desktop = harness()
    if (action === 'wakeShortcut') desktop.presence.pauseShortcut()
    else desktop.pauseMic()
    const otherAction = () => {}
    desktop.callbacks.set(key, otherAction)
    const restored = action === 'wakeShortcut' ? desktop.presence.resumeShortcut() : desktop.resumeMic()
    assert.equal(restored, false)
    desktop.apply({ [action]: NEXT[action] })
    assert.equal(desktop.callbacks.get(key), otherAction)
    assert.equal(desktop.callbacks.has(NEXT[action]), true)
  }
})

test('registers both changed shortcuts before saving their configuration', () => {
  const desktop = harness()
  desktop.apply(NEXT)
  assert.equal(desktop.saveCalls(), 1)
  assert.deepEqual(desktop.saved(), NEXT)
  assert.deepEqual([...desktop.callbacks.keys()].sort(), Object.values(NEXT).sort())
})

test('unchanged shortcuts do not require registration when saving other settings', () => {
  const desktop = harness()
  desktop.apply({ language: 'en' })
  assert.equal(desktop.saveCalls(), 1)
  assert.deepEqual(desktop.registrations, [])
  assert.deepEqual(desktop.saved(), { ...PREVIOUS, language: 'en' })
})

test('a conflicting wake shortcut leaves both previous shortcuts and settings intact', () => {
  const desktop = harness({ occupied: [NEXT.wakeShortcut] })
  assert.throws(() => desktop.apply(NEXT), /显示快捷键已被其他应用占用/)
  assert.equal(desktop.saveCalls(), 0)
  assertRestored(desktop)
})

test('a conflicting mic shortcut rolls back an already changed wake shortcut', () => {
  const desktop = harness({ occupied: [NEXT.micToggleShortcut] })
  assert.throws(() => desktop.apply(NEXT), /麦克风快捷键已被其他应用占用/)
  assert.equal(desktop.saveCalls(), 0)
  assertRestored(desktop)
})

test('assigning both actions the same new shortcut restores the previous registrations', () => {
  const desktop = harness()
  assert.throws(() => desktop.apply({
    wakeShortcut: NEXT.wakeShortcut,
    micToggleShortcut: NEXT.wakeShortcut,
  }), /麦克风快捷键已被其他应用占用/)
  assert.equal(desktop.saveCalls(), 0)
  assertRestored(desktop)
})

test('a settings save failure restores both shortcuts and preserves the original error', () => {
  const saveError = new Error('settings write failed')
  const desktop = harness({ saveError })
  assert.throws(() => desktop.apply(NEXT), error => error === saveError)
  assert.equal(desktop.saveCalls(), 1)
  assertRestored(desktop)
})

test('rollback releases the old wake key from the new mic shortcut before restoring it', () => {
  const saveError = new Error('settings write failed')
  const desktop = harness({ saveError })
  assert.throws(() => desktop.apply({
    wakeShortcut: NEXT.wakeShortcut,
    micToggleShortcut: PREVIOUS.wakeShortcut,
  }), error => error === saveError)
  assert.equal(desktop.saveCalls(), 1)
  assertRestored(desktop)
})
