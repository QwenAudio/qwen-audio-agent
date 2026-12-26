import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import { GATEWAY_CLIENT_PROTOCOL_VERSION } from '../../shared/protocol/gateway-client-protocol.mjs'

async function run(t, mode) {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, backend: { enabled: false } }))
  })
  const gateway = new WebSocketServer({ server })
  t.after(() => {
    for (const socket of gateway.clients) socket.terminate()
    gateway.close()
    server.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  gateway.on('connection', socket => {
    socket.once('message', raw => {
      const hello = JSON.parse(raw.toString())
      assert.equal(hello.type, 'session.hello')
      if (mode !== 'handshake') {
        socket.send(JSON.stringify({
          type: 'session.ready', event_id: 'ready', request_event_id: hello.event_id,
          protocol_version: GATEWAY_CLIENT_PROTOCOL_VERSION, session_id: 'main', capabilities: [],
        }))
      }
      if (mode !== 'exit') socket.close(1001, 'gateway stopping')
    })
  })
  const child = spawn(process.execPath, [
    fileURLToPath(new URL('../src/text-cli.mjs', import.meta.url)),
    '--url', 'http://127.0.0.1:' + server.address().port,
  ], {
    stdio: 'pipe', timeout: 20_000,
    env: { ...process.env, QWEN_AUDIO_AGENT_ACCESS_TOKEN: '', QWEN_AUDIO_GATEWAY_CLIENT_TOKEN: '' },
  })
  const closed = once(child, 'close')
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk })
  if (mode === 'exit') child.stdin.end('/exit\n')
  const [code, signal] = await closed
  assert.equal(signal, null, 'must exit on disconnect without waiting for another line')
  return { code, output }
}

for (const mode of ['handshake', 'ready']) {
  test('text CLI reports a lost Gateway during ' + mode, async t => {
    const { code, output } = await run(t, mode)
    assert.equal(code, 1)
    assert.match(output, /连接已断开/)
    assert.equal(output.includes('已连接(文本模式'), mode === 'ready')
  })
}

test('text CLI still exits normally on /exit', async t => {
  const { code, output } = await run(t, 'exit')
  assert.equal(code, 0)
  assert.doesNotMatch(output, /连接已断开/)
})
