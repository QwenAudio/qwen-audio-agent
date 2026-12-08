import assert from 'node:assert/strict'
import test from 'node:test'
import { RealtimeProviderSession } from '../src/voice/realtime-provider-session.mjs'
import { RealtimeConfigurationError } from '../src/voice/realtime-errors.mjs'
import { createRealtimeProviderRegistry, defaultRealtimeProviderRegistry } from '../src/voice/providers/registry.mjs'
import { openaiLiveProvider } from '../src/voice/providers/openai-live.mjs'
import { openaiRealtimeProvider } from '../src/voice/providers/openai-realtime.mjs'
import { config } from '../src/core/config.mjs'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

function harness({
  connectMode = 'manual',
  shouldReconnect = false,
  maxPendingAudioChunks = 2,
  sessionOptions = {},
  registry,
  defaultProvider = 'dashscope',
} = {}) {
  const calls = []
  const frontends = []
  const profiles = {
    dashscope: {
      key: 'dashscope',
      label: 'DashScope',
      inputSampleRate: 16000,
      outputSampleRate: 24000,
      classifyError: message => String(message).includes('invalid')
        ? 'fatal'
        : String(message).includes('busy') ? 'capacity_busy' : 'other',
    },
    s2s: {
      key: 's2s',
      label: 'Speech-to-Speech',
      inputSampleRate: 16000,
      outputSampleRate: 24000,
      classifyError: () => 'other',
    },
  }
  const providerRegistry = registry || {
    resolve(name) {
      const profile = profiles[name]
      if (!profile) throw new Error(`unknown provider: ${name}`)
      return profile
    },
  }
  const createFrontend = options => {
    const connection = deferred()
    const frontend = {
      options,
      provider: providerRegistry.resolve(options.providerName),
      ready: false,
      connect: () => {
        calls.push(['connect', options.providerName])
        if (connectMode === 'resolve') connection.resolve()
        if (connectMode === 'reject') connection.reject(new Error('connect failed'))
        return connection.promise.then(() => {
          frontend.ready = true
        })
      },
      appendAudio: audio => calls.push(['appendAudio', audio]),
      setInputMuted: value => calls.push(['setInputMuted', value]),
      appendImage: image => calls.push(['appendImage', image]),
      clearPendingImage: () => calls.push(['clearPendingImage']),
      cancel: () => calls.push(['cancel']),
      close: () => calls.push(['close', options.providerName]),
      // 记下第二个参数：这一层曾经只转发 context，把 options 静默吞掉，
      // 而 stub 当时也只记录第一个参数，于是那个断点在测试里完全隐形。
      updateAgentContext: (context, options) => calls.push(['updateAgentContext', context, options]),
      triggerError: error => options.onError(error),
      triggerClose: () => {
        frontend.ready = false
        options.onClose()
      },
      resolveConnect: connection.resolve,
      rejectConnect: connection.reject,
    }
    frontends.push(frontend)
    return frontend
  }
  const runtime = new RealtimeProviderSession({
    providerRegistry,
    defaultProvider,
    getAgentContext: () => ({ client: { locale: 'zh-CN' } }),
    getSessionOptions: () => (
      typeof sessionOptions === 'function' ? sessionOptions() : sessionOptions
    ),
    shouldReconnect: () => shouldReconnect,
    onEvent: event => calls.push(['event', event]),
    onDiagnostic: value => calls.push(['diagnostic', value]),
    onConnected: () => calls.push(['onConnected']),
    onReady: () => calls.push(['onReady']),
    onDisconnected: () => calls.push(['onDisconnected']),
    onReconnected: () => calls.push(['onReconnected']),
    onConnectionState: state => calls.push(['state', state]),
    onError: error => calls.push(['error', error.message]),
    onReconnectError: error => calls.push(['reconnectError', error.message]),
    logger: {
      info: (...args) => calls.push(['log.info', ...args]),
      warn: (...args) => calls.push(['log.warn', ...args]),
      error: (...args) => calls.push(['log.error', ...args]),
    },
    maxPendingAudioChunks,
    stableConnectionMs: 10_000,
    createFrontend,
    reconnectBackoff: {
      next: () => 1,
      reset: () => calls.push(['backoff.reset']),
    },
  })
  return { runtime, calls, frontends }
}

