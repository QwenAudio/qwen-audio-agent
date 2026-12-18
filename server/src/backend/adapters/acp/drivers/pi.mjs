import { resolve } from 'node:path'
import { backendVoiceReuse } from '../../../../../../shared/backend/voice-reuse.mjs'
import { baseEnvironment, clean, processAcpConnection } from './shared.mjs'
import { bailianProfileDirectory } from '../../bailian-profile.mjs'
import { writePrivateFile } from '../../private-file.mjs'

function bailianPiProfile({ model, openAiUrl, keyEnvironment, managedProvider }) {
  const agentDirectory = bailianProfileDirectory('pi')
  return {
    env: { PI_CODING_AGENT_DIR: agentDirectory },
    prepare() {
      writePrivateFile(resolve(agentDirectory, 'models.json'), JSON.stringify({
        providers: {
          [managedProvider]: {
            baseUrl: openAiUrl,
            api: 'openai-completions',
            apiKey: `$${keyEnvironment}`,
            models: [{ id: model, name: model, contextWindow: 262144, maxTokens: 8192 }],
          },
        },
      }))
      writePrivateFile(resolve(agentDirectory, 'settings.json'), JSON.stringify({
        defaultProvider: managedProvider,
        defaultModel: model,
      }))
    },
  }
}

export const piBackendDriver = {
  id: 'pi',
  label: 'Pi',
  capabilities: {
    delegation: false,
    permissions: false,
    backendUi: false,
    nativeSessionHistory: true,
    externalMcp: false,
    nativeDelegation: false,
    sessionMcp: false,
    coordinatorMcpInstructions: false,
  },

  createProfile({
    root,
    directory,
    cliPath,
  }) {
    const reuse = backendVoiceReuse('pi', process.env)
    const bailianProfile = reuse ? bailianPiProfile(reuse) : null
    return {
      label: this.label,
      acpConnection: processAcpConnection({
        command: process.execPath,
        args: [resolve(root, 'scripts/runtime/pi-acp.mjs')],
        cwd: directory,
        env: {
          ...baseEnvironment('pi'),
          ...bailianProfile?.env,
          ELECTRON_RUN_AS_NODE: '1',
          ...(clean(cliPath) ? { PI_ACP_BIN: clean(cliPath) } : {}),
        },
        prepare: bailianProfile?.prepare,
      }),
      // pi-acp currently accepts ACP mcpServers but does not wire them into Pi.
      externalMcp: false,
      sessionMcp: false,
      nativeDelegation: false,
      delegation: false,
      permissions: false,
      backendUi: false,
      sessionInstructions: [
        'The current Pi ACP adapter does not expose Gateway Session tools.',
        'Complete the requested work in this Session with Pi\'s own tools.',
        'Do not claim to have opened or resumed a separate background Session.',
      ].join(' '),
    }
  },
}
