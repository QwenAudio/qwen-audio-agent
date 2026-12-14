import assert from 'node:assert/strict'
import test from 'node:test'
import { createDeliveryHarness, flush, startTask } from './helpers/task-session-harness.mjs'
import { createTaskAnnouncementRuntime } from '../src/voice/announcement/task-announcement-runtime.mjs'
import { TaskManager } from '../src/task/task-manager.mjs'

function harness(t, options) {
  const h = createDeliveryHarness(options)
  t.after(async () => {
    h.coordinator.close()
    await Promise.all(h.taskManager.list({ active: true }).map(task => h.taskManager.cancel(task.id)))
  })
  return h
}

function permission(run, id = 'auth_1') {
  run.emit({ type: 'backend.permission.requested', permission: { id, status: 'pending', summary: 'read a file' } })
}

function input(run, id = 'input_1') {
  run.emit({ type: 'backend.input.requested', input: {
    id, status: 'pending', mode: 'form', prompt: 'Which format?',
    schema: { type: 'object', properties: { format: { type: 'string', enum: ['PDF', 'HTML'] } }, required: ['format'] },
  } })
}

test('native delivery retains UI task events without duplicate Realtime permission or result announcements', async t => {
  const h = harness(t)
  h.state.nativeTaskDelivery = true
  const run = await startTask(h)
  permission(run)
  input(run)
  h.coordinator.announcePendingPermissions()
  h.coordinator.announcePendingInputs()
  await flush()
  assert.equal(h.coordinator.hasPendingPermission(), true)
  assert.equal(h.coordinator.hasPendingInput(), true)
  assert.ok(h.events.some(event => event.type === 'task.permission.requested'))
  assert.equal(h.injectCalls.length, 0)
  assert.deepEqual(h.order, [])
  run.complete({ content: 'verified result' })
  await h.taskManager.wait(run.task.id)
  await flush()
  assert.equal(h.injectCalls.length, 0)
  assert.ok(h.events.some(event => event.type === 'task.completed'))
})

test('permission delivery exposes the tool first, deduplicates, then resolves through the same Task', async t => {
  const h = harness(t)
  const run = await startTask(h)
  permission(run)
  h.coordinator.announcePendingPermissions()
  await flush()
  assert.deepEqual(h.order, ['tools', 'permission'])
  assert.equal(h.injectCalls.length, 1)
  assert.equal(h.coordinator.hasPendingPermission(), true)
  const call = h.injectCalls[0]
  assert.equal(call.context.taskId, run.task.id)
  assert.equal(call.context.authorizationId, 'auth_1')
  assert.match(call.context.turnId, /^gateway_/u)
  assert.match(call.text, /allowed_decisions=task,always,reject/u)
  assert.match(call.text, /response_guidance=这是后台 Agent 的权限请求。/u)
  assert.equal(call.options.contextTiming, 'immediate')
  assert.equal(call.options.instructions, null)
  assert.equal(call.options.shouldRespond(), true)
  run.emit({ type: 'backend.permission.resolved', permission: { id: 'auth_1', status: 'approved' } })
  assert.equal(h.coordinator.hasPendingPermission(), false)
  assert.equal(call.options.shouldRespond(), false)
  assert.equal(h.contextCalls.length, 1, 'card resolution silently updates the model context')
  const cancelled = h.cancellations.find(value => typeof value === 'function'
    && value({ authorizationId: 'auth_1' }, 'permission'))
  assert.ok(cancelled)
  assert.equal(cancelled({ authorizationId: 'another' }, 'permission'), false)
  assert.equal(h.cancellations.at(-1), 'auth_1', 'clear only this permission presentation')
  assert.equal(h.taskManager.get(run.task.id).status, 'running')
})

test('explicit input requests retry after a busy turn, stay correlated and resolve without a new Task', async t => {
  const h = harness(t)
  const run = await startTask(h)
  h.state.busy = true
  input(run)
  await flush()
  assert.equal(h.injectCalls.length, 0)
  assert.equal(h.coordinator.hasPendingInput(), true)
  h.state.busy = false
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(h.injectCalls.length, 1)
  const call = h.injectCalls[0]
  assert.equal(call.origin, 'backend-input')
  assert.equal(call.context.taskId, run.task.id)
  assert.equal(call.context.inputRequestId, 'input_1')
  assert.match(call.text, /"required":true/u)
  assert.match(call.options.instructions, /update_agent_task/u)
  run.emit({ type: 'backend.input.resolved', input: { id: 'input_1', status: 'accepted', mode: 'form' } })
  assert.equal(h.coordinator.hasPendingInput(), false)
  assert.equal(call.options.shouldRespond(), false)
  assert.ok(h.cancellations.some(value => typeof value === 'function'
    && value({ inputRequestId: 'input_1' }, 'backend-input')))
  assert.equal(h.taskManager.list({}).length, 1)
})

