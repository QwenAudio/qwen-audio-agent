import assert from 'node:assert/strict'
import test from 'node:test'
import { audioSchedulingLeadSeconds, createPcmPlaybackQueue } from '../src/realtime/audio.js'

const SAMPLE_RATE = 24_000

// Exercise the real PCM queue with a virtual clock and the same scheduling
// formula as useRealtimeVoice. All samples are synthetic; no audio devices,
// wall-clock sleeps, transport, or model service are involved.
function playbackHarness({ remote = true } = {}) {
  let now = 0, cursor = 0, nextTimerId = 0, sampleOffset = 0
  const timers = new Map()
  const arrivals = [], sources = [], gaps = [], submitted = []
  const queue = createPcmPlaybackQueue({
    remote,
    schedule(callback, delayMs) {
      const id = ++nextTimerId
      timers.set(id, { at: now + delayMs / 1000, callback })
      return id
    },
    cancel: id => timers.delete(id),
    onFlush(items) {
      for (const item of items) {
        const start = Math.max(now + audioSchedulingLeadSeconds(), cursor)
        if (cursor && start - cursor > 0.001) gaps.push({ at: now, durationMs: Math.round((start - cursor) * 1000) })
        sources.push({ ...item, start, scheduledAt: now })
        cursor = start + item.samples.length / item.sampleRate
      }
    },
  })
  const advance = to => {
    assert.ok(to >= now, 'synthetic input timestamps must be monotonic')
    let iterations = 0
    for (;;) {
      const next = [...timers.entries()].filter(([, timer]) => timer.at <= to)
        .sort((a, b) => a[1].at - b[1].at)[0]
      if (!next) break
      assert.ok(iterations++ < 1000, 'playback timers must not spin without advancing time')
      now = next[1].at
      timers.delete(next[0])
      next[1].callback()
    }
    now = to
  }
  const push = (duration, responseId = 'synthetic-response') => {
    const samples = Float32Array.from({ length: Math.round(duration * SAMPLE_RATE) }, (_, index) =>
      ((sampleOffset + index) * 37 % 257 - 128) / 128)
    sampleOffset += samples.length
    const item = { samples, sampleRate: SAMPLE_RATE, responseId, duration: samples.length / SAMPLE_RATE }
    submitted.push(item)
    const ahead = Math.max(0, cursor - now)
    arrivals.push({ at: now, aheadMs: Math.round(ahead * 1000) })
    queue.push(item, { timelineAheadSeconds: ahead })
    return item
  }
  const assertSamples = (expectedItems = submitted, actualSources = sources) => {
    const expected = expectedItems.flatMap(item => Array.from(item.samples))
    const actual = actualSources.flatMap(item => Array.from(item.samples))
    assert.equal(actual.length, expected.length, 'every submitted sample must be scheduled exactly once')
    for (let index = 0; index < expected.length; index++) {
      assert.equal(actual[index], expected[index], `PCM order/value changed at sample ${index}`)
    }
  }
  return { queue, timers, arrivals, sources, gaps, submitted, advance, push, assertSamples }
}

test('paced playback stays continuous when a latency step leaves playable reserve', () => {
  const playback = playbackHarness()
  // The first reserve absorbs this 300 ms latency increase. At t=1.0 the
  // player still has 20 ms scheduled, so waiting for another reserve would
  // introduce a gap that is not required by the incoming audio timeline.
  for (let index = 0; index < 30; index++) {
    playback.advance(index * 0.1 + (index >= 7 ? 0.3 : 0))
    playback.push(0.1)
  }
  playback.queue.finish()
  assert.deepEqual(playback.arrivals[7], { at: 1, aheadMs: 20 })
  playback.assertSamples()
  assert.deepEqual(playback.gaps, [], 'low reserve must not be treated as an actual underrun')
})

