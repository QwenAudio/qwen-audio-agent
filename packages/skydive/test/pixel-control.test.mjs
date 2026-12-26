import assert from 'node:assert/strict'
import test from 'node:test'
import { createInput } from '@qwen-audio-agent/skydive/desktop'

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
