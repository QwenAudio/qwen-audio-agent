import assert from 'node:assert/strict'
import test from 'node:test'
import { NativeDelegationRuntime } from '../src/voice/native-delegation-runtime.mjs'
import { InputAssetRegistry } from '../src/voice/input-asset-registry.mjs'
import { TaskManager } from '../src/task/task-manager.mjs'
import { TaskOperations } from '../src/orchestration/task-operations.mjs'
import { ConversationSync } from '../src/conversation/conversation-sync.mjs'
import { recordTaskResult } from '../src/conversation/task-result-projector.mjs'
import { TaskNotificationPolicy } from '../src/task/task-state.mjs'
import { frontendInputProjection, inputPartRef } from '../../shared/input-parts.mjs'

const identity = { ownerId: 'owner', sessionId: 'conversation' }
const continuation = { adapter: 'test', token: 'backend-session' }
const taskText = (objective, context = '') => ({ objective, instruction: [objective, context].filter(Boolean).join('\n') })
const tick = () => new Promise(resolve => setImmediate(resolve))
async function until(predicate) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (predicate()) return
    await tick()
  }
  assert.fail('condition was not reached')
}

test('targeted operations share one task and reply on their own IDs', async t => {
  const h = harness(t)
  h.delegate()
  await until(() => h.runs.size === 1)
  const apply = (operation, targets, delegationId = operation) => h.delegate({
    operation, targets, delegationId, eventId: 'event-' + delegationId, input: taskText('Use blue'),
  })
  assert.equal(apply('update', ['missing'], 'bad'), false)
  assert.equal(apply('update', ['delegation-1']), true)
  await until(() => h.updates.length === 1)
  assert.equal(h.updates[0].taskId, h.task().id)
  assert.equal(apply('get', ['update']), true)
  assert.match(h.frontend.sends.find(s => s.delegationId === 'get').content, /status: running/)
  assert.equal(apply('cancel', ['update', 'missing'], 'invalid'), false)
  assert.equal(h.cancellations.length, 0)
  assert.equal(apply('cancel', ['update']), false)
  assert.match(h.frontend.sends.find(s => s.delegationId === 'cancel').error.message, /客户端取消/)
  assert.deepEqual(h.cancellations, [])
  assert.equal(h.runs.size, 1)
  h.runs.get(h.task().id).resolve('done')
  await until(() => h.frontend.sends.some(s => s.kind === 'result' && s.delegationId === 'update'))
})

async function pendingChanges(t) {
  const h = harness(t)
  h.delegate({ operation: 'created' })
  await until(() => h.runs.size === 1)
  const receipts = []
  h.backend.update = (taskId, input) => {
    const receipt = Promise.withResolvers()
    receipts.push({ taskId, input, ...receipt })
    return { completion: receipt.promise }
  }
  const modify = (id, target = 'delegation-1') => h.delegate({ operation: 'update', delegationId: id,
    eventId: 'evt-' + id, targets: [target], input: taskText('requirement ' + id) })
  const results = () => h.frontend.sends.filter(s => s.kind === 'result')
  return { h, receipts, modify, results, run: h.runs.get(h.task().id) }
}

for (const success of [false, true]) {
  test(`terminal result waits for delivery and uses the last confirmed operation (success=${success})`, async t => {
    const { h, receipts, modify, results, run } = await pendingChanges(t)
    assert.equal(modify('B'), true)
    assert.match(h.frontend.sends.at(-1).content, /等待后台确认/)
    assert.equal(h.frontend.sends.at(-1).delegationId, 'B')
    run.resolve('inventory')
    await until(() => h.recorded.length === 1)
    assert.equal(results().length, 0)
    if (success) receipts[0].resolve()
    else receipts[0].reject(new Error('private adapter failure'))
    await tick()
    assert.deepEqual(results().map(s => s.delegationId), success ? ['B'] : ['B', 'delegation-1'])
    if (!success) assert.equal(results()[0].error.code, 'update_failed')
    assert.match(results().at(-1).content, /inventory/)
    assert.equal(h.recorded.length, 1)
  })
}

test('chained updates serialize, skip failed dependencies and preserve the confirmed reply ID', async t => {
  const { receipts, modify, results, run } = await pendingChanges(t)
  modify('B')
  modify('C', 'B')
  modify('D', 'C')
  assert.equal(receipts.length, 1)
  receipts[0].resolve()
  await tick()
  assert.equal(receipts.length, 2)
  assert.equal(receipts[1].input.instruction, 'requirement C')
  receipts[1].reject(new Error('rejected'))
  await tick()
  assert.equal(receipts.length, 2)
  assert.deepEqual(results().map(s => s.delegationId), ['C', 'D'])
  assert.ok(results().every(s => s.error))
  run.resolve('B result')
  await tick()
  assert.equal(results().at(-1).delegationId, 'B')
  assert.match(results().at(-1).content, /B result/)
})

test('failed delivery reports on the update ID before the original task finishes', async t => {
  const { h, receipts, modify, results, run } = await pendingChanges(t)
  modify('B')
  receipts[0].reject(new Error('internal failure'))
  await tick()
  assert.deepEqual(results().map(s => s.delegationId), ['B'])
  assert.equal(results()[0].error.code, 'update_failed')
  h.progress(h.task().id, 'original progress')
  assert.equal(h.frontend.sends.at(-1).delegationId, 'delegation-1')
  run.resolve('original')
  await tick()
  assert.deepEqual(results().map(s => s.delegationId), ['B', 'delegation-1'])
})

test('cancelled tasks release pending changes, ignoring late delivery', async t => {
  const { h, receipts, modify, results } = await pendingChanges(t)
  modify('B')
  modify('C', 'B')
  await h.operations.cancel(h.task().id, identity)
  receipts[0].resolve()
  await tick()
  assert.equal(receipts.length, 1)
  assert.deepEqual(results().map(s => s.delegationId), ['B', 'C', 'delegation-1'])
  assert.match(results().at(-1).content, /cancelled/)
})

test('queued task changes wait for the backend run that includes them', async t => {
  const h = harness(t)
  for (let i = 0; i < 4; i++) h.delegate({ delegationId: 'other-' + i })
  await until(() => h.runs.size === 4)
  h.delegate({ operation: 'created' })
  const id = h.frontend.sends.find(s => s.delegationId === 'delegation-1').taskId
  assert.equal(h.operations.get(id, identity).status, 'queued')
  h.delegate({ operation: 'update', delegationId: 'B', targets: ['delegation-1'], input: taskText('black only') })
  await tick()
  assert.match(h.frontend.sends.at(-1).content, /等待后台确认/)
  h.runs.values().next().value.resolve('done')
  await until(() => h.runs.has(id))
  assert.match(h.runs.get(id).input.instruction, /black only/)
  h.runs.get(id).resolve('three')
  await tick()
  const replies = h.frontend.sends.filter(s => s.delegationId === 'B')
  assert.deepEqual(replies.map(s => s.kind), ['progress', 'progress', 'result'])
  assert.match(replies.at(-1).content, /three/)
})

