import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { MINIMAX_BAILIAN_KEY_ENV } from '../../../../../../shared/backend/bailian-reuse.mjs'
import { backendVoiceReuse } from '../../../../../../shared/backend/voice-reuse.mjs'
import { bailianProfileDirectory } from '../../bailian-profile.mjs'
import { writePrivateFile } from '../../private-file.mjs'
import { baseEnvironment, clean, processAcpConnection } from './shared.mjs'

function minimaxBailianProfile() {
  const reuse = backendVoiceReuse('minimax', process.env)
  if (!reuse) return null
  const dataDirectory = bailianProfileDirectory('minimax')
  return {
    env: { MINIMAX_DATA_DIR: dataDirectory },
    prepare() {
      writePrivateFile(resolve(dataDirectory, 'config.yaml'), JSON.stringify({
        defaultModel: `custom_provider:${reuse.managedProvider}/${reuse.model}`,
        dataContribution: { enabled: false },
        custom_provider: {
          [reuse.managedProvider]: {
            name: reuse.label,
            kind: 'custom',
            enabled: true,
            api: 'openai-completions',
            options: {
              apiKey: `\${${MINIMAX_BAILIAN_KEY_ENV}}`,
              baseURL: reuse.openAiUrl,
              authMode: 'api-key',
            },
            models: { [reuse.model]: { reasoning: true } },
          },
        },
      }))
    },
  }
}

function hermesBailianProfile() {
  const reuse = backendVoiceReuse('hermes', process.env)
  if (!reuse) return null
  const { model, openAiUrl } = reuse
  const provider = reuse.voiceProvider === 'dashscope' ? 'alibaba' : 'custom'
  // Hermes restores the stored model for a resumed session and exposes the
  // legacy ACP model picker. Keep sessions with different routes separate.
  const route = createHash('sha256').update(JSON.stringify([model, openAiUrl])).digest('hex').slice(0, 16)
  const directory = resolve(bailianProfileDirectory('hermes'), route)
  return {
    env: {
      HERMES_HOME: directory,
      HERMES_INFERENCE_PROVIDER: provider,
      HERMES_INFERENCE_MODEL: model,
    },
    prepare() {
      writePrivateFile(resolve(directory, 'config.yaml'), JSON.stringify({
        model: { provider, default: model, base_url: openAiUrl },
      }))
    },
  }
}

function localAcpBackend({
  id,
  label,
  command,
  args,
  sessionConfigOptions,
  bailianProfile,
  coordinatorMcpInstructions = false,
}) {
  return {
    id,
    label,
    capabilities: {
      delegation: true,
      permissions: true,
      backendUi: false,
      nativeSessionHistory: true,
      externalMcp: true,
      nativeDelegation: false,
      sessionMcp: true,
      coordinatorMcpInstructions,
    },
    createProfile(options) {
      const provisioned = bailianProfile?.()
      return {
        label,
        acpConnection: processAcpConnection({
          command: clean(options.cliPath) || command,
          args: args(options),
          cwd: options.directory,
          env: baseEnvironment(id, provisioned?.env),
          prepare: provisioned?.prepare,
        }),
        sessionConfigOptions: sessionConfigOptions?.(options) || [],
        externalMcp: true,
        nativeDelegation: false,
        backendUi: false,
      }
    },
  }
}

export const localAcpBackendDrivers = [
  localAcpBackend({
    id: 'qoder',
    label: 'Qoder',
    command: 'qodercli',
    args: ({ permissionMode }) => [
      '--acp',
      ...(permissionMode === 'full'
        ? ['--dangerously-skip-permissions']
        : []),
    ],
    coordinatorMcpInstructions: true,
  }),
  localAcpBackend({
    id: 'qwen',
    label: 'Qwen Code',
    command: 'qwen',
    args: () => {
      const reuse = backendVoiceReuse('qwen', process.env)
      return reuse
        ? ['--acp', '--auth-type', 'openai', '--model', reuse.model, '--openai-base-url', reuse.openAiUrl]
        : ['--acp']
    },
    coordinatorMcpInstructions: true,
  }),
  localAcpBackend({
    id: 'minimax',
    label: 'MiniMax Code',
    command: 'mcode',
    args: () => ['acp'],
    bailianProfile: minimaxBailianProfile,
    sessionConfigOptions: ({ permissionMode }) => (
      permissionMode === 'full'
        ? [{ id: 'permissionMode', value: 'bypassPermissions' }]
        : []
    ),
  }),
  localAcpBackend({
    id: 'kimi',
    label: 'Kimi Code',
    command: 'kimi',
    args: () => ['acp'],
    sessionConfigOptions: ({ permissionMode }) => (
      permissionMode === 'full'
        ? [{ id: 'mode', value: 'auto' }]
        : []
    ),
  }),
  localAcpBackend({
    id: 'hermes',
    label: 'Hermes',
    command: 'hermes',
    args: () => ['acp', '--accept-hooks'],
    bailianProfile: hermesBailianProfile,
  }),
]
