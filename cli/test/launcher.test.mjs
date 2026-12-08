import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, statSync, writeFileSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { PassThrough } from 'node:stream'
import { parseEnv } from 'node:util'
import test from 'node:test'
import { main } from '../src/launcher.mjs'
import {
  createGatewayPairingCode,
  encodeGatewayPairingCode,
} from '../../shared/gateway/remote-access.mjs'
import {
  showConfig,
  updateRealtimeModelConfig,
} from '../src/config-command.mjs'
import { realtimeSettingsFromEnvironment } from '../../shared/realtime-provider-definitions.mjs'

function harness({ ownsProcesses = false } = {}) {
  const calls = []
  const runtime = {
    ownsProcesses,
    close: signal => calls.push(['runtime.close', signal]),
    wait: async () => 17,
  }
  return {
    calls,
    dependencies: {
      env: { AGENT_PROTOCOL: 'opencode' },
      stdout: { write: value => calls.push(['stdout', value]) },
      signalSource: new EventEmitter(),
      prepareEnvironment: () => ({
        configDirectory: '/home/user/.config/qwaudio',
        stateDirectory: '/home/user/.config/qwaudio/state',
        cacheDirectory: '/home/user/.config/qwaudio/cache',
        sharedWorkspace: '/home/user/.config/qwaudio/data/workspace',
        dataDirectory: '/home/user/.config/qwaudio/data',
        configPath: '/home/user/.config/qwaudio/config.env',
      }),
      refreshPath: () => {},
      inspectSetups: options => {
        calls.push(['setup', options])
        return {
          selected: options.backend,
          readOnly: true,
          backends: [{
            id: options.backend || 'opencode',
            label: 'OpenCode',
            selected: true,
            ready: true,
            backend: {
              ready: true,
              source: 'installed',
              path: '/bin/opencode',
            },
            adapter: { ready: true, source: 'native' },
            integration: 'native',
            configuration: 'preserved',
            authentication: 'backend-managed',
            issues: [],
          }],
        }
      },
      acquireInstance: () => ({
        release: () => calls.push(['instance.release']),
      }),
      createConnectionProfiles: () => ({
        resolve: async () => null,
        remove: async () => false,
      }),
      prepareRuntime: async options => {
        calls.push(['runtime', options])
        return runtime
      },
      inspectGateway: async () => ({
        backend: { kind: 'opencode', ok: true },
      }),
      createPairingTicket: async url => {
        calls.push(['pair', url])
        return {
          code: 'PAIR-CODE',
          expiresAt: Date.now() + 60_000,
          gatewayUrl: 'https://voice.example.ts.net',
        }
      },
      issueDeviceCredential: async (url, label, endpoint) => {
        calls.push(['pair', url, label, endpoint])
        return {
          device: { id: 'device-one', label: 'Conversation client' },
          connection_code: 'https://voice.example.ts.net/c#d.DIRECT-TOKEN',
        }
      },
      waitForEndpoint: async url => {
        calls.push(['endpoint.ready', url])
        return {
          backend: { kind: 'opencode', ok: true },
          publicEndpoint: {
            mode: 'tailnet',
            state: 'ready',
            endpoint: { url: 'https://voice.example.ts.net', secure: true },
          },
        }
      },
      listPairedDevices: async url => {
        calls.push(['devices', url])
        return { devices: [{ id: 'phone-one', label: 'Phone' }] }
      },
      revokePairedDevice: async (url, id) => {
        calls.push(['revoke', url, id])
      },
      manageService: async action => {
        calls.push(['service', action])
        return {
          installed: true,
          running: action !== 'stop' && action !== 'uninstall',
          logPath: '/home/user/.config/qwaudio/state/logs/gateway.log',
        }
      },
      waitForService: async url => {
        calls.push(['service.ready', url])
        return { backend: { kind: 'opencode', ok: true } }
      },
      waitForServiceStop: async url => {
        calls.push(['service.stopped', url])
      },
      runMinimalTui: async options => {
        calls.push(['minimal', options])
        return 11
      },
      runWebUi: async options => {
        calls.push(['webui', options])
        return 13
      },
    },
  }
}

test('starts the Gateway by default without acquiring a UI lock', async () => {
  const target = harness()
  assert.equal(await main([], target.dependencies), 0)
  assert.deepEqual(target.calls.map(call => call[0]), [
    'runtime',
    'stdout',
  ])
})

test('dispatches skill commands straight to the skills CLI', async () => {
  const target = harness()
  const skillCalls = []
  target.dependencies.skillTools = {
    addSkills: (source, options) => {
      skillCalls.push(['add', source, options.skills, options.list, options.agents])
      return { stdout: 'installed skill output\n' }
    },
    listSkills: () => {
      skillCalls.push(['list'])
      return { stdout: 'skill listing\n' }
    },
    removeSkill: name => {
      skillCalls.push(['remove', name])
      return { stdout: 'removed\n' }
    },
    updateSkills: () => {
      skillCalls.push(['update'])
      return { stdout: 'updated\n' }
    },
    presentAgents: () => ['claude-code', 'opencode'],
  }
  const output = () => target.calls
    .filter(call => call[0] === 'stdout')
    .map(call => call[1])
    .join('')

  assert.equal(
    await main(
      ['skill', 'install', 'owner/repo', '--skill', 'review'],
      target.dependencies,
    ),
    0,
  )
  // 安装目标是“本机存在的后台 ∪ 当前后台”名单，而非全量。
  assert.deepEqual(
    skillCalls[0],
    ['add', 'owner/repo', ['review'], false, ['claude-code', 'opencode']],
  )
  assert.match(output(), /installed skill output/)
  assert.match(output(), /gateway restart/)

  skillCalls.length = 0
  target.calls.length = 0
  assert.equal(
    await main(['skill', 'install', 'owner/repo', '--list'], target.dependencies),
    0,
  )
  assert.deepEqual(skillCalls[0], ['add', 'owner/repo', [], true, undefined])
  // --list 只枚举，不输出安装后的生效提示。
  assert.doesNotMatch(output(), /gateway restart/)

  skillCalls.length = 0
  assert.equal(await main(['skill', 'list'], target.dependencies), 0)
  assert.deepEqual(skillCalls, [['list']])

  skillCalls.length = 0
  assert.equal(await main(['skill', 'remove', 'review'], target.dependencies), 0)
  assert.deepEqual(skillCalls, [['remove', 'review']])

  skillCalls.length = 0
  assert.equal(await main(['skill', 'update'], target.dependencies), 0)
  assert.deepEqual(skillCalls, [['update']])
})