test('queued task change behind an included update reports task completion instead of update_busy', async t => {
  const h = harness(t)
  for (let i = 0; i < 4; i++) h.delegate({ delegationId: 'other-' + i })
  await until(() => h.runs.size === 4)
  h.delegate({ operation: 'created' })
  const id = h.frontend.sends.find(s => s.delegationId === 'delegation-1').taskId
  assert.equal(h.operations.get(id, identity).status, 'queued')
  h.delegate({ operation: 'update', delegationId: 'B', eventId: 'evt-B', targets: ['delegation-1'], input: taskText('black only') })
  h.delegate({ operation: 'update', delegationId: 'C', eventId: 'evt-C', targets: ['B'], input: taskText('under 500') })
  await tick()
  h.runs.values().next().value.resolve('done')
  await until(() => h.runs.has(id))
  h.runs.get(id).resolve('three')
  await tick()
  const results = h.frontend.sends.filter(s => s.kind === 'result' && s.taskId === id)
  assert.deepEqual(results.map(s => s.delegationId), ['C', 'B'])
  assert.equal(results[0].error.code, 'update_failed')
  assert.match(results[0].content, /原任务已结束/)
  assert.match(results[1].content, /three/)
})

test('resumed task change behind an in-flight resume waits for terminal settlement instead of update_busy', async t => {
  const h = harness(t)
  h.delegate({ operation: 'created' })
  await until(() => h.runs.size === 1)
  const id = h.task().id
  h.runs.get(id).resolve({ content: 'First preview', continuation })
  await h.manager.wait(id)
  await tick()
  h.delegate({ operation: 'update', delegationId: 'B', eventId: 'evt-B', targets: ['delegation-1'], input: taskText('Add a footer') })
  await until(() => h.operations.get(id, identity).status === 'running')
  h.delegate({ operation: 'update', delegationId: 'C', eventId: 'evt-C', targets: ['B'], input: taskText('Use white background') })
  await tick()
  h.runs.get(id).resolve({ content: 'Preview with footer', continuation })
  await h.manager.wait(id)
  await tick()
  const results = h.frontend.sends.filter(s => s.kind === 'result' && s.taskId === id)
  assert.deepEqual(results.map(s => s.delegationId), ['delegation-1', 'C', 'B'])
  assert.equal(results[1].error.code, 'update_failed')
  assert.match(results[1].content, /原任务已结束/)
  assert.match(results[2].content, /Preview with footer/)
})

test('failed run with an independent queued update behind an included update avoids update_busy', async t => {
  const h = harness(t)
  for (let i = 0; i < 4; i++) h.delegate({ delegationId: 'other-' + i })
  await until(() => h.runs.size === 4)
  h.delegate({ operation: 'created' })
  const id = h.frontend.sends.find(s => s.delegationId === 'delegation-1').taskId
  h.delegate({ operation: 'update', delegationId: 'B', eventId: 'evt-B', targets: ['delegation-1'], input: taskText('black only') })
  h.delegate({ operation: 'update', delegationId: 'C', eventId: 'evt-C', targets: ['delegation-1'], input: taskText('under 500') })
  await tick()
  h.runs.values().next().value.resolve('done')
  await until(() => h.runs.has(id))
  h.runs.get(id).reject(new Error('Build failed'))
  await tick()
  const results = h.frontend.sends.filter(s => s.kind === 'result' && s.taskId === id)
  assert.deepEqual(results.map(s => s.delegationId), ['B', 'C', 'delegation-1'])
  assert.equal(results[0].error.code, 'update_failed')
  assert.equal(results[1].error.code, 'update_failed')
  assert.match(results[1].content, /原任务已结束/)
  assert.equal(results[2].error.code, 'task_failed')
})

test('a delayed cloud receipt cannot send stale progress after a new result', async t => {
  const { h, receipts, modify, results, run } = await pendingChanges(t)
  h.frontend.autoAck = false
  h.progress(h.task().id, 'in flight')
  const blocked = h.frontend.sends.at(-1)
  h.progress(h.task().id, 'stale progress')
  modify('B')
  receipts[0].resolve()
  await tick()
  run.resolve('B result')
  await tick()
  assert.equal(results().length, 0)
  h.frontend.autoAck = true
  blocked.resolve({ accepted: true })
  await tick()
  assert.equal(results().at(-1).delegationId, 'B')
  assert.ok(!h.frontend.sends.some(s => s.content.includes('stale progress')))
  assert.deepEqual(h.frontend.sends.slice(-3).map(s => s.kind), ['progress', 'progress', 'result'])
})

test('disconnect drops unsent changes and late receipts cannot restore an old routing ID', async t => {
  const { h, receipts, modify, run } = await pendingChanges(t)
  modify('B')
  modify('C', 'B')
  h.runtime.detach()
  h.replaceFrontend()
  receipts[0].resolve()
  await tick()
  run.resolve('done')
  await tick()
  assert.equal(receipts.length, 1)
  assert.equal(h.recorded.length, 1)
  assert.deepEqual(h.frontend.sends, [])
})

function frontend(connectionId = 'connection-1') {
  return {
    provider: { key: 'test-live' },
    connectionId, ready: true, capabilities: { nativeDelegation: true, nativeSessionContext: true }, autoAck: true, sends: [],
    sendDelegationUpdate(update) {
      const receipt = Promise.withResolvers()
      this.sends.push({ ...update, ...receipt })
      if (this.autoAck) receipt.resolve({ accepted: true })
      return receipt.promise
    },
  }
}

function harness(t, { availability = { configured: true, known: true, ok: true } } = {}) {
  const manager = new TaskManager({ maxConcurrent: 4, maxConcurrentPerOwner: 4 })
  const runs = new Map(), updates = [], cancellations = [], permissions = [], inputs = []
  const backend = {
    canUpdate: () => true,
    run(input, execution) {
      const pending = Promise.withResolvers()
      runs.set(execution.taskId, { ...pending, input, ...execution })
      execution.signal.addEventListener('abort', () => pending.reject(new Error('cancelled')), { once: true })
      return pending.promise
    },
    update(taskId, input, context) {
      updates.push({ taskId, input, context })
      return { completion: Promise.resolve() }
    },
    async cancel(taskId) { cancellations.push(taskId); return { state: 'cancelled' } },
  }
  const operations = new TaskOperations({
    taskManager: manager, backendRuntime: backend,
    respondAuthorization: async (...args) => { permissions.push(args); return { status: 'approved' } },
    respondInput: async (...args) => { inputs.push(args); return { status: 'accepted' } },
  })
  const assets = new InputAssetRegistry()
  const conversation = new ConversationSync()
  const recorded = [], presented = [], errors = [], errorReports = []
  const first = frontend()
  const h = { manager, operations, backend, runs, updates, cancellations, permissions, inputs,
    assets, conversation, recorded, presented, errors, errorReports, frontend: first,
    turn: { turnId: 'turn-1', turnGeneration: 1 }, frontends: [first] }
  const runtime = new NativeDelegationRuntime({
    taskManager: manager, taskOperations: operations, ...identity,
    backendAvailability: { snapshot: () => availability },
    getFrontend: () => h.frontend, getTurn: () => h.turn,
    getInputContext: id => h.inputContexts?.get(id),
    inputAssets: assets,
    onResult: task => {
      recorded.push(task)
      recordTaskResult({ conversationSync: conversation, ...identity, task })
    },
    onPresentRequest: requestId => presented.push(requestId),
    onError: (error, fields) => { errors.push(error); errorReports.push({ error, fields }) },
  })
  h.runtime = runtime
  h.replaceFrontend = () => {
    h.frontend = frontend(`connection-${h.frontends.length + 1}`)
    h.frontends.push(h.frontend)
    return h.frontend
  }
  h.delegate = (extra = {}) => runtime.handle({
    type: 'delegation.created', delegationId: 'delegation-1', eventId: 'event-1',
    providerSessionId: 'cloud-session', input: taskText('Build a local preview'), additions: [], ...extra,
  })
  h.task = () => operations.list(identity)[0]
  h.progress = (taskId, message) => {
    runs.get(taskId).onEvent({ type: 'backend.message', message })
    manager.flushProgress(manager.tasks.get(taskId))
  }
  t.after(async () => {
    runtime.close()
    for (const client of h.frontends) for (const send of client.sends) send.resolve({ accepted: true })
    await Promise.all(operations.list(identity, { active: true }).map(task => operations.cancel(task.id, identity)))
  })
  return h
}

