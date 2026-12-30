import assert from 'node:assert/strict'
import test from 'node:test'
import { HANZI_BY_PINYIN } from '../src/wake-word/hanzi-pinyin-data.mjs'
import {
  compileWakeWords,
  DEFAULT_WAKE_WORD,
  DEFAULT_WAKE_WORD_LINE,
  MAX_WAKE_WORDS,
  normalizeWakeWord,
  parseLexiconFile,
  parseTokensFile,
  pinyinToTokens,
  validateWakeWordSetting,
} from '../src/wake-word/keywords.mjs'

const MODEL_TOKEN_NAMES = [
  'AA0 AA1 AA2 AE0 AE1 AE2 AH0 AH1 AH2 AO0 AO1 AO2 AW0 AW1 AW2 AY0 AY1 AY2',
  'B CH D DH EH0 EH1 EH2 ER0 ER1 ER2 EY0 EY1 EY2 F G HH IH0 IH1 IH2 IY0 IY1 IY2',
  'JH K L M N NG OW0 OW1 OW2 OY0 OY1 OY2 P R S SH T TH UH0 UH1 UH2 UW0 UW1 UW2',
  'V W Y Z ZH a ai an ang ao b c ch d e ei en eng er f g h hm i ia ian iang',
  'iao ie in ing iu ià iàn iàng iào iá ián iáng iáo iè ié iòng ióng iù iú',
  'iā iān iāng iāo iē iě iōng iū iǎ iǎn iǎng iǎo iǒng iǔ j k l m n o ong ou',
  'p q r s sh t u ua uai uan uang ue ui un uo uà uài uàn uàng uá uái uán uáng',
  'uè ué uì uí uò uó uā uāi uān uāng uē uě uī uō uǎ uǎi uǎn uǎng uǐ uǒ w x y z',
  'zh à ài àn àng ào á ái án áng áo è èi èn èng èr é éi én éng ér ì ìn ìng',
  'í ín íng ò òng òu ó óng óu ù ùn ú ún üè üě ā āi ān āng āo ē ēi ēn ēng',
  'ě ěi ěn ěng ěr ī īn īng ń ň ō ōng ōu ū ūn ǎ ǎi ǎn ǎng ǎo ǐ ǐn ǐng ǒ ǒng ǒu',
  'ǔ ǔn ǘ ǚ ǜ ǹ ḿ',
].join(' ')

const MODEL_TOKENS = parseTokensFile(
  ['<blk> 0', '<sos/eos> 1', '<unk> 2', ...MODEL_TOKEN_NAMES.split(' ').map((token, i) => `${token} ${i + 3}`)].join('\n'),
)

const SAMPLE_LEXICON = parseLexiconFile([
  'HEY HH EY1',
  'JARVIS JH AA1 R V AH0 S',
  'LIGHT L AY1 T',
  'UP AH1 P',
  'LOVELY L AH1 V L IY0',
  'CHILD CH AY1 L D',
  'WAKE-UP W EY1 K AH1 P',
  "ALICE'S AE1 L AH0 S AH0 Z",
].join('\n'))

test('falls back to the default wake word when empty or punctuation-only', () => {
  for (const input of ['', '   ', undefined, null, ',,,', '，；。！']) {
    const compiled = compileWakeWords(input, { tokens: MODEL_TOKENS, lexicon: SAMPLE_LEXICON })
    assert.equal(compiled.normalized, DEFAULT_WAKE_WORD)
    assert.equal(compiled.keywordsText, `${DEFAULT_WAKE_WORD_LINE}\n`)
  }
})

test('compiles all 8,105 characters in HANZI_BY_PINYIN using real model tokens', () => {
  let count = 0
  for (const chars of Object.values(HANZI_BY_PINYIN)) {
    for (const ch of chars) {
      count += 1
      const compiled = compileWakeWords(ch, { tokens: MODEL_TOKENS })
      const line = compiled.keywordsText.trim()
      const atIndex = line.lastIndexOf(' @')
      assert.ok(atIndex > 0, `expected @label for ${ch}: ${line}`)
      const emitted = line.slice(0, atIndex).split(' ')
      assert.ok(emitted.length >= 1, `expected tokens for ${ch}`)
      for (const token of emitted) {
        assert.equal(MODEL_TOKENS.has(token), true, `unexpected token "${token}" for ${ch}`)
      }
    }
  }
  assert.equal(count, 8105)
})

