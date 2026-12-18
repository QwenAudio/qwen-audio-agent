import { backendDefinition } from './catalog.mjs'
import {
  CODEBUDDY_BAILIAN_KEY_ENV,
  MINIMAX_BAILIAN_KEY_ENV,
  MUSE_BAILIAN_KEY_ENV,
} from './bailian-reuse.mjs'
import { VOICE_REUSE_KEY_ENV, backendVoiceReuse } from './voice-reuse.mjs'

// Child Agents receive the operating-system context required to launch, plus
// only the credentials and product options declared by their backend plugin.
// Gateway, realtime, memory and other backend secrets are intentionally not
// inherited across this trust boundary.
const SYSTEM_NAMES = new Set([
  'APPDATA',
  'COLORTERM',
  'COMSPEC',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'LANG',
  'LOCALAPPDATA',
  'LOGNAME',
  'NODE_EXTRA_CA_CERTS',
  'NO_BROWSER',
  'NO_PROXY',
  'PATH',
  'PATHEXT',
  'PWD',
  'SHELL',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
  'SYSTEMDRIVE',
  'SYSTEMROOT',
  'TEMP',
  'TERM',
  'TMP',
  'TMPDIR',
  'USER',
  'USERDOMAIN',
  'USERNAME',
  'USERPROFILE',
  'WINDIR',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
  'XDG_STATE_HOME',
  'http_proxy',
  'https_proxy',
  'no_proxy',
])

const INTERNAL_NAMES = new Set([
  'QWEN_AUDIO_AGENT_BACKEND_AGENT',
  'QWEN_AUDIO_AGENT_BACKEND_MODEL',
  'QWEN_AUDIO_AGENT_BACKEND_OWNERSHIP',
  'QWEN_AUDIO_AGENT_BACKEND_PERMISSION_MODE',
  'QWEN_AUDIO_AGENT_DESKTOP',
  'QWEN_AUDIO_AGENT_DESKTOP_INSTALLED_ONLY',
  'QWEN_AUDIO_AGENT_ENV_LOADED',
  'QWEN_AUDIO_AGENT_NODE',
  'QWEN_AUDIO_AGENT_ROOT',
  'QWEN_AUDIO_AGENT_RUNTIME_ROOT',
  'QWEN_AUDIO_AGENT_SOURCE_ROOT',
])

const SYSTEM_PREFIXES = ['LC_', 'npm_config_', 'NPM_CONFIG_']

function clean(value) {
  return String(value || '').trim()
}

function explicitNames(policy, env) {
  const name = clean(policy?.explicitListEnvironment)
  if (!name) return []
  return clean(env[name]).split(',').map(item => item.trim()).filter(Boolean)
}

function allowed(name, policy, explicit) {
  return SYSTEM_NAMES.has(name)
    || INTERNAL_NAMES.has(name)
    || SYSTEM_PREFIXES.some(prefix => name.startsWith(prefix))
    || policy.names?.includes(name)
    || policy.prefixes?.some(prefix => name.startsWith(prefix))
    || explicit.has(name)
}

function openCodeVoiceConfiguration(value, { model, openAiUrl, provider, voiceProvider, label, keyEnvironment }) {
  const configuration = value ? JSON.parse(value) : {}
  const providers = configuration.provider || {}
  const selected = providers[provider] || {}
  return JSON.stringify({
    ...configuration,
    model: `${provider}/${model}`,
    provider: {
      ...providers,
      [provider]: {
        ...selected,
        ...(voiceProvider !== 'dashscope' ? {
          npm: '@ai-sdk/openai-compatible',
          name: label,
          models: { [model]: { name: model } },
        } : {}),
        options: {
          ...selected.options,
          baseURL: openAiUrl,
          apiKey: `{env:${keyEnvironment}}`,
        },
      },
    },
  })
}

