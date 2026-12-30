import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { WAKE_WORD_MODEL_FILES, WAKE_WORD_MODEL_NAME } from '../src/wake-word/model-manager.mjs'
import {
  createSherpaWakeWordDetector,
  pcm16Base64ToFloat32,
} from '../src/wake-word/sherpa-detector.mjs'

function makeModelRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'qwaudio-detector-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, WAKE_WORD_MODEL_NAME)
  mkdirSync(dir, { recursive: true })
  for (const key of ['encoder', 'decoder', 'joiner', 'keywords']) {
    writeFileSync(join(dir, WAKE_WORD_MODEL_FILES[key]), 'stub\n', 'utf8')
  }
  writeFileSync(
    join(dir, WAKE_WORD_MODEL_FILES.tokens),
    '<blk> 0\nEY1 1\nHH 2\nd 3\ne 4\nh 5\nn 6\nq 7\nw 8\nèn 9\niān 10\nǎo 11\nǐ 12\n',
    'utf8',
  )
  writeFileSync(join(dir, WAKE_WORD_MODEL_FILES.lexicon), 'HEY HH EY1\n', 'utf8')
  return root
}

test('converts little-endian PCM16 audio into normalized float samples', () => {
  const pcm = Buffer.alloc(8)
  pcm.writeInt16LE(-32768, 0)
  pcm.writeInt16LE(-16384, 2)
  pcm.writeInt16LE(0, 4)
  pcm.writeInt16LE(32767, 6)
  const samples = pcm16Base64ToFloat32(pcm.toString('base64'))
  assert.deepEqual([...samples], [-1, -0.5, 0, 32767 / 32768])
})

test('ignores an incomplete trailing PCM byte', () => {
  const samples = pcm16Base64ToFloat32(Buffer.from([1, 0, 2]).toString('base64'))
  assert.deepEqual([...samples], [1 / 32768])
})

test('compiles keywordsBuf, keys cached engines by wake word, and rejects invalid tokens before createKws', async t => {
  const modelRoot = makeModelRoot(t)
  const calls = []
  let nextKeyword = ''
  let resets = 0
  const fakeCreateKws = config => {
    calls.push(config)
    return {
      createStream: () => ({ acceptWaveform() {} }),
      isReady: () => false,
      decode() {},
      getResult: () => ({ keyword: nextKeyword }),
      reset: () => { resets += 1 },
    }
  }

  await assert.rejects(
    createSherpaWakeWordDetector({
      modelRoot,
      wakeWord: 'INVALID_TOK @bad',
      createKwsImpl: fakeCreateKws,
    }),
    /不支持的音素或标记/,
  )
  await assert.rejects(
    createSherpaWakeWordDetector({
      modelRoot,
      wakeWord: 'hey qwen',
      createKwsImpl: fakeCreateKws,
    }),
    /英文词典中未收录「qwen」/,
  )
  assert.equal(calls.length, 0)

  const detector = await createSherpaWakeWordDetector({
    modelRoot,
    wakeWord: 'HH EY1',
    createKwsImpl: fakeCreateKws,
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].keywordsBuf, 'HH EY1 @HH_EY1\n')
  assert.equal(calls[0].keywordsBufSize, Buffer.byteLength('HH EY1 @HH_EY1\n'))

  await createSherpaWakeWordDetector({
    modelRoot,
    wakeWord: 'HH EY1',
    createKwsImpl: fakeCreateKws,
  })
  assert.equal(calls.length, 1)

  await createSherpaWakeWordDetector({
    modelRoot,
    wakeWord: '好的',
    createKwsImpl: fakeCreateKws,
  })
  assert.equal(calls.length, 2)
  assert.equal(calls[1].keywordsBuf, 'h ǎo d e @好的\n')

  const pcm = Buffer.alloc(2)
  pcm.writeInt16LE(1000, 0)
  assert.equal(detector.accept(pcm.toString('base64'), 16_000), false)
  assert.equal(resets, 0)
  nextKeyword = 'HH_EY1'
  assert.equal(detector.accept(pcm.toString('base64'), 16_000), true)
  assert.equal(resets, 1)
})
