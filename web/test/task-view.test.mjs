import assert from 'node:assert/strict'
import test from 'node:test'

import { setRuntimeLanguage } from '../src/i18n.js'
setRuntimeLanguage('zh-CN')
import {
  phaseForTask,
  removeAutoDismissedTask,
  removeDeliveredTask,
  removeTaskInPhase,
  taskDeliverySettled,
  taskCanAutoDismiss,
  taskDetail,
  taskIsActive,
  taskNeedsPresentation,
  taskScheduleDetail,
  taskLabel,
  taskView,
} from '../src/task-view.js'

test('presents every active coordinator request as one frontend processing phase', () => {
  assert.equal(phaseForTask({
    status: 'queued',
    workState: 'submitted',
  }), 'queued')
  assert.equal(phaseForTask({
    status: 'running',
    workState: 'working',
  }), 'running')
  assert.equal(phaseForTask({
    status: 'scheduled',
    workState: 'submitted',
  }), 'scheduled')
  assert.equal(taskLabel({ phase: 'queued' }), '排队中')
  assert.equal(taskLabel({ phase: 'running' }), '进行中')
  assert.equal(taskLabel({ phase: 'scheduled' }), '已安排')
  assert.equal(taskLabel({ phase: 'delegated' }), '进行中')
  assert.equal(taskLabel({ phase: 'finalizing' }), '正在整理结果')
  assert.equal(taskLabel({ phase: 'cancelling' }), '正在取消')
  assert.equal(phaseForTask({
    status: 'finalizing',
    workState: 'working',
  }), 'finalizing')
  assert.equal(phaseForTask({
    status: 'cancelling',
    workState: 'working',
  }), 'cancelling')
  assert.equal(phaseForTask({
    status: 'delegated',
    workState: 'working',
  }), 'delegated')
  assert.equal(taskDetail({
    phase: 'delegated',
    delegation: { title: '已有项目' },
  }), '进行中')
  assert.equal(taskDetail({
    phase: 'delegated',
    objective: '开发游戏',
    activity: [{
      kind: 'tool',
      status: 'running',
      category: 'write',
    }],
  }), '正在修改内容')
  assert.equal(phaseForTask({
    status: 'cancelled',
  }), 'cancelled')
  assert.equal(taskLabel({ phase: 'cancelled' }), '已取消')
  assert.equal(taskDetail({ phase: 'cancelled' }), '这项工作已停止')
  assert.match(taskScheduleDetail({
    phase: 'scheduled',
    schedule: {
      at: Date.parse('2026-09-06T14:30:00.000Z'),
      recurrence: 'daily',
    },
  }), /下次触发：.* · 每天/u)
  assert.equal(taskIsActive({ workState: 'submitted' }), true)
  assert.equal(taskIsActive({ workState: 'working' }), true)
  assert.equal(taskIsActive({ workState: 'auth_required' }), true)
  assert.equal(taskIsActive({ workState: 'completed' }), false)
})

test('pending questions survive snapshots and partial updates without appearing to execute', () => {
  const request = { id: 'input-1', status: 'pending', mode: 'form', prompt: 'Answer Questions',
    schema: { type: 'object', properties: { q0: { title: '查看范围' } } } }
  const waiting = { id: 'task-1', status: 'running', workState: 'input_required', inputRequest: request }
  const view = taskView(waiting)
  assert.equal(taskIsActive(waiting), true)
  assert.equal(taskNeedsPresentation(waiting), true)
  assert.equal(taskLabel(view), '等待你的回答')
  assert.equal(taskDetail(view), '查看范围')
  const updated = taskView({ id: waiting.id, status: 'running', message: '一个处理步骤已完成' }, view)
  assert.deepEqual(updated.inputRequest, request)
  assert.equal(taskLabel(updated), '等待你的回答')
  assert.equal(taskLabel({ ...updated, phase: 'cancelling' }), '正在取消')
  const resumed = taskView({ id: waiting.id, status: 'running', workState: 'working', inputRequest: null }, updated)
  assert.equal(taskLabel(resumed), '进行中')
  assert.equal(resumed.inputRequest, null)
})

