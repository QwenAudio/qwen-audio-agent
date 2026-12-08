import { X509Certificate, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:https'
import { isIPv4 } from 'node:net'
import { once } from 'node:events'
import { join } from 'node:path'

async function lanIdentity(directory, host) {
  if (!isIPv4(host)) throw new Error('LAN TLS requires an IPv4 address')
  const file = join(directory, `lan-tls-${host}.json`)
  try {
    const identity = JSON.parse(await readFile(file, 'utf8'))
    const certificate = new X509Certificate(identity.cert)
    if (certificate.checkIP(host) && Date.parse(certificate.validTo) > Date.now()) return identity
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const { generate } = await import('selfsigned')
  const { private: key, cert } = await generate([{ name: 'commonName', value: host }], {
    algorithm: 'sha256',
    keySize: 2048,
    notAfterDate: new Date(Date.now() + 365 * 86400000),
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames: [{ type: 7, ip: host }] },
    ],
  })
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = `${file}.${randomUUID()}`
  try {
    await writeFile(temporary, JSON.stringify({ key, cert }), { mode: 0o600, flag: 'wx' })
    await rename(temporary, file)
  } finally {
    await rm(temporary, { force: true })
  }
  return { key, cert }
}

export async function listenLanTls({ host, port, directory, app, onUpgrade }) {
  const identity = await lanIdentity(directory, host)
  const listener = createServer({ ...identity, minVersion: 'TLSv1.2' }, app)
  listener.on('upgrade', onUpgrade)
  const sockets = new Set()
  listener.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  listener.listen(port, host)
  await once(listener, 'listening')
  let closed
  return {
    fingerprint: new X509Certificate(identity.cert).fingerprint256.replaceAll(':', '').toLowerCase(),
    close: () => closed ||= new Promise(resolve => {
      listener.close(resolve)
      for (const socket of sockets) socket.destroy()
    }),
  }
}
