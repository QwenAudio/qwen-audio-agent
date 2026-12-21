import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// Resolve (and, on a clean install, download) Electron before the test clock
// starts. Launch the binary directly so the watchdog terminates Electron,
// not its CLI wrapper while leaving the application running.
const executable = createRequire(import.meta.url)('electron')
const fixture = resolve(root, 'desktop/smoke/electron-smoke.cjs')

const child = spawn(executable, [fixture], {
  cwd: root,
  env: {
    ...process.env,
    ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let stdout = ''
let stderr = ''
// Bound startup and each fixture separately. Several fixtures exercise real
// polling intervals; their cumulative duration is not a stalled renderer.
const timer = setTimeout(() => child.kill('SIGKILL'), 20_000)
child.stdout.on('data', chunk => {
  stdout += chunk
  if (chunk.includes('QWEN_AUDIO_DESKTOP_SMOKE_STAGE ')) timer.refresh()
})
child.stderr.on('data', chunk => { stderr += chunk })
const [code, signal] = await new Promise(resolvePromise => {
  child.once('error', error => {
    stderr += error.stack || error.message
    resolvePromise([1, null])
  })
  child.once('exit', (...result) => resolvePromise(result))
})
clearTimeout(timer)
if (code !== 0 || !stdout.includes('QWEN_AUDIO_DESKTOP_SMOKE_OK')) {
  throw new Error(
    `Electron desktop smoke test failed (${signal || code})\n${stdout}\n${stderr}`,
  )
}
process.stdout.write('Electron desktop smoke test passed.\n')
