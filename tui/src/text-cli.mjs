// qwen-audio-agent 文本 CLI:连接网关 /api/realtime,打字对话 + 任务管理。
// 与 Web/TUI 同一会话体系;不采音(connect 时 voiceEnabled=false,回复以文字流呈现)。
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import WebSocket from 'ws'
import { formatCitationLines } from '../../shared/citation-display.mjs'
import { GatewayClient } from '../../shared/gateway/client-sdk.mjs'
import {
  GatewayClientProtocolEvent,
} from '../../shared/protocol/gateway-client-protocol.mjs'
import { gatewayReferenceClientCapabilities } from '../../shared/gateway/client-profiles.mjs'
import { inputPartsFromText } from './input-parts.mjs'
import { executePermissionCommand, isExitCommand, nativeTaskCompletionText, permissionCommandHint } from './terminal-commands.mjs'

const ESC = ''
const DIM = `${ESC}[90m`
const YELLOW = `${ESC}[33m`
const RED = `${ESC}[31m`
const BOLD = `${ESC}[1m`
const RST = `${ESC}[0m`

export function parseArguments(argv, env = process.env) {
  const options = {
    url: env.QWEN_AUDIO_AGENT_URL || 'http://127.0.0.1:3101',
    accessToken: String(
      env.QWEN_AUDIO_GATEWAY_CLIENT_TOKEN
      || env.QWEN_AUDIO_AGENT_ACCESS_TOKEN
      || '',
    ).trim(),
    sessionId: env.QWEN_AUDIO_AGENT_SESSION_ID || 'cli-main',
  }
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--url' && argv[index + 1]) options.url = argv[++index]
    else if (argv[index] === '--session' && argv[index + 1]) {
      options.sessionId = argv[++index]
    } else if (argv[index] === '--help' || argv[index] === '-h') {
      options.help = true
    }
  }
  options.url = options.url.replace(/\/+$/, '')
  return options
}

export function websocketUrl(baseUrl, sessionId) {
  const url = new URL('/api/realtime', baseUrl)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.searchParams.set('sessionId', sessionId)
  return url.toString()
}

export function helpText() {
  return [
    '输入文字回车即发送。命令:',
    '  /tasks        查看当前会话任务',
    '  /cancel [id]  取消任务',
    '  /approve [id] 允许待确认的当前任务；多项请求时必须填写 ID',
    '  /reject [id]  拒绝待确认的操作；多项请求时必须填写 ID',
    '  /help         帮助',
    '  /exit         退出（/quit、/q 同义）',
  ].join('\n')
}

export function taskLine(task) {
  const seconds = Math.max(0, Math.round((task.elapsedMs || 0) / 1000))
  return `${task.id}  ${task.status}  ${seconds}s  ${task.objective}`
}

export function selectCancellableTask(tasks, requestedId) {
  if (requestedId) return tasks.find(task => task.id === requestedId) || null
  return tasks.find(task => (
    ['queued', 'running', 'delegated', 'finalizing'].includes(task.status)
  )) || null
}

function cookieFrom(response) {
  const raw = response.headers.getSetCookie?.()[0]
    || response.headers.get('set-cookie')
    || ''
  return raw.split(';', 1)[0]
}

