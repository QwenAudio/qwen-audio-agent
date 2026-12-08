import assert from 'node:assert/strict'
import test from 'node:test'
import { createPlaybackAudioDiagnostics } from '../src/realtime/audio-diagnostics.js'
import { audioSchedulingLeadSeconds, createPcmPlaybackQueue } from '../src/realtime/audio.js'

function audioContext(state = 'running') {
  const listeners = new Set()
  return {
    state,
    listeners,
    addEventListener(name, callback) {
      assert.equal(name, 'statechange')
      listeners.add(callback)
    },
    removeEventListener(name, callback) {
      assert.equal(name, 'statechange')
      listeners.delete(callback)
    },
    changeState(next) {
      this.state = next
      for (const callback of listeners) callback()
    },
  }
}

test('reports receive and scheduling statistics on existing playback receipts only', () => {
  let now = 100
  const diagnostics = createPlaybackAudioDiagnostics({ now: () => now })
  diagnostics.setContext(audioContext())
  diagnostics.receive('reply', 0.02)
  now = 124
  diagnostics.receive('reply', 0.02)
  now = 180
  diagnostics.receive('reply', 0.04)
  diagnostics.scheduled('reply', { start: 0.2, end: 0.28, currentTime: 0.18 })
  now = 200
  const started = diagnostics.snapshot('reply', { started: true })
  assert.deepEqual(started, {
    chunkCount: 3,
    pcmDurationMs: 80,
    maxReceiveGapMs: 56,
    maxScheduledAheadMs: 100,
    scheduleGapCount: 0,
    maxScheduleGapMs: 0,
    contextSuspensionCount: 0,
    underrunCount: 0,
    startDelayMs: 100,
  })
  now = 205
  diagnostics.receive('reply', 0.02)
  diagnostics.scheduled('reply', { start: 0.28, end: 0.3, currentTime: 0.205 })
  const ended = diagnostics.snapshot('reply', { complete: true })
  assert.equal(ended.chunkCount, 4)
  assert.equal(ended.pcmDurationMs, 100)
  assert.equal(ended.startDelayMs, 100)
  assert.equal(started.chunkCount, 3, 'receipts are immutable snapshots')
  assert.ok(Object.values(ended).every(value => typeof value === 'number' && Number.isFinite(value)))
  assert.equal(diagnostics.snapshot('reply'), undefined, 'terminal receipt releases the record')
  assert.equal(diagnostics.snapshot('muted-reply'), undefined, 'unplayed responses get no invented diagnostics')
})

test('counts only gaps between consecutive sources belonging to the same response', () => {
  const diagnostics = createPlaybackAudioDiagnostics({ now: () => 0 })
  diagnostics.receive('first', 0.1)
  diagnostics.scheduled('first', { start: 2, end: 2.1, currentTime: 1.98 })
  diagnostics.scheduled('first', { start: 2.1005, end: 2.2, currentTime: 2 })
  assert.equal(diagnostics.snapshot('first').scheduleGapCount, 0, 'rounding and the first-source lead are not gaps')
  diagnostics.scheduled('first', { start: 2.204, end: 2.3, currentTime: 2.184 })
  diagnostics.scheduled('first', { start: 2.307, end: 2.4, currentTime: 2.287 })
  assert.equal(diagnostics.snapshot('first').scheduleGapCount, 2)
  assert.equal(diagnostics.snapshot('first').maxScheduleGapMs, 7)

  diagnostics.receive('second', 0.1)
  diagnostics.scheduled('second', { start: 10, end: 10.1, currentTime: 9.98 })
  assert.equal(diagnostics.snapshot('second').scheduleGapCount, 0, 'natural silence between replies is excluded')
  diagnostics.scheduled('first', { start: 11, end: 11.1, currentTime: 10.98 })
  assert.equal(diagnostics.snapshot('first').scheduleGapCount, 2, 'interleaving responses is not counted as an underrun')
})

test('counts suspension transitions once, including a response received while suspended', () => {
  const context = audioContext('suspended')
  const diagnostics = createPlaybackAudioDiagnostics({ now: () => 0 })
  diagnostics.setContext(context)
  diagnostics.receive('first', 0.1)
  diagnostics.receive('first', 0.1)
  context.changeState('suspended')
  assert.equal(diagnostics.snapshot('first').contextSuspensionCount, 1)
  context.changeState('running')
  diagnostics.receive('second', 0.1)
  context.changeState('suspended')
  context.changeState('suspended')
  diagnostics.setContext(context)
  assert.equal(diagnostics.snapshot('first').contextSuspensionCount, 2)
  assert.equal(diagnostics.snapshot('second').contextSuspensionCount, 1)
  diagnostics.snapshot('first', { complete: true })
  context.changeState('running')
  context.changeState('suspended')
  assert.equal(diagnostics.snapshot('first'), undefined)
  assert.equal(diagnostics.snapshot('second').contextSuspensionCount, 2)
})

test('context replacement and reset discard statistics and remove the state listener', () => {
  const before = audioContext()
  const after = audioContext()
  const diagnostics = createPlaybackAudioDiagnostics({ now: () => 0 })
  diagnostics.setContext(before)
  diagnostics.receive('old', 0.1)
  diagnostics.scheduled('old', { start: 1, end: 1.1, currentTime: 0.9 })
  assert.equal(before.listeners.size, 1)
  diagnostics.setContext(after)
  assert.equal(before.listeners.size, 0)
  assert.equal(after.listeners.size, 1)
  assert.equal(diagnostics.snapshot('old'), undefined)
  diagnostics.receive('old', 0.1)
  diagnostics.scheduled('old', { start: 5, end: 5.1, currentTime: 4.9 })
  assert.equal(diagnostics.snapshot('old').scheduleGapCount, 0)
  diagnostics.reset()
  assert.equal(after.listeners.size, 0)
  assert.equal(diagnostics.snapshot('old'), undefined)
})

