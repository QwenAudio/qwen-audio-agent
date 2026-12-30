import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { build } from 'vite'
import { startDesktopRendererServer } from '../../desktop/src/renderer-server.mjs'
import { GATEWAY_CLIENT_PROTOCOL_VERSION, GatewayClientProtocolEvent } from '../../shared/protocol/gateway-client-protocol.mjs'

const projectRoot = resolve(import.meta.dirname, '../..')
const webRoot = resolve(projectRoot, 'web')
const port = Number(process.env.QWEN_BROWSER_SMOKE_PORT || 4174)
const baseUrl = `http://127.0.0.1:${port}`

// Keep the browser test deterministic and offline: the page gets a local
// protocol double. Lifecycle cases use controlled media doubles; the real-audio
// case uses Chromium's fake microphone with native Web Audio and AudioWorklet.
const MOCK_BROWSER_APIS = String.raw`
(() => {
  const protocolVersion = ${JSON.stringify(GATEWAY_CLIENT_PROTOCOL_VERSION)}
  const desktop = new URLSearchParams(location.search).get('desktop') === 'orb'
  const videoCall = location.search.includes('video-call')
  const photoCapture = location.search.includes('photo-capture')
  const realAudio = photoCapture || location.search.includes('browser-smoke=real-audio') || videoCall
  const state = {
    inputMessages: [],
    taskCommands: [],
    mediaRequests: 0,
    cameraRequests: 0,
    cameraStops: 0,
    imageAppends: 0,
    imageClears: 0,
    visualStateEvents: 0,
    visualStates: [],
    presenceContexts: [],
    trackStops: 0,
    audioContexts: 0,
    audioCloses: 0,
    sourceConnects: 0,
    sourceDisconnects: 0,
    processorConnects: 0,
    processorDisconnects: 0,
    audioAppends: 0,
    nonSilentAudioAppends: 0,
    playbackStarts: 0,
    playbackStops: 0,
    playbackEvents: [],
    pendingSources: [],
    socketMessages: 0,
    socketConnections: 0,
    socketCloses: 0,
    sessionReadyEvents: 0,
    nextEvent: 1,
    processor: null,
    activeSocket: null,
    oldSocket: null,
  }

  const update = (name, value) => {
    state[name] = value
    document.documentElement.dataset[name] = String(value)
  }
  const increment = name => update(name, state[name] + 1)
  const eventListeners = target => {
    target.listeners = new Map()
    target.addEventListener = (name, listener) => {
      const listeners = target.listeners.get(name) || []
      listeners.push(listener)
      target.listeners.set(name, listeners)
    }
    target.removeEventListener = (name, listener) => {
      target.listeners.set(
        name,
        (target.listeners.get(name) || []).filter(item => item !== listener),
      )
    }
    target.emit = (name, value) => {
      for (const listener of target.listeners.get(name) || []) listener(value)
    }
    return target
  }

  const serverEvent = (socket, event) => {
    if (socket.readyState !== MockWebSocket.OPEN) return
    socket.emit('message', {
      data: JSON.stringify({
        event_id: 'mock-server-' + state.nextEvent++,
        ...event,
      }),
    })
  }

  class MockWebSocket {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3

    constructor(url) {
      this.url = url
      this.readyState = MockWebSocket.CONNECTING
      this.bufferedAmount = 0
      eventListeners(this)
      increment('socketConnections')
      this.id = state.socketConnections
      setTimeout(() => {
        if (this.readyState !== MockWebSocket.CONNECTING) return
        this.readyState = MockWebSocket.OPEN
        state.activeSocket = this
        this.emit('open')
      }, 0)
    }

    send(raw) {
      const message = JSON.parse(raw)
      state.socketMessages += 1
      document.documentElement.dataset.lastSocketMessage = message.type
      if (message.type === 'input.message') {
        if (location.search.includes('send-failure') && !this.failedInput) {
          this.failedInput = true
          throw new Error('controlled input send failure')
        }
        state.inputMessages.push(message)
      }
      if (['permission.respond', 'task.input.respond', 'task.cancel'].includes(message.type)) {
        state.taskCommands.push(message)
      }
      if (message.type === 'session.hello') {
        if (message.protocol?.min !== protocolVersion || message.protocol?.max !== protocolVersion) {
          throw new Error('Browser smoke received an unexpected Gateway protocol version')
        }
        setTimeout(() => {
          if (this.readyState !== MockWebSocket.OPEN) return
          increment('sessionReadyEvents')
          serverEvent(this, {
            type: 'session.ready',
            request_event_id: message.event_id,
            protocol_version: protocolVersion,
            session_id: 'browser-smoke',
            capabilities: ['session.heartbeat', 'client.events', ...(desktop ? ['client.tools', 'client.presence'] : []), ...(videoCall ? ['input.image_buffer'] : [])],
          })
          this.handshakeReady = true
          serverEvent(this, { type: 'session.ping', event_id: 'ping-' + this.id })
        }, 0)
        setTimeout(() => serverEvent(this, {
          type: 'voice.ready',
          inputSampleRate: 16_000,
          provider: 'browser-smoke',
        }), 0)
      }
      if (message.type === 'audio.append') {
        increment('audioAppends')
        if ([...atob(message.audio)].some(byte => byte.charCodeAt(0) !== 0)) {
          increment('nonSilentAudioAppends')
        }
        document.documentElement.dataset.audioSocket = String(this.id)
        if (this.replied) return
        this.replied = true
        setTimeout(() => {
          const responseId = location.search.includes('browser-smoke=reconnect')
            ? 'reused-response' : 'response-browser-smoke-' + this.id
          serverEvent(this, {
            type: 'response.started',
            responseId,
          })
          serverEvent(this, {
            type: 'audio.delta',
            audio: 'AAAAAA==',
            sampleRate: 24_000,
            responseId,
          })
          serverEvent(this, {
            type: 'audio.done',
            responseId,
          })
          serverEvent(this, { type: 'transcript.final', role: 'assistant',
            responseId, content: 'Reply from connection ' + this.id })
        }, 0)
      }
      if (message.type === ${JSON.stringify(GatewayClientProtocolEvent.INPUT_IMAGE_APPEND)}) increment('imageAppends')
      if (message.type === ${JSON.stringify(GatewayClientProtocolEvent.INPUT_IMAGE_CLEAR)}) increment('imageClears')
      if (message.type === 'client.event.publish' && message.name === 'media.visual_input.changed') {
        increment('visualStateEvents')
        const visualState = message.text.includes('已开启') ? 'active' : 'inactive'
        state.visualStates.push(visualState)
        document.documentElement.dataset.visualInputState = visualState
        if (message.delivery_hint !== 'context') throw new Error('Visual state must be context-only')
        serverEvent(this, { type: 'client.event.publish.result', request_event_id: message.event_id,
          accepted: true, name: message.name })
      }
      if (message.type === 'client.event.publish' && message.name === 'desktop.presence.changed') {
        if (message.delivery_hint !== 'context') throw new Error('Presence must not trigger a reply')
        state.presenceContexts.push(message.text)
        document.documentElement.dataset.presenceContext = message.text
        serverEvent(this, { type: 'client.event.publish.result', request_event_id: message.event_id,
          accepted: true, name: message.name })
      }
      if (message.type === 'playback.started') {
        document.documentElement.dataset.playbackResponse = message.responseId
      }
      if (message.type.startsWith('playback.')) {
        state.playbackEvents.push([message.type, message.responseId])
      }
      if (message.type === 'client.action.result') {
        document.documentElement.dataset.actionResult = message.status
      }
      if (message.type === 'client.presence.update') {
        document.documentElement.dataset.clientPresence = message.state
      }
      if (message.type === 'session.pong' && message.request_event_id === 'ping-' + this.id) {
        document.documentElement.dataset.negotiatedSocket = String(this.id)
      }
    }

    close() {
      if (this.readyState === MockWebSocket.CLOSED) return
      this.readyState = MockWebSocket.CLOSED
      increment('socketCloses')
      this.emit('close', { code: 1000 })
    }
  }

  class MockAudioWorkletNode {
    constructor() {
      const channel = new MessageChannel()
      this.port = channel.port1
      this.producer = channel.port2
      this.connected = false
    }

    input() {
      if (!this.connected) return
      const samples = Float32Array.from([0.1, 0.2, 0.3, 0.4]).buffer
      this.producer.postMessage({ type: 'samples', samples }, [samples])
    }

    connect() {
      if (this.connected) return
      this.connected = true
      increment('processorConnects')
      state.processor = this
      setTimeout(() => this.input(), 0)
    }

    disconnect() {
      this.connected = false
      this.producer.close()
      increment('processorDisconnects')
    }
  }

  class MockAudioContext {
    constructor() {
      increment('audioContexts')
      state.audioContext = this
      this.state = 'suspended'
      this.currentTime = 0
      this.sampleRate = 48_000
      this.destination = {}
      this.audioWorklet = { addModule: async () => {} }
    }

    resume() {
      this.state = 'running'
      return Promise.resolve()
    }

    close() {
      increment('audioCloses')
      this.state = 'closed'
      return Promise.resolve()
    }

    createMediaStreamSource() {
      return {
        connect() { increment('sourceConnects') },
        disconnect() { increment('sourceDisconnects') },
      }
    }

    createBuffer(_channels, length, sampleRate) {
      return {
        duration: length / sampleRate,
        copyToChannel() {},
      }
    }

    createBufferSource() {
      const source = {
        onended: null,
        connect() {},
        start() {
          increment('playbackStarts')
          if (location.search.includes('browser-smoke=reconnect')) {
            state.pendingSources.push(source)
          } else {
            setTimeout(() => source.onended?.(), 40)
          }
        },
        stop() {
          increment('playbackStops')
        },
      }
      return source
    }
  }

  let trackNumber = 0
  const mediaDevices = eventListeners({
    async getUserMedia() {
      increment('mediaRequests')
      if (location.search.includes('deny-microphone')) {
        const error = new Error('Permission denied')
        error.name = 'NotAllowedError'
        throw error
      }
      trackNumber += 1
      const track = eventListeners({
        muted: false,
        stop() { increment('trackStops') },
      })
      if (location.search.includes('browser-smoke=track-ended') && trackNumber === 1) {
        setTimeout(() => track.emit('ended'), 10)
      }
      return {
        getAudioTracks: () => [track],
        getTracks: () => [track],
      }
    },
  })

  if (realAudio) {
    const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    navigator.mediaDevices.getUserMedia = async constraints => {
      increment('mediaRequests')
      if (constraints.video) {
        increment('cameraRequests')
        if (location.search.includes('deny-camera') && state.cameraRequests === 1) {
          throw new DOMException('Camera permission denied', 'NotAllowedError')
        }
        if (location.search.includes('delay-camera')) {
          await new Promise(resolve => { state.releaseCamera = resolve })
        }
      }
      const media = await getUserMedia(constraints)
      if (constraints.video) state.cameraStream = media
      for (const track of media.getTracks()) {
        const stop = track.stop.bind(track)
        track.stop = () => {
          increment(track.kind === 'video' ? 'cameraStops' : 'trackStops')
          stop()
        }
      }
      return media
    }
  } else {
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: mediaDevices })
    window.AudioContext = MockAudioContext
    window.webkitAudioContext = MockAudioContext
    window.AudioWorkletNode = MockAudioWorkletNode
  }
  window.WebSocket = MockWebSocket
  if (desktop) {
    let lifecycle = 'active'
    let lifecycleReason = ''
    let surface = 'panel'
    let listener
    const emitLifecycle = (value, reason) => {
      lifecycle = value
      lifecycleReason = reason
      document.documentElement.dataset.desktopLifecycle = value
      listener?.({ state: value, reason })
    }
    window.qwenAudioAgentDesktop = {
      loadSurface: async () => ({ mode: surface }),
      setSurface: async mode => { surface = mode; return { mode } },
      setTaskCardCount() {},
      onLifecycle(callback) { listener = callback; return () => { listener = null } },
      loadLifecycle: async () => ({ state: lifecycle, reason: lifecycleReason }),
      enterHide: async options => {
        emitLifecycle('hidden', options?.explicit ? 'requested' : 'inactivity')
        surface = 'orb'
        return { state: lifecycle, reason: lifecycleReason }
      },
      wake: () => emitLifecycle('waking', 'shortcut'),
      lifecycleReady: () => { if (lifecycle === 'waking') emitLifecycle('active', 'ready') },
    }
  }
  window.browserSmoke = {
    inputMessages: () => [...state.inputMessages],
    taskCommands: () => [...state.taskCommands],
    playbackEvents: () => [...state.playbackEvents],
    endNextSource() { state.pendingSources.shift().onended() },
    deferPlaybackResume() {
      const context = state.audioContext
      const { promise, reject } = Promise.withResolvers()
      context.state = 'suspended'
      context.resume = () => promise
      return () => {
        delete context.resume
        context.state = 'running'
        reject(new Error('controlled late resume failure'))
      }
    },
    serverEvent(event) { serverEvent(state.activeSocket, event) },
    sleepTool() {
      document.documentElement.dataset.actionResult = ''
      serverEvent(state.activeSocket, { type: 'client.action.request',
        name: 'client.tool.enter_sleep', arguments: {} })
    },
    connection: () => ({ id: state.activeSocket?.id, ready: state.activeSocket?.handshakeReady }),
    disconnect() { state.oldSocket = state.activeSocket; state.oldSocket.close() },
    input() { state.processor?.input() },
    setBufferedAmount(bytes) { state.activeSocket.bufferedAmount = bytes },
    releaseCamera() { state.releaseCamera?.() },
    visualStates: () => [...state.visualStates],
    presenceContexts: () => [...state.presenceContexts],
    endCamera() { state.cameraStream?.getVideoTracks()[0].dispatchEvent(new Event('ended')) },
    restartRealtime() {
      serverEvent(state.activeSocket, { type: 'voice.connection', state: 'connecting' })
      setTimeout(() => serverEvent(state.activeSocket, { type: 'voice.ready', inputSampleRate: 16_000 }), 100)
    },
    stale() {
      // Deliberately bypass the mock transport guard to exercise the SDK's guard.
      state.oldSocket.emit('message', { data: JSON.stringify({
        type: 'transcript.final', event_id: 'stale-event', role: 'assistant',
        responseId: 'stale-response', content: 'STALE CONNECTION REPLY',
      }) })
    },
  }
})()
`

