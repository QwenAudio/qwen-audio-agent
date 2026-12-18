import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { backendNames } from '../../shared/backend/catalog.mjs'
import { inspectBackendSetups } from '../../shared/backend/setup.mjs'
import {
  authenticationSupport,
  installBackend,
  installSupport,
  withInstallSupport,
} from '../../shared/backend/install.mjs'

function fakeChild(code = 0, { stdout = [], stderr = [] } = {}) {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  process.nextTick(() => {
    for (const chunk of stdout) child.stdout.emit('data', chunk)
    for (const chunk of stderr) child.stderr.emit('data', chunk)
    child.emit('close', code)
  })
  return child
}

function fakeSpawn(calls, results = [0]) {
  let index = 0
  return (command, args) => {
    calls.push([command, args])
    const result = results[Math.min(index, results.length - 1)]
    index += 1
    return typeof result === 'object' ? result : fakeChild(result)
  }
}

const readyReport = id => ({
  selected: '',
  backends: [{ id, label: id, ready: true, selected: false, issues: [] }],
})

function installOptions(overrides = {}) {
  const calls = []
  return {
    calls,
    options: {
      env: {},
      platform: 'darwin',
      spawnImpl: fakeSpawn(calls),
      find: () => '/usr/local/bin/npm',
      inspect: async () => readyReport('opencode'),
      ...overrides,
    },
  }
}

test('every catalog backend has an explicit install spec', () => {
  for (const id of backendNames()) {
    const support = installSupport(id, { env: {}, platform: 'darwin' })
    if (['acp', 'llm'].includes(id)) {
      assert.equal(support.supported, false, `${id} 不提供一键安装`)
      assert.match(support.reason, id === 'acp' ? /ACP_COMMAND/ : /无需安装/)
    } else {
      assert.equal(support.supported, true, `${id} 应支持一键安装`)
      assert.ok(support.steps.length >= 1, `${id} 至少一个安装步骤`)
    }
  }
  assert.equal(installSupport('unknown', { env: {} }).supported, false)
})

