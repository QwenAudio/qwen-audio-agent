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

export async function requestDesktopPermission(platform, kind, options) {
  const { systemPreferences, shell, getAccessibility, desktopCapturer } = options
  const statuses = await desktopPermissionStatus(platform, options)
  if (typeof kind !== 'string' || !Object.hasOwn(statuses, kind)) {
    throw new Error('不支持此权限')
  }
  if (statuses[kind].action === 'request') {
    if (kind === 'screen') {
      // Electron asks macOS on behalf of the main app before listing sources.
      // Disable thumbnails so onboarding only requests access.
      await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } })
        .catch(() => {}) // Electron rejects when macOS has not granted the request.
      if (systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
        await shell.openExternal(settingsPages.darwin.screen)
      }
    } else {
      await systemPreferences.askForMediaAccess('microphone')
    }
  } else if (statuses[kind].action === 'settings') {
    if (kind === 'accessibility') await getAccessibility(true)
    await shell.openExternal(settingsPages[platform][kind])
  }
  return desktopPermissionStatus(platform, options)
}