function startVite() {
  const vite = spawn(
    process.execPath,
    [resolve(projectRoot, 'node_modules/vite/bin/vite.js'), 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    { cwd: webRoot, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let output = ''
  vite.stdout.on('data', chunk => { output += chunk.toString() })
  vite.stderr.on('data', chunk => { output += chunk.toString() })
  return { vite, getOutput: () => output }
}

async function waitForServer(vite, getOutput) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (vite.exitCode !== null) {
      throw new Error(`Vite exited before startup: ${getOutput()}`)
    }
    try {
      const response = await fetch(baseUrl)
      if (response.ok) return
    } catch {
      // The dev server is still binding its port.
    }
    await delay(100)
  }
  throw new Error(`Timed out waiting for Vite: ${getOutput()}`)
}

async function waitForAttribute(page, name, predicate, timeoutMs = 5_000) {
  const html = page.locator('html')
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await html.getAttribute(name)
    if (predicate(value)) return value
    await delay(50)
  }
  throw new Error(`Timed out waiting for ${name}`)
}

async function preparePage(context, path, diagnostics, pageBaseUrl = `${baseUrl}/`) {
  const page = await context.newPage()
  page.on('pageerror', error => diagnostics.push({
    type: 'pageerror',
    message: error.stack || String(error),
  }))
  page.on('console', message => diagnostics.push({
    type: `console:${message.type()}`,
    message: message.text(),
  }))
  const videoProfile = path.includes('video-call') ? {
    id: 'test-omni', label: 'Test Omni', family: 'omni',
    modelCapabilities: { textInput: true, audioInput: true, imageInput: true, videoInput: true },
    transportCapabilities: { textInput: true, audioInput: true, imageBufferInput: !path.includes('no-video-transport') },
  } : null
  await page.route('**/api/health', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      ok: true,
      realtimeProvider: 'browser-smoke',
      realtimeLabel: 'Browser Smoke',
      ...(videoProfile ? { realtimeModel: videoProfile.id, realtimeModelProfile: videoProfile,
        realtimeModelCatalog: [videoProfile] } : {}),
      backend: { enabled: false, status: 'not_configured' },
    }),
  }))
  await page.addInitScript({ content: MOCK_BROWSER_APIS })
  await page.goto(new URL(path, pageBaseUrl).href, { waitUntil: 'domcontentloaded' })
  if (process.env.QWEN_BROWSER_SMOKE_INJECT_ERROR === '1') {
    await page.evaluate(() => { setTimeout(() => { throw new Error('smoke diagnostic probe') }, 0) })
  }
  return page
}

async function finishPage(page, diagnostics) {
  assert.deepEqual(diagnostics.filter(item => item.type === 'pageerror' || item.type === 'console:error'), [],
    'Browser reported an unexpected error')
  await page.close()
}

async function testHappyPath(context, diagnostics) {
  const page = await preparePage(context, '?browser-smoke=happy', diagnostics)
  const enable = page.getByRole('button', { name: '开启麦克风', exact: true })
  await enable.waitFor({ state: 'visible' })
  await enable.click()
  await page.getByRole('button', { name: '麦克风静音', exact: true })
    .waitFor({ state: 'visible' })
  await waitForAttribute(page, 'data-media-requests', value => value === '1')
  await waitForAttribute(page, 'data-audio-appends', value => Number(value) >= 1)
  await waitForAttribute(page, 'data-playback-starts', value => Number(value) >= 1)

  assert.equal(await page.locator('html').getAttribute('data-audio-contexts'), '1')
  assert.equal(await page.locator('html').getAttribute('data-track-stops') || '0', '0')

  await page.getByRole('button', { name: '麦克风静音', exact: true }).click()
  await page.getByRole('button', { name: '开启麦克风', exact: true })
    .waitFor({ state: 'visible' })
  await waitForAttribute(page, 'data-track-stops', value => value === '1')
  await waitForAttribute(page, 'data-source-disconnects', value => value === '1')
  await waitForAttribute(page, 'data-processor-disconnects', value => value === '1')
  await finishPage(page, diagnostics)
}

