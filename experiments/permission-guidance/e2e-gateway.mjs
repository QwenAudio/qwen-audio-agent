#!/usr/bin/env node
// Isolated, local-only permission delivery fixture. No backend work is run.
import { once } from 'node:events'
import { config } from '../../server/src/core/config.mjs'
import { createGatewayApplication } from '../../server/src/app/gateway-application.mjs'

const sessionId = 'permission-regression'
const ownerId = 'user_personal'
const backend = {
  enabled: false,
  describe: () => ({ configured: false, enabled: false, protocol: 'none',
    label: 'Permission test fixture', capabilities: {} }),
  start: async () => ({ ok: false, configured: false }),
  health: async () => ({ ok: false, configured: false }),
  submit: async () => { throw new Error('test backend cannot execute work') },
  status: async () => null,
  cancel: async () => ({ state: 'not_found' }),
  respondAuthorization: async () => ({ state: 'not_found' }),
  respondInput: async () => ({ state: 'not_found' }),
  subscribe: () => () => {},
  close: async () => {},
  canRecoverDelegatedWork: () => false,
  recoverDelegatedWork: async () => null,
}
const application = createGatewayApplication({
  config: { ...config, host: '127.0.0.1', port: 0, lan: false,
    webSearchProvider: 'none', reminderSchedulerEnabled: false },
  agent: backend,
  parentPort: null,
  autoStart: false,
  publicEndpoint: null,
  frontendMcp: null,
  frontendOpenApi: null,
})
let taskId = null
let closeRun = null
application.app.post('/__permission_test/start', (_request, response) => {
  if (taskId) return response.status(409).json({ error: 'already_started', task_id: taskId })
  const task = application.services.taskManager.create({
    objective: '查看磁盘空间（权限投递回归）',
    ownerId,
    sessionId,
    runner: (_objective, { onEvent, signal }) => new Promise((resolve, reject) => {
      closeRun = resolve
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      setTimeout(() => onEvent({
        type: 'backend.permission.requested',
        permission: {
          id: 'permission_regression_1', status: 'pending',
          summary: '运行只读命令查看磁盘容量和剩余空间，不修改文件。',
        },
      }), 50)
    }),
  })
  taskId = task.id
  response.json({ task_id: taskId })
})
application.app.post('/__permission_test/status', (_request, response) => {
  const task = taskId ? application.services.taskManager.get(taskId) : null
  response.json({ task_id: taskId, task_status: task?.status || null,
    permission_status: task?.authorization?.status || null })
})
application.start()
if (!application.server.listening) await once(application.server, 'listening')
const { port } = application.server.address()
process.stdout.write(`TEST_URL=http://127.0.0.1:${port}/?session=${sessionId}\n`)
process.stdout.write(`TEST_PORT=${port}\n`)
let closing = false
async function close() {
  if (closing) return
  closing = true
  if (taskId) await application.services.taskManager.cancel(taskId).catch(() => {})
  closeRun?.({ content: 'test fixture closed' })
  await application.close()
  process.exit(0)
}
process.on('SIGINT', close)
process.on('SIGTERM', close)
