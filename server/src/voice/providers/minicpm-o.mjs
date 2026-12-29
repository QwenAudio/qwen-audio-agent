import { buildFrontendInstructions } from '../../frontend/frontend-tools.mjs'
import { createModelBestProvider } from './modelbest.mjs'
import { createMiniCpmOProtocol } from './minicpm-o-protocol.mjs'

function videoModeEnabled(value) {
  try {
    return new URL(value).searchParams.get('mode') === 'video'
  } catch {
    return false
  }
}

const provider = createModelBestProvider({
  key: 'minicpm-o',
  aliases: ['modelbest', 'minicpmo'],
  createProtocol: createMiniCpmOProtocol,
  missingConfigurationMessage: '请先选择 modelbest 并配置 QWEN_AUDIO_REALTIME_URL',
  buildSession: ({ agentContext }) => ({ instructions: buildFrontendInstructions(agentContext) }),
})

export const miniCpmOProvider = {
  ...provider,
  modelProfile() {
    const profile = provider.modelProfile()
    return {
      ...profile,
      transportCapabilities: {
        ...profile.transportCapabilities,
        imageBufferInput: videoModeEnabled(provider.url()),
      },
    }
  },
}
