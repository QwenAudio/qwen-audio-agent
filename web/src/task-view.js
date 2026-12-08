import { t } from './i18n.js'
import { taskHasArtifacts } from './task-artifacts.js'

export function phaseForTask(task) {
  if (task.status === 'scheduled') return 'scheduled'
  if (task.status === 'completed') {
    return ['pending', 'delivering'].includes(task.notificationStatus)
      ? 'responding'
      : 'completed'
  }
  if (task.status === 'failed') return 'failed'
  if (task.status === 'cancelled') return 'cancelled'
  if (task.status === 'queued') return 'queued'
  if (task.status === 'delegated') return 'delegated'
  if (task.status === 'finalizing') return 'finalizing'
  if (task.status === 'cancelling') return 'cancelling'
  if (['working', 'auth_required', 'active'].includes(task.workState)) {
    return 'running'
  }
  return 'running'
}

export function taskIsActive(task) {
  return ['submitted', 'working', 'auth_required', 'input_required', 'active']
    .includes(task?.workState)
}

export function taskNeedsPresentation(task) {
  if (taskHasArtifacts(task)) return true
  if (taskIsActive(task)) return true
  return (
    ['completed', 'failed'].includes(task?.status)
    && ['pending', 'delivering'].includes(task?.notificationStatus)
  )
}

export function removeDeliveredTask(tasks, taskId) {
  return tasks.flatMap(task => {
    if (task.id !== taskId) return [task]
    if (!taskHasArtifacts(task)) return []
    // Playback completion settles presentation, not backend execution.
    return [task.phase === 'responding' ? { ...task, phase: 'completed' } : task]
  })
}

export function taskDeliverySettled(task) {
  return (
    !taskHasArtifacts(task)
    && ['completed', 'failed'].includes(task?.status)
    && task?.notificationStatus === 'delivered'
  )
}

// A completed status card need not wait for a local speech receipt when no
// local notification was scheduled (e.g. native Live delegation). This is only
// presentation policy, not evidence that the result was spoken or heard.
export function taskCanAutoDismiss(task) {
  return (task?.status ?? task?.phase) === 'completed'
    && task.notificationStatus === 'none'
    && !taskHasArtifacts(task)
}

export function removeAutoDismissedTask(tasks, completed) {
  return tasks.filter(task => (
    task.id !== completed.id
    || !taskCanAutoDismiss(task)
    || (task.revision || 0) !== (completed.revision || 0)
    || (task.completedAt ?? null) !== (completed.completedAt ?? null)
  ))
}

export function removeTaskInPhase(tasks, taskId, phase) {
  return tasks.filter(task => (
    task.id !== taskId || task.phase !== phase
  ))
}

export function taskLabel(task) {
  if (task.phase === 'cancelling') return t('正在取消')
  if (task.authorization?.status === 'pending') return t('等待你的确认')
  if (task.inputRequest?.status === 'pending' || task.workState === 'input_required') return t('等待你的回答')
  if (task.phase === 'scheduled') return t('已安排')
  if (task.phase === 'failed') return t('处理失败')
  if (task.phase === 'cancelled') return t('已取消')
  if (task.phase === 'disconnected') return t('连接已中断')
  if (task.phase === 'queued') return t('排队中')
  if (task.phase === 'delegated') return t('进行中')
  if (task.phase === 'finalizing') return t('正在整理结果')
  if (task.phase === 'completed') return t('处理完成')
  if (task.phase === 'responding') return t('正在回复')
  return t('进行中')
}

function latestVisibleActivity(activity = []) {
  const visible = activity.filter(item => (
    item
    && item.tool !== 'invalid'
  ))
  const activeTool = visible.findLast(item => (
    item.kind === 'tool'
    && !['completed', 'failed'].includes(item.status)
  ))
  if (activeTool) return activeTool
  const activePlan = visible.findLast(
    item => item.kind === 'plan' && item.status === 'running',
  )
  if (activePlan) return activePlan
  return visible.findLast(item => item.kind === 'tool')
    || visible.findLast(item => item.kind === 'plan')
    || null
}

