import * as acp from '@agentclientprotocol/sdk'
import { backendVoiceReuse } from '../../../../../../shared/backend/voice-reuse.mjs'
import { AgentError } from '../../../agent-error.mjs'
import {
  baseEnvironment,
  clean,
  processAcpConnection,
} from './shared.mjs'

function voiceReuseConfigurationError(message) {
  return new AgentError(message, { status: 422, protocol: 'acp' })
}

function parseSessionOptions(source) {
  if (!clean(source)) return []
  const invalid = () => new AgentError(
    'QWEN_AUDIO_AGENT_BACKEND_SESSION_OPTIONS 必须是由非空配置 ID 和字符串或布尔值组成的 JSON 对象',
    { status: 422, protocol: 'acp' },
  )
  let options
  try {
    options = JSON.parse(source)
  } catch {
    throw invalid()
  }
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw invalid()
  return Object.entries(options).map(([id, value]) => {
    if (!id.trim() || id.trim() !== id) throw invalid()
    if (typeof value !== 'boolean' && (typeof value !== 'string' || !value.trim())) throw invalid()
    return { id, value }
  })
}

function pickReusableProvider(providers, apiTypes) {
  for (const apiType of apiTypes) {
    const compatible = providers.filter(provider => provider.supported.includes(apiType))
    const provider = compatible.find(item => item.providerId === apiType)
      || compatible.find(item => item.required) || compatible[0]
    if (provider) return { providerId: provider.providerId, apiType }
  }
  return null
}

function configureVoiceReuse(reuse) {
  return async (connection, { agentCapabilities }) => {
    if (!agentCapabilities?.providers) {
      throw voiceReuseConfigurationError('此 ACP 后台未提供供应商配置，无法复用语音 API Key。')
    }
    const signal = AbortSignal.timeout(12_000)
    const { list, set } = acp.methods.agent.providers
    const fetchProviders = async () => (await connection.request(list, {}, { signal })).providers
    try {
      const slot = pickReusableProvider(await fetchProviders(), reuse.anthropicUrl ? ['openai', 'anthropic'] : ['openai'])
      if (!slot) throw voiceReuseConfigurationError('此 ACP 后台没有兼容当前语音服务的供应商接口。')
      const anthropic = slot.apiType === 'anthropic'
      const baseUrl = anthropic ? reuse.anthropicUrl : reuse.openAiUrl
      const headers = anthropic
        ? { 'x-api-key': reuse.apiKey }
        : { Authorization: `Bearer ${reuse.apiKey}` }
      await connection.request(set, { ...slot, baseUrl, headers }, { signal })
      const active = (await fetchProviders()).find(provider => provider.providerId === slot.providerId)?.current
      if (active?.apiType !== slot.apiType || active.baseUrl.replace(/\/+$/, '') !== baseUrl) {
        throw voiceReuseConfigurationError('ACP 后台未确认供应商配置已生效。')
      }
    } catch (error) {
      if (error instanceof AgentError) throw error
      // A provider RPC error may echo request headers. Report only our own message.
      throw voiceReuseConfigurationError('无法为 ACP 后台应用语音供应商配置。')
    }
  }
}

export const genericAcpBackendDriver = {
  id: 'acp',
  label: 'ACP Agent',
  capabilities: {
    delegation: true,
    permissions: true,
    backendUi: false,
    nativeSessionHistory: true,
    externalMcp: true,
    nativeDelegation: false,
    sessionMcp: true,
    coordinatorMcpInstructions: false,
  },

  createProfile({
    directory,
    cliPath,
    args = [],
    label,
    permissionMode,
    sessionOptions = process.env.QWEN_AUDIO_AGENT_BACKEND_SESSION_OPTIONS,
  }) {
    const command = clean(cliPath)
    if (!command) {
      throw new Error('使用通用 ACP 后端时必须设置 ACP_COMMAND')
    }
    if (permissionMode === 'full') {
      throw new Error('通用 ACP 后端无法安全地统一开启最高权限模式')
    }
    const reuse = backendVoiceReuse('acp', process.env)
    return {
      label: clean(label) || this.label,
      extraSessionConfigOptions: parseSessionOptions(sessionOptions),
      acpConnection: processAcpConnection({
        command,
        args: Array.isArray(args) ? args.map(String) : [],
        cwd: directory,
        env: baseEnvironment('acp'),
        configure: reuse ? configureVoiceReuse(reuse) : undefined,
      }),
      ...(reuse ? {
        sanitizeProcessOutput: value => value.replaceAll(reuse.apiKey, '[redacted]'),
        formatRequestError: ({ message, details }) => (
          [message, details].filter(Boolean).join(' ').replaceAll(reuse.apiKey, '[redacted]')
        ),
      } : {}),
      externalMcp: true,
      nativeDelegation: false,
      backendUi: false,
    }
  },
}
