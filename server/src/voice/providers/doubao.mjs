import { providerRuntimeConfiguration } from './runtime-configuration.mjs'
import { config } from '../../core/config.mjs'
import {
  realtimeModelCatalog,
  resolveRealtimeModelProfile,
} from '../../../../shared/realtime-model-catalog.mjs'
import {
  buildFrontendInstructions,
  frontendTools,
} from '../../frontend/frontend-tools.mjs'
import { isRecoverableRealtimeInactivityError } from '../realtime-errors.mjs'
import { doubaoTools } from './doubao-protocol.mjs'

function cleanText(value) {
  return String(value || '').trim()
}

// Each dialect owns a separate runtime binding. Never read settings or credentials
// from another adapter, even when both are listed under Volcengine.
export function createDoubaoProvider({ key, aliases = [], createProtocol, outputFormat, capabilities }) {
  const connection = providerRuntimeConfiguration(key, { provider: 'volcengine' })
  const modelProfile = () => resolveRealtimeModelProfile(
    connection.model, 'volcengine', config.realtimeModelCatalogs,
  )
  const voiceDefault = () => cleanText(connection.voice) || modelProfile().sessionDefaults.voice

  return {
    key,
    provider: 'volcengine',
    label: 'Volcengine',
    aliases,
    inputSampleRate: 16000,
    outputSampleRate: 24000,
    createProtocol,
    capabilities: {
      conversationItemIdEcho: false,
      acknowledgesConversationItems: false,
      automaticToolResponses: true,
      perResponseInstructions: false,
      sessionOutputVoice: true,
      ...capabilities,
    },
    model: () => connection.model,
    modelProfile,
    modelCatalog: () => realtimeModelCatalog('volcengine', config.realtimeModelCatalogs).profiles,
    voice: voiceDefault,
    isConfigured: () => connection.configured,
    missingConfigurationMessage: '请先选择 volcengine 并配置 QWEN_AUDIO_REALTIME_API_KEY',
    connectTimeoutMessage: `连接 ${modelProfile().label} 超时`,
    url: () => connection.endpoint,
    headers: () => ({ 'X-Api-Key': connection.credential }),
    classifyError: message => {
      if (isRecoverableRealtimeInactivityError(message)) return 'inactivity'
      if (/no active response|no response.*cancel/i.test(message)) return 'no_active_response'
      if (/invalid.*api.*key|authentication|unauthorized|forbidden|unexpected server response: (?:401|403)|quota|arrearage/i.test(message)) return 'fatal'
      if (/content|audit|safety|risk|risky|inspection/i.test(message)) return 'content_safety'
      return 'other'
    },

    buildSession: ({ agentContext, sessionOptions }) => {
      const voice = cleanText(sessionOptions?.voice) || voiceDefault()
      return {
        model: connection.model,
        instructions: buildFrontendInstructions(agentContext),
        audio: {
          input: {
            format: { type: 'pcm', rate: 16000 },
          },
          output: {
            format: { type: outputFormat, rate: 24000 },
            ...(voice ? { voice } : {}),
            speed: 0,
            loudness: 0,
          },
        },
        tools: doubaoTools(frontendTools(agentContext)),
      }
    },
  }
}
