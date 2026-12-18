import { resolve } from 'node:path'
import { backendDefinition } from '../../../../../../shared/backend/catalog.mjs'
import { backendVoiceReuse } from '../../../../../../shared/backend/voice-reuse.mjs'
import { bailianProfileDirectory } from '../../bailian-profile.mjs'
import { writePrivateFile } from '../../private-file.mjs'
import { baseEnvironment, clean, processAcpConnection } from './shared.mjs'

function deepSeekBailianProfile({ model, openAiUrl, keyEnvironment, managedProvider }) {
  const homeDirectory = bailianProfileDirectory('deepseek')
  const patchPath = resolve(homeDirectory, 'bailian.yml')
  const selection = { provider: managedProvider, model }
  return {
    env: { DSH_HOME: homeDirectory },
    patchPath,
    prepare() {
      writePrivateFile(patchPath, JSON.stringify([
        { id: 'llm-pi-ai', config: { providers: {
          [managedProvider]: {
            apiKeyEnv: keyEnvironment,
            api: 'openai-completions',
            baseURL: openAiUrl,
            models: [{ id: model }],
          },
        } } },
        { id: 'agent-default-model', config: selection },
        { id: 'acp', config: selection },
      ]))
    },
  }
}

export const deepSeekHarnessBackendDriver = {
  id: 'deepseek',
  label: backendDefinition('deepseek').label,
  capabilities: {
    delegation: false,
    permissions: true,
    backendUi: false,
    nativeSessionHistory: false,
    externalMcp: true,
    nativeDelegation: false,
    sessionMcp: true,
    coordinatorMcpInstructions: false,
  },

  createProfile({ directory, cliPath }) {
    const reuse = backendVoiceReuse('deepseek', process.env)
    const bailianProfile = reuse ? deepSeekBailianProfile(reuse) : null
    return {
      label: this.label,
      acpConnection: processAcpConnection({
        command: clean(cliPath) || 'dsh',
        args: ['--profile', 'acp', ...(bailianProfile ? ['--patch', bailianProfile.patchPath] : [])],
        cwd: directory,
        env: baseEnvironment('deepseek', bailianProfile?.env),
        prepare: bailianProfile?.prepare,
      }),
      // The official CLI owns ACP initialization and the user's profile.
      externalMcp: true,
      sessionMcp: true,
      nativeDelegation: false,
      delegation: false,
      nativeSessionHistory: false,
      backendUi: false,
      sessionInstructions: [
        'Complete the requested work in this Session with the available tools.',
        'Do not claim to have opened a separate Gateway-managed task Session.',
      ].join(' '),
    }
  },
}