test('connection recovery reports bounded input buffering without exposing or changing PCM', async () => {
  const { runtime, frontends, calls } = harness({ maxPendingAudioChunks: 2 })
  const audio = Buffer.alloc(3200, 1).toString('base64')
  runtime.appendAudio(audio)
  runtime.appendAudio(audio)
  runtime.appendAudio(audio)
  frontends[0].resolveConnect()
  await runtime.ensure()
  const [, , fields] = calls.find(([, event]) => event === 'realtime.audio.input_buffer_flushed')
  assert.equal(fields.retainedChunks, 2)
  assert.equal(fields.droppedChunks, 1)
  assert.equal(fields.retainedPcmDurationMs, 200)
  assert.ok(fields.bufferingMs >= 0)
  assert.equal(JSON.stringify(fields).includes(audio), false)
  assert.deepEqual(calls.filter(([name]) => name === 'appendAudio'), [['appendAudio', audio], ['appendAudio', audio]])
  assert.equal(runtime.pendingAudioDropped, 0)
  assert.equal(runtime.pendingAudioSince, null)
  runtime.close()
})

test('sleep-aware providers restore mute before pending audio on a new connection', async () => {
  const { runtime, frontends, calls } = harness()
  runtime.provider().capabilities = {inputMuteOnSleep: true}
  runtime.appendAudio('queued-before-sleep')
  runtime.setInputMuted(true)
  calls.length = 0
  frontends[0].resolveConnect()
  await runtime.ensure()
  assert.deepEqual(calls.filter(([name]) => ['setInputMuted', 'appendAudio'].includes(name)), [['setInputMuted', true]])
  assert.equal(runtime.pendingAudio.length, 0)
  runtime.detach()
  const reconnect = runtime.ensure()
  frontends[1].resolveConnect()
  await reconnect
  assert.deepEqual(calls.filter(([name]) => name === 'setInputMuted'), [['setInputMuted', true], ['setInputMuted', true]])
  runtime.close()
})

test('SDK sessions retain an adapter lookup key without requiring its public provider alias', async () => {
  const registry = createRealtimeProviderRegistry({ providers: [openaiLiveProvider], defaultProvider: 'openai-live' })
  assert.throws(() => registry.resolve('openai'), /不支持/)
  const { runtime, frontends, calls } = harness({
    registry, defaultProvider: 'openai-live', connectMode: 'resolve',
  })
  assert.equal(runtime.adapterKey, 'openai-live')
  assert.equal(runtime.providerKey, 'openai')
  assert.equal(runtime.provider(), openaiLiveProvider)
  assert.equal(runtime.status().provider, 'openai')
  await runtime.ensure()
  assert.equal(frontends[0].options.providerName, 'openai-live')
  assert.equal(frontends[0].provider, openaiLiveProvider)
  assert.deepEqual(calls.filter(([name]) => name === 'state'), [
    ['state', { state: 'connecting', provider: 'openai' }],
    ['state', { state: 'connected', provider: 'openai' }],
  ])
  frontends[0].triggerError(new Error('temporary provider error'))
  frontends[0].triggerClose()
  for (const [, , details] of calls.filter(([name]) => name.startsWith('log.'))) {
    assert.equal(details.provider, 'openai')
    assert.equal(details.adapter, 'openai-live')
  }
  runtime.close()
})

test('switching SDK adapters within one provider rebuilds the connection', async () => {
  const registry = createRealtimeProviderRegistry({ providers: [openaiRealtimeProvider, openaiLiveProvider] })
  const { runtime, frontends, calls } = harness({
    registry, defaultProvider: 'openai-live', connectMode: 'resolve',
  })
  await runtime.ensure()
  assert.equal(runtime.switchProvider('openai-realtime'), true)
  assert.equal(runtime.providerKey, 'openai')
  assert.equal(runtime.adapterKey, 'openai-realtime')
  assert.equal(runtime.ready, false)
  assert.equal(runtime.provider(), openaiRealtimeProvider)
  assert.ok(calls.some(([name, key]) => name === 'close' && key === 'openai-live'))
  await runtime.ensure()
  assert.equal(frontends[1].provider, openaiRealtimeProvider)
  assert.equal(runtime.switchProvider('openai-realtime'), false)
  runtime.close()
})

test('failed SDK connections report public provider identity and log the adapter separately', async () => {
  const registry = createRealtimeProviderRegistry({ providers: [openaiLiveProvider] })
  const { runtime, calls } = harness({
    registry, defaultProvider: 'openai-live', connectMode: 'reject',
  })
  await assert.rejects(runtime.ensure(), /connect failed/)
  const [, , details] = calls.find(([, event]) => event === 'realtime.connect_failed')
  assert.equal(details.provider, 'openai')
  assert.equal(details.adapter, 'openai-live')
  assert.deepEqual(calls.find(([name, state]) => name === 'state' && state.state === 'unavailable'), [
    'state', { state: 'unavailable', provider: 'openai', message: 'connect failed' },
  ])
  runtime.close()
})

