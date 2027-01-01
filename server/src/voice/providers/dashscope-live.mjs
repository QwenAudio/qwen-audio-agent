import { config } from '../../core/config.mjs'
import { DASHSCOPE_AUDIO_31_LIVE_MODEL, DASHSCOPE_AUDIO_4_LIVE_MODEL } from '../../../../shared/realtime-models/dashscope.mjs'
import { providerRuntimeConfiguration } from './runtime-configuration.mjs'
import { realtimeModelCatalog, resolveRealtimeModelProfile } from '../../../../shared/realtime-model-catalog.mjs'
import { buildLiveFrontendInstructions } from '../../frontend/frontend-tools.mjs'
import { buildRecentConversationContext } from '../../conversation/frontend-agent-context.mjs'
import { RealtimeConfigurationError } from '../realtime-errors.mjs'
import { createQwenLiveProtocol } from './qwen-live-protocol.mjs'

const connection = providerRuntimeConfiguration('dashscope-live', { provider: 'dashscope' })
const modelProfile = () => resolveRealtimeModelProfile(connection.model, 'dashscope', config.realtimeModelCatalogs)

// The endpoint model selects the Live service. session.model selects its voice
// model; keep that wire detail inside this adapter, not as a second UI setting.
const isLive4 = () => connection.model === DASHSCOPE_AUDIO_4_LIVE_MODEL

export function qwenLiveUrl(endpoint, model = DASHSCOPE_AUDIO_31_LIVE_MODEL) {
  let url
  try { url = new URL(endpoint) } catch {
    throw new RealtimeConfigurationError('Qwen Live 需要完整的业务空间 WebSocket 服务地址，请配置 QWEN_AUDIO_REALTIME_URL')
  }
  if (!['wss:', 'ws:'].includes(url.protocol) || url.username || url.password) {
    throw new RealtimeConfigurationError('Qwen Live 服务地址必须是无内嵌凭据的 ws:// 或 wss:// 地址')
  }
  if (['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com', 'dashscope-us.aliyuncs.com'].includes(url.hostname)
    || url.pathname.endsWith('/realtime')) {
    throw new RealtimeConfigurationError('Qwen Live 需要业务空间专属 /api-ws/v1/live 地址，不是 Realtime 地址')
  }
  url.searchParams.set('model', model)
  return url.toString()
}

export const dashscopeLiveProvider = {
  key: 'dashscope-live',
  provider: 'dashscope',
  label: 'DashScope',
  aliases: ['qwen-audio-live'],
  inputSampleRate: 16000,
  outputSampleRate: 24000,
  createProtocol: context => createQwenLiveProtocol({ ...context, live4: isLive4() }),
  capabilities: {
    acknowledgesSessionUpdate: true,
    mutableSession: false,
    nativeDelegation: true,
    nativeSessionContext: false,
    automaticUserResponses: true,
    contextOnlyItems: false,
    clientResponses: false,
    acknowledgesConversationItems: false,
    conversationItemIdEcho: false,
    restoreConversationContext: false,
    perResponseInstructions: false,
    sessionOutputVoice: true,
    concurrentVoicePlayback: true,
    interruptionPlaysOut: true,
    pacedOutputAudio: true,
    inputMuteOnSleep: true,
  },
  model: () => connection.model,
  modelProfile,
  modelCatalog: () => realtimeModelCatalog('dashscope', config.realtimeModelCatalogs).profiles,
  voice: () => String(connection.voice || '').trim() || modelProfile().sessionDefaults.voice,
  isConfigured: () => connection.configured && Boolean(connection.endpoint),
  missingConfigurationMessage: '请配置 Qwen Live 的 API Key 与业务空间专属 WebSocket 服务地址',
  connectTimeoutMessage: '连接 Qwen Audio Live 超时',
  url: () => qwenLiveUrl(connection.endpoint, connection.model),
  headers: () => ({ Authorization: `Bearer ${connection.credential}` }),
  validateSessionOptions: () => qwenLiveUrl(connection.endpoint, connection.model),
  classifyError: message => {
    if (/unexpected server response: (?:401|403)|invalid[_ -]?api[_ -]?key|unauthorized|model[_ -]?not[_ -]?found|invalid_session_configuration/i.test(message)) return 'fatal'
    if (/unexpected server response: 429|too many .*sessions|concurrent[_ -]?sessions?/i.test(message)) return 'capacity_busy'
    if (/\bsession_closed.*\bcontent\b/i.test(message)) return 'content_safety'
    return 'other'
  },
  buildSession: ({ agentContext = {}, sessionOptions = {} } = {}) => ({
    instructions: [
      buildLiveFrontendInstructions(agentContext),
      // Custom instructions replace Live 4's built-in delegation rules.
      isLive4() && [
        '需要委派新任务时调用 SpawnBackendAgent，补充或修改已有任务时调用 UpdateWork，查询任务进度时调用 GetStatus。',
        '请用户通过客户端取消任务，不调用 CancelWork。权限确认和结构化答复不得通过 UpdateWork 代办。',
      ].join('\n'),
      buildRecentConversationContext(agentContext.recentMessages),
    ].filter(Boolean).join('\n\n'),
    model: isLive4() ? 'beta' : 'qwen-audio-4.0-realtime-preview',
    voice: String(sessionOptions.voice || '').trim() || dashscopeLiveProvider.voice(),
    modalities: ['text', 'audio'],
    turn_detection: { type: 'duplex' },
    input_audio_format: 'pcm',
    output_audio_format: 'pcm',
    tools: [],
    delegation: { type: 'client' },
  }),
  // Native task facts travel only with a delegation received on this connection.
  buildSpeakResponse: () => null,
  buildResultInjection: () => null,
  buildPermissionInjection: () => null,
}
