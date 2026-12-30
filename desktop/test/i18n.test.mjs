import assert from 'node:assert/strict'
import test from 'node:test'
import {
  desktopTranslator,
  effectiveDesktopLanguage,
  localizeDesktopError,
  normalizeDesktopLanguage,
} from '../src/i18n.mjs'

test('normalizes desktop language settings and follows the system locale', () => {
  assert.equal(normalizeDesktopLanguage('en-US'), 'en')
  assert.equal(normalizeDesktopLanguage('zh-TW'), 'zh-CN')
  assert.equal(normalizeDesktopLanguage('unknown'), 'auto')
  assert.equal(effectiveDesktopLanguage('auto', 'zh-CN'), 'zh-CN')
  assert.equal(effectiveDesktopLanguage('auto', 'en-US'), 'en')
  assert.equal(effectiveDesktopLanguage('en', 'zh-CN'), 'en')
})

test('localizes common main-process errors for the English settings UI', () => {
  const english = desktopTranslator('en')
  assert.equal(
    localizeDesktopError('目录不存在：C:\\node', english),
    'Directory does not exist: C:\\node',
  )
  assert.equal(
    localizeDesktopError('请先填写 DashScope API Key', english),
    'Enter a DashScope API Key first',
  )
  assert.equal(
    localizeDesktopError('英文词典中未收录「qwen」，请换一个常用词或改用音素', english),
    '“qwen” is not in the English dictionary. Choose a common word or use raw tokens.',
  )
  assert.equal(
    localizeDesktopError('唤醒词数量不能超过 8 个', english),
    'No more than 8 wake words are supported',
  )
  assert.equal(
    localizeDesktopError('唤醒词 @ 标签不能包含引号、反斜杠、空白或控制字符', english),
    'Wake word @ label cannot contain quotes, backslashes, whitespace, or control characters',
  )
  assert.equal(
    localizeDesktopError('唤醒词音素必须位于标签和参数之前', english),
    'Wake word tokens must appear before the @ label and parameters',
  )
})

test('translates desktop settings text while preserving product names', () => {
  const english = desktopTranslator('en')
  assert.equal(english('设置'), 'Settings')
  assert.equal(english('麦克风快捷键'), 'Microphone shortcut')
  assert.equal(english('唤醒词'), 'Wake word')
  assert.equal(english('恢复默认唤醒词'), 'Restore default wake word')
  assert.equal(english('休眠后说出“{wakeWord}”即可唤醒', { wakeWord: '小爱同学' }), 'Say “小爱同学” to wake after sleeping')
  assert.equal(english('后台 Agent'), 'Backend Agent')
  assert.equal(english('面壁智能'), 'ModelBest')
  assert.equal(english('火山引擎'), 'Volcengine')
  assert.equal(english('供应商'), 'Provider')
  assert.equal(english('由服务端配置'), 'Managed by the service')
  assert.equal(english('应用程序'), 'Application')
  assert.equal(english('应用'), 'Apply')
  assert.equal(english('Qwen Audio'), 'Qwen Audio')
  assert.equal(desktopTranslator('zh-CN')('设置'), '设置')
})