export function backendSetupCommandEnvironment(env) {
  // Only the selected backend's runtime receives the voice credential.
  return Object.fromEntries(Object.entries(env).filter(([name]) => (
    !['QWEN_AUDIO_REALTIME_API_KEY', VOICE_REUSE_KEY_ENV].includes(name.toUpperCase())
  )))
}

export function backendEnvironment(protocol, {
  env = process.env,
  additions = {},
} = {}) {
  const definition = backendDefinition(protocol)
  if (!definition) throw new Error(`不支持的后台 Agent：${protocol}`)
  const policy = definition.environment || {}
  const explicit = new Set(explicitNames(policy, env))
  const projected = Object.fromEntries(
    Object.entries(env).filter(([name, value]) => (
      value !== undefined && allowed(name, policy, explicit)
    )),
  )
  const reuse = backendVoiceReuse(protocol, env)
  if (reuse) {
    if (protocol === 'opencode') {
      projected[reuse.keyEnvironment] = reuse.apiKey
      projected.OPENCODE_MODEL = `${reuse.provider}/${reuse.model}`
      projected.OPENCODE_CONFIG_CONTENT = openCodeVoiceConfiguration(projected.OPENCODE_CONFIG_CONTENT, reuse)
    } else if (protocol === 'openclaw') {
      projected[reuse.keyEnvironment] = reuse.apiKey
      if (reuse.voiceProvider === 'dashscope') {
        projected.QWEN_AUDIO_AGENT_OPENCLAW_BAILIAN_BASE_URL = reuse.anthropicUrl
      } else {
        projected.QWEN_AUDIO_AGENT_OPENCLAW_REUSE_PROVIDER = reuse.managedProvider
        projected.QWEN_AUDIO_AGENT_OPENCLAW_REUSE_BASE_URL = reuse.openAiUrl
      }
    } else if (protocol === 'codex' || protocol === 'pi' || protocol === 'deepseek') {
      projected[reuse.keyEnvironment] = reuse.apiKey
    } else if (protocol === 'minimax') {
      projected[MINIMAX_BAILIAN_KEY_ENV] = reuse.apiKey
    } else if (protocol === 'codebuddy') {
      delete projected.CODEBUDDY_MODEL_URL
      projected[CODEBUDDY_BAILIAN_KEY_ENV] = reuse.apiKey
    } else if (protocol === 'muse') {
      delete projected.META_API_KEY
      projected[MUSE_BAILIAN_KEY_ENV] = reuse.apiKey
    } else if (protocol === 'hermes') {
      if (reuse.voiceProvider === 'dashscope') {
        projected.DASHSCOPE_API_KEY = reuse.apiKey
        projected.DASHSCOPE_BASE_URL = reuse.openAiUrl
      } else {
        projected.OPENAI_API_KEY = reuse.apiKey
        projected.OPENAI_BASE_URL = reuse.openAiUrl
      }
    } else if (protocol === 'qwen') {
      projected.OPENAI_API_KEY = reuse.apiKey
      projected.OPENAI_BASE_URL = reuse.openAiUrl
    } else if (protocol === 'kimi') {
      projected.KIMI_MODEL_NAME = reuse.model
      projected.KIMI_MODEL_DISPLAY_NAME = reuse.model
      projected.KIMI_MODEL_API_KEY = reuse.apiKey
      projected.KIMI_MODEL_PROVIDER_TYPE = 'openai'
      projected.KIMI_MODEL_BASE_URL = reuse.openAiUrl
    } else if (protocol === 'claude') {
      delete projected.ANTHROPIC_API_KEY
      delete projected.CLAUDE_API_KEY
      projected.ANTHROPIC_AUTH_TOKEN = reuse.apiKey
      projected.ANTHROPIC_BASE_URL = reuse.anthropicUrl
      projected.ANTHROPIC_MODEL = reuse.model
    }
  }
  return {
    ...projected,
    QWEN_AUDIO_AGENT_ENV_LOADED: '1',
    QWEN_AUDIO_AGENT_NODE: process.execPath,
    ...additions,
  }
}
