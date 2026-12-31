import assert from 'node:assert/strict'
import test from 'node:test'
import { createInput, pixelHost } from '@qwen-audio-agent/skydive/desktop'
import { SkydiveAgent } from '../src/index.mjs'

// No Electron process or native addon is needed to exercise the input boundary.
const view = { width: 640, height: 400, w: 1280, h: 800 }

function fakeInput() {
  const posts = []
  const input = createInput((op, ...args) => {
    if (op === 0) return true
    posts.push([op, ...args])
  })
  return { input, posts }
}

test('the standalone desktop adapter scales input and discards stale actions after a mode switch', async () => {
  const { input, posts } = fakeInput()
  const click = { op: 'click', x: 125, y: 190 }
  await input.execute(click, view, () => true)
  await assert.rejects(input.execute(click, view, () => false), /Computer mode ended/)
  assert.deepEqual(posts, [[1, 250, 380], [2, 250, 380, 0, 1], [3, 250, 380, 0, 1]])
})

test('leaving desktop mode releases held modifiers exactly once', async () => {
  const { input, posts } = fakeInput()
  await input.execute({ op: 'hold', key: 'cmd' }, view, () => true)
  input.release()
  input.release()
  assert.deepEqual(posts, [[6, 55, 1 << 20], [7, 55, 0]])
})

test('hotkeys validate every key first and post an alias or repeated modifier only once', async () => {
  const { input, posts } = fakeInput()
  for (const keys of [undefined, [], 'cmd+', ['cmd', 'unknown'], ['cmd', 3]]) {
    await assert.rejects(input.execute({ op: 'hotkey', keys }, view, () => true), /key/)
  }
  assert.deepEqual(posts, [])
  const chord = [[6, 55, 1 << 20], [6, 49, 1 << 20], [7, 49, 1 << 20], [7, 55, 0]]
  for (const keys of ['Command + Space', ['cmd', 'meta', 'space']]) {
    await input.execute({ op: 'hotkey', keys }, view, () => true)
    assert.deepEqual(posts.splice(0), chord)
  }
})

function fakeDesktop(input) {
  const display = { id: 1, scaleFactor: 1, size: { width: 640, height: 400 } }
  const pixels = { ...display.size }
  const thumbnail = { isEmpty: () => false, getSize: () => pixels, toJPEG: () => Buffer.from('fake') }
  const host = pixelHost({
    screen: { getPrimaryDisplay: () => display, getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
    desktopCapturer: { getSources: async () => [{ display_id: String(display.id), thumbnail }] },
    systemPreferences: { getMediaAccessStatus: () => 'granted' },
    globalShortcut: { register: () => true, unregister() {} },
    tray: { setTitle() {} },
    input: {
      execute: (action, frame) => action.op === 'clear_annotations'
        ? { rendered: true } : input.execute(action, frame, () => true),
      release: input.release,
    },
  })
  let seq = 0
  const replies = []
  const child = { pid: 1, postMessage: reply => replies.push(reply) }
  async function send(action) {
    await host.handle(child, { id: 'one', seq: ++seq, action })
    return replies.at(-1)
  }
  return { display, pixels, send }
}

test('an accessibility change only affects input, never replays a denied command', async () => {
  let granted = false
  const posts = []
  const input = createInput((op, ...args) => op === 0 ? granted : posts.push([op, ...args]))
  const { send } = fakeDesktop(input)
  await send({ op: 'start' })
  assert.equal((await send({ op: 'frame' })).value.width, 640)
  assert.equal((await send({ op: 'clear_annotations' })).value.rendered, true)
  const hotkey = { op: 'hotkey', keys: ['cmd', 'space'] }
  const refused = await send(hotkey)
  assert.equal(refused.errorCode, 'input_permission_denied')
  assert.match(refused.error, /辅助功能.*Electron/)
  assert.deepEqual(posts, [])
  granted = true
  assert.equal((await send(hotkey)).error, undefined)
  granted = false
  assert.equal((await send({ op: 'click', x: 3, y: 4 })).errorCode, 'input_permission_denied')
  await send({ op: 'stop' })
  assert.equal(posts.length, 4)
})

test('revoking input access during text entry stops before the next chunk', async () => {
  const posts = []
  const input = createInput((op, ...args) => op === 0 ? !posts.length : posts.push([op, ...args]))
  await assert.rejects(input.execute({ op: 'text', text: '12345678901234more' }, view, () => true),
    { code: 'input_permission_denied' })
  assert.deepEqual(posts.map(event => event[0]), [6, 7])
})

for (const [change, id, width, imageWidth] of [
  ['same view', 1, 640, 640],
  ['new primary display', 2, 640, 640],
  ['switch away and back', 2, 640, 640],
  ['resized display', 1, 800, 640],
  ['resized screenshot', 1, 640, 320],
]) {
  test(`a timer capture during prediction cannot retarget a click: ${change}`, async t => {
    const { input, posts } = fakeInput()
    const { display, pixels, send } = fakeDesktop(input)
    const host = {
      async call(action) {
        const reply = await send(action)
        if (reply.error) throw Error(reply.error)
        return reply.value
      },
    }
    const errors = []
    const agent = new SkydiveAgent({
      host, onError: error => errors.push(error.message),
      async infer({ periodic, role, steps }) {
        if (periodic) return { op: 'progress' }
        if (role === 'slow') return { op: 'report', text: 'done' }
        if (steps.length) return { op: 'check' }
        // The model is still looking at the first frame when the timer fires.
        display.id = id
        display.size.width = width
        pixels.width = imageWidth
        await agent.stream.capture('timer')
        if (change === 'switch away and back') {
          display.id = 1
          await agent.stream.capture('timer')
        }
        return { op: 'click', x: 100, y: 50 }
      },
    })
    t.after(() => agent.close())
    await agent.submit('Click the target')
    if (change === 'same view') {
      assert.deepEqual(errors, [])
      assert.deepEqual(posts, [[1, 100, 50], [2, 100, 50, 0, 1], [3, 100, 50, 0, 1]])
    } else {
      assert.deepEqual(posts, [])
      assert.deepEqual(errors, ['Wait for updated display'])
    }
  })
}