export function taskDetail(task) {
  if (task.cancelError) return task.cancelError
  if (task.phase === 'cancelling') return t('正在等待后台确认停止')
  if (task.authorization?.status === 'pending') {
    return task.authorization.summary || t('后台正在请求执行权限')
  }
  if (task.inputRequest?.status === 'pending') {
    const fields = Object.values(task.inputRequest.schema?.properties || {})
      .map(field => field?.title || field?.description).filter(Boolean)
    return fields.join('；') || task.inputRequest.prompt || t('后台需要补充信息')
  }
  if (task.phase === 'scheduled') return taskScheduleDetail(task)
  if (task.error) return task.error
  if (task.phase === 'cancelled') return t('这项工作已停止')
  if (task.phase === 'queued') return task.objective
  if (task.phase === 'finalizing') return t('项目结果已返回，协调 Agent 正在整理')
  if (task.phase === 'responding') return t('结果已经返回，正在准备语音回复')
  if (task.phase === 'completed') return task.result || t('结果已经发送')
  if (task.phase === 'disconnected') return t('正在等待与后台重新连接')
  const message = String(task.message || '').trim()
  if (message) return message.slice(0, 300)

  const activity = latestVisibleActivity(task.activity)
  if (!activity) return task.phase === 'delegated'
    ? t('进行中')
    : task.objective || t('正在执行任务')
  if (activity.kind === 'plan') {
    const count = activity.total > 0
      ? `${activity.completed}/${activity.total}`
      : ''
    return [count, activity.detail].filter(Boolean).join(' · ')
      || t('正在执行任务')
  }
  if (activity.kind === 'tool') {
    if (activity.label) return activity.label
    if (activity.category === 'image') return t('正在生成图片')
    if (activity.category === 'search') return t('正在查询相关信息')
    if (activity.category === 'read') return t('正在读取相关内容')
    if (activity.category === 'write') return t('正在修改内容')
    const hint = `${activity.tool || ''} ${activity.detail || ''}`.toLowerCase()
    if (/image|图片|图像/.test(hint)) return t('正在生成图片')
    if (/search|web|fetch|搜索|查询/.test(hint)) return t('正在查询相关信息')
    if (/read|glob|grep|list|读取|查找/.test(hint)) return t('正在读取相关内容')
    return activity.status === 'completed'
      ? t('一个处理步骤已完成，正在继续')
      : t('正在执行任务')
  }
  return task.objective
}

const RECURRENCE_LABELS = Object.freeze({
  once: '一次',
  daily: '每天',
  weekly: '每周',
  weekdays: '工作日',
})

function scheduledTime(task) {
  const at = Number(task.schedule?.at)
  if (!Number.isFinite(at)) return t('时间待定')
  const options = {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }
  const timeZone = String(task.schedule?.timeZone || '').trim()
  if (timeZone) options.timeZone = timeZone
  try {
    return new Intl.DateTimeFormat(undefined, options).format(new Date(at))
  } catch {
    delete options.timeZone
    return new Intl.DateTimeFormat(undefined, options).format(new Date(at))
  }
}

export function taskScheduleDetail(task) {
  const recurrence = String(task.schedule?.recurrence || 'once')
  const recurrenceLabel = RECURRENCE_LABELS[recurrence]
    ? t(RECURRENCE_LABELS[recurrence])
    : recurrence
  return [
    t('下次触发：{time}', { time: scheduledTime(task) }),
    recurrenceLabel,
  ].filter(Boolean).join(' · ')
}

export function taskView(task, previous = {}) {
  return {
    ...previous,
    id: task.id,
    ...(
      task.kind !== undefined || previous.kind !== undefined
        ? { kind: task.kind !== undefined ? task.kind : previous.kind }
        : {}
    ),
    ...(
      Object.hasOwn(task, 'seriesId') || Object.hasOwn(previous, 'seriesId')
        ? {
            seriesId: Object.hasOwn(task, 'seriesId')
              ? task.seriesId
              : previous.seriesId,
          }
        : {}
    ),
    objective: task.objective,
    ...(
      task.createdAt !== undefined || previous.createdAt !== undefined
        ? {
            createdAt: task.createdAt !== undefined
              ? task.createdAt
              : previous.createdAt,
          }
        : {}
    ),
    ...(
      task.startedAt !== undefined || previous.startedAt !== undefined
        ? {
            startedAt: task.startedAt !== undefined
              ? task.startedAt
              : previous.startedAt,
          }
        : {}
    ),
    elapsedMs: task.elapsedMs || 0,
    phase: phaseForTask(task),
    ...Object.fromEntries(['revision', 'completedAt', 'notificationStatus', 'workState', 'inputRequest']
      .filter(key => Object.hasOwn(task, key) || Object.hasOwn(previous, key))
      .map(key => [key, Object.hasOwn(task, key) ? task[key] : previous[key]])),
    turnId: task.turnId,
    ...(
      Object.hasOwn(task, 'schedule') || Object.hasOwn(previous, 'schedule')
        ? {
            schedule: Object.hasOwn(task, 'schedule')
              ? task.schedule
              : previous.schedule,
          }
        : {}
    ),
    result: Object.hasOwn(task, 'result')
      ? task.result
      : previous.result,
    ...(
      Object.hasOwn(task, 'artifacts') || Object.hasOwn(previous, 'artifacts')
        ? {
            artifacts: Object.hasOwn(task, 'artifacts')
              ? task.artifacts
              : previous.artifacts,
          }
        : {}
    ),
    ...(
      Object.hasOwn(task, 'message') || Object.hasOwn(previous, 'message')
        ? {
            message: Object.hasOwn(task, 'message')
              ? task.message
              : previous.message,
          }
        : {}
    ),
    ...(
      Object.hasOwn(task, 'activity') || Object.hasOwn(previous, 'activity')
        ? { activity: task.activity || previous.activity || [] }
        : {}
    ),
    ...(
      Object.hasOwn(task, 'delegation')
      || Object.hasOwn(previous, 'delegation')
        ? {
            delegation: Object.hasOwn(task, 'delegation')
              ? task.delegation
              : previous.delegation,
          }
        : {}
    ),
    error: task.error,
    ...(
      Object.hasOwn(task, 'authorization')
      || Object.hasOwn(previous, 'authorization')
        ? {
            authorization: Object.hasOwn(task, 'authorization')
              ? task.authorization
              : previous.authorization,
          }
        : {}
    ),
  }
}
