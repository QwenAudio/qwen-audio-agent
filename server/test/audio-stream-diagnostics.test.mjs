import assert from 'node:assert/strict'
import test from 'node:test'
import { createAudioStreamDiagnostics } from '../src/voice/audio-stream-diagnostics.mjs'
import { RealtimeFrontend } from '../src/voice/realtime-provider.mjs'
import { openAiCompatibleProtocol } from '../src/voice/providers/openai-compatible-protocol.mjs'

const pcm = bytes => Buffer.alloc(bytes, 7).toString('base64')

function harness(options = {}) {
  let at = 0
  let callback
  let delay
  let buffered = 0
  let cancelled = 0
  const reports = []
  const monitor = createAudioStreamDiagnostics({
    inputSampleRate: 16_000, outputSampleRate: 24_000,
    onReport: report => reports.push(report), getBufferedAmount: () => buffered,
    now: () => at,
    schedule: (fn, ms) => { callback = fn; delay = ms; return 1 },
    cancel: id => { assert.equal(id, 1); cancelled++ },
    ...options,
  })
  return { monitor, reports,
    setTime: value => { at = value }, setBuffered: value => { buffered = value },
    tick: () => callback(), delay: () => delay, cancelled: () => cancelled }
}

test('audio diagnostics aggregate packets, PCM duration and buffer peaks without per-packet logs', () => {
  const h = harness({ intervalMs: 1 })
  h.monitor.start()
  h.monitor.start()
  assert.equal(h.delay(), 5_000, 'shorter reporting periods cannot enable log spam')
  h.setBuffered(1234)
  h.monitor.input(pcm(640))
  h.monitor.clientInput(pcm(640))
  h.monitor.output(pcm(960))
  h.setTime(20)
  h.setBuffered(42)
  h.monitor.input(pcm(640))
  h.monitor.output(pcm(960))
  assert.equal(h.reports.length, 0)
  h.setTime(5_000)
  h.tick()
  assert.equal(h.reports.length, 1)
  assert.deepEqual(h.reports[0], {
    reason: 'interval', inputScope: 'sent_pcm', outputScope: 'normalized_pcm',
    windowMs: 5_000, sessionAgeMs: 5_000, monitorTickDelayMs: 0,
    inputPackets: 2, inputPcmBytes: 1280, inputAudioMs: 40,
    inputGapMaxMs: 20, inputGapMeanMs: 20,
    clientInputPackets: 1, clientInputAudioMs: 20, lastClientInputAgeMs: 5000,
    outputPackets: 2, outputPcmBytes: 1920, outputAudioMs: 40,
    outputGapMaxMs: 20, outputGapMeanMs: 20,
    lastInputAgeMs: 4980, lastOutputAgeMs: 4980, bufferedBytes: 42, bufferedBytesPeak: 1234,
  })
  h.monitor.stop()
})

test('silent intervals still report output age and monotonic timer delay', () => {
  const h = harness()
  h.monitor.start()
  h.setTime(100)
  h.monitor.output(pcm(960))
  h.setTime(6_200)
  h.tick()
  assert.equal(h.reports[0].monitorTickDelayMs, 1200)
  assert.equal(h.reports[0].lastOutputAgeMs, 6100)
  h.setTime(11_200)
  h.tick()
  assert.equal(h.reports[1].monitorTickDelayMs, 0)
  assert.equal(h.reports[1].outputPackets, 0)
  assert.equal(h.reports[1].lastOutputAgeMs, 11100)
  assert.equal(h.reports[1].lastInputAgeMs, null)
  assert.equal(h.reports[1].clientInputPackets, 0)
  assert.equal(h.reports[1].lastClientInputAgeMs, null)
  h.monitor.stop()
})

test('disconnect flushes once, cancels its timer and cannot leak counts into a new connection', () => {
  const h = harness()
  h.monitor.start()
  h.monitor.input(pcm(3200))
  h.setTime(150)
  h.monitor.stop()
  h.monitor.stop()
  h.monitor.input(pcm(640))
  h.tick()
  assert.equal(h.cancelled(), 1)
  assert.equal(h.reports.length, 1)
  assert.equal(h.reports[0].reason, 'closed')
  assert.equal(h.reports[0].inputPackets, 1)
  h.monitor.start()
  h.setTime(5150)
  h.tick()
  assert.equal(h.reports[1].inputPackets, 0)
  assert.equal(h.reports[1].sessionAgeMs, 5000)
  assert.equal(h.reports[1].lastInputAgeMs, null)
  h.monitor.stop()
})