test('separates backend completion from realtime result delivery', () => {
  assert.equal(phaseForTask({
    status: 'completed',
    notificationStatus: 'pending',
  }), 'responding')
  assert.equal(phaseForTask({
    status: 'completed',
    notificationStatus: 'delivering',
  }), 'responding')
  assert.equal(phaseForTask({
    status: 'completed',
    notificationStatus: 'delivered',
  }), 'completed')
})

test('a late delivery receipt cannot resurrect a removed task card', () => {
  const active = [
    { id: 'other', phase: 'running' },
    { id: 'delivered', phase: 'responding' },
  ]
  assert.deepEqual(removeDeliveredTask(active, 'delivered'), [
    { id: 'other', phase: 'running' },
  ])
  assert.deepEqual(removeDeliveredTask([], 'delivered'), [])
})

test('keeps completed artifact cards available after voice delivery', () => {
  const artifactTask = {
    id: 'presentation',
    phase: 'responding',
    artifacts: [{
      artifactId: 'deck',
      parts: [{
        url: 'https://example.com/deck.pptx',
        mediaType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      }],
    }],
  }
  assert.deepEqual(removeDeliveredTask([artifactTask], 'presentation'), [{
    ...artifactTask,
    phase: 'completed',
  }])
  assert.equal(taskDeliverySettled({
    ...artifactTask,
    status: 'completed',
    notificationStatus: 'delivered',
  }), false)
  assert.equal(taskNeedsPresentation({
    ...artifactTask,
    status: 'completed',
    notificationStatus: 'delivered',
  }), true)
})

test('delivery preserves failed artifact cards and their state after reconnect', () => {
  const failed = {
    id: 'partial-result',
    status: 'failed',
    notificationStatus: 'pending',
    error: 'Backend stopped after producing a preview',
    artifacts: [{
      artifactId: 'preview',
      parts: [{ raw: 'aGVsbG8=', mediaType: 'image/png' }],
    }],
  }
  const card = taskView(failed)
  const [delivered] = removeDeliveredTask([card], failed.id)
  assert.equal(delivered.phase, 'failed')
  assert.equal(taskLabel(delivered), '处理失败')
  assert.equal(taskDetail(delivered), failed.error)
  assert.deepEqual(delivered.artifacts, failed.artifacts)
  assert.deepEqual(removeDeliveredTask([delivered], failed.id), [delivered])

  const recovered = { ...failed, notificationStatus: 'delivered' }
  assert.equal(taskNeedsPresentation(recovered), true)
  assert.equal(taskDeliverySettled(recovered), false)
  assert.equal(taskView(recovered, delivered).phase, 'failed')
})

test('delivery does not overwrite non-responding artifact card phases', () => {
  for (const phase of ['running', 'cancelled', 'completed']) {
    const card = {
      id: 'artifact-task',
      phase,
      artifacts: [{ artifactId: 'output', parts: [{ text: 'Partial output' }] }],
    }
    assert.deepEqual(removeDeliveredTask([card], card.id), [card])
  }
})

test('reconnect reconciliation recognizes terminal tasks already delivered', () => {
  assert.equal(taskDeliverySettled({
    status: 'completed',
    notificationStatus: 'delivered',
  }), true)
  assert.equal(taskDeliverySettled({
    status: 'completed',
    notificationStatus: 'delivering',
  }), false)
  assert.equal(taskDeliverySettled({
    status: 'running',
    notificationStatus: 'delivered',
  }), false)
  assert.equal(taskNeedsPresentation({
    status: 'running',
    workState: 'working',
  }), true)
  assert.equal(taskNeedsPresentation({
    status: 'completed',
    notificationStatus: 'pending',
  }), true)
  assert.equal(taskNeedsPresentation({
    status: 'failed',
    notificationStatus: 'delivering',
  }), true)
  assert.equal(taskNeedsPresentation({
    status: 'completed',
    notificationStatus: 'delivered',
  }), false)
})

test('removes a transient task only while it remains in the expected phase', () => {
  const tasks = [
    { id: 'cancelled', phase: 'cancelled' },
    { id: 'reused', phase: 'running' },
  ]
  assert.deepEqual(removeTaskInPhase(tasks, 'cancelled', 'cancelled'), [
    { id: 'reused', phase: 'running' },
  ])
  assert.deepEqual(removeTaskInPhase(tasks, 'reused', 'cancelled'), tasks)
})

