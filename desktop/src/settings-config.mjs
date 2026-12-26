import { computerKeys, computerFields, LEGACY_COMPUTER_MODEL_KEY, readComputerSettings } from '../../shared/computer-settings.mjs'
import { parseEnv } from 'node:util'
import {
  backendDefinition,
  normalizeBackendProtocol,
  resolveBackendOwnership,
} from '../../shared/backend/catalog.mjs'
import { BAILIAN_REUSE_ENV } from '../../shared/backend/bailian-reuse.mjs'
import { VOICE_REUSE_ENV, backendVoiceConnection, voiceReuseMarkerFromEnvironment } from '../../shared/backend/voice-reuse.mjs'
import {
  normalizeOrbSkinId,
  resolveOrbSkinId,
} from '../../shared/orb-skin-catalog.mjs'
import {
  assertRealtimeFrontendModel,
  resolveRealtimeFrontendConfiguration,
} from '../../shared/realtime-provider-catalog.mjs'
import {
  REALTIME_SETTING_FIELDS,
  realtimeRuntimeEnvironment, realtimeSettingsValues, realtimeSettingsFromEnvironment, mergeRealtimeEnvironment, mergeRealtimeSettings,
} from '../../shared/realtime-provider-definitions.mjs'
import { normalizeDesktopLanguage } from './i18n.mjs'
import { BUILTIN_REALTIME_MODEL_CATALOGS } from '../../shared/realtime-model-catalog.mjs'

const BACKEND_NATIVE_PREFERENCES_ENV = 'QWEN_AUDIO_AGENT_BACKEND_NATIVE_PREFERENCES'

const DEFAULTS = {
  gatewayUrl: 'http://127.0.0.1:3101',
  orbStyle: 'fluid',
  orbSkin: 'fluid',
  autoHideSeconds: 60,
  wakeShortcut: 'CommandOrControl+Shift+Space',
  micToggleShortcut: 'CommandOrControl+Shift+M',
  wakeWordEnabled: false,
  ...realtimeSettingsValues(),
  agentProtocol: 'none',
  backendModel: '',
  backendVoiceReuse: '',
  backendNativePreferences: '',
  backendOwnership: 'owned',
  backendUrl: '',
  backendCredential: '',
  nodePath: '',
  language: 'auto',
}

const CLIENT_SETTING_KEYS = {
  gatewayUrl: 'QWEN_AUDIO_AGENT_URL',
  orbStyle: 'QWEN_AUDIO_ORB_STYLE',
  orbSkin: 'QWEN_AUDIO_ORB_SKIN',
  autoHideSeconds: 'QWEN_AUDIO_DESKTOP_AUTO_HIDE_SECONDS',
  wakeShortcut: 'QWEN_AUDIO_DESKTOP_WAKE_SHORTCUT',
  micToggleShortcut: 'QWEN_AUDIO_DESKTOP_MIC_TOGGLE_SHORTCUT',
  wakeWordEnabled: 'QWEN_AUDIO_WAKE_WORD_ENABLED',
  language: 'QWEN_AUDIO_DESKTOP_LANGUAGE',
}

const CLIENT_ENVIRONMENT_KEYS = new Set(Object.values(CLIENT_SETTING_KEYS))

export function clientSettingsPatch(settings) {
  return Object.fromEntries(Object.entries(settings)
    .filter(([key]) => Object.hasOwn(CLIENT_SETTING_KEYS, key)))
}

const SETTING_KEYS = {
  ...computerKeys,
  ...CLIENT_SETTING_KEYS,
  agentProtocol: 'AGENT_PROTOCOL',
  backendModel: 'QWEN_AUDIO_AGENT_BACKEND_MODEL',
  backendVoiceReuse: VOICE_REUSE_ENV,
  backendNativePreferences: BACKEND_NATIVE_PREFERENCES_ENV,
  backendOwnership: 'QWEN_AUDIO_AGENT_BACKEND_OWNERSHIP',
  nodePath: 'QWEN_AUDIO_AGENT_NODE_PATH',
}

