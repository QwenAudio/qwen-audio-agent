import { resolve } from 'node:path'
import { CODEBUDDY_BAILIAN_KEY_ENV } from '../../../../../../shared/backend/bailian-reuse.mjs'
import { backendVoiceReuse } from '../../../../../../shared/backend/voice-reuse.mjs'
import { bailianProfileDirectory } from '../../bailian-profile.mjs'
import { writePrivateFile } from '../../private-file.mjs'
import { baseEnvironment, clean, processAcpConnection } from './shared.mjs'

function codeBuddyBailianProfile({ model, openAiUrl, label }) {
  const directory = bailianProfileDirectory('codebuddy')
  return {
    env: {
      CODEBUDDY_CONFIG_DIR: directory,
      CODEBUDDY_PROJECT_CONFIG_DIR: resolve(directory, 'project'),
      CODEBUDDY_MODEL: model,
      CODEBUDDY_SMALL_FAST_MODEL: model,
      CODEBUDDY_BIG_SLOW_MODEL: model,
      CODEBUDDY_CODE_SUBAGENT_MODEL: model,
    },
    prepare() {
      writePrivateFile(resolve(directory, 'models.json'), JSON.stringify({
        models: [{
          id: model,
          name: model,
          vendor: label,
          url: `${openAiUrl}/chat/completions`,
          apiKey: `\${${CODEBUDDY_BAILIAN_KEY_ENV}}`,
          supportsToolCall: true,
        }],
        availableModels: [model],
      }))
    },
  }
}

export const codeBuddyBackendDriver = {
  id: 'codebuddy',
  label: 'CodeBuddy',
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
    modelUrl,
    permissionMode,
  }) {
    const reuse = backendVoiceReuse('codebuddy', process.env)
    const bailianProfile = reuse ? codeBuddyBailianProfile(reuse) : null
    return {
      label: this.label,
      acpConnection: processAcpConnection({
        command: cliPath || 'codebuddy',
        args: [
          '--acp',
          ...(permissionMode === 'full'
            ? ['--dangerously-skip-permissions']
            : []),
        ],
        cwd: directory,
        env: {
          ...baseEnvironment('codebuddy', bailianProfile?.env),
          ...(!reuse && clean(modelUrl)
            ? { CODEBUDDY_MODEL_URL: clean(modelUrl) }
            : {}),
        },
        prepare: bailianProfile?.prepare,
      }),
      externalMcp: true,
      nativeDelegation: false,
      backendUi: false,
    }
  },
}