test('completed cards without local notifications settle independently of delivery receipts', () => {
  const completed = { id: 'native', status: 'completed', notificationStatus: 'none',
    revision: 1, completedAt: 1000 }
  const card = taskView(completed)
  assert.equal(taskCanAutoDismiss(completed), true)
  assert.equal(taskCanAutoDismiss(card), true)
  assert.equal(taskDeliverySettled(completed), false, 'presentation does not imply speech delivery')
  assert.equal(taskNeedsPresentation(completed), false, 'do not restore a transient completed card')
  assert.deepEqual(removeAutoDismissedTask([card], completed), [])
  assert.equal(completed.notificationStatus, 'none')
  assert.equal(card.notificationStatus, 'none')
  for (const status of ['running', 'queued', 'failed', 'cancelled', 'finalizing', 'cancelling']) {
    assert.equal(taskCanAutoDismiss({ ...completed, status }), false, status)
  }
  for (const notificationStatus of ['pending', 'delivering', 'delivered', undefined]) {
    assert.equal(taskCanAutoDismiss({ ...completed, notificationStatus }), false, String(notificationStatus))
  }
})

test('auto dismissal retains artifacts, resumed work, newer results and unrelated cards', () => {
  const completed = { id: 'native', status: 'completed', notificationStatus: 'none',
    revision: 1, completedAt: 1000 }
  const card = taskView(completed)
  const artifact = { artifactId: 'image', parts: [{ raw: 'aGVsbG8=', mediaType: 'image/png' }] }
  for (const task of [
    taskView({ ...completed, artifacts: [artifact] }),
    taskView({ ...completed, status: 'running', completedAt: null }),
    taskView({ ...completed, revision: 2 }),
    taskView({ ...completed, completedAt: 2000 }),
    taskView({ ...completed, notificationStatus: 'pending' }),
    taskView({ ...completed, notificationStatus: 'delivering' }),
    taskView({ ...completed, status: 'failed' }),
    taskView({ ...completed, id: 'another' }),
  ]) {
    assert.deepEqual(removeAutoDismissedTask([task], completed), [task])
  }
  const withArtifact = { ...completed, artifacts: [artifact] }
  assert.equal(taskCanAutoDismiss(withArtifact), false)
  assert.equal(taskNeedsPresentation(withArtifact), true, 'artifact cards survive reconnection')
  assert.deepEqual(removeAutoDismissedTask([{ ...card, artifacts: [artifact] }], completed), [{ ...card, artifacts: [artifact] }])
  assert.deepEqual(removeAutoDismissedTask([], completed), [], 'late timers cannot recreate removed cards')
})

test('task views preserve completion identity on partial events and replace it on resume', () => {
  const completed = taskView({ id: 'native', status: 'completed', notificationStatus: 'none',
    revision: 1, completedAt: 1000 })
  const partial = taskView({ id: 'native', status: 'completed', message: 'result detail' }, completed)
  assert.equal(partial.revision, 1)
  assert.equal(partial.completedAt, 1000)
  assert.equal(partial.notificationStatus, 'none')
  const resumed = taskView({ id: 'native', status: 'running', revision: 2,
    completedAt: null, notificationStatus: 'none' }, partial)
  assert.equal(resumed.revision, 2)
  assert.equal(resumed.completedAt, null)
  assert.equal(taskCanAutoDismiss(resumed), false)
})

test('shows stable user-facing progress instead of raw backend commands', () => {
  assert.equal(taskDetail({
    phase: 'running',
    objective: '画一只小狗',
    activity: [{
      kind: 'tool',
      tool: 'bash',
      status: 'running',
      category: 'image',
      detail: '',
    }],
  }), '正在生成图片')
  assert.equal(taskDetail({
    phase: 'responding',
    result: '小狗图片已经生成',
  }), '结果已经返回，正在准备语音回复')
  assert.equal(taskDetail({
    phase: 'completed',
    result: '小狗图片已经生成',
  }), '小狗图片已经生成')
})

test('shows ACP plan progress without exposing protocol details', () => {
  assert.equal(taskDetail({
    phase: 'running',
    objective: 'Build a game',
    activity: [{
      id: 'acp-plan',
      kind: 'plan',
      status: 'running',
      detail: 'Implement gameplay',
      completed: 1,
      total: 3,
    }],
  }), '1/3 · Implement gameplay')
})

