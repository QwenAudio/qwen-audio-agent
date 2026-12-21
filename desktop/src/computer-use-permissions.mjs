import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { computerUseLauncher } from '../../shared/computer-use-launcher.mjs'

const run = promisify(execFile)

export function macComputerUseBundle(directory) {
  return join(directory, 'Qwen Audio Agent.app')
}

export function macComputerUseExecutable(directory) {
  return join(macComputerUseBundle(directory), 'Contents', 'MacOS', 'OpenComputerUse')
}

export function desktopComputerUseExecutable({ platform, packaged, resourcesPath, sourceRoot }) {
  if (platform !== 'darwin' || !computerUseLauncher()) return null
  const directory = packaged
    ? join(resourcesPath, 'app.asar.unpacked', 'node_modules', '@qwen-code', 'open-computer-use', 'dist')
    : join(sourceRoot, 'dist', 'desktop-computer-use', 'development')
  const executable = macComputerUseExecutable(directory)
  return existsSync(executable) ? executable : null
}

export async function computerUseAccessibility(executable, request = false) {
  if (!executable) return 'unknown'
  const env = {
    ...process.env,
    OPEN_COMPUTER_USE_ACCESSIBILITY_ONLY: '1',
    OPEN_COMPUTER_USE_DISABLE_APP_AGENT_PROXY: '0',
  }
  delete env.OPEN_COMPUTER_USE_HOST_CAPTURE_SOCKET
  const { stdout } = await run(executable, [request ? 'doctor' : 'permission-status'], {
    env,
    timeout: 12_000,
  })
  const status = stdout.match(/^Permissions: accessibility=(granted|missing)$/m)?.[1]
  return status === 'missing' ? 'not-determined' : status || 'unknown'
}