test('compiles Chinese Hanzi phrases including common neutral-tone words', () => {
  const cases = [
    ['你好千问', 'n ǐ h ǎo q iān w èn @你好千问'],
    ['小爱同学', 'x iǎo ài t óng x ué @小爱同学'],
    ['文森特卡索', 'w én s ēn t è k ǎ s uǒ @文森特卡索'],
    ['周望军', 'zh ōu w àng j ūn @周望军'],
    ['朱丽楠', 'zh ū l ì n án @朱丽楠'],
    ['蒋友伯', 'j iǎng y ǒu b ó @蒋友伯'],
    ['女儿', 'n ǚ ér @女儿'],
    ['法国', 'f ǎ g uó @法国'],
    ['见面会', 'j iàn m iàn h uì @见面会'],
    ['落实', 'l uò sh í @落实'],
    ['好的', 'h ǎo d e @好的'],
    ['你好啊', 'n ǐ h ǎo a @你好啊'],
    ['小团子', 'x iǎo t uán z i @小团子'],
    ['听见了吗', 't īng j iàn l e m a @听见了吗'],
    ['醒醒吧', 'x ǐng x ǐng b a @醒醒吧'],
    ['怎么了', 'z ěn m e l e @怎么了'],
  ]
  for (const [phrase, expected] of cases) {
    const compiled = compileWakeWords(phrase, { tokens: MODEL_TOKENS, lexicon: SAMPLE_LEXICON })
    assert.equal(compiled.keywordsText, `${expected}\n`, phrase)
  }
})

test('supports numbered pinyin (with or without spaces) and tone-marked pinyin including NFD', () => {
  assert.deepEqual(pinyinToTokens('ni3', { tokens: MODEL_TOKENS }), ['n', 'ǐ'])
  assert.deepEqual(pinyinToTokens('nv3', { tokens: MODEL_TOKENS }), ['n', 'ǚ'])
  assert.deepEqual(pinyinToTokens('lv4', { tokens: MODEL_TOKENS }), ['l', 'ǜ'])
  assert.deepEqual(pinyinToTokens('lve4', { tokens: MODEL_TOKENS }), ['l', 'üè'])
  assert.deepEqual(pinyinToTokens('lu:4', { tokens: MODEL_TOKENS }), ['l', 'ǜ'])
  assert.deepEqual(pinyinToTokens('ju1', { tokens: MODEL_TOKENS }), ['j', 'ū'])
  assert.deepEqual(pinyinToTokens('jü1', { tokens: MODEL_TOKENS }), ['j', 'ū'])
  assert.deepEqual(pinyinToTokens('er2', { tokens: MODEL_TOKENS }), ['ér'])
  assert.deepEqual(pinyinToTokens('de5', { tokens: MODEL_TOKENS }), ['d', 'e'])
  assert.equal(pinyinToTokens('qwen', { tokens: MODEL_TOKENS }), null)
  assert.equal(pinyinToTokens('de', { tokens: MODEL_TOKENS }), null)
  assert.deepEqual(pinyinToTokens('de', { tokens: MODEL_TOKENS, allowNeutral: true }), ['d', 'e'])

  assert.equal(
    compileWakeWords('ni3hao3 qian1 wen4', { tokens: MODEL_TOKENS }).keywordsText,
    'n ǐ h ǎo q iān w èn @ni3hao3_qian1_wen4\n',
  )
  assert.equal(
    compileWakeWords('nǐ ha\u030co'.normalize('NFD'), { tokens: MODEL_TOKENS }).keywordsText,
    'n ǐ h ǎo @nǐ_hǎo\n',
  )
})

test('compiles English and mixed Chinese-English phrases using en.phone', () => {
  const compiled = compileWakeWords('「Hey Jarvis!」, 你好 Jarvis，WAKE-UP', {
    tokens: MODEL_TOKENS,
    lexicon: SAMPLE_LEXICON,
  })
  assert.deepEqual(compiled.phrases, ['Hey Jarvis', '你好 Jarvis', 'WAKE-UP'])
  assert.equal(compiled.keywordsText, [
    'HH EY1 JH AA1 R V AH0 S @Hey_Jarvis',
    'n ǐ h ǎo JH AA1 R V AH0 S @你好_Jarvis',
    'W EY1 K AH1 P @WAKE-UP',
    '',
  ].join('\n'))
})

