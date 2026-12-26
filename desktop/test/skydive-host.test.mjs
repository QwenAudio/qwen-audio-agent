import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadSkydiveHost } from '../src/backend/skydive-host.mjs'

test('Skydive is unavailable outside macOS and when the packaged addon is missing', async t => {
  const resourcesPath = mkdtempSync(join(tmpdir(), 'skydive-unavailable-'))
  t.after(() => rmSync(resourcesPath, { recursive: true, force: true }))
  for (const platform of ['darwin', 'linux', 'win32']) {
    assert.equal(await loadSkydiveHost({ platform, packaged: true, resourcesPath }), null)
  }
})

test('macOS packaged Skydive uses the app process for both authorization and input', async t => {
  const resourcesPath = mkdtempSync(join(tmpdir(), 'skydive-host-'))
  t.after(() => rmSync(resourcesPath, { recursive: true, force: true }))
  mkdirSync(join(resourcesPath, 'runtime/native'), { recursive: true })
  const filename = join(resourcesPath, 'runtime/native/pixel-input.node')
  writeFileSync(filename, '')
  const calls = []
  let granted = false
  const create = await loadSkydiveHost({
    platform: 'darwin', packaged: true, resourcesPath,
    requireNative(path) {
      assert.equal(path, filename)
      calls.push('load')
      return op => {
        calls.push(op)
        if (op === -1) granted = true
        return granted
      }
    },
  })
  assert.deepEqual(calls, [], 'opening the backend picker must not load the addon')
  const display = { id: 1, size: { width: 100, height: 80 }, scaleFactor: 1 }
  const thumbnail = { isEmpty: () => false, getSize: () => display.size, toJPEG: () => Buffer.from('mock') }
  const host = create({
    onReady: value => assert.equal(value, false),
    screen: { getPrimaryDisplay: () => display, getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
    desktopCapturer: { getSources: async () => [{ display_id: '1', thumbnail }] },
    systemPreferences: { getMediaAccessStatus: () => 'granted' },
    globalShortcut: { register: () => true, unregister() {} }, tray: { setTitle() {} },
  })
  t.after(() => host.close())
  assert.deepEqual(calls, ['load', 0])
  const replies = []
  const child = { pid: 1, postMessage: reply => replies.push(reply) }
  const send = async action => {
    await host.handle(child, { id: 's', seq: replies.length, action })
    return replies.at(-1)
  }
  await send({ op: 'start' })
  await send({ op: 'frame' })
  const hotkey = { op: 'hotkey', keys: ['cmd', 'space'] }
  const denied = await send(hotkey)
  assert.equal(denied.errorCode, 'input_permission_denied')
  assert.match(denied.error, /Qwen Audio Agent/)
  assert.doesNotMatch(denied.error, /Electron/)
  assert.equal(await host.permission(true), 'granted')
  assert.equal((await send(hotkey)).error, undefined)
  assert.deepEqual(calls, ['load', 0, 0, -1, 0, 6, 6, 7, 7])
  await send({ op: 'stop' })
})
