import assert from 'node:assert/strict'
import test from 'node:test'
import { TaskManager } from '../src/task/task-manager.mjs'
import { ReminderScheduler } from '../src/task/reminder-scheduler.mjs'

const trivialRunner = async objective => ({
  content: objective,
})

function persistedReminder(status, id = `work_${status}_reminder`) {
  const now = Date.now()
  return {
    id,
    status,
    kind: 'reminder',
    objective: '已到点的提醒',
    ownerId: 'owner',
    sessionId: 'voice',
    turnId: 'turn-1',
    priority: 0,
    parentTaskId: null,
    schedule: { type: 'at', at: now - 60_000, recurrence: 'once' },
    timeoutMs: null,
    createdAt: now - 60_000,
    startedAt: now - 30_000,
    completedAt: null,
    elapsedMs: 0,
    result: null,
    error: null,
    activity: [],
    delegation: null,
    cancellation: null,
    authorization: null,
    notificationStatus: 'none',
    notificationClaimantId: null,
    notificationClaimedAt: null,
    submissionKey: null,
  }
}

test('createScheduled creates a task with status scheduled and correct kind', () => {
  const manager = new TaskManager()
  const future = Date.now() + 60_000

  const reminder = manager.createScheduled({
    objective: '提醒我开会',
    ownerId: 'owner',
    sessionId: 'voice',
    turnId: 'turn-1',
    schedule: { at: future, recurrence: 'once' },
    type: 'reminder',
    runner: trivialRunner,
  })

  assert.equal(reminder.status, 'scheduled')
  assert.equal(reminder.kind, 'reminder')
  assert.deepEqual(reminder.schedule, { type: 'at', at: future, recurrence: 'once' })
  assert.equal(reminder.timeoutMs, null)
  assert.equal(reminder.reused, false)
})

test('createScheduled with type=task sets a timeout', () => {
  const manager = new TaskManager()
  const future = Date.now() + 60_000

  const task = manager.createScheduled({
    objective: '查构建状态',
    ownerId: 'owner',
    sessionId: 'voice',
    turnId: 'turn-1',
    schedule: { at: future, recurrence: 'once' },
    type: 'task',
    runner: trivialRunner,
  })

  assert.equal(task.status, 'scheduled')
  assert.equal(task.kind, 'scheduled_task')
  assert.ok(task.timeoutMs > 0)
})

test('recurring scheduled tasks keep a stable series id across occurrences', () => {
  const manager = new TaskManager()
  const first = manager.createScheduled({
    objective: '每天提醒',
    ownerId: 'owner',
    sessionId: 'voice',
    turnId: 'turn-1',
    schedule: {
      at: Date.now() + 60_000,
      recurrence: 'daily',
    },
    type: 'reminder',
    runner: trivialRunner,
  })
  const next = manager.createScheduled({
    objective: '每天提醒',
    ownerId: 'owner',
    sessionId: 'voice',
    turnId: 'turn-1',
    schedule: {
      at: Date.now() + 120_000,
      recurrence: 'daily',
    },
    type: 'reminder',
    seriesId: first.seriesId,
    runner: trivialRunner,
  })

  assert.match(first.seriesId, /^task_\d+$/u)
  assert.equal(next.seriesId, first.seriesId)
  assert.equal('seriesId' in manager.createScheduled({
    objective: '一次提醒',
    ownerId: 'owner',
    sessionId: 'voice',
    turnId: 'turn-1',
    schedule: { at: Date.now() + 180_000, recurrence: 'once' },
    type: 'reminder',
    runner: trivialRunner,
  }), false)
})

test('createScheduled emits task.scheduled event', () => {
  const manager = new TaskManager()
  const events = []
  manager.subscribe(event => events.push(event.type))

  const future = Date.now() + 60_000
  manager.createScheduled({
    objective: 'test',
    ownerId: 'owner',
    sessionId: 'voice',
    turnId: 'turn-1',
    schedule: { at: future, recurrence: 'once' },
    type: 'reminder',
    runner: trivialRunner,
  })

  assert.ok(events.includes('task.scheduled'))
})

test('scheduled task is cancellable (CANCELLABLE includes scheduled)', async () => {
  const manager = new TaskManager()
  const future = Date.now() + 60_000

  const task = manager.createScheduled({
    objective: '取消我',
    ownerId: 'owner',
    sessionId: 'voice',
    turnId: 'turn-1',
    schedule: { at: future, recurrence: 'once' },
    type: 'reminder',
    runner: trivialRunner,
  })

  const result = await manager.cancel(task.id, { ownerId: 'owner' })
  assert.equal(result.status, 'cancelled')
  assert.equal(manager.get(task.id).status, 'cancelled')
})

