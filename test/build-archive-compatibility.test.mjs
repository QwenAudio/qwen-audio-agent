import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import test from 'node:test'
import { createGzip, gzipSync } from 'node:zlib'

const rootRequire = createRequire(new URL('../package.json', import.meta.url))
const mobileRequire = createRequire(new URL('../mobile/package.json', import.meta.url))
const builderRequire = createRequire(rootRequire.resolve('app-builder-lib/package.json'))
const rebuildRequire = createRequire(builderRequire.resolve('@electron/rebuild'))
const nodeGypRequire = createRequire(rebuildRequire.resolve('node-gyp/package.json'))
const capacitorRequire = createRequire(mobileRequire.resolve('@capacitor/cli/package.json'))
const consumers = [builderRequire, nodeGypRequire, capacitorRequire]
const { pack, extract: unpack } = rootRequire('tar-stream')
const semver = nodeGypRequire('semver')

async function fixture(t, { gzip = true } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'qwa-build-archive-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, gzip ? 'fixture.tgz' : 'fixture.tar')
  // An independent encoder avoids validating tar extraction with its own writer.
  const archive = pack()
  const writing = pipeline(archive, ...(gzip ? [createGzip()] : []), createWriteStream(file))
  for (const [name, content] of [
    ['package/include/node/node.h', '/* synthetic node header */\n'],
    ['package/include/node/config.gypi', '{"variables":{}}\n'],
    ['package/README.txt', 'synthetic template\n'],
  ]) archive.entry({ name, mode: 0o644 }, content)
  archive.finalize()
  await writing
  return { directory, file }
}

test('all build consumers resolve the same patched CommonJS tar without an older locked copy', async () => {
  const paths = await Promise.all(consumers.map(require => realpath(require.resolve('tar/package.json'))))
  assert.equal(new Set(paths).size, 1, 'desktop, node-gyp and mobile must share the override')
  for (const require of consumers) {
    assert.equal(typeof require('tar').extract, 'function')
    assert.ok(semver.gte(require('tar/package.json').version, '8.0.5'), 'tar must include the archive security fixes')
  }
  const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'))
  const versions = Object.entries(lock.packages)
    .filter(([path]) => /(?:^|\/)node_modules\/tar$/.test(path))
    .map(([, metadata]) => metadata.version)
  assert.ok(versions.length > 0)
  assert.equal(new Set(versions).size, 1, 'the lockfile must not retain an older nested tar')
  assert.ok(versions.every(version => semver.gte(version, '8.0.5')))
})

test('electron-builder extracts a local tool archive and strips its top-level directory', async t => {
  const { directory, file } = await fixture(t)
  const destination = join(directory, 'desktop-tool')
  const { extractArchive } = builderRequire('./out/util/electronGet.js')
  await extractArchive(file, destination)
  assert.equal(await readFile(join(destination, 'include/node/node.h'), 'utf8'), '/* synthetic node header */\n')
  assert.equal(await readFile(join(destination, 'README.txt'), 'utf8'), 'synthetic template\n')
  await assert.rejects(readFile(join(destination, 'package/README.txt')), { code: 'ENOENT' })
})

for (const macApp of [false, true]) {
  test(`electron-builder creates a portable file archive (${macApp ? 'macOS bundle' : 'prefixed directory'})`, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'qwa-build-archive-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const source = join(directory, 'Test.app')
    await mkdir(source)
    await writeFile(join(source, 'fixture.txt'), 'synthetic application\n')
    const file = join(directory, 'output.tar')
    // These are the actual tar options from app-builder-lib/out/targets/archive.js.
    await builderRequire('tar').create({
      file, portable: true,
      cwd: macApp ? directory : source,
      ...(macApp ? {} : { prefix: 'application-1.0' }),
    }, [macApp ? 'Test.app' : '.'])
    const files = new Map()
    const archive = unpack()
    archive.on('entry', (header, stream, next) => {
      const chunks = []
      stream.on('data', chunk => chunks.push(chunk))
      stream.on('end', () => {
        if (header.type === 'file') files.set(header.name, Buffer.concat(chunks).toString())
        next()
      })
      stream.on('error', error => archive.destroy(error))
    })
    await pipeline(createReadStream(file), archive)
    assert.deepEqual([...files], [[`${macApp ? 'Test.app' : 'application-1.0'}/fixture.txt`, 'synthetic application\n']])
  })
}

