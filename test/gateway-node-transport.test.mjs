import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { connect as connectTcp } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { generate } from 'selfsigned'
import { WebSocket, WebSocketServer } from 'ws'
import { main } from '../cli/src/launcher.mjs'
import {
  desktopGatewayTransport,
  parseDesktopGatewayInput,
  prepareDesktopGatewayConnection,
} from '../desktop/src/gateway-connection.mjs'
import { startDesktopRendererServer } from '../desktop/src/renderer-server.mjs'
import { pairGatewayConnectionCode } from '../shared/gateway/access-client.mjs'
import {
  createMemoryGatewayCredentialStore,
  GatewayConnectionProfileStore,
} from '../shared/gateway/connection-profiles.mjs'
import { createNodeGatewayTransport } from '../shared/gateway/node-transport.mjs'
import { encodeGatewayPairingCode } from '../shared/gateway/remote-access.mjs'

async function identity({ host = '127.0.0.1', expired = false } = {}) {
  const generated = await generate([{ name: 'commonName', value: host }], {
    keySize: 2048,
    algorithm: 'sha256',
    notBeforeDate: new Date(Date.now() - 120_000),
    notAfterDate: new Date(Date.now() + (expired ? -60_000 : 3_600_000)),
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames: [{ type: 7, ip: host }] },
    ],
  })
  return {
    key: generated.private,
    cert: generated.cert,
    fingerprint: new X509Certificate(generated.cert).fingerprint256.replaceAll(':', '').toLowerCase(),
  }
}

const firstIdentity = await identity()
const secondIdentity = await identity()

async function gateway(t, certificate = firstIdentity) {
  const requests = []
  const server = createServer(certificate, async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    requests.push({ url: request.url, authorization: request.headers.authorization, body: Buffer.concat(chunks).toString() })
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify(request.url.endsWith('/pair') ? {
      device: { id: 'paired-device' },
      access_token: 'private-test-device-token',
      owner_id: 'personal',
    } : { backend: { kind: 'none' } }))
  })
  const sockets = new Set()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  const websocketServer = new WebSocketServer({ noServer: true })
  server.on('upgrade', (request, socket, head) => {
    requests.push({ url: request.url, authorization: request.headers.authorization })
    websocketServer.handleUpgrade(request, socket, head, client => client.send('connected'))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    for (const client of websocketServer.clients) client.terminate()
    websocketServer.close()
    const closed = new Promise(resolve => server.close(resolve))
    for (const socket of sockets) socket.destroy()
    await closed
  })
  const origin = `https://127.0.0.1:${server.address().port}`
  return {
    origin, server, requests,
    code: {
      version: 1, gateway_url: origin, pairing_code: 'one-use-secret',
      expires_at: Date.now() + 60_000, fingerprint: certificate.fingerprint,
    },
  }
}