test('scheduled task appears in list output', () => {
  const manager = new TaskManager()
  const future = Date.now() + 60_000

  manager.createScheduled({
    objective: '可见的提醒',
    ownerId: 'owner',
    sessionId: 'voice',
    turnId: 'turn-1',
    schedule: { at: future, recurrence: 'once' },
    type: 'reminder',
    runner: trivialRunner,
  })

  const tasks = manager.list({ ownerId: 'owner' })
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].status, 'scheduled')
  assert.equal(tasks[0].kind, 'reminder')
})

test('restore re-schedules queued and running reminders for catch-up', () => {
  for (const status of ['queued', 'running']) {
    const saved = persistedReminder(status)
    const store = { load: () => [saved], save: () => {} }
    const manager = new TaskManager({ store })

    const task = manager.get(saved.id)
    assert.equal(task.status, 'scheduled', status)
    assert.equal(task.error, null, status)
    assert.equal(typeof manager.tasks.get(saved.id).runner, 'function', status)
  }
})

test('restore never re-schedules a reminder whose cancellation had started', () => {
  const saved = persistedReminder('cancelling')
  const store = { load: () => [saved], save: () => {} }
  const manager = new TaskManager({ store })

  const task = manager.get(saved.id)
  assert.equal(task.status, 'cancelled')
  assert.equal(task.notificationStatus, 'none')
  assert.equal(manager.tasks.get(saved.id).runner, null)
})

test('restore recovers scheduled tasks with reminder runner rebuilt', () => {
  const future = Date.now() + 60_000
  const saved = [{
    id: 'task_41',
    status: 'scheduled',
    kind: 'reminder',
    objective: '恢复的提醒',
    ownerId: 'owner',
    sessionId: 'voice',
    turnId: 'turn-1',
    priority: 0,
    parentTaskId: null,
    schedule: { type: 'at', at: future, recurrence: 'once' },
    timeoutMs: null,
    createdAt: Date.now(),
    startedAt: null,
    completedAt: null,
    elapsedMs: 0,
    result: null,
    error: null,
    activity: [],
    delegation: null,
    cancellation: null,
    authorization: null,
    notificationStatus: 'none',
    notificationClaimantId: null,
    notificationClaimedAt: null,
    submissionKey: null,
  }]

  const store = { load: () => saved, save: () => {} }
  const manager = new TaskManager({ store })

  const task = manager.get('task_41')
  assert.equal(task.status, 'scheduled')
  assert.equal(task.kind, 'reminder')
  // Runner should be rebuilt for reminder kind
  const internal = manager.tasks.get('task_41')
  assert.equal(typeof internal.runner, 'function')
})

test('restored scheduled_task receives its complete persisted execution context', async () => {
  const future = Date.now() + 60_000
  const saved = [{
    id: 'task_42',
    status: 'scheduled',
    kind: 'scheduled_task',
    objective: '恢复的定时任务',
    ownerId: 'owner',
    sessionId: 'voice',
    turnId: 'turn-1',
    priority: 0,
    parentTaskId: null,
    schedule: { type: 'at', at: future, recurrence: 'once' },
    timeoutMs: 1_800_000,
    createdAt: Date.now(),
    startedAt: null,
    completedAt: null,
    elapsedMs: 0,
    result: null,
    error: null,
    activity: [],
    delegation: null,
    cancellation: null,
    authorization: null,
    notificationStatus: 'none',
    notificationClaimantId: null,
    notificationClaimedAt: null,
    submissionKey: null,
  }]

  const store = { load: () => saved, save: () => {} }
  let receivedContext
  const manager = new TaskManager({ store })
  manager.configureScheduledTaskRunner(async (objective, context) => {
    receivedContext = context
    return trivialRunner(objective)
  })

  const task = manager.get('task_42')
  assert.equal(task.status, 'scheduled')
  assert.equal(task.kind, 'scheduled_task')
  // Runner is null until start() sets it from scheduledTaskRunner
  const internal = manager.tasks.get('task_42')
  assert.equal(internal.runner, null)
  internal.status = 'queued'
  manager.drain()
  const completed = await manager.wait('task_42')
  assert.equal(completed.status, 'completed')
  assert.equal(receivedContext.taskId, 'task_42')
  assert.equal(receivedContext.ownerId, 'owner')
  assert.equal(receivedContext.sessionId, 'voice')
  assert.equal(receivedContext.turnId, 'turn-1')
  assert.equal(receivedContext.kind, 'scheduled_task')
  assert.deepEqual(receivedContext.schedule, saved[0].schedule)
  assert.ok(receivedContext.signal instanceof AbortSignal)
  assert.equal(typeof receivedContext.onEvent, 'function')
})