test('ordinary backend prose cannot synthesize an input request or permission', async t => {
  const h = harness(t)
  const run = await startTask(h)
  run.complete({ content: 'Which format do you prefer?' })
  await h.taskManager.wait(run.task.id)
  await flush()
  assert.equal(h.coordinator.hasPendingInput(), false)
  assert.equal(h.coordinator.hasPendingPermission(), false)
  assert.equal(h.injectCalls[0].origin, 'announcement')
})

test('owner/session filtering applies before projection, permission exposure and input delivery', async t => {
  const h = harness(t, { taskManager: new TaskManager({ maxConcurrent: 2 }) })
  const foreign = await startTask(h, { ownerId: 'other' })
  const otherSession = await startTask(h, { sessionId: 'other-session' })
  permission(foreign)
  input(otherSession)
  await flush()
  assert.equal(h.events.length, 0)
  assert.equal(h.injectCalls.length, 0)
  assert.equal(h.coordinator.hasPendingPermission(), false)
  assert.equal(h.coordinator.hasPendingInput(), false)
  foreign.complete({ content: 'private result' })
  await h.taskManager.wait(foreign.task.id)
  h.coordinator.claimPendingNotifications()
  await flush()
  assert.equal(h.injectCalls.length, 0)
})

test('sleeping permission wakes the session once and delivers only after tool exposure', async t => {
  const h = harness(t)
  const run = await startTask(h)
  h.state.sleeping = true
  permission(run)
  await flush()
  assert.deepEqual(h.order, ['tools', 'wake', 'permission'])
  assert.equal(h.injectCalls.length, 1)
})

test('a blocked or failed request delivery remains pending and can be retried', async t => {
  const h = harness(t)
  const run = await startTask(h)
  const inject = h.frontend.injectDelivery
  h.frontend.injectDelivery = async () => ({ completed: false, blocked: true })
  input(run)
  await flush()
  assert.equal(h.injectCalls.length, 0)
  h.frontend.injectDelivery = async () => { throw new Error('temporarily unavailable') }
  h.coordinator.announcePendingInputs()
  await flush()
  assert.match(h.errors[0], /temporarily unavailable/u)
  h.frontend.injectDelivery = inject
  h.coordinator.announcePendingInputs()
  await flush()
  assert.equal(h.injectCalls.length, 1)
  assert.equal(h.taskManager.get(run.task.id).inputRequest.status, 'pending')
})

test('reconnecting re-delivers unresolved permission/input without re-executing Tasks', async t => {
  const h = harness(t)
  const run = await startTask(h)
  permission(run)
  input(run)
  await flush()
  assert.equal(h.injectCalls.length, 2)
  const old = h.injectCalls.map(call => call.options)
  h.state.ready = false
  h.coordinator.resetPresentation()
  assert.ok(old.every(options => !options.shouldRespond()))
  h.state.ready = true
  h.coordinator.announcePendingPermissions()
  h.coordinator.announcePendingInputs()
  await flush()
  assert.equal(h.injectCalls.length, 4)
  h.coordinator.announcePendingPermissions()
  h.coordinator.announcePendingInputs()
  await flush()
  assert.equal(h.injectCalls.length, 4)
  assert.equal(h.taskManager.list({}).length, 1)
  assert.equal(h.coordinator.hasPendingPermission(), true)
  assert.equal(h.coordinator.hasPendingInput(), true)
})

