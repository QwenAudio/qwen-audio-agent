import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { SessionJournalRegistry } from '../src/session/session-journal-registry.mjs'
import { ReminderScheduler } from '../src/task/reminder-scheduler.mjs'
import { TaskStore } from '../src/task/task-store.mjs'
import { TaskManager } from '../src/task/task-manager.mjs'

test('journal snapshot supersedes a stale compact task projection', () => {
  const manager = new TaskManager({ runner: async () => ({ content: 'ok' }) })
  const created = manager.create({ ownerId: 'owner', sessionId: 'voice', objective: 'work' })
  const snapshot = {
    id: created.id,
    status: 'completed',
    scope: 'user',
    kind: 'work',
    ownerId: 'owner',
    sessionId: 'voice',
    turnId: null,
    objective: 'work',
    createdAt: created.createdAt,
    startedAt: Date.now() - 900,
    completedAt: Date.now() - 100,
    elapsedMs: 800,
    result: 'ok',
    error: null,
    message: null,
    artifacts: [],
    activity: [],
    delegation: null,
    authorization: null,
    notificationStatus: 'none',
    notificationDeliveredAt: null,
    schedule: null,
    timeoutMs: null,
  }
  assert.equal(manager.restoreFromJournalSnapshots([snapshot]), 1)
  assert.equal(manager.get(created.id).status, 'completed')
})

test('an older journal lifetime cannot replace a reused task ID in the compact snapshot', () => {
  const manager = new TaskManager()
  const created = manager.createScheduled({
    ownerId: 'owner', sessionId: 'new-session', objective: 'new work',
    schedule: { at: Date.now() + 60_000 },
  })
  assert.equal(manager.restoreFromJournalSnapshots([{
    ...created, sessionId: 'old-session', createdAt: created.createdAt - 60_000,
    objective: 'old work', status: 'completed', journalSeq: 10_000,
  }]), 0)
  assert.equal(manager.get(created.id).objective, 'new work')
  assert.equal(manager.get(created.id).status, 'scheduled')
})

test('journal reconciliation preserves the recurring series anchor', () => {
  const manager = new TaskManager({
    store: { load: () => [], save: () => {} },
  })
  const firstAt = Date.parse('2026-03-07T07:30:00.000Z')
  const created = manager.createScheduled({
    objective: '每日提醒',
    ownerId: 'owner',
    sessionId: 'voice',
    turnId: 'turn-1',
    schedule: {
      at: Date.parse('2026-03-08T07:30:00.000Z'),
      recurrence: 'daily',
      timeZone: 'America/New_York',
    },
    recurrenceStartAt: firstAt,
  })

  assert.equal(manager.restoreFromJournalSnapshots([{ ...created }]), 1)
  assert.equal(manager.tasks.get(created.id).recurrenceStartAt, firstAt)
})

for (const restart of ['immediate', 'after TTL', 'after count pruning']) {
  test(`a missed cancellation event cannot revive scheduled work on restart (${restart})`, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'qwaudio-replay-'))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const filePath = join(directory, 'tasks.json')
    const terminalTtlMs = 86_400_000
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const at = Date.now() + terminalTtlMs + 60_000
    const first = new TaskManager({
      store: new TaskStore({ filePath }),
      maxTerminalTasksPerOwner: restart === 'after count pruning' ? 0 : 100,
    })
    const task = first.createScheduled({
      type: 'task', objective: 'private objective', ownerId: 'owner', sessionId: 'voice', schedule: { at },
    })
    const journal = new SessionJournalRegistry({ directory, maxQueuedOperations: 1 })
    const append = snapshot => journal.append({
      ownerId: task.ownerId, sessionId: task.sessionId,
      event: { type: 'qwaudio/task/event', payload: { task: snapshot } },
    })
    await append(task)
    // Occupy the only slot until the cancellation event has attempted to enqueue.
    const cancelled = await first.cancel(task.id)
    assert.equal(cancelled.status, 'cancelled')
    const pending = journal.enqueue(async () => {})
    assert.equal(await append(cancelled), null)
    await pending
    await journal.flush()
    assert.equal(journal.taskSnapshotsSync()[0].status, 'scheduled')
    if (restart === 'after TTL') t.mock.timers.tick(terminalTtlMs + 1)

    const runner = t.mock.fn(async () => ({ content: 'unexpected' }))
    for (let attempt = 0; attempt < 2; attempt++) {
      const store = new TaskStore({ filePath })
      const sessionJournal = new SessionJournalRegistry({ directory })
      const restored = new TaskManager({ store, sessionJournal, terminalTtlMs })
      restored.configureScheduledTaskRunner(runner)
      const scheduler = new ReminderScheduler({ taskManager: restored })
      scheduler.fire(at)
      scheduler.close()
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(runner.mock.callCount(), 0)
      if (restart === 'immediate') assert.equal(restored.get(task.id).status, 'cancelled')
      else {
        const saved = readFileSync(filePath, 'utf8')
        assert.deepEqual(JSON.parse(saved).tasks, [])
        assert.doesNotMatch(saved, /"private objective"|"owner"|"voice"/)
      }
      restored.persistDeferred()
      await store.flush()
    }
  })
}

test('a cancelled reminder ignores stale running state but allows short ID reuse', async () => {
  const manager = new TaskManager()
  const task = manager.createScheduled({
    objective: 'old', ownerId: 'owner', sessionId: 'voice', schedule: { at: Date.now() + 60_000 },
  })
  await manager.cancel(task.id)
  assert.equal(manager.restoreFromJournalSnapshots([{ ...task, status: 'running' }]), 0)
  manager.configureRetention({ maxTerminalTasksPerOwner: 0 })
  assert.equal(manager.restoreFromJournalSnapshots([task]), 0)
  manager.configureRetention({ maxTerminalTasksPerOwner: 100 })
  const newer = { ...task, createdAt: task.createdAt + 1, objective: 'new' }
  assert.equal(manager.restoreFromJournalSnapshots([newer]), 1)
  assert.equal(manager.get(task.id).objective, 'new')
  assert.equal(manager.restoreFromJournalSnapshots([{ ...newer, status: 'completed' }]), 1)
  assert.equal(manager.get(task.id).status, 'completed')
})

test('a journal-only reminder can still be delivered after restart', async () => {
  const scheduled = new TaskManager().createScheduled({
    objective: 'still due', ownerId: 'owner', sessionId: 'voice', schedule: { at: Date.now() - 1 },
  })
  const manager = new TaskManager({ sessionJournal: { taskSnapshotsSync: () => [scheduled] } })
  const scheduler = new ReminderScheduler({ taskManager: manager })
  scheduler.fire()
  scheduler.close()
  const result = await manager.wait(scheduled.id)
  assert.equal(result.status, 'completed')
  assert.equal(result.result, 'still due')
})