async function testBrowserLanguage(context, diagnostics) {
  const page = await preparePage(context, '?browser-smoke=language', diagnostics)
  await page.evaluate(() => {
    localStorage.setItem('qwen-audio-lang', 'zh-CN')
    Object.defineProperty(navigator, 'languages', { configurable: true, value: ['en-US'] })
    window.dispatchEvent(new Event('languagechange'))
  })
  await page.getByRole('button', { name: 'Enable microphone', exact: true }).waitFor()
  assert.equal(await page.locator('html').getAttribute('lang'), 'en')
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'languages', { configurable: true, value: ['zh-CN'] })
    window.dispatchEvent(new Event('languagechange'))
  })
  await page.getByRole('button', { name: '开启麦克风', exact: true }).waitFor()
  assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN')
  await page.evaluate(() => localStorage.removeItem('qwen-audio-lang'))
  await finishPage(page, diagnostics)
}

async function testLivePlaybackPolicy(context, diagnostics) {
  for (const desktop of [false, true]) {
    const page = await preparePage(context, desktop
      ? '?desktop=orb&surface=panel&lang=zh&autoHideSeconds=0'
      : '?browser-smoke=live-playout', diagnostics)
    if (!desktop) await page.getByRole('button', { name: '开启麦克风', exact: true }).click()
    await waitForAttribute(page, 'data-playback-starts', value => Number(value) >= 1)
    const observed = await page.evaluate(() => {
      const send = event => window.browserSmoke.serverEvent(event)
      const starts = () => Number(document.documentElement.dataset.playbackStarts || 0)
      const stops = () => Number(document.documentElement.dataset.playbackStops || 0)
      const audio = (responseId, seconds) => send({
        type: 'audio.delta', responseId, sampleRate: 24_000,
        audio: btoa('\0'.repeat(24_000 * 2 * seconds)),
      })
      send({ type: 'playback.clear', reason: 'test_reset' })
      const initialStarts = starts()
      const initialStops = stops()
      send({ type: 'voice.ready', inputSampleRate: 16_000,
        provider: 'openai', interruptionPlaysOut: true, pacedOutputAudio: true })
      audio('response-cleared', 0.2)
      send({ type: 'playback.clear', reason: 'input_suspended' })
      send({ type: 'turn.started', turnId: 'voice-live' })
      audio('response-live', 0.2)
      // A late completion must not flush the new reply's partial reserve.
      send({ type: 'audio.done', responseId: 'response-cleared' })
      const bufferedStarts = starts() - initialStarts
      send({ type: 'voice.state', state: 'listening', turnId: 'voice-live' })
      audio('response-live', 0.2)
      const liveStarts = starts() - initialStarts
      send({ type: 'voice.state', state: 'listening', turnId: 'voice-live' })
      send({ type: 'transcript.final', role: 'user', turnId: 'voice-live', content: '继续说' })
      const liveStops = stops() - initialStops
      audio('response-live', 0.2)
      const continuedStarts = starts() - initialStarts

      // Ordinary Realtime omits both flags; the same hook must not retain Live's policy.
      send({ type: 'voice.ready', inputSampleRate: 16_000, provider: 'dashscope' })
      send({ type: 'turn.started', turnId: 'voice-realtime' })
      const beforeRealtime = starts()
      audio('response-realtime', 0.05)
      const realtimeStarts = starts() - beforeRealtime
      send({ type: 'voice.state', state: 'listening', turnId: 'voice-realtime' })
      return { bufferedStarts, liveStarts, liveStops, continuedStarts, realtimeStarts,
        realtimeStops: stops() - initialStops }
    })
    assert.deepEqual(observed, {
      bufferedStarts: 0, liveStarts: 1, liveStops: 0, continuedStarts: 2,
      realtimeStarts: 1, realtimeStops: 3,
    }, `${desktop ? 'Desktop' : 'Web'} must preserve Live audio and restore Realtime interruption`)
    await finishPage(page, diagnostics)
  }
}

async function testInterruptedPlayback(context, diagnostics) {
  const page = await preparePage(context, '?browser-smoke=interrupt', diagnostics)
  await page.getByRole('button', { name: '开启麦克风', exact: true }).click()
  await waitForAttribute(page, 'data-playback-response', Boolean)
  await page.evaluate(() => window.browserSmoke.serverEvent({
    type: 'audio.delta', responseId: 'old', audio: 'AAAAAA==',
  }))
  await waitForAttribute(page, 'data-playback-response', value => value === 'old')
  await page.evaluate(() => window.browserSmoke.serverEvent({ type: 'voice.state', state: 'speaking' }))
  const starts = await page.locator('button.orb.speaking').evaluate(orb => {
    const send = window.browserSmoke.serverEvent
    const rejectResume = window.browserSmoke.deferPlaybackResume()
    send({ type: 'audio.delta', responseId: 'old', audio: 'AAAAAA==' })
    const before = Number(document.documentElement.dataset.playbackStarts)
    orb.click()
    // Restore the context now. The rejection handler runs after the next
    // reply has been scheduled, in the following microtask.
    rejectResume()
    // These were already in flight when the user clicked the orb.
    send({ type: 'audio.delta', responseId: 'old', audio: 'AAAAAA==' })
    send({ type: 'audio.done', responseId: 'old' })
    send({ type: 'playback.clear', reason: 'user_interruption' })
    send({ type: 'audio.delta', responseId: 'next', audio: 'AAAAAA==' })
    send({ type: 'audio.done', responseId: 'next' })
    return Number(document.documentElement.dataset.playbackStarts) - before
  })
  assert.equal(starts, 1, 'only the next reply should schedule audio after interruption')
  await waitForAttribute(page, 'data-playback-response', value => value === 'next')
  assert.deepEqual(await page.evaluate(() => window.browserSmoke.playbackEvents().filter(
    ([, id]) => id === 'old' || id === 'next',
  )), [
    ['playback.started', 'old'],
    ['playback.cancelled', 'old'],
    ['playback.started', 'next'],
    ['playback.ended', 'next'],
  ])
  await finishPage(page, diagnostics)
}

async function testTaskCardPresentationLifecycle(context, diagnostics) {
  for (const desktop of [false, true]) {
    const page = await preparePage(context, desktop
      ? '?desktop=orb&surface=panel&lang=zh&autoHideSeconds=0'
      : '?browser-smoke=task-card-lifecycle', diagnostics)
    if (!desktop) await page.getByRole('button', { name: '开启麦克风', exact: true }).click()
    await waitForAttribute(page, 'data-audio-appends', value => Number(value) >= 1)
    if (desktop) await page.locator('.desktop-panel-collapse').click()
    await page.clock.install()
    const cardSelector = desktop ? '.desktop-task-card' : '.agent-task'
    const cards = page.locator(cardSelector)
    const card = id => cards.filter({ hasText: `Smoke task ${id}` })
    const now = await page.evaluate(() => Date.now())
    const task = (id, extra = {}) => ({
      id, kind: 'work', status: 'completed', workState: 'completed',
      objective: `Smoke task ${id}`, result: `Smoke task ${id} finished`,
      createdAt: now - 10_000, startedAt: now - 5_000, completedAt: now,
      elapsedMs: 5_000, revision: 0, notificationStatus: 'none', artifacts: [],
      ...extra,
    })
    const send = async (type, value) => page.evaluate(event => {
      window.browserSmoke.serverEvent(event)
    }, { type, task: value })
    const artifact = task('artifact', {
      artifacts: [{ artifactId: 'preview', parts: [{ text: 'Keep this generated preview' }] }],
    })
    const pending = task('pending', { notificationStatus: 'pending' })
    const delivering = task('delivering', { notificationStatus: 'delivering' })
    for (const value of [task('native'), artifact, pending, delivering, task('resumed'), task('recompleted'), task('late-artifact')]) {
      await send('task.completed', value)
    }
    await card('native').waitFor({ state: 'visible' })
    assert.equal(await card('native').getAttribute('class'), desktop ? 'desktop-task-card completed' : 'agent-task completed')
    await page.clock.fastForward(2_000)
    assert.equal(await card('native').count(), 1, 'completed native status remains briefly visible')

    // A new execution must not be removed by the previous execution's timer,
    // even if the newer completed snapshot arrives without an interim update.
    await send('task.updated', task('resumed', {
      status: 'running', workState: 'working', completedAt: null, revision: 1,
    }))
    const secondCompletion = await page.evaluate(() => Date.now())
    await send('task.completed', task('recompleted', { revision: 1, completedAt: secondCompletion }))
    const lateArtifact = task('late-artifact', {
      artifacts: [{ artifactId: 'late-preview', parts: [{ text: 'A preview arrived after completion' }] }],
    })
    await send('task.updated', lateArtifact)
    await page.clock.fastForward(1_100)
    await card('native').waitFor({ state: 'detached' })
    assert.match(await card('resumed').getAttribute('class'), /\brunning\b/)
    assert.equal(await card('recompleted').count(), 1, 'old timer cannot remove a newer completed revision')
    assert.equal(await card('artifact').count(), 1, 'artifact results remain accessible')
    assert.equal(await card('late-artifact').count(), 1, 'a late artifact invalidates an already armed dismissal timer')
    assert.equal(await page.locator(`${cardSelector}.responding`).count(), 2,
      'pending and delivering Realtime cards must not expire with native tasks')
    await page.clock.fastForward(2_000)
    await card('recompleted').waitFor({ state: 'detached' })
    await send('task.completed', task('resumed', {
      revision: 1, completedAt: await page.evaluate(() => Date.now()),
    }))
    await card('resumed').waitFor({ state: 'visible' })
    await page.clock.fastForward(3_100)
    await card('resumed').waitFor({ state: 'detached' })

    // Recovering a connection should retire an already completed silent card,
    // not keep it indefinitely or reinterpret it as a playback receipt.
    const recovered = task('recovered', { completedAt: await page.evaluate(() => Date.now()) })
    await send('task.completed', recovered)
    await card('recovered').waitFor({ state: 'visible' })
    await page.evaluate(tasks => window.browserSmoke.serverEvent({
      type: 'session.recovered', messages: [], tasks,
    }), [recovered, artifact, lateArtifact, pending, delivering])
    await card('recovered').waitFor({ state: 'detached' })
    assert.equal(await card('artifact').count(), 1, 'recovery preserves outputs')
    assert.equal(await card('late-artifact').count(), 1, 'recovery preserves late outputs')
    assert.equal(await page.locator(`${cardSelector}.responding`).count(), 2,
      'recovery preserves pending Realtime delivery')
    await finishPage(page, diagnostics)
  }
}

