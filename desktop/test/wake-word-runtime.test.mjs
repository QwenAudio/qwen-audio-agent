import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'

import { DesktopWakeWordRuntime } from '../src/wake-word/runtime.mjs'

class FakeWorker extends EventEmitter {
  static instances = []

  constructor(url, options) {
    super()
    this.url = url
    this.options = options
    this.messages = []
    this.terminated = false
    FakeWorker.instances.push(this)
  }

  postMessage(message) {
    this.messages.push(message)
  }

  terminate() {
    this.terminated = true
  }
}

test('desktop owns wake-word detection and forwards only hidden audio to its worker', () => {
  let detections = 0
  const runtime = new DesktopWakeWordRuntime({
    modelRoot: '/tmp/wake-word',
    onDetected: () => { detections += 1 },
    WorkerClass: FakeWorker,
  })

  assert.equal(runtime.accept('before-ready'), false)
  runtime.setEnabled(true)
  const worker = FakeWorker.instances.at(-1)
  assert.equal(worker.options.workerData.modelRoot, '/tmp/wake-word')
  assert.equal(runtime.accept('before-ready'), false)

  worker.emit('message', { type: 'ready' })
  assert.equal(runtime.accept('pcm', 16_000), true)
  assert.deepEqual(worker.messages, [{
    type: 'audio',
    audio: 'pcm',
    sampleRate: 16_000,
  }])

  worker.emit('message', { type: 'detected' })
  assert.equal(detections, 1)
  assert.equal(worker.options.workerData.wakeWord, '你好千问')

  runtime.setWakeWord('  你好千问。 ')
  assert.equal(runtime.worker, worker)

  runtime.setWakeWord('小爱同学, hey jarvis')
  assert.equal(worker.terminated, true)
  const restarted = FakeWorker.instances.at(-1)
  assert.notEqual(restarted, worker)
  assert.equal(restarted.options.workerData.wakeWord, '小爱同学, hey jarvis')
  assert.equal(runtime.accept('before-restarted-ready'), false)
  restarted.emit('message', { type: 'ready' })
  assert.equal(runtime.accept('pcm2', 16_000), true)

  runtime.setEnabled(false)
  assert.equal(restarted.terminated, true)
  assert.equal(runtime.accept('after-stop'), false)

  const countBeforeDisabledUpdate = FakeWorker.instances.length
  runtime.setWakeWord('小千')
  assert.equal(FakeWorker.instances.length, countBeforeDisabledUpdate)
  runtime.setEnabled(true)
  assert.equal(FakeWorker.instances.at(-1).options.workerData.wakeWord, '小千')
  runtime.setEnabled(false)
})
