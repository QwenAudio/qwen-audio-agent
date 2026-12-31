import { TaskDomainEvent as Event } from '../task/task-events.mjs'
import { isTaskTerminal, TaskNotificationPolicy } from '../task/task-state.mjs'
import { frontendInputProjection, inputFileParts, inputPartRef, inputText } from '../../../shared/input-parts.mjs'

const TERMINAL = new Set([Event.COMPLETED, Event.FAILED, Event.CANCELLED])
const STATE_CHANGES = new Set([Event.ACCEPTED, Event.SCHEDULED, Event.SCHEDULED_FIRED,
  Event.RUNNING, Event.DELEGATED, Event.FINALIZING, Event.CANCELLING,
  Event.PERMISSION_REQUESTED, Event.PERMISSION_RESOLVED, Event.INPUT_REQUESTED, Event.INPUT_RESOLVED,
  ...TERMINAL])
const MAX_DELEGATIONS = 256
const MAX_UPDATES = 256
const text = value => typeof value === 'string' ? value.trim() : ''

function taskStateText(task) {
  return `task_id: ${task.id}\nstatus: ${task.status}\npending_permission: ${
    task.authorization?.status === 'pending'}\npending_input: ${task.inputRequest?.status === 'pending'}`
}

function taskInput(units, assets, context) {
  const instruction = units.map(unit => text(unit.instruction)).join('\n\n')
  // Native delegations have no reliable local turn correlation. Resolve only
  // explicit shared input metadata, never the latest turn's files, filenames,
  // arbitrary URLs, or identifiers mentioned in ordinary task prose.
  const refs = new Set()
  for (const match of instruction.matchAll(/<input_parts>\s*([\s\S]*?)\s*<\/input_parts>/g)) {
    let parts
    try { parts = JSON.parse(match[1]) } catch { throw new Error('附件引用格式不完整，请保留原始 input_parts 元数据后重试。') }
    if (!Array.isArray(parts)) throw new Error('附件引用必须使用原始 input_parts 元数据。')
    for (const part of parts) {
      if (part?.type !== 'file') continue
      if (!/^input_[1-9]\d*$/.test(part.id || '')) throw new Error('附件缺少有效的输入引用，请重新提供附件。')
      refs.add(part.id)
    }
  }
  return { instruction, inputParts: refs.size ? assets.resolve({ ...context, refs: [...refs] }) : [] }
}

/** Connect native voice delegations to the existing execution core, not to a
 * speech queue. Bindings belong to one frontend connection; Tasks do not.
 * Providers normalize each input/addition to { objective, instruction } and
 * render structured input requests using their own supported reply mechanism. */
export class NativeDelegationRuntime {
  constructor({ taskManager, taskOperations, ownerId, sessionId, backendAvailability,
    getFrontend, getTurn, getInputContext = () => null, inputAssets, onResult = () => {},
    onPresentRequest = () => {}, onError = () => {},
  }) {
    Object.assign(this, { taskManager, taskOperations, ownerId, sessionId, backendAvailability,
      getFrontend, getTurn, getInputContext, inputAssets, onResult, onPresentRequest, onError })
    this.bindings = new Map()
    this.tasks = new Map()
    this.stateBinding = null
    this.closed = false
    this.unsubscribe = taskManager.subscribe(event => this.observe(event))
  }

  current(binding) {
    return !this.closed && !binding.detached && binding.frontend === this.getFrontend()
      && binding.frontend.ready === true
  }

  binding(key, delegationId, providerSessionId = null) {
    if (this.bindings.has(key)) return this.bindings.get(key)
    if (this.bindings.size >= MAX_DELEGATIONS) {
      this.onError(new Error('当前语音会话的委派数量已达上限，请新建会话。'))
      return null
    }
    const binding = { frontend: this.getFrontend(), delegationId, providerSessionId, events: new Set(), inputs: new Set(),
      queue: [], results: new Set(), requests: new Map(), taskId: null, detached: false }
    this.bindings.set(key, binding)
    return binding
  }