async function testTaskControls(context, diagnostics) {
  for (const desktop of [false, true]) {
    const page = await preparePage(context, desktop
      ? '?desktop=orb&surface=panel&lang=zh&autoHideSeconds=0'
      : '?browser-smoke=task-controls', diagnostics)
    if (!desktop) await page.getByRole('button', { name: '开启麦克风', exact: true }).click()
    await waitForAttribute(page, 'data-audio-appends', value => Number(value) >= 1)
    if (desktop) {
      await page.setViewportSize({ width: 360, height: 320 })
      await page.locator('.desktop-panel-collapse').click()
    }
    const send = event => page.evaluate(value => window.browserSmoke.serverEvent(value), event)
    const commands = () => page.evaluate(() => window.browserSmoke.taskCommands())
    const now = Date.now()
    const task = {
      id: 'controls', kind: 'work', status: 'running', workState: 'auth_required',
      objective: '查找工作文件', createdAt: now, startedAt: now,
      authorization: { id: 'permission-controls', taskId: 'controls', status: 'pending',
        category: 'read', summary: '查看工作目录中的文件列表，包括文档与子目录，确认要读取的具体文件', patterns: [], createdAt: now, resolvedAt: null },
    }
    const card = page.locator('[data-task-id="controls"]')
    await send({ type: 'task.permission.requested', task })
    await card.getByText('等待你的确认', { exact: true }).waitFor()
    const allow = card.getByRole('button', { name: /^允许此任务：/ })
    const deny = card.getByRole('button', { name: /^拒绝：/ })
    const allowSession = card.getByRole('button', { name: /^允许本会话：/ })
    assert.equal(await allowSession.isVisible(), true, 'all authorization choices are directly visible')
    assert.equal(await card.getByRole('button', { name: '更多操作', exact: true }).count(), 0)
    if (desktop) {
      await card.evaluate(element => element.getAnimations().forEach(animation => animation.finish()))
      const bounds = await card.boundingBox()
      assert.equal(bounds.height, 54, 'compact actions retain native desktop card height')
      const titleBounds = await card.locator('strong').boundingBox()
      const buttonBoundsList = []
      for (const button of [allow, deny, allowSession]) {
        const buttonBounds = await button.boundingBox()
        assert.ok(buttonBounds.x >= bounds.x && buttonBounds.x + buttonBounds.width <= bounds.x + bounds.width)
        assert.ok(buttonBounds.y >= bounds.y && buttonBounds.y + buttonBounds.height <= bounds.y + bounds.height)
        assert.ok(titleBounds.x + titleBounds.width <= buttonBounds.x
          || titleBounds.x >= buttonBounds.x + buttonBounds.width
          || titleBounds.y + titleBounds.height <= buttonBounds.y
          || titleBounds.y >= buttonBounds.y + buttonBounds.height,
        'long summaries cannot overlap any authorization button')
        buttonBoundsList.push(buttonBounds)
      }
      for (let index = 1; index < buttonBoundsList.length; index++) {
        assert.ok(buttonBoundsList[index - 1].x + buttonBoundsList[index - 1].width <= buttonBoundsList[index].x,
          'all three permission buttons remain separate')
      }
      await mkdir(diagnosticsDirectory, { recursive: true })
      await page.screenshot({ path: join(diagnosticsDirectory, 'desktop-permission-card.png') })
    }
    assert.equal((await commands()).length, 0, 'showing a request never authorizes it')
    await allow.click()
    assert.equal(await allow.isDisabled(), true)
    assert.equal(await deny.isDisabled(), true)
    assert.equal(await allowSession.isDisabled(), true)
    let command = (await commands()).at(-1)
    assert.equal(command.type, 'permission.respond')
    assert.equal(command.permission_id, 'permission-controls')
    assert.equal(command.decision, 'task')
    await send({ type: 'error', request_event_id: command.event_id,
      error: { code: 'temporary_failure', message: '请重试' } })
    await card.getByRole('alert').waitFor()
    assert.equal(await deny.isEnabled(), true)
    await deny.click()
    command = (await commands()).at(-1)
    assert.equal(command.decision, 'reject')
    assert.equal((await commands()).length, 2, 'pending controls cannot submit duplicates')
    await send({ type: 'permission.respond.result', request_event_id: command.event_id, permission: { status: 'denied' } })
    await send({ type: 'task.permission.resolved', task: { ...task, workState: 'working', authorization: null } })
    await deny.waitFor({ state: 'detached' })

    for (const surface of desktop ? ['compact', 'panel'] : ['web']) {
      if (surface === 'panel') {
        const countBeforeExpand = (await commands()).length
        await page.locator('.desktop-orb-stage').hover()
        await page.getByRole('button', { name: '打开对话', exact: true }).click()
        await page.setViewportSize({ width: 440, height: 680 })
        assert.equal((await commands()).length, countBeforeExpand, 'opening conversation cannot cancel or authorize')
      }
      for (const [button, decision] of [[allow, 'task'], [deny, 'reject'], [allowSession, 'always']]) {
        const permissionId = `permission-${surface}-${decision}`
        await send({ type: 'task.permission.requested', task: {
          ...task, authorization: { ...task.authorization, id: permissionId },
        } })
        for (const choice of [allow, deny, allowSession]) await choice.waitFor({ state: 'visible' })
        if (surface === 'panel' && decision === 'task') {
          await page.evaluate(() => document.getAnimations()
            .filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime))
            .forEach(animation => animation.finish()))
          await page.screenshot({ path: join(diagnosticsDirectory, 'desktop-permission-panel.png') })
        }
        await button.click()
        command = (await commands()).at(-1)
        assert.equal(command.type, 'permission.respond')
        assert.equal(command.permission_id, permissionId)
        assert.equal(command.decision, decision, `${surface} must preserve the ${decision} authorization scope`)
        await send({ type: 'permission.respond.result', request_event_id: command.event_id,
          permission: { status: decision === 'reject' ? 'denied' : 'approved' } })
        await send({ type: 'task.permission.resolved', task: { ...task, workState: 'working', authorization: null } })
        await button.waitFor({ state: 'detached' })
      }
    }
    if (desktop) {
      await page.locator('.desktop-panel-collapse').click()
      await page.setViewportSize({ width: 360, height: 320 })
    }

    const input = { id: 'input-controls', taskId: task.id, status: 'pending', kind: 'input', mode: 'form',
      prompt: 'Answer Questions', createdAt: now, resolvedAt: null,
      schema: { type: 'object', required: ['q0'], properties: {
        q0: { type: 'string', title: '查看范围', oneOf: [
          { const: '当前目录', title: '当前目录' }, { const: '工作目录', title: '工作目录' },
        ] },
      } },
    }
    const waiting = { ...task, authorization: null, workState: 'input_required', inputRequest: input }
    await send({ type: 'task.input.requested', task: waiting })
    await card.getByText('等待你的回答', { exact: true }).waitFor()
    if (desktop) {
      await card.getByText('查看范围', { exact: true }).waitFor()
      await page.screenshot({ path: join(diagnosticsDirectory, 'desktop-input-card.png') })
      await card.getByRole('button', { name: '回答问题', exact: true }).click()
      await page.setViewportSize({ width: 440, height: 680 })
    }
    await card.locator('select[name="q0"]').waitFor()
    assert.equal(await card.getByRole('button', { name: '取消追问', exact: true }).getAttribute('title'),
      '取消当前追问；后台可能同时停止任务。')
    if (desktop) {
      await page.evaluate(() => document.getAnimations()
        .filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime))
        .forEach(animation => animation.finish()))
      await page.screenshot({ path: join(diagnosticsDirectory, 'desktop-input-form.png') })
    }
    assert.equal(await card.locator('select[name="q0"]').inputValue(), '', 'questions never preselect an answer')
    await card.locator('select[name="q0"]').selectOption('1')
    await card.getByRole('button', { name: '提交回答', exact: true }).click()
    command = (await commands()).at(-1)
    assert.equal(command.type, 'task.input.respond')
    assert.equal(command.input_request_id, input.id)
    assert.deepEqual(command.values, { q0: '工作目录' })
    assert.equal(await card.locator('select[name="q0"]').isDisabled(), true)
    await send({ type: 'task.input.respond.result', request_event_id: command.event_id, input: { status: 'answered' } })
    const resumed = { ...waiting, inputRequest: null, workState: 'working' }
    await send({ type: 'task.input.resolved', task: resumed })
    await card.locator('.task-input-request').waitFor({ state: 'detached' })
    assert.match(await card.getAttribute('class'), /\brunning\b/, 'answering does not complete a task')
    if (desktop) await page.locator('.desktop-panel-collapse').click()
    if (desktop) {
      const countBeforeExpand = (await commands()).length
      assert.equal(await card.getByRole('button', { name: '更多操作', exact: true }).count(), 0)
      await page.locator('.desktop-orb-stage').hover()
      await page.getByRole('button', { name: '打开对话', exact: true }).click()
      assert.equal((await commands()).length, countBeforeExpand, 'opening task controls is not cancellation')
    }
    await card.getByRole('button', { name: '取消任务', exact: true }).click()
    command = (await commands()).at(-1)
    assert.equal(command.type, 'task.cancel')
    assert.equal(command.task_id, task.id)
    await card.getByText('正在取消', { exact: true }).waitFor()
    const cancelled = { ...resumed, status: 'cancelled', workState: 'cancelled' }
    await send({ type: 'task.cancel.result', request_event_id: command.event_id, task: cancelled })
    await send({ type: 'task.cancelled', task: cancelled })
    await card.getByText('已取消', { exact: true }).waitFor()
    assert.equal(await card.getByRole('button').count(), 0)
    await send({ type: 'session.recovered', messages: [], tasks: [{
      ...waiting, id: 'recovered-input', inputRequest: { ...input, taskId: 'recovered-input' },
    }] })
    await page.locator('[data-task-id="recovered-input"]').getByText('等待你的回答', { exact: true }).waitFor()
    await finishPage(page, diagnostics)
  }
}