test('npm steps default to latest and honor package overrides', () => {
  const support = installSupport('opencode', { env: {}, platform: 'linux' })
  assert.equal(support.requiresConfirmation, false)
  assert.deepEqual(
    support.steps.map(step => step.display),
    ['npm install -g opencode-ai@latest'],
  )
  const overridden = installSupport('opencode', {
    env: { OPENCODE_PACKAGE: 'opencode-ai@9.9.9' },
    platform: 'linux',
  })
  assert.equal(overridden.steps[0].display, 'npm install -g opencode-ai@9.9.9')

  const codex = installSupport('codex', { env: {}, platform: 'linux' })
  assert.equal(codex.steps.length, 2)
  assert.match(codex.steps[1].display, /@agentclientprotocol\/codex-acp@/)

  const qwen = installSupport('qwen', { env: {}, platform: 'linux' })
  assert.deepEqual(
    qwen.steps.map(step => step.display),
    ['npm install -g @qwen-code/qwen-code@latest'],
  )

  const minimax = installSupport('minimax', { env: {}, platform: 'darwin' })
  assert.equal(minimax.supported, true)
  assert.equal(minimax.requiresConfirmation, false)
  assert.deepEqual(
    minimax.steps.map(step => step.display),
    ['npm install -g @minimax-ai/code@latest'],
  )
  const minimaxWin = installSupport('minimax', { env: {}, platform: 'win32' })
  assert.deepEqual(
    minimaxWin.steps.map(step => step.display),
    ['npm install -g @minimax-ai/code@latest'],
  )

  const harness = installSupport('deepseek', {
    env: {},
    platform: 'linux',
  })
  assert.equal(harness.steps.length, 1)
  assert.match(harness.steps[0].display, /--registry=https:\/\/registry\.npmjs\.org\//)
  assert.match(harness.steps[0].display, /@deepseek-ai\/dsh@latest/)
})

test('Qwen Code authentication launches the CLI without a removed auth subcommand', () => {
  const support = authenticationSupport('qwen', {
    env: {},
    platform: 'darwin',
  })
  assert.equal(support.supported, true)
  assert.equal(support.command, 'qwen')
  assert.doesNotMatch(support.command, /\bauth\b/)
})

test('script steps require confirmation and follow platform availability', () => {
  const darwin = installSupport('hermes', { env: {}, platform: 'darwin' })
  assert.equal(darwin.supported, true)
  assert.equal(darwin.requiresConfirmation, true)
  assert.match(darwin.steps[0].display, /^curl -fsSL /)

  const win32 = installSupport('hermes', { env: {}, platform: 'win32' })
  assert.equal(win32.supported, true)
  assert.match(win32.steps[0].display, /iex \(irm /)
})

test('withInstallSupport annotates every reported backend', () => {
  const report = withInstallSupport({
    selected: '',
    backends: [
      { id: 'opencode', ready: false, issues: [] },
      { id: 'acp', ready: false, issues: [] },
    ],
  }, { env: {}, platform: 'darwin' })
  assert.equal(report.backends[0].install.supported, true)
  assert.equal(report.backends[1].install.supported, false)
})

test('native launch remains available on versions that lack automatic DashScope configuration', () => {
  for (const [id, older, supported] of [
    ['minimax', '0.3.7', '0.5.3'],
    ['deepseek', '0.1.5', '0.2.2-rc.5'],
  ]) {
    for (const [version, reuseAvailable] of [[older, false], [supported, true]]) {
      const report = inspectBackendSetups({
        env: {},
        backend: id,
        find: command => `/usr/local/bin/${command}`,
        readVersion: () => version,
      })
      const item = withInstallSupport(report, { env: {} }).backends[0]
      assert.equal(item.ready, true, id)
      assert.equal(item.onboarding.configuration.voiceReuseAvailable !== false, reuseAvailable, id)
    }
  }
})

test('preserves observed authentication instead of guessing from installation', () => {
  const report = withInstallSupport({
    selected: '',
    backends: [{
      id: 'opencode',
      ready: true,
      authentication: { status: 'authenticated' },
    }],
  }, { env: {}, platform: 'darwin' })
  assert.equal(report.backends[0].authentication.status, 'authenticated')
  assert.equal(report.backends[0].authentication.required, false)
  assert.equal(report.backends[0].authentication.actionAvailable, false)
  assert.equal(report.backends[0].lifecycle.state, 'installed')
})

test('installs npm packages globally and verifies readiness', async () => {
  const { calls, options } = installOptions()
  const events = []
  const result = await installBackend('opencode', {
    ...options,
    env: { ...options.env, QWEN_AUDIO_REALTIME_API_KEY: 'voice-key-for-local-test' },
    spawnImpl(command, args, spawnOptions) {
      assert.equal(spawnOptions.env.QWEN_AUDIO_REALTIME_API_KEY, undefined)
      return options.spawnImpl(command, args)
    },
    onProgress: event => events.push(event),
  })
  assert.equal(result.ok, true)
  assert.match(result.loginHint, /OpenCode/)
  assert.equal(result.authentication.status, 'unknown')
  assert.equal(result.authentication.required, false)
  assert.deepEqual(calls, [[
    '/usr/local/bin/npm',
    ['install', '-g', 'opencode-ai@latest'],
  ]])
  assert.deepEqual(
    events.map(event => event.phase),
    ['start', 'done', 'verify'],
  )
  assert.equal(events[0].display, 'npm install -g opencode-ai@latest')
})

test('describes backend-owned authentication actions', () => {
  assert.deepEqual(authenticationSupport('qoder', {
    env: {},
    platform: 'darwin',
  }), {
    required: true,
    supported: true,
    command: 'qodercli login',
  })
  assert.deepEqual(authenticationSupport('codebuddy', {
    env: {},
    platform: 'darwin',
  }), {
    required: true,
    supported: true,
    command: 'codebuddy',
  })
  assert.equal(authenticationSupport('opencode', {
    env: {
      DASHSCOPE_API_KEY: 'key',
      QWEN_AUDIO_AGENT_BACKEND_MODEL: 'qwen3.7-max',
    },
    platform: 'darwin',
  }).required, false)
  assert.deepEqual(authenticationSupport('deepseek', {
    env: {},
    platform: 'darwin',
  }), {
    required: true,
    supported: true,
    command: 'dsh web',
  })
})

test('installs only the official DeepSeek CLI with native ACP', async () => {
  const calls = []
  const result = await installBackend('deepseek', {
    env: { DEEPSEEK_API_KEY: 'test-key' },
    platform: 'darwin',
    spawnImpl: fakeSpawn(calls),
    find: () => '/usr/local/bin/npm',
    inspect: async () => readyReport('deepseek'),
  })
  assert.equal(result.ok, true)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0][1], [
    'install', '-g', '--registry=https://registry.npmjs.org/',
    '@deepseek-ai/dsh@latest',
  ])
})