test('reconnecting a built-in session resolves the current model adapter', async t => {
  const previous = { audioProvider: config.audioProvider, realtimeModel: config.realtimeModel }
  t.after(() => Object.assign(config, previous))
  Object.assign(config, { audioProvider: 'openai', realtimeModel: 'gpt-realtime-2.1' })
  const { runtime, frontends } = harness({
    registry: defaultRealtimeProviderRegistry, defaultProvider: 'openai', connectMode: 'resolve',
  })
  t.after(() => runtime.close())
  await runtime.ensure()
  assert.equal(frontends[0].provider, openaiRealtimeProvider)
  runtime.detach()
  config.realtimeModel = 'gpt-live-1'
  await runtime.ensure()
  assert.equal(frontends[1].provider, openaiLiveProvider)
  assert.equal(runtime.adapterKey, 'openai-live')
  assert.equal(runtime.providerKey, 'openai')
  assert.equal(runtime.status().provider, 'openai')
  assert.equal(runtime.switchProvider('openai'), false)
})

test('passes session options into every provider connection attempt', async () => {
  const { runtime, frontends } = harness({
    connectMode: 'resolve',
    sessionOptions: { voice: 'longanlufeng' },
  })

  await runtime.ensure()

  assert.deepEqual(frontends[0].options.sessionOptions, {
    voice: 'longanlufeng',
  })
})

test('late events from a detached provider cannot affect its replacement', async () => {
  const { runtime, frontends, calls } = harness({ connectMode: 'resolve' })
  await runtime.ensure()
  const stale = frontends[0]
  runtime.detach()
  await runtime.ensure()
  stale.options.onEvent({ type: 'error', error: { message: 'stale rejection' } })
  frontends[1].options.onEvent({ type: 'response.created' })
  assert.deepEqual(calls.filter(([name]) => name === 'event'), [
    ['event', { type: 'response.created' }],
  ])
  runtime.close()
})

test('a rejected initial session configuration enters the shared content recovery path', async () => {
  const { runtime, frontends, calls } = harness()
  const pending = runtime.ensure()
  frontends[0].provider.classifyError = () => 'content_safety'
  const error = Object.assign(new Error('data_inspection_failed'), { realtimeEvent: true })
  frontends[0].triggerError(error)
  assert.deepEqual(calls.filter(([name]) => name === 'event'), [[
    'event', { type: 'error', error: { message: error.message }, __voiceOrigin: 'session' },
  ]])
  assert.equal(calls.some(([name]) => name === 'error'), false)
  frontends[0].rejectConnect(error)
  await assert.rejects(pending, /data_inspection_failed/)
  runtime.close()
})

test('reads fresh session options when an upstream provider Session is rebuilt', async () => {
  let outputVoice = 'longanqian'
  const { runtime, frontends } = harness({
    connectMode: 'resolve',
    sessionOptions: () => ({ voice: outputVoice }),
  })

  await runtime.ensure()
  runtime.detach({ clearAudio: false })
  outputVoice = 'longanlufeng'
  await runtime.ensure()

  assert.equal(frontends.length, 2)
  assert.equal(frontends[0].options.sessionOptions.voice, 'longanqian')
  assert.equal(frontends[1].options.sessionOptions.voice, 'longanlufeng')
})

test('shares one connection attempt and flushes bounded audio before ready', async () => {
  const { runtime, calls, frontends } = harness()

  runtime.appendAudio('oldest')
  runtime.appendAudio('middle')
  runtime.appendAudio('latest')
  const shared = runtime.ensure()
  assert.equal(shared, runtime.connectPromise)
  assert.equal(frontends.length, 1)

  frontends[0].resolveConnect()
  await shared

  assert.equal(runtime.ready, true)
  assert.deepEqual(
    calls.filter(([name]) => name === 'appendAudio'),
    [['appendAudio', 'middle'], ['appendAudio', 'latest']],
  )
  assert.ok(
    calls.findIndex(([name]) => name === 'onConnected')
      < calls.findIndex(([name]) => name === 'appendAudio'),
  )
  assert.ok(
    calls.findIndex(([name]) => name === 'appendAudio')
      < calls.findIndex(([name]) => name === 'onReady'),
  )
})

test('keeps only the latest visual frame while connecting', async () => {
  const { runtime, calls, frontends } = harness()

  runtime.appendImage('older-jpeg')
  runtime.appendImage('latest-jpeg')
  assert.equal(frontends.length, 1)

  frontends[0].resolveConnect()
  await runtime.connectPromise

  assert.deepEqual(
    calls.filter(([name]) => name === 'appendImage'),
    [['appendImage', 'latest-jpeg']],
  )
  assert.equal(runtime.pendingImage, null)
})