test('native delegation creates one silent Task and preserves task context without changing the public objective', async t => {
  const h = harness(t)
  h.delegate({ input: taskText('Build a local preview', 'Do not publish.\nUse the existing project.') })
  h.delegate()
  await tick()
  const task = h.task()
  assert.equal(h.operations.list(identity).length, 1)
  assert.equal(h.runs.size, 1)
  assert.equal(task.turnId, 'turn-1')
  assert.equal(task.objective, 'Build a local preview')
  assert.equal(task.notificationPolicy, TaskNotificationPolicy.SILENT)
  assert.match(h.runs.get(task.id).input.instruction, /Do not publish/u)
  assert.match(h.runs.get(task.id).input.instruction, /Use the existing project/u)
  assert.deepEqual(h.runs.get(task.id).input.inputParts, [])
  assert.equal(h.frontend.sends.length, 1)
  assert.equal(h.frontend.sends[0].kind, 'progress')
  assert.match(h.frontend.sends[0].content, new RegExp(task.id, 'u'))
  assert.equal(h.frontend.sends[0].delegationId, 'delegation-1')
})

test('a late native delegation retains its own input turn rather than the newest user turn', async t => {
  const h = harness(t)
  h.inputContexts = new Map([['old-input', { turnId: 'old-turn', turnGeneration: 1 }]])
  h.turn = { turnId: 'new-turn', turnGeneration: 2 }
  h.delegate({ inputItemId: 'old-input' })
  await tick()
  assert.equal(h.task().turnId, 'old-turn')
  assert.equal(h.runs.get(h.task().id).turnId, 'old-turn')
})

for (const inputItemId of ['', 'unknown-input']) {
  test(`an explicitly unresolved input does not claim the latest turn (${JSON.stringify(inputItemId)})`, async t => {
    const h = harness(t)
    h.delegate({ inputItemId })
    await tick()
    assert.notEqual(h.task().turnId, h.turn.turnId)
    assert.equal(h.runs.get(h.task().id).turnId, undefined)
  })
}

test('first delegation includes its base input and additions once', async t => {
  const h = harness(t)
  const addition = taskText('Keep the layout', 'Do not change the navigation.')
  h.delegate({ additions: [addition, addition] })
  await tick()
  const task = h.task()
  assert.equal(task.objective, 'Build a local preview')
  assert.equal(h.runs.get(task.id).input.instruction,
    'Build a local preview\n\nKeep the layout\nDo not change the navigation.')
  h.delegate({ eventId: 'event-2', additions: [addition] })
  assert.deepEqual(h.updates, [])
})

test('new additions update the same Task and repeated events or repeated additions do not execute twice', async t => {
  const h = harness(t)
  h.delegate()
  await tick()
  const task = h.task()
  const addition = taskText('Use a blue theme', 'Keep the existing layout.')
  h.delegate({ eventId: 'event-2', additions: [addition] })
  h.delegate({ eventId: 'event-2', additions: [addition] })
  h.delegate({ eventId: 'event-3', additions: [addition] })
  await tick()
  assert.equal(h.operations.list(identity).length, 1)
  assert.equal(h.runs.size, 1)
  assert.equal(h.updates.length, 1)
  assert.equal(h.updates[0].taskId, task.id)
  assert.match(h.updates[0].input.instruction, /Use a blue theme/u)
  assert.match(h.updates[0].input.instruction, /Keep the existing layout/u)
  assert.doesNotMatch(h.updates[0].input.instruction, /Build a local preview/u)
  assert.equal(h.operations.get(task.id, identity).updates[0].status, 'delivered')
})

test('a repeated objective with changed instructions updates the same Task instead of discarding new instructions', async t => {
  const h = harness(t)
  const objective = 'Apply the selected theme'
  h.delegate({ input: taskText(objective, 'Use blue.') })
  await tick()
  const task = h.task()
  h.delegate({ eventId: 'event-2', input: taskText(objective, 'Use green.') })
  h.delegate({ eventId: 'event-3', input: taskText(objective, 'Use green.\nKeep the footer white.') })
  h.delegate({ eventId: 'event-4', input: taskText(objective, 'Use green.\nKeep the footer white.') })
  await tick()
  assert.equal(h.operations.list(identity).length, 1)
  assert.equal(h.runs.size, 1)
  assert.equal(h.updates.length, 2)
  assert.ok(h.updates.every(update => update.taskId === task.id))
  assert.match(h.updates[0].input.instruction, /Use green\./u)
  assert.match(h.updates[1].input.instruction, /Keep the footer white\./u)
})

test('completed Task continuation keeps its identity and publishes a new revision result exactly once', async t => {
  const h = harness(t)
  h.delegate()
  await tick()
  const task = h.task()
  h.runs.get(task.id).resolve({ content: 'First preview', continuation })
  await h.manager.wait(task.id)
  await tick()
  h.delegate({ eventId: 'event-2', additions: [taskText('Add a footer')] })
  await tick()
  assert.equal(h.operations.list(identity).length, 1)
  assert.deepEqual(h.runs.get(task.id).input.resumeContext, continuation)
  h.runs.get(task.id).resolve({ content: 'Preview with footer', continuation })
  await h.manager.wait(task.id)
  h.runtime.observe({ type: 'task.completed', ownerId: identity.ownerId, task: h.operations.get(task.id, identity) })
  await tick()
  assert.deepEqual(h.recorded.map(item => item.result), ['First preview', 'Preview with footer'])
  assert.equal(h.frontend.sends.filter(item => item.kind === 'result').length, 2)
  assert.equal(h.operations.get(task.id, identity).notificationStatus, 'none')
  assert.deepEqual(h.conversation.list(identity).map(item => item.content), ['First preview', 'Preview with footer'])
})

