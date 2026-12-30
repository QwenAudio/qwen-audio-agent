import { HANZI_BY_PINYIN } from './hanzi-pinyin-data.mjs'

export const DEFAULT_WAKE_WORD = '你好千问'
export const DEFAULT_WAKE_WORD_LINE = 'n ǐ h ǎo q iān w èn @你好千问'
export const MAX_WAKE_WORDS = 8
export const MAX_WAKE_WORD_LENGTH = 64
export const MAX_RAW_WAKE_WORD_LENGTH = 160
export const MAX_KEYWORD_SCORE = 20

const SPECIAL_TOKENS = new Set(['<blk>', '<sos/eos>', '<unk>'])
const INITIALS = [
  'zh', 'ch', 'sh',
  'b', 'p', 'm', 'f', 'd', 't', 'n', 'l',
  'g', 'k', 'h', 'j', 'q', 'x', 'r', 'z', 'c', 's', 'y', 'w',
]
const CMU_PHONES = new Set([
  'AA0', 'AA1', 'AA2', 'AE0', 'AE1', 'AE2', 'AH0', 'AH1', 'AH2',
  'AO0', 'AO1', 'AO2', 'AW0', 'AW1', 'AW2', 'AY0', 'AY1', 'AY2',
  'B', 'CH', 'D', 'DH', 'EH0', 'EH1', 'EH2', 'ER0', 'ER1', 'ER2',
  'EY0', 'EY1', 'EY2', 'F', 'G', 'HH', 'IH0', 'IH1', 'IH2',
  'IY0', 'IY1', 'IY2', 'JH', 'K', 'L', 'M', 'N', 'NG',
  'OW0', 'OW1', 'OW2', 'OY0', 'OY1', 'OY2', 'P', 'R', 'S', 'SH',
  'T', 'TH', 'UH0', 'UH1', 'UH2', 'UW0', 'UW1', 'UW2',
  'V', 'W', 'Y', 'Z', 'ZH',
])