  // A new cloud connection restores conversation, not live request state.
  // Refresh facts quietly, using no old delegation ID and no replayed result.
  syncTaskState() {
    const frontend = this.getFrontend()
    if (this.closed || !frontend?.ready || !frontend.capabilities?.nativeDelegation
      || !frontend.capabilities?.nativeSessionContext) return
    const tasks = this.taskOperations.list(this)
    const active = this.taskOperations.list(this, { active: true })
    const permissions = this.taskOperations.pendingPermissions(this)
    const inputs = active.filter(task => task.status !== 'cancelling' && task.inputRequest?.status === 'pending')
    const pendingIds = new Set([...permissions.values()].map(entry => entry.task.id).concat(inputs.map(task => task.id)))
    const ordered = [...tasks].sort((a, b) => Number(pendingIds.has(b.id)) - Number(pendingIds.has(a.id)))
    const content = [
      'Current session task state:',
      `pending_permissions: ${permissions.size}`,
      `pending_inputs: ${inputs.length}`,
      `active_tasks: ${active.length}`,
      `task_sample (${Math.min(tasks.length, 6)} of ${tasks.length}):`,
      ...ordered.slice(0, 6).map(task => `${task.id}: ${task.status}${
        task.workState && task.workState !== task.status ? ` (${task.workState})` : ''}`),
    ].join('\n')
    if (!this.current(this.stateBinding || {})) {
      this.stateBinding = { frontend, delegationId: null, queue: [], detached: false }
    }
    if (this.stateBinding.content === content) return
    this.stateBinding.content = content
    this.enqueue(this.stateBinding, { kind: 'progress', content })
  }

  assertAvailable() {
    const availability = this.backendAvailability?.snapshot()
    if (availability?.configured === false || (availability?.known && availability.ok === false)) {
      throw new Error('后台 Agent 未配置或当前不可用，未开始执行任务。')
    }
  }

  submit(binding, input, context, submissionKey) {
    this.assertAvailable()
    // A new ordinary delegation is not a correlated answer to a pending
    // request. Avoid queueing a spoken "yes" behind the very backend session
    // that is waiting for approval; the existing client controls resolve it.
    if (this.taskOperations.pendingPermissions(context).size
      || this.taskOperations.list(context, { active: true }).some(task => task.inputRequest?.status === 'pending')) {
      throw new Error('当前任务正在等待确认，请先通过客户端处理权限请求或补充问题；尚未开始新的工作。')
    }
    if (!text(input.objective) || !text(input.instruction)) throw new Error('委派缺少明确的任务内容，未开始执行。')
    if (input.instruction.length > 16_000) throw new Error('委派内容过长，请缩小任务范围后重试。')
    const task = this.taskOperations.submit({ ...input, submissionKey,
      notificationPolicy: TaskNotificationPolicy.SILENT }, context)
    binding.taskId = task.id
    this.tasks.set(task.id, binding)
    return task
  }

  accepted(binding) {
    this.enqueue(binding, { kind: 'progress', content: `task_id: ${binding.taskId}\n请求已受理，尚未完成。` })
  }

  rejected(binding, error) {
    // Rejecting an addition does not finish the task it tried to update.
    // Only a rejected initial delegation has no execution left to report.
    this.enqueue(binding, { kind: binding.taskId ? 'progress' : 'result',
      content: `${binding.taskId ? `task_id: ${binding.taskId}\n` : ''}${error.message}`,
      ...(!binding.taskId ? { error: { code: error.code || 'delegation_rejected', message: error.message } } : {}) })
    return false
  }

  // Client-owned typed input does not receive a cloud delegation ID. It still
  // uses the same Task and result channel, with a session-wide update (null ID).
  // Only registered parts from this real user turn are accepted; no historical
  // file or authorization is inferred from ordinary prose.
  handleUserInput({ parts, context = {} }) {
    const frontend = this.getFrontend()
    if (this.closed || !frontend?.ready || !frontend.capabilities?.nativeDelegation) return false
    if (!text(context.turnId) || !Array.isArray(parts) || !parts.length) return false
    const key = JSON.stringify(['user', frontend.connectionId, context.turnId])
    const binding = this.binding(key, null)
    if (!binding || !this.current(binding)) return false
    if (binding.events.has(context.turnId)) return Boolean(binding.taskId)
    binding.events.add(context.turnId)
    const taskContext = { ownerId: this.ownerId, sessionId: this.sessionId,
      turnId: context.turnId, turnGeneration: context.turnGeneration }
    try {
      const refs = inputFileParts(parts).map(part => {
        const ref = inputPartRef(part)
        if (!ref) throw new Error('附件尚未登记，请重新提交。')
        return ref
      })
      const inputParts = refs.length ? this.inputAssets.resolve({ ...taskContext, refs }) : []
      const objective = inputText(parts) || (inputParts.length ? '用户提交的附件' : '')
      const instruction = frontendInputProjection(parts)
      this.submit(binding, { objective, instruction: inputText(parts) ? instruction
        : `用户只提交了附件，尚未说明目的。先询问一个必要问题，不要自行决定执行操作。\n${instruction}`,
      inputParts }, taskContext, JSON.stringify(['native', key]))
      this.accepted(binding)
      return true
    } catch (error) {
      return this.rejected(binding, error)
    }
  }