test('prints the package version without loading runtime configuration', async () => {
  const version = JSON.parse(
    readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
  ).version
  for (const flag of ['--version', '-v']) {
    const target = harness()
    let prepared = false
    target.dependencies.prepareEnvironment = () => {
      prepared = true
      throw new Error('version must not load runtime')
    }
    assert.equal(await main([flag], target.dependencies), 0, flag)
    assert.equal(prepared, false, flag)
    assert.deepEqual(
      target.calls.filter(call => call[0] === 'stdout').map(call => call[1]),
      [`${version}\n`],
      flag,
    )
  }
})

test('marks only an explicitly addressed OpenClaw Gateway as external', async () => {
  const managed = harness()
  managed.dependencies.env = { AGENT_PROTOCOL: 'openclaw' }
  assert.equal(await main([], managed.dependencies), 0)
  assert.equal(
    managed.dependencies.env.QWEN_AUDIO_AGENT_BACKEND_OWNERSHIP,
    'owned',
  )

  const external = harness()
  external.dependencies.env = {
    AGENT_PROTOCOL: 'openclaw',
    OPENCLAW_BASE_URL: 'http://127.0.0.1:18789',
  }
  assert.equal(await main([], external.dependencies), 0)
  assert.equal(
    external.dependencies.env.QWEN_AUDIO_AGENT_BACKEND_OWNERSHIP,
    'external',
  )
})

test('--backend none overrides a configured backend with frontend-only mode', async () => {
  const target = harness()
  target.dependencies.prepareRuntime = async options => {
    target.calls.push([
      'runtime',
      options,
      target.dependencies.env.AGENT_PROTOCOL,
    ])
    return {
      ownsProcesses: false,
      close: () => {},
      wait: async () => 0,
    }
  }
  assert.equal(
    await main(['gateway', '--backend', 'none'], target.dependencies),
    0,
  )
  assert.equal(
    target.calls.find(call => call[0] === 'runtime')[2],
    '',
  )
})

test('keeps an owned Gateway in the foreground', async () => {
  const target = harness({ ownsProcesses: true })
  assert.equal(await main(['gateway'], target.dependencies), 17)
  assert.deepEqual(
    target.calls.filter(call => call[0] === 'runtime.close').at(-1),
    ['runtime.close', undefined],
  )
})

test('stops an owned Gateway when its terminal closes', async () => {
  const target = harness({ ownsProcesses: true })
  let finishWait
  target.dependencies.prepareRuntime = async options => {
    target.calls.push(['runtime', options])
    return {
      ownsProcesses: true,
      close: signal => target.calls.push(['runtime.close', signal]),
      wait: () => new Promise(resolve => {
        finishWait = resolve
      }),
    }
  }

  const running = main(['gateway'], target.dependencies)
  await new Promise(resolve => setImmediate(resolve))
  target.dependencies.signalSource.emit('SIGHUP')
  assert.deepEqual(
    target.calls.filter(call => call[0] === 'runtime.close').at(-1),
    ['runtime.close', 'SIGTERM'],
  )
  finishWait(0)
  assert.equal(await running, 0)
})

test('remembers terminal closure while an owned Gateway is starting', async () => {
  const target = harness({ ownsProcesses: true })
  let finishStart
  let finishWait
  const runtime = {
    ownsProcesses: true,
    close: signal => target.calls.push(['runtime.close', signal]),
    wait: () => new Promise(resolve => {
      finishWait = resolve
    }),
  }
  target.dependencies.prepareRuntime = options => {
    target.calls.push(['runtime', options])
    return new Promise(resolve => {
      finishStart = () => resolve(runtime)
    })
  }

  const running = main(['gateway'], target.dependencies)
  await new Promise(resolve => setImmediate(resolve))
  target.dependencies.signalSource.emit('SIGHUP')
  finishStart()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(
    target.calls.filter(call => call[0] === 'runtime.close').at(-1),
    ['runtime.close', 'SIGTERM'],
  )
  finishWait(0)
  assert.equal(await running, 0)
  assert.equal(
    target.calls.some(call => call[0] === 'stdout'),
    false,
  )
})

test('stops an owned Gateway if its launcher exits unexpectedly', async () => {
  const target = harness({ ownsProcesses: true })
  let finishWait
  target.dependencies.prepareRuntime = async options => {
    target.calls.push(['runtime', options])
    return {
      ownsProcesses: true,
      close: signal => target.calls.push(['runtime.close', signal]),
      wait: () => new Promise(resolve => {
        finishWait = resolve
      }),
    }
  }

  const running = main(['gateway'], target.dependencies)
  await new Promise(resolve => setImmediate(resolve))
  target.dependencies.signalSource.emit('exit')
  assert.deepEqual(
    target.calls.filter(call => call[0] === 'runtime.close').at(-1),
    ['runtime.close', 'SIGTERM'],
  )
  finishWait(0)
  assert.equal(await running, 0)
})

test('installs, stops and reports the background Gateway service', async () => {
  const install = harness()
  assert.equal(
    await main(['gateway', 'install'], install.dependencies),
    0,
  )
  assert.deepEqual(install.calls.map(call => call[0]), [
    'service',
    'service',
    'service.ready',
    'stdout',
    'stdout',
  ])

  const stop = harness()
  assert.equal(await main(['gateway', 'stop'], stop.dependencies), 0)
  assert.deepEqual(stop.calls.map(call => call[0]), [
    'service',
    'service',
    'service.stopped',
    'stdout',
    'stdout',
  ])

  const status = harness()
  assert.equal(await main(['gateway', 'status'], status.dependencies), 0)
  assert.deepEqual(status.calls.map(call => call[0]), [
    'service',
    'stdout',
  ])
})