test('normalizes separators, whitespace, and case-insensitive duplicates', () => {
  assert.equal(
    normalizeWakeWord('  你好小智！ ； Hey   Jarvis, hey jarvis\n小爱同学。 '),
    '你好小智, Hey Jarvis, 小爱同学',
  )
})

test('validates raw sherpa-onnx token lines, synthesizes missing labels, and enforces safe metadata', () => {
  assert.equal(
    compileWakeWords('L AY1 T AH1 P @LIGHT_UP :1.5 #0.35', { tokens: MODEL_TOKENS }).keywordsText,
    'L AY1 T AH1 P :1.5 #0.35 @LIGHT_UP\n',
  )
  assert.equal(
    compileWakeWords('x iǎo ài t óng x ué :2.0 #0.6 @小爱同学', { tokens: MODEL_TOKENS }).keywordsText,
    'x iǎo ài t óng x ué :2.0 #0.6 @小爱同学\n',
  )
  assert.equal(
    compileWakeWords('L AY1 T AH1 P', { tokens: MODEL_TOKENS }).keywordsText,
    'L AY1 T AH1 P @L_AY1_T_AH1_P\n',
  )
  assert.equal(
    compileWakeWords('n ǐ h ǎo :1.5 #0.3', { tokens: MODEL_TOKENS }).keywordsText,
    'n ǐ h ǎo :1.5 #0.3 @n_ǐ_h_ǎo\n',
  )
  for (const [input, pattern] of [
    ['INVALID_TOK @bad', /不支持的音素或标记/],
    ['<blk> L @bad', /不支持的音素或标记/],
    ['L AY1 @a @b', /只能包含一个 @ 标签/],
    ['n ǐ @hi :1.5 :2.0', /只能包含一个 :score 参数/],
    ['n ǐ @hi #0.5 #0.2', /只能包含一个 #threshold 参数/],
    ['L AY1 :1.5 T AH1 P', /必须位于标签和参数之前/],
    ['n ǐ @"你好"', /不能包含引号、反斜杠、空白或控制字符/],
    ['n ǐ @a\\b', /不能包含引号、反斜杠、空白或控制字符/],
    ['n ǐ @a@b', /不能包含引号、反斜杠、空白或控制字符/],
    ['n ǐ @hi :1e100', /参数无效/],
    ['n ǐ @hi :0x10', /参数无效/],
    ['n ǐ @hi :25', /参数无效/],
    ['n ǐ @hi :0', /参数无效/],
    ['L AY1 @bad #1.5', /参数无效/],
    ['L AY1 @bad #.5', /参数无效/],
    ['L AY1 @', /@ 标签不能为空/],
    ['hey@jarvis', /不支持的字符/],
  ]) {
    assert.throws(
      () => compileWakeWords(input, { tokens: MODEL_TOKENS }),
      pattern,
      input,
    )
  }
})

test('rejects unknown English words, missing lexicon without empty output, invalid chars, and oversized lists', () => {
  assert.equal(validateWakeWordSetting('hey qwen'), 'hey qwen')
  assert.throws(
    () => compileWakeWords('hey qwen', { tokens: MODEL_TOKENS, lexicon: null }),
    /缺少英文词典/,
  )
  assert.throws(
    () => compileWakeWords('hey qwen', { tokens: MODEL_TOKENS, lexicon: SAMPLE_LEXICON }),
    /英文词典中未收录「qwen」/,
  )
  assert.throws(
    () => compileWakeWords('12345', { tokens: MODEL_TOKENS, lexicon: SAMPLE_LEXICON }),
    /不支持的字符/,
  )
  assert.throws(
    () => compileWakeWords('你好\x00千问', { tokens: MODEL_TOKENS, lexicon: SAMPLE_LEXICON }),
    /控制字符/,
  )
  const tooMany = Array.from({ length: MAX_WAKE_WORDS + 1 }, (_, i) => `你好${'一二三四五六七八九'[i]}`).join(',')
  assert.throws(
    () => compileWakeWords(tooMany, { tokens: MODEL_TOKENS, lexicon: SAMPLE_LEXICON }),
    /数量不能超过/,
  )
  assert.throws(
    () => compileWakeWords('你'.repeat(65), { tokens: MODEL_TOKENS, lexicon: SAMPLE_LEXICON }),
    /长度不能超过/,
  )
})