test('reports contain only numeric metrics and fixed labels, never audio or arbitrary content', () => {
  const h = harness()
  const privateAudio = Buffer.from('private-transcript-token-audio').toString('base64')
  h.monitor.start()
  h.monitor.input(privateAudio)
  h.monitor.output(privateAudio)
  h.monitor.stop()
  const { reason, inputScope, outputScope, ...metrics } = h.reports[0]
  assert.deepEqual([reason, inputScope, outputScope], ['closed', 'sent_pcm', 'normalized_pcm'])
  assert.ok(Object.values(metrics).every(value => value === null || typeof value === 'number'))
  assert.equal(JSON.stringify(h.reports).includes(privateAudio), false)
  assert.doesNotMatch(JSON.stringify(h.reports), /private-transcript-token-audio/u)
})

test('observer and buffer inspection failures never interrupt collection or close', () => {
  const h = harness({ onReport: () => { throw new Error('logger failed') },
    getBufferedAmount: () => { throw new Error('inspection failed') } })
  assert.doesNotThrow(() => {
    h.monitor.start()
    h.monitor.input(pcm(640))
    h.monitor.output(pcm(960))
    h.setTime(5_000)
    h.tick()
    h.monitor.stop()
  })
  assert.equal(h.cancelled(), 1)
})

function frontend({ paced = true, onDiagnostic } = {}) {
  const provider = {
    key: 'diagnostic-test', label: 'Diagnostic test', protocol: openAiCompatibleProtocol,
    inputSampleRate: 16_000, outputSampleRate: 24_000,
    capabilities: { pacedOutputAudio: paced }, model: () => 'test', voice: () => 'test',
    isConfigured: () => true, url: () => 'ws://127.0.0.1', headers: () => ({}),
    classifyError: () => 'other', buildSession: () => ({}), buildSpeakResponse: () => null,
    buildResultInjection: () => null, buildPermissionInjection: () => null,
  }
  const instance = new RealtimeFrontend({ provider, onDiagnostic })
  const sent = []
  instance.ws = { readyState: 1, bufferedAmount: 0,
    send: (data, callback) => { sent.push(JSON.parse(data)); callback?.() }, close: () => {} }
  return { instance, sent }
}

test('provider counts sent input including clock-style audio and normalized output, not rejected sends', () => {
  const reports = []
  const { instance, sent } = frontend({ onDiagnostic: event => reports.push(event) })
  instance.audioDiagnostics.start()
  instance.appendAudio(pcm(640))
  instance.send(instance.protocol.audioAppend(Buffer.alloc(3200).toString('base64')), { audio: true, correlate: false })
  instance.handleProviderEvent({ type: 'response.output_audio.delta', response_id: 'test', delta: pcm(960) })
  instance.ws.readyState = 3
  instance.appendAudio(pcm(640))
  instance.close()
  const report = reports.find(event => event.event === 'realtime.audio.transport')
  assert.equal(sent.length, 2)
  assert.equal(report.inputPackets, 2)
  assert.equal(report.inputAudioMs, 120)
  assert.equal(report.clientInputPackets, 1, 'clock silence and rejected sends are not client PCM')
  assert.equal(report.clientInputAudioMs, 20)
  assert.equal(typeof report.lastClientInputAgeMs, 'number')
  assert.equal(report.outputPackets, 1)
  assert.equal(report.outputAudioMs, 20)
  assert.equal(report.connectionId, instance.connectionId)
  assert.equal(report.provider, 'diagnostic-test')
})

test('ordinary providers and unobserved connections do not start diagnostics', () => {
  for (const options of [{ paced: false, onDiagnostic: () => {} }, { paced: true }]) {
    const { instance } = frontend(options)
    assert.equal(instance.audioDiagnostics, null)
    instance.close()
  }
})

test('a throwing provider diagnostic callback cannot interrupt audio sends or close', () => {
  const { instance, sent } = frontend({ onDiagnostic: () => { throw new Error('logger failed') } })
  assert.doesNotThrow(() => {
    instance.audioDiagnostics.start()
    instance.appendAudio(pcm(640))
    instance.close()
  })
  assert.equal(sent.length, 1)
})
