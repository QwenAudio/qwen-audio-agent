// Development only. Release builds require a universal module in afterPack.
import { execFileSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

if (process.platform === 'darwin') {
  const root = new URL('../', import.meta.url)
  const modified = path => statSync(new URL(path, root), { throwIfNoEntry: false })?.mtimeMs ?? 0
  try {
    const binary = modified('packages/skydive/dist/pixel-input.node')
    if (!binary || binary < Math.max(modified('packages/skydive/native/pixel-input.cc'),
      modified('packages/skydive/scripts/build-pixel-input.sh'))) {
      execFileSync('/bin/sh', ['scripts/build-pixel-input.sh'], { cwd: fileURLToPath(root), stdio: 'inherit' })
    }
  } catch {
    console.warn('Could not prepare Skydive input. Continuing desktop startup. Run sh scripts/build-pixel-input.sh to retry.')
  }
}
