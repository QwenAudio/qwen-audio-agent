import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, sep } from 'node:path'

const require = createRequire(import.meta.url)
const manifestPath = '@qwen-code/open-computer-use/package.json'

// Processes launched outside Electron need the physical files alongside the archive.
export function unpackedAsarPath(path) {
  return path.replace(`${sep}app.asar${sep}`, `${sep}app.asar.unpacked${sep}`)
}

export function computerUseLauncher(env = process.env) {
  const setting = String(env.QWEN_AUDIO_AGENT_COMPUTER_USE ?? '').trim().toLowerCase()
  if (['false', 'off', '0', 'no', 'disabled'].includes(setting)) return null

  try {
    const manifestFile = require.resolve(manifestPath)
    const { bin } = require(manifestFile)
    const relative = typeof bin === 'string' ? bin : bin?.['open-computer-use']
    if (!relative) return null
    const path = unpackedAsarPath(join(dirname(manifestFile), relative))
    return existsSync(path) ? path : null
  } catch {
    return null
  }
}
