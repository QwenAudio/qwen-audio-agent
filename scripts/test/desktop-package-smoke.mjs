// Exercise the shipped ASAR and Electron, not the source checkout. No real
// frontend/backend service, user configuration or signing credentials are used.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { extractFile, listPackage } from '@electron/asar'
import { macComputerUseBundle, macComputerUseExecutable } from '../../desktop/src/computer-use-permissions.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), 'qwa-desktop-package-'))
const outputDirectory = join(scratch, 'output')
const configDirectory = join(scratch, 'config')
const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => (
  ['path', 'systemroot', 'comspec', 'pathext', 'temp', 'tmp', 'tmpdir', 'lang'].includes(key.toLowerCase())
)))

function run(command, args, { env = environment, timeout = 180_000 } = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { output += chunk })
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      if (code === 0) resolveRun(output.trim())
      else reject(new Error(`Packaged desktop command failed (${signal || code}):\n${output}`))
    })
  })
}

async function checkGateway(executable, archive) {
  const child = spawn(executable, [join(archive, 'server/src/index.mjs')], {
    cwd: scratch,
    env: {
      ...environment,
      ELECTRON_RUN_AS_NODE: '1',
      QWAUDIO_CONFIG_DIR: configDirectory,
      DASHSCOPE_API_KEY: 'sk-packaged-smoke-placeholder',
      AGENT_PROTOCOL: 'none',
      PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  let logs = ''
  child.stdout.on('data', chunk => { logs += chunk })
  child.stderr.on('data', chunk => { logs += chunk })
  const exited = new Promise((resolveExit, reject) => {
    child.once('exit', (code, signal) => resolveExit({ code, signal }))
    child.once('error', reject)
  })
  const leasePath = join(configDirectory, 'state/gateway.lock')
  const timer = setTimeout(() => child.kill('SIGKILL'), 40_000)
  try {
    let lease
    for (let attempt = 0; attempt < 300; attempt += 1) {
      if (child.exitCode !== null || child.signalCode) throw new Error(`Packaged Gateway exited:\n${logs}`)
      try { lease = JSON.parse(readFileSync(leasePath, 'utf8')) } catch { /* not ready */ }
      if (lease?.origin) break
      await delay(100)
    }
    assert.ok(lease?.origin, `Packaged Gateway never became ready:\n${logs}`)
    const response = await fetch(`${lease.origin}/api/health`, { signal: AbortSignal.timeout(5000) })
    assert.equal(response.status, 200)
    const health = await response.json()
    assert.equal(health.ok, true)
    assert.equal(health.gatewayInstanceId, lease.instanceId)
    // IPC disconnect is the existing cross-platform parent-exit contract.
    child.disconnect()
    const result = await exited
    assert.deepEqual(result, { code: 0, signal: null }, logs)
    assert.equal(existsSync(leasePath), false, 'Gateway must release its lease')
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
    await exited
  }
}

try {
  assert.ok(['darwin', 'win32', 'linux'].includes(process.platform), 'Unsupported desktop platform')
  let appDirectory = process.argv[2] ? resolve(process.argv[2]) : ''
  if (!appDirectory) {
    const platform = { darwin: '--mac', win32: '--win', linux: '--linux' }[process.platform]
    await run(process.execPath, [
      join(root, 'node_modules/electron-builder/cli.js'),
      '--config', 'desktop/electron-builder.yml', platform, `--${process.arch}`,
      '--dir', '--publish', 'never', `--config.directories.output=${outputDirectory}`,
      ...(process.platform === 'darwin' ? [
        '--config.mac.identity=-', '--config.mac.hardenedRuntime=false', '--config.mac.notarize=false',
      ] : []),
    ], { env: { ...environment, CSC_IDENTITY_AUTO_DISCOVERY: 'false' } })
    const platformDirectory = process.platform === 'darwin'
      ? `mac${process.arch === 'x64' ? '' : `-${process.arch}`}`
      : `${process.platform === 'win32' ? 'win' : 'linux'}${process.arch === 'x64' ? '' : `-${process.arch}`}-unpacked`
    appDirectory = join(outputDirectory, platformDirectory,
      ...(process.platform === 'darwin' ? ['Qwen Audio Agent.app'] : []))
  }
  const resources = process.platform === 'darwin'
    ? join(appDirectory, 'Contents/Resources') : join(appDirectory, 'resources')
  const executable = process.platform === 'darwin'
    ? join(appDirectory, 'Contents/MacOS/Qwen Audio Agent')
    : join(appDirectory, process.platform === 'win32' ? 'Qwen Audio Agent.exe' : 'qwen-audio-agent')
  const archive = join(resources, 'app.asar')
  const files = new Set(listPackage(archive).map(file => file.replaceAll('\\', '/')))
  for (const file of ['desktop/src/main.mjs', 'server/src/index.mjs', 'shared/runtime-paths.mjs', 'web/dist/index.html']) {
    assert.ok(files.has(`/${file}`), `Desktop package is missing ${file}`)
  }
  assert.deepEqual(extractFile(archive, 'shared/runtime-paths.mjs'),
    readFileSync(join(resources, 'runtime/shared/runtime-paths.mjs')))
  if (process.platform === 'darwin') {
    const infoPlist = JSON.parse(await run('/usr/bin/plutil', [
      '-convert', 'json', '-o', '-', join(appDirectory, 'Contents/Info.plist'),
    ]))
    assert.deepEqual(infoPlist.CFBundleLocalizations, ['en', 'zh-Hans'],
      'macOS must recognize both desktop interface languages')
    assert.equal(infoPlist.CFBundleName, 'Qwen Audio Agent')
    assert.equal(infoPlist.CFBundleDisplayName, 'Qwen Audio Agent')
    assert.equal(infoPlist.CFBundleIdentifier, 'ai.qwenaudio.agent')
    for (const locale of infoPlist.CFBundleLocalizations) {
      const strings = JSON.parse(await run('/usr/bin/plutil', [
        '-convert', 'json', '-o', '-', join(resources, `${locale}.lproj/InfoPlist.strings`),
      ]))
      assert.equal(strings.CFBundleDisplayName, 'Qwen Audio Agent',
        'The operating system should resolve the same application name in either language')
      assert.equal(strings.CFBundleName, 'Qwen Audio Agent')
      assert.ok(strings.NSScreenCaptureUsageDescription)
      assert.ok(strings.NSMicrophoneUsageDescription)
    }
    assert.ok(infoPlist.NSScreenCaptureUsageDescription, 'The host declares its Screen Recording purpose')
    const screenPermissionAddon = join(resources, 'runtime/native/screen-permission.node')
    await run('/usr/bin/codesign', ['--verify', '--strict', screenPermissionAddon])
    const screenPermissionFunction = await run(executable, [
      '-p', 'typeof require(process.argv[1]).requestScreenRecording', screenPermissionAddon,
    ], { env: { ...environment, ELECTRON_RUN_AS_NODE: '1' } })
    assert.equal(screenPermissionFunction, 'function', 'The shipped host can request ScreenCaptureKit access')
    for (const file of [
      'packages/skydive/desktop/host-input.mjs', 'packages/skydive/desktop/pixel-control.mjs',
      'packages/skydive/desktop/pixel-pointer.html', 'packages/skydive/desktop/pixel-pointer-preload.cjs',
      'packages/skydive/src/index.mjs', 'server/src/interaction/skydive.mjs',
    ]) {
      assert.ok(files.has(`/${file}`), `macOS package is missing ${file}`)
    }
    const inputAddon = join(resources, 'runtime/native/pixel-input.node')
    await run('/usr/bin/codesign', ['--verify', '--strict', inputAddon])
    await run('/usr/bin/lipo', [inputAddon, '-verify_arch', 'arm64', 'x86_64'])
    // Check the host can load the signed module without requesting permission
    // or sending any real keyboard or mouse input.
    const inputFunction = await run(executable, ['--input-type=module', '-e', `
      import { pathToFileURL } from 'node:url'
      const resourcesPath = process.argv[1]
      const module = pathToFileURL(resourcesPath + '/app.asar/desktop/src/backend/skydive-host.mjs')
      const { loadSkydiveHost } = await import(module)
      const create = await loadSkydiveHost({ platform: 'darwin', packaged: true, resourcesPath })
      let checked = false
      const host = create({ onReady: granted => { checked = typeof granted === 'boolean' } })
      host.close()
      if (checked) process.stdout.write(typeof host.handle)
    `, resources], {
      env: { ...environment, ELECTRON_RUN_AS_NODE: '1' },
    })
    assert.equal(inputFunction, 'function', 'The packaged Skydive host must use the app process for permission checks')
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', appDirectory])
    const signature = await run('/usr/bin/codesign', ['--display', '--verbose=2', appDirectory])
    const signingIdentifier = signature.match(/^Identifier=(.+)$/m)?.[1]
    assert.equal(signingIdentifier, infoPlist.CFBundleIdentifier,
      'macOS microphone consent and Chromium capture must refer to the signed desktop app')
    const computerUseDirectory = join(
      resources, 'app.asar.unpacked', 'node_modules', '@qwen-code', 'open-computer-use', 'dist',
    )
    const helperBundle = macComputerUseBundle(computerUseDirectory)
    const helper = macComputerUseExecutable(computerUseDirectory)
    const helperInfo = JSON.parse(await run('/usr/bin/plutil', [
      '-convert', 'json', '-o', '-', join(helperBundle, 'Contents/Info.plist'),
    ]))
    assert.equal(helperInfo.CFBundleDisplayName, 'Qwen Audio Agent')
    assert.equal(helperInfo.CFBundleName, 'Qwen Audio Agent')
    assert.equal(helperInfo.CFBundleIdentifier, 'com.qwenlm.opencomputeruse',
      'Preserve the helper identity across existing installs')
    assert.equal(realpathSync(join(computerUseDirectory, 'Open Computer Use.app')), realpathSync(helperBundle),
      'The legacy launcher path points at the same helper bundle')
    await run('/usr/bin/codesign', ['--verify', '--strict', helperBundle])
    const status = await run(helper, ['permission-status'], {
      env: {
        ...environment,
        OPEN_COMPUTER_USE_ACCESSIBILITY_ONLY: '1',
        OPEN_COMPUTER_USE_DISABLE_APP_AGENT_PROXY: '1',
      },
      timeout: 10_000,
    })
    assert.match(status, /^Permissions: accessibility=(granted|missing)$/, 'Desktop ships the host-capture helper')
  }
  const expectedElectron = JSON.parse(readFileSync(join(root, 'desktop/package.json'), 'utf8')).devDependencies.electron
  const electron = await run(executable, ['-p', 'process.versions.electron'], {
    env: { ...environment, ELECTRON_RUN_AS_NODE: '1' }, timeout: 10_000,
  })
  assert.equal(electron, expectedElectron, 'Build and tests must use the same Electron version')
  await checkGateway(executable, archive)
  process.stdout.write('Packaged desktop smoke passed: ASAR/resources, Electron version, Gateway health and clean shutdown.\n')
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