async function testEnglishTaskPermissionLayout(context, diagnostics) {
  const page = await preparePage(context, '?desktop=orb&surface=panel&lang=en&autoHideSeconds=0', diagnostics)
  await waitForAttribute(page, 'data-audio-appends', value => Number(value) >= 1)
  await page.setViewportSize({ width: 360, height: 320 })
  await page.locator('.desktop-panel-collapse').click()
  await page.evaluate(() => window.browserSmoke.serverEvent({ type: 'task.permission.requested', task: {
    id: 'english-permission', kind: 'work', status: 'running', workState: 'auth_required',
    objective: 'Find project documents', createdAt: Date.now(), startedAt: Date.now(),
    authorization: { id: 'permission-en', taskId: 'english-permission', status: 'pending',
      category: 'read', summary: 'Read the files and subdirectories in the selected project workspace',
      patterns: [], createdAt: Date.now(), resolvedAt: null },
  } }))
  const card = page.locator('[data-task-id="english-permission"]')
  await card.getByText('Waiting for your confirmation', { exact: true }).waitFor()
  await card.evaluate(element => element.getAnimations().forEach(animation => animation.finish()))
  const bounds = await card.boundingBox()
  assert.equal(bounds.height, 54)
  for (const name of [/^Allow task：/, /^Deny：/, /^Allow session：/]) {
    const button = card.getByRole('button', { name })
    assert.equal(await button.isVisible(), true)
    const rectangle = await button.boundingBox()
    assert.ok(rectangle.x >= bounds.x && rectangle.x + rectangle.width <= bounds.x + bounds.width)
    assert.ok(rectangle.y >= bounds.y && rectangle.y + rectangle.height <= bounds.y + bounds.height)
    assert.equal(await button.evaluate(element => element.scrollWidth <= element.clientWidth), true,
      'English authorization labels must fit without clipping')
  }
  await mkdir(diagnosticsDirectory, { recursive: true })
  await page.screenshot({ path: join(diagnosticsDirectory, 'desktop-permission-card-en.png') })
  assert.equal((await page.evaluate(() => window.browserSmoke.taskCommands())).length, 0)
  await finishPage(page, diagnostics)
}

async function testDesktopSleepWake(context, diagnostics) {
  const page = await preparePage(context, '?desktop=orb&surface=panel&lang=zh&autoHideSeconds=0', diagnostics)
  await page.locator('.messages').waitFor({ state: 'visible' })
  await waitForAttribute(page, 'data-audio-appends', value => Number(value) >= 1)
  const socket = await page.evaluate(() => browserSmoke.connection().id)
  await waitForAttribute(page, 'data-presence-context', value => value?.includes('不在休眠状态'))
  for (let cycle = 0; cycle < 2; cycle++) {
    await page.evaluate(() => browserSmoke.sleepTool())
    await waitForAttribute(page, 'data-action-result', value => value === 'completed')
    await waitForAttribute(page, 'data-client-presence', value => value === 'sleeping')
    await waitForAttribute(page, 'data-presence-context', value => value?.includes('已执行休眠请求'))
    await page.locator('.messages').waitFor({ state: 'detached' })
    await waitForAttribute(page, 'data-track-stops', value => Number(value) >= cycle + 1)
    // Wake without another voice.ready/connected: the Realtime session is retained.
    await page.evaluate(() => qwenAudioAgentDesktop.wake())
    await waitForAttribute(page, 'data-desktop-lifecycle', value => value === 'active')
    await waitForAttribute(page, 'data-client-presence', value => value === 'active')
    await waitForAttribute(page, 'data-presence-context', value => value?.includes('不在休眠状态'))
    await waitForAttribute(page, 'data-media-requests', value => Number(value) >= cycle + 2)
    assert.equal(await page.evaluate(() => browserSmoke.connection().id), socket)
    // Orb controls are exposed on hover; invoke the control independently of
    // the pet's animated hit target so this tests lifecycle, not pointer layout.
    await page.getByTitle('打开对话', { exact: true }).evaluate(button => button.click())
    await page.locator('.messages').waitFor({ state: 'visible' })
  }
  const states = await page.evaluate(() => browserSmoke.presenceContexts())
  assert.deepEqual(states.map(text => text.includes('不在休眠状态') ? 'active' : 'hidden'),
    ['active', 'hidden', 'active', 'hidden', 'active'],
    'each real transition updates model context once; waking -> active must not duplicate it')
  await finishPage(page, diagnostics)
}

async function testDesktopAutoSleep(context, diagnostics) {
  const page = await preparePage(context, '?desktop=orb&surface=panel&lang=zh&autoHideSeconds=60', diagnostics)
  await page.locator('.messages').waitFor({ state: 'visible' })
  await waitForAttribute(page, 'data-audio-appends', value => Number(value) >= 1)
  await page.clock.install()
  await page.clock.fastForward(61_000)
  assert.equal(await page.locator('html').getAttribute('data-client-presence'), 'active',
    'an open panel must not auto-hide')
  await page.locator('.desktop-panel-collapse').click()
  await page.locator('.messages').waitFor({ state: 'detached' })
  await page.clock.fastForward(61_000)
  await waitForAttribute(page, 'data-client-presence', value => value === 'sleeping')
  await waitForAttribute(page, 'data-presence-context', value => value?.includes('因空闲超时'))
  await page.evaluate(() => qwenAudioAgentDesktop.wake())
  await waitForAttribute(page, 'data-desktop-lifecycle', value => value === 'active')
  await waitForAttribute(page, 'data-presence-context', value => value?.includes('不在休眠状态'))
  const states = await page.evaluate(() => browserSmoke.presenceContexts())
  assert.equal(states.length, 3, 'initial state, automatic sleep and wake each publish once')
  assert.match(states[1], /自动进入休眠/)
  await finishPage(page, diagnostics)
}