test('createScheduled does not call drain (scheduled tasks wait)', async () => {
  const manager = new TaskManager()
  const future = Date.now() + 60_000

  manager.createScheduled({
    objective: '不立即执行',
    ownerId: 'owner',
    sessionId: 'voice',
    turnId: 'turn-1',
    schedule: { at: future, recurrence: 'once' },
    type: 'reminder',
    runner: trivialRunner,
  })

  await new Promise(resolve => setImmediate(resolve))
  const tasks = manager.list({ ownerId: 'owner' })
  assert.equal(tasks[0].status, 'scheduled')
})

for (const request of ['input', 'permission']) {
  test(`forced scheduled timeout settles wait and clears pending ${request} exactly once`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 0, 1) })
    const manager = new TaskManager()
    const events = []
    manager.subscribe(event => events.push(event))
    const blocked = Promise.withResolvers()
    let signal
    const task = manager.createScheduled({
      type: 'task',
      objective: '定时任务',
      ownerId: 'owner',
      sessionId: 'voice',
      schedule: { at: Date.now() },
      timeoutMs: 60_000,
      runner: (_objective, execution) => {
        signal = execution.signal
        execution.onEvent(request === 'input' ? {
          type: 'backend.input.requested',
          input: { id: 'input_one', prompt: '继续吗？', status: 'pending' },
        } : {
          type: 'backend.permission.requested',
          permission: { id: 'auth_one', summary: '运行检查', status: 'pending' },
        })
        return blocked.promise
      },
    })
    const scheduler = new ReminderScheduler({ taskManager: manager })
    t.after(() => scheduler.close())
    scheduler.fire()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(manager.get(task.id).workState, request === 'input' ? 'input_required' : 'auth_required')
    const next = manager.create({
      objective: '后续任务',
      ownerId: 'owner',
      sessionId: 'voice',
      runner: async () => ({ content: '完成' }),
    })
    let settled
    manager.wait(task.id).then(snapshot => { settled = snapshot })
    t.mock.timers.tick(60_000)
    assert.equal(signal.aborted, true)
    t.mock.timers.tick(4_999)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(settled, undefined)
    assert.equal(manager.get(next.id).status, 'queued')

    t.mock.timers.tick(1)
    await new Promise(resolve => setImmediate(resolve))
    const failed = manager.get(task.id)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.workState, 'failed')
    assert.equal(failed.authorization, null)
    assert.equal(failed.inputRequest, null)
    assert.deepEqual(settled, failed)
    assert.equal(manager.get(next.id).status, 'completed')

    blocked.resolve({ content: '迟到的结果' })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(manager.get(task.id), failed)
    const ownEvents = events.filter(event => event.task.id === task.id)
    assert.equal(ownEvents.filter(event => event.type === 'task.failed').length, 1)
    assert.equal(ownEvents.filter(event => event.type === 'task.notification.pending').length, 1)
  })
}

test('a cancellation during scheduled timeout cleanup wins over the watchdog', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 0, 1) })
  const manager = new TaskManager()
  const events = []
  manager.subscribe(event => events.push(event))
  const blocked = Promise.withResolvers()
  const task = manager.createScheduled({
    type: 'task',
    objective: '定时任务',
    schedule: { at: Date.now() },
    timeoutMs: 60_000,
    runner: () => blocked.promise,
  })
  const scheduler = new ReminderScheduler({ taskManager: manager })
  t.after(() => scheduler.close())
  scheduler.fire()
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(60_000)
  await manager.cancel(task.id)
  t.mock.timers.tick(5_000)
  blocked.reject(new Error('late abort'))
  await new Promise(resolve => setImmediate(resolve))

  assert.equal((await manager.wait(task.id)).status, 'cancelled')
  assert.equal(manager.get(task.id).status, 'cancelled')
  assert.equal(events.some(event => event.type === 'task.failed'), false)
})
