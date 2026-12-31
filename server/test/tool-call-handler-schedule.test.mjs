import assert from 'node:assert/strict'
import test from 'node:test'
import { TaskManager } from '../src/task/task-manager.mjs'
import { ToolCallHandler } from '../src/frontend/tools/tool-call-handler.mjs'
import { TurnTranscripts } from '../src/frontend/tools/turn-transcripts.mjs'

function harness({
  coordinator = null,
  manager = new TaskManager(),
  ownerId = 'owner',
  sessionId = 'voice',
  reminderMaxPerOwner,
  reminderSchedulerEnabled,
  memoryStore = null,
  clientContext = {},
  backendAvailability = null,
} = {}) {
  const outputs = []
  const transcripts = new TurnTranscripts({ waitMs: 5 })
  const handler = new ToolCallHandler({
    taskManager: manager,
    ownerId,
    sessionId,
    reminderMaxPerOwner,
    reminderSchedulerEnabled,
    transcripts,
    getFrontend: () => ({
      sendFunctionOutput: async (...args) => outputs.push(args),
    }),
    getTurnId: () => 'turn-1',
    getTurnGeneration: () => 1,
    backendAvailability,
    backendRuntime: coordinator || {
      run: async () => ({ content: '完成', metadata: {} }),
      cancel: async taskId => ({ taskId, state: 'cancelled' }),
    },
    memoryService: memoryStore,
    notesStore: null,
    onMemoryChanged: () => {},
    getClientContext: () => clientContext,
  })
  return { outputs, manager, handler }
}

function taskForId(manager, taskId) {
  return manager.getByTaskId(taskId, { ownerId: 'owner' })
}

test('handleScheduleReminder creates a scheduled reminder with valid future time', async () => {
  const { outputs, manager, handler } = harness()
  const future = new Date(Date.now() + 60_000).toISOString()

  await handler.handle({
    call_id: 'call-1',
    name: 'schedule_reminder',
    arguments: JSON.stringify({
      execute_at: future,
      reminder: '三点开会',
      type: 'reminder',
    }),
  }, { turnId: 'turn-1', turnGeneration: 1 })

  assert.equal(outputs.length, 1)
  const [callId, output] = outputs[0]
  assert.equal(callId, 'call-1')
  assert.equal(output.status, 'scheduled')
  assert.equal(output.task_id, 'task_1')
  assert.equal(output.type, 'reminder')
  assert.equal(output.execute_at, future)

  const task = taskForId(manager, output.task_id)
  assert.equal(task.status, 'scheduled')
  assert.equal(task.kind, 'reminder')
})

async function schedule({ handler, outputs }, callId, options = {}) {
  await handler.handle({
    call_id: callId, name: 'schedule_reminder',
    arguments: JSON.stringify({
      execute_at: new Date(Date.now() + 60_000).toISOString(), reminder: callId, ...options,
    }),
  })
  return outputs.at(-1)[1]
}

test('a disabled scheduler blocks new work but keeps existing reminders accessible', async () => {
  const h = harness({ reminderSchedulerEnabled: false })
  const existing = h.manager.createScheduled({
    ownerId: 'owner', objective: '开会', schedule: { at: Date.now() + 60_000 },
  })
  const result = await schedule(h, 'blocked', { type: 'task' })
  assert.equal(result.error_code, 'scheduler_disabled')
  assert.equal(h.manager.list().length, 1)
  const args = JSON.stringify({ task_id: existing.id })
  await h.handler.handle({ call_id: 'get', name: 'get_agent_task_status', arguments: args })
  assert.equal(h.outputs.at(-1)[1].task_status, 'scheduled')
  await h.handler.handle({ call_id: 'cancel', name: 'cancel_agent_task', arguments: args })
  assert.equal(taskForId(h.manager, existing.id).status, 'cancelled')
})

test('concurrent reminders and scheduled tasks share a limit across sessions of one owner', async () => {
  const options = { manager: new TaskManager(), reminderMaxPerOwner: 1 }
  const first = harness(options)
  const second = harness({ ...options, sessionId: 'other' })
  const results = await Promise.all([
    schedule(first, 'meeting'), schedule(second, 'report', { type: 'task' }),
  ])
  const created = results.filter(result => result.status === 'scheduled')
  assert.equal(created.length, 1)
  assert.ok(results.some(result => result.error_code === 'reminder_limit_reached'))
  const other = harness({ ...options, ownerId: 'other' })
  assert.equal((await schedule(other, 'call')).status, 'scheduled')
  await options.manager.cancel(created[0].task_id, { ownerId: 'owner' })
  assert.equal((await schedule(first, 'again')).status, 'scheduled')
})