test('creates one portable Gateway connection code and QR', async () => {
  const target = harness()
  target.dependencies.renderPairingQr = async value => {
    target.calls.push(['qr', value])
    return '[compact QR]'
  }
  assert.equal(await main(['gateway', 'pair', '--name', 'AI Passport'], target.dependencies), 0)
  assert.equal(target.calls[0][0], 'pair')
  assert.equal(target.calls[0][2], 'AI Passport')
  const output = target.calls.at(-1)[1]
  assert.match(output, /扫码或复制连接：/)
  assert.match(output, /\[compact QR\]/)
  assert.match(output, /连接码（只显示这一次）：\nhttps:\/\/voice\.example\.ts\.net\/c#d\.DIRECT-TOKEN/)
  assert.doesNotMatch(output, /qwaudio:\/\/connect#DIRECT-CODE/)
  assert.match(output, /设备 ID：device-one/)

  const proxied = harness()
  assert.equal(await main([
    'gateway', 'pair', '--endpoint', 'https://voice.example.com',
  ], proxied.dependencies), 0)
  assert.equal(proxied.calls[0][3], 'https://voice.example.com')

  const machineReadable = harness()
  assert.equal(await main(['gateway', 'pair', '--json'], machineReadable.dependencies), 0)
  const json = JSON.parse(machineReadable.calls.at(-1)[1])
  assert.equal(json.connection_code, 'https://voice.example.ts.net/c#d.DIRECT-TOKEN')
  assert.equal('native_connection_code' in json, false)
  assert.equal(json.device.id, 'device-one')
})

test('renders the authenticated LAN pairing link as the default mobile QR', async () => {
  const target = harness()
  const fingerprint = 'ab'.repeat(32)
  target.dependencies.inspectGateway = async () => ({ publicEndpoint: { endpoint: { fingerprint } } })
  target.dependencies.createPairingTicket = async (_url, label) => {
    assert.equal(label, 'My phone')
    return { gatewayUrl: 'https://192.168.1.3:3101', code: 'once', expiresAt: Date.now() + 10000, fingerprint }
  }
  target.dependencies.renderPairingQr = async value => {
    const link = new URL(value)
    assert.equal(link.protocol, 'qwaudio:')
    assert.equal(link.searchParams.get('fp'), fingerprint)
    assert.equal(link.searchParams.get('code'), 'once')
    return '[LAN QR]'
  }
  await main(['gateway', 'pair', '--name', 'My phone'], target.dependencies)
  assert.match(target.calls.at(-1)[1], /\[LAN QR\]/u)
})

test('keeps the temporary v1 pairing code behind an explicit compatibility flag', async () => {
  const target = harness()
  target.dependencies.renderPairingQr = async () => '[legacy QR]'
  assert.equal(await main(['gateway', 'pair', '--legacy'], target.dependencies), 0)
  const output = target.calls.at(-1)[1]
  assert.match(output, /旧版客户端扫码配对/)
  assert.match(output, /qwaudio:\/\/connect\?v=1&gateway=/)
  assert.match(output, /有效期至/)
})

test('lists and revokes paired clients directly under gateway', async () => {
  const devices = harness()
  assert.equal(await main(['gateway', 'devices'], devices.dependencies), 0)
  assert.match(devices.calls.at(-1)[1], /phone-one/)

  const revoked = harness()
  assert.equal(await main(['gateway', 'revoke', 'phone-one'], revoked.dependencies), 0)
  assert.deepEqual(revoked.calls.find(call => call[0] === 'revoke'), [
    'revoke', 'http://127.0.0.1:3101', 'phone-one',
  ])
})

test('waits for the system Tailnet endpoint when starting a Gateway', async () => {
  const target = harness({ ownsProcesses: true })
  assert.equal(await main(['gateway', '--tailnet'], target.dependencies), 17)
  assert.equal(target.dependencies.env.QWEN_AUDIO_GATEWAY_TAILNET, '1')
  assert.ok(target.calls.some(call => call[0] === 'endpoint.ready'))
  assert.match(
    target.calls.find(call => call[0] === 'stdout')[1],
    /对外地址：https:\/\/voice\.example\.ts\.net/,
  )
})

test('reports a configured frontend MCP failure in Gateway status', async () => {
  const target = harness()
  target.dependencies.inspectGateway = async () => ({
    backend: { kind: 'opencode', ok: true },
    frontendMcp: {
      ok: false,
      initialized: true,
      tools: 0,
      servers: [{ key: 'files', enabled: true, status: 'error' }],
    },
  })

  assert.equal(await main(['gateway', 'status'], target.dependencies), 0)
  const output = target.calls.find(call => call[0] === 'stdout')[1]
  assert.match(output, /前台 MCP 异常/)
})

test('Gateway status succeeds for a reachable foreground instance without an OS service', async () => {
  for (const argv of [['gateway', 'status'], ['status']]) {
    const target = harness()
    target.dependencies.manageService = async () => ({ installed: false, running: false })
    target.dependencies.prepareEnvironment = options => {
      assert.equal(options.readOnly, true)
      return { configDirectory: '/unused', stateDirectory: '/unused' }
    }
    assert.equal(await main(argv, target.dependencies), 0)
    const output = target.calls.find(call => call[0] === 'stdout')[1]
    assert.match(output, /Gateway 连接：可达/)
    assert.match(output, /本机常驻服务：未安装/)
    assert.equal(target.calls.some(call => call[0] === 'runtime'), false)
  }
})

test('Gateway status fails when unreachable even if the OS service claims to run', async () => {
  const target = harness()
  target.dependencies.inspectGateway = async () => null
  assert.equal(await main(['gateway', 'status'], target.dependencies), 1)
  const output = target.calls.find(call => call[0] === 'stdout')[1]
  assert.match(output, /Gateway 连接：不可达/)
  assert.match(output, /本机常驻服务：运行中/)
})

test('remote Gateway status uses its credential and never inspects a local OS service', async () => {
  const target = harness()
  target.dependencies.env.QWEN_AUDIO_GATEWAY_CLIENT_TOKEN = 'test-token'
  target.dependencies.inspectGateway = async (url, token) => {
    assert.equal(url, 'https://voice.example.test')
    assert.equal(token, 'test-token')
    return { backend: { enabled: false } }
  }
  assert.equal(await main(['gateway', 'status', '--url', 'https://voice.example.test'], target.dependencies), 0)
  assert.equal(target.calls.some(call => call[0] === 'service'), false)
  assert.match(target.calls.find(call => call[0] === 'stdout')[1], /不适用（远程 Gateway）/)
})

test('an explicit status URL overrides installed service metadata', async () => {
  for (const explicit of [false, true]) {
    const target = harness()
    target.dependencies.manageService = async () => ({ installed: true, running: true, installedMetadata: { url: 'http://127.0.0.1:4201' } })
    target.dependencies.inspectGateway = async url => {
      assert.equal(url, explicit ? 'http://127.0.0.1:4301' : 'http://127.0.0.1:4201')
      return { backend: { enabled: false } }
    }
    assert.equal(await main(['gateway', 'status', ...(explicit ? ['--url', 'http://127.0.0.1:4301'] : [])], target.dependencies), 0)
  }
})

test('HOST and PORT configure both foreground and service launches without binding probes to a wildcard', async () => {
  const target = harness()
  Object.assign(target.dependencies.env, { HOST: '0.0.0.0', PORT: '3301' })
  assert.equal(await main(['gateway'], target.dependencies), 0)
  const options = target.calls.find(call => call[0] === 'runtime')[1]
  assert.equal(options.url, 'http://127.0.0.1:3301')
  assert.equal(options.listenHost, '0.0.0.0')
  target.dependencies.manageService = async (_action, { serviceEnvironment }) => {
    assert.equal(serviceEnvironment.HOST, '0.0.0.0')
    assert.equal(serviceEnvironment.PORT, '3301')
    return { installed: true, running: true }
  }
  assert.equal(await main(['gateway', 'install'], target.dependencies), 0)
})

test('reports the public endpoint through the unified Gateway status', async () => {
  const target = harness()
  target.dependencies.inspectGateway = async () => ({
    backend: { kind: 'opencode', ok: true },
    publicEndpoint: {
      mode: 'tailnet',
      state: 'ready',
      endpoint: { url: 'https://voice.example.ts.net', secure: true },
    },
  })

  assert.equal(await main(['gateway', 'status'], target.dependencies), 0)
  assert.match(
    target.calls.find(call => call[0] === 'stdout')[1],
    /对外地址：https:\/\/voice\.example\.ts\.net/,
  )
})

test('passes the configured local Gateway host and port to its service', async () => {
  const target = harness()
  target.dependencies.env.QWEN_AUDIO_AGENT_URL = 'http://127.0.0.1:3200'
  target.dependencies.manageService = async (action, options) => {
    target.calls.push(['service', action, options])
    return {
      installed: true,
      running: true,
      logPath: null,
    }
  }

  assert.equal(
    await main(['gateway', 'install'], target.dependencies),
    0,
  )
  const install = target.calls.find(call => (
    call[0] === 'service' && call[1] === 'install'
  ))
  assert.deepEqual(install[2].serviceEnvironment, {
    HOST: '127.0.0.1',
    PORT: '3200',
    QWAUDIO_CONFIG_DIR: '/home/user/.config/qwaudio',
    QWAUDIO_DATA_DIR: '/home/user/.config/qwaudio/data',
    QWAUDIO_STATE_DIR: '/home/user/.config/qwaudio/state',
    QWAUDIO_CACHE_DIR: '/home/user/.config/qwaudio/cache',
    QWAUDIO_WORKSPACE: '/home/user/.config/qwaudio/data/workspace',
  })
})

test('persists the selected public endpoint mode in the Gateway service', async () => {
  const target = harness()
  target.dependencies.manageService = async (action, options) => {
    target.calls.push(['service', action, options])
    return { installed: true, running: true, logPath: null }
  }

  assert.equal(
    await main(['gateway', 'install', '--tailnet'], target.dependencies),
    0,
  )
  const install = target.calls.find(call => (
    call[0] === 'service' && call[1] === 'install'
  ))
  assert.equal(install[2].serviceEnvironment.QWEN_AUDIO_GATEWAY_TAILNET, '1')
  assert.equal(install[2].serviceMetadata.tailnet, true)
})

test('persists LAN publication and binds the Gateway to all interfaces', async () => {
  const target = harness()
  target.dependencies.manageService = async (action, options) => {
    target.calls.push(['service', action, options])
    return { installed: true, running: true, logPath: null }
  }

  assert.equal(
    await main(['gateway', 'install', '--lan'], target.dependencies),
    0,
  )
  const install = target.calls.find(call => (
    call[0] === 'service' && call[1] === 'install'
  ))
  assert.equal(install[2].serviceEnvironment.HOST, '127.0.0.1')
  assert.equal(install[2].serviceEnvironment.QWEN_AUDIO_GATEWAY_LAN, '1')
  assert.equal(install[2].serviceMetadata.lan, true)
})

test('refreshes the shared process PATH before starting a background service', async () => {
  const target = harness()
  let refreshedEnv = null
  target.dependencies.refreshPath = ({ env }) => {
    refreshedEnv = env
    env.PATH = '/stable/user/bin:/usr/bin'
  }
  target.dependencies.manageService = async (action, options) => {
    target.calls.push(['service', action, options])
    return { installed: true, running: true, logPath: null }
  }

  assert.equal(await main(['gateway', 'restart'], target.dependencies), 0)
  assert.equal(refreshedEnv, target.dependencies.env)
  const restart = target.calls.find(call => (
    call[0] === 'service' && call[1] === 'restart'
  ))
  assert.equal(restart[2].serviceEnvironment.HOST, '127.0.0.1')
})

test('passes a custom shared profile directory to the background service', async () => {
  const target = harness()
  target.dependencies.prepareEnvironment = () => ({
    configDirectory: '/home/user/.config/qwaudio-config',
    stateDirectory: '/home/user/.config/qwaudio-runtime',
    cacheDirectory: '/home/user/.config/qwaudio-cache',
    sharedWorkspace: '/home/user/workspace',
    dataDirectory: '/home/user/.config/qwaudio-profile',
    configPath: '/home/user/.config/qwaudio-profile/config.env',
  })
  target.dependencies.manageService = async (action, options) => {
    target.calls.push(['service', action, options])
    return { installed: true, running: true, logPath: null }
  }

  assert.equal(await main(['gateway', 'install'], target.dependencies), 0)
  const install = target.calls.find(call => (
    call[0] === 'service' && call[1] === 'install'
  ))
  assert.equal(
    install[2].serviceEnvironment.QWAUDIO_DATA_DIR,
    '/home/user/.config/qwaudio-profile',
  )
})

test('rejects a remote Gateway URL for the local background service', async () => {
  const target = harness()
  target.dependencies.env.QWEN_AUDIO_AGENT_URL = 'https://voice.example.com'

  await assert.rejects(
    main(['gateway', 'install'], target.dependencies),
    /只支持本机 HTTP 地址/,
  )
  assert.equal(
    target.calls.some(call => call[0] === 'service'),
    false,
  )
})

test('does not confuse a foreground Gateway with the background service', async () => {
  const restart = harness()
  restart.dependencies.manageService = async action => {
    restart.calls.push(['service', action])
    return { installed: true, running: false }
  }
  await assert.rejects(
    main(['gateway', 'restart'], restart.dependencies),
    /正在前台运行/,
  )
  assert.deepEqual(restart.calls.map(call => call[0]), ['service'])

  const uninstall = harness()
  uninstall.dependencies.manageService = async action => {
    uninstall.calls.push(['service', action])
    return {
      installed: action !== 'uninstall',
      running: false,
    }
  }
  assert.equal(
    await main(['gateway', 'uninstall'], uninstall.dependencies),
    0,
  )
  assert.equal(
    uninstall.calls.some(call => call[0] === 'service.stopped'),
    false,
  )
})

test('connects TUI and WebUI without starting services', async () => {
  const tui = harness()
  tui.dependencies.env.QWEN_AUDIO_AGENT_ACCESS_TOKEN = 'remote-token'
  assert.equal(
    await main(['tui', '--audio-mode', 'full'], tui.dependencies),
    11,
  )
  assert.deepEqual(tui.calls.map(call => call[0]), [
    'minimal',
    'instance.release',
  ])
  assert.equal(tui.calls[0][1].audioMode, 'full')
  assert.equal(tui.calls[0][1].accessToken, 'remote-token')

  const web = harness()
  assert.equal(await main(['webui'], web.dependencies), 13)
  assert.deepEqual(web.calls.map(call => call[0]), ['webui'])
})

test('pairs, reuses and forgets a remote TUI Gateway profile', async () => {
  const clientDirectory = resolve('/client-connections')
  const profiles = new Map()
  const profileStore = {
    resolve: async id => profiles.get(id) || null,
    save: async (profile, credential) => {
      profiles.set(profile.id, { profile, credential })
      return profile
    },
    remove: async id => profiles.delete(id),
  }
  const pairingCode = encodeGatewayPairingCode(createGatewayPairingCode({
    gatewayUrl: 'https://voice.example.test',
    pairingCode: 'pair-once',
    expiresAt: Date.now() + 60_000,
  }))
  const connected = harness()
  connected.dependencies.env.QWAUDIO_TUI_DIR = clientDirectory
  connected.dependencies.createConnectionProfiles = directory => {
    assert.equal(directory, clientDirectory)
    return profileStore
  }
  connected.dependencies.pairConnectionCode = async (decoded, options) => {
    assert.equal(decoded.gateway_url, 'https://voice.example.test')
    const profile = {
      id: options.profileId,
      gateway_url: decoded.gateway_url,
      device_id: options.device.id,
      credential_ref: `gateway/${options.device.id}`,
      client_instance_id: options.clientInstanceId,
    }
    await options.profileStore.save(profile, 'paired-token')
    return { profile, owner_id: 'user_personal' }
  }
  assert.equal(await main(['connect', pairingCode], connected.dependencies), 0)
  assert.match(connected.calls.at(-1)[1], /voice\.example\.test/)

  const tui = harness()
  tui.dependencies.env.QWAUDIO_TUI_DIR = clientDirectory
  tui.dependencies.createConnectionProfiles = directory => {
    assert.equal(directory, clientDirectory)
    return profileStore
  }
  tui.dependencies.acquireInstance = (directory, instanceKey) => {
    assert.equal(directory, clientDirectory)
    assert.equal(instanceKey, '/home/user/.config/qwaudio/state')
    return { release() {} }
  }
  const prepare = tui.dependencies.prepareEnvironment
  tui.dependencies.prepareEnvironment = options => {
    assert.equal(options.readOnly, true, 'connecting a client must not initialize Gateway data')
    return prepare(options)
  }
  let inspected = null
  tui.dependencies.inspectGateway = async (url, accessToken) => {
    inspected = { url, accessToken }
    return { backend: { enabled: false } }
  }
  assert.equal(await main(['tui'], tui.dependencies), 11)
  assert.deepEqual(inspected, {
    url: 'https://voice.example.test',
    accessToken: 'paired-token',
  })
  assert.equal(tui.calls[0][1].accessToken, 'paired-token')

  const disconnected = harness()
  disconnected.dependencies.env.QWAUDIO_TUI_DIR = clientDirectory
  disconnected.dependencies.createConnectionProfiles = directory => {
    assert.equal(directory, clientDirectory)
    return profileStore
  }
  assert.equal(await main(['disconnect'], disconnected.dependencies), 0)
  assert.equal(profiles.size, 0)
})

test('requires a running Gateway for client commands', async () => {
  const target = harness()
  target.dependencies.inspectGateway = async () => null
  await assert.rejects(main(['tui'], target.dependencies), /请先执行/)
  assert.deepEqual(target.calls, [])
})

test('client commands persist only in product-root/tui without initializing Gateway data', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'qwaudio-product-client-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const target = harness()
  target.dependencies.env.QWAUDIO_CONFIG_DIR = directory
  delete target.dependencies.prepareEnvironment
  delete target.dependencies.createConnectionProfiles
  delete target.dependencies.acquireInstance
  const pairingCode = encodeGatewayPairingCode(createGatewayPairingCode({
    gatewayUrl: 'https://voice.example.test',
    pairingCode: 'fixture-ticket',
    expiresAt: Date.now() + 60_000,
  }))
  target.dependencies.pairConnectionCode = async (decoded, options) => {
    const profile = {
      id: options.profileId,
      gateway_url: decoded.gateway_url,
      device_id: options.device.id,
      credential_ref: `gateway/${options.device.id}`,
      client_instance_id: options.clientInstanceId,
    }
    await options.profileStore.save(profile, 'fixture-credential')
    return { profile, owner_id: 'user_personal' }
  }

  assert.equal(await main(['connect', pairingCode], target.dependencies), 0)
  assert.deepEqual(readdirSync(directory), ['tui'])
  const clientDirectory = join(directory, 'tui')
  assert.deepEqual(readdirSync(clientDirectory).sort(), [
    'gateway-client-credentials.json', 'gateway-connections.json',
  ])
  assert.equal(await main(['tui'], target.dependencies), 11)
  assert.equal(readdirSync(clientDirectory).some(file => file.endsWith('.lock')), false)
  assert.equal(await main(['disconnect'], target.dependencies), 0)
  const connections = JSON.parse(readFileSync(join(clientDirectory, 'gateway-connections.json'), 'utf8'))
  const credentials = JSON.parse(readFileSync(join(clientDirectory, 'gateway-client-credentials.json'), 'utf8'))
  assert.deepEqual(connections.profiles, [])
  assert.deepEqual(credentials.credentials, {})
  assert.deepEqual(readdirSync(directory), ['tui'])
})

test('prints status and configuration without starting a service', async () => {
  const status = harness()
  assert.equal(await main(['status'], status.dependencies), 0)
  assert.deepEqual(status.calls.map(call => call[0]), ['service', 'stdout'])

  const config = harness()
  assert.equal(await main(['config'], config.dependencies), 0)
  assert.deepEqual(config.calls, [[
    'stdout',
    '/home/user/.config/qwaudio/config.env\n',
  ]])
})

test('shows and sets the Gateway model without restarting it', async () => {
  const target = harness()
  target.dependencies.prepareEnvironment = () => ({
    configDirectory: '/home/user/.config/qwaudio',
    stateDirectory: '/home/user/.config/qwaudio/state',
    cacheDirectory: '/home/user/.config/qwaudio/cache',
    sharedWorkspace: '/home/user/.config/qwaudio/data/workspace',
    configPath: '/home/user/.config/qwaudio/config.env',
  })
  target.dependencies.env = {
    AGENT_PROTOCOL: 'opencode',
  }
  target.dependencies.updateConfig = (path, model) => {
    target.calls.push(['config.set', path, model])
  }
  const show = await main(['config', 'show'], target.dependencies)
  assert.equal(show, 0)
  assert.match(target.calls.at(-1)[1], /Realtime 模型/)
  const set = await main([
    'config', 'set', '--realtime-model',
    'qwen3.5-omni-plus-realtime',
  ], target.dependencies)
  assert.equal(set, 0)
  assert.match(target.calls.at(-1)[1], /qwenaudio gateway restart/)
  assert.deepEqual(target.calls.find(call => call[0] === 'config.set'), [
    'config.set', '/home/user/.config/qwaudio/config.env',
    'qwen3.5-omni-plus-realtime',
  ])
  assert.equal(target.calls.some(call => call[0] === 'runtime'), false)
})

test('CLI accepts Audio 3.1 in an isolated config without launching a runtime', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'qwaudio-audio-31-config-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const configPath = join(directory, 'config.env')
  const original = [
    '# keep user configuration',
    'DASHSCOPE_API_KEY=audio-31-test-key',
    'QWEN_AUDIO_REALTIME_VOICE=custom-audio',
    'QWEN_OMNI_REALTIME_VOICE=custom-omni',
    'OTHER_SETTING=keep',
    '',
  ].join('\n')
  writeFileSync(configPath, original)
  const target = harness()
  target.dependencies.env = {}
  target.dependencies.prepareEnvironment = () => ({ configDirectory: directory, configPath })

  assert.equal(await main(['config', 'show'], target.dependencies), 0)
  assert.match(target.calls.at(-1)[1], /Realtime 模型：qwen-audio-3\.1-realtime-plus/)
  assert.equal(await main([
    'config', 'set', '--realtime-model', 'qwen-audio-3.1-realtime-plus',
  ], target.dependencies), 0)
  assert.equal(readFileSync(configPath, 'utf8'), `${original}QWEN_AUDIO_REALTIME_MODEL=qwen-audio-3.1-realtime-plus\n`)
  assert.equal(await main(['config', 'show'], target.dependencies), 0)
  const output = target.calls.at(-1)[1]
  assert.match(output, /Realtime 模型：qwen-audio-3\.1-realtime-plus/)
  assert.match(output, /qwen-audio-3\.1-realtime-plus（Qwen Audio 3\.1 Realtime Plus）/)
  assert.doesNotMatch(output, /audio-31-test-key/)
  assert.equal(target.calls.every(call => call[0] === 'stdout'), true)
})

