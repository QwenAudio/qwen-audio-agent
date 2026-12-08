import { createHash } from 'node:crypto'
import { config } from '../../core/config.mjs'
import { providerRuntimeConfiguration } from './runtime-configuration.mjs'
import {
  realtimeModelCatalog,
  resolveRealtimeModelProfile,
} from '../../../../shared/realtime-model-catalog.mjs'
import { buildLiveFrontendInstructions } from '../../frontend/frontend-tools.mjs'
import { isRecoverableRealtimeInactivityError } from '../realtime-errors.mjs'
import { frontendInputProjection } from '../../../../shared/input-parts.mjs'
import { createGptLive1Protocol, estimateTokens, messageItem } from './gpt-live-1-protocol.mjs'

// OpenAI's full-duplex Live API (/v1/live/sessions), not the Realtime API behind
// `openai-realtime`. Client delegation executes through the Gateway's backend.

const connection = providerRuntimeConfiguration('openai-live', { provider: 'openai' })

function modelProfile() {
  return resolveRealtimeModelProfile(connection.model, 'openai', config.realtimeModelCatalogs)
}

// Startup history: session.input takes up to 128 messages and 8,192 tokens; the
// estimate is rough, so keep a margin.
const SESSION_INPUT_MAX_MESSAGES = 64
const SESSION_INPUT_TOKEN_BUDGET = 6144

export function sessionInputHistory(messages = []) {
  const selected = []
  let used = 0
  for (const message of [...(Array.isArray(messages) ? messages : [])].reverse()) {
    const role = message?.role === 'assistant' ? 'assistant' : message?.role === 'user' ? 'user' : ''
    const text = typeof message?.content === 'string' ? message.content.trim() : ''
    if (!role || !text) continue
    const tokens = estimateTokens(text)
    if (used + tokens > SESSION_INPUT_TOKEN_BUDGET || selected.length >= SESSION_INPUT_MAX_MESSAGES) break
    selected.unshift(messageItem(role, text))
    used += tokens
  }
  return selected
}

// Histories the service refused at startup, by content: only a retry with the
// same history omits it (every connection shares this module).
const REJECTED_HISTORY_LIMIT = 16
const rejectedHistories = new Set()

function historyKey(input) {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex')
}

function rememberRejectedHistory(input) {
  if (!Array.isArray(input) || !input.length) return
  rejectedHistories.add(historyKey(input))
  while (rejectedHistories.size > REJECTED_HISTORY_LIMIT) {
    rejectedHistories.delete(rejectedHistories.values().next().value)
  }
}

function seededHistory(recentMessages) {
  const input = sessionInputHistory(recentMessages)
  if (input.length && rejectedHistories.delete(historyKey(input))) return []
  return input
}

export const openaiLiveProvider = {
  key: 'openai-live',
  provider: 'openai',
  label: 'OpenAI',
  aliases: ['gptlive1', 'gpt-live-1'],
  // Live API input and output are both raw mono PCM16 at 24 kHz.
  inputSampleRate: 24000,
  outputSampleRate: 24000,
  createProtocol: context => createGptLive1Protocol({
    ...config.gptLive1Timing,
    ...context,
    onStartupError: (error, { session } = {}) => {
      if (/^(session\.)?input\b/.test(String(error?.param || ''))) rememberRejectedHistory(session?.input)
    },
  }),
  capabilities: {
    // session.started is the only startup acknowledgement.
    acknowledgesSessionUpdate: false,
    // Client mode has no remotely configured backend or frontend function tools.
    mutableSession: false,
    nativeDelegation: true,
    nativeSessionContext: true,
    clientResponses: false,
    // The Live API echoes no receipt for an item.
    conversationItemIdEcho: false,
    acknowledgesConversationItems: false,
    // History goes into session.input at startup.
    restoreConversationContext: false,
    // Work and its delivery are not client-created voice responses.
    perResponseInstructions: false,
    sessionOutputVoice: true,
    concurrentVoicePlayback: true,
    interruptionPlaysOut: true,
    // Speech streams as it is spoken.
    pacedOutputAudio: true,
  },

  model: () => connection.model,
  modelProfile,
  modelCatalog: () => realtimeModelCatalog('openai', config.realtimeModelCatalogs).profiles,
  voice: () => String(connection.voice || '').trim() || null,
  isConfigured: () => connection.configured,
  missingConfigurationMessage: '请先选择 OpenAI 的 Live 模型并配置 QWEN_AUDIO_REALTIME_API_KEY',
  connectTimeoutMessage: '连接 GPT-Live 1 Live API 超时',
  url: () => connection.endpoint,
  headers: () => ({ Authorization: `Bearer ${connection.credential}` }),
  // A rejected command (session.update, an append) fails only itself.
  classifyError: message => {
    if (isRecoverableRealtimeInactivityError(message)) return 'inactivity'
    // Session capacity only; a failed backend response fails its turn.
    if (/unexpected server response: 429|too many (?:concurrent )?sessions|concurrent[_ -]?sessions?/i.test(message)) return 'capacity_busy'
    // The key is checked at the handshake; a later auth error fails only the turn.
    if (/invalid[_ -]?api[_ -]?key|unexpected server response: (?:401|403)|model[_ -]?not[_ -]?(?:found|deployed)/i.test(message)) return 'fatal'
    // Only a close for content is recovered; other moderation cuts only speech.
    if (/\bsession_closed\b/.test(message)) return 'content_safety'
    return 'other'
  },

  buildSession: ({ agentContext, sessionOptions }) => {
    const voice = String(sessionOptions?.voice || connection.voice || '').trim()
    const input = seededHistory(agentContext?.recentMessages)
    return {
      model: connection.model,
      instructions: buildLiveFrontendInstructions(agentContext),
      ...(input.length ? { input } : {}),
      ...(voice ? { audio: { output: { voice } } } : {}),
      delegation: { type: 'client' },
    }
  },

  // The Gateway executes typed inputs directly; only mirror their context here.
  projectUserInput: ({ parts, options, protocol }) => {
    const content = frontendInputProjection(parts, options)
    if (!content) return null
    return {
      conversationItem: protocol.userTextItem(content),
    }
  },

  buildSpeakResponse: () => null,

  // Native task delivery bypasses Realtime response injections.
  buildResultInjection: () => null,
  buildPermissionInjection: () => null,

}