test('an addition received synchronously at completion resumes safely and preserves both ordered results', async t => {
  const h = harness(t)
  h.frontend.autoAck = false
  h.delegate()
  await tick()
  const task = h.task()
  const firstExecution = h.manager.wait(task.id)
  const firstRun = h.runs.get(task.id)
  const unsubscribe = h.manager.subscribe(event => {
    if (event.type === 'task.completed' && event.task.result === 'First preview') {
      h.delegate({ eventId: 'event-2', additions: [taskText('Add a footer')] })
    }
  })
  t.after(unsubscribe)
  firstRun.resolve({ content: 'First preview', continuation })
  const firstResult = await firstExecution
  await until(() => h.runs.get(task.id) !== firstRun)
  assert.equal(firstResult.result, 'First preview', 'the old execution promise must not resolve the resumed execution')
  assert.equal(h.operations.get(task.id, identity).status, 'running')
  assert.equal(h.operations.list(identity).length, 1)
  assert.deepEqual(h.runs.get(task.id).input.resumeContext, continuation)
  assert.match(h.runs.get(task.id).input.instruction, /Add a footer/u)
  h.progress(task.id, 'Building the footer')
  h.runs.get(task.id).resolve({ content: 'Preview with footer', continuation })
  await h.manager.wait(task.id)
  assert.deepEqual(h.recorded.map(item => item.result), ['First preview', 'Preview with footer'])

  h.frontend.sends[0].resolve({ accepted: true })
  await until(() => h.frontend.sends.length === 2)
  assert.equal(h.frontend.sends[1].kind, 'result')
  assert.match(h.frontend.sends[1].content, /First preview/u)
  h.frontend.sends[1].resolve({ accepted: true })
  await until(() => h.frontend.sends.length === 3)
  assert.equal(h.frontend.sends[2].kind, 'result')
  assert.match(h.frontend.sends[2].content, /Preview with footer/u)
  assert.equal(h.operations.get(task.id, identity).notificationStatus, 'none')
  assert.deepEqual(h.errors, [])
})

test('unsent progress is coalesced while a native acknowledgement is pending', async t => {
  const h = harness(t)
  h.frontend.autoAck = false
  h.delegate()
  await tick()
  const task = h.task()
  h.progress(task.id, 'Reading the project')
  h.progress(task.id, 'Building the preview')
  h.progress(task.id, 'Testing the preview')
  assert.equal(h.frontend.sends.length, 1)
  h.frontend.sends[0].resolve({ accepted: true })
  await until(() => h.frontend.sends.length === 2)
  assert.equal(h.frontend.sends[1].kind, 'progress')
  assert.match(h.frontend.sends[1].content, /Testing the preview/u)
  assert.doesNotMatch(h.frontend.sends[1].content, /Reading the project|Building the preview/u)
  h.frontend.sends[1].resolve({ accepted: true })
  await tick()
  assert.equal(h.frontend.sends.length, 2)
})

test('terminal facts are recorded before cloud acknowledgement and replace unsent progress without marking speech delivered', async t => {
  const h = harness(t)
  h.frontend.autoAck = false
  h.delegate()
  await tick()
  const task = h.task()
  h.progress(task.id, 'Still working')
  h.runs.get(task.id).resolve({ content: 'Preview ready', continuation })
  await h.manager.wait(task.id)
  assert.deepEqual(h.conversation.list(identity).map(item => item.content), ['Preview ready'])
  assert.equal(h.frontend.sends.length, 1, 'the final result waits behind the in-flight update, not a speech window')
  assert.equal(h.operations.get(task.id, identity).notificationStatus, 'none')
  h.frontend.sends[0].resolve({ accepted: true })
  await until(() => h.frontend.sends.length === 2)
  assert.equal(h.frontend.sends[1].kind, 'result')
  assert.match(h.frontend.sends[1].content, /Preview ready/u)
  h.frontend.sends[1].resolve({ accepted: true })
  await tick()
  assert.equal(h.operations.get(task.id, identity).notificationStatus, 'none')
  assert.deepEqual(h.manager.claimNotifications({ ...identity, claimantId: 'legacy' }), [])
})

for (const terminal of ['failed', 'cancelled']) {
  test(`native ${terminal} result reflects actual backend state`, async t => {
    const h = harness(t)
    h.delegate()
    await tick()
    const task = h.task()
    if (terminal === 'failed') h.runs.get(task.id).reject(new Error('Build failed'))
    else await h.operations.cancel(task.id, identity)
    await h.manager.wait(task.id)
    await tick()
    const result = h.frontend.sends.find(update => update.kind === 'result')
    assert.ok(result)
    assert.equal(h.recorded[0].status, terminal)
    assert.equal(h.operations.get(task.id, identity).notificationStatus, 'none')
    if (terminal === 'failed') assert.deepEqual(result.error, { code: 'task_failed', message: 'Build failed' })
    else {
      assert.match(result.content, /已取消/u)
      assert.deepEqual(h.cancellations, [task.id])
    }
  })
}

function request(h, taskId, permission) {
  const value = permission
    ? { id: 'request-1', status: 'pending', summary: 'Write a file' }
    : { id: 'request-1', status: 'pending', prompt: 'Which format?', mode: 'form',
      schema: { type: 'object', properties: { format: { type: 'string' } }, required: ['format'] } }
  h.runs.get(taskId).onEvent(permission
    ? { type: 'backend.permission.requested', permission: value }
    : { type: 'backend.input.requested', input: value })
  return value
}

test('a completed textual question does not invent an actionable input request', async t => {
  const h = harness(t)
  h.delegate()
  await tick()
  const task = h.task()
  h.runs.get(task.id).resolve({ content: 'Found several files. Which one do you mean?', continuation })
  await h.manager.wait(task.id)
  await tick()
  const result = h.frontend.sends.find(update => update.kind === 'result')
  assert.match(result.content, /status: completed\npending_permission: false\npending_input: false/u)
  assert.match(result.content, /Which one do you mean\?/u)
  assert.equal(h.task().inputRequest, null)
  assert.equal(h.frontend.sends.some(update => update.kind === 'input'), false)
})

test('connection state requires explicit session-wide native context support', async t => {
  const h = harness(t)
  h.frontend.capabilities.nativeSessionContext = false
  h.runtime.syncTaskState()
  assert.deepEqual(h.frontend.sends, [])
  h.delegate()
  await tick()
  assert.equal(h.frontend.sends.length, 1)
  assert.ok(h.frontend.sends[0].delegationId, 'task updates retain their real delegation ID')
})

test('connection state is quiet, deduplicated and never sent to ordinary providers', async t => {
  const h = harness(t)
  h.frontend.capabilities.nativeDelegation = false
  h.runtime.syncTaskState()
  assert.deepEqual(h.frontend.sends, [])
  h.frontend.capabilities.nativeDelegation = true
  h.runtime.syncTaskState()
  h.runtime.syncTaskState()
  await tick()
  assert.equal(h.frontend.sends.length, 1)
  const state = h.frontend.sends[0]
  assert.equal(state.kind, 'progress')
  assert.equal(state.delegationId, null)
  assert.match(state.content, /pending_permissions: 0\npending_inputs: 0\nactive_tasks: 0/u)
  assert.deepEqual(h.presented, [])
  assert.deepEqual(h.permissions, [])
  assert.deepEqual(h.inputs, [])
})

