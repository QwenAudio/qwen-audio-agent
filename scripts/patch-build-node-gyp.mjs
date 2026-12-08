// Temporary, development-only bridge until node-gyp adopts tar 8's input API.
// Keep the original pipeline (including its checksum transform) intact. Only
// its final sink changes from a Writable to an async consumer. No archive
// validation or download/checksum policy is disabled.
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, isAbsolute, sep } from 'node:path'

const ORIGINAL_SHA256 = 'f0a0017fec48692a8eb8922b6eaff8d12f4a4eb1af4e42f23efa3e8797dff2c3'
const digest = text => createHash('sha256').update(text).digest('hex')
const originalSink = `              tar.extract({
                strip: 1,
                cwd: tarExtractDir,
                filter: isValid,
                onwarn
              })`
const patchedSink = `              async source => {
                const iterator = source[Symbol.asyncIterator]()
                // tar may stop at end-of-archive; hash the entire download.
                await tar.extract({
                  input: { [Symbol.asyncIterator]: () => ({ next: () => iterator.next() }) },
                  strip: 1,
                  cwd: tarExtractDir,
                  filter: isValid,
                  onwarn
                })
                while (!(await iterator.next()).done) {}
              }`

export function patchBuildNodeGyp(root) {
  const require = createRequire(join(root, 'package.json'))
  let builderPath
  try { builderPath = require.resolve('app-builder-lib/package.json') } catch (error) {
    // Published/production-only installs do not contain this build dependency.
    if (error.code === 'MODULE_NOT_FOUND') return false
    throw error
  }
  const builderRequire = createRequire(builderPath)
  const rebuildRequire = createRequire(builderRequire.resolve('@electron/rebuild'))
  const manifestPath = rebuildRequire.resolve('node-gyp/package.json')
  const nodeGypRequire = createRequire(manifestPath)
  const nodeGyp = nodeGypRequire('./package.json')
  const tar = nodeGypRequire('tar/package.json')
  if (nodeGyp.version !== '12.4.0' || tar.version !== '8.0.5') {
    throw new Error('Build archive dependencies changed; review/remove the temporary node-gyp tar 8 patch before building.')
  }
  const path = realpathSync(join(dirname(manifestPath), 'lib/install.js'))
  const within = relative(realpathSync(root), path)
  if (within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) {
    throw new Error('Refusing to patch a build dependency outside this checkout.')
  }
  const source = readFileSync(path, 'utf8')
  // Reverse only this exact patch to recognize an already prepared install.
  if (source.includes(patchedSink) && digest(source.replace(patchedSink, originalSink)) === ORIGINAL_SHA256) return false
  if (digest(source) !== ORIGINAL_SHA256) {
    throw new Error('Unexpected node-gyp install.js; refusing to patch unreviewed source.')
  }
  const patched = source.replace(originalSink, patchedSink)
  if (patched === source) throw new Error('Build archive patch verification failed.')
  writeFileSync(path, patched)
  return true
}
