import assert from 'node:assert/strict'
import test from 'node:test'
import { TaskManager } from '../src/task/task-manager.mjs'
import { ReminderScheduler } from '../src/task/reminder-scheduler.mjs'

function createScheduledTask(manager, {
  at,
  objective = 'test',
  ownerId = 'owner',
  type = 'reminder',
  recurrence = 'once',
  timeZone = null,
  runner = null,
} = {}) {
  return manager.createScheduled({
    objective,
    ownerId,
    sessionId: 'voice',
    turnId: 'turn-1',
    schedule: {
      at,
      recurrence,
      ...(timeZone ? { timeZone } : {}),
    },
    type,
    runner,
  })
}

test('reschedule registers a timer for the nearest future scheduled task', () => {
  const manager = new TaskManager()
  const scheduler = new ReminderScheduler({ taskManager: manager, staggerMs: 100 })

  const future = Date.now() + 60_000
  createScheduledTask(manager, { at: future })

  scheduler.reschedule()
  assert.equal(scheduler.timer !== null, true)

  clearTimeout(scheduler.timer)
})

test('waits for distant reminders without overflowing or delaying nearer tasks', async t => {
  const now = Date.parse('2026-01-01T00:00:00.000Z')
  const maxDelay = 2_147_483_647
  const distantAt = now + 30 * 86_400_000
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  const setMockTimeout = globalThis.setTimeout
  // Node clamps delays above its signed 32-bit limit to 1 ms. Mock timers
  // accept larger delays, so reproduce that native behavior at the boundary.
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => (
    setMockTimeout(callback, delay > maxDelay ? 1 : delay, ...args)
  ))
  const manager = new TaskManager()
  const scheduler = new ReminderScheduler({ taskManager: manager })
  t.after(() => scheduler.close())
  const fire = t.mock.method(scheduler, 'fire')
  const runner = t.mock.fn(async objective => ({ content: objective }))
  const distant = createScheduledTask(manager, { at: distantAt, runner })

  t.mock.timers.tick(1)
  assert.equal(fire.mock.callCount(), 0, 'must not poll after an overflowing delay')
  t.mock.timers.tick(maxDelay - 1)
  assert.equal(fire.mock.callCount(), 1, 'rechecks at the native timer limit')
  assert.equal(manager.get(distant.id).status, 'scheduled')
  assert.equal(runner.mock.callCount(), 0)

  const nearer = createScheduledTask(manager, { at: Date.now() + 60_000, runner })
  t.mock.timers.tick(60_000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(manager.get(nearer.id).status, 'completed')
  assert.equal(manager.get(distant.id).status, 'scheduled')

  t.mock.timers.tick(distantAt - Date.now())
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(manager.get(distant.id).status, 'completed')
  assert.equal(runner.mock.callCount(), 2)
  assert.equal(scheduler.timer, null)
})