test('node-gyp local tarball extraction preserves strip, header filtering and warnings', async t => {
    const { directory, file } = await fixture(t, { gzip: false })
    const destination = join(directory, 'node-headers')
    await mkdir(destination)
    const warnings = [], selected = []
    const options = {
      cwd: destination, strip: 1,
      filter(path) {
        const accepted = ['.h', '.gypi'].includes(extname(path))
        if (accepted) selected.push(path)
        return accepted
      },
      onwarn: (code, message) => warnings.push({ code, message }),
    }
    const tar = nodeGypRequire('tar')
    await tar.extract({ ...options, file })
    assert.deepEqual(warnings, [])
    assert.equal(selected.length, 2)
    assert.equal(await readFile(join(destination, 'include/node/node.h'), 'utf8'), '/* synthetic node header */\n')
    assert.equal(await readFile(join(destination, 'include/node/config.gypi'), 'utf8'), '{"variables":{}}\n')
    await assert.rejects(readFile(join(destination, 'README.txt')), { code: 'ENOENT' })
    await assert.rejects(readFile(join(destination, 'package/include/node/node.h')), { code: 'ENOENT' })
})

for (const scenario of ['success', 'checksum mismatch', 'unsafe path']) {
  test(`real node-gyp install from a local header server: ${scenario}`, { timeout: 60_000 }, async t => {
    const { directory, file } = await fixture(t, { gzip: false })
    let raw = await readFile(file)
    if (scenario === 'unsafe path') {
      const archive = pack(), chunks = []
      const collect = (async () => { for await (const chunk of archive) chunks.push(chunk) })()
      archive.entry({ name: 'package/../escape.h' }, 'unsafe\n')
      archive.entry({ name: 'package/include/node/node.h' }, 'safe\n')
      archive.finalize()
      await collect
      raw = Buffer.concat(chunks)
    }
    // Include legal gzip padding: checksum must cover the whole HTTP response.
    const headers = Buffer.concat([gzipSync(raw), Buffer.alloc(32)])
    const library = Buffer.from('synthetic Windows import library\n')
    const hash = bytes => createHash('sha256').update(bytes).digest('hex')
    const expected = scenario === 'checksum mismatch' ? '0'.repeat(64) : hash(headers)
    const requested = []
    const server = createServer((request, response) => {
      requested.push(request.url)
      if (request.url.endsWith('/node-v22.22.2-headers.tar.gz')) response.end(headers)
      else if (request.url.endsWith('/SHASUMS256.txt')) response.end(`${expected}  node-v22.22.2-headers.tar.gz\n${hash(library)}  win-x64/node.lib\n`)
      else if (request.url.endsWith('/win-x64/node.lib')) response.end(library)
      else { response.statusCode = 404; response.end() }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => new Promise(resolve => {
      server.close(resolve)
      server.closeAllConnections()
    }))
    const devDir = join(directory, 'headers-cache')
    const environment = { ...process.env }
    for (const key of Object.keys(environment)) {
      if (/proxy/i.test(key) || /^npm_config_/i.test(key)) delete environment[key]
    }
    const child = spawn(process.execPath, [
      nodeGypRequire.resolve('./bin/node-gyp.js'), 'install', '22.22.2',
      `--devdir=${devDir}`, `--dist-url=http://127.0.0.1:${server.address().port}`,
      '--arch=x64', '--noproxy=*', '--loglevel=error',
    ], { env: environment, stdio: ['ignore', 'pipe', 'pipe'] })
    t.after(() => { if (child.exitCode === null) child.kill() })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { output += chunk })
    const [code] = await once(child, 'close')
    const installed = join(devDir, '22.22.2')
    if (scenario === 'success') {
      assert.equal(code, 0, output)
      assert.equal(await readFile(join(installed, 'include/node/node.h'), 'utf8'), '/* synthetic node header */\n')
      assert.equal(await readFile(join(installed, 'include/node/config.gypi'), 'utf8'), '{"variables":{}}\n')
      await assert.rejects(readFile(join(installed, 'README.txt')), { code: 'ENOENT' })
      assert.ok(requested.some(path => path.endsWith('/SHASUMS256.txt')))
    } else {
      assert.notEqual(code, 0, output)
      assert.match(output, scenario === 'checksum mismatch' ? /checksum .*not match remote/ : /fatal problem while downloading\/extracting/)
      await assert.rejects(readFile(join(installed, 'installVersion')), { code: 'ENOENT' })
      await assert.rejects(readFile(join(installed, 'include/node/node.h')), { code: 'ENOENT' })
    }
  })
}

test('Capacitor template extraction preserves the template directory layout', async t => {
  const { directory, file } = await fixture(t)
  const destination = join(directory, 'mobile-template')
  const { extractTemplate } = capacitorRequire('./dist/util/template.js')
  await extractTemplate(file, destination)
  assert.equal(await readFile(join(destination, 'package/include/node/node.h'), 'utf8'), '/* synthetic node header */\n')
  assert.equal(await readFile(join(destination, 'package/README.txt'), 'utf8'), 'synthetic template\n')
  await assert.rejects(readFile(join(destination, 'README.txt')), { code: 'ENOENT' })
})