test('state counts all requests before bounding task samples and excludes other conversations', async t => {
  const h = harness(t)
  const tasks = Array.from({ length: 8 }, (_, i) => h.operations.submit({ objective: `Work ${i}` }, identity))
  h.operations.submit({ objective: 'Private work' }, { ...identity, ownerId: 'other-owner' })
  h.operations.submit({ objective: 'Other session' }, { ...identity, sessionId: 'other-session' })
  await tick()
  const run = h.runs.get(tasks[0].id)
  for (let i = 0; i < 8; i++) {
    run.onEvent({ type: 'backend.permission.requested', permission: {
      id: `permission-${i}`, status: 'pending', summary: `Read private file ${i}`,
    } })
  }
  request(h, tasks[1].id, false)
  h.runtime.syncTaskState()
  await tick()
  const state = h.frontend.sends[0]
  assert.match(state.content, /pending_permissions: 8\npending_inputs: 1\nactive_tasks: 8/u)
  assert.match(state.content, /task_sample \(6 of 8\):/u)
  assert.equal(state.content.split('\n').filter(line => /^task_\d+:/u.test(line)).length, 6)
  assert.ok(state.content.includes(`${tasks[0].id}: running (auth_required)`))
  assert.ok(state.content.includes(`${tasks[1].id}: running (input_required)`))
  assert.doesNotMatch(state.content, /Private work|Other session|Read private file|Which format/u)
  assert.deepEqual(h.presented, [])
  assert.deepEqual(h.permissions, [])
  assert.deepEqual(h.inputs, [])
})

test('reconnection refreshes pending facts and later invalidation without replaying old requests', async t => {
  const h = harness(t)
  h.delegate()
  await tick()
  const task = h.task()
  request(h, task.id, false)
  await tick()
  h.runtime.detach()
  const next = h.replaceFrontend()
  h.runtime.syncTaskState()
  await tick()
  assert.match(next.sends.at(-1).content, /pending_inputs: 1/u)
  h.runs.get(task.id).onEvent({ type: 'backend.input.resolved', input: { id: 'request-1', status: 'accepted' } })
  await tick()
  assert.match(next.sends.at(-1).content, /pending_inputs: 0/u)
  h.runs.get(task.id).resolve({ content: 'Offline result', continuation })
  await h.manager.wait(task.id)
  await tick()
  assert.match(next.sends.at(-1).content, /active_tasks: 0/u)
  assert.ok(next.sends.at(-1).content.includes(`${task.id}: completed`))
  assert.ok(next.sends.every(update => update.kind === 'progress' && update.delegationId === null))
  assert.ok(next.sends.every(update => !/Offline result|Which format/u.test(update.content)))
  assert.deepEqual(h.inputs, [])
})

test('state remains current when a bound request resolves without completing its task', async t => {
  const h = harness(t)
  h.runtime.syncTaskState()
  await tick()
  h.delegate()
  await tick()
  const task = h.task()
  request(h, task.id, true)
  await tick()
  const latest = () => h.frontend.sends.filter(update => update.delegationId === null).at(-1)
  assert.match(latest().content, /pending_permissions: 1/u)
  h.runs.get(task.id).onEvent({ type: 'backend.permission.resolved', permission: { id: 'request-1', status: 'approved' } })
  await tick()
  assert.match(latest().content, /pending_permissions: 0\npending_inputs: 0\nactive_tasks: 1/u)
  assert.equal(h.task().status, 'running')
})

for (const status of ['approved', 'denied', 'cancelled']) {
  test(`resolved permission reports ${status} as progress on the original delegation`, async t => {
    const h = harness(t)
    h.delegate()
    await tick()
    const task = h.task()
    request(h, task.id, true)
    await until(() => h.presented.length === 1)
    const question = h.frontend.sends.at(-1)

    h.runs.get(task.id).onEvent({ type: 'backend.permission.resolved', permission: { id: 'request-1', status } })
    await tick()
    const update = h.frontend.sends.at(-1)
    assert.equal(update.kind, 'progress')
    assert.equal(update.delegationId, question.delegationId)
    assert.equal(update.taskId, task.id)
    assert.equal(update.providerSessionId, 'cloud-session')
    assert.equal(update.content, `task_id: ${task.id}\nstatus: running\npending_permission: false\npending_input: false\npermission_status: ${status}`)
    assert.equal(h.task().status, 'running', 'resolving a permission is not task completion')
    assert.equal(h.task().authorization, null)
    assert.equal(h.frontend.sends.some(item => item.kind === 'result'), false)
    assert.deepEqual(h.permissions, [], 'reporting a resolved permission cannot grant authorization')
    assert.deepEqual(h.recorded, [])

    h.runs.get(task.id).resolve({ content: 'The actual task result', continuation })
    await h.manager.wait(task.id)
    await until(() => h.frontend.sends.some(item => item.kind === 'result'))
    const results = h.frontend.sends.filter(item => item.kind === 'result')
    assert.equal(results.length, 1)
    assert.equal(results[0].delegationId, question.delegationId)
    assert.equal(results[0].taskId, task.id)
    assert.match(results[0].content, /The actual task result/u)
    assert.equal(h.recorded.length, 1)
  })
}

test('resuming a completed task refreshes queued state before its next execution starts', async t => {
  const h = harness(t)
  h.runtime.syncTaskState()
  h.delegate()
  await tick()
  const task = h.task()
  h.runs.get(task.id).resolve({ content: 'First preview', continuation })
  await h.manager.wait(task.id)
  await tick()
  const latest = () => h.frontend.sends.filter(update => update.delegationId === null).at(-1)
  assert.ok(latest().content.includes(`${task.id}: completed`))
  for (let i = 0; i < 4; i++) h.operations.submit({ objective: `Busy ${i}` }, identity)
  await tick()
  h.delegate({ eventId: 'event-2', additions: [taskText('Continue the preview')] })
  await tick()
  assert.equal(h.operations.get(task.id, identity).status, 'queued')
  assert.ok(latest().content.includes(`${task.id}: queued`))
  assert.match(latest().content, /active_tasks: 5/u)
})

test('partial file results followed by a question remain input-required until explicit resolution', async t => {
  const h = harness(t)
  h.delegate({ input: taskText('查看电脑里的文件') })
  await tick()
  const task = h.task()
  h.progress(task.id, '已找到部分文件，需要确认查看范围。')
  request(h, task.id, false)
  await tick()
  const waiting = h.operations.get(task.id, identity)
  assert.equal(waiting.status, 'running')
  assert.equal(waiting.workState, 'input_required')
  assert.equal(waiting.inputRequest.status, 'pending')
  assert.equal(waiting.result, null)
  assert.equal(h.frontend.sends.some(update => update.kind === 'result'), false)
  assert.deepEqual(h.recorded, [])

  await h.operations.cancel(task.id, identity)
  await h.manager.wait(task.id)
  await tick()
  assert.equal(h.operations.get(task.id, identity).status, 'cancelled')
  assert.deepEqual(h.cancellations, [task.id])
  assert.match(h.frontend.sends.find(update => update.kind === 'result').content, /任务已取消/u)
})