function configured(values, key, fallback) {
  return Object.hasOwn(values, key) ? values[key] : fallback
}

function cleanBackendNativePreferences(value) {
  const ids = String(value || '').split(',').map(id => id.trim())
  return [...new Set(ids.filter(id => backendDefinition(id)?.id === id))].sort().join(',')
}

function cleanUrl(value, fallback, label = '地址') {
  const text = String(value || fallback).trim()
  const url = new URL(text)
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error(`${label}只支持 HTTP 或 HTTPS`)
  }
  return url.origin
}

function cleanRealtimeUrl(value, fallback, label = '服务地址') {
  const text = String(value || fallback).trim()
  const url = new URL(text)
  if (!['ws:', 'wss:'].includes(url.protocol)) {
    throw new Error(`${label}只支持 WS 或 WSS`)
  }
  return text.replace(/\/+$/, '')
}

function cleanBackendUrl(value, label = '后台服务地址', protocols = ['http:', 'https:', 'ws:', 'wss:']) {
  const text = String(value || '').trim()
  if (!text) return ''
  const url = new URL(text)
  if (!protocols.includes(url.protocol)) {
    if (!protocols.includes('ws:')) throw new Error('模型 API 地址只支持 HTTP 或 HTTPS')
    throw new Error(`${label}只支持 HTTP、HTTPS、WS 或 WSS`)
  }
  if (url.username || url.password) {
    throw new Error(`${label}不能包含用户名或密码，请使用独立的访问令牌`)
  }
  return text.replace(/\/+$/, '')
}

function backendCredentialEnvironment(backend) {
  return backend?.credentialEnvironment || backend?.externalService?.credentialEnvironment
}

function cleanAgentProtocol(value) {
  const protocol = normalizeBackendProtocol(value)
  if (!protocol) return DEFAULTS.agentProtocol
  if (!backendDefinition(protocol)) {
    throw new Error(`不支持的后台 Agent：${protocol}`)
  }
  return protocol
}

function cleanAutoHideSeconds(value) {
  const seconds = Number(value)
  if (seconds === 0) return 0
  if (!Number.isInteger(seconds) || seconds < 30 || seconds > 3600) {
    return DEFAULTS.autoHideSeconds
  }
  return seconds
}

function cleanShortcut(value, fallback) {
  const shortcut = String(value || fallback).trim()
  if (shortcut === 'CommandOrControl+Space') {
    return fallback
  }
  const parts = shortcut.split('+')
  const key = parts.pop() || ''
  const modifiers = new Set(parts)
  const validModifiers = parts.every(part => (
    ['CommandOrControl', 'Alt', 'Shift'].includes(part)
  )) && modifiers.size === parts.length
  const validKey = (
    key === 'Space'
    || /^[A-Z0-9]$/.test(key)
    || /^F(?:[1-9]|1\d|2[0-4])$/.test(key)
    || ['Up', 'Down', 'Left', 'Right'].includes(key)
  )
  const functionKey = /^F(?:[1-9]|1\d|2[0-4])$/.test(key)
  const hasCommandModifier = (
    modifiers.has('CommandOrControl') || modifiers.has('Alt')
  )
  if (!validModifiers || !validKey || (!functionKey && !hasCommandModifier)) {
    return fallback
  }
  return [
    modifiers.has('CommandOrControl') ? 'CommandOrControl' : '',
    modifiers.has('Alt') ? 'Alt' : '',
    modifiers.has('Shift') ? 'Shift' : '',
    key,
  ].filter(Boolean).join('+')
}

function cleanWakeShortcut(value) {
  return cleanShortcut(value, DEFAULTS.wakeShortcut)
}

function cleanMicToggleShortcut(value) {
  return cleanShortcut(value, DEFAULTS.micToggleShortcut)
}