export async function runCli(options = parseArguments(process.argv.slice(2))) {
  if (options.help) {
    process.stdout.write(
      `qwen-audio-agent 文本 CLI\n\n用法:npm run tui:text -- [--url URL] [--session ID]\n\n${helpText()}\n`,
    )
    return
  }

  const healthResponse = await fetch(`${options.url}/api/health`, {
    headers: options.accessToken
      ? { Authorization: `Bearer ${options.accessToken}` }
      : {},
  })
  const cookie = cookieFrom(healthResponse)
  const health = await healthResponse.json()
  if (!healthResponse.ok) {
    throw new Error(health.backend?.error || 'qwen-audio-agent 或后台 Agent 尚未就绪')
  }
  const headers = cookie ? { Cookie: cookie } : {}

  const print = text => process.stdout.write(`${text}\n`)
  let streaming = false
  const startedResponses = new Set()
  let resolveOpened
  let rejectOpened
  let connectionReady = false
  let disconnectError
  let readline = null
  const opened = new Promise((resolve, reject) => {
    resolveOpened = resolve
    rejectOpened = reject
  })
  const client = new GatewayClient({
    url: websocketUrl(options.url, options.sessionId),
    createSocket: (url, socketOptions = {}) => new WebSocket(url, {
      headers: { ...headers, ...socketOptions.headers },
    }),
    accessToken: options.accessToken,
    takeover: options.takeover === true,
    clientType: 'cli',
    clientLabel: 'Text CLI',
    clientInstanceId: `text-cli-${process.pid}`,
    capabilities: gatewayReferenceClientCapabilities('cli'),
    reconnect: false,
    configure: () => ({
      type: 'connect',
      voiceEnabled: true,  // 启用输出通道以接收任务播报;CLI 不发音频、忽略音频帧
      textOnly: true,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      locale: 'zh-CN',
    }),
    onStatus: status => {
      if (status.state === 'ready') {
        connectionReady = true
        print(`${DIM}已连接(文本模式,会话 ${options.sessionId});/help 查看命令${RST}`)
        resolveOpened()
      } else if (status.state === 'unavailable') rejectOpened(status.error)
      else if (['occupied', 'replaced', 'revoked'].includes(status.state)) {
        const error = new Error(status.state === 'occupied'
          ? 'Gateway 正由同一用户的另一个客户端使用'
          : status.state === 'revoked'
            ? '当前远程设备的访问权限已被撤销，请重新配对'
            : '当前连接已被同一用户的另一个客户端接管')
        if (!connectionReady) rejectOpened(error)
        else {
          print(`${YELLOW}${error.message}${RST}`)
          readline?.close()
        }
      } else if (status.state === 'disconnected') {
        // This client does not reconnect. Settle the handshake or release
        // the pending stdin read even if the user never enters another line.
        disconnectError = new Error('Gateway 连接已断开')
        if (!connectionReady) rejectOpened(disconnectError)
        else readline?.close()
      }
    },
    onEvent: event => {
      if (event.type === 'audio.delta') {
      // 文本客户端不放音频,但需要回执播放状态:
      // 网关把 assistant 转写押到 playback.started 之后才下发(与播放同步的设计)。
      const responseId = String(event.responseId || '')
      if (responseId && !startedResponses.has(responseId)) {
        startedResponses.add(responseId)
        client.send({ type: 'playback.started', responseId })
      }
      } else if (event.type === 'audio.done') {
      const responseId = String(event.responseId || '')
      if (responseId && startedResponses.has(responseId)) {
        startedResponses.delete(responseId)
        client.send({ type: 'playback.ended', responseId })
      }
      } else if (event.type === 'transcript.delta' && event.role === 'assistant') {
      if (!streaming) {
        process.stdout.write(`${BOLD}\u{1F916} ${RST}`)
        streaming = true
      }
      process.stdout.write(event.content || '')
      } else if (event.type === 'transcript.final') {
      if (event.role === 'assistant') {
        if (streaming) {
          process.stdout.write('\n')
          streaming = false
        } else if (event.content) {
          print(`${BOLD}\u{1F916} ${RST}${event.content}`)
        }
        const citations = formatCitationLines(event.citations)
        if (citations) print(`${DIM}${citations}${RST}`)
      }
      } else if (event.type === 'task.permission.requested') {
        print(`${YELLOW}[需要确认] ${event.task?.authorization?.summary || '后台请求执行权限'}\n${permissionCommandHint(event.task)}${RST}`)
      } else if (nativeTaskCompletionText(event)) {
        print(`${DIM}${nativeTaskCompletionText(event)}${RST}`)
      } else if (event.type === 'error') {
      if (streaming) {
        process.stdout.write('\n')
        streaming = false
      }
      print(`${RED}[错误] ${event.message}${RST}`)
      }
    },
  })
  client.start()

  try {
    await opened
    if (disconnectError) throw disconnectError
  } catch (error) {
    client.stop()
    throw error
  }
  readline = createInterface({ input: process.stdin })
  for await (const line of readline) {
    if (disconnectError) break
    const text = line.trim()
    if (!text) continue
    if (text.startsWith('/')) {
      const [command, argument] = text.split(/\s+/)
      if (isExitCommand(command)) break
      if (command === '/help') {
        print(helpText())
        continue
      }
      try {
        if (command === '/tasks') {
          const payload = await client.request(GatewayClientProtocolEvent.TASK_LIST)
          const tasks = payload.tasks || []
          if (!tasks.length) print(`${DIM}(无任务)${RST}`)
          tasks.forEach(task => print(`  ${YELLOW}${taskLine(task)}${RST}`))
        } else if (command === '/cancel') {
          const payload = await client.request(GatewayClientProtocolEvent.TASK_LIST)
          const tasks = payload.tasks || []
          const target = selectCancellableTask(tasks, argument)
          if (!target) {
            print(`${RED}没有可取消的任务${RST}`)
            continue
          }
          await client.request(GatewayClientProtocolEvent.TASK_CANCEL, {
            task_id: target.id,
          })
          print(`${DIM}· 已取消 ${target.id}${RST}`)
        } else if (['/approve', '/reject'].includes(command)) {
          const result = await executePermissionCommand(text, client)
          print(`${DIM}· ${result.permissionId} ${result.decision === 'task' ? '已允许当前任务' : '已拒绝'}${RST}`)
        } else {
          print(`${RED}未知命令 ${command}${RST}`)
        }
      } catch (error) {
        print(`${RED}[命令失败] ${error.message}${RST}`)
      }
      continue
    }
    const parts = await inputPartsFromText(text)
    client.send({
      type: 'input.message',
      parts,
      textOnly: true,
    })
  }
  client.stop()
  readline.close()
  if (disconnectError) throw disconnectError
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  runCli().catch(error => {
    process.stderr.write(`${RED}${error.message}${RST}\n`)
    process.exit(1)
  })
}
