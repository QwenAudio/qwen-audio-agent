import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

const require = createRequire(import.meta.url)

test('Electron Universal loads the default plist export used for macOS releases', async () => {
  const { makeUniversalApp } = await import('@electron/universal')
  assert.equal(typeof makeUniversalApp, 'function')
})

test('native-run can read an XML pairing record inside plist data as a Buffer', () => {
  const nativeRequire = createRequire(require.resolve('native-run/package.json'))
  const plist = nativeRequire('plist')
  const record = { HostID: 'test-only' }
  const message = plist.build({ PairRecordData: Buffer.from(plist.build(record)) })
  const { PairRecordData } = plist.parse(message)
  assert.ok(Buffer.isBuffer(PairRecordData))
  assert.deepEqual(plist.parse(PairRecordData.toString()), record)
})