test('waiting for permission/input discards old progress and blocks new execution progress', async t => {
  const h = harness(t)
  const run = await startTask(h)
  h.coordinator.announcements.progress.offer({ taskId: run.task.id, message: 'reading memory' })
  permission(run)
  await flush()
  assert.equal(h.coordinator.announcements.progress.candidates.size, 0)
  run.emit({ type: 'backend.message', message: 'still reading' })
  h.coordinator.handleEvent({
    type: 'task.updated', task: h.taskManager.get(run.task.id), message: 'still reading',
  })
  await flush()
  assert.equal(h.coordinator.announcements.progress.candidates.size, 0)
  assert.ok(h.injectCalls.every(call => call.origin === 'permission'))
  run.emit({ type: 'backend.permission.resolved', permission: { id: 'auth_1', status: 'approved' } })
  h.coordinator.announcements.progress.offer({ taskId: run.task.id, message: 'resumed' })
  input(run)
  await flush()
  assert.equal(h.coordinator.announcements.progress.candidates.size, 0)
})

test('pending input survives unready/waking/output-disabled presentation until activation', async t => {
  const h = harness(t)
  const run = await startTask(h)
  h.state.ready = false
  input(run)
  h.state.ready = true
  h.state.waking = true
  h.coordinator.announcePendingInputs()
  h.state.waking = false
  h.state.outputEnabled = false
  h.coordinator.announcePendingInputs()
  await flush()
  assert.equal(h.injectCalls.length, 0)
  h.state.outputEnabled = true
  h.coordinator.announcePendingInputs()
  h.coordinator.announcePendingInputs()
  await flush()
  assert.equal(h.injectCalls.length, 1)
})

test('stale request promises cannot clear a newer attempt or retry after close', async t => {
  const h = harness(t)
  const run = await startTask(h)
  const inject = h.frontend.injectDelivery
  let rejectOld, oldOptions
  h.frontend.injectDelivery = (_text, _origin, _context, options) => {
    oldOptions = options
    return new Promise((_resolve, reject) => { rejectOld = reject })
  }
  permission(run)
  await flush()
  h.frontend.injectDelivery = inject
  h.coordinator.retryPermission('auth_1')
  await flush()
  assert.equal(oldOptions.shouldRespond(), false, 'superseded queued response must not speak')
  rejectOld(new Error('old attempt'))
  await flush()
  h.coordinator.announcePendingPermissions()
  await flush()
  assert.equal(h.injectCalls.length, 1)
  assert.equal(h.errors.length, 0)
  let finish
  h.frontend.injectDelivery = () => new Promise(resolve => { finish = resolve })
  h.coordinator.retryPermission('auth_1')
  await flush()
  h.coordinator.close()
  finish({ completed: false })
  await flush()
  assert.equal(h.coordinator.retryTimer, null)
  assert.equal(h.taskManager.get(run.task.id).status, 'running')
})

test('disconnect releases notification claims; reconnect delivers without re-executing or marking played early', async t => {
  const h = harness(t)
  const run = await startTask(h)
  run.complete({ content: 'finished once' })
  await h.taskManager.wait(run.task.id)
  await flush()
  assert.equal(h.taskManager.get(run.task.id).status, 'completed')
  assert.equal(h.taskManager.get(run.task.id).notificationStatus, 'delivering')
  h.coordinator.close()
  assert.equal(h.taskManager.get(run.task.id).notificationStatus, 'pending')
  const next = harness(t, { taskManager: h.taskManager })
  next.coordinator.claimPendingNotifications()
  next.coordinator.claimPendingNotifications()
  await flush()
  assert.equal(next.injectCalls.length, 1)
  assert.equal(next.taskManager.get(run.task.id).notificationStatus, 'delivering')
  next.announcements.confirmMany([run.task.id])
  assert.equal(next.taskManager.get(run.task.id).notificationStatus, 'delivered')
  next.coordinator.claimPendingNotifications()
  await flush()
  assert.equal(next.injectCalls.length, 1)
})

test('output-disabled sessions leave results claimable and never cancel accepted work on close', async t => {
  const h = harness(t)
  const run = await startTask(h)
  h.state.outputEnabled = false
  h.coordinator.close()
  assert.equal(h.taskManager.get(run.task.id).status, 'running')
  run.complete({ content: 'after disconnection' })
  await h.taskManager.wait(run.task.id)
  assert.equal(h.taskManager.get(run.task.id).notificationStatus, 'pending')
  const next = harness(t, { taskManager: h.taskManager })
  next.state.outputEnabled = false
  next.coordinator.claimPendingNotifications()
  await flush()
  assert.equal(next.injectCalls.length, 0)
  next.state.outputEnabled = true
  next.coordinator.claimPendingNotifications()
  await flush()
  assert.equal(next.injectCalls.length, 1, 'reconnecting to the same session restores its result')
})

