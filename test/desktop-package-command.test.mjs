import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { waitForDesktopCommand } from '../scripts/test/desktop-package-command.mjs'

function command(t, options) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: t.mock.fn(signal => { child.emit('exit', null, signal) }),
  })
  const done = waitForDesktopCommand(child, options)
  return { child, done }
}

test('a macOS build can finish signing after three minutes without extending later checks', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { child, done } = command(t, { buildPlatform: 'darwin' })
  t.mock.timers.tick(180_001)
  child.stdout.emit('data', 'signed\n')
  child.emit('exit', 0, null)
  assert.equal(await done, 'signed')
  t.mock.timers.tick(360_000)
  assert.equal(child.kill.mock.callCount(), 0)
})

test('desktop package checks keep bounded deadlines and report which timeout expired', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const [options, deadline] of [
    [{ buildPlatform: 'darwin' }, 360_000],
    [{ buildPlatform: 'win32' }, 180_000],
    [{ buildPlatform: 'linux' }, 180_000],
    [{}, 180_000],
    [{ timeout: 10_000 }, 10_000],
  ]) {
    const { child, done } = command(t, options)
    child.stderr.emit('data', 'pending')
    t.mock.timers.tick(deadline - 1)
    assert.equal(child.kill.mock.callCount(), 0)
    t.mock.timers.tick(1)
    await assert.rejects(done, new RegExp('timed out after ' + deadline + ' ms.*pending', 's'))
    assert.equal(child.kill.mock.callCount(), 1)
  }
})

test('an external kill is distinct from a smoke test timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { child, done } = command(t, { buildPlatform: 'darwin' })
  child.emit('exit', null, 'SIGKILL')
  await assert.rejects(done, /failed \(SIGKILL\)/)
  t.mock.timers.tick(360_000)
  assert.equal(child.kill.mock.callCount(), 0)
})

test('a build error fails immediately with the original output and no later kill', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { child, done } = command(t, { buildPlatform: 'darwin' })
  child.stderr.emit('data', 'compiler error')
  child.emit('exit', 1, null)
  await assert.rejects(done, /failed \(1\):\ncompiler error/)
  t.mock.timers.tick(360_000)
  assert.equal(child.kill.mock.callCount(), 0)
})