async function testReconnectInterruptsPlayback(context, diagnostics) {
  const page = await preparePage(context, '?browser-smoke=reconnect', diagnostics)
  await page.getByRole('button', { name: '开启麦克风', exact: true }).click()
  await page.getByRole('button', { name: '麦克风静音', exact: true })
    .waitFor({ state: 'visible' })
  await waitForAttribute(page, 'data-media-requests', value => value === '1')
  await waitForAttribute(page, 'data-playback-starts', value => Number(value) >= 1)
  const first = await page.evaluate(() => window.browserSmoke.connection())
  assert.equal(first.ready, true)
  const previousStarts = Number(await page.locator('html').getAttribute('data-playback-starts'))
  await page.evaluate(() => window.browserSmoke.disconnect())
  await waitForAttribute(page, 'data-playback-stops', value => Number(value) >= 1)
  await page.waitForFunction(id => {
    const connection = window.browserSmoke.connection()
    return connection.ready && connection.id !== id
  }, first.id)
  const second = await page.evaluate(() => window.browserSmoke.connection())
  await waitForAttribute(page, 'data-negotiated-socket', value => value === String(second.id))
  await page.evaluate(() => { window.browserSmoke.stale(); window.browserSmoke.input() })
  await waitForAttribute(page, 'data-audio-socket', value => value === String(second.id))
  await waitForAttribute(page, 'data-playback-starts', value => Number(value) === previousStarts + 1)
  // The reconnected Gateway may reuse a response ID. Ending the stopped
  // source must not acknowledge the new source before it actually plays.
  await page.evaluate(() => window.browserSmoke.endNextSource())
  assert.deepEqual(await page.evaluate(() => window.browserSmoke.playbackEvents()), [])
  await page.evaluate(() => window.browserSmoke.endNextSource())
  assert.deepEqual(await page.evaluate(() => window.browserSmoke.playbackEvents()), [
    ['playback.started', 'reused-response'],
    ['playback.ended', 'reused-response'],
  ])
  await page.getByText('Reply from connection ' + second.id, { exact: true }).waitFor()
  assert.equal(await page.getByText('STALE CONNECTION REPLY', { exact: true }).count(), 0)

  assert.equal(await page.locator('html').getAttribute('data-media-requests'), '1')
  assert.equal(await page.locator('html').getAttribute('data-processor-connects'), '1')
  assert.ok(Number(await page.locator('html').getAttribute('data-socket-connections')) >= 2)
  assert.equal(await page.locator('html').getAttribute('data-track-stops') || '0', '0')

  await page.getByRole('button', { name: '麦克风静音', exact: true }).click()
  await waitForAttribute(page, 'data-track-stops', value => value === '1')
  await finishPage(page, diagnostics)
}

async function testEndedTrackIsReacquired(context, diagnostics) {
  const page = await preparePage(context, '?browser-smoke=track-ended', diagnostics)
  await page.getByRole('button', { name: '开启麦克风', exact: true }).click()
  await page.getByRole('button', { name: '麦克风静音', exact: true })
    .waitFor({ state: 'visible' })
  await waitForAttribute(page, 'data-media-requests', value => Number(value) >= 2)
  await waitForAttribute(page, 'data-track-stops', value => Number(value) >= 1)
  await waitForAttribute(page, 'data-processor-connects', value => Number(value) >= 2)

  assert.equal(await page.locator('html').getAttribute('data-media-requests'), '2')
  await finishPage(page, diagnostics)
}

async function testPermissionDenied(context, diagnostics) {
  const page = await preparePage(context, '?browser-smoke=deny-microphone', diagnostics)
  await page.getByRole('button', { name: '开启麦克风', exact: true }).click()
  await page.getByText('麦克风权限未开启，请在系统设置中允许后重试', { exact: true })
    .waitFor({ state: 'visible' })
  assert.equal(await page.locator('html').getAttribute('data-media-requests'), '1')
  assert.equal(await page.locator('html').getAttribute('data-track-stops') || '0', '0')
  await finishPage(page, diagnostics)
}

async function testNativeAudioWorklet(context, diagnostics, pageBaseUrl) {
  const page = await preparePage(context, '?browser-smoke=real-audio', diagnostics, pageBaseUrl)
  await page.getByRole('button', { name: '开启麦克风', exact: true }).click()
  await page.getByRole('button', { name: '麦克风静音', exact: true })
    .waitFor({ state: 'visible' })
  // Native capture, processor module loading, MessagePort delivery, resampling,
  // and Gateway serialization must all work in the production bundle.
  await waitForAttribute(page, 'data-non-silent-audio-appends', value => Number(value) > 0)
  await page.evaluate(() => window.browserSmoke.setBufferedAmount(128 * 1024))
  await delay(100)
  const paused = await page.locator('html').getAttribute('data-audio-appends')
  await delay(150)
  assert.equal(await page.locator('html').getAttribute('data-audio-appends'), paused,
    'Capture must respect socket backpressure')
  await page.evaluate(() => window.browserSmoke.setBufferedAmount(0))
  await waitForAttribute(page, 'data-audio-appends', value => Number(value) > Number(paused))
  await page.getByRole('button', { name: '麦克风静音', exact: true }).click()
  await waitForAttribute(page, 'data-track-stops', value => value === '1')
  const stopped = await page.locator('html').getAttribute('data-audio-appends')
  await delay(150)
  assert.equal(await page.locator('html').getAttribute('data-audio-appends'), stopped,
    'Muted capture must not forward queued worklet samples')
  await finishPage(page, diagnostics)
}

async function testDesktopAudioWorklet(context, diagnostics) {
  const renderer = await startDesktopRendererServer({
    webRoot: resolve(webRoot, 'dist'),
    target: baseUrl,
  })
  try {
    const response = await fetch(renderer.baseUrl)
    assert.equal(response.status, 200)
    const scriptPolicy = response.headers.get('content-security-policy')
      ?.split(';').map(directive => directive.trim())
      .find(directive => directive.startsWith('script-src '))
    assert.equal(scriptPolicy, "script-src 'self'",
      'Desktop audio capture must work without relaxing the script policy')
    await testNativeAudioWorklet(context, diagnostics, renderer.baseUrl)
  } finally {
    await renderer.close()
  }
}

async function testVideoCall(context, diagnostics) {
  const page = await preparePage(context, '?browser-smoke=video-call', diagnostics)
  await page.setViewportSize({ width: 1280, height: 900 })
  const html = page.locator('html')
  await page.getByRole('button', { name: '开启麦克风', exact: true }).waitFor()
  await page.getByRole('button', { name: '开启视频', exact: true }).waitFor()
  await waitForAttribute(page, 'data-visual-input-state', value => value === 'inactive')
  assert.equal(await html.getAttribute('data-camera-requests'), null, 'No camera capture before a click')
  assert.equal(await page.locator('.composer-camera').count(), 0)
  await page.getByRole('button', { name: '开启视频', exact: true }).click()
  await page.getByRole('region', { name: '视频通话', exact: true }).waitFor()
  await waitForAttribute(page, 'data-image-appends', v => Number(v) > 0)
  await waitForAttribute(page, 'data-visual-input-state', value => value === 'active')
  assert.equal(await html.getAttribute('data-audio-appends'), null, 'Video must not start the microphone')
  assert.equal(await html.getAttribute('data-media-requests'), '1', 'Video requests only camera permission')
  await page.getByRole('button', { name: '开启麦克风', exact: true }).click()
  await waitForAttribute(page, 'data-non-silent-audio-appends', v => Number(v) > 0)
  await page.getByRole('button', { name: '关闭摄像头', exact: true }).click()
  await waitForAttribute(page, 'data-camera-stops', v => Number(v) === 1)
  await waitForAttribute(page, 'data-image-clears', v => Number(v) >= 1)
  await waitForAttribute(page, 'data-visual-input-state', value => value === 'inactive')
  const paused = Number(await html.getAttribute('data-image-appends'))
  const audio = Number(await html.getAttribute('data-audio-appends'))
  await delay(1200)
  assert.equal(Number(await html.getAttribute('data-image-appends')), paused)
  assert.ok(Number(await html.getAttribute('data-audio-appends')) > audio, 'Camera off must keep voice live')
  await page.getByRole('button', { name: '开启摄像头', exact: true }).click()
  await waitForAttribute(page, 'data-image-appends', v => Number(v) > paused)
  await waitForAttribute(page, 'data-visual-input-state', value => value === 'active')
  const stateEvents = Number(await html.getAttribute('data-visual-state-events'))
  assert.equal(await html.getAttribute('data-camera-requests'), '2')
  await page.getByRole('button', { name: '麦克风静音', exact: true }).click()
  await waitForAttribute(page, 'data-track-stops', v => Number(v) === 1)
  const muted = Number(await html.getAttribute('data-image-appends'))
  await waitForAttribute(page, 'data-image-appends', v => Number(v) > muted)
  assert.equal(Number(await html.getAttribute('data-visual-state-events')), stateEvents,
    'Frames, renders and microphone mute must not republish unchanged visual state')
  await page.getByRole('button', { name: '开启麦克风', exact: true }).click()
  // A responsive-layout switch and a reconnect must not reacquire the camera.
  await page.setViewportSize({ width: 1600, height: 1000 })
  await page.locator('.camera-stream-docked video').waitFor()
  const beforeResize = Number(await html.getAttribute('data-image-appends'))
  await waitForAttribute(page, 'data-image-appends', v => Number(v) > beforeResize)
  await page.evaluate(() => window.browserSmoke.disconnect())
  await waitForAttribute(page, 'data-session-ready-events', v => Number(v) >= 2)
  const reconnected = Number(await html.getAttribute('data-image-appends'))
  await waitForAttribute(page, 'data-image-appends', v => Number(v) > reconnected)
  await waitForAttribute(page, 'data-visual-input-state', value => value === 'active')
  assert.equal(await html.getAttribute('data-camera-requests'), '2')
  await page.getByRole('button', { name: '关闭视频', exact: true }).click()
  await page.getByRole('region', { name: '视频通话', exact: true }).waitFor({ state: 'detached' })
  await waitForAttribute(page, 'data-camera-stops', v => Number(v) === 2)
  await waitForAttribute(page, 'data-visual-input-state', value => value === 'inactive')
  await page.getByRole('button', { name: '开启视频', exact: true }).waitFor()
  assert.equal(await html.getAttribute('data-track-stops'), '1', 'Closing video must not mute the microphone')
  const stopped = Number(await html.getAttribute('data-image-appends'))
  await delay(1200)
  assert.equal(Number(await html.getAttribute('data-image-appends')), stopped)
  const beforeRestart = Number(await html.getAttribute('data-visual-state-events'))
  await page.evaluate(() => window.browserSmoke.restartRealtime())
  await waitForAttribute(page, 'data-visual-state-events', value => Number(value) > beforeRestart)
  assert.equal(await html.getAttribute('data-visual-input-state'), 'inactive',
    'Rebuilding Realtime must restore inactive state even after the preview unmounts')
  await finishPage(page, diagnostics)
}