test('multiple pending occurrences of a recurring series use one slot', async () => {
  const h = harness({ reminderMaxPerOwner: 2 })
  const daily = await schedule(h, 'daily', { recurrence: 'daily' })
  h.manager.createScheduled({
    ownerId: 'owner', seriesId: daily.series_id, objective: 'daily',
    schedule: { at: Date.now() + 86_400_000, recurrence: 'daily' },
  })
  assert.equal((await schedule(h, 'once')).status, 'scheduled')
  assert.equal((await schedule(h, 'extra')).error_code, 'reminder_limit_reached')
})

test('a one-off task can reuse a short task ID still used as a series ID', async () => {
  const h = harness({ reminderMaxPerOwner: 2 })
  h.manager.createScheduled({
    ownerId: 'owner', seriesId: 'task_2', objective: '开会',
    schedule: { at: Date.now() + 60_000, recurrence: 'daily' },
  })
  assert.equal((await schedule(h, 'once')).task_id, 'task_2')
  assert.equal((await schedule(h, 'extra')).error_code, 'reminder_limit_reached')
})

test('handleScheduleReminder rejects past time with error', async () => {
  const { outputs, handler } = harness()
  const past = new Date(Date.now() - 60_000).toISOString()

  await handler.handle({
    call_id: 'call-2',
    name: 'schedule_reminder',
    arguments: JSON.stringify({
      execute_at: past,
      reminder: '过去的提醒',
      type: 'reminder',
    }),
  }, { turnId: 'turn-1', turnGeneration: 1 })

  assert.equal(outputs.length, 1)
  const [, output] = outputs[0]
  assert.equal(output.status, 'error')
  assert.equal(output.error_code, 'invalid_time')
})

test('handleScheduleReminder with type=task creates scheduled_task kind', async () => {
  const { outputs, manager, handler } = harness()
  const future = new Date(Date.now() + 60_000).toISOString()

  await handler.handle({
    call_id: 'call-3',
    name: 'schedule_reminder',
    arguments: JSON.stringify({
      execute_at: future,
      reminder: '查构建状态',
      type: 'task',
    }),
  }, { turnId: 'turn-1', turnGeneration: 1 })

  assert.equal(outputs.length, 1)
  const [, output] = outputs[0]
  assert.equal(output.status, 'scheduled')
  assert.equal(output.type, 'task')

  const task = taskForId(manager, output.task_id)
  assert.equal(task.kind, 'scheduled_task')
  assert.ok(task.timeoutMs > 0)
})

test('handleScheduleReminder defaults type to reminder when not specified', async () => {
  const { outputs, handler } = harness()
  const future = new Date(Date.now() + 60_000).toISOString()

  await handler.handle({
    call_id: 'call-4',
    name: 'schedule_reminder',
    arguments: JSON.stringify({
      execute_at: future,
      reminder: '默认提醒',
    }),
  }, { turnId: 'turn-1', turnGeneration: 1 })

  const [, output] = outputs[0]
  assert.equal(output.type, 'reminder')
})

test('frontend-only mode rejects scheduled execution but supports reminder query and cancellation', async () => {
  const { handler, outputs, manager } = harness({
    backendAvailability: { snapshot: () => ({ configured: false }) },
  })
  const invoke = (name, args) => handler.handle({
    call_id: `call-${outputs.length}`, name, arguments: JSON.stringify(args),
  })
  const args = { execute_at: new Date(Date.now() + 60_000).toISOString(), reminder: '开会' }
  await invoke('schedule_reminder', { ...args, type: 'task' })
  assert.equal(outputs.at(-1)[1].error_code, 'backend_unavailable')
  assert.equal(manager.list({ ownerId: 'owner' }).length, 0)

  await invoke('schedule_reminder', args)
  const taskId = outputs.at(-1)[1].task_id
  assert.equal(outputs.at(-1)[1].status, 'scheduled')
  await invoke('get_agent_task_status', { task_id: taskId })
  assert.equal(outputs.at(-1)[1].task_status, 'scheduled')
  await invoke('cancel_agent_task', { task_id: taskId })
  assert.equal(taskForId(manager, taskId).status, 'cancelled')
})

test('handleScheduleReminder preserves daily recurrence and client timezone', async () => {
  const { outputs, manager, handler } = harness({
    clientContext: { timeZone: 'Asia/Shanghai' },
  })
  const future = new Date(Date.now() + 60_000).toISOString()

  await handler.handle({
    call_id: 'call-5',
    name: 'schedule_reminder',
    arguments: JSON.stringify({
      execute_at: future,
      reminder: '每天提醒',
      recurrence: 'daily',
    }),
  }, { turnId: 'turn-1', turnGeneration: 1 })

  const [, output] = outputs[0]
  assert.equal(output.recurrence, 'daily')
  assert.equal(output.series_id, taskForId(manager, output.task_id).seriesId)
  assert.equal(
    taskForId(manager, output.task_id).schedule.timeZone,
    'Asia/Shanghai',
  )
})