  // Keep one delivery queue per task. An operation can be referenced while it
  // waits, but only a backend delivery acknowledgement changes the reply ID.
  queueChange(binding, parent, input, context) {
    const root = this.tasks.get(parent.taskId)
    if (!root || !this.current(root)) throw new Error('当前连接找不到目标任务。')
    if (root.finalUpdate) throw new Error('正在确认上一轮修改，请稍后重试。')
    binding.taskId = root.taskId
    root.changes ??= []
    const change = { binding, parent, input, context }
    root.changes.push(change)
    if (root.changes.length > 1) {
      this.enqueue(root, { kind: 'progress', delegationId: binding.delegationId,
        content: '修改已排队，等待前一项修改确认。' })
    } else {
      this.advanceChanges(root)
    }
    return !binding.rejected
  }

  advanceChanges(root) {
    if (root.advancing || !this.current(root)) return
    root.advancing = true
    try {
      while (root.changes.length) {
        const change = root.changes[0]
        const { binding, parent, input, context } = change
        const delegationId = binding.delegationId
        try {
          if (!change.sent) {
            if (parent.rejected) throw new Error('目标修改未成功，本次修改未提交。')
            if (root.finalUpdate) throw new Error('原任务已结束，排队的修改未提交。')
            // Wait for the imminent terminal event instead of colliding with update_busy
            // when TaskOperations.run() emits UPDATED while its finally block settles.
            const task = this.taskManager.tasks?.get(root.taskId)
            if (task && !isTaskTerminal(task.status) && task.backendPhase === 'settled') return
            this.assertAvailable()
            this.taskOperations.update(input, context)
            change.sent = true
            this.enqueue(root, { kind: 'progress', delegationId, content: '修改已受理，等待后台确认。' })
          }
          const status = this.taskOperations.updateStatus(root.taskId, input.submissionKey, context)
          if (status === 'pending' || status === 'queued') {
            if (!root.finalUpdate?.stopped) return
            throw new Error('任务已停止，无法确认修改已送达。')
          }
          if (status !== 'delivered') throw new Error('修改投递失败，未确认新要求生效。')
          root.replyId = delegationId
          root.queue = root.queue.filter(item => !item.coalescible)
          this.enqueue(root, { kind: 'progress', delegationId, content: '后台已收到修改要求。' })
        } catch (error) {
          binding.rejected = true
          this.enqueue(root, { kind: 'result', delegationId, content: error.message,
            error: { code: error.code || 'update_failed', message: error.message } })
        }
        root.changes.shift()
      }
      if (root.finalUpdate) {
        this.enqueue(root, root.finalUpdate.result)
        root.finalUpdate = null
      }
    } finally {
      root.advancing = false
    }
  }

