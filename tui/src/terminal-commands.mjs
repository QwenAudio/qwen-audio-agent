import { GatewayClientProtocolEvent } from '../../shared/protocol/gateway-client-protocol.mjs'

const EXIT_COMMANDS = new Set(['/exit', '/quit', '/q'])

export function isExitCommand(command) {
  return EXIT_COMMANDS.has(command)
}

export function parsePermissionCommand(line) {
  const [command, permissionId, ...extra] = String(line || '').trim().split(/\s+/)
  if (!['/approve', '/reject'].includes(command)) return null
  if (extra.length) throw new Error(`用法：${command} [permission_id]`)
  return { decision: command === '/approve' ? 'task' : 'reject', permissionId: permissionId || '' }
}

// Explicit terminal commands use the same GCP permission path as task cards.
// Fetch current state for every command; never infer approval from chat text,
// automatically retry an uncertain decision, or widen it to a session grant.
export async function executePermissionCommand(line, client) {
  const command = parsePermissionCommand(line)
  if (!command) return null
  if (!client) throw new Error('Gateway 尚未连接')
  const { tasks = [] } = await client.request(GatewayClientProtocolEvent.TASK_LIST, { active: true, limit: 100 })
  const pending = tasks.filter(task => task.status !== 'cancelling' && task.authorization?.status === 'pending')
    .map(task => task.authorization.id).filter(Boolean)
  const ids = [...new Set(pending)]
  const permissionId = command.permissionId || (ids.length === 1 ? ids[0] : '')
  if (!permissionId && ids.length > 1) throw new Error(`有多个待确认请求，请明确 permission_id：${ids.join(', ')}`)
  if (!permissionId || !ids.includes(permissionId)) throw new Error('没有找到该待确认权限请求，可能已处理或已过期。')
  await client.request(GatewayClientProtocolEvent.PERMISSION_RESPOND, {
    permission_id: permissionId, decision: command.decision,
  })
  return { permissionId, decision: command.decision }
}

export function permissionCommandHint(task) {
  const id = String(task?.authorization?.id || '').trim()
  return id ? `请求 ${id} · /approve ${id} 允许当前任务 · /reject ${id} 拒绝`
    : '使用 /approve 或 /reject 处理唯一的待确认权限请求'
}

export function nativeTaskCompletionText(event) {
  if (event?.type !== 'task.completed' || event.task?.notificationStatus !== 'none') return ''
  return `[处理完成] ${String(event.task.objective || event.task.id || '后台工作')}`
}
