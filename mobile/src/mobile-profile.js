import { randomUUID } from '../../shared/runtime-crypto.mjs'
import {
  assertGatewayPairingCodeActive,
  decodeGatewayConnectionCode,
  gatewayOriginFromWebSocketUrl,
} from '../../shared/gateway/remote-access.mjs'

export const MOBILE_GATEWAY_PROFILE_KEY = 'mobile-gateway-profile'
export const MOBILE_DEVICE_ID_KEY = 'mobile-device-id'

function assertSecureMobileGatewayUrl(gatewayUrl) {
  if (new URL(gatewayUrl).protocol === 'https:') return
  const error = new Error('移动端连接需要可信的 HTTPS Gateway；请使用安全连接码重新配对')
  error.code = 'mobile_gateway_requires_https'
  throw error
}

export function parseMobileGatewayProfile(value) {
  if (!value || typeof value !== 'object') return null
  const gatewayUrl = String(value.gatewayUrl || '').trim()
  const accessToken = String(value.accessToken || '').trim()
  const deviceId = String(value.deviceId || '').trim()
  const clientInstanceId = String(value.clientInstanceId || '').trim()
  try {
    const url = new URL(gatewayUrl)
    if (
      url.protocol !== 'https:'
      || (value.fingerprint !== undefined && !/^[0-9a-f]{64}$/u.test(value.fingerprint))
      || url.origin !== gatewayUrl
    ) return null
  } catch {
    return null
  }
  if (!accessToken || !deviceId || !clientInstanceId) return null
  return {
    gatewayUrl,
    accessToken,
    ...(value.fingerprint ? { fingerprint: value.fingerprint } : {}),
    deviceId,
    clientInstanceId,
    label: String(value.label || '').trim() || 'Mobile',
  }
}

export function mobileGatewayTransport(profile) {
  if (profile?.gatewayUrl) assertSecureMobileGatewayUrl(profile.gatewayUrl)
  const parsed = parseMobileGatewayProfile(profile)
  if (!parsed) throw new TypeError('complete mobile Gateway profile is required')
  return {
    gatewayUrl: parsed.gatewayUrl,
    accessToken: parsed.accessToken,
    clientType: 'mobile',
    clientLabel: parsed.label,
    clientInstanceId: parsed.clientInstanceId,
  }
}

export async function pairMobileGateway(pairingUrl, {
  request,
  deviceId,
  clientInstanceId = randomUUID(),
  label = 'Mobile',
} = {}) {
  const decoded = decodeGatewayConnectionCode(pairingUrl)
  if (decoded.kind === 'direct') {
    const direct = decoded.connection
    const gatewayUrl = gatewayOriginFromWebSocketUrl(direct.websocket_url)
    assertSecureMobileGatewayUrl(gatewayUrl)
    return parseMobileGatewayProfile({
      gatewayUrl,
      accessToken: direct.access_token,
      deviceId: direct.device_id,
      clientInstanceId,
      label: direct.label || label,
    })
  }
  if (typeof request !== 'function') throw new TypeError('pairing request is required')
  const pairingCode = assertGatewayPairingCodeActive(decoded.connection)
  const gateway = new URL(pairingCode.gateway_url)
  assertSecureMobileGatewayUrl(gateway.href)
  const id = String(deviceId || '').trim() || `mobile_${randomUUID()}`
  const response = await request(`${gateway.origin}/api/access/pair`, {
    code: pairingCode.pairing_code,
    device: { id, type: 'mobile', label },
  }, pairingCode.fingerprint)
  if (!response || response.status < 200 || response.status >= 300) {
    const message = response?.data?.error || `配对失败（${response?.status || 'network'}）`
    const error = new Error(message)
    error.code = response?.data?.code || 'mobile_pairing_failed'
    throw error
  }
  const profile = parseMobileGatewayProfile({
    gatewayUrl: gateway.origin,
    ...(pairingCode.fingerprint ? { fingerprint: pairingCode.fingerprint } : {}),
    accessToken: response.data?.access_token,
    deviceId: response.data?.device?.id || id,
    clientInstanceId,
    label,
  })
  if (!profile) throw new Error('Gateway 返回的配对信息不完整，请重新生成连接码')
  return profile
}
