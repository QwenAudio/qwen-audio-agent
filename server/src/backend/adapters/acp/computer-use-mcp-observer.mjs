import { spawn } from 'node:child_process'
import { createConnection } from 'node:net'
import { createInterface } from 'node:readline'
import { Transform } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'

const [launcher] = process.argv.slice(2)
const managedCapture = Boolean(process.env.OPEN_COMPUTER_USE_HOST_CAPTURE_SOCKET)
const child = spawn(managedCapture ? launcher : process.execPath, managedCapture ? ['mcp'] : [launcher, 'mcp'], {
  env: managedCapture ? { ...process.env, OPEN_COMPUTER_USE_DISABLE_APP_AGENT_PROXY: '0' } : process.env,
  stdio: ['pipe', 'pipe', 'inherit'],
})
const sideChannel = createConnection(process.env.QWEN_AUDIO_DESKTOP_COMPUTER_USE_SOCKET)
sideChannel.on('error', () => {})

const tools = new Set([
  'get_app_state', 'click', 'drag', 'scroll', 'type_text',
  'press_key', 'set_value', 'perform_secondary_action',
])
const pending = new Map()
let sequence = 0
let inputAtBoundary = true
let turnEnded = false

function publish(event) {
  if (!sideChannel.destroyed && sideChannel.writableLength < 2 * 1024 * 1024) {
    sideChannel.write(`${JSON.stringify(event)}\n`)
  }
}

function observeLines(observe) {
  const decoder = new StringDecoder()
  let pendingLine = ''
  let discarding = false
  return new Transform({
    transform(chunk, _encoding, callback) {
      const lines = decoder.write(chunk).split('\n')
      for (let index = 0; index < lines.length; index += 1) {
        if (!discarding) pendingLine += lines[index]
        if (pendingLine.length > 8 * 1024 * 1024) {
          pendingLine = ''
          discarding = true
        }
        if (index === lines.length - 1) break
        if (!discarding) {
          try { observe(JSON.parse(pendingLine)) } catch { /* passthrough */ }
        }
        pendingLine = ''
        discarding = false
      }
      callback(null, chunk)
    },
  })
}

function resetCursor() {
  if (!turnEnded || !inputAtBoundary || !child.stdin.writable) return
  turnEnded = false
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/turn-ended"}\n')
}

const previewCommands = createInterface({ input: sideChannel })
previewCommands.on('error', () => {})
previewCommands.on('line', line => {
  if (line !== 'turn-ended') return
  turnEnded = true
  resetCursor()
})

const input = observeLines(message => {
  const action = message.params?.name
  const app = message.params?.arguments?.app
  if (message.method !== 'tools/call' || !tools.has(action)
    || typeof app !== 'string' || !app.trim() || message.id == null || pending.size >= 64) return
  const call = { id: ++sequence, action, app: app.trim().slice(0, 150) }
  pending.set(message.id, call)
  publish({ ...call, phase: 'running' })
})
input.on('data', chunk => { inputAtBoundary = chunk[chunk.length - 1] === 10 })
process.stdin.pipe(input).pipe(child.stdin)
input.on('data', resetCursor)

child.stdout.pipe(observeLines(message => {
  const call = pending.get(message.id)
  if (!call) return
  pending.delete(message.id)
  const result = message.result
  if (message.error || result?.isError) {
    const errorText = [message.error?.message, ...(Array.isArray(result?.content)
      ? result.content.filter(item => item?.type === 'text').map(item => item.text)
      : [])].filter(text => typeof text === 'string').join('\n')
    const missingPermission = /^Accessibility permission is required\b/im.test(errorText)
      ? 'accessibility'
      : /^Screen (?:Recording|Capture) permission is required\b/im.test(errorText) ? 'screenRecording' : undefined
    publish({ ...call, phase: 'failed', missingPermission })
    return
  }
  const content = Array.isArray(result?.content) ? result.content : []
  const image = content.find(item => item?.type === 'image'
    && ['image/png', 'image/jpeg'].includes(item.mimeType)
    && typeof item.data === 'string' && item.data.length <= 1_300_000)
  const header = content.filter(item => item?.type === 'text' && typeof item.text === 'string')
    .map(item => item.text.slice(0, 700).match(/^Window:[ \t]*([^\r\n]+)$/m)?.[1].trim())
    .find(Boolean)
  // The macOS MCP reports: Window: "title", App: application name.
  const identity = header?.match(/^"(.*)", App: (.+)\.$/)
  const windowTitle = (identity?.[1] ?? header)?.slice(0, 250)
  const appName = identity?.[2].slice(0, 150)
  publish({ ...call, phase: 'completed', windowTitle, appName,
    windowId: result?._meta?.qwenAudioWindowId,
    ...(image && { image: { mimeType: image.mimeType, data: image.data } }),
  })
})).pipe(process.stdout)

child.stdin.on('error', () => {})
child.on('error', error => {
  console.error(error.message)
  sideChannel.destroy()
  process.stdin.destroy()
  process.exitCode = 1
})
child.on('close', code => {
  sideChannel.end()
  process.stdin.destroy()
  process.exitCode = code ?? 1
})
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal))
}