  handle(event) {
    const frontend = this.getFrontend()
    if (this.closed || !frontend?.ready || !frontend.capabilities?.nativeDelegation) return false
    if (!text(event.delegationId) || !text(event.eventId)) return false
    const key = JSON.stringify([frontend.connectionId, event.providerSessionId, event.delegationId])
    const binding = this.binding(key, event.delegationId, event.providerSessionId)
    if (!binding || !this.current(binding)) return false
    if (binding.events.has(event.eventId)) return Boolean(binding.taskId)
    if (binding.events.size >= MAX_UPDATES) {
      this.onError(new Error('当前委派的更新数量已达上限。'))
      return false
    }
    binding.events.add(event.eventId)
    // Timestamp-based providers can finish resolving delegation text after a
    // newer input has begun. An unresolved explicit input must not borrow that
    // newer turn; providers without input correlation keep their existing path.
    const inputContext = Object.hasOwn(event, 'inputItemId')
      ? (text(event.inputItemId) ? this.getInputContext(event.inputItemId) : null)
      : this.getTurn()
    const context = { ownerId: this.ownerId, sessionId: this.sessionId,
      ...(inputContext ? { turnId: inputContext.turnId, turnGeneration: inputContext.turnGeneration } : {}) }
    try {
      // Live 4 uses a new reply ID per operation. Resolve targets only within
      // this connection and provider session, never by a model-supplied task ID.
      let target, parent
      if (event.operation && event.operation !== 'created') {
        if (!event.targets?.length) throw new Error('委派操作缺少有效目标。')
        const tasks = new Map()
        for (const id of event.targets) {
          const prior = this.bindings.get(JSON.stringify([frontend.connectionId, event.providerSessionId, id]))
          const task = prior?.taskId && this.current(prior) && this.taskOperations.get(prior.taskId, context)
          if (!task) throw new Error('当前连接找不到目标委派，未执行操作。')
          if (event.operation === 'update') parent = prior
          tasks.set(task.id, task)
        }
        if (event.operation === 'get') {
          this.enqueue(binding, { kind: 'result', content: [...tasks.values()].map(taskStateText).join('\n\n') })
          return true
        }
        if (event.operation === 'cancel') {
          // LIVE_PROMPT reserves cancellation for explicit client controls.
          throw new Error('尚未取消任务，请用户通过客户端取消。')
        }
        if (event.operation !== 'update' || tasks.size !== 1) throw new Error('不支持此委派操作。')
        target = tasks.values().next().value
      }
      this.assertAvailable()
      // Providers supply execution-ready text, not their native context schema.
      // Later additions update the same task without resubmitting its base input.
      const additions = Array.isArray(event.additions) ? event.additions : []
      const candidates = binding.taskId && additions.length ? additions : [event.input, ...additions]
      const inputs = new Set(binding.inputs)
      const units = candidates.filter(unit => {
        const identity = text(unit?.instruction)
        if (!text(unit?.objective) || !identity || inputs.has(identity)) return false
        inputs.add(identity)
        return true
      })
      if (!units.length) {
        if (!binding.taskId) throw new Error('委派缺少明确的任务内容，未开始执行。')
        return true
      }
      const input = taskInput(units, this.inputAssets, context)
      if (input.instruction.length > 16_000) throw new Error('委派内容过长，请缩小任务范围后重试。')
      const submissionKey = JSON.stringify(['native', key, event.eventId])
      if (!binding.taskId && !target) {
        this.submit(binding, { ...input, objective: text(event.input?.objective) || text(units[0].objective) }, context, submissionKey)
      } else {
        const task = target || this.taskOperations.get(binding.taskId, context)
        // Task additions are not an authorization or a correlated user reply.
        if (task?.authorization?.status === 'pending' || task?.inputRequest?.status === 'pending') {
          throw new Error('任务正在等待用户回答。请先回复对应的权限或任务提问，不要作为普通任务补充。')
        }
        const update = { ...input, taskId: task.id, submissionKey }
        if (target) return this.queueChange(binding, parent, update, context)
        this.taskOperations.update(update, context)
      }
      binding.inputs = inputs
      this.accepted(binding)
      return true
    } catch (error) {
      return this.rejected(binding, error)
    }
  }

  observe(event) {
    const task = event.task
    if (event.ownerId !== this.ownerId || task?.sessionId !== this.sessionId) return
    const binding = this.tasks.get(task.id)
    // Work can outlive its original Live connection. Keep the replacement's
    // status accurate without reviving that connection's delegation or speech.
    if (this.stateBinding && (STATE_CHANGES.has(event.type)
      || (event.type === Event.UPDATED && task.status === 'queued'))) this.syncTaskState()
    if (!binding) return
    if (event.type === Event.UPDATED && binding.changes?.length) this.advanceChanges(binding)
    if (TERMINAL.has(event.type)) {
      const revision = `${task.revision || 0}:${event.type}`
      if (binding.results.has(revision)) return
      binding.results.add(revision)
      // Record execution facts even when the cloud connection has gone away.
      this.onResult(task)
      const result = { kind: 'result', content: `${taskStateText(task)}\n${
        task.status === 'completed' ? task.result || '任务已完成。'
          : task.status === 'cancelled' ? '任务已取消。' : task.error || '任务执行失败。'}`,
      ...(task.status === 'failed' ? { error: { code: 'task_failed', message: task.error || '任务执行失败。' } } : {}) }
      if (binding.changes?.length && this.current(binding)) {
        binding.finalUpdate = { result, stopped: event.type !== Event.COMPLETED }
        this.advanceChanges(binding)
      } else this.enqueue(binding, result)
    } else if (event.type === Event.UPDATED && event.message
      && task.authorization?.status !== 'pending' && task.inputRequest?.status !== 'pending') {
      this.enqueue(binding, { kind: 'progress', content: `task_id: ${task.id}\n${event.message}` })
    } else if ([Event.PERMISSION_REQUESTED, Event.INPUT_REQUESTED].includes(event.type)) {
      const permission = event.type === Event.PERMISSION_REQUESTED
      const request = permission ? event.permission || task.authorization : event.input || task.inputRequest
      if (!request || binding.requests.has(request.id)) return
      binding.requests.set(request.id, { permission, request })
      this.presentRequest(binding, task.id, request, permission)
    } else if ([Event.PERMISSION_RESOLVED, Event.INPUT_RESOLVED].includes(event.type)) {
      const request = event.permission || event.input
      if (request) binding.requests.delete(request.id)
      const resolution = event.type === Event.PERMISSION_RESOLVED && request
        ? `permission_status: ${request.status}` : '用户请求已处理。'
      this.enqueue(binding, { kind: 'progress', content: `${taskStateText(task)}\n${resolution}` })
    }
  }

