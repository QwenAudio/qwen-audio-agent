import { resolve } from 'node:path'
import { MUSE_BAILIAN_KEY_ENV } from '../../../../../shared/backend/bailian-reuse.mjs'
import { backendVoiceReuse } from '../../../../../shared/backend/voice-reuse.mjs'
import { bailianProfileDirectory } from '../bailian-profile.mjs'
import { writePrivateFile } from '../private-file.mjs'

export function createMuseBailianProfile(env, platform = process.platform) {
  const reuse = backendVoiceReuse('muse', env)
  if (!reuse) return null
  const directory = bailianProfileDirectory('muse', env)
  const configDirectory = resolve(directory, 'config')
  const { model, openAiUrl } = reuse
  // Muse binds the command's result to this endpoint. Keep the real key in
  // the launch environment and pass only its variable name to the command.
  const bearerCommand = platform === 'win32'
    ? ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
      `[Console]::WriteLine([Environment]::GetEnvironmentVariable('${MUSE_BAILIAN_KEY_ENV}'))`]
    : ['/bin/sh', '-c', `printf '%s\\n' "$${MUSE_BAILIAN_KEY_ENV}"`]
  return {
    model,
    env: { XDG_CONFIG_HOME: configDirectory, XDG_DATA_HOME: resolve(directory, 'data') },
    prepare() {
      writePrivateFile(resolve(configDirectory, 'muse', 'settings.json'), JSON.stringify({
        schema_version: 1,
        provider: 'meta',
        model,
        endpoint_transport: { base_url: openAiUrl, auth: 'command', bearer_command: bearerCommand },
        model_catalog: [{
          provider_id: 'meta',
          profile_id: 'tbh',
          model_id: model,
          context_limit: 262144,
          is_default: true,
          display_label: model,
        }],
        telemetry: { enabled: false },
        tui: { feedback_enabled: false },
      }))
    },
  }
}