function encoded(value) {
  const text = String(value ?? '')
  if (/^[A-Za-z0-9_./:@+-]*$/.test(text)) return text
  // These settings are single-line fields. Node's parseEnv does not support
  // JavaScript-style escaping: double quotes expand \\n but preserve \\\\ and \\".
  // Choose a literal delimiter and verify round-trip semantics before saving.
  if (!/[\r\n\0]/.test(text)) {
    for (const quote of ['"', "'", '`']) {
      if (text.includes(quote)) continue
      const result = `${quote}${text}${quote}`
      if (parseEnv(`VALUE=${result}`).VALUE === text) return result
    }
  }
  throw new TypeError('设置值包含无法保存的换行、控制字符或引号组合')
}

function parseRealtimeSettings(values, fallback) {
  return realtimeSettingsFromEnvironment(mergeRealtimeEnvironment(fallback, values))
}

export function hasRealtimeSettingsPatch(settings) {
  return REALTIME_SETTING_FIELDS.some(field => settings[field] !== undefined)
}

function normalizeRealtimeSettings(settings) {
  const values = realtimeSettingsValues(settings)
  return { ...values, realtimeUrl: cleanRealtimeUrl(values.realtimeUrl, '') }
}

// Provider and model changes share the connection migration rules used by
// environment loading and the settings form.
export function mergeSettingsPatch(current = {}, patch = {}) {
  return {
    ...current,
    ...patch,
    ...mergeRealtimeSettings(current, patch),
  }
}

export function parseSettings(content = '', fallback = {}) {
  const values = parseEnv(content)
  const agentProtocol = cleanAgentProtocol(configured(
    values,
    'AGENT_PROTOCOL',
    fallback.AGENT_PROTOCOL || DEFAULTS.agentProtocol,
  ))
  const backend = backendDefinition(agentProtocol)
  const backendVoiceReuse = voiceReuseMarkerFromEnvironment({ ...fallback, ...values })
  // Existing installs already using their backend's own configuration keep that choice.
  const backendNativePreferences = cleanBackendNativePreferences(configured(
    values, BACKEND_NATIVE_PREFERENCES_ENV,
    fallback[BACKEND_NATIVE_PREFERENCES_ENV] ?? (backendVoiceReuse ? '' : agentProtocol),
  ))
  const backendUrl = backend?.baseUrlEnvironment
    ? String(configured(
      values,
      backend.baseUrlEnvironment,
      fallback[backend.baseUrlEnvironment] || '',
    ) || '').trim()
    : ''
  const backendOwnership = backend
    ? resolveBackendOwnership(agentProtocol, {
      baseUrlConfigured: Boolean(backendUrl),
      requestedOwnership: configured(
        values,
        'QWEN_AUDIO_AGENT_BACKEND_OWNERSHIP',
        fallback.QWEN_AUDIO_AGENT_BACKEND_OWNERSHIP || '',
      ),
    })
    : DEFAULTS.backendOwnership
  const credentialEnvironment = backendCredentialEnvironment(backend)
  const backendCredential = credentialEnvironment
    ? String(configured(
      values,
      credentialEnvironment,
      fallback[credentialEnvironment] || '',
    ) || '').trim()
    : ''
  const configuredOrbStyle = configured(
    values,
    'QWEN_AUDIO_ORB_STYLE',
    fallback.QWEN_AUDIO_ORB_STYLE || '',
  )
  const configuredOrbSkin = configured(
    values,
    'QWEN_AUDIO_ORB_SKIN',
    fallback.QWEN_AUDIO_ORB_SKIN || '',
  )
  return {
    ...readComputerSettings(values, fallback),
    gatewayUrl: configured(
      values,
      'QWEN_AUDIO_AGENT_URL',
      fallback.QWEN_AUDIO_AGENT_URL || DEFAULTS.gatewayUrl,
    ) || DEFAULTS.gatewayUrl,
    orbStyle: ['fluid', 'goo'].includes(
      String(configuredOrbStyle).toLowerCase(),
    ) ? String(configuredOrbStyle).toLowerCase() : DEFAULTS.orbStyle,
    // 旧配置只有 QWEN_AUDIO_ORB_STYLE 时自动收敛为 orbSkin。
    orbSkin: resolveOrbSkinId({
      orbSkin: configuredOrbSkin,
      orbStyle: configuredOrbStyle,
    }),
    autoHideSeconds: cleanAutoHideSeconds(configured(
      values,
      'QWEN_AUDIO_DESKTOP_AUTO_HIDE_SECONDS',
      configured(
        values,
        'QWEN_AUDIO_DESKTOP_AUTO_SLEEP_SECONDS',
        fallback.QWEN_AUDIO_DESKTOP_AUTO_HIDE_SECONDS
          ?? fallback.QWEN_AUDIO_DESKTOP_AUTO_SLEEP_SECONDS
          ?? DEFAULTS.autoHideSeconds,
      ),
    )),
    wakeShortcut: cleanWakeShortcut(configured(
      values,
      'QWEN_AUDIO_DESKTOP_WAKE_SHORTCUT',
      fallback.QWEN_AUDIO_DESKTOP_WAKE_SHORTCUT ?? DEFAULTS.wakeShortcut,
    )),
    micToggleShortcut: cleanMicToggleShortcut(configured(
      values,
      'QWEN_AUDIO_DESKTOP_MIC_TOGGLE_SHORTCUT',
      fallback.QWEN_AUDIO_DESKTOP_MIC_TOGGLE_SHORTCUT ?? DEFAULTS.micToggleShortcut,
    )),
    wakeWordEnabled: String(
      configured(
        values,
        'QWEN_AUDIO_WAKE_WORD_ENABLED',
        fallback.QWEN_AUDIO_WAKE_WORD_ENABLED || '',
      ),
    ).toLowerCase() === 'true',
    ...parseRealtimeSettings(values, fallback),
    agentProtocol,
    backendModel: String(configured(
      values,
      'QWEN_AUDIO_AGENT_BACKEND_MODEL',
      fallback.QWEN_AUDIO_AGENT_BACKEND_MODEL || DEFAULTS.backendModel,
    ) || '').trim(),
    backendVoiceReuse,
    backendNativePreferences,
    backendOwnership,
    backendUrl,
    backendCredential,
    nodePath: String(configured(
      values,
      'QWEN_AUDIO_AGENT_NODE_PATH',
      fallback.QWEN_AUDIO_AGENT_NODE_PATH || DEFAULTS.nodePath,
    ) || '').trim(),
    language: normalizeDesktopLanguage(configured(
      values,
      'QWEN_AUDIO_DESKTOP_LANGUAGE',
      fallback.QWEN_AUDIO_DESKTOP_LANGUAGE || DEFAULTS.language,
    )),
  }
}