test('shows protocol Agent messages ahead of tool activity', () => {
  assert.equal(taskDetail({
    phase: 'running',
    message: '已经读完资料，正在整理关键结论。',
    activity: [{
      kind: 'tool',
      status: 'running',
      category: 'read',
    }],
  }), '已经读完资料，正在整理关键结论。')

  const updated = taskView({
    id: 'task-message',
    status: 'running',
    objective: '整理资料',
    message: '正在核对来源',
  })
  assert.equal(updated.message, '正在核对来源')
})

test('keeps backend-internal thinking, mode, and session state out of cards', () => {
  assert.equal(taskDetail({
    phase: 'running',
    objective: '开发一个贪吃蛇游戏',
    activity: [{ kind: 'thinking', status: 'running' }],
  }), '开发一个贪吃蛇游戏')
  assert.equal(taskDetail({
    phase: 'running',
    activity: [{ kind: 'thinking', status: 'running' }],
  }), '正在执行任务')
  assert.equal(taskDetail({
    phase: 'running',
    activity: [{ kind: 'mode', status: 'updated', mode: 'plan' }],
  }), '正在执行任务')
  assert.equal(taskDetail({
    phase: 'running',
    objective: '构建演示',
    activity: [{
      kind: 'session',
      status: 'updated',
      title: 'Build the demo',
    }],
  }), '构建演示')
})

test('prefers the active ACP step over later text and completed tools', () => {
  assert.equal(taskDetail({
    phase: 'running',
    objective: 'Build a game',
    activity: [
      { kind: 'tool', status: 'completed', label: 'Inspect project' },
      { kind: 'tool', status: 'pending', label: 'Implement gameplay' },
      { kind: 'text', status: 'running' },
    ],
  }), 'Implement gameplay')
})

test('reconciles a disconnected card with its real terminal state', () => {
  assert.deepEqual(taskView({
    id: 'job-1',
    objective: '查天气',
    elapsedMs: 1200,
    status: 'completed',
    notificationStatus: 'delivered',
    turnId: 'voice-100-1',
    result: '晴天',
    error: null,
  }, {
    id: 'job-1',
    phase: 'disconnected',
  }), {
    id: 'job-1',
    objective: '查天气',
    elapsedMs: 1200,
    phase: 'completed',
    notificationStatus: 'delivered',
    turnId: 'voice-100-1',
    result: '晴天',
    error: null,
  })
})

test('does not expose backend session routing in the frontend task view', () => {
  const backendRef = {
    provider: 'opencode',
    sessionId: 'ses_visible',
    url: 'http://127.0.0.1:4096/project/session/ses_visible',
  }
  const running = taskView({
    id: 'task-visible',
    status: 'running',
    objective: '整理报告',
    backendRef,
  })
  const completed = taskView({
    id: 'task-visible',
    status: 'completed',
    objective: '整理报告',
    notificationStatus: 'delivered',
  }, running)

  assert.equal(completed.backendRef, undefined)
  assert.equal(completed.type, undefined)
})

test('preserves task kind and timing across partial progress events', () => {
  const accepted = taskView({
    id: 'task-work',
    kind: 'work',
    status: 'queued',
    objective: '开发游戏',
    createdAt: 1_000,
    startedAt: null,
  })
  const progress = taskView({
    id: 'task-work',
    status: 'running',
    objective: '开发游戏',
    elapsedMs: 800,
  }, accepted)

  assert.equal(progress.kind, 'work')
  assert.equal(progress.createdAt, 1_000)
  assert.equal(progress.startedAt, null)
})

test('preserves task artifacts across partial progress events', () => {
  const artifacts = [{
    artifactId: 'preview',
    parts: [{
      url: 'https://example.com/slide-01.png',
      mediaType: 'image/png',
    }],
  }]
  const completed = taskView({
    id: 'task-artifacts',
    status: 'completed',
    notificationStatus: 'pending',
    objective: '制作演示文稿',
    artifacts,
  })
  const delivering = taskView({
    id: 'task-artifacts',
    status: 'completed',
    notificationStatus: 'delivering',
    objective: '制作演示文稿',
  }, completed)

  assert.deepEqual(delivering.artifacts, artifacts)
})