for (const frameMs of [10, 20]) {
  for (const jittered of [false, true]) {
    test(`${frameMs} ms paced frames stay continuous ${jittered ? 'with bounded arrival jitter' : 'at a steady cadence'}`, () => {
      const playback = playbackHarness()
      for (let index = 0; index < 3000 / frameMs; index++) {
        // Up to 60 ms additional latency, rising by less than one frame per
        // arrival and periodically catching up. Delivery order is preserved.
        const jitterMs = jittered ? (index % 13) * 5 : 0
        const previousArrival = playback.arrivals.at(-1)?.at || 0
        playback.advance(Math.max(previousArrival, (index * frameMs + jitterMs) / 1000))
        playback.push(frameMs / 1000)
      }
      playback.queue.finish()
      playback.assertSamples()
      assert.deepEqual(playback.gaps, [])
      assert.equal(playback.timers.size, 0)
    })
  }
}

test('finishing a short response flushes its tail exactly once without a timer', () => {
  const playback = playbackHarness()
  playback.push(0.02)
  playback.advance(0.02)
  playback.push(0.01)
  assert.equal(playback.sources.length, 0, 'short response is still in its initial reserve')
  playback.queue.finish()
  assert.equal(playback.sources.length, 1)
  assert.equal(playback.sources[0].duration, 0.03)
  assert.deepEqual(playback.queue.responseIds(), [])
  assert.equal(playback.timers.size, 0)
  playback.queue.finish()
  playback.advance(1)
  assert.equal(playback.sources.length, 1)
  playback.assertSamples()
})

test('low reserve immediately flushes pending small frames and cancels their old batch timer', () => {
  const playback = playbackHarness()
  playback.push(0.4)
  playback.advance(0.28)
  playback.push(0.01)
  assert.equal(playback.arrivals.at(-1).aheadMs, 140)
  assert.equal(playback.timers.size, 1, 'with enough reserve a small frame may wait for batching')
  assert.equal(playback.sources.length, 1)
  playback.advance(0.31)
  playback.push(0.01)
  assert.equal(playback.arrivals.at(-1).aheadMs, 110)
  assert.equal(playback.timers.size, 0, 'low reserve must clear the previous batch deadline')
  assert.equal(playback.sources.length, 2)
  assert.equal(playback.sources[1].scheduledAt, 0.31)
  assert.equal(playback.sources[1].duration, 0.02)
  playback.advance(0.35)
  playback.queue.finish()
  assert.equal(playback.sources.length, 2, 'the old deadline cannot duplicate either small frame')
  assert.deepEqual(playback.gaps, [])
  playback.assertSamples()
})

test('finishing a response flushes and cancels a pending small-frame batch', () => {
  const playback = playbackHarness()
  playback.push(0.4)
  playback.advance(0.01)
  playback.push(0.01)
  assert.equal(playback.timers.size, 1)
  playback.queue.finish()
  assert.equal(playback.timers.size, 0)
  const completedSources = playback.sources.length
  playback.advance(1)
  assert.equal(playback.sources.length, completedSources)
  playback.assertSamples()
})

test('reset discards pending PCM and its timer without leaking an old response into the next stream', () => {
  const playback = playbackHarness()
  const played = playback.push(0.4, 'old-response')
  playback.advance(0.01)
  playback.push(0.01, 'discarded-response')
  assert.equal(playback.timers.size, 1)
  assert.deepEqual(playback.queue.responseIds(), ['discarded-response'])
  playback.queue.reset()
  assert.equal(playback.timers.size, 0)
  assert.deepEqual(playback.queue.responseIds(), [])
  playback.advance(1)
  assert.equal(playback.sources.length, 1, 'the cancelled batch timer must not flush stale samples')
  const next = playback.push(0.02, 'new-response')
  assert.equal(playback.sources.length, 1, 'reset restores the initial reserve policy')
  playback.queue.finish()
  playback.advance(2)
  assert.deepEqual(playback.sources.map(source => source.responseId), ['old-response', 'new-response'])
  playback.assertSamples([played, next])
})

test('local unpaced playback forwards each chunk immediately without coalescing or timers', () => {
  const playback = playbackHarness({ remote: false })
  for (const [index, duration] of [0.01, 0.02, 0.03].entries()) {
    const input = playback.push(duration)
    assert.equal(playback.sources.length, index + 1)
    assert.equal(playback.sources.at(-1).samples, input.samples)
    assert.equal(playback.timers.size, 0)
  }
  playback.queue.finish()
  assert.equal(playback.sources.length, 3)
  playback.assertSamples()
})