test('adds only the missing DeepSeek Harness CLI after an ACP-only install', async () => {
  const calls = []
  let inspection = 0
  const result = await installBackend('deepseek', {
    env: { DEEPSEEK_API_KEY: 'test-key' },
    platform: 'darwin',
    spawnImpl: fakeSpawn(calls),
    find: () => '/usr/local/bin/npm',
    inspect: async () => {
      inspection += 1
      return {
        backends: [{
          id: 'deepseek',
          ready: inspection > 1,
          backend: { ready: inspection > 1 },
          adapter: { ready: true },
          issues: [],
        }],
      }
    },
  })
  assert.equal(result.ok, true)
  assert.deepEqual(calls, [[
    '/usr/local/bin/npm',
    [
      'install', '-g', '--registry=https://registry.npmjs.org/',
      '@deepseek-ai/dsh@latest',
    ],
  ]])
})

test('preserves an installed DeepSeek CLI without installing old ACP packages', async () => {
  const calls = []
  const result = await installBackend('deepseek', {
    env: { DEEPSEEK_API_KEY: 'test-key' },
    platform: 'darwin',
    spawnImpl: fakeSpawn(calls),
    find: () => '/usr/local/bin/npm',
    inspect: async () => {
      return {
        backends: [{
          id: 'deepseek',
          ready: true,
          backend: { ready: true, installed: true },
          adapter: { ready: true },
          issues: [],
        }],
      }
    },
  })
  assert.equal(result.ok, true)
  assert.deepEqual(calls, [])
  assert.equal(result.alreadyInstalled, true)
})

test('runs multi-step installs in order and stops on failure', async () => {
  const calls = []
  const failed = await installBackend('codex', {
    env: {},
    platform: 'darwin',
    spawnImpl: fakeSpawn(calls, [1]),
    find: () => '/usr/local/bin/npm',
    inspect: async () => readyReport('codex'),
  })
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'STEP_FAILED')
  assert.equal(failed.error.exitCode, 1)
  assert.equal(calls.length, 1, '失败后不再执行后续步骤')

  const succeeded = await installBackend('codex', {
    env: {},
    platform: 'darwin',
    spawnImpl: fakeSpawn(calls, [0, 0]),
    find: () => '/usr/local/bin/npm',
    inspect: async () => readyReport('codex'),
  })
  assert.equal(succeeded.ok, true)
  assert.deepEqual(calls.slice(1), [
    ['/usr/local/bin/npm', ['install', '-g', '@openai/codex@latest']],
    ['/usr/local/bin/npm', ['install', '-g', '@agentclientprotocol/codex-acp@latest']],
  ])
})

test('streams output chunks through the progress callback', async () => {
  const calls = []
  const events = []
  await installBackend('opencode', {
    env: {},
    platform: 'darwin',
    spawnImpl: (command, args) => {
      calls.push([command, args])
      return fakeChild(0, { stdout: ['added 1 package\n'], stderr: ['warn\n'] })
    },
    find: () => '/usr/local/bin/npm',
    inspect: async () => readyReport('opencode'),
    onProgress: event => events.push(event),
  })
  const output = events.filter(event => event.phase === 'output')
  assert.deepEqual(
    output.map(event => [event.stream, event.chunk]),
    [['stdout', 'added 1 package\n'], ['stderr', 'warn\n']],
  )
})

