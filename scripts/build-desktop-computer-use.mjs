import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, cp, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { computerUseLauncher } from '../shared/computer-use-launcher.mjs'
import { macComputerUseExecutable } from '../desktop/src/computer-use-permissions.mjs'

const upstream = 'https://github.com/QwenLM/open-computer-use.git'
// Source for the npm package pinned in package-lock.json.
const revision = '24b7cae4d449a5a8ea58c583e5151096b26de03c'

export async function buildDesktopComputerUse(root, { universal = false } = {}) {
  const patchFile = join(root, 'desktop/build/open-computer-use-host-capture.patch')
  const destination = join(root, 'dist/desktop-computer-use', universal ? 'universal' : 'development')
  const executable = macComputerUseExecutable(destination)
  const fingerprint = createHash('sha256').update(revision).update(process.arch)
    .update(await readFile(patchFile)).digest('hex')
  if (await readFile(join(destination, '.revision'), 'utf8').catch(() => '') === fingerprint
    && await access(executable).then(() => true, () => false)) return executable

  const sources = await mkdtemp(join(tmpdir(), 'qwa-open-computer-use-'))
  await mkdir(dirname(destination), { recursive: true })
  const staging = await mkdtemp(join(dirname(destination), '.build-'))
  const run = (command, args, cwd = sources) => execFileSync(command, args, { cwd, stdio: 'inherit' })
  try {
    run('git', ['init', '--quiet'])
    run('git', ['fetch', '--quiet', '--depth=1', upstream, revision])
    run('git', ['checkout', '--quiet', '--detach', 'FETCH_HEAD'])
    run('git', ['apply', '--whitespace=nowarn', patchFile])

    const launcher = computerUseLauncher({})
    if (!launcher) throw new Error('Install @qwen-code/open-computer-use before building the desktop helper')
    const template = join(dirname(dirname(launcher)), 'dist', 'Open Computer Use.app')
    const app = join(staging, 'Open Computer Use.app')
    await cp(template, app, { recursive: true, preserveTimestamps: true })
    const architectures = universal ? ['arm64', 'x86_64'] : [process.arch === 'arm64' ? 'arm64' : 'x86_64']
    const binaries = architectures.map(architecture => {
      const args = ['build', '-c', 'release', '--triple', `${architecture}-apple-macosx`]
      run('swift', [...args, '--product', 'OpenComputerUse'])
      const bin = execFileSync('swift', [...args, '--show-bin-path'], { cwd: sources, encoding: 'utf8' }).trim()
      return join(bin, 'OpenComputerUse')
    })
    const output = macComputerUseExecutable(staging)
    if (universal) run('lipo', ['-create', ...binaries, '-output', output])
    else await copyFile(binaries[0], output)
    // Development launches with Launch Services to give the helper its own AX identity.
    if (!universal) run('codesign', ['--force', '--sign', '-', app])
    await writeFile(join(staging, '.revision'), fingerprint)
    await rm(destination, { recursive: true, force: true })
    await rename(staging, destination)
    return executable
  } finally {
    await Promise.all([rm(sources, { recursive: true, force: true }), rm(staging, { recursive: true, force: true })])
  }
}

if (process.platform === 'darwin' && process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await buildDesktopComputerUse(fileURLToPath(new URL('..', import.meta.url)))
}