export function normalizeSettings(settings = {}) {
  const agentProtocol = cleanAgentProtocol(
    settings.agentProtocol ?? DEFAULTS.agentProtocol,
  )
  const backend = backendDefinition(agentProtocol)
  const backendUrl = backend?.baseUrlEnvironment
    ? cleanBackendUrl(settings.backendUrl ?? DEFAULTS.backendUrl, undefined,
      agentProtocol === 'llm' ? ['http:', 'https:'] : undefined)
    : ''
  const backendOwnership = backend
    ? resolveBackendOwnership(agentProtocol, {
      baseUrlConfigured: Boolean(backendUrl),
      requestedOwnership: settings.backendOwnership
        ?? DEFAULTS.backendOwnership,
    })
    : DEFAULTS.backendOwnership
  if (backendOwnership === 'external' && !backendUrl) {
    throw new Error('请填写外部后台服务地址')
  }
  const realtime = normalizeRealtimeSettings(settings)
  const reuse = settings.backendVoiceReuse
  const backendNativePreferences = cleanBackendNativePreferences(settings.backendNativePreferences)
  return {
    ...computerFields(settings),
    gatewayUrl: cleanUrl(
      settings.gatewayUrl,
      DEFAULTS.gatewayUrl,
      'Gateway 地址',
    ),
    orbStyle: ['fluid', 'goo'].includes(
      String(settings.orbStyle || DEFAULTS.orbStyle).toLowerCase(),
    )
      ? String(settings.orbStyle || DEFAULTS.orbStyle).toLowerCase()
      : DEFAULTS.orbStyle,
    orbSkin: normalizeOrbSkinId(settings.orbSkin) || DEFAULTS.orbSkin,
    autoHideSeconds: cleanAutoHideSeconds(
      settings.autoHideSeconds ?? DEFAULTS.autoHideSeconds,
    ),
    wakeShortcut: cleanWakeShortcut(
      settings.wakeShortcut ?? DEFAULTS.wakeShortcut,
    ),
    micToggleShortcut: cleanMicToggleShortcut(
      settings.micToggleShortcut ?? DEFAULTS.micToggleShortcut,
    ),
    wakeWordEnabled: Boolean(settings.wakeWordEnabled),
    ...realtime,
    agentProtocol,
    backendModel: String(
      settings.backendModel ?? DEFAULTS.backendModel,
    ).trim(),
    backendVoiceReuse: reuse === `${agentProtocol}:${realtime.realtimeProvider}` && backendOwnership === 'owned'
      && !backendNativePreferences.split(',').includes(agentProtocol)
      ? reuse : '',
    backendNativePreferences,
    backendOwnership,
    backendUrl,
    backendCredential: backendCredentialEnvironment(backend)
      ? String(settings.backendCredential ?? DEFAULTS.backendCredential).trim()
      : '',
    nodePath: String(
      settings.nodePath ?? DEFAULTS.nodePath,
    ).trim(),
    language: normalizeDesktopLanguage(settings.language),
  }
}