for (const permission of [true, false]) {
  test(`native ${permission ? 'permission' : 'input'} asks only after acknowledgement and additions cannot supply a reply`, async t => {
    const h = harness(t)
    h.delegate()
    await tick()
    const task = h.task()
    h.frontend.autoAck = false
    const pending = request(h, task.id, permission)
    const question = h.frontend.sends.at(-1)
    assert.equal(question.kind, 'input')
    assert.equal(question.taskId, task.id)
    assert.deepEqual(question.request, { kind: permission ? 'permission' : 'input', id: 'request-1',
      prompt: permission ? pending.summary : pending.prompt,
      ...(!permission ? { schema: pending.schema } : {}),
    })
    assert.equal(question.content, undefined, 'the Provider, not the task core, chooses the user reply mechanism')
    assert.deepEqual(h.presented, [])
    h.delegate({ eventId: 'event-2', additions: [taskText('Yes, proceed with the requested action')] })
    assert.equal(h.updates.length, 0)
    assert.equal(h.permissions.length, 0)
    assert.equal(h.inputs.length, 0)
    assert.equal(h.operations.get(task.id, identity)[permission ? 'authorization' : 'inputRequest'].status, 'pending')
    question.resolve({ accepted: true })
    await until(() => h.presented.length === 1)
    assert.deepEqual(h.presented, ['request-1'])
    const rejection = h.frontend.sends.at(-1)
    assert.equal(rejection.kind, 'progress', 'rejecting a supplement must not finish the pending task')
    assert.equal(rejection.error, undefined)
    assert.match(rejection.content, /任务正在等待用户回答/u)
    assert.equal(h.operations.list(identity).length, 1)
    assert.equal(h.frontend.sends.some(update => update.kind === 'result'), false)
    assert.deepEqual(h.recorded, [])
    rejection.resolve({ accepted: true })
    h.frontend.autoAck = true
    h.runs.get(task.id).onEvent(permission
      ? { type: 'backend.permission.resolved', permission: { id: 'request-1', status: 'approved' } }
      : { type: 'backend.input.resolved', input: { id: 'request-1', status: 'accepted' } })
    h.runs.get(task.id).resolve({ content: 'The actual task result', continuation })
    await h.manager.wait(task.id)
    await until(() => h.frontend.sends.some(update => update.kind === 'result'))
    const results = h.frontend.sends.filter(update => update.kind === 'result')
    assert.equal(results.length, 1)
    assert.match(results[0].content, /The actual task result/u)
    assert.equal(results[0].delegationId, question.delegationId)
    assert.equal(h.recorded.length, 1)
  })
}

test('resolved requests cannot become answerable from a late cloud acknowledgement', async t => {
  const h = harness(t)
  h.delegate()
  await tick()
  const task = h.task()
  h.frontend.autoAck = false
  request(h, task.id, true)
  const question = h.frontend.sends.at(-1)
  h.runs.get(task.id).onEvent({ type: 'backend.permission.resolved', permission: { id: 'request-1', status: 'approved' } })
  question.resolve({ accepted: true })
  await tick()
  assert.deepEqual(h.presented, [])
})

test('native tasks and application-side permission/cancel controls do not require frontend function tools', async t => {
  const h = harness(t)
  assert.equal(h.frontend.sendFunctionOutput, undefined)
  h.delegate()
  await tick()
  const task = h.task()
  request(h, task.id, true)
  await until(() => h.presented.length === 1)
  assert.equal(h.permissions.length, 0, 'service acceptance is not user consent')
  const receipt = h.operations.submitPermission('request-1', 'task', identity)
  await receipt.completion
  assert.equal(h.permissions.length, 1)
  assert.equal(h.permissions[0][0], task.id)
  h.runs.get(task.id).onEvent({ type: 'backend.permission.resolved', permission: { id: 'request-1', status: 'approved' } })
  await h.operations.cancel(task.id, identity)
  await h.manager.wait(task.id)
  await until(() => h.frontend.sends.some(update => update.kind === 'result'))
  assert.deepEqual(h.cancellations, [task.id])
  assert.match(h.frontend.sends.at(-1).content, /已取消/u)
})

test('failed native request receipts are not retried implicitly or treated as user presentation', async t => {
  const h = harness(t)
  h.delegate()
  await tick()
  const task = h.task()
  h.frontend.autoAck = false
  request(h, task.id, true)
  h.frontend.sends.at(-1).reject(new Error('Acknowledgement timeout'))
  await tick()
  assert.deepEqual(h.presented, [])
  assert.equal(h.errors.length, 1)
  assert.equal(h.frontend.sends.filter(update => update.kind === 'input').length, 1)
  h.runtime.retryPermission('request-1')
  const retried = h.frontend.sends.at(-1)
  assert.equal(h.frontend.sends.filter(update => update.kind === 'input').length, 2)
  retried.resolve({ accepted: true })
  await until(() => h.presented.length === 1)
})

for (const permission of [true, false]) {
  test(`failed ${permission ? 'permission' : 'input'} notices and final results keep each concurrent task correlation`, async t => {
    const h = harness(t)
    const cases = ['a', 'b'].map(suffix => ({
      delegationId: `delegation-${suffix}`, eventId: `event-${suffix}`,
      objective: `Private objective ${suffix}`, requestId: `request-${suffix}`,
    }))
    for (const item of cases) h.delegate({ ...item, input: taskText(item.objective) })
    await until(() => h.runs.size === cases.length)
    for (const item of cases) {
      item.taskId = h.operations.list(identity).find(task => task.objective === item.objective).id
      const accepted = h.frontend.sends.find(update => update.delegationId === item.delegationId)
      assert.equal(accepted.taskId, item.taskId)
      assert.equal(accepted.providerSessionId, 'cloud-session')
    }
    await tick()
    h.frontend.autoAck = false
    for (const item of cases) {
      h.runs.get(item.taskId).onEvent(permission
        ? { type: 'backend.permission.requested', permission: {
          id: item.requestId, status: 'pending', summary: `Private permission ${item.delegationId}`,
        } }
        : { type: 'backend.input.requested', input: {
          id: item.requestId, status: 'pending', prompt: `Private question ${item.delegationId}`, mode: 'form',
          schema: { type: 'object', properties: { answer: { type: 'string' } } },
        } })
    }
    await until(() => h.frontend.sends.filter(update => update.kind === 'input').length === cases.length)
    const reject = async (item, kind) => {
      const update = h.frontend.sends.find(update => update.kind === kind && update.delegationId === item.delegationId)
      assert.equal(update.taskId, item.taskId)
      assert.equal(update.providerSessionId, 'cloud-session')
      const error = new Error(`Synthetic ${kind} delivery failure`)
      const before = h.errorReports.length
      update.reject(error)
      await until(() => h.errorReports.length > before)
      assert.deepEqual(h.errorReports.at(-1), { error, fields: {
        provider: 'test-live', connectionId: 'connection-1', providerSessionId: 'cloud-session',
        taskId: item.taskId, delegationId: item.delegationId, updateKind: kind,
        taskRequestId: kind === 'input' ? item.requestId : null,
        requestKind: kind === 'input' ? permission ? 'permission' : 'input' : null,
      } })
    }
    // Resolve callbacks out of task creation order to catch shared/last-task state.
    for (const item of [...cases].reverse()) await reject(item, 'input')
    assert.deepEqual(h.presented, [])
    for (const item of cases) {
      assert.equal(h.operations.get(item.taskId, identity)[permission ? 'authorization' : 'inputRequest'].status, 'pending')
    }
    h.frontend.autoAck = true
    for (const item of cases) h.runs.get(item.taskId).onEvent(permission
      ? { type: 'backend.permission.resolved', permission: { id: item.requestId, status: 'approved' } }
      : { type: 'backend.input.resolved', input: { id: item.requestId, status: 'accepted' } })
    await tick()
    h.frontend.autoAck = false
    for (const item of cases) h.runs.get(item.taskId).resolve({ content: `Private final result ${item.delegationId}`, continuation })
    await Promise.all(cases.map(item => h.manager.wait(item.taskId)))
    await until(() => h.frontend.sends.filter(update => update.kind === 'result').length === cases.length)
    for (const item of cases) await reject(item, 'result')
    assert.equal(h.errorReports.length, 4)
    assert.equal(h.recorded.length, 2, 'notification failures do not discard completed execution records')
    for (const item of cases) assert.equal(h.operations.get(item.taskId, identity).status, 'completed')
  })
}

