import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('PORT=0 binds a random port and reports the origin to the parent host', async () => {
  const originalProvider = process.env.QWEN_AUDIO_REALTIME_PROVIDER
  const originalPort = process.env.PORT
  const originalApiKey = process.env.QWEN_AUDIO_REALTIME_API_KEY
  const originalRealtimeUrl = process.env.QWEN_AUDIO_REALTIME_URL
  const originalModel = process.env.QWEN_AUDIO_REALTIME_MODEL
  const originalAgentProtocol = process.env.AGENT_PROTOCOL
  const originalConfigDirectory = process.env.QWAUDIO_CONFIG_DIR
  const configDirectory = mkdtempSync(join(tmpdir(), 'qwa-embedded-gateway-'))
  process.env.PORT = '0'
  process.env.QWEN_AUDIO_REALTIME_PROVIDER = 'dashscope'
  process.env.QWAUDIO_CONFIG_DIR = configDirectory
  // 测试导入的是真实配置与引导流程：本地 .env 若配置了后台 Agent，
  // 引导会拉起常驻后台进程使事件循环无法退出。强制前端独跑模式，
  // 保持测试与环境无关。
  process.env.AGENT_PROTOCOL = 'none'
  process.env.QWEN_AUDIO_REALTIME_API_KEY = 'health-secret-api-key'
  process.env.QWEN_AUDIO_REALTIME_URL = (
    'wss://gateway.example/realtime?token=health-secret-signed-token'
  )
  process.env.QWEN_AUDIO_REALTIME_MODEL = (
    'qwen3.5-omni-flash-realtime'
  )
  const reported = new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      rejectPromise(new Error('gateway did not report readiness'))
    }, 5000)
    process.parentPort = {
      postMessage: message => {
        clearTimeout(timer)
        resolvePromise(message)
      },
    }
  })
  let server
  let closeApplication
  try {
    const configModule = await import('../src/core/config.mjs')
    assert.equal(configModule.config.port, 0)
    const bootstrap = await import('../src/app/bootstrap.mjs')
    server = bootstrap.server
    closeApplication = bootstrap.close
    const message = await reported
    assert.equal(message.type, 'qwen-audio-agent:gateway-ready')
    const address = server.address()
    assert.equal(typeof address, 'object')
    assert.ok(address.port > 0)
    assert.equal(message.origin, `http://127.0.0.1:${address.port}`)

    const response = await fetch(`${message.origin}/api/health`)
    const health = await response.json()
    assert.equal(response.status, 200)
    assert.equal(health.ok, true)
    const liveResponse = await fetch(`${message.origin}/livez`)
    assert.equal(liveResponse.status, 200)
    assert.deepEqual(await liveResponse.json(), { ok: true, status: 'live' })
    assert.equal(
      health.realtimeModelProfile.id,
      'qwen3.5-omni-flash-realtime',
    )
    assert.equal(health.realtimeModelProfile.family, 'omni')
    assert.equal(health.realtimeModelProfile.modelCapabilities.imageInput, true)
    assert.equal(health.realtimeModelProfile.transportCapabilities.imageInput, false)
    assert.deepEqual(
      health.realtimeModelCatalog.map(profile => profile.id),
      [
        'qwen3.8-omni-flash-realtime',
        'qwen3.5-omni-flash-realtime',
        'qwen3.5-omni-plus-realtime',
        'qwen-audio-4-live',
        'qwen-audio-3.1-live',
        'qwen-audio-3.1-realtime-plus',
        'qwen-audio-3.1-realtime-flash',
        'qwen-audio-3.0-realtime-plus',
        'qwen-audio-3.0-realtime-flash',
      ],
    )
    for (const profile of health.realtimeModelCatalog) {
      assert.deepEqual(Object.keys(profile).sort(), [
        'adapter',
        'api',
        'endpoint',
        'family',
        'id',
        'label',
        'modelCapabilities',
        'sessionConstraints',
        'sessionDefaults',
        'transportCapabilities',
      ])
      const live = ['qwen-audio-3.1-live', 'qwen-audio-4-live'].includes(profile.id)
      assert.equal(profile.adapter, live ? 'dashscope-live' : 'dashscope')
      // Profiles expose static API metadata, never the configured connection URL.
      assert.equal(profile.endpoint, null)
    }
    const serialized = JSON.stringify(health)
    assert.doesNotMatch(serialized, /health-secret-api-key/)
    assert.doesNotMatch(serialized, /health-secret-signed-token/)
    assert.doesNotMatch(serialized, /gateway\.example/)
  } finally {
    delete process.parentPort
    if (originalProvider === undefined) delete process.env.QWEN_AUDIO_REALTIME_PROVIDER
    else process.env.QWEN_AUDIO_REALTIME_PROVIDER = originalProvider
    if (originalPort === undefined) delete process.env.PORT
    else process.env.PORT = originalPort
    if (originalAgentProtocol === undefined) delete process.env.AGENT_PROTOCOL
    else process.env.AGENT_PROTOCOL = originalAgentProtocol
    if (originalConfigDirectory === undefined) delete process.env.QWAUDIO_CONFIG_DIR
    else process.env.QWAUDIO_CONFIG_DIR = originalConfigDirectory
    if (originalApiKey === undefined) delete process.env.QWEN_AUDIO_REALTIME_API_KEY
    else process.env.QWEN_AUDIO_REALTIME_API_KEY = originalApiKey
    if (originalRealtimeUrl === undefined) {
      delete process.env.QWEN_AUDIO_REALTIME_URL
    } else {
      process.env.QWEN_AUDIO_REALTIME_URL = originalRealtimeUrl
    }
    if (originalModel === undefined) delete process.env.QWEN_AUDIO_REALTIME_MODEL
    else process.env.QWEN_AUDIO_REALTIME_MODEL = originalModel
    if (closeApplication) await closeApplication()
    else if (server) await new Promise(resolvePromise => server.close(resolvePromise))
    rmSync(configDirectory, { recursive: true, force: true })
  }
})
