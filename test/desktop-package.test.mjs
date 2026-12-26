import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { parse } from 'yaml'
import afterPack from '../scripts/desktop-after-pack.mjs'

test('desktop packaging uses the lockfile-pinned Electron instead of a second version', () => {
  const config = parse(readFileSync(new URL('../desktop/electron-builder.yml', import.meta.url), 'utf8'))
  const manifest = JSON.parse(readFileSync(new URL('../desktop/package.json', import.meta.url), 'utf8'))
  const rootManifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
  const desktopRequire = createRequire(new URL('../desktop/package.json', import.meta.url))
  const installedManifestPath = desktopRequire.resolve('electron/package.json')
  const installed = JSON.parse(readFileSync(installedManifestPath, 'utf8'))
  const lockPath = relative(fileURLToPath(new URL('..', import.meta.url)), dirname(installedManifestPath))
    .split(sep).join('/')
  assert.equal(config.electronVersion, undefined)
  assert.equal(rootManifest.devDependencies.electron, manifest.devDependencies.electron)
  assert.equal(manifest.devDependencies.electron, installed.version)
  assert.equal(manifest.devDependencies.electron, lock.packages[lockPath]?.version)
  assert.equal(lock.packages.desktop.devDependencies.electron, manifest.devDependencies.electron)
  assert.equal(config.afterPack, 'scripts/desktop-after-pack.mjs')
  // extraResources implicitly excludes its source from ASAR. Do not move
  // shared application modules there; the afterPack hook makes a second copy.
  assert.ok(config.files.includes('shared/**/*'))
  assert.ok(config.extraResources.every(item => !item.from.startsWith('shared')))
})

test('Skydive desktop adapters ship only on macOS, outside the development build output', () => {
  const config = parse(readFileSync(new URL('../desktop/electron-builder.yml', import.meta.url), 'utf8'))
  assert.ok(config.mac.files.includes('packages/skydive/desktop/**/*'))
  assert.ok(!config.files.some(pattern => pattern.startsWith('packages/skydive/desktop/')))
  assert.ok(!config.mac.files.some(pattern => pattern.startsWith('packages/skydive/dist/')))
})

test('prestart builds missing Skydive input once and tolerates a missing compiler', { skip: process.platform !== 'darwin' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'qwa-skydive-prestart-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'scripts'))
  const entry = join(root, 'scripts/prepare-skydive.mjs')
  writeFileSync(entry, readFileSync(new URL('../scripts/prepare-skydive.mjs', import.meta.url)))
  const run = () => spawnSync(process.execPath, [entry], { encoding: 'utf8' })
  const missing = run()
  assert.equal(missing.status, 0)
  assert.match(missing.stderr, /Continuing desktop startup/)
  writeFileSync(join(root, 'scripts/build-pixel-input.sh'), [
    'mkdir -p packages/skydive/dist',
    'echo built >> packages/skydive/dist/pixel-input.node',
  ].join('\n'))
  assert.equal(run().status, 0)
  assert.equal(run().status, 0)
  assert.equal(readFileSync(join(root, 'packages/skydive/dist/pixel-input.node'), 'utf8'), 'built\n')
})

test('afterPack copies the external module without moving its application source', async t => {
  const root = mkdtempSync(join(tmpdir(), 'qwa-after-pack-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'shared'))
  const source = join(root, 'shared/runtime-paths.mjs')
  writeFileSync(source, 'export const fixture = true\n')
  const resources = join(root, 'app/Contents/Resources')
  await afterPack({ appOutDir: 'app', packager: {
    projectDir: root,
    getResourcesDir: () => resources,
  } })
  assert.equal(readFileSync(join(resources, 'runtime/shared/runtime-paths.mjs'), 'utf8'), readFileSync(source, 'utf8'))
})

test('release verifies both desktop artifacts before publishing npm', () => {
  const workflow = parse(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'))
  assert.ok(workflow.jobs.npm.needs.includes('macos'))
  assert.ok(workflow.jobs.npm.needs.includes('windows'))
  for (const platform of ['macos', 'windows']) {
    assert.ok(workflow.jobs[platform].steps.some(step => step.run?.includes('scripts/test/desktop-package-smoke.mjs')))
  }
})

test('macOS release imports the certificate separately and requires a signed build', () => {
  const workflow = parse(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'))
  const steps = workflow.jobs.macos.steps
  const signing = steps.find(step => step.id === 'signing')
  // These are different secrets. Partition access requires the keychain password,
  // whereas importing the encrypted P12 requires the certificate password.
  assert.match(signing.run, /create-keychain -p "\$KEYCHAIN_PASSWORD"/)
  assert.match(signing.run, /-P "\$CSC_KEY_PASSWORD"/)
  assert.match(signing.run, /set-key-partition-list[^]*-k "\$KEYCHAIN_PASSWORD"/)
  assert.match(signing.run, /CSC_KEYCHAIN=.*GITHUB_ENV/)
  assert.match(signing.run, /CSC_NAME=.*GITHUB_ENV/)
  assert.match(signing.run, /trap 'rm -f "\$CERTIFICATE_PATH"' EXIT/)
  assert.match(signing.run, /list-keychains -d user -s "\$KEYCHAIN_PATH"/)
  assert.match(signing.run, /codesign --force --sign "\$SIGNING_IDENTITY"/)
  assert.match(signing.run, /codesign --verify --strict/)
  const build = steps.find(step => step.run?.startsWith('npm run desktop:build --'))
  assert.equal(build.env.CSC_LINK, undefined)
  assert.equal(build.env.CSC_KEY_PASSWORD, undefined)
  assert.match(build.run, /--config.forceCodeSigning=true/)
  assert.ok(steps.indexOf(signing) < steps.indexOf(build))
  const cleanup = steps.find(step => step.run?.includes('delete-keychain'))
  assert.match(cleanup.if, /always\(\)/)
  assert.match(cleanup.run, /list-keychains -d user -s/)
  assert.ok(steps.indexOf(cleanup) > steps.indexOf(build))
})