async function testCameraPermission(context, diagnostics) {
  const page = await preparePage(context, '?browser-smoke=video-call-deny-camera', diagnostics)
  await page.getByRole('button', { name: '开启麦克风', exact: true }).click()
  await page.getByRole('button', { name: '开启视频', exact: true }).click()
  await page.getByRole('alert').filter({ hasText: '无法打开相机' }).waitFor()
  await waitForAttribute(page, 'data-audio-appends', v => Number(v) > 0)
  assert.equal(await page.locator('html').getAttribute('data-image-appends'), null)
  await page.getByRole('button', { name: '开启摄像头', exact: true }).click()
  await waitForAttribute(page, 'data-image-appends', v => Number(v) > 0)
  await waitForAttribute(page, 'data-visual-input-state', value => value === 'active')
  await page.evaluate(() => window.browserSmoke.endCamera())
  await waitForAttribute(page, 'data-visual-input-state', value => value === 'inactive')
  await waitForAttribute(page, 'data-camera-stops', value => Number(value) === 1)
  await finishPage(page, diagnostics)

  const pending = await preparePage(context, '?browser-smoke=video-call-delay-camera', diagnostics)
  await pending.getByRole('button', { name: '开启视频', exact: true }).click()
  await waitForAttribute(pending, 'data-camera-requests', v => v === '1')
  await pending.getByRole('button', { name: '关闭视频，保留语音', exact: true }).click()
  await pending.evaluate(() => window.browserSmoke.releaseCamera())
  await waitForAttribute(pending, 'data-camera-stops', v => v === '1')
  assert.equal(await pending.locator('html').getAttribute('data-image-appends'), null,
    'A late permission grant must not reopen video capture')
  assert.ok((await pending.evaluate(() => window.browserSmoke.visualStates())).every(state => state === 'inactive'))
  await finishPage(pending, diagnostics)

  const unsupported = await preparePage(context, '?browser-smoke=video-call-no-video-transport', diagnostics)
  await unsupported.getByRole('button', { name: '开启麦克风', exact: true }).waitFor()
  assert.equal(await unsupported.getByRole('button', { name: '开启视频', exact: true }).count(), 0)
  await finishPage(unsupported, diagnostics)
}

async function testComposerIme(context, diagnostics) {
  const page = await preparePage(context, '?browser-smoke=composer-ime', diagnostics)
  await waitForAttribute(page, 'data-negotiated-socket', value => Number(value) > 0)
  const composer = page.locator('.multimodal-composer')
  const input = composer.locator('textarea')
  await input.fill('你好')
  for (const keyboard of [{ isComposing: true, keyCode: 13 }, { isComposing: false, keyCode: 229 }]) {
    await input.evaluate((element, keyboard) => {
      element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...keyboard }))
    }, keyboard)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await input.inputValue(), '你好', 'IME confirmation must retain the draft')
    assert.deepEqual(await page.evaluate(() => window.browserSmoke.inputMessages()), [])
  }
  await input.press('Shift+Enter')
  assert.equal(await input.inputValue(), '你好\n')
  assert.deepEqual(await page.evaluate(() => window.browserSmoke.inputMessages()), [])
  await input.press('Enter')
  await page.waitForFunction(() => document.querySelector('.multimodal-composer textarea').value === '')
  assert.equal((await page.evaluate(() => window.browserSmoke.inputMessages())).length, 1)
  await input.fill('按钮发送')
  await composer.getByRole('button', { name: '发送', exact: true }).click()
  const messages = await page.evaluate(() => window.browserSmoke.inputMessages())
  assert.equal(messages.length, 2)
  assert.equal(messages[0].parts[0].text, '你好')
  assert.equal(messages[1].parts[0].text, '按钮发送')
  await finishPage(page, diagnostics)
}

