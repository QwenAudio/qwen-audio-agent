import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  ensureWakeWordModel,
  readWakeWordModelAssets,
  validateWakeWordForModel,
  WAKE_WORD_MODEL_FILES,
  WAKE_WORD_MODEL_NAME,
} from '../src/wake-word/model-manager.mjs'

const TOKENS_FIXTURE = [
  '<blk> 0',
  'AA1 1',
  'AH0 2',
  'EY1 3',
  'HH 4',
  'JH 5',
  'R 6',
  'S 7',
  'V 8',
  'd 9',
  'e 10',
  'h 11',
  'n 12',
  'q 13',
  'w 14',
  'èn 15',
  'iān 16',
  'ǎo 17',
  'ǐ 18',
].join('\n')

function tempModelRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'qwaudio-kws-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function writeModelDir(root, { withLexicon = true } = {}) {
  const modelDir = join(root, WAKE_WORD_MODEL_NAME)
  mkdirSync(modelDir, { recursive: true })
  for (const key of ['encoder', 'decoder', 'joiner', 'keywords']) {
    writeFileSync(join(modelDir, WAKE_WORD_MODEL_FILES[key]), 'stub\n', 'utf8')
  }
  writeFileSync(join(modelDir, WAKE_WORD_MODEL_FILES.tokens), TOKENS_FIXTURE, 'utf8')
  if (withLexicon) {
    writeFileSync(
      join(modelDir, WAKE_WORD_MODEL_FILES.lexicon),
      'HEY HH EY1\nJARVIS JH AA1 R V AH0 S\n',
      'utf8',
    )
  }
  return modelDir
}

test('readWakeWordModelAssets handles missing dir, legacy cache without en.phone, and full cache', t => {
  const root = tempModelRoot(t)
  assert.equal(readWakeWordModelAssets(root), null)

  const modelDir = writeModelDir(root, { withLexicon: false })
  const legacy = readWakeWordModelAssets(root)
  assert.equal(legacy.modelDirectory, modelDir)
  assert.equal(legacy.tokens.has('HH'), true)
  assert.equal(legacy.tokens.has('<blk>'), false)
  assert.equal(legacy.lexicon, null)

  writeFileSync(join(modelDir, WAKE_WORD_MODEL_FILES.lexicon), 'HEY HH EY1\n', 'utf8')
  const full = readWakeWordModelAssets(root)
  assert.deepEqual(full.lexicon.get('HEY'), ['HH', 'EY1'])
})

test('validateWakeWordForModel adapts to absent, legacy, and full model caches', t => {
  const root = tempModelRoot(t)
  assert.equal(validateWakeWordForModel(root, '好的'), '好的')
  assert.equal(validateWakeWordForModel(root, 'hey jarvis'), 'hey jarvis')
  assert.throws(() => validateWakeWordForModel(root, '12345'), /不支持的字符/)
  assert.throws(() => validateWakeWordForModel(root, 'hey@jarvis'), /不支持的字符/)

  writeModelDir(root, { withLexicon: false })
  assert.equal(validateWakeWordForModel(root, '好的'), '好的')
  assert.throws(() => validateWakeWordForModel(root, 'hey jarvis'), /缺少英文词典/)

  writeModelDir(root, { withLexicon: true })
  assert.equal(validateWakeWordForModel(root, 'Hey Jarvis'), 'Hey Jarvis')
  assert.throws(() => validateWakeWordForModel(root, 'hey qwen'), /英文词典中未收录「qwen」/)
  assert.throws(() => validateWakeWordForModel(root, 'INVALID_TOK @bad'), /不支持的音素或标记/)
  assert.throws(() => validateWakeWordForModel(root, 'HH EY1 @bad :1e100'), /参数无效/)
  assert.throws(() => validateWakeWordForModel(root, 'HH EY1 @"bad"'), /不能包含引号、反斜杠、空白或控制字符/)
})

test('ensureWakeWordModel reuses legacy cached directories without en.phone', async t => {
  const root = tempModelRoot(t)
  const expectedDir = writeModelDir(root, { withLexicon: false })
  let fetched = false
  const resolved = await ensureWakeWordModel(root, {
    fetchImpl: async () => {
      fetched = true
      throw new Error('should not download')
    },
  })
  assert.equal(resolved, expectedDir)
  assert.equal(fetched, false)
})