test('unexpected close reconnects once through the shared backoff', async () => {
  const { runtime, calls, frontends } = harness({
    connectMode: 'resolve',
    shouldReconnect: true,
  })
  await runtime.ensure()

  frontends[0].triggerClose()
  await new Promise(resolve => setTimeout(resolve, 10))

  assert.equal(frontends.length, 2)
  assert.equal(runtime.ready, true)
  assert.equal(
    calls.filter(([name]) => name === 'onReconnected').length,
    1,
  )
  assert.equal(
    calls.some(([, state]) => state?.state === 'unavailable'),
    true,
  )
})

test('fatal errors block later connection attempts and clear buffered audio', async () => {
  const { runtime, frontends } = harness({ connectMode: 'resolve' })
  await runtime.ensure()
  runtime.appendAudio('buffered-directly')
  runtime.appendImage('buffered-image')

  runtime.block('invalid api key')

  assert.equal(runtime.ready, false)
  assert.equal(runtime.pendingAudio.length, 0)
  assert.equal(runtime.pendingImage, null)
  await assert.rejects(runtime.ensure(), /invalid api key/)
  assert.deepEqual(runtime.status(), {
    provider: 'dashscope',
    state: 'unavailable',
    error: 'invalid api key',
  })
  assert.equal(frontends.length, 1)
})

test('switching providers detaches the old frontend without losing queued audio', async () => {
  const { runtime, calls, frontends } = harness()
  const connecting = runtime.ensure()
  runtime.pendingAudio.push('queued')
  runtime.pendingImage = 'stale-jpeg'

  assert.equal(runtime.switchProvider('s2s'), true)
  assert.equal(runtime.providerKey, 's2s')
  assert.deepEqual(runtime.pendingAudio, ['queued'])
  assert.equal(runtime.pendingImage, null)
  assert.equal(
    calls.filter(([name]) => name === 'clearPendingImage').length,
    1,
  )
  assert.equal(runtime.ready, false)

  frontends[0].resolveConnect()
  await connecting
  const replacement = runtime.ensure()
  frontends[1].resolveConnect()
  await replacement
  assert.equal(frontends[1].provider.key, 's2s')
})

test('configuration validation errors use the existing fatal path without reconnecting', async () => {
  const { runtime, calls, frontends } = harness({ shouldReconnect: true })
  const error = new RealtimeConfigurationError('音色 Cherry 不支持模型 omni；请改用该模型的默认音色 Ethan')
  const connecting = runtime.ensure()
  runtime.pendingAudio.push('queued')
  runtime.pendingImage = 'queued-image'
  frontends[0].rejectConnect(error)
  await assert.rejects(connecting, failure => failure === error)
  await assert.rejects(runtime.ensure(), /音色 Cherry/)
  assert.equal(frontends.length, 1)
  assert.deepEqual(runtime.pendingAudio, [])
  assert.equal(runtime.pendingImage, null)
  assert.equal(runtime.scheduledReconnect, null)
  assert.deepEqual(calls.find(([name, state]) => name === 'state' && state.state === 'unavailable'), [
    'state', { state: 'unavailable', provider: 'dashscope', message: error.message },
  ])
  runtime.detach()
})

test('capacity-busy connection failures stay silent and retryable', async () => {
  const { runtime, calls, frontends } = harness()
  const connection = runtime.ensure()
  frontends[0].rejectConnect(new Error('pipeline busy'))

  await assert.rejects(connection, /pipeline busy/)

  assert.equal(runtime.blockedError, '')
  assert.equal(
    calls.some(([, state]) => state?.state === 'unavailable'),
    false,
  )
})

test('explicit close can notify disconnection without a duplicate close callback', async () => {
  const { runtime, calls, frontends } = harness({ connectMode: 'resolve' })
  await runtime.ensure()

  runtime.close({ notifyDisconnected: true })
  frontends[0].triggerClose()

  assert.equal(runtime.ready, false)
  assert.equal(
    calls.filter(([name]) => name === 'onDisconnected').length,
    1,
  )
})

test('forwards agent context options down to the frontend', async () => {
  // 底层靠 { refreshSession: false } 决定要不要重发 session.update。这一层
  // 若只转发第一个参数，调用方的意图会被静默丢弃 —— 不报错，测试也照样绿，
  // 只是整场会话的前缀缓存白白失效。
  const { runtime, calls } = harness({ connectMode: 'resolve' })
  await runtime.ensure()

  runtime.updateAgentContext({ memories: [] }, { refreshSession: false })

  const [, context, options] = calls.find(([name]) => name === 'updateAgentContext')
  assert.deepEqual(context, { memories: [] })
  assert.deepEqual(options, { refreshSession: false }, 'options 必须原样到底层')
})
