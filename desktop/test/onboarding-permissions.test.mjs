import assert from 'node:assert/strict'
import test from 'node:test'
import { desktopPermissionStatus, requestDesktopPermission } from '../src/onboarding-permissions.mjs'

test('requests macOS microphone access once, then opens privacy settings if denied', async () => {
  let microphone = 'not-determined'
  const calls = []
  const systemPreferences = {
    getMediaAccessStatus: kind => kind === 'microphone' ? microphone : 'denied',
    askForMediaAccess: async kind => { calls.push(kind); microphone = 'denied' },
  }
  const shell = { openExternal: async url => { calls.push(url) } }
  const options = {
    systemPreferences,
    shell,
    getAccessibility: async () => 'granted',
    onMicrophonePromptClosed: () => calls.push('prompt-closed'),
  }
  assert.deepEqual(await desktopPermissionStatus('darwin', options), {
    microphone: { status: 'not-determined', action: 'request' },
    screen: { status: 'denied', action: 'request' },
    accessibility: { status: 'granted', action: null },
  })
  const updated = await requestDesktopPermission('darwin', 'microphone', options)
  assert.deepEqual(updated.microphone, { status: 'denied', action: 'settings' })
  await requestDesktopPermission('darwin', 'microphone', options)
  assert.deepEqual(calls, [
    'microphone',
    'prompt-closed',
    'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  ])
})

test('requests Screen Recording through the host before falling back to System Settings', async () => {
  let screen = 'denied'
  const calls = []
  const sources = { types: ['window'], thumbnailSize: { width: 0, height: 0 } }
  const options = {
    systemPreferences: { getMediaAccessStatus: kind => kind === 'screen' ? screen : 'granted' },
    getAccessibility: async () => 'granted',
    desktopCapturer: { getSources: async settings => {
      calls.push(settings)
      throw new Error('Failed to get sources.')
    } },
    shell: { openExternal: async pathname => { calls.push(pathname) } },
  }
  assert.deepEqual((await requestDesktopPermission('darwin', 'screen', options)).screen, { status: 'denied', action: 'request' })
  assert.deepEqual(calls, [
    sources,
    'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  ])

  calls.length = 0
  options.desktopCapturer.getSources = async settings => {
    calls.push(settings)
    screen = 'granted'
  }
  assert.deepEqual((await requestDesktopPermission('darwin', 'screen', options)).screen, { status: 'granted', action: null })
  await requestDesktopPermission('darwin', 'screen', options)
  assert.deepEqual(calls, [sources])
})

test('requests Screen Recording in the main app and only resets an invalid grant on retry', async () => {
  let screen = 'denied'
  const calls = []
  const options = {
    systemPreferences: { getMediaAccessStatus: kind => kind === 'screen' ? screen : 'granted' },
    getAccessibility: async () => 'granted',
    requestScreenRecording: async () => { calls.push('request') },
    resetScreenRecording: async () => { calls.push('reset') },
    shell: { openExternal: async () => { calls.push('settings') } },
  }
  await requestDesktopPermission('darwin', 'screen', options)
  assert.deepEqual(calls, ['request', 'settings'])

  calls.length = 0
  await requestDesktopPermission('darwin', 'screen', options, { retry: true })
  assert.deepEqual(calls, ['reset', 'request', 'settings'])

  calls.length = 0
  screen = 'granted'
  await requestDesktopPermission('darwin', 'screen', options, { retry: true })
  assert.deepEqual(calls, [], 'A working grant from an earlier installation is preserved')
})

test('opens Accessibility settings immediately while the helper handles authorization', async () => {
  const calls = []
  let finishRequest
  const nativeRequest = new Promise(resolve => { finishRequest = resolve })
  const options = {
    systemPreferences: { getMediaAccessStatus: () => 'granted' },
    getAccessibility: async request => {
      calls.push(request ? 'request' : 'read')
      return request ? nativeRequest : 'not-determined'
    },
    shell: { openExternal: async pathname => { calls.push(pathname) } },
  }
  const before = await desktopPermissionStatus('darwin', options)
  assert.deepEqual(before.accessibility, { status: 'not-determined', action: 'settings' })
  calls.length = 0

  const pending = requestDesktopPermission('darwin', 'accessibility', options)
  assert.deepEqual(calls, [
    'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
    'request',
  ], 'Opening Settings does not wait for a native permission check')
  finishRequest('granted')
  const after = await pending
  assert.deepEqual(after.screen, { status: 'granted', action: null })
  assert.deepEqual(after.accessibility, { status: 'granted', action: null })
  assert.equal(calls.length, 2, 'The status returned by the native request needs no second check')
})

test('uses platform-specific permission controls and rejects unrecognized actions', async () => {
  assert.deepEqual(await desktopPermissionStatus('linux', {}), { microphone: { status: 'first-use' } })
  const systemPreferences = { getMediaAccessStatus: () => 'denied' }
  const shell = { openExternal: async pathname => { assert.equal(pathname, 'ms-settings:privacy-microphone') } }
  assert.deepEqual(await desktopPermissionStatus('win32', { systemPreferences }), {
    microphone: { status: 'denied', action: 'settings' },
  })
  await requestDesktopPermission('win32', 'microphone', { systemPreferences, shell })
  for (const kind of ['constructor', 'screen', 'https://example.com']) {
    await assert.rejects(requestDesktopPermission('win32', kind, { systemPreferences, shell }), /不支持此权限/)
  }
})