async function testComposerSendFailure(context, diagnostics) {
  const page = await preparePage(context, '?browser-smoke=send-failure', diagnostics)
  await waitForAttribute(page, 'data-negotiated-socket', value => Number(value) > 0)
  const composer = page.locator('.multimodal-composer')
  const input = composer.locator('textarea')
  await input.fill('keep this draft')
  await composer.locator('input[type=file]').setInputFiles({
    name: 'draft.txt', mimeType: 'text/plain', buffer: Buffer.from('keep this attachment'),
  })
  await composer.locator('.composer-attachment').waitFor()
  await composer.getByRole('button', { name: '发送', exact: true }).click()
  await composer.getByRole('alert').waitFor({ timeout: 5_000 })
  assert.equal(await input.inputValue(), 'keep this draft')
  assert.equal(await composer.locator('.composer-attachment').count(), 1)
  assert.deepEqual(await page.evaluate(() => window.browserSmoke.inputMessages()), [])

  await composer.getByRole('button', { name: '发送', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.multimodal-composer textarea').value === '')
  assert.equal(await composer.locator('.composer-attachment').count(), 0)
  assert.equal(await composer.getByRole('alert').count(), 0)
  const messages = await page.evaluate(() => window.browserSmoke.inputMessages())
  assert.equal(messages.length, 1, 'Retry must send the retained draft exactly once')
  assert.ok(messages[0].parts.some(part => part.type === 'text' && part.text.includes('keep this draft')))
  const file = messages[0].parts.find(part => part.type === 'file')
  assert.equal(file.filename, 'draft.txt')
  assert.equal(Buffer.from(file.url.split(',')[1], 'base64').toString(), 'keep this attachment')
  await finishPage(page, diagnostics)
}

async function testComposerAttachments(context, diagnostics) {
  const page = await preparePage(context, '?browser-smoke=composer-attachments', diagnostics)
  await waitForAttribute(page, 'data-negotiated-socket', value => Number(value) > 0)
  await page.evaluate(() => {
    const NativeFileReader = window.FileReader
    const pending = new Map()
    window.composerInputs = []
    const send = WebSocket.prototype.send
    WebSocket.prototype.send = function(raw) {
      const event = JSON.parse(raw)
      if (event.type === 'input.message') {
        window.composerInputs.push(event)
      }
      return send.call(this, raw)
    }
    window.FileReader = class {
      readAsDataURL(file) { pending.set(file.name, { file, reader: this }) }
    }
    window.composerReads = {
      async complete(name) {
        const { file, reader } = pending.get(name)
        pending.delete(name)
        await new Promise((resolve, reject) => {
          const native = new NativeFileReader()
          native.onerror = reject
          native.onload = () => { reader.result = native.result; reader.onload(); resolve() }
          native.readAsDataURL(file)
        })
      },
      fail(name) {
        const { reader } = pending.get(name)
        pending.delete(name)
        reader.error = new Error('stale attachment read failed')
        reader.onerror()
      },
    }
  })
  const picker = page.locator('.multimodal-composer input[type=file]')
  const attachments = page.locator('.composer-attachment')
  const add = (name, mimeType = 'text/plain') => picker.setInputFiles({
    name,
    mimeType,
    buffer: mimeType === 'image/png'
      ? Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jhT8AAAAASUVORK5CYII=', 'base64')
      : Buffer.from(name),
  })
  const complete = name => page.evaluate(name => window.composerReads.complete(name), name)
  const names = () => attachments.locator(':scope > span').allTextContents()
  const waitForCount = count => page.waitForFunction(count => (
    document.querySelectorAll('.composer-attachment').length === count
  ), count, { timeout: 5_000 })

  // Finish two independent picker operations in reverse order.
  await add('first.png', 'image/png')
  await add('second.png', 'image/png')
  await complete('second.png')
  await waitForCount(1)
  await complete('first.png')
  await waitForCount(2)
  assert.deepEqual(await names(), ['[Image 1]', '[Image 2]'])
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await waitForCount(0)
  assert.deepEqual(await page.evaluate(() => window.composerInputs.at(-1).parts
    .filter(part => part.type === 'file').map(part => part.filename)), ['second.png', 'first.png'])
  assert.deepEqual(await page.evaluate(() => window.composerInputs.at(-1).parts
    .filter(part => part.type === 'file').map(part => part.source.text.value)), ['[Image 1]', '[Image 2]'])

  // A completed read must append to the live draft after a removal.
  await add('removed.txt')
  await complete('removed.txt')
  await waitForCount(1)
  await add('kept.txt')
  await page.getByRole('button', { name: '移除附件', exact: true }).click()
  await waitForCount(0)
  await complete('kept.txt')
  await waitForCount(1)
  assert.deepEqual(await names(), ['@kept.txt'])

  // Neither a late success nor a late failure may affect a submitted draft.
  await add('late.txt')
  await add('late-error.txt')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await waitForCount(0)
  await page.locator('.multimodal-composer textarea').fill('new draft')
  await add('new.txt')
  await complete('new.txt')
  await waitForCount(1)
  await complete('late.txt')
  await page.evaluate(() => window.composerReads.fail('late-error.txt'))
  // Wait through a paint so asynchronous React updates have been committed.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.deepEqual(await names(), ['@new.txt'])
  assert.equal(await page.locator('.multimodal-composer textarea').inputValue(), 'new draft')
  assert.equal(await page.locator('.multimodal-composer [role=alert]').count(), 0)

  await page.getByRole('button', { name: '发送', exact: true }).click()
  await waitForCount(0)
  assert.deepEqual(await page.evaluate(() => window.composerInputs.at(-1).parts
    .filter(part => part.type === 'file').map(part => part.filename)), ['new.txt'])
  await finishPage(page, diagnostics)
}

async function testPhotoCapture(context, diagnostics) {
  const page = await preparePage(context, '?browser-smoke=photo-capture', diagnostics)
  await waitForAttribute(page, 'data-negotiated-socket', value => Number(value) > 0)
  const composer = page.locator('.multimodal-composer')
  const photos = page.locator('.composer-attachment')
  assert.equal(await page.locator('html').getAttribute('data-camera-requests'), null)
  await composer.getByRole('button', { name: '拍照', exact: true }).click()
  let dialog = page.getByRole('dialog', { name: '拍照', exact: true })
  await dialog.getByRole('button', { name: '拍摄照片', exact: true }).click()
  await dialog.getByRole('img', { name: '照片预览', exact: true }).waitFor()
  const screenshotDirectory = resolve(projectRoot, 'output/playwright/photo-capture')
  await mkdir(screenshotDirectory, { recursive: true })
  await page.screenshot({ path: join(screenshotDirectory, 'desktop.png') })
  await page.setViewportSize({ width: 375, height: 812 })
  const bounds = await dialog.boundingBox()
  assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 375, 'Photo review must fit a narrow viewport')
  await page.screenshot({ path: join(screenshotDirectory, 'mobile.png') })
  await page.setViewportSize({ width: 1280, height: 720 })
  assert.deepEqual(await page.evaluate(() => window.browserSmoke.inputMessages()), [])
  await dialog.getByRole('button', { name: '重拍', exact: true }).click()
  await dialog.getByRole('button', { name: '拍摄照片', exact: true }).click()
  await dialog.getByRole('button', { name: '加入草稿', exact: true }).click()
  await photos.waitFor()
  await waitForAttribute(page, 'data-camera-stops', value => Number(value) === 1)
  assert.equal(await page.getByRole('dialog').count(), 0)
  assert.deepEqual(await page.evaluate(() => window.browserSmoke.inputMessages()), [])
  assert.equal(await page.locator('html').getAttribute('data-image-appends'), null)
  assert.equal(await page.locator('html').getAttribute('data-audio-appends'), null)
  await composer.getByRole('button', { name: '移除附件', exact: true }).click()
  assert.equal(await photos.count(), 0)

  await composer.getByRole('button', { name: '拍照', exact: true }).click()
  dialog = page.getByRole('dialog', { name: '拍照', exact: true })
  await dialog.getByRole('button', { name: '拍摄照片', exact: true }).click()
  await dialog.getByRole('button', { name: '加入草稿', exact: true }).click()
  await photos.waitFor()
  await composer.getByRole('button', { name: '发送', exact: true }).click()
  await page.waitForFunction(() => document.querySelectorAll('.composer-attachment').length === 0)
  const messages = await page.evaluate(() => window.browserSmoke.inputMessages())
  assert.equal(messages.length, 1)
  const file = messages[0].parts.find(part => part.type === 'file')
  assert.equal(file.mime, 'image/jpeg')
  assert.match(file.filename, /^photo-.*\.jpg$/)
  const jpeg = Buffer.from(file.url.split(',')[1], 'base64')
  assert.ok(jpeg.length <= 190 * 1024)
  assert.equal(jpeg.readUInt16BE(0), 0xffd8)
  await composer.getByRole('button', { name: '拍照', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click()
  await waitForAttribute(page, 'data-camera-stops', value => Number(value) === 3)
  assert.equal(await photos.count(), 0)
  await finishPage(page, diagnostics)

  const denied = await preparePage(context, '?browser-smoke=photo-capture-deny-camera', diagnostics)
  await denied.locator('.multimodal-composer').getByRole('button', { name: '拍照', exact: true }).click()
  await denied.getByRole('dialog').getByRole('alert').waitFor()
  assert.equal(await denied.getByRole('dialog').getByRole('button', { name: '拍摄照片', exact: true }).isEnabled(), false)
  await denied.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click()
  assert.deepEqual(await denied.evaluate(() => window.browserSmoke.inputMessages()), [])
  await finishPage(denied, diagnostics)

  const pending = await preparePage(context, '?browser-smoke=photo-capture-delay-camera', diagnostics)
  await pending.locator('.multimodal-composer').getByRole('button', { name: '拍照', exact: true }).click()
  await waitForAttribute(pending, 'data-camera-requests', value => value === '1')
  await pending.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click()
  await pending.evaluate(() => window.browserSmoke.releaseCamera())
  await waitForAttribute(pending, 'data-camera-stops', value => value === '1')
  assert.equal(await pending.getByRole('dialog').count(), 0)
  assert.equal(await pending.locator('.composer-attachment').count(), 0)
  await finishPage(pending, diagnostics)
}

let server
let browser
let context
let tracingActive = false
const diagnostics = []
const diagnosticsDirectory = resolve(projectRoot, 'output/playwright/browser-webui-smoke', String(Date.now()))
try {
  await build({ root: webRoot, logLevel: 'warn' })
  server = startVite()
  await waitForServer(server.vite, server.getOutput)
  browser = await chromium.launch({ headless: true, args: [
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
  ] })
  context = await browser.newContext({ locale: 'zh-CN' })
  await context.tracing.start({ screenshots: true, snapshots: true, sources: true })
  tracingActive = true
  await testPhotoCapture(context, diagnostics)
  await testComposerIme(context, diagnostics)
  await testComposerSendFailure(context, diagnostics)
  await testComposerAttachments(context, diagnostics)
  await testHappyPath(context, diagnostics)
  await testLivePlaybackPolicy(context, diagnostics)
  await testInterruptedPlayback(context, diagnostics)
  await testTaskCardPresentationLifecycle(context, diagnostics)
  await testTaskControls(context, diagnostics)
  await testEnglishTaskPermissionLayout(context, diagnostics)
  await testBrowserLanguage(context, diagnostics)
  await testReconnectInterruptsPlayback(context, diagnostics)
  await testEndedTrackIsReacquired(context, diagnostics)
  await testPermissionDenied(context, diagnostics)
  await testNativeAudioWorklet(context, diagnostics)
  await testDesktopAudioWorklet(context, diagnostics)
  await testDesktopSleepWake(context, diagnostics)
  await testDesktopAutoSleep(context, diagnostics)
  await testVideoCall(context, diagnostics)
  await testCameraPermission(context, diagnostics)
  await context.tracing.stop()
  tracingActive = false
  await context.close()
  context = null
  console.log('Browser WebUI smoke passed: one-shot photo capture, testComposerIme, testComposerSendFailure, composer attachment races, voice lifecycle, Live/Realtime playback policy, native task-card lifecycle, desktop/Web permission and input controls, native AudioWorklet capture, desktop CSP, sleep/wake cycles, video-call entry, camera toggle, reconnect, responsive dock and permission recovery.')
} catch (error) {
  await mkdir(diagnosticsDirectory, { recursive: true })
  const pages = context?.pages?.() || []
  await Promise.all(pages.map((page, index) => page.screenshot({
    path: join(diagnosticsDirectory, `failure-page-${index + 1}.png`),
    fullPage: true,
  }).catch(reason => diagnostics.push({
    type: 'screenshot-error',
    message: String(reason),
  }))))
  if (tracingActive) {
    await context.tracing.stop({
      path: join(diagnosticsDirectory, 'trace.zip'),
    }).catch(reason => diagnostics.push({
      type: 'trace-error',
      message: String(reason),
    }))
    tracingActive = false
  }
  await writeFile(
    join(diagnosticsDirectory, 'errors.log'),
    [
      `failure: ${error?.stack || error}`,
      ...diagnostics.map(item => `[${item.type}] ${item.message}`),
    ].join('\n'),
    'utf8',
  )
  await writeFile(join(diagnosticsDirectory, 'vite.log'), server?.getOutput() || '', 'utf8')
  if (error instanceof Error) {
    error.message = `${error.message} (diagnostics: ${diagnosticsDirectory})`
  }
  throw error
} finally {
  await context?.close()
  await browser?.close()
  if (server?.vite.exitCode === null) server.vite.kill()
}
