export const computerKeys = {
  computerFastModel: 'QWEN_AUDIO_COMPUTER_FAST_MODEL',
  computerSlowModel: 'QWEN_AUDIO_COMPUTER_SLOW_MODEL',
  computerFastFrames: 'QWEN_AUDIO_COMPUTER_FAST_FRAMES',
  computerSlowFrames: 'QWEN_AUDIO_COMPUTER_SLOW_FRAMES',
  computerBaseUrl: 'QWEN_AUDIO_COMPUTER_BASE_URL',
  computerApiKey: 'QWEN_AUDIO_COMPUTER_API_KEY',
}

export function frameLimit(value, fallback) {
  const n = Number(value ?? fallback)
  if (!Number.isInteger(n) || n < 1 || n > 32) throw Error('截图数量应为 1 到 32 的整数。')
  return n
}

export function computerFields(settings) {
  const result = {}
  for (const field of Object.keys(computerKeys)) {
    if (settings[field] === undefined) continue
    const text = String(settings[field]).trim()
    if (/[\r\n\0]/.test(text)) throw Error('Computer Use 配置不能包含换行。')
    if (field.endsWith('Frames')) result[field] = frameLimit(text)
    else if (field.endsWith('Model') && !text) throw Error('请填写快脑和慢脑的模型名称。')
    else if (field === 'computerBaseUrl' && text) {
      let url
      try { url = new URL(text) } catch { /* validated below */ }
      if (url?.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
        throw Error('请填写不含凭据和参数的 HTTPS 服务地址。')
      }
      result[field] = text.replace(/\/+$/, '')
    } else result[field] = text
  }
  return result
}

export function publicComputerSettings(settings) {
  const { computerApiKey, ...rest } = settings
  const fast = settings.computerFastModel || 'deepseek-v4.1-flash-1214'
  return {
    ...rest, computerFastModel: fast, computerSlowModel: settings.computerSlowModel || fast,
    computerFastFrames: settings.computerFastFrames ?? 5, computerSlowFrames: settings.computerSlowFrames ?? 10,
    computerBaseUrl: settings.computerBaseUrl || '', computerKeyConfigured: Boolean(computerApiKey),
  }
}