test('statistics remain bounded when a server never finishes its responses', () => {
  const diagnostics = createPlaybackAudioDiagnostics({ now: () => 0, maxResponses: 2 })
  diagnostics.receive('one', 0.1)
  diagnostics.receive('two', 0.1)
  diagnostics.receive('three', 0.1)
  assert.equal(diagnostics.snapshot('one'), undefined)
  assert.equal(diagnostics.snapshot('two').chunkCount, 1)
  assert.equal(diagnostics.snapshot('three').chunkCount, 1)
})

test('cancelled-before-start snapshots omit the start delay and release the record', () => {
  const diagnostics = createPlaybackAudioDiagnostics({ now: () => 10 })
  diagnostics.receive('queued', 0.02)
  const cancelled = diagnostics.snapshot('queued', { complete: true })
  assert.equal(cancelled.chunkCount, 1)
  assert.equal(cancelled.startDelayMs, undefined)
  assert.equal(diagnostics.snapshot('queued'), undefined)
})

test('invalid observations and diagnostic clock failures never escape into playback', () => {
  let failClock = true
  const diagnostics = createPlaybackAudioDiagnostics({ now() {
    if (failClock) throw new Error('clock unavailable')
    return 0
  } })
  assert.doesNotThrow(() => diagnostics.receive('reply', 0.1))
  assert.equal(diagnostics.snapshot('reply'), undefined)
  failClock = false
  diagnostics.receive('reply', 0.1)
  diagnostics.receive('reply', NaN)
  diagnostics.receive('reply', Infinity)
  diagnostics.receive('reply', -1)
  diagnostics.scheduled('reply', { start: NaN, end: 0, currentTime: 0 })
  assert.doesNotThrow(() => diagnostics.scheduled('reply', null))
  assert.equal(diagnostics.snapshot('reply').chunkCount, 1)
  failClock = true
  assert.equal(diagnostics.snapshot('reply', { started: true }), undefined)
  assert.equal(diagnostics.snapshot('reply', { complete: true }).chunkCount, 1)
  assert.equal(diagnostics.snapshot('reply'), undefined)
})

test('queue underrun diagnostics do not alter sample delivery and exclude new replies', () => {
  const diagnostics = createPlaybackAudioDiagnostics({ now: () => 0 })
  let cursor = 0
  const output = []
  const queue = createPcmPlaybackQueue({
    remote: true,
    onUnderrun: id => diagnostics.underrun(id),
    onFlush(items) {
      for (const item of items) {
        diagnostics.scheduled(item.responseId, { start: cursor, end: cursor + item.duration, currentTime: cursor })
        cursor += item.duration
        output.push(...item.samples)
      }
    },
  })
  const push = (responseId, samples) => {
    const duration = samples.length / 10
    diagnostics.receive(responseId, duration)
    queue.push({ responseId, samples: Float32Array.from(samples), sampleRate: 10, duration }, { timelineAheadSeconds: 0 })
  }
  push('first', [1, 2, 3, 4])
  push('first', [5])
  push('first', [6, 7, 8])
  assert.equal(diagnostics.snapshot('first').underrunCount, 1, 'rebuffering counts once, not once per incoming chunk')
  push('second', [9, 10, 11, 12])
  assert.equal(diagnostics.snapshot('second').underrunCount, 0)
  queue.finish()
  assert.deepEqual(output, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])

  const flushed = []
  const failingObserverQueue = createPcmPlaybackQueue({
    remote: true,
    onUnderrun() { throw new Error('diagnostic failed') },
    onFlush: items => flushed.push(...items),
  })
  const item = { responseId: 'reply', samples: new Float32Array(10), sampleRate: 10, duration: 1 }
  failingObserverQueue.push(item)
  assert.doesNotThrow(() => failingObserverQueue.push(item))
  assert.equal(flushed.length, 2)
})

test('captures the positive-headroom scheduling gap without changing buffering', () => {
  let now = 0
  let cursor = 0
  const diagnostics = createPlaybackAudioDiagnostics({ now: () => now * 1000 })
  const queue = createPcmPlaybackQueue({
    remote: true,
    onUnderrun: id => diagnostics.underrun(id),
    onFlush(items) {
      for (const item of items) {
        const start = Math.max(now + audioSchedulingLeadSeconds(), cursor)
        cursor = start + item.duration
        diagnostics.scheduled(item.responseId, { start, end: cursor, currentTime: now })
      }
    },
  })
  // Begin with a full reserve, then place the next chunk where the queue
  // still sees 16 ms ahead but Web Audio requires a 20 ms scheduling lead.
  diagnostics.receive('reply', 0.4)
  queue.push({ responseId: 'reply', samples: new Float32Array(9600), sampleRate: 24000, duration: 0.4 })
  now = 0.404
  diagnostics.receive('reply', 0.02)
  queue.push({ responseId: 'reply', samples: new Float32Array(480), sampleRate: 24000, duration: 0.02 }, {
    timelineAheadSeconds: cursor - now,
  })
  const stats = diagnostics.snapshot('reply')
  assert.equal(stats.scheduleGapCount, 1)
  assert.equal(stats.maxScheduleGapMs, 4)
  assert.equal(stats.underrunCount, 0, 'a scheduling gap is distinct from the queue declaring underrun')
  assert.equal(stats.chunkCount, 2)
  assert.equal(stats.pcmDurationMs, 420)
})
