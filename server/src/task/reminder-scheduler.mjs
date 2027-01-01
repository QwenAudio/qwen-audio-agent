import { TaskDomainEvent } from './task-events.mjs'
import { TaskStatus, transitionTask } from './task-state.mjs'
import { nextOccurrenceAt, normalizeRecurrence } from './recurrence.mjs'

const MAX_TIMEOUT_MS = 2_147_483_647

function finiteTimestamp(value) {
  if (value === null || value === undefined || value === '') return null
  const timestamp = Number(value)
  return Number.isFinite(timestamp) ? timestamp : null
}

/**
 * ReminderScheduler — setTimeout-driven scheduler for scheduled tasks.
 *
 * Does not poll. Uses a single setTimeout for the next due task, re-arming
 * after each fire. On restart, overdue tasks are staggered (not replayed
 * simultaneously) to avoid swamping the backend agent.
 *
 * Borrowed from OpenClaw's automation system:
 *   - Overdue rescheduling on restart (stagger instead of replay)
 *   - Per-run wall-clock budget (handled in TaskManager.start)
 *   - Cleanup window before force-fail (handled in TaskManager.start)
 */

export class ReminderScheduler {
  constructor({
    taskManager,
    staggerMs = 30_000,
    logger = null,
  } = {}) {
    this.taskManager = taskManager
    this.staggerMs = staggerMs
    this.logger = logger
    this.timer = null
    this.overdueTimers = new Set()
    this.closed = false

    // Re-arm whenever a new scheduled task is created or cancelled.
    this.unsubscribe = this.taskManager.subscribe(event => {
      if (
        event.type === TaskDomainEvent.SCHEDULED
        || event.type === TaskDomainEvent.CANCELLED
      ) {
        this.reschedule()
      }
    })
  }

  start() {
    if (this.closed) return
    this.restoreOverdue()
    this.reschedule()
  }

  close() {
    this.closed = true
    clearTimeout(this.timer)
    this.timer = null
    for (const timer of this.overdueTimers) clearTimeout(timer)
    this.overdueTimers.clear()
    this.unsubscribe?.()
    this.unsubscribe = null
  }

  /**
   * On restart, overdue tasks are staggered — each fired after an increasing
   * delay rather than all at once. This keeps model/tool bootstrap work out of
   * a single burst and avoids overwhelming the backend agent.
   */
  restoreOverdue() {
    if (this.closed || this.overdueTimers.size) return
    const now = Date.now()
    const overdue = [...this.taskManager.tasks.values()]
      .filter(t => t.status === 'scheduled' && t.schedule?.at <= now)
      .sort((a, b) => (a.schedule?.at || 0) - (b.schedule?.at || 0))

    if (!overdue.length) return
    this.logger?.info?.('reminder.restore_overdue', {
      count: overdue.length,
      staggerMs: this.staggerMs,
    })

    overdue.forEach((task, index) => {
      const delay = index * this.staggerMs
      const timer = setTimeout(() => {
        this.overdueTimers.delete(timer)
        if (this.closed) return
        if (!this.fireTask(task)) return
        this.taskManager.persistDeferred()
        this.taskManager.drain()
      }, delay)
      this.overdueTimers.add(timer)
      timer.unref?.()
    })
  }

  fireTask(task, now = Date.now()) {
    if (task.status !== 'scheduled') return false
    transitionTask(task, TaskStatus.QUEUED)
    const recurrence = normalizeRecurrence(task.schedule?.recurrence)
    const recurrenceStartAt = finiteTimestamp(task.recurrenceStartAt)
    const nextAt = nextOccurrenceAt(
      Number.isFinite(recurrenceStartAt)
        ? recurrenceStartAt
        : task.schedule?.at,
      recurrence,
      {
        now,
        timeZone: task.schedule?.timeZone,
      },
    )
    if (nextAt && !this.hasLaterOccurrence(task)) this.scheduleNext(task, nextAt, recurrence)
    this.taskManager.emit(TaskDomainEvent.SCHEDULED_FIRED, task)
    return true
  }

  // A queued/running reminder can be replayed after its successor has
  // already been persisted. Only the last occurrence extends the series,
  // even when several dates are overdue or the successor was cancelled.
  hasLaterOccurrence(task) {
    if (!task.seriesId) return false
    for (const other of this.taskManager.tasks.values()) {
      if (other.ownerId === task.ownerId && other.sessionId === task.sessionId
        && other.seriesId === task.seriesId && other.schedule?.at > task.schedule.at) return true
    }
    return false
  }

  scheduleNext(task, at, recurrence) {
    const runner = typeof task.runner === 'function'
      ? task.runner
      : task.kind === 'scheduled_task'
        ? this.taskManager.scheduledTaskRunner
        : null
    const next = this.taskManager.createScheduled({
      objective: task.objective,
      ownerId: task.ownerId,
      sessionId: task.sessionId,
      turnId: task.turnId,
      schedule: {
        at,
        recurrence,
        timeZone: task.schedule?.timeZone,
      },
      type: task.kind === 'scheduled_task' ? 'task' : 'reminder',
      timeoutMs: task.timeoutMs,
      runner,
      seriesId: task.seriesId,
      recurrenceStartAt: finiteTimestamp(task.recurrenceStartAt)
        ?? task.schedule?.at,
    })
    this.logger?.debug?.('reminder.rescheduled', {
      taskId: task.id,
      nextTaskId: next.id,
      recurrence,
      executeAt: new Date(at).toISOString(),
    })
    return next
  }

  /**
   * Register a single setTimeout for the next due scheduled task.
   * Called after every create, fire, or cancel.
   */
  reschedule() {
    if (this.closed) return
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const now = Date.now()
    const next = [...this.taskManager.tasks.values()]
      .filter(t => t.status === 'scheduled' && t.schedule?.at > now)
      .map(t => t.schedule.at)
      .sort((a, b) => a - b)[0]
    if (!next) return
    // Longer delays overflow Node's timer range and become 1 ms. Wake at the
    // supported limit, then fire() rechecks the due time and arms the remainder.
    const delay = Math.min(next - now, MAX_TIMEOUT_MS)
    this.timer = setTimeout(() => this.fire(), delay)
    this.timer.unref?.()
  }

  /**
   * Fire all due scheduled tasks: status scheduled → queued, then drain.
   */
  fire(now = Date.now()) {
    if (this.closed) return
    let fired = 0
    for (const task of this.taskManager.tasks.values()) {
      if (task.status === 'scheduled' && task.schedule?.at <= now) {
        fired += this.fireTask(task, now) ? 1 : 0
      }
    }
    if (fired) {
      this.taskManager.persistDeferred()
      this.taskManager.drain()
    }
    this.reschedule()
  }
}
