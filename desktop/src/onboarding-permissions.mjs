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
  return {
    microphone: microphone === 'not-determined'
      ? { status: microphone, action: 'request' }
      : permission(microphone),
    screen: permission(systemPreferences.getMediaAccessStatus('screen')),
    accessibility: permission(await getAccessibility()),
  }
}

export async function requestDesktopPermission(platform, kind, options) {
  const { systemPreferences, shell, getAccessibility } = options
  const statuses = await desktopPermissionStatus(platform, options)
  if (typeof kind !== 'string' || !Object.hasOwn(statuses, kind)) {
    throw new Error('不支持此权限')
  }
  if (statuses[kind].action === 'request') {
    await systemPreferences.askForMediaAccess('microphone')
  } else if (statuses[kind].action === 'settings') {
    if (kind === 'accessibility') await getAccessibility(true)
    await shell.openExternal(settingsPages[platform][kind])
  }
  return desktopPermissionStatus(platform, options)
}