test('unconfirmable result notifications stay pending without suppressing Task projection or lookup', async t => {
  const h = harness(t)
  h.state.notificationDeliverySupported = false
  const claim = h.taskManager.claimNotifications.bind(h.taskManager)
  let claims = 0
  h.taskManager.claimNotifications = options => { claims++; return claim(options) }
  const run = await startTask(h)
  run.complete({ content: 'available from the Task record' })
  await h.taskManager.wait(run.task.id)
  h.coordinator.claimPendingNotifications()
  h.coordinator.claimPendingNotifications([run.task.id], { includeOtherSessions: true })
  await flush()

  const task = h.taskManager.get(run.task.id)
  assert.equal(task.status, 'completed')
  assert.equal(task.result, 'available from the Task record')
  assert.equal(task.notificationStatus, 'pending')
  assert.ok(h.events.some(event => event.type === 'task.completed' && event.task.id === task.id))
  assert.ok(h.taskManager.list({ ownerId: h.ownerId, sessionId: h.sessionId })
    .some(item => item.id === task.id && item.result === task.result))
  assert.equal(claims, 0)
  assert.equal(h.injectCalls.length, 0)
  assert.equal(h.announcements.pending.size, 0)
  assert.equal(h.announcements.activeBatch, null)
  assert.equal(h.announcements.acknowledgementTimer, null)
  assert.equal(h.announcements.retryTimer, null)
  assert.equal(h.announcements.leaseRenewTimer, null)
  // The durable Task exists above; the optional conversation projection is
  // still made when a capable presentation claims its notification.
  assert.equal(h.records.length, 0)

  h.state.notificationDeliverySupported = true
  h.coordinator.claimPendingNotifications()
  await flush()
  assert.equal(claims, 1)
  assert.equal(h.injectCalls.length, 1)
  assert.equal(h.records.length, 1)
  assert.equal(h.taskManager.get(task.id).notificationStatus, 'delivering')
  h.announcements.confirmMany([task.id])
  assert.equal(h.taskManager.get(task.id).notificationStatus, 'delivered')
})

test('unconfirmable failed-task notifications remain queryable without retries', async t => {
  const h = harness(t)
  h.state.notificationDeliverySupported = false
  const task = h.taskManager.create({
    ownerId: h.ownerId, sessionId: h.sessionId, objective: 'fails once',
    runner: async () => { throw new Error('backend unavailable') },
  })
  await h.taskManager.wait(task.id)
  h.coordinator.claimPendingNotifications([task.id])
  await flush()
  assert.equal(h.taskManager.get(task.id).status, 'failed')
  assert.match(h.taskManager.get(task.id).error, /backend unavailable/u)
  assert.equal(h.taskManager.get(task.id).notificationStatus, 'pending')
  assert.ok(h.events.some(event => event.type === 'task.failed' && event.task.id === task.id))
  assert.equal(h.injectCalls.length, 0)
  assert.equal(h.announcements.activeBatch, null)
  assert.equal(h.announcements.retryTimer, null)
  assert.equal(h.announcements.leaseRenewTimer, null)
})

test('an unconfirmable result does not wake a sleeping client', async t => {
  const h = harness(t)
  h.state.notificationDeliverySupported = false
  const run = await startTask(h)
  h.state.sleeping = true
  run.complete({ content: 'await a capable client' })
  await h.taskManager.wait(run.task.id)
  await flush()
  assert.equal(h.state.sleeping, true)
  assert.equal(h.order.includes('wake'), false)
  assert.equal(h.injectCalls.length, 0)
  assert.equal(h.taskManager.get(run.task.id).notificationStatus, 'pending')
  assert.ok(h.events.some(event => event.type === 'task.completed' && event.task.id === run.task.id))
})

test('notification delivery capability does not disable permission, requested input or cancellation', async t => {
  const h = harness(t)
  h.state.notificationDeliverySupported = false
  const run = await startTask(h)
  permission(run)
  input(run)
  await flush()
  assert.deepEqual(h.injectCalls.map(call => call.origin), ['permission', 'backend-input'])
  assert.equal(h.coordinator.hasPendingPermission(), true)
  assert.equal(h.coordinator.hasPendingInput(), true)
  await h.taskManager.cancel(run.task.id)
  await h.taskManager.wait(run.task.id)
  await flush()
  assert.equal(h.taskManager.get(run.task.id).status, 'cancelled')
  assert.ok(h.events.some(event => event.type === 'task.cancelled' && event.task.id === run.task.id))
  assert.equal(h.injectCalls.length, 2)
})

