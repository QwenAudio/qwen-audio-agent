const settingsPages = {
  darwin: {
    microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
    screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
    accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  },
  win32: { microphone: 'ms-settings:privacy-microphone' },
}

export async function desktopPermissionStatus(platform, { systemPreferences, getAccessibility }) {
  if (platform !== 'darwin' && platform !== 'win32') {
    return { microphone: { status: 'first-use' } }
  }
  const microphone = systemPreferences.getMediaAccessStatus('microphone')
  const permission = status => ({ status, action: status === 'granted' ? null : 'settings' })
  if (platform === 'win32') return { microphone: permission(microphone) }
  const screen = systemPreferences.getMediaAccessStatus('screen')
  return {
    microphone: microphone === 'not-determined'
      ? { status: microphone, action: 'request' }
      : permission(microphone),
    // macOS reports both an unset and a declined Screen Recording grant as denied.
    screen: screen === 'denied' || screen === 'not-determined'
      ? { status: screen, action: 'request' }
      : permission(screen),
    accessibility: permission(await getAccessibility()),
  }
}

export async function requestDesktopPermission(platform, kind, options, { retry = false } = {}) {
  const {
    systemPreferences, shell, getAccessibility, desktopCapturer, onMicrophonePromptClosed,
    requestScreenRecording, resetScreenRecording,
  } = options
  if (platform === 'darwin' && kind === 'accessibility') {
    // The helper checks whether to prompt. Open the pane without waiting for its response.
    const [, accessibility] = await Promise.all([
      shell.openExternal(settingsPages.darwin.accessibility),
      getAccessibility(true),
    ])
    return desktopPermissionStatus(platform, { ...options, getAccessibility: () => accessibility })
  }
  const statuses = await desktopPermissionStatus(platform, options)
  if (typeof kind !== 'string' || !Object.hasOwn(statuses, kind)) {
    throw new Error('不支持此权限')
  }
  if (statuses[kind].action === 'request') {
    if (kind === 'screen') {
      // An upgrade can leave a checked entry tied to the previous signature.
      // Only clear the app's own invalid grant after an explicit retry.
      if (retry && resetScreenRecording) await resetScreenRecording()
      if (requestScreenRecording) await requestScreenRecording().catch(() => {})
      else await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } })
        .catch(() => {})
      if (systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
        await shell.openExternal(settingsPages.darwin.screen)
      }
    } else {
      try {
        await systemPreferences.askForMediaAccess('microphone')
      } finally {
        onMicrophonePromptClosed?.()
      }
    }
  } else if (statuses[kind].action === 'settings') {
    await shell.openExternal(settingsPages[platform][kind])
  }
  return desktopPermissionStatus(platform, options)
}