function profiles(t) {
  const directory = mkdtempSync(join(tmpdir(), 'qwaudio-pinned-client-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const options = {
    filePath: join(directory, 'connections.json'),
    credentialStore: createMemoryGatewayCredentialStore(),
  }
  return { directory, options, store: new GatewayConnectionProfileStore(options) }
}

async function websocketMessage(url, options) {
  const socket = new WebSocket(url, { ...options, handshakeTimeout: 2000 })
  try {
    const [message] = await once(socket, 'message')
    return message.toString()
  } finally {
    socket.terminate()
  }
}

test('unpinned HTTPS and local HTTP keep their existing fetch and TLS trust path', async () => {
  const fetchImpl = async () => Response.json({ ok: true })
  for (const gatewayUrl of ['https://trusted.example.test', 'http://127.0.0.1:3101']) {
    const transport = await createNodeGatewayTransport({ gatewayUrl, fetchImpl })
    assert.equal(transport.fetchImpl, fetchImpl)
    assert.deepEqual(await transport.getTlsOptions(), {})
  }
  await assert.rejects(createNodeGatewayTransport({
    gatewayUrl: 'http://127.0.0.1:3101', fingerprint: firstIdentity.fingerprint,
  }), /must use HTTPS/)
})

test('ordinary trusted HTTPS still uses the built-in fetch with normal CA verification', async t => {
  const remote = await gateway(t)
  const saved = profiles(t)
  const trustedCertificate = join(saved.directory, 'test-trusted-ca.pem')
  writeFileSync(trustedCertificate, firstIdentity.cert)
  const helper = new URL('../shared/gateway/node-transport.mjs', import.meta.url).href
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { createNodeGatewayTransport } from ${JSON.stringify(helper)}
    const transport = await createNodeGatewayTransport({ gatewayUrl: ${JSON.stringify(remote.origin)} })
    assert.equal(transport.fetchImpl, globalThis.fetch)
    assert.deepEqual(await transport.getTlsOptions(), {})
    const response = await transport.fetchImpl(${JSON.stringify(remote.origin + '/api/health')})
    assert.equal(response.status, 200)
  `], {
    env: { ...process.env, NODE_USE_SYSTEM_CA: '0', NODE_EXTRA_CA_CERTS: trustedCertificate },
    timeout: 10_000,
  })
  assert.equal(remote.requests.length, 1)
})

test('CLI connect persists the pin and a fresh TUI launch uses it for HTTPS and WSS', async t => {
  const remote = await gateway(t)
  const saved = profiles(t)
  const dependencies = {
    env: {},
    stdout: { write() {} },
    prepareEnvironment: () => ({ stateDirectory: saved.directory }),
    createConnectionProfiles: () => new GatewayConnectionProfileStore(saved.options),
    acquireInstance: () => ({ release() {} }),
    runMinimalTui: async options => {
      assert.equal(options.accessToken, 'private-test-device-token')
      assert.equal(options.fingerprint, firstIdentity.fingerprint)
      assert.equal(await websocketMessage(remote.origin.replace('https:', 'wss:') + '/api/realtime', {
        ...await options.gatewayTransport.getTlsOptions(),
        agent: false,
        headers: { authorization: `Bearer ${options.accessToken}` },
      }), 'connected')
      return 0
    },
  }
  assert.equal(await main(['connect', encodeGatewayPairingCode(remote.code)], dependencies), 0)
  assert.equal(saved.store.get('cli-default').fingerprint, firstIdentity.fingerprint)
  assert.doesNotMatch(readFileSync(saved.options.filePath, 'utf8'), /private-test-device-token|one-use-secret/)
  assert.equal(await main(['tui'], dependencies), 0)
  assert.equal(remote.requests.filter(item => item.url.endsWith('/pair')).length, 1)
  assert.equal(JSON.parse(remote.requests[0].body).code, 'one-use-secret')
  assert.equal(remote.requests[1].authorization, 'Bearer private-test-device-token')
  assert.equal(remote.requests[2].authorization, 'Bearer private-test-device-token')

  remote.server.setSecureContext(secondIdentity)
  await assert.rejects(main(['tui'], dependencies), /fingerprint/)
  assert.equal(remote.requests.length, 3, 'a changed server certificate must receive no token')
})

test('desktop pairing and persisted reconnect pin the renderer HTTPS/WSS proxy', async t => {
  const remote = await gateway(t)
  const saved = profiles(t)
  const connection = await prepareDesktopGatewayConnection(
    parseDesktopGatewayInput(encodeGatewayPairingCode(remote.code)),
    {
      profileStore: saved.store, clientInstanceId: 'desktop-instance', label: 'Desktop',
      fetchImpl: () => assert.fail('pin verification must not fall back to an injected fetch'),
    },
  )
  assert.equal(connection.connected, true)
  assert.equal(saved.store.get('desktop').fingerprint, firstIdentity.fingerprint)
  const transport = await desktopGatewayTransport(remote.origin, new GatewayConnectionProfileStore(saved.options))
  const renderer = await startDesktopRendererServer({
    webRoot: saved.directory,
    target: remote.origin,
    accessToken: connection.credential,
    tlsOptions: () => transport.getTlsOptions(),
  })
  t.after(() => renderer.close())
  assert.equal((await fetch(`${renderer.baseUrl}api/health`)).status, 200)
  assert.equal(await websocketMessage(renderer.baseUrl.replace('http:', 'ws:') + 'api/realtime', {
    origin: renderer.origin,
  }), 'connected')
  assert.equal(remote.requests[1].authorization, 'Bearer private-test-device-token')
  assert.equal(remote.requests[2].authorization, 'Bearer private-test-device-token')

  remote.server.setSecureContext(secondIdentity)
  assert.equal((await fetch(`${renderer.baseUrl}api/health`)).status, 502)
  const socket = new WebSocket(renderer.baseUrl.replace('http:', 'ws:') + 'api/realtime', { origin: renderer.origin })
  const [code] = await once(socket, 'close')
  assert.equal(code, 1011)
  assert.equal(remote.requests.length, 3, 'proxy must verify a replaced certificate before sending HTTP or WS credentials')
  const restartedTransport = await desktopGatewayTransport(remote.origin, saved.store)
  await assert.rejects(restartedTransport.getTlsOptions(), /fingerprint/)
})

test('a saved offline desktop Gateway still prepares its UI and reconnects when it returns', async t => {
  const remote = await gateway(t)
  const saved = profiles(t)
  await saved.store.save({
    id: 'desktop', gateway_url: remote.origin,
    device_id: 'desktop-device', credential_ref: 'gateway/desktop-device',
    client_instance_id: 'desktop-instance', fingerprint: firstIdentity.fingerprint,
  }, 'private-test-device-token')
  await new Promise(resolve => remote.server.close(resolve))

  const restoredStore = new GatewayConnectionProfileStore(saved.options)
  const transport = await desktopGatewayTransport(remote.origin, restoredStore)
  const prepared = await prepareDesktopGatewayConnection({
    origin: remote.origin, remote: true, pairingCode: null,
  }, { profileStore: restoredStore })
  assert.equal(prepared.connected, true)
  assert.equal(prepared.credential, 'private-test-device-token')
  const renderer = await startDesktopRendererServer({
    webRoot: saved.directory, target: remote.origin, accessToken: prepared.credential,
    tlsOptions: () => transport.getTlsOptions(),
  })
  t.after(() => renderer.close())
  assert.equal((await fetch(`${renderer.baseUrl}api/health`)).status, 502)
  await assert.rejects(websocketMessage(renderer.baseUrl.replace('http:', 'ws:') + 'api/realtime', {
    origin: renderer.origin,
  }))
  assert.deepEqual(remote.requests, [])

  remote.server.listen(Number(new URL(remote.origin).port), '127.0.0.1')
  await once(remote.server, 'listening')
  assert.equal((await fetch(`${renderer.baseUrl}api/health`)).status, 200)
  assert.equal(await websocketMessage(renderer.baseUrl.replace('http:', 'ws:') + 'api/realtime', {
    origin: renderer.origin,
  }), 'connected')
  assert.equal(remote.requests.length, 2)
  assert.equal(remote.requests[0].authorization, 'Bearer private-test-device-token')
  assert.equal(remote.requests[1].authorization, 'Bearer private-test-device-token')
  assert.doesNotMatch(readFileSync(saved.options.filePath, 'utf8'), /BEGIN CERTIFICATE/)
})

test('desktop handles a reset upgrade socket while lazy TLS discovery is pending', async t => {
  const remote = await gateway(t)
  const saved = profiles(t)
  let releaseProbe
  let probeStarted
  const started = new Promise(resolve => { probeStarted = resolve })
  const pending = new Promise(resolve => { releaseProbe = resolve })
  const renderer = await startDesktopRendererServer({
    webRoot: saved.directory, target: remote.origin,
    tlsOptions: async () => {
      probeStarted()
      return pending
    },
  })
  t.after(() => renderer.close())
  const url = new URL(`${renderer.baseUrl}api/realtime`)
  const socket = connectTcp(Number(url.port), '127.0.0.1')
  await once(socket, 'connect')
  socket.write([
    `GET ${url.pathname} HTTP/1.1`, `Host: ${url.host}`, `Origin: ${renderer.origin}`,
    'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', '', '',
  ].join('\r\n'))
  await started
  socket.resetAndDestroy()
  await once(socket, 'close')
  // Keep discovery pending until the loopback TCP reset reaches the server.
  await new Promise(resolve => setTimeout(resolve, 20))
  releaseProbe({})
  assert.deepEqual(remote.requests, [])
})

test('closing the desktop renderer cancels upgrades waiting for TLS discovery', { timeout: 2000 }, async t => {
  const remote = await gateway(t)
  const saved = profiles(t)
  let releaseProbe
  let probeStarted
  const started = new Promise(resolve => { probeStarted = resolve })
  const pending = new Promise(resolve => { releaseProbe = resolve })
  const renderer = await startDesktopRendererServer({
    webRoot: saved.directory, target: remote.origin,
    tlsOptions: async () => {
      probeStarted()
      return pending
    },
  })
  t.after(() => renderer.close())
  const url = new URL(`${renderer.baseUrl}api/realtime`)
  const socket = connectTcp(Number(url.port), '127.0.0.1')
  t.after(() => {
    socket.destroy()
    releaseProbe({})
  })
  await once(socket, 'connect')
  socket.write([
    `GET ${url.pathname} HTTP/1.1`, `Host: ${url.host}`, `Origin: ${renderer.origin}`,
    'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', '', '',
  ].join('\r\n'))
  await started
  const closed = renderer.close()
  await once(socket, 'close')
  await closed
  releaseProbe({})
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(remote.requests, [])
})

test('wrong pin and missing pin-aware transport fail before sending the pairing code', async t => {
  const remote = await gateway(t)
  const saved = profiles(t)
  const pairing = { ...remote.code, fingerprint: secondIdentity.fingerprint }
  const options = {
    device: { id: 'cli-device', type: 'cli' }, clientInstanceId: 'cli-device',
    profileStore: saved.store,
    fetchImpl: () => assert.fail('must not send the code through an unverified fetch'),
  }
  await assert.rejects(pairGatewayConnectionCode(pairing, {
    ...options, createTransport: createNodeGatewayTransport,
  }), /fingerprint/)
  await assert.rejects(pairGatewayConnectionCode(pairing, options), /certificate-verifying transport/)
  assert.deepEqual(remote.requests, [])
  assert.deepEqual(saved.store.list(), [])
})

test('correct pin does not bypass hostname or certificate expiry checks', async t => {
  for (const certificate of [await identity({ host: '127.0.0.2' }), await identity({ expired: true })]) {
    const remote = await gateway(t, certificate)
    const transport = await createNodeGatewayTransport({
      gatewayUrl: remote.origin, fingerprint: certificate.fingerprint,
    })
    await assert.rejects(transport.getTlsOptions(), /IP|valid/)
    assert.deepEqual(remote.requests, [])
  }
})

test('pinned transport rejects cross-origin fetches without forwarding credentials', async t => {
  const remote = await gateway(t)
  const transport = await createNodeGatewayTransport({
    gatewayUrl: remote.origin, fingerprint: firstIdentity.fingerprint,
  })
  await assert.rejects(transport.fetchImpl('https://other.example.test/api/health', {
    headers: { authorization: 'Bearer secret' },
  }), /cannot change origin/)
  assert.deepEqual(remote.requests, [])
})