test('explicit cancellation clears queued progress and never announces a completion', async t => {
  const h = harness(t)
  const run = await startTask(h)
  h.coordinator.announcements.progress.offer({ taskId: run.task.id, startedAt: Date.now(), message: 'working' })
  await h.taskManager.cancel(run.task.id)
  await h.taskManager.wait(run.task.id)
  await flush()
  assert.equal(h.taskManager.get(run.task.id).status, 'cancelled')
  assert.equal(h.injectCalls.length, 0)
})

test('existing scenario announcement factory still owns presentation while coordinator owns claims', async t => {
  let options
  const h = harness(t, { taskAnnouncementFactory: value => {
    options = value
    return createTaskAnnouncementRuntime(value)
  } })
  const run = await startTask(h)
  assert.equal(options.progressOptions.isTaskActive(run.task.id), true)
  run.complete({ content: 'result' })
  await h.taskManager.wait(run.task.id)
  await flush()
  options.resultOptions.onLeaseRenew([run.task.id])
  options.resultOptions.onDelivered([run.task.id])
  assert.equal(h.taskManager.get(run.task.id).notificationStatus, 'delivered')
  assert.equal(options.progressOptions.isTaskActive(run.task.id), false)
})

test('user Task kinds share result delivery while system jobs stay outside the frontend', async t => {
  const h = harness(t)
  for (const kind of ['work', 'reminder', 'control']) {
    const run = await startTask(h, { kind })
    run.complete({ content: `${kind} result` })
    await h.taskManager.wait(run.task.id)
    await flush()
    assert.equal(h.injectCalls.at(-1).context.taskIds[0], run.task.id)
    h.announcements.confirmMany([run.task.id])
  }
  const count = h.events.length
  const system = h.taskManager.createSystemJob({
    ownerId: h.ownerId, sessionId: h.sessionId, objective: 'ingest document',
    runner: async () => ({ content: 'indexed' }),
  })
  await h.taskManager.wait(system.id)
  h.coordinator.claimPendingNotifications()
  await flush()
  assert.equal(h.injectCalls.length, 3)
  assert.equal(h.events.length, count)
})

test('default notification claims exclude other sessions even with an explicit task ID', async t => {
  const a = harness(t, { sessionId: 'call-A' })
  const run = await startTask(a)
  a.coordinator.close()
  run.complete({ content: 'private result for A' })
  await a.taskManager.wait(run.task.id)
  const b = harness(t, { taskManager: a.taskManager, sessionId: 'call-B' })
  b.coordinator.claimPendingNotifications()
  b.coordinator.claimPendingNotifications([run.task.id])
  await flush()
  assert.equal(b.injectCalls.length, 0)
  assert.equal(b.records.length, 0)
  assert.equal(a.taskManager.get(run.task.id).notificationStatus, 'pending')
  const resumed = harness(t, { taskManager: a.taskManager, sessionId: 'call-A' })
  resumed.coordinator.claimPendingNotifications()
  await flush()
  assert.equal(resumed.injectCalls.length, 1)
  assert.match(resumed.injectCalls[0].text, /private result for A/u)
})

test('explicit cross-session opt-in still enforces owner isolation', async t => {
  const a = harness(t, { sessionId: 'call-A' })
  const run = await startTask(a)
  a.coordinator.close()
  run.complete({ content: 'result for the same recipient' })
  await a.taskManager.wait(run.task.id)
  const foreign = harness(t, { taskManager: a.taskManager, ownerId: 'other-owner', sessionId: 'call-B' })
  foreign.coordinator.claimPendingNotifications(undefined, { includeOtherSessions: true })
  await flush()
  assert.equal(foreign.injectCalls.length, 0)
  assert.equal(a.taskManager.get(run.task.id).notificationStatus, 'pending')
  const b = harness(t, { taskManager: a.taskManager, sessionId: 'call-B' })
  b.coordinator.claimPendingNotifications(undefined, { includeOtherSessions: true })
  await flush()
  assert.equal(b.injectCalls.length, 1)
  assert.match(b.injectCalls[0].text, /result for the same recipient/u)
})
