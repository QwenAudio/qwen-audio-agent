import assert from 'node:assert/strict'
import test from 'node:test'
import {
  audioSchedulingLeadSeconds,
  createPcmPlaybackQueue,
  createRealtimeAudioSendController,
  createStreamingResampler,
  mergePcmPlaybackItems,
  resample,
} from '../src/realtime/audio.js'

test('resamples audio to the requested approximate length', () => {
  const input = new Float32Array(480)
  const output = resample(input, 48000, 16000)
  assert.equal(output.length, 160)
})

test('drops live audio while the transport buffer is congested', () => {
  let bufferedAmount = 0
  const sent = []
  const drops = []
  const controller = createRealtimeAudioSendController({
    highWaterMarkBytes: 100,
    lowWaterMarkBytes: 20,
    getBufferedAmount: () => bufferedAmount,
    send: event => {
      sent.push(event)
      bufferedAmount = 100
      return true
    },
    onDrop: details => drops.push(details),
  })

  assert.equal(controller.send({ type: 'audio.append', audio: 'pcm' }), true)
  assert.equal(controller.congested, true)
  assert.equal(controller.send({ type: 'audio.append', audio: 'stale' }), false)
  assert.equal(sent.length, 1)
  assert.equal(controller.droppedCount, 1)
  assert.equal(drops[0].bufferedAmount, 100)

  bufferedAmount = 10
  assert.equal(controller.send({ type: 'audio.append', audio: 'fresh' }), true)
  assert.equal(sent.length, 2)
})

test('resets audio send congestion and drop accounting', () => {
  let bufferedAmount = 90
  const controller = createRealtimeAudioSendController({
    highWaterMarkBytes: 100,
    lowWaterMarkBytes: 20,
    getBufferedAmount: () => bufferedAmount,
    send: () => true,
  })

  assert.equal(controller.send({ type: 'audio.append', audio: 'pcm' }), false)
  assert.equal(controller.congested, true)
  assert.equal(controller.droppedCount, 1)
  controller.reset()
  assert.equal(controller.congested, false)
  assert.equal(controller.droppedCount, 0)
})

test('returns an empty result for empty input instead of NaN', () => {
  const output = resample(new Float32Array(), 48000, 16000)
  assert.equal(output.length, 0)
  assert.equal(output.some(Number.isNaN), false)
})

for (const [from, to] of [
  [44_100, 16_000], [44_100, 24_000], [48_000, 16_000], [48_000, 24_000],
  [16_000, 24_000], [16_000, 48_000], [16_000, 16_000],
]) {
  test(`streaming resampling matches absolute sample positions (${from} to ${to})`, () => {
    const input = Float32Array.from(
      { length: 12_345 },
      (_, index) => Math.sin(index * 0.017) * 0.8,
    )
    // Independent oracle: derive each position from the absolute output index,
    // not from either resampler's incremental phase or chunk-local state.
    const ratio = from / to
    const expected = Float32Array.from(
      { length: Math.round(input.length / ratio) },
      (_, index) => {
        const position = index * ratio
        const before = Math.floor(position)
        const after = Math.min(input.length - 1, before + 1)
        const fraction = position - before
        return input[before] * (1 - fraction) + input[after] * fraction
      },
    )
    const oneShot = resample(input, from, to)
    assert.equal(oneShot.length, expected.length)
    assert.ok(oneShot.every((value, index) => Math.abs(value - expected[index]) < 1e-5))
    const stream = createStreamingResampler()
    const chunks = []
    let offset = 0
    for (const size of [17, 2048, 3, 701, 4096, 89, 5_391]) {
      const end = Math.min(input.length, offset + size)
      if (end === offset) break
      chunks.push(stream.process(input.slice(offset, end), from, to))
      offset = end
    }
    chunks.push(stream.flush())
    const actual = new Float32Array(chunks.reduce((length, chunk) => length + chunk.length, 0))
    let cursor = 0
    for (const chunk of chunks) {
      actual.set(chunk, cursor)
      cursor += chunk.length
    }

    assert.equal(actual.length, expected.length)
    assert.ok(actual.every((value, index) => Math.abs(value - expected[index]) < 1e-5))
  })
}

test('streaming resampling has no cumulative sample-count drift over one minute', () => {
  for (const from of [44_100, 48_000]) {
    const stream = createStreamingResampler()
    const sampleCount = from * 60
    let outputCount = 0
    for (let offset = 0; offset < sampleCount; offset += 2048) {
      const input = new Float32Array(Math.min(2048, sampleCount - offset)).fill(0.25)
      const output = stream.process(input, from, 16_000)
      assert.ok(output.every(value => value === 0.25))
      outputCount += output.length
    }
    outputCount += stream.flush().length
    assert.equal(outputCount, 16_000 * 60)
    assert.equal(stream.flush().length, 0)
  }
})

test('streaming resampling preserves a pending sample across empty chunks', () => {
  const stream = createStreamingResampler()
  assert.equal(stream.flush().length, 0)
  assert.equal(stream.process(new Float32Array([0.25]), 16_000, 48_000).length, 0)
  assert.equal(stream.process(new Float32Array(), 16_000, 48_000).length, 0)
  assert.deepEqual([...stream.flush()], [0.25, 0.25, 0.25])
  assert.equal(stream.flush().length, 0)
})