test('cancels every cancellable occurrence through a recurring series id', async () => {
  const { outputs, manager, handler } = harness({
    clientContext: { timeZone: 'Asia/Shanghai' },
  })
  const future = new Date(Date.now() + 60_000).toISOString()

  await handler.handle({
    call_id: 'call-create-recurring',
    name: 'schedule_reminder',
    arguments: JSON.stringify({
      execute_at: future,
      reminder: '循环提醒',
      recurrence: 'daily',
    }),
  }, { turnId: 'turn-1', turnGeneration: 1 })
  const created = outputs.at(-1)[1]
  const task = taskForId(manager, created.task_id)

  await handler.handle({
    call_id: 'call-cancel-recurring',
    name: 'cancel_agent_task',
    arguments: JSON.stringify({ series_id: created.series_id }),
  }, { turnId: 'turn-1', turnGeneration: 1 })

  const cancelled = outputs.at(-1)[1]
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.series_id, created.series_id)
  assert.equal(taskForId(manager, task.id).status, 'cancelled')
})

test('handleScheduleReminder defaults recurrence to once', async () => {
  const { outputs, handler } = harness()
  const future = new Date(Date.now() + 60_000).toISOString()

  await handler.handle({
    call_id: 'call-6',
    name: 'schedule_reminder',
    arguments: JSON.stringify({
      execute_at: future,
      reminder: '一次性提醒',
    }),
  }, { turnId: 'turn-1', turnGeneration: 1 })

  const [, output] = outputs[0]
  assert.equal(output.recurrence, 'once')
})

test('lists scheduled reminders and cancels the latest one without an id', async () => {
  const { outputs, manager, handler } = harness()
  const future = new Date(Date.now() + 60_000).toISOString()
  await handler.handle({
    call_id: 'call-create-listable',
    name: 'schedule_reminder',
    arguments: JSON.stringify({
      execute_at: future,
      reminder: '记得开会',
      type: 'reminder',
    }),
  }, { turnId: 'turn-1', turnGeneration: 1 })
  const reminderTaskId = outputs.at(-1)[1].task_id

  await handler.handle({
    call_id: 'call-list-reminders',
    name: 'get_agent_task_status',
    arguments: JSON.stringify({ list_all: true }),
  }, { turnId: 'turn-1', turnGeneration: 1 })
  const listing = outputs.at(-1)[1]
  assert.equal(listing.status, 'ok')
  assert.equal(listing.count, 1)
  assert.deepEqual(listing.tasks[0], {
    task_id: reminderTaskId,
    status: 'scheduled',
    kind: 'reminder',
    objective: '记得开会',
    execute_at: future,
    recurrence: 'once',
  })

  await handler.handle({
    call_id: 'call-cancel-latest-reminder',
    name: 'cancel_agent_task',
    arguments: '{}',
  }, { turnId: 'turn-1', turnGeneration: 1 })
  assert.equal(outputs.at(-1)[1].status, 'cancelled')
  assert.equal(taskForId(manager, reminderTaskId).status, 'cancelled')
})

test('scheduled tasks preserve identity without injecting frontend memory', async () => {
  let coordinatorInput
  let coordinatorOptions
  const memories = [{ scope: 'user', content: '默认使用中文' }]
  const { outputs, manager, handler } = harness({
    memoryStore: {
      list: () => memories,
    },
    coordinator: {
      run: async (input, options) => {
        coordinatorInput = input
        coordinatorOptions = options
        return { content: '完成', metadata: {} }
      },
    },
  })
  const future = new Date(Date.now() + 60_000).toISOString()
  await handler.handle({
    call_id: 'call-create-contextual-task',
    name: 'schedule_reminder',
    arguments: JSON.stringify({
      execute_at: future,
      reminder: '检查构建状态',
      type: 'task',
    }),
  }, { turnId: 'turn-1', turnGeneration: 1 })
  const publicTaskId = outputs.at(-1)[1].task_id
  const taskId = taskForId(manager, publicTaskId).id
  memories.push({ scope: 'memory', content: '用户正在维护语音项目' })

  const internal = manager.tasks.get(taskId)
  internal.status = 'queued'
  manager.drain()
  await manager.wait(taskId)

  assert.equal('userMemories' in coordinatorInput, false)
  assert.equal('conversationContext' in coordinatorInput, false)
  assert.equal(coordinatorOptions.ownerId, 'owner')
  assert.equal(coordinatorOptions.sessionId, 'voice')
  assert.equal(coordinatorOptions.turnId, 'turn-1')
  assert.equal(coordinatorOptions.taskId, taskId)
})