export function realtimeSettingsConfiguration(settings = {}, modelCatalogs = BUILTIN_REALTIME_MODEL_CATALOGS) {
  return resolveRealtimeFrontendConfiguration(realtimeRuntimeEnvironment(settings), { modelCatalogs })
}

export function realtimeSettingsConfigured(settings = {}, modelCatalogs) {
  try {
    const frontend = realtimeSettingsConfiguration(settings, modelCatalogs)
    assertRealtimeFrontendModel(frontend.active)
    return frontend.active.configured && Boolean(cleanRealtimeUrl(frontend.active.endpoint, ''))
  } catch {
    return false
  }
}

export function validateBackendVoiceReuse(settings) {
  if (!settings.backendVoiceReuse) return
  const model = settings.backendModel?.trim()
  if (!model || model.toLowerCase() === 'auto'
    || backendVoiceConnection(settings.agentProtocol, settings)?.marker !== settings.backendVoiceReuse) {
    throw new Error('复用语音服务需要兼容的语音 API Key 和后台模型。')
  }
}

export function realtimeSettingsChanged(previous, next, modelCatalogs, runningSignature = '') {
  const before = runningSignature || realtimeSettingsConfiguration(previous, modelCatalogs).active.signature
  return before !== realtimeSettingsConfiguration(next, modelCatalogs).active.signature
}

// Applies a just-saved settings patch to a live environment, mirroring the
// key mapping of updateSettingsContent. Without this the desktop process
// keeps serving the values it loaded first — the config file is only read
// into environment slots that are still unset, so a freshly saved API Key
// would look ignored until the app itself restarts.
export function applySettingsEnvironment(settings = {}, env = process.env) {
  const realtimeChanged = hasRealtimeSettingsPatch(settings)
  const normalized = normalizeSettings(realtimeChanged || settings.backendVoiceReuse !== undefined
    ? mergeSettingsPatch(parseSettings('', env), settings) : settings)
  const backend = backendDefinition(normalized.agentProtocol)
  const entries = Object.entries(SETTING_KEYS)
    .filter(([field]) => settings[field] !== undefined)
    .map(([field, key]) => [key, normalized[field]])
  if (settings.backendUrl !== undefined && backend?.baseUrlEnvironment) {
    entries.push([backend.baseUrlEnvironment, normalized.backendUrl])
  }
  const credentialEnvironment = backendCredentialEnvironment(backend)
  if (settings.backendCredential !== undefined && credentialEnvironment) {
    entries.push([credentialEnvironment, normalized.backendCredential])
  }
  if (settings.backendVoiceReuse !== undefined) delete env[BAILIAN_REUSE_ENV]
  if (settings.computerModel !== undefined) delete env[LEGACY_COMPUTER_MODEL_KEY]
  for (const [key, value] of entries) {
    const text = String(value ?? '')
    // A cleared value releases the slot so runtime defaults apply again,
    // instead of pinning the stale override forever.
    if (text === '' && key !== VOICE_REUSE_ENV && key !== BACKEND_NATIVE_PREFERENCES_ENV) delete env[key]
    else env[key] = text
  }
  if (realtimeChanged) {
    delete env.QWEN_AUDIO_REALTIME_ENDPOINT
    Object.assign(env, realtimeRuntimeEnvironment(normalized))
  }
  return env
}