test('fire transitions all due scheduled tasks to queued and re-arms', async () => {
  const manager = new TaskManager()
  const events = []
  manager.subscribe(event => events.push(event.type))

  let resolveRunner
  const runner = () => new Promise(resolve => {
    resolveRunner = resolve
  })

  const past = Date.now() - 1000
  const task = createScheduledTask(manager, {
    at: past,
    objective: 'past reminder',
    runner,
  })

  assert.equal(manager.get(task.id).status, 'scheduled')

  const scheduler = new ReminderScheduler({ taskManager: manager })
  scheduler.fire()

  // After fire(), the task is no longer scheduled. drain() may have
  // already started it (status=running).
  const status = manager.get(task.id).status
  assert.ok(['queued', 'running'].includes(status), `expected queued or running, got ${status}`)
  assert.ok(events.includes('task.running'))

  // Wait for the runner to start (it runs in a microtask scheduled by start())
  await new Promise(resolve => setImmediate(resolve))

  // Complete the task
  resolveRunner({ content: 'done' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(manager.get(task.id).status, 'completed')
})

test('restoreOverdue staggers overdue tasks with increasing delays', async () => {
  const manager = new TaskManager()
  const now = Date.now()

  // Blocking runners so tasks stay running after fire
  let resolveFirst, resolveSecond
  const firstRunner = () => new Promise(r => { resolveFirst = r })
  const secondRunner = () => new Promise(r => { resolveSecond = r })

  const first = createScheduledTask(manager, { at: now - 1000, objective: 'first', runner: firstRunner })
  const second = createScheduledTask(manager, { at: now - 500, objective: 'second', runner: secondRunner })

  const scheduler = new ReminderScheduler({ taskManager: manager, staggerMs: 50 })
  scheduler.restoreOverdue()

  // Immediately, neither should have fired yet (delay > 0 for the second)
  assert.equal(manager.get(first.id).status, 'scheduled')

  // After stagger delay (index 0 → delay 0), the first should fire
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.ok(['queued', 'running'].includes(manager.get(first.id).status))

  // Second fires after stagger (index 1 → delay 50ms)
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.ok(['queued', 'running'].includes(manager.get(second.id).status))

  // Cleanup
  resolveFirst?.({ content: 'done' })
  resolveSecond?.({ content: 'done' })
})

test('close cancels pending overdue stagger timers', async () => {
  const manager = new TaskManager()
  const now = Date.now()
  const first = createScheduledTask(manager, { at: now - 1000 })
  const second = createScheduledTask(manager, { at: now - 500 })
  const scheduler = new ReminderScheduler({ taskManager: manager, staggerMs: 50 })

  scheduler.restoreOverdue()
  scheduler.restoreOverdue()
  assert.equal(scheduler.overdueTimers.size, 2)

  scheduler.close()
  assert.equal(scheduler.overdueTimers.size, 0)

  await new Promise(resolve => setTimeout(resolve, 70))
  assert.equal(manager.get(first.id).status, 'scheduled')
  assert.equal(manager.get(second.id).status, 'scheduled')
})

test('reschedule re-arms when a scheduled task is cancelled', async () => {
  const manager = new TaskManager()
  const runner = async objective => ({
    content: objective,
  })

  const future = Date.now() + 60_000
  const task = createScheduledTask(manager, { at: future, runner })

  const scheduler = new ReminderScheduler({ taskManager: manager })
  scheduler.reschedule()
  assert.ok(scheduler.timer !== null)

  await manager.cancel(task.id, { ownerId: 'owner' })

  // After cancellation, reschedule should have been called by the subscriber
  // and the timer should be null (no more future tasks)
  assert.equal(scheduler.timer, null)
})

test('reschedule does nothing when no future scheduled tasks exist', () => {
  const manager = new TaskManager()
  const scheduler = new ReminderScheduler({ taskManager: manager })
  scheduler.reschedule()
  assert.equal(scheduler.timer, null)
})

test('fire creates the next daily occurrence while preserving the task runner', async () => {
  const manager = new TaskManager()
  const runner = async objective => ({ content: objective })
  const firstAt = Date.parse('2026-01-01T09:30:00.000Z')
  const task = createScheduledTask(manager, {
    at: firstAt,
    recurrence: 'daily',
    timeZone: 'UTC',
    runner,
  })
  const scheduler = new ReminderScheduler({ taskManager: manager })

  scheduler.fire(firstAt + 1_000)
  await new Promise(resolve => setImmediate(resolve))

  const next = manager.list({ ownerId: 'owner' })
    .find(item => item.status === 'scheduled')
  assert.ok(next)
  assert.notEqual(next.id, task.id)
  assert.equal(next.schedule.at, Date.parse('2026-01-02T09:30:00.000Z'))
  assert.equal(next.schedule.recurrence, 'daily')
  assert.equal(next.schedule.timeZone, 'UTC')
  assert.equal(manager.tasks.get(next.id).runner, runner)
})

test('keeps the original local time after a DST gap instead of drifting', async () => {
  const manager = new TaskManager()
  const runner = async objective => ({ content: objective })
  const firstAt = Date.parse('2026-03-07T07:30:00.000Z')
  createScheduledTask(manager, {
    at: firstAt,
    recurrence: 'daily',
    timeZone: 'America/New_York',
    runner,
  })
  const scheduler = new ReminderScheduler({ taskManager: manager })

  scheduler.fire(firstAt + 1_000)
  await new Promise(resolve => setImmediate(resolve))
  const firstNext = manager.list({ ownerId: 'owner' })
    .find(item => item.status === 'scheduled')
  assert.equal(firstNext.schedule.at, Date.parse('2026-03-08T07:30:00.000Z'))

  scheduler.fire(firstNext.schedule.at + 1_000)
  await new Promise(resolve => setImmediate(resolve))
  const secondNext = manager.list({ ownerId: 'owner' })
    .find(item => item.status === 'scheduled')
  assert.equal(secondNext.schedule.at, Date.parse('2026-03-09T06:30:00.000Z'))
  assert.equal(manager.tasks.get(secondNext.id).recurrenceStartAt, firstAt)
  scheduler.close()
})

for (const phase of ['queued', 'running']) {
  test(`catching up a ${phase} reminder does not fork its recurring series`, async t => {
    const now = Date.parse('2026-01-01T10:00:00Z')
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
    let saved
    const original = new TaskManager({ store: {
      load: () => [], save: records => { saved = structuredClone(records) },
    } })
    const blocker = Promise.withResolvers()
    const held = phase === 'queued' && original.create({
      ownerId: 'owner', objective: 'hold the only slot', runner: () => blocker.promise,
    })
    await Promise.resolve()
    const due = createScheduledTask(original, { at: now - 1_000, recurrence: 'daily' })
    const before = new ReminderScheduler({ taskManager: original })
    before.fire()
    before.close()
    const checkpoint = saved
    assert.equal(checkpoint.find(task => task.id === due.id).status, phase)
    const next = checkpoint.find(task => task.status === 'scheduled')
    blocker.resolve({ content: 'done' })
    if (held) await original.wait(held.id)
    await original.wait(due.id)

    const restored = new TaskManager({ store: { load: () => checkpoint, save() {} } })
    const after = new ReminderScheduler({ taskManager: restored })
    t.after(() => after.close())
    after.start()
    t.mock.timers.tick(1)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(restored.get(due.id).status, 'completed', 'the missed reminder must still be delivered')
    const series = () => restored.list().filter(task => task.seriesId === due.seriesId)
    const upcoming = () => series().filter(task => task.status === 'scheduled')
    assert.deepEqual(upcoming().map(task => task.id), [next.id])

    t.mock.timers.tick(next.schedule.at - Date.now())
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(series().filter(task => task.status === 'completed').length, 2)
    assert.deepEqual(upcoming().map(task => task.schedule.at), [next.schedule.at + 86_400_000])
  })
}

test('catch-up respects cancellation of a later occurrence and ignores another owner’s series', async t => {
  const now = Date.parse('2026-01-01T10:00:00Z')
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  const manager = new TaskManager()
  const due = createScheduledTask(manager, { at: now - 1_000, recurrence: 'daily' })
  const next = manager.createScheduled({
    ...due, schedule: { ...due.schedule, at: due.schedule.at + 86_400_000 },
  })
  await manager.cancel(next.id, { ownerId: 'owner' })
  const other = manager.createScheduled({ ...due, ownerId: 'other' })
  const scheduler = new ReminderScheduler({ taskManager: manager })
  t.after(() => scheduler.close())
  scheduler.fire()
  await Promise.all([manager.wait(due.id), manager.wait(other.id)])
  const upcoming = manager.list().filter(task => task.status === 'scheduled')
  assert.deepEqual(upcoming.map(task => task.ownerId), ['other'])
  assert.equal(manager.get(next.id).status, 'cancelled')
})