  presentRequest(binding, taskId, request, permission) {
    const current = () => {
      const task = this.taskOperations.get(taskId, this)
      if (task?.status === 'cancelling') return false
      return binding.requests.has(request.id) && (permission
        ? this.taskOperations.pendingPermissions(this).has(request.id)
        : task?.inputRequest?.id === request.id && task.inputRequest.status === 'pending')
    }
    this.enqueue(binding, { kind: 'input', requestId: request.id, current, taskId,
      request: { kind: permission ? 'permission' : 'input', id: request.id,
        prompt: permission ? request.summary : request.prompt,
        ...(!permission && request.schema ? { schema: request.schema } : {}),
        ...(!permission && request.url ? { url: request.url } : {}),
      },
    })
  }

  retryPermission(requestId) {
    for (const binding of this.tasks.values()) {
      const entry = binding.requests.get(requestId)
      if (entry?.permission) this.presentRequest(binding, binding.taskId, entry.request, true)
    }
  }

  deliveryContext(binding, update) {
    // Correlation only: never log the task text, request prompt, schema or files.
    return { provider: binding.frontend.provider?.key || '', connectionId: binding.frontend.connectionId,
      providerSessionId: binding.providerSessionId ?? null, taskId: binding.taskId ?? null,
      delegationId: update.delegationId ?? binding.delegationId, updateKind: update.kind,
      taskRequestId: update.requestId ?? null, requestKind: update.request?.kind ?? null }
  }

  enqueue(binding, update) {
    if (!this.current(binding)) return
    // Coalesce unsent progress only. Requests and terminal results are ordered,
    // bounded and never wait for a local speech/announcement window.
    // Pin the reply ID before waiting for the preceding cloud receipt. Explicit
    // operation acknowledgements must survive progress coalescing.
    if (!update.delegationId) binding.queue = binding.queue.filter(pending => !pending.coalescible)
    update = { ...update, coalescible: update.kind === 'progress' && !update.delegationId,
      delegationId: update.delegationId ?? binding.replyId ?? binding.delegationId }
    if (binding.queue.length >= 64) {
      this.onError(new Error('Live 任务更新积压，未自动重发；请通过客户端查看状态。'), this.deliveryContext(binding, update))
      return
    }
    binding.queue.push(update)
    if (!binding.sending) void this.flush(binding)
  }

  async flush(binding) {
    binding.sending = true
    try {
      while (this.current(binding) && binding.queue.length) {
        const update = binding.queue.shift()
        if (update.current && !update.current()) continue
        try {
          const receipt = await binding.frontend.sendDelegationUpdate({ delegationId: update.delegationId,
            kind: update.kind, taskId: binding.taskId ?? null, providerSessionId: binding.providerSessionId ?? null,
            ...(update.request ? { request: update.request } : { content: update.content }),
            ...(update.error ? { error: update.error } : {}),
          })
          if (this.current(binding) && receipt?.accepted && update.requestId && update.current()) {
            this.onPresentRequest(update.requestId)
          }
        } catch (error) {
          // An uncertain receipt must not cause duplicate speech or execution.
          if (this.current(binding)) this.onError(error, this.deliveryContext(binding, update))
        }
      }
    } finally {
      binding.sending = false
    }
  }

  detach() {
    if (this.stateBinding) {
      this.stateBinding.detached = true
      this.stateBinding.queue = []
    }
    for (const binding of this.bindings.values()) {
      binding.detached = true
      binding.queue = []
      binding.changes = []
      binding.finalUpdate = null
    }
  }

  close() {
    this.closed = true
    this.detach()
    this.unsubscribe()
    this.bindings.clear()
    this.tasks.clear()
    this.stateBinding = null
  }
}