// The form is unified; persistence is not. Gateway settings and client
// preferences use separate files without duplicating validation or schemas.
export function updateSettingsContent(content = '', settings = {}, { scope = 'all', effectiveSettings = {} } = {}) {
  if (!['all', 'gateway', 'client'].includes(scope)) throw new TypeError('invalid settings scope')
  const accepts = key => scope === 'all'
    || (scope === 'client') === CLIENT_ENVIRONMENT_KEYS.has(key)
  const realtimeChanged = scope !== 'client' && hasRealtimeSettingsPatch(settings)
  const normalized = normalizeSettings(realtimeChanged || settings.backendVoiceReuse !== undefined
    ? mergeSettingsPatch({ ...parseSettings(content), ...effectiveSettings }, settings)
    : settings)
  const values = Object.fromEntries(
    Object.entries(SETTING_KEYS)
      .filter(([field, key]) => settings[field] !== undefined && accepts(key))
      .map(([field, key]) => [
        key,
        encoded(normalized[field]),
      ]),
  )
  if (realtimeChanged) {
    for (const [key, value] of Object.entries(realtimeRuntimeEnvironment(normalized))) values[key] = encoded(value)
  }
  const backend = backendDefinition(normalized.agentProtocol)
  if (scope !== 'client' && settings.backendUrl !== undefined && backend?.baseUrlEnvironment) {
    values[backend.baseUrlEnvironment] = encoded(normalized.backendUrl)
  }
  const credentialEnvironment = backendCredentialEnvironment(backend)
  if (scope !== 'client' && settings.backendCredential !== undefined && credentialEnvironment) {
    values[credentialEnvironment] = encoded(normalized.backendCredential)
  }
  const removed = new Set([
    ['backendUrl', backend?.baseUrlEnvironment],
    ['backendCredential', credentialEnvironment],
  ].filter(([field, key]) => (
    Boolean(key) && settings[field] !== undefined && !normalized[field]
  )).map(([, key]) => key))
  // Legacy keys that were merged into auto-hide. Drop them so the saved
  // config no longer carries a divergent sleep timeout.
  const legacy = new Set([
    'QWEN_AUDIO_SLEEP_TIMEOUT_SECONDS',
    'QWEN_AUDIO_DESKTOP_AUTO_SLEEP_SECONDS',
  ])
  if (settings.backendVoiceReuse !== undefined) removed.add(BAILIAN_REUSE_ENV)
  if (settings.computerModel !== undefined) removed.add(LEGACY_COMPUTER_MODEL_KEY)
  if (realtimeChanged) {
    removed.add('QWEN_AUDIO_REALTIME_ENDPOINT')
  }
  const seen = new Set()
  const lines = content.split(/\r?\n/).map(line => {
    const match = line.match(/^([A-Z][A-Z0-9_]*)\s*=/)
    const key = match?.[1]
    if (key && !accepts(key)) return null
    if (key && legacy.has(key)) return null
    if (key && removed.has(key)) return null
    if (!key || !(key in values)) return line
    if (seen.has(key)) return null
    seen.add(key)
    return `${key}=${values[key]}`
  }).filter(line => line !== null)
  for (const key of Object.keys(values)) {
    if (!seen.has(key) && !removed.has(key)) lines.push(`${key}=${values[key]}`)
  }
  return `${lines.join('\n').replace(/\n+$/, '')}\n`
}