test('times out and terminates a stalled install step', async () => {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.pid = 4321
  const killed = []
  const result = await installBackend('opencode', {
    env: {},
    platform: 'darwin',
    spawnImpl: () => child,
    killImpl: (pid, signal) => killed.push([pid, signal]),
    stepTimeoutMs: 5,
    find: () => '/usr/local/bin/npm',
    inspect: async () => readyReport('opencode'),
  })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'STEP_TIMEOUT')
  assert.deepEqual(killed, [[-4321, 'SIGTERM']])
})

test('cancels a running install step through AbortSignal', async () => {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = signal => child.emit('killed', signal)
  const controller = new AbortController()
  let reportSpawned
  const spawned = new Promise(resolve => { reportSpawned = resolve })
  const killed = new Promise(resolve => child.once('killed', resolve))
  const installing = installBackend('opencode', {
    env: {},
    platform: 'win32',
    spawnImpl: () => {
      reportSpawned()
      return child
    },
    signal: controller.signal,
    find: () => 'C:\\Node\\npm.cmd',
    inspect: async () => readyReport('opencode'),
  })
  await spawned
  controller.abort()
  assert.equal(await killed, 'SIGTERM')
  const result = await installing
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'CANCELLED')
})

test('terminates the complete npm process tree on Windows', async () => {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.pid = 7654
  const treeCalls = []
  const treeKiller = new EventEmitter()
  treeKiller.unref = () => {}
  const result = await installBackend('opencode', {
    env: { PATH: 'C:\\Node' },
    platform: 'win32',
    spawnImpl: () => child,
    treeSpawnImpl: (command, args) => {
      treeCalls.push([command, args])
      return treeKiller
    },
    stepTimeoutMs: 5,
    find: () => 'C:\\Node\\npm.cmd',
    inspect: async () => readyReport('opencode'),
  })
  assert.equal(result.error.code, 'STEP_TIMEOUT')
  assert.deepEqual(treeCalls, [[
    'taskkill',
    ['/pid', '7654', '/t', '/f'],
  ]])
})

test('script steps run only after confirmation', async () => {
  const calls = []
  const declined = await installBackend('hermes', {
    env: {},
    platform: 'darwin',
    spawnImpl: fakeSpawn(calls),
    confirmStep: async () => false,
    inspect: async () => readyReport('hermes'),
  })
  assert.equal(declined.ok, false)
  assert.equal(declined.error.code, 'DECLINED')
  assert.equal(calls.length, 0, '未确认前不得执行任何命令')

  const confirmed = []
  const accepted = await installBackend('hermes', {
    env: {},
    platform: 'darwin',
    spawnImpl: fakeSpawn(calls),
    confirmStep: async step => {
      confirmed.push(step)
      return true
    },
    inspect: async () => readyReport('hermes'),
  })
  assert.equal(accepted.ok, true)
  assert.match(confirmed[0].command, /hermes-agent\.nousresearch\.com/)
  assert.equal(calls[0][0], '/bin/sh')
  assert.deepEqual(calls[0][1][0], '-c')
})

test('reports a structured error when npm is missing', async () => {
  const calls = []
  const result = await installBackend('opencode', {
    env: {},
    platform: 'darwin',
    spawnImpl: fakeSpawn(calls),
    find: () => '',
    inspect: async () => readyReport('opencode'),
  })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'NPM_MISSING')
  assert.equal(calls.length, 0)
})

test('resolves npm.cmd on Windows', async () => {
  const found = []
  const result = await installBackend('opencode', {
    env: {},
    platform: 'win32',
    spawnImpl: fakeSpawn([]),
    find: command => {
      found.push(command)
      return command === 'npm.cmd' ? 'C:\\nodejs\\npm.cmd' : ''
    },
    inspect: async () => readyReport('opencode'),
  })
  assert.equal(result.ok, true)
  assert.equal(found[0], 'npm.cmd')
})

