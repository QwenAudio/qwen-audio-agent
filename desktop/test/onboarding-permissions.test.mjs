import assert from 'node:assert/strict'
import test from 'node:test'
import { desktopPermissionStatus, requestDesktopPermission } from '../src/onboarding-permissions.mjs'

test('requests macOS microphone access once, then opens privacy settings if denied', async () => {
  let microphone = 'not-determined'
  const calls = []
  const systemPreferences = {
    getMediaAccessStatus: kind => kind === 'microphone' ? microphone : 'denied',
    isTrustedAccessibilityClient: prompt => { assert.equal(prompt, false); return true },
    askForMediaAccess: async kind => { calls.push(kind); microphone = 'denied' },
  }
  const shell = { openExternal: async url => { calls.push(url) } }
  assert.deepEqual(desktopPermissionStatus('darwin', systemPreferences), {
    microphone: { status: 'not-determined', action: 'request' },
    screen: { status: 'denied', action: 'settings' },
    accessibility: { status: 'granted', action: null },
  })
  const updated = await requestDesktopPermission('darwin', 'microphone', { systemPreferences, shell })
  assert.deepEqual(updated.microphone, { status: 'denied', action: 'settings' })
  await requestDesktopPermission('darwin', 'microphone', { systemPreferences, shell })
  await requestDesktopPermission('darwin', 'screen', { systemPreferences, shell })
  await requestDesktopPermission('darwin', 'accessibility', { systemPreferences, shell })
  assert.deepEqual(calls, [
    'microphone',
    'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
    'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  ])
})

test('uses platform-specific permission controls and rejects unrecognized actions', async () => {
  assert.deepEqual(desktopPermissionStatus('linux', {}), { microphone: { status: 'first-use' } })
  const systemPreferences = { getMediaAccessStatus: () => 'denied' }
  const shell = { openExternal: async pathname => { assert.equal(pathname, 'ms-settings:privacy-microphone') } }
  assert.deepEqual(desktopPermissionStatus('win32', systemPreferences), {
    microphone: { status: 'denied', action: 'settings' },
  })
  await requestDesktopPermission('win32', 'microphone', { systemPreferences, shell })
  for (const kind of ['constructor', 'screen', 'https://example.com']) {
    await assert.rejects(requestDesktopPermission('win32', kind, { systemPreferences, shell }), /不支持此权限/)
  }
})
