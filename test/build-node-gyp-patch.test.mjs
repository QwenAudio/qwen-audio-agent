import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { gzipSync } from 'node:zlib'
import { patchBuildNodeGyp } from '../scripts/patch-build-node-gyp.mjs'

const require = createRequire(import.meta.url)
const builderRequire = createRequire(require.resolve('app-builder-lib/package.json'))
const rebuildRequire = createRequire(builderRequire.resolve('@electron/rebuild'))
const gypRequire = createRequire(rebuildRequire.resolve('node-gyp/package.json'))
const installSource = await readFile(gypRequire.resolve('./lib/install.js'), 'utf8')
const patchedSink = installSource.match(/              async source => \{[\s\S]*?\n              \}/)?.[0]
const originalSink = `              tar.extract({
                strip: 1,
                cwd: tarExtractDir,
                filter: isValid,
                onwarn
              })`
const originalSource = patchedSink ? installSource.replace(patchedSink, originalSink) : installSource

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'qwa-node-gyp-patch-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  return path
}

async function dependencyFixture(t, { version = '12.4.0', tarVersion = '8.0.5', source = originalSource, dev = true } = {}) {
  const root = await directory(t)
  const write = async (path, content) => {
    const target = join(root, path)
    await mkdir(join(target, '..'), { recursive: true })
    await writeFile(target, content)
  }
  await write('package.json', '{"name":"synthetic-build"}')
  if (dev) {
    for (const [name, metadata] of [
      ['app-builder-lib', {}], ['@electron/rebuild', { main: 'index.cjs' }],
      ['node-gyp', { version }], ['tar', { version: tarVersion }],
    ]) await write(`node_modules/${name}/package.json`, JSON.stringify({ name, ...metadata }))
    await write('node_modules/@electron/rebuild/index.cjs', '')
    await write('node_modules/node-gyp/lib/install.js', source)
  }
  return { root, path: join(root, 'node_modules/node-gyp/lib/install.js') }
}

test('build patch verifies original source, applies once and leaves real dependencies untouched', async t => {
  const fixture = await dependencyFixture(t)
  assert.equal(patchBuildNodeGyp(fixture.root), true)
  const patched = await readFile(fixture.path, 'utf8')
  assert.match(patched, /while \(!\(await iterator.next\(\)\).done\) \{\}/)
  assert.equal(patchBuildNodeGyp(fixture.root), false)
  assert.equal(await readFile(fixture.path, 'utf8'), patched)
  assert.equal(await readFile(gypRequire.resolve('./lib/install.js'), 'utf8'), installSource)
})

test('build patch skips installs without development build dependencies', async t => {
  const fixture = await dependencyFixture(t, { dev: false })
  assert.equal(patchBuildNodeGyp(fixture.root), false)
})

for (const [name, options, message] of [
  ['unreviewed source', { source: `${originalSource}\n// different source\n` }, /unreviewed source/],
  ['different node-gyp', { version: '13.1.0' }, /dependencies changed/],
  ['different tar', { tarVersion: '8.0.4' }, /dependencies changed/],
]) {
  test(`build patch rejects ${name} without changing it`, async t => {
    const fixture = await dependencyFixture(t, options)
    const before = await readFile(fixture.path, 'utf8')
    assert.throws(() => patchBuildNodeGyp(fixture.root), message)
    assert.equal(await readFile(fixture.path, 'utf8'), before)
  })
}

async function archive() {
  const { pack } = require('tar-stream')
  const packed = pack(), chunks = []
  const collecting = (async () => { for await (const chunk of packed) chunks.push(chunk) })()
  // Incompressible payload forces multiple input reads even in gzip form.
  packed.entry({ name: 'package/include/node/test.h' }, randomBytes(4096))
  packed.finalize()
  await collecting
  return Buffer.concat(chunks)
}

async function runPatchedSink(bytes, { chunkSize = 7, failAt = Infinity, abortAt = Infinity, cwd, corruptArchive = false } = {}) {
  assert.ok(patchedSink, 'prepare must apply the reviewed patch before build tests')
  const digest = createHash('sha256')
  let checksum, count = 0
  const checksumStream = new Transform({
    transform(chunk, _, callback) { digest.update(chunk); count += chunk.length; callback(null, chunk) },
    flush(callback) { checksum = digest.digest('hex'); callback() },
  })
  const controller = new AbortController()
  const input = Readable.from((async function* () {
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      if (offset >= failAt) throw new Error('synthetic download failure')
      if (offset >= abortAt) controller.abort()
      yield bytes.subarray(offset, offset + chunkSize)
      await setImmediate()
    }
    if (failAt === bytes.length) throw new Error('synthetic download failure')
  })())
  // Execute the actual installed sink, not a separately maintained imitation.
  const sink = runInNewContext(`(${patchedSink.trim()})`, {
    tar: gypRequire('tar'), tarExtractDir: cwd,
    isValid: () => false,
    onwarn: corruptArchive ? () => { throw new Error('synthetic archive rejection') } : () => {},
  })
  let error
  try { await pipeline(input, checksumStream, sink, { signal: controller.signal }) } catch (failure) { error = failure }
  return { error, checksum, count, destroyed: input.destroyed && checksumStream.destroyed }
}

test('patched sink hashes all plain/gzip bytes including trailing padding across small chunks', async t => {
  const cwd = await directory(t), raw = await archive()
  for (const gzip of [false, true]) for (const chunkSize of [7, 512]) {
    const bytes = Buffer.concat([gzip ? gzipSync(raw) : raw, Buffer.alloc(32)])
    const result = await runPatchedSink(bytes, { cwd, chunkSize })
    assert.equal(result.error, undefined)
    assert.equal(result.count, bytes.length)
    assert.equal(result.checksum, createHash('sha256').update(bytes).digest('hex'))
  }
})

test('patched sink propagates source errors before and after archive EOF without claiming a checksum', async t => {
  const cwd = await directory(t)
  const bytes = Buffer.concat([gzipSync(await archive()), Buffer.alloc(64)])
  for (const failAt of [21, bytes.length]) {
    const result = await runPatchedSink(bytes, { cwd, failAt })
    assert.match(result.error?.message, /synthetic download failure/)
    assert.equal(result.checksum, undefined)
    assert.ok(result.destroyed)
  }
})

test('patched sink propagates cancellation and closes the download/checksum streams', async t => {
  const result = await runPatchedSink(gzipSync(await archive()), { cwd: await directory(t), abortAt: 21 })
  assert.equal(result.error?.code, 'ABORT_ERR')
  assert.equal(result.checksum, undefined)
  assert.ok(result.destroyed)
})

test('patched sink propagates extraction rejection and closes its source', async t => {
  const result = await runPatchedSink(Buffer.alloc(4096, 1), { cwd: await directory(t), corruptArchive: true })
  assert.match(result.error?.message, /synthetic archive rejection/)
  assert.ok(result.destroyed)
})