const TONE_MARKS = {
  a: ['ā', 'á', 'ǎ', 'à'],
  e: ['ē', 'é', 'ě', 'è'],
  i: ['ī', 'í', 'ǐ', 'ì'],
  o: ['ō', 'ó', 'ǒ', 'ò'],
  u: ['ū', 'ú', 'ǔ', 'ù'],
  ü: ['ǖ', 'ǘ', 'ǚ', 'ǜ'],
  n: ['n', 'ń', 'ň', 'ǹ'],
  m: ['m', 'ḿ', 'm', 'm'],
}
const TONE_MARK_PATTERN = /[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜńňǹḿ]/
const HANZI_PATTERN = /^\p{Script=Han}$/u
const CONTROL_CHAR_PATTERN = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/
const SEPARATOR_PATTERN = /[,，;；、\r\n]+/
const EDGE_PUNCTUATION_PATTERN = /^[。！？!?“”"「」『』]+|[。！？!?“”"「」『』]+$/g
const RAW_LABEL_MARKER_PATTERN = /(?:^|\s)@/
const UNSAFE_LABEL_PATTERN = /["\\@\s\x00-\x1f\x7f]/
const DECIMAL_PATTERN = /^(?:0|[1-9]\d*)(?:\.\d+)?$/
const SEGMENT_PATTERN = /\p{Script=Han}|[A-Za-zÀ-ÿāáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜńňǹḿüÜ]+(?::[1-5]|[1-5])|[A-Za-zÀ-ÿāáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜńňǹḿüÜ]+(?:['-][A-Za-z']+)*|\S+/gu
const NUMBERED_PINYIN_PATTERN = /^([a-zü:]+)([0-5])$/
const NEUTRAL_PINYIN_PATTERN = /^[a-zü]+$/
const ENGLISH_WORD_PATTERN = /^[A-Za-z][A-Za-z'-]*$/

const HANZI_TO_PINYIN = new Map()
const KNOWN_PINYIN_FINALS = new Set()

for (const [syllable, chars] of Object.entries(HANZI_BY_PINYIN)) {
  for (const ch of chars) {
    if (!HANZI_TO_PINYIN.has(ch)) HANZI_TO_PINYIN.set(ch, syllable)
  }
  let final = syllable
  for (const initial of INITIALS) {
    if (syllable.startsWith(initial) && syllable.length > initial.length) {
      final = syllable.slice(initial.length)
      break
    }
  }
  KNOWN_PINYIN_FINALS.add(final)
}

function stripTones(text) {
  let out = ''
  for (const ch of text) {
    let replaced = ch
    for (const [base, marked] of Object.entries(TONE_MARKS)) {
      if (marked.includes(ch)) {
        replaced = base
        break
      }
    }
    out += replaced
  }
  return out
}

function applyTone(syllable, tone) {
  if (tone < 1 || tone > 4) return syllable
  const index = tone - 1
  if (syllable.includes('a')) return syllable.replace('a', TONE_MARKS.a[index])
  if (syllable.includes('e')) return syllable.replace('e', TONE_MARKS.e[index])
  if (syllable.includes('ou')) return syllable.replace('o', TONE_MARKS.o[index])
  const chars = [...syllable]
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const ch = chars[i]
    if (ch === 'i' || ch === 'u' || ch === 'ü' || ch === 'o') {
      chars[i] = TONE_MARKS[ch][index]
      return chars.join('')
    }
  }
  if (syllable === 'n' || syllable === 'ng') {
    return syllable.replace('n', TONE_MARKS.n[index])
  }
  if (syllable === 'm') {
    return syllable.replace('m', TONE_MARKS.m[index])
  }
  return syllable
}

function cleanPhrase(raw) {
  let text = String(raw ?? '').normalize('NFC').trim().replace(/\s+/g, ' ')
  if (!text) return ''
  if (!RAW_LABEL_MARKER_PATTERN.test(text)) {
    text = text.replace(EDGE_PUNCTUATION_PATTERN, '').trim().replace(/\s+/g, ' ')
  }
  return text
}

export function splitWakeWords(value) {
  const raw = String(value ?? '')
  const seen = new Set()
  const phrases = []
  for (const part of raw.split(SEPARATOR_PATTERN)) {
    const cleaned = cleanPhrase(part)
    if (!cleaned) continue
    const key = cleaned.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    phrases.push(cleaned)
  }
  return phrases.length ? phrases : [DEFAULT_WAKE_WORD]
}

export function normalizeWakeWord(value) {
  return splitWakeWords(value).join(', ')
}

export function parseTokensFile(content) {
  const tokens = new Set()
  for (const line of String(content ?? '').split(/\r?\n/)) {
    const token = line.trim().split(/\s+/)[0]
    if (!token || SPECIAL_TOKENS.has(token)) continue
    tokens.add(token)
  }
  return tokens
}

export function parseLexiconFile(content) {
  const lexicon = new Map()
  for (const line of String(content ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parts = trimmed.split(/\s+/)
    if (parts.length < 2) continue
    const word = parts[0].toUpperCase()
    if (!lexicon.has(word)) lexicon.set(word, parts.slice(1))
  }
  return lexicon
}

export function pinyinToTokens(input, { tokens = null, allowNeutral = false } = {}) {
  let normalized = String(input ?? '').trim().toLowerCase().normalize('NFC')
  if (!normalized) return null
  normalized = normalized.replace(/u:/g, 'ü').replace(/v/g, 'ü')
  let syllable = ''
  const numbered = normalized.match(NUMBERED_PINYIN_PATTERN)
  if (numbered) {
    const base = stripTones(numbered[1]).replace(/([jqxy])ü/g, '$1u')
    const tone = Number(numbered[2])
    syllable = tone >= 1 && tone <= 4 ? applyTone(base, tone) : base
  } else if (TONE_MARK_PATTERN.test(normalized)) {
    syllable = normalized.replace(/([jqxy])([ǖǘǚǜ])/g, (_match, initial, vowel) => {
      const idx = TONE_MARKS.ü.indexOf(vowel)
      return `${initial}${idx >= 0 ? TONE_MARKS.u[idx] : vowel}`
    })
  } else if (allowNeutral && NEUTRAL_PINYIN_PATTERN.test(normalized)) {
    // Only internal Hanzi lookup enables neutral-tone parsing so ASCII English
    // words never silently fall back to untoned Mandarin syllables.
    syllable = normalized.replace(/([jqxy])ü/g, '$1u')
  } else {
    return null
  }
  const hasToken = token => (
    tokens
      ? tokens.has(token)
      : INITIALS.includes(token) || KNOWN_PINYIN_FINALS.has(token)
  )
  for (const initial of INITIALS) {
    if (syllable.startsWith(initial) && syllable.length > initial.length) {
      const final = syllable.slice(initial.length)
      if (hasToken(initial) && hasToken(final)) return [initial, final]
    }
  }
  return hasToken(syllable) ? [syllable] : null
}

function parseRawLine(phrase) {
  const parts = phrase.split(/\s+/).filter(Boolean)
  const core = []
  let label = ''
  let score = ''
  let threshold = ''
  let seenMeta = false
  for (const part of parts) {
    if (part.startsWith('@')) {
      if (label) throw new Error('唤醒词音素行只能包含一个 @ 标签')
      label = part
      seenMeta = true
    } else if (part.startsWith(':')) {
      if (score) throw new Error('唤醒词音素行只能包含一个 :score 参数')
      score = part
      seenMeta = true
    } else if (part.startsWith('#')) {
      if (threshold) throw new Error('唤醒词音素行只能包含一个 #threshold 参数')
      threshold = part
      seenMeta = true
    } else {
      if (seenMeta) throw new Error('唤醒词音素必须位于标签和参数之前')
      core.push(part)
    }
  }
  return { core, label, score, threshold }
}

function isRawTokenPhrase(phrase, tokens) {
  if (RAW_LABEL_MARKER_PATTERN.test(phrase)) return true
  const parts = phrase.split(/\s+/).filter(Boolean)
  const core = parts.filter(part => (
    !part.startsWith(':') && !part.startsWith('#') && !part.startsWith('@')
  ))
  if (core.length < 2) return false
  if (tokens) return core.every(token => tokens.has(token))
  const looksLikeToken = token => (
    CMU_PHONES.has(token)
    || INITIALS.includes(token)
    || (TONE_MARK_PATTERN.test(token) && KNOWN_PINYIN_FINALS.has(token))
  )
  return (
    core.every(looksLikeToken)
    && core.some(token => CMU_PHONES.has(token) || TONE_MARK_PATTERN.test(token))
  )
}

function validateModifier(modifier, max) {
  const rawNumber = modifier.slice(1)
  if (!DECIMAL_PATTERN.test(rawNumber)) {
    throw new Error(`唤醒词参数无效：${modifier}`)
  }
  const number = Number(rawNumber)
  if (!Number.isFinite(number) || number <= 0 || number > max) {
    throw new Error(`唤醒词参数无效：${modifier}`)
  }
}

function compileRawLine(phrase, tokens) {
  const { core, label, score, threshold } = parseRawLine(phrase)
  if (!core.length) {
    throw new Error('唤醒词音素序列不能为空')
  }
  if (score) validateModifier(score, MAX_KEYWORD_SCORE)
  if (threshold) validateModifier(threshold, 1)
  for (const token of core) {
    const valid = tokens
      ? tokens.has(token)
      : CMU_PHONES.has(token) || INITIALS.includes(token) || KNOWN_PINYIN_FINALS.has(token)
    if (!valid) {
      throw new Error(`唤醒词包含不支持的音素或标记：${token}`)
    }
  }
  let finalLabel = ''
  if (label) {
    finalLabel = label.slice(1)
    if (!finalLabel) throw new Error('唤醒词 @ 标签不能为空')
    if (UNSAFE_LABEL_PATTERN.test(finalLabel)) {
      throw new Error('唤醒词 @ 标签不能包含引号、反斜杠、空白或控制字符')
    }
  } else {
    // sherpa-onnx emits an empty keyword string when @label is omitted;
    // synthesize one so detector.accept() never drops real detections.
    finalLabel = core.join('_')
    if (UNSAFE_LABEL_PATTERN.test(finalLabel)) {
      throw new Error('唤醒词 @ 标签不能包含引号、反斜杠、空白或控制字符')
    }
  }
  return [
    ...core,
    ...(score ? [score] : []),
    ...(threshold ? [threshold] : []),
    `@${finalLabel}`,
  ].join(' ')
}

function labelForPhrase(phrase) {
  const sanitized = phrase
    .replace(/[@:#"\\]+/g, '')
    .trim()
    .replace(/\s+/g, '_')
  return sanitized || 'wake_word'
}

function compileNaturalPhrase(phrase, { tokens, lexicon, allowDeferredEnglish }) {
  const segments = phrase.match(SEGMENT_PATTERN) || []
  if (!segments.length) {
    throw new Error('唤醒词不能为空')
  }
  // Reject invalid characters before lexicon lookups so inputs like hey@jarvis
  // always surface a character error even when en.phone is absent.
  for (const segment of segments) {
    if (HANZI_PATTERN.test(segment)) continue
    const lower = segment.normalize('NFC').toLowerCase()
    if (TONE_MARK_PATTERN.test(lower) || NUMBERED_PINYIN_PATTERN.test(lower.replace(/u:/g, 'ü').replace(/v/g, 'ü'))) continue
    if (!ENGLISH_WORD_PATTERN.test(segment)) {
      throw new Error(`唤醒词包含不支持的字符：${segment}`)
    }
  }
  const emitted = []
  for (const segment of segments) {
    if (HANZI_PATTERN.test(segment)) {
      const syllable = HANZI_TO_PINYIN.get(segment)
      if (!syllable) {
        throw new Error(`暂不支持汉字「${segment}」，请改用带声调拼音或音素`)
      }
      const mapped = pinyinToTokens(syllable, { tokens, allowNeutral: true })
      if (!mapped) {
        throw new Error(`暂不支持汉字「${segment}」，请改用带声调拼音或音素`)
      }
      emitted.push(...mapped)
      continue
    }
    const lower = segment.normalize('NFC').toLowerCase()
    if (TONE_MARK_PATTERN.test(lower) || NUMBERED_PINYIN_PATTERN.test(lower.replace(/u:/g, 'ü').replace(/v/g, 'ü'))) {
      const mapped = pinyinToTokens(segment, { tokens })
      if (!mapped) {
        throw new Error(`无法识别拼音：${segment}`)
      }
      emitted.push(...mapped)
      continue
    }
    if (!ENGLISH_WORD_PATTERN.test(segment)) {
      throw new Error(`唤醒词包含不支持的字符：${segment}`)
    }
    if (lexicon) {
      const phones = lexicon.get(segment.toUpperCase())
      if (!phones?.length) {
        throw new Error(`英文词典中未收录「${segment}」，请换一个常用词或改用音素`)
      }
      for (const phone of phones) {
        if (tokens && !tokens.has(phone)) {
          throw new Error(`唤醒词包含不支持的音素或标记：${phone}`)
        }
      }
      emitted.push(...phones)
    } else if (!allowDeferredEnglish) {
      throw new Error('当前唤醒词模型缓存缺少英文词典（en.phone），请重新下载模型或改用中文、拼音、音素')
    }
  }
  if (!allowDeferredEnglish && !emitted.length) {
    throw new Error('唤醒词不能为空')
  }
  if (tokens) {
    for (const token of emitted) {
      if (!tokens.has(token)) {
        throw new Error(`唤醒词包含不支持的音素或标记：${token}`)
      }
    }
  }
  return `${emitted.join(' ')} @${labelForPhrase(phrase)}`
}

function processWakeWords(value, {
  tokens = null,
  lexicon = null,
  allowDeferredEnglish = false,
} = {}) {
  const raw = String(value ?? '')
  if (CONTROL_CHAR_PATTERN.test(raw)) {
    throw new Error('唤醒词不能包含控制字符')
  }
  const phrases = splitWakeWords(raw)
  if (phrases.length > MAX_WAKE_WORDS) {
    throw new Error(`唤醒词数量不能超过 ${MAX_WAKE_WORDS} 个`)
  }
  const lines = []
  for (const phrase of phrases) {
    const isRaw = isRawTokenPhrase(phrase, tokens)
    const maxLen = isRaw ? MAX_RAW_WAKE_WORD_LENGTH : MAX_WAKE_WORD_LENGTH
    if (phrase.length > maxLen) {
      throw new Error(`单个唤醒词长度不能超过 ${maxLen} 个字符`)
    }
    lines.push(
      isRaw
        ? compileRawLine(phrase, tokens)
        : compileNaturalPhrase(phrase, { tokens, lexicon, allowDeferredEnglish }),
    )
  }
  return {
    phrases,
    normalized: phrases.join(', '),
    keywordsText: allowDeferredEnglish ? '' : `${lines.join('\n')}\n`,
  }
}

export function compileWakeWords(value, {
  tokens = null,
  lexicon = null,
} = {}) {
  return processWakeWords(value, {
    tokens,
    lexicon,
    allowDeferredEnglish: false,
  })
}

export function validateWakeWordSetting(value) {
  return processWakeWords(value, { allowDeferredEnglish: true }).normalized
}
