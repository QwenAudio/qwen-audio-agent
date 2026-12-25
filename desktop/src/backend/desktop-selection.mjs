// Computer Use runs inside the desktop Gateway. Keep the configured Gateway
// protocol intact so returning to it never reconstructs a credential profile.
export const COMPUTER_BACKEND = 'computer_use'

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

export function desktopBackendReport(report, available) {
  if (!available && !report?.backends?.some(item => item.id === COMPUTER_BACKEND)) return report
  const ordinary = (report?.backends || []).filter(item => item.id !== COMPUTER_BACKEND)
  if (!available) return { ...report, backends: ordinary }
  return {
    ...report,
    backends: [
      { id: COMPUTER_BACKEND, label: 'Computer Use', ready: true,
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
