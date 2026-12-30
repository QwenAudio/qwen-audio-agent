import { buildFrontendInstructions, frontendTools } from '../../frontend/frontend-tools.mjs'
import { createModelBestProvider } from './modelbest.mjs'
import { createMiniCpm55Protocol } from './minicpm-o-55-protocol.mjs'

export const miniCpm55Provider = createModelBestProvider({
  key: 'minicpm-o-55',
  createProtocol: createMiniCpm55Protocol,
  capabilities: {
    conversationItems: true,
    automaticToolResponses: true,
    acknowledgesConversationItems: false,
    restoreConversationContext: false,
    contextOnlyItems: false,
  },
  missingConfigurationMessage: 'MiniCPM-o 5.5 需要配置 QWEN_AUDIO_REALTIME_API_KEY',
  buildSession: ({ agentContext }) => ({
    instructions: buildFrontendInstructions(agentContext),
    tools: frontendTools(agentContext),
  }),
})