test('warns when an environment model overrides config set', async () => {
  const target = harness()
  target.dependencies.prepareEnvironment = () => ({
    configDirectory: '/home/user/.config/qwaudio',
    stateDirectory: '/home/user/.config/qwaudio/state',
    cacheDirectory: '/home/user/.config/qwaudio/cache',
    sharedWorkspace: '/home/user/.config/qwaudio/data/workspace',
    configPath: '/home/user/.config/qwaudio/config.env',
  })
  target.dependencies.env = {
    QWEN_AUDIO_REALTIME_MODEL: 'qwen-audio-3.0-realtime-plus',
  }
  target.dependencies.updateConfig = (path, model) => {
    target.calls.push(['config.set', path, model])
  }

  assert.equal(await main([
    'config', 'set', '--realtime-model',
    'qwen3.5-omni-plus-realtime',
  ], target.dependencies), 0)

  const output = target.calls.find(call => call[0] === 'stdout')?.[1]
  assert.match(output, /配置文件已更新/)
  assert.match(output, /QWEN_AUDIO_REALTIME_MODEL 环境变量仍覆盖该值/)
  assert.doesNotMatch(output, /Gateway 使用新模型/)
})

test('atomically preserves config comments and unknown keys', () => {
  const directory = mkdtempSync(join(tmpdir(), 'qwaudio-config-command-'))
  const path = join(directory, 'config.env')
  writeFileSync(path, '# keep me\nDASHSCOPE_API_KEY=secret\nUNKNOWN_KEY=value\nQWEN_AUDIO_REALTIME_MODEL=old\n')
  updateRealtimeModelConfig(path, 'qwen3.5-omni-flash-realtime')
  const content = readFileSync(path, 'utf8')
  assert.match(content, /# keep me/)
  assert.match(content, /DASHSCOPE_API_KEY=secret/)
  assert.match(content, /UNKNOWN_KEY=value/)
  assert.match(content, /QWEN_AUDIO_REALTIME_MODEL=qwen3\.5-omni-flash-realtime/)
  assert.doesNotMatch(content, /QWEN_(?:AUDIO|OMNI)_REALTIME_VOICE=/)
  if (process.platform !== 'win32') {
    assert.equal(statSync(path).mode & 0o777, 0o600)
  }
})

test('config commands use the selected StepFun catalog through the unified model setting', () => {
  const directory = mkdtempSync(join(tmpdir(), 'qwaudio-stepfun-config-'))
  const path = join(directory, 'config.env')
  writeFileSync(path, [
    'QWEN_AUDIO_REALTIME_PROVIDER=stepfun',
    'STEPFUN_API_KEY=step-secret',
    'QWEN_AUDIO_REALTIME_MODEL=old',
    'QWEN_AUDIO_REALTIME_MODEL=old-duplicate',
    '',
  ].join('\n'))
  const result = updateRealtimeModelConfig(path, 'stepaudio-3-realtime-preview')
  assert.equal(result.environment, 'QWEN_AUDIO_REALTIME_MODEL')
  const content = readFileSync(path, 'utf8')
  assert.equal(content.match(/^QWEN_AUDIO_REALTIME_MODEL=/gm).length, 1)
  assert.match(content, /QWEN_AUDIO_REALTIME_MODEL=stepaudio-3-realtime-preview/)
  const shown = showConfig({ configPath: path })
  assert.match(shown, /Realtime 前台：stepfun/)
  assert.match(shown, /Realtime 模型：stepaudio-3-realtime-preview/)
  assert.doesNotMatch(shown, /step-secret/)
  assert.throws(() => updateRealtimeModelConfig(path, 'qwen3.5-omni-plus-realtime'), /不支持的 Realtime 模型/)
})

test('changes only the model and keeps the unified voice override ahead of legacy family voices', () => {
  const directory = mkdtempSync(join(tmpdir(), 'qwaudio-config-voice-'))
  const path = join(directory, 'config.env')
  writeFileSync(path, [
    'QWEN_AUDIO_REALTIME_MODEL=qwen-audio-3.0-realtime-flash',
    'QWEN_AUDIO_REALTIME_VOICE=custom-audio',
    'QWEN_OMNI_REALTIME_VOICE=custom-omni',
    '',
  ].join('\n'))
  updateRealtimeModelConfig(path, 'qwen3.5-omni-plus-realtime')
  const content = readFileSync(path, 'utf8')
  assert.match(content, /QWEN_AUDIO_REALTIME_MODEL=qwen3\.5-omni-plus-realtime/)
  assert.match(content, /QWEN_AUDIO_REALTIME_VOICE=custom-audio/)
  assert.match(content, /QWEN_OMNI_REALTIME_VOICE=custom-omni/)
  assert.equal(realtimeSettingsFromEnvironment(parseEnv(content)).realtimeVoice, 'custom-audio')
})

test('normalizes duplicate realtime model assignments to one effective value', () => {
  const directory = mkdtempSync(join(tmpdir(), 'qwaudio-config-duplicate-'))
  const path = join(directory, 'config.env')
  writeFileSync(path, [
    'QWEN_AUDIO_REALTIME_MODEL=qwen-audio-3.0-realtime-plus',
    '# keep the comment',
    'QWEN_AUDIO_REALTIME_MODEL=qwen3.5-omni-flash-realtime',
    '',
  ].join('\n'))
  updateRealtimeModelConfig(path, 'qwen3.5-omni-plus-realtime')
  const content = readFileSync(path, 'utf8')
  assert.equal(
    content.match(/^QWEN_AUDIO_REALTIME_MODEL=/gm)?.length,
    1,
  )
  assert.match(content, /QWEN_AUDIO_REALTIME_MODEL=qwen3\.5-omni-plus-realtime/)
  assert.match(content, /# keep the comment/)
})

test('rejects unknown models and config show redacts credentials', () => {
  const directory = mkdtempSync(join(tmpdir(), 'qwaudio-config-show-'))
  const path = join(directory, 'config.env')
  writeFileSync(path, 'DASHSCOPE_API_KEY=secret\n')
  assert.throws(() => updateRealtimeModelConfig(path, 'unknown-model'), /不支持的 Realtime 模型/)
  const output = showConfig({ configPath: path, env: { DASHSCOPE_API_KEY: 'secret' } })
  assert.doesNotMatch(output, /secret|DASHSCOPE_API_KEY/)
  assert.match(output, /qwen-audio-3\.0-realtime-plus/)
  assert.match(output, /qwen-audio-3\.0-realtime-flash/)
  assert.match(showConfig({
    configPath: path,
    env: { QWEN_AUDIO_REALTIME_MODEL: 'qwen3.5-omni-plus-realtime' },
    content: 'QWEN_AUDIO_REALTIME_MODEL=qwen-audio-3.0-realtime-plus\n',
  }), /Realtime 模型：qwen3\.5-omni-plus-realtime/)
})

test('installs a backend through the injected installer', async () => {
  const target = harness()
  let preparation
  target.dependencies.prepareEnvironment = options => {
    preparation = options
    return {
      configDirectory: '/home/user/.config/qwaudio',
      stateDirectory: '/home/user/.config/qwaudio/state',
      cacheDirectory: '/home/user/.config/qwaudio/cache',
      sharedWorkspace: '/home/user/.config/qwaudio/data/workspace',
      configPath: '/home/user/.config/qwaudio/config.env',
    }
  }
  target.dependencies.runInstaller = async (id, options) => {
    target.calls.push(['install', id])
    options.onProgress({ phase: 'start', title: '步骤 1', display: 'npm i -g x' })
    options.onProgress({ phase: 'output', chunk: 'added 1 package\n' })
    return { ok: true, configurationHint: '请完成官方配置' }
  }
  assert.equal(await main(['install', 'codex'], target.dependencies), 0)
  assert.deepEqual(preparation, { readOnly: true })
  assert.deepEqual(target.calls.map(call => call[0]), [
    'install',
    'stdout',
    'stdout',
    'stdout',
    'stdout',
  ])
  const output = target.calls
    .filter(call => call[0] === 'stdout')
    .map(call => call[1])
    .join('')
  assert.match(output, /步骤 1：npm i -g x/)
  assert.match(output, /added 1 package/)
  assert.match(output, /✓ Codex 安装完成/)
  assert.match(output, /请完成官方配置/)
})

test('installs Pi through the injected installer', async () => {
  const target = harness()
  target.dependencies.runInstaller = async id => {
    target.calls.push(['install', id])
    return { ok: true, loginHint: '请启动 Pi 并通过 /login 完成认证' }
  }
  assert.equal(await main(['install', 'pi'], target.dependencies), 0)
  assert.deepEqual(
    target.calls.find(call => call[0] === 'install'),
    ['install', 'pi'],
  )
  const output = target.calls
    .filter(call => call[0] === 'stdout')
    .map(call => call[1])
    .join('')
  assert.match(output, /✓ Pi 安装完成/)
})

test('asks before running script install steps unless --yes is given', async () => {
  const declined = harness()
  const decliningInput = new PassThrough()
  decliningInput.end('n\n')
  declined.dependencies.stdin = decliningInput
  declined.dependencies.runInstaller = async (id, options) => {
    const confirmed = await options.confirmStep({
      display: 'curl -fsSL https://example.com/install.sh | bash',
    })
    return confirmed
      ? { ok: true }
      : { ok: false, error: { code: 'DECLINED', message: '已取消安装' } }
  }
  assert.equal(await main(['install', 'hermes'], declined.dependencies), 1)
  const declinedOutput = declined.calls
    .filter(call => call[0] === 'stdout')
    .map(call => call[1])
    .join('')
  assert.match(declinedOutput, /即将执行官方安装脚本/)
  assert.match(declinedOutput, /✗ Hermes 安装未完成：已取消安装/)

  const assumed = harness()
  assumed.dependencies.runInstaller = async (id, options) => {
    assumed.calls.push(['confirmed', await options.confirmStep({ display: 'x' })])
    return { ok: true }
  }
  assert.equal(
    await main(['install', 'hermes', '--yes'], assumed.dependencies),
    0,
  )
  assert.deepEqual(assumed.calls.filter(call => call[0] === 'confirmed'), [[
    'confirmed',
    true,
  ]])
})

test('reports an already installed backend without rerunning steps', async () => {
  const target = harness()
  target.dependencies.runInstaller = async () => ({
    ok: true,
    alreadyInstalled: true,
    loginHint: '请在终端登录',
  })
  assert.equal(await main(['install', 'codex'], target.dependencies), 0)
  const output = target.calls
    .filter(call => call[0] === 'stdout')
    .map(call => call[1])
    .join('')
  assert.match(output, /✓ Codex 已安装/)
  assert.doesNotMatch(output, /步骤/)
})

test('reports installer failures with a non-zero exit code', async () => {
  const target = harness()
  target.dependencies.runInstaller = async () => ({
    ok: false,
    error: { code: 'NPM_MISSING', message: '未找到 npm' },
  })
  assert.equal(await main(['install', 'qoder'], target.dependencies), 1)
  const output = target.calls
    .filter(call => call[0] === 'stdout')
    .map(call => call[1])
    .join('')
  assert.match(output, /✗ Qoder 安装未完成：未找到 npm/)
})

test('doctor reads without starting runtime, installing backends or acquiring UI ownership', async () => {
  const target = harness()
  const prepare = target.dependencies.prepareEnvironment
  target.dependencies.prepareEnvironment = options => {
    assert.equal(options.readOnly, true)
    return prepare(options)
  }
  target.dependencies.diagnose = async ({ options, environment }) => {
    assert.equal(options.turnId, 'voice-1')
    assert.ok(environment.configDirectory)
    return { ok: false, checks: [{ id: 'gateway', status: 'error', summary: 'unavailable' }] }
  }
  assert.equal(await main(['doctor', '--json', '--turn', 'voice-1'], target.dependencies), 1)
  assert.deepEqual(target.calls.map(call => call[0]), ['stdout'])
  assert.equal(JSON.parse(target.calls[0][1]).ok, false)
})

test('prints a reusable read-only backend setup report', async () => {
  const target = harness()
  let preparation
  target.dependencies.prepareEnvironment = options => {
    preparation = options
    return {
      configDirectory: '/home/user/.config/qwaudio',
      stateDirectory: '/home/user/.config/qwaudio/state',
      cacheDirectory: '/home/user/.config/qwaudio/cache',
      sharedWorkspace: '/home/user/.config/qwaudio/data/workspace',
      configPath: '/home/user/.config/qwaudio/config.env',
    }
  }
  assert.equal(
    await main(['setup', '--backend', 'opencode'], target.dependencies),
    0,
  )
  assert.deepEqual(preparation, { readOnly: true })
  assert.deepEqual(target.calls.map(call => call[0]), ['setup', 'stdout'])
  assert.match(target.calls[1][1], /默认不覆盖后台模型/)

  const json = harness()
  assert.equal(
    await main([
      'setup',
      '--backend', 'opencode',
      '--json',
    ], json.dependencies),
    0,
  )
  assert.equal(JSON.parse(json.calls[1][1]).readOnly, true)
})