test('disconnect preserves execution and terminal records without replaying an old delegation into a new connection', async t => {
  const h = harness(t)
  h.delegate()
  await tick()
  const oldTask = h.task()
  const oldFrontend = h.frontend
  h.runtime.detach()
  const next = h.replaceFrontend()
  assert.equal(h.runs.get(oldTask.id).signal.aborted, false)
  assert.deepEqual(h.cancellations, [])
  h.progress(oldTask.id, 'Finishing offline')
  h.runs.get(oldTask.id).resolve({ content: 'Offline result', continuation })
  await h.manager.wait(oldTask.id)
  await tick()
  assert.equal(oldFrontend.sends.length, 1)
  assert.deepEqual(next.sends, [])
  assert.deepEqual(h.conversation.list(identity).map(item => item.content), ['Offline result'])

  h.delegate()
  await tick()
  const tasks = h.operations.list(identity)
  assert.equal(tasks.length, 2, 'a new cloud connection scopes otherwise identical IDs independently')
  const newTask = tasks.find(task => task.id !== oldTask.id)
  assert.ok(h.runs.has(newTask.id))
  assert.equal(next.sends.length, 1)
  assert.match(next.sends[0].content, new RegExp(newTask.id, 'u'))
  assert.doesNotMatch(next.sends[0].content, /Offline result/u)
})

test('an acknowledgement arriving after detach cannot authorize a request in the replacement connection', async t => {
  const h = harness(t)
  h.delegate()
  await tick()
  h.frontend.autoAck = false
  request(h, h.task().id, true)
  const question = h.frontend.sends.at(-1)
  h.runtime.detach()
  const next = h.replaceFrontend()
  question.resolve({ accepted: true })
  await tick()
  assert.deepEqual(h.presented, [])
  assert.deepEqual(next.sends, [])
  assert.deepEqual(h.cancellations, [])
})

for (const availability of [{ configured: false }, { configured: true, known: true, ok: false }]) {
  test(`unavailable backend rejects delegation without creating work (${JSON.stringify(availability)})`, async t => {
    const h = harness(t, { availability })
    h.delegate()
    await tick()
    assert.equal(h.operations.list(identity).length, 0)
    assert.equal(h.runs.size, 0)
    assert.equal(h.frontend.sends.length, 1)
    assert.equal(h.frontend.sends[0].kind, 'result')
    assert.match(h.frontend.sends[0].content, /后台 Agent 未配置或当前不可用/u)
    assert.equal(h.frontend.sends[0].error.code, 'delegation_rejected')
  })
}

const image = (filename, data) => ({ type: 'file', mime: 'image/png', filename, url: `data:image/png;base64,${data}` })

test('explicitly referenced current and historical attachments reach the backend once; unrelated files are not enumerated', async t => {
  const h = harness(t)
  const [historical, unrelated] = h.assets.registerParts({ ...identity, turnId: 'old-turn', parts: [
    image('history.png', 'YQ=='), image('unrelated.png', 'Yg=='),
  ] })
  const current = h.assets.registerParts({ ...identity, turnId: 'turn-1', parts: [image('current.png', 'Yw==')] })
  h.delegate({ input: taskText('Build a local preview', frontendInputProjection([
    { type: 'text', text: 'Compare these images' }, historical, ...current,
  ])) })
  await tick()
  const parts = h.runs.get(h.task().id).input.inputParts
  assert.deepEqual(parts.map(inputPartRef).sort(), [inputPartRef(historical), inputPartRef(current[0])].sort())
  assert.equal(parts.some(part => inputPartRef(part) === inputPartRef(unrelated)), false)
  assert.equal(parts.length, 2)
  assert.ok(parts.every(part => part.url.startsWith('data:image/png;base64,')))
})

test('an explicit historical attachment reference never borrows a newer turn attachment', async t => {
  const h = harness(t)
  const [historical] = h.assets.registerParts({ ...identity, turnId: 'old-turn', parts: [image('history.png', 'YQ==')] })
  const [current] = h.assets.registerParts({ ...identity, turnId: h.turn.turnId, parts: [image('current.png', 'Yg==')] })
  assert.equal(inputPartRef(historical), 'input_1')
  assert.equal(inputPartRef(current), 'input_2')
  h.delegate({ input: taskText('Build a local preview', frontendInputProjection([
    { type: 'text', text: 'Describe the earlier image' }, historical,
  ])) })
  await tick()
  const parts = h.runs.get(h.task().id).input.inputParts
  assert.deepEqual(parts.map(inputPartRef), ['input_1'])
  assert.equal(parts[0].filename, 'history.png')
})

test('plain task prose containing an input identifier is not treated as an attachment reference', async t => {
  const h = harness(t)
  h.delegate({ input: taskText('创建变量 input_9') })
  await tick()
  assert.equal(h.operations.list(identity).length, 1)
  const input = h.runs.get(h.task().id).input
  assert.equal(input.instruction, '创建变量 input_9')
  assert.deepEqual(input.inputParts, [])
  assert.equal(h.frontend.sends[0].kind, 'progress')
})

test('delegations without explicit metadata never inherit unrelated current turn attachments', async t => {
  const h = harness(t)
  h.assets.registerParts({ ...identity, turnId: 'old-turn', parts: [image('history.png', 'YQ==')] })
  h.turn = { turnId: 'new-turn', turnGeneration: 2 }
  h.assets.registerParts({ ...identity, turnId: h.turn.turnId, parts: [image('current.png', 'Yg==')] })
  h.delegate({ input: taskText('Build a local preview without image inputs') })
  await tick()
  assert.deepEqual(h.runs.get(h.task().id).input.inputParts, [])
  assert.equal(h.task().turnId, 'new-turn')
})

