import { closeSync, fsyncSync, mkdirSync, openSync, chmodSync, readFileSync, writeSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { parseEnv } from 'node:util'
import {
  replaceFileSync,
  withFileTransaction,
} from '../../shared/file-transaction-lock.mjs'
import {
  normalizeRealtimeProvider,
  realtimeModelCatalog,
  resolveRealtimeModelProfile,
} from '../../shared/realtime-provider-catalog.mjs'
import { isolateRealtimeCredentials, mergeRealtimeEnvironment, mergeRealtimeSettings, realtimeSettingsFromEnvironment } from '../../shared/realtime-provider-definitions.mjs'

export const GATEWAY_RESTART_FOLLOW_UP = '配置已更新；请执行 qwenaudio gateway restart 使 Gateway 使用新模型'

function configText(path) {
  try { return readFileSync(path, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return ''
    throw error
  }
}

export function resolveConfigModel(env = {}, content = '') {
  return realtimeSettingsFromEnvironment(mergeRealtimeEnvironment(parseEnv(content), env)).realtimeModel
}

export function assertKnownRealtimeModel(model, provider = 'dashscope') {
  const profile = resolveRealtimeModelProfile(model, provider)
  if (!realtimeModelCatalog(provider)?.profiles.some(item => item.id === model)) {
    throw new Error(`不支持的 Realtime 模型：${model}；请选择列表中的受支持模型`)
  }
  return profile
}

export function updateRealtimeModelConfig(configPath, model, {
  fsyncDirectory = true,
  env = {},
} = {}) {
  return withFileTransaction(configPath, () => updateRealtimeModelConfigUnlocked(
    configPath,
    model,
    { fsyncDirectory, env },
  ))
}

function updateRealtimeModelConfigUnlocked(configPath, model, {
  fsyncDirectory,
  env,
}) {
  const existing = configText(configPath)
  const saved = parseEnv(existing)
  const values = mergeRealtimeEnvironment(saved, env)
  const provider = normalizeRealtimeProvider(values.QWEN_AUDIO_REALTIME_PROVIDER)
  const profile = assertKnownRealtimeModel(model, provider)
  const environment = realtimeModelCatalog(provider).environment
  const assignments = new Map([
    [environment, model],
  ])
  const savedSettings = realtimeSettingsFromEnvironment(saved)
  // Compare the durable configuration, not just an environment override that
  // may already select the new model while config.env still has the old URL.
  const before = savedSettings.realtimeProvider === provider
    ? savedSettings : realtimeSettingsFromEnvironment(values)
  const previousProfile = resolveRealtimeModelProfile(before.realtimeModel, provider)
  const isolate = isolateRealtimeCredentials(previousProfile, profile)
  if (isolate || (previousProfile.adapter && previousProfile.adapter !== profile.adapter)) {
    if (isolate) assignments.set('QWEN_AUDIO_REALTIME_API_KEY', '')
    const next = mergeRealtimeSettings(before, { realtimeModel: model })
    assignments.set('QWEN_AUDIO_REALTIME_URL', next.realtimeUrl)
    assignments.set('QWEN_AUDIO_REALTIME_VOICE', next.realtimeVoice)
    // The old Realtime-only alias is not read by Live. Migrate only a key
    // already saved in this file; never persist a process-environment secret.
    if (provider === 'openai' && savedSettings.realtimeProvider === provider
      && Object.hasOwn(saved, 'GPT_LIVE_API_KEY')
      && !Object.hasOwn(saved, 'QWEN_AUDIO_REALTIME_API_KEY')
      && !Object.hasOwn(saved, 'OPENAI_API_KEY')
      && savedSettings.realtimeApiKey) {
      const original = [...existing.matchAll(/^[ \t]*(?:export[ \t]+)?GPT_LIVE_API_KEY[ \t]*=([^\r\n]*)/gm)].at(-1)?.[1]
      if (original === undefined || parseEnv(`VALUE=${original}`).VALUE !== saved.GPT_LIVE_API_KEY) {
        throw new Error('无法安全迁移 GPT_LIVE_API_KEY；请先将其保存为 QWEN_AUDIO_REALTIME_API_KEY')
      }
      // Preserve literal quoting and comments instead of writing a parsed
      // credential as a bare value (where a # would start a comment).
      assignments.set('QWEN_AUDIO_REALTIME_API_KEY', original)
    }
  }
  if (savedSettings.realtimeProvider === provider
    && saved.QWEN_AUDIO_REALTIME_PROVIDER && saved.QWEN_AUDIO_REALTIME_PROVIDER !== provider) {
    assignments.set('QWEN_AUDIO_REALTIME_PROVIDER', provider)
  }
  const newline = existing.includes('\r\n') ? '\r\n' : '\n'
  const lines = existing ? existing.split(/\r?\n/) : []
  if (lines.at(-1) === '') lines.pop()
  const replaced = new Set()
  const normalized = []
  for (const current of lines) {
    const match = current.match(/^\s*([A-Z][A-Z0-9_]*)\s*=.*$/)
    const key = match?.[1]
    if (!assignments.has(key)) {
      normalized.push(current)
      continue
    }
    if (!replaced.has(key)) normalized.push(`${key}=${assignments.get(key)}`)
    replaced.add(key)
  }
  for (const [key, value] of assignments) {
    if (!replaced.has(key)) normalized.push(`${key}=${value}`)
  }
  const updated = `${normalized.join(newline)}${newline}`
  const directory = dirname(configPath)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const tempPath = resolve(directory, `.config.env.${process.pid}.${randomUUID()}.tmp`)
  const fd = openSync(tempPath, 'wx', 0o600)
  try {
    chmodSync(tempPath, 0o600)
    writeSync(fd, updated, 0, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  replaceFileSync(tempPath, configPath)
  if (fsyncDirectory) {
    try {
      const directoryFd = openSync(directory, 'r')
      try { fsyncSync(directoryFd) } finally { closeSync(directoryFd) }
    } catch {}
  }
  return {
    model,
    profile,
    environment,
    configPath,
  }
}

export function showConfig({ configPath, env = {}, content = configText(configPath) }) {
  const values = mergeRealtimeEnvironment(parseEnv(content), env)
  const provider = normalizeRealtimeProvider(values.QWEN_AUDIO_REALTIME_PROVIDER)
  const catalog = realtimeModelCatalog(provider)
  const model = resolveConfigModel(env, content)
  return [
    `Realtime 前台：${provider}`,
    `Realtime 模型：${model || '由上游服务配置'}`,
    ...(catalog ? [
      '可用 Realtime 模型：',
      ...catalog.profiles.map(profile => `- ${profile.id}（${profile.label}）`),
    ] : []),
  ].join('\n')
}
