import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, cp, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { computerUseLauncher } from '../shared/computer-use-launcher.mjs'
import { macComputerUseBundle, macComputerUseExecutable } from '../desktop/src/computer-use-permissions.mjs'

const upstream = 'https://github.com/QwenLM/open-computer-use.git'
// Source for the npm package pinned in package-lock.json.
const revision = '24b7cae4d449a5a8ea58c583e5151096b26de03c'

export async function buildDesktopComputerUse(root, { universal = false } = {}) {
  const patchFile = join(root, 'desktop/build/open-computer-use-host-capture.patch')
  const destination = join(root, 'dist/desktop-computer-use', universal ? 'universal' : 'development')
  const executable = macComputerUseExecutable(destination)
  const fingerprint = createHash('sha256').update(revision).update(process.arch)
    .update(await readFile(patchFile)).digest('hex')
  const cachedRevision = await readFile(join(destination, '.revision'), 'utf8').catch(() => '')
  const legacyApp = join(destination, 'Open Computer Use.app')
  const legacyExecutable = join(legacyApp, 'Contents', 'MacOS', 'OpenComputerUse')
  const cached = path => access(path).then(() => true, () => false)
  if (cachedRevision === fingerprint && await cached(executable)) return executable
  const canReuseLegacyApp = cachedRevision === fingerprint && await cached(legacyExecutable)
  await mkdir(dirname(destination), { recursive: true })
  const staging = await mkdtemp(join(dirname(destination), '.build-'))
  const run = (command, args, cwd) => execFileSync(command, args, { cwd, stdio: 'inherit' })
  let sources
  try {
    const app = macComputerUseBundle(staging)
    if (canReuseLegacyApp) {
      await cp(legacyApp, app, { recursive: true, preserveTimestamps: true })
    } else {
      sources = await mkdtemp(join(tmpdir(), 'qwa-open-computer-use-'))
      run('git', ['init', '--quiet'], sources)
      run('git', ['fetch', '--quiet', '--depth=1', upstream, revision], sources)
      // All targets in the pinned Package.swift live here. Documentation
      // archives use Git LFS and are not inputs to the desktop helper.
      run('git', ['sparse-checkout', 'set', '--cone', 'apps', 'packages', 'experiments'], sources)
      run('git', ['checkout', '--quiet', '--detach', 'FETCH_HEAD'], sources)
      run('git', ['apply', '--whitespace=nowarn', patchFile], sources)

      const launcher = computerUseLauncher({})
      if (!launcher) throw new Error('Install @qwen-code/open-computer-use before building the desktop helper')
      const template = join(dirname(dirname(launcher)), 'dist', 'Open Computer Use.app')
      await cp(template, app, { recursive: true, preserveTimestamps: true })
      const architectures = universal ? ['arm64', 'x86_64'] : [process.arch === 'arm64' ? 'arm64' : 'x86_64']
      const binaries = architectures.map(architecture => {
        const args = ['build', '-c', 'release', '--triple', `${architecture}-apple-macosx`]
        run('swift', [...args, '--product', 'OpenComputerUse'], sources)
        const bin = execFileSync('swift', [...args, '--show-bin-path'], { cwd: sources, encoding: 'utf8' }).trim()
        return join(bin, 'OpenComputerUse')
      })
      const output = macComputerUseExecutable(staging)
      if (universal) run('lipo', ['-create', ...binaries, '-output', output])
      else await copyFile(binaries[0], output)
    }
    const infoPlist = join(app, 'Contents', 'Info.plist')
    // Keep the helper's bundle identifier so macOS can recognize existing grants.
    for (const key of ['CFBundleDisplayName', 'CFBundleName']) {
      run('/usr/bin/plutil', ['-replace', key, '-string', 'Qwen Audio Agent', infoPlist])
    }
    // Development launches with Launch Services to give the helper its own AX identity.
    if (!universal) run('codesign', ['--force', '--sign', '-', app])
    await writeFile(join(staging, '.revision'), fingerprint)
    await rm(destination, { recursive: true, force: true })
    await rename(staging, destination)
    return executable
  } finally {
    await Promise.all([sources, staging].filter(Boolean).map(path => rm(path, { recursive: true, force: true })))
  }
}

if (process.platform === 'darwin' && process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await buildDesktopComputerUse(fileURLToPath(new URL('..', import.meta.url)))
}