for (const [name, metadata] of [
  ['invalid JSON', '[{"type":"file","id":]'],
  ['non-array metadata', '{"type":"file","id":"input_1"}'],
  ['file without an ID', '[{"type":"file","filename":"history.png"}]'],
  ['file with an invalid ID', '[{"type":"file","id":"../../private.png"}]'],
]) {
  test(`invalid attachment metadata fails closed before creating work (${name})`, async t => {
    const h = harness(t)
    h.assets.registerParts({ ...identity, turnId: h.turn.turnId, parts: [image('history.png', 'YQ==')] })
    h.delegate({ input: taskText('Build a local preview', `<input_parts>\n${metadata}\n</input_parts>`) })
    await tick()
    assert.equal(h.operations.list(identity).length, 0)
    assert.equal(h.runs.size, 0)
    assert.equal(h.frontend.sends[0].kind, 'result')
    assert.equal(h.frontend.sends[0].error.code, 'delegation_rejected')
    assert.match(h.frontend.sends[0].content, /附件/u)
  })
}

for (const foreign of [{ ownerId: 'someone-else', sessionId: identity.sessionId }, { ownerId: identity.ownerId, sessionId: 'other-session' }]) {
  test(`historical references cannot retrieve another conversation's attachments (${JSON.stringify(foreign)})`, async t => {
    const h = harness(t)
    const foreignParts = h.assets.registerParts({ ...foreign, parts: [image('private.png', 'cHJpdmF0ZQ==')] })
    h.delegate({ input: taskText('Describe the attachment', frontendInputProjection(foreignParts)) })
    await tick()
    assert.equal(h.operations.list(identity).length, 0)
    assert.equal(h.runs.size, 0)
    assert.equal(h.frontend.sends[0].kind, 'result')
    assert.match(h.frontend.sends[0].content, /引用的输入已经失效/u)
    assert.doesNotMatch(h.frontend.sends[0].content, /private.png|cHJpdmF0ZQ/u)
  })
}

test('ordinary providers, malformed delegations and a closed runtime never start native work', async t => {
  const h = harness(t)
  h.frontend.capabilities.nativeDelegation = false
  h.delegate()
  h.frontend.capabilities.nativeDelegation = true
  h.delegate({ eventId: '' })
  h.delegate({ delegationId: '' })
  h.frontend.ready = false
  h.delegate()
  h.frontend.ready = true
  h.runtime.close()
  h.delegate()
  await tick()
  assert.equal(h.runs.size, 0)
  assert.equal(h.operations.list(identity).length, 0)
  assert.deepEqual(h.frontend.sends, [])
})

test('typed input creates a silent task and returns results without a cloud delegation ID', async t => {
  const h = harness(t)
  const input = { parts: [{ type: 'text', text: 'Check disk capacity' }], context: h.turn }
  assert.equal(h.runtime.handleUserInput(input), true)
  assert.equal(h.runtime.handleUserInput(input), true)
  await tick()
  const task = h.task()
  assert.equal(h.runs.size, 1)
  assert.equal(h.operations.list(identity).length, 1)
  assert.equal(task.turnId, h.turn.turnId)
  assert.equal(task.objective, 'Check disk capacity')
  assert.equal(task.notificationPolicy, TaskNotificationPolicy.SILENT)
  assert.equal(h.runs.get(task.id).input.instruction, 'Check disk capacity')
  assert.equal(h.frontend.sends[0].delegationId, null)
  h.runs.get(task.id).resolve({ content: 'Disk capacity is 1 TB', continuation })
  await h.manager.wait(task.id)
  await tick()
  assert.equal(h.frontend.sends.at(-1).delegationId, null)
  assert.equal(h.frontend.sends.at(-1).kind, 'result')
  assert.match(h.frontend.sends.at(-1).content, /1 TB/u)
})

test('typed attachments use this turn registered refs and cannot overwrite the runtime identity', async t => {
  const h = harness(t)
  h.assets.registerParts({ ...identity, turnId: 'old', parts: [image('unrelated.png', 'YQ==')] })
  const parts = h.assets.registerParts({ ...identity, turnId: h.turn.turnId, parts: [
    { type: 'text', text: 'Describe this image' }, image('current.png', 'Yg=='),
  ] })
  assert.equal(h.runtime.handleUserInput({ parts, context: { ...h.turn, ownerId: 'forged', sessionId: 'other' } }), true)
  await tick()
  const task = h.task()
  assert.equal(task.ownerId, identity.ownerId)
  assert.equal(task.sessionId, identity.sessionId)
  const input = h.runs.get(task.id).input
  assert.deepEqual(input.inputParts.map(part => part.filename), ['current.png'])
  assert.match(input.instruction, /Describe this image/u)
  assert.match(input.instruction, /input_2/u)
})

test('typed attachment-only input requests clarification instead of inventing a task', async t => {
  const h = harness(t)
  const parts = h.assets.registerParts({ ...identity, parts: [image('photo.png', 'YQ==')] })
  assert.equal(h.runtime.handleUserInput({ parts, context: h.turn }), true)
  await tick()
  const input = h.runs.get(h.task().id).input
  assert.equal(input.objective, '用户提交的附件')
  assert.match(input.instruction, /尚未说明目的/u)
  assert.match(input.instruction, /不要自行决定执行操作/u)
})

for (const permission of [true, false]) {
  test(`new speech and typed requests cannot silently answer a pending ${permission ? 'permission' : 'input'} request`, async t => {
    const h = harness(t)
    h.delegate()
    await tick()
    const task = h.task()
    request(h, task.id, permission)
    assert.equal(h.delegate({ eventId: 'new-event', delegationId: 'new-delegation', input: taskText('Yes, proceed') }), false)
    assert.equal(h.runtime.handleUserInput({ parts: [{ type: 'text', text: 'Yes, proceed' }],
      context: { turnId: 'typed-confirmation', turnGeneration: 2 } }), false)
    await tick()
    assert.equal(h.operations.list(identity).length, 1)
    assert.equal(h.runs.size, 1)
    assert.equal(h.permissions.length, 0)
    assert.equal(h.inputs.length, 0)
    assert.match(h.frontend.sends.at(-1).content, /通过客户端/u)
    assert.equal(h.operations.get(task.id, identity)[permission ? 'authorization' : 'inputRequest'].status, 'pending')
  })
}

test('typed requests reject missing turn identity, unregistered attachments and unavailable backend', async t => {
  const h = harness(t, { availability: { configured: false } })
  assert.equal(h.runtime.handleUserInput({ parts: [{ type: 'text', text: 'Build' }] }), false)
  assert.equal(h.runtime.handleUserInput({ parts: [image('photo.png', 'YQ==')], context: h.turn }), false)
  assert.match(h.frontend.sends.at(-1).content, /尚未登记/u)
  assert.equal(h.runtime.handleUserInput({ parts: [{ type: 'text', text: 'Build' }],
    context: { turnId: 'another-turn' } }), false)
  await tick()
  assert.match(h.frontend.sends.at(-1).content, /后台 Agent 未配置/u)
  assert.equal(h.operations.list(identity).length, 0)
})