test('streaming resampling discards previous audio on explicit reset or source-rate change', () => {
  const input = new Float32Array([0.25, 0.5, 0.75, 1])
  for (const resetExplicitly of [false, true]) {
    const stream = createStreamingResampler()
    stream.process(new Float32Array([-1, -0.5, -0.25]), 44_100, 16_000)
    if (resetExplicitly) stream.reset()
    const from = resetExplicitly ? 44_100 : 48_000
    const output = stream.process(input, from, 16_000)
    assert.deepEqual([...output, ...stream.flush()], [...resample(input, from, 16_000)])
  }
})

test('streaming resampling resets its phase when the target rate changes', () => {
  const stream = createStreamingResampler()
  stream.process(new Float32Array([1, 2, 3]), 44_100, 16_000)
  const output = stream.process(new Float32Array([4, 5, 6]), 44_100, 24_000)
  const tail = stream.flush()
  const expected = resample(new Float32Array([4, 5, 6]), 44_100, 24_000)
  assert.deepEqual([...output, ...tail], [...expected])
})

test('keeps a small Web Audio scheduling lead outside transport buffering', () => {
  assert.equal(audioSchedulingLeadSeconds(), 0.02)
})

test('merges adjacent PCM chunks from the same response', () => {
  const merged = mergePcmPlaybackItems([
    { samples: new Float32Array([1, 2]), sampleRate: 4, responseId: 'a', duration: 0.5 },
    { samples: new Float32Array([3]), sampleRate: 4, responseId: 'a', duration: 0.25 },
    { samples: new Float32Array([4]), sampleRate: 8, responseId: 'a', duration: 0.125 },
  ])
  assert.equal(merged.length, 2)
  assert.deepEqual([...merged[0].samples], [1, 2, 3])
  assert.equal(merged[0].duration, 0.75)
})

test('remote PCM playback flushes low reserve and rebuilds only after underrun', () => {
  const flushed = []
  const timers = []
  const queue = createPcmPlaybackQueue({
    remote: true,
    onFlush: items => flushed.push(items),
    initialBufferSeconds: 0.3,
    resumeBufferSeconds: 0.2,
    lowWaterSeconds: 0.1,
    batchSeconds: 0.1,
    schedule: callback => {
      timers.push(callback)
      return callback
    },
    cancel: timer => {
      const index = timers.indexOf(timer)
      if (index >= 0) timers.splice(index, 1)
    },
  })
  const chunk = value => ({
    samples: new Float32Array([value]),
    sampleRate: 10,
    responseId: 'response',
    duration: 0.1,
  })

  queue.push(chunk(1))
  queue.push(chunk(2))
  assert.equal(flushed.length, 0)
  queue.push(chunk(3))
  assert.deepEqual([...flushed[0][0].samples], [1, 2, 3])

  queue.push(chunk(4), { timelineAheadSeconds: 0.3 })
  assert.equal(flushed.length, 2)

  queue.push(chunk(5), { timelineAheadSeconds: 0.05 })
  assert.equal(flushed.length, 3)
  assert.deepEqual([...flushed[2][0].samples], [5])

  queue.push(chunk(6), { timelineAheadSeconds: 0 })
  assert.equal(flushed.length, 3)
  queue.push(chunk(7), { timelineAheadSeconds: 0 })
  assert.equal(flushed.length, 4)
  assert.deepEqual([...flushed[3][0].samples], [6, 7])
})

test('actual underrun cancels a batch deadline until recovery reserve is ready', () => {
  const flushed = []
  const timers = new Set()
  const queue = createPcmPlaybackQueue({
    remote: true,
    initialBufferSeconds: 0.1,
    resumeBufferSeconds: 0.1,
    onFlush: items => flushed.push(items),
    schedule: callback => { timers.add(callback); return callback },
    cancel: callback => timers.delete(callback),
  })
  const chunk = (value, duration) => ({
    samples: new Float32Array(duration * 1000).fill(value),
    sampleRate: 1000,
    duration,
    responseId: 'response',
  })

  queue.push(chunk(1, 0.1))
  queue.push(chunk(2, 0.02), { timelineAheadSeconds: 0.2 })
  assert.equal(timers.size, 1)
  queue.push(chunk(3, 0.02), { timelineAheadSeconds: 0 })
  assert.equal(timers.size, 0)
  assert.equal(flushed.length, 1)
  queue.push(chunk(4, 0.06), { timelineAheadSeconds: 0 })
  assert.equal(flushed.length, 2)
  assert.deepEqual([...flushed[1][0].samples], [
    ...new Array(20).fill(2), ...new Array(20).fill(3), ...new Array(60).fill(4),
  ])
})

test('remote PCM playback flushes a short response when it finishes', () => {
  const flushed = []
  const queue = createPcmPlaybackQueue({
    remote: true,
    onFlush: items => flushed.push(items),
  })
  queue.push({
    samples: new Float32Array([1, 2]),
    sampleRate: 10,
    responseId: 'short',
    duration: 0.2,
  })
  assert.equal(flushed.length, 0)
  queue.finish()
  assert.equal(flushed.length, 1)
})
