import { computerModelConnection, hasInvalidComputerOverrides, supportsSkydiveFrontend } from '../../../shared/computer-settings.mjs'

// Computer Use runs inside the desktop Gateway. Keep the configured Gateway
// protocol intact so returning to it never reconstructs a credential profile.
export const COMPUTER_BACKEND = 'computer_use'
export const SKYDIVE_FRONTEND_REQUIRED = 'Skydive 目前只支持 Qwen Audio Realtime 前台。'

export function skydiveFrontendAvailable(settings) {
  return supportsSkydiveFrontend(settings?.realtimeProvider, settings?.realtimeModel)
}

// Validate only when activating this mode. A missing visual account must
// never invalidate an otherwise healthy voice frontend or ordinary backend.
export function validateSkydiveSettings(settings, env) {
  if (!skydiveFrontendAvailable(settings)) throw Error(SKYDIVE_FRONTEND_REQUIRED)
  if (hasInvalidComputerOverrides(env)) {
    throw Error('请在 config.env 或环境变量中检查 Skydive 的慢脑模型和截图数量。')
  }
  if (settings.invalidComputerFields?.length) throw Error('请在后台设置中修正 Skydive 配置。')
  computerModelConnection(env)
}

export function createDesktopSelection(protocol, startComputer = false) {
  let previous = protocol
  let current = startComputer ? COMPUTER_BACKEND : protocol
  return {
    get current() { return current },
    get computer() { return current === COMPUTER_BACKEND },
    get previous() { return previous },
    select(id) {
      if (id !== COMPUTER_BACKEND) previous = id
      current = id
    },
  }
}

export function desktopBackendReport(report, available, settings) {
  if (!available && !report?.backends?.some(item => item.id === COMPUTER_BACKEND)) return report
  const ordinary = (report?.backends || []).filter(item => item.id !== COMPUTER_BACKEND)
  if (!available) return { ...report, backends: ordinary }
  const supported = skydiveFrontendAvailable(settings)
  return {
    ...report,
    backends: [
      { id: COMPUTER_BACKEND, label: 'Skydive', ready: supported,
        issues: supported ? [] : [SKYDIVE_FRONTEND_REQUIRED],
        onboarding: { configuration: { voiceReuseAvailable: false } } },
      ...ordinary,
    ],
  }
}

export function gatewaySettingsPatch(settings) {
  if (settings.agentProtocol !== COMPUTER_BACKEND) return settings
  const patch = { ...settings }
  for (const key of ['agentProtocol', 'backendModel', 'backendVoiceReuse',
    'backendNativePreferences', 'backendOwnership', 'backendUrl', 'backendCredential']) {
    delete patch[key]
  }
  return patch
}
