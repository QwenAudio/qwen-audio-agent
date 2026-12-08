import { SecureStorage } from '@aparajita/capacitor-secure-storage'
import { App as CapacitorApp } from '@capacitor/app'
import {
  CapacitorBarcodeScanner,
  CapacitorBarcodeScannerCameraDirection,
  CapacitorBarcodeScannerScanOrientation,
  CapacitorBarcodeScannerTypeHint,
} from '@capacitor/barcode-scanner'
import { CapacitorHttp, registerPlugin } from '@capacitor/core'
import { pinnedTransport } from './pinned-transport.js'
import { Preferences } from '@capacitor/preferences'
import {
  MOBILE_DEVICE_ID_KEY,
  MOBILE_GATEWAY_PROFILE_KEY,
  parseMobileGatewayProfile,
} from './mobile-profile.js'
import { randomUUID } from '../../shared/runtime-crypto.mjs'

export async function loadMobileGatewayProfile() {
  const saved = await SecureStorage.get(MOBILE_GATEWAY_PROFILE_KEY)
  if (saved?.gatewayUrl?.startsWith('http://')) {
    throw new Error('旧局域网配置需要升级，请重新扫描电脑上的 HTTPS 连接码')
  }
  return parseMobileGatewayProfile(saved)
}

export async function saveMobileGatewayProfile(profile) {
  await SecureStorage.set(MOBILE_GATEWAY_PROFILE_KEY, profile)
}

export async function removeMobileGatewayProfile() {
  await SecureStorage.remove(MOBILE_GATEWAY_PROFILE_KEY)
}

export async function mobileDeviceId() {
  const current = await Preferences.get({ key: MOBILE_DEVICE_ID_KEY })
  if (current.value) return current.value
  const value = `mobile_${randomUUID()}`
  await Preferences.set({ key: MOBILE_DEVICE_ID_KEY, value })
  return value
}

const lanTls = registerPlugin('LanTls')

export function mobilePinnedTransport(profile) {
  return pinnedTransport(lanTls, profile)
}

export async function mobilePairingRequest(url, data, fingerprint) {
  if (fingerprint) {
    const result = await lanTls.request({
      url, fingerprint, method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    })
    return { status: result.status, data: JSON.parse(result.body || '{}') }
  }
  return CapacitorHttp.post({
    url,
    data,
    headers: { 'Content-Type': 'application/json' },
    connectTimeout: 10_000,
    readTimeout: 10_000,
  })
}

export async function scanGatewayPairingCode() {
  const result = await CapacitorBarcodeScanner.scanBarcode({
    hint: CapacitorBarcodeScannerTypeHint.QR_CODE,
    cameraDirection: CapacitorBarcodeScannerCameraDirection.BACK,
    scanOrientation: CapacitorBarcodeScannerScanOrientation.ADAPTIVE,
    scanInstructions: '扫描 Gateway CLI 输出的连接码',
    cancelButtonAccessibilityLabel: '取消扫描',
  })
  return String(result.ScanResult || '').trim()
}

export async function mobileLaunchUrl() {
  return (await CapacitorApp.getLaunchUrl())?.url || ''
}

export function onMobileUrlOpen(listener) {
  let handle
  let disposed = false
  CapacitorApp.addListener('appUrlOpen', event => listener(event.url)).then(value => {
    if (disposed) return value.remove()
    handle = value
  })
  return () => {
    disposed = true
    handle?.remove()
  }
}
