import { X509Certificate, createHash } from 'node:crypto'
import { request } from 'node:https'
import { isIP } from 'node:net'
import { checkServerIdentity, connect } from 'node:tls'

function pinError(message) {
  return Object.assign(new Error(message), { code: 'gateway_certificate_invalid' })
}

function verifyCertificate(hostname, certificate, fingerprint) {
  if (!certificate.raw
    || createHash('sha256').update(certificate.raw).digest('hex') !== fingerprint) {
    throw pinError('Gateway certificate fingerprint does not match the connection code')
  }
  const identityError = checkServerIdentity(hostname, certificate)
  if (identityError) throw identityError
  const x509 = new X509Certificate(certificate.raw)
  const now = Date.now()
  if (now < Date.parse(x509.validFrom) || now >= Date.parse(x509.validTo)) {
    throw pinError('Gateway certificate is not currently valid')
  }
  return x509.toString()
}

async function pinnedCertificate(url, fingerprint) {
  return new Promise((resolve, reject) => {
    const hostname = url.hostname.replace(/^\[|\]$/gu, '')
    // This unauthenticated TLS connection only reads the certificate. Never
    // send HTTP, a pairing code, a cookie, or a device token over this socket.
    const socket = connect({
      host: hostname,
      port: Number(url.port) || 443,
      servername: isIP(hostname) ? undefined : hostname,
      rejectUnauthorized: false,
    })
    socket.setTimeout(5000, () => socket.destroy(pinError('Gateway certificate check timed out')))
    socket.once('error', reject)
    socket.once('secureConnect', () => {
      try {
        resolve(verifyCertificate(hostname, socket.getPeerCertificate(), fingerprint))
      } catch (error) {
        reject(error)
      } finally {
        socket.destroy()
      }
    })
  })
}

// Node-only adapter. The browser-safe access client accepts this as a dependency
// rather than importing Node TLS into browser/mobile bundles.
export async function createNodeGatewayTransport({
  gatewayUrl,
  fingerprint,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!fingerprint) return { fetchImpl, getTlsOptions: async () => ({}) }
  const origin = new URL(gatewayUrl)
  if (origin.protocol !== 'https:' || !/^[0-9a-f]{64}$/u.test(fingerprint)) {
    throw pinError('A pinned Gateway must use HTTPS and a SHA-256 certificate fingerprint')
  }
  let certificateOptions
  const getTlsOptions = () => {
    // Preparing a saved connection must not require the Gateway to be online.
    // Share successful discovery in memory; a failed probe must be retryable.
    certificateOptions ||= pinnedCertificate(origin, fingerprint).then(ca => ({
      ca,
      rejectUnauthorized: true,
      checkServerIdentity(hostname, certificate) {
        try {
          verifyCertificate(hostname, certificate, fingerprint)
        } catch (error) {
          return error
        }
      },
    })).catch(error => {
      certificateOptions = undefined
      throw error
    })
    return certificateOptions
  }
  return {
    fingerprint,
    getTlsOptions,
    async fetchImpl(input, init = {}) {
      const url = new URL(input)
      if (url.origin !== origin.origin) {
        throw pinError('Pinned Gateway requests cannot change origin')
      }
      const tlsOptions = await getTlsOptions()
      return new Promise((resolve, reject) => {
        // A fresh, strictly verified TLS connection carries the HTTP request.
        // Do not follow redirects or reuse sessions that could skip pin checks.
        const upstream = request(url, {
          ...tlsOptions,
          agent: false,
          method: init.method || 'GET',
          headers: Object.fromEntries(new Headers(init.headers)),
          signal: init.signal,
        }, response => {
          const chunks = []
          response.on('data', chunk => chunks.push(chunk))
          response.once('error', reject)
          response.once('end', () => {
            const headers = new Headers()
            for (let index = 0; index < response.rawHeaders.length; index += 2) {
              headers.append(response.rawHeaders[index], response.rawHeaders[index + 1])
            }
            const status = response.statusCode
            resolve(new Response(
              [204, 205, 304].includes(status) || init.method === 'HEAD'
                ? null : Buffer.concat(chunks),
              { status, statusText: response.statusMessage, headers },
            ))
          })
        })
        upstream.once('error', reject)
        upstream.end(init.body)
      })
    },
  }
}