test('runs npm.cmd from a Windows directory containing spaces', {
  skip: process.platform !== 'win32',
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'qwen-audio-install-'))
  try {
    const directory = join(root, 'Program Files', 'nodejs')
    mkdirSync(directory, { recursive: true })
    const npm = join(directory, 'npm.cmd')
    writeFileSync(npm, [
      '@echo off',
      'if "%1"=="config" (',
      '  echo %~dp0prefix',
      '  exit /b 0',
      ')',
      'echo %*> "%~dp0install-args.txt"',
      'exit /b 0',
      '',
    ].join('\r\n'))
    const inspectedPaths = []
    const result = await installBackend('opencode', {
      env: { ...process.env },
      platform: 'win32',
      find: () => npm,
      inspect: async options => {
        inspectedPaths.push(options.env.PATH)
        return inspectedPaths.length > 1
          ? readyReport('opencode')
          : { backends: [{ id: 'opencode', ready: false }] }
      },
    })
    assert.equal(result.ok, true, JSON.stringify(result.error))
    assert.match(
      readFileSync(join(directory, 'install-args.txt'), 'utf8'),
      /^install -g opencode-ai@/,
    )
    assert.ok(
      inspectedPaths[1].toLowerCase().includes(`${directory}\\prefix`.toLowerCase()),
      '安装后应使用 npm 报告的全局前缀更新 PATH',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('normalizes a Windows Path key without borrowing the host PATH', async () => {
  const observed = []
  let inspection = 0
  const result = await installBackend('opencode', {
    env: { Path: 'C:\\Node;C:\\Windows' },
    platform: 'win32',
    spawnImpl: (_command, _args, options) => {
      observed.push(options.env.PATH)
      return fakeChild(0)
    },
    find: () => 'C:\\Node\\npm.cmd',
    inspect: async options => {
      observed.push(options.env.PATH)
      inspection += 1
      return inspection > 1
        ? readyReport('opencode')
        : { backends: [{ id: 'opencode', ready: false }] }
    },
  })
  assert.equal(result.ok, true)
  assert.ok(observed.every(path => path.includes('C:\\Node')))
  assert.ok(observed.every(path => !path.includes('/usr/')))
})

test('fails verification when the backend stays unavailable', async () => {
  const report = {
    selected: '',
    backends: [{
      id: 'opencode',
      ready: false,
      issues: ['PATH 中未找到 OpenCode'],
    }],
  }
  const result = await installBackend('opencode', {
    env: {},
    platform: 'darwin',
    spawnImpl: fakeSpawn([]),
    find: () => '/usr/local/bin/npm',
    inspect: async () => report,
  })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'VERIFY_FAILED')
  assert.equal(result.error.message, 'PATH 中未找到 OpenCode')
  assert.equal(result.report, report)
})

test('skips ready components and installs only the missing adapter', async () => {
  const calls = []
  const events = []
  let inspection = 0
  const result = await installBackend('codex', {
    env: {},
    platform: 'darwin',
    spawnImpl: fakeSpawn(calls),
    find: () => '/usr/local/bin/npm',
    inspect: async () => {
      inspection += 1
      return {
        selected: '',
        backends: [{
          id: 'codex',
          label: 'Codex',
          ready: inspection > 1,
          selected: false,
          issues: [],
          backend: { ready: true, source: 'installed' },
          adapter: inspection > 1
            ? { ready: true, source: 'installed' }
            : { ready: false, source: 'adapter' },
        }],
      }
    },
    onProgress: event => events.push(event),
  })
  assert.equal(result.ok, true)
  assert.deepEqual(calls, [[
    '/usr/local/bin/npm',
    ['install', '-g', '@agentclientprotocol/codex-acp@latest'],
  ]])
  assert.deepEqual(
    events.map(event => event.phase),
    ['skip', 'start', 'done', 'verify'],
  )
})

test('reports alreadyInstalled when every component is ready', async () => {
  const calls = []
  let inspections = 0
  const result = await installBackend('opencode', {
    env: {},
    platform: 'darwin',
    spawnImpl: fakeSpawn(calls),
    find: () => '/usr/local/bin/npm',
    inspect: async () => {
      inspections += 1
      return {
        selected: '',
        backends: [{
          id: 'opencode',
          ready: true,
          issues: [],
          backend: { ready: true, source: 'installed' },
          adapter: { ready: true, source: 'native' },
        }],
      }
    },
  })
  assert.equal(result.ok, true)
  assert.equal(result.alreadyInstalled, true)
  assert.equal(calls.length, 0, '已就绪时不执行任何安装命令')
  assert.equal(inspections, 1, '已就绪时不再重复检测')
})

test('all default npm install steps track latest, including adapters', () => {
  for (const id of ['opencode', 'openclaw', 'qoder', 'qwen', 'minimax', 'kimi', 'codebuddy', 'codex', 'claude', 'pi', 'deepseek', 'muse']) {
    const support = installSupport(id, { env: {}, platform: 'darwin' })
    for (const step of support.steps.filter(step => step.kind === 'npm')) {
      assert.match(step.display, /@latest"?$/, `${id}: ${step.display}`)
    }
  }
})

for (const [id, adapterPackage] of [
  ['codex', '@agentclientprotocol/codex-acp'],
  ['claude', '@agentclientprotocol/claude-agent-acp'],
  ['pi', 'pi-acp'],
]) {
  test(`${id}: installed host + managed fallback only installs the missing adapter`, async () => {
    const calls = []
    let inspection = 0
    const initial = {
      id, ready: true,
      backend: { ready: true, installed: true, path: '/user/bin/agent' },
      adapter: { ready: true, installed: false, source: 'managed' },
    }
    const support = installSupport(id, { env: {}, platform: 'darwin', item: initial })
    assert.equal(support.steps.length, 1)
    assert.equal(support.steps[0].component, 'adapter')
    const result = await installBackend(id, {
      env: {}, platform: 'darwin', spawnImpl: fakeSpawn(calls),
      find: () => '/node/npm',
      inspectAuthentication: async () => ({ status: 'unknown' }),
      inspect: async () => ({ backends: [{
        ...initial,
        adapter: inspection++ === 0 ? initial.adapter : { ready: true, installed: true },
      }] }),
    })
    assert.equal(result.ok, true)
    assert.deepEqual(calls, [['/node/npm', ['install', '-g', `${adapterPackage}@latest`]]])
  })
}

test('an incompatible existing executable is not overwritten by install', async () => {
  const item = {
    id: 'deepseek', ready: false,
    backend: { ready: false, installed: true, path: '/user/bin/dsh' },
    adapter: { ready: true }, issues: ['DeepSeek 低于最低版本 0.1.5'],
  }
  assert.deepEqual(installSupport('deepseek', { env: {}, item }).steps, [])
  const result = await installBackend('deepseek', {
    env: {}, platform: 'darwin',
    inspect: async () => ({ backends: [item] }),
    spawnImpl() { throw new Error('Must preserve the existing executable') },
    find() { throw new Error('No installation needs npm') },
  })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'VERIFY_FAILED')
})

test('preserves an existing adapter while installing only the missing host', async () => {
  const calls = []
  let inspection = 0
  const initial = {
    id: 'codex', ready: false,
    backend: { ready: false, installed: false },
    adapter: { ready: true, installed: true },
  }
  const support = installSupport('codex', { env: {}, item: initial })
  assert.deepEqual(support.steps.map(step => step.component), ['backend'])
  const result = await installBackend('codex', {
    env: {}, platform: 'darwin', spawnImpl: fakeSpawn(calls),
    find: () => '/node/npm',
    inspectAuthentication: async () => ({ status: 'unknown' }),
    inspect: async () => ({ backends: [{ ...initial, ready: inspection++ > 0 }] }),
  })
  assert.equal(result.ok, true)
  assert.deepEqual(calls, [['/node/npm', ['install', '-g', '@openai/codex@latest']]])
})

test('locates the target backend inside a full re-inspection report', async () => {
  const result = await installBackend('kimi', {
    env: {},
    platform: 'darwin',
    spawnImpl: fakeSpawn([]),
    find: () => '/usr/local/bin/npm',
    inspect: async () => ({
      selected: '',
      backends: [
        { id: 'opencode', ready: false, issues: ['未安装'] },
        { id: 'kimi', ready: true, issues: [] },
      ],
    }),
  })
  assert.equal(result.ok, true)
})

test('rejects unsupported backends without running commands', async () => {
  const calls = []
  const result = await installBackend('acp', {
    env: {},
    platform: 'darwin',
    spawnImpl: fakeSpawn(calls),
  })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'UNSUPPORTED')
  assert.equal(calls.length, 0)
})
