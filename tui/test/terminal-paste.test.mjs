import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { createPersistentTerminalRenderer } from '../src/terminal-renderers.mjs'

function harness(t) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const pending = Promise.withResolvers()
  const events = []
  const renderer = createPersistentTerminalRenderer({
    stdin, stdout,
    onLine: value => events.push(['submit', value]),
    onPaste: () => pending.promise,
  })
  t.after(() => renderer.close())
  stdin.write('\u001b[200~/tmp/design.png\u001b[201~')
  stdin.write('\n')
  const finish = () => pending.resolve({
    text: '[Image 1]',
    apply: () => events.push(['stage']),
  })
  return { stdin, renderer, events, pending, finish }
}

test('Enter during a paste submits the resolved attachment exactly once after staging', async t => {
  const { stdin, events, finish } = harness(t)
  stdin.write('\n')
  await tick()
  assert.deepEqual(events, [])
  finish()
  await tick()
  assert.deepEqual(events, [['stage'], ['submit', '[Image 1]']])
})

test('a queued Enter waits for all pending anchors in paste order', async t => {
  const stdin = new PassThrough()
  const last = Promise.withResolvers()
  const events = []
  const renderer = createPersistentTerminalRenderer({
    stdin, stdout: new PassThrough(),
    onPaste: async path => {
      if (path === 'second') await last.promise
      return { text: `[${path}]`, apply: () => events.push(path) }
    },
    onLine: value => events.push(value),
  })
  t.after(() => renderer.close())
  stdin.write('\u001b[200~first\u001b[201~ + \u001b[200~second\u001b[201~\n')
  await tick()
  assert.deepEqual(events, ['first'])
  last.resolve()
  await tick()
  assert.deepEqual(events, ['first', 'second', '[first] + [second]'])
})

test('editing while a paste is pending leaves the revised draft for another Enter', async t => {
  const { stdin, events, finish } = harness(t)
  stdin.write(' 查看')
  finish()
  await tick()
  assert.deepEqual(events, [['stage']])
  stdin.write('\n')
  await tick()
  assert.deepEqual(events.at(-1), ['submit', '[Image 1] 查看'])
})

test('a failed paste never sends the raw path for a queued Enter', async t => {
  const { events, pending } = harness(t)
  pending.reject(new Error('attachment too large'))
  await tick()
  assert.deepEqual(events, [])
})

test('closing the renderer cancels submission during a pending paste', async t => {
  const { renderer, events, finish } = harness(t)
  renderer.close()
  finish()
  await tick()
  assert.deepEqual(events, [])
})

test('an edit before a pending path moves the anchor for a newly confirmed draft', async t => {
  const { stdin, events, finish } = harness(t)
  stdin.emit('keypress', '', { name: 'home' })
  stdin.write('查看 ')
  stdin.write('\n')
  finish()
  await tick()
  assert.deepEqual(events, [['stage'], ['submit', '查看 [Image 1]']])
})

test('editing inside an unresolved path cancels staging even if the text is restored', async t => {
  const { stdin, events, finish } = harness(t)
  stdin.emit('keypress', '', { name: 'backspace' })
  stdin.write('g')
  finish()
  await tick()
  assert.deepEqual(events, [])
})
