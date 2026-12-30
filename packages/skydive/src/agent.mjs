import { ComputerConversation } from './session.mjs'
import { randomUUID } from 'node:crypto'
import { PixelStream } from './pixel-stream.mjs'

const overlayActions = new Set(['draw_screen', 'annotate_screen', 'explain_screen', 'clear_annotations'])
const actions = new Set([...overlayActions, 'click', 'move', 'drag', 'scroll', 'press', 'hotkey', 'text', 'wait'])

export function validateAction(action, frame) {
  if (!actions.has(action?.op)) throw Error('Unsupported action')
  if (overlayActions.has(action.op) && action.action === 'clear') return { op: 'clear_annotations' }
  const point = (x, y) => Number.isInteger(x) && Number.isInteger(y)
    && x >= 0 && x < frame.width && y >= 0 && y < frame.height
  if (['click', 'move', 'drag'].includes(action.op) && !point(action.x, action.y)) throw Error('Invalid point')
  if (action.op === 'drag' && !point(action.to_x, action.to_y)) throw Error('Invalid drag')
  if (action.op === 'text' && (typeof action.text !== 'string' || action.text.length > 4000)) throw Error('Invalid text')
  return action
}

const elapsed = start => Math.round(performance.now() - start)
const decisions = new Set([...actions, 'plan', 'progress', 'report', 'idle', 'check', 'ask', 'done', 'observe'])

// Only known, pre-render validation errors are safe to retry. Never replay an
// ambiguous timeout: the overlay might already have accepted the drawing.
function drawingErrorCode(error) {
  const message = error?.message || ''
  if (/^(?:Expected 1–128 strokes|Provide 1–128 strokes|Drawing exceeds|Clear or replace marks)/.test(message)) return 'drawing_capacity'
  if (/^(?:Invalid stroke|Expected x,y|Empty stroke|Use 2–128 points)/.test(message)) return 'stroke_format'
  if (/^[xy] must be an integer/.test(message)) return 'stroke_coordinates'
  if (/^width must be an integer/.test(message)) return 'stroke_width'
  if (message === 'Use a named color or #RRGGBB') return 'stroke_color'
  if (message === 'Use show or add') return 'drawing_mode'
  if (/^duration_seconds must be an integer/.test(message)) return 'drawing_duration'
}

function actionFields(action) {
  const fields = { op: action.op }
  if (action.op === 'draw_screen') {
    fields.requestedStrokes = typeof action.strokes === 'string'
      ? action.strokes.split(/\r?\n|\\n/).filter(line => line.trim()).length
      : Array.isArray(action.strokes) ? action.strokes.length : 0
  }
  for (const key of ['x', 'y', 'to_x', 'to_y', 'dx', 'dy', 'ms']) {
    if (Number.isSafeInteger(action[key])) fields[key] = action[key]
  }
  if (action.op === 'text') fields.characters = action.text.length
  if (action.op === 'press' && typeof action.key === 'string'
    && /^(?:arrow)?(?:left|right|up|down)$|^(?:enter|tab|escape|space)$/i.test(action.key)) fields.key = action.key
  return fields
}

function failureCode(error, stage) {
  if (error?.code === 'input_permission_denied') return error.code
  if (error?.name === 'TimeoutError' || error?.message === 'Desktop timeout') return stage + '_timeout'
  const status = /^computer_use HTTP (\d{3})$/.exec(error?.message)
  if (status) return 'http_' + status[1]
  if (error?.message === 'Desktop session inactive') return 'session_inactive'
  if (['Missing model decision', 'Invalid computer_use decision'].includes(error?.message)) return 'invalid_decision'
  return stage + '_error'
}

export class SkydiveAgent {
  get running() { return Boolean(this.input) }
  get history() { return this.conversation.history }
  seenTurns = new Set()
  queue = Promise.resolve()
  closed = false
  constructor({ host, infer, reviewAfterMs = 1000, isSilent = () => false, publish = state => state, onError, logger, conversation = new ComputerConversation(), active = () => true }) {
    if (typeof host?.call !== 'function' || typeof infer !== 'function' || typeof onError !== 'function') {
      throw new TypeError('SkydiveAgent requires host.call, infer and onError')
    }
    Object.assign(this, { host, infer, reviewAfterMs, isSilent, publish, onError, logger, conversation, active })
    this.stream = new PixelStream(host, () => {}, error => {
      this.cancel('capture_error')
      if (!this.closed && this.active()) this.publish({ phase: 'failed' })
      onError(error)
    })
  }

  rememberTurn(turnId) {
    if (turnId == null) return
    this.seenTurns.add(turnId)
    if (this.seenTurns.size > 128) this.seenTurns.delete(this.seenTurns.values().next().value)
  }

  cancel(reason = 'cancelled') {
    if (!this.current || this.current.signal.aborted) return this.queue
    this.current.abort(new Error(reason))
    this.input = null
    if (this.stream.active) void this.host.call({ op: 'release_inputs' }).catch(this.onError)
    return this.queue
  }

  // A turn ID is an optional idempotency key. Only the most recent, still
  // active instruction can be revised. Old corrections cannot start new work.
  steer(content, { turnId } = {}) {
    const input = this.input
    if (this.closed || !input || typeof content !== 'string' || !content.trim()) return false
    if (this.seenTurns.has(turnId) && (input.turnId !== turnId || this.history.at(-1)?.user === content)) {
      return false
    }
    this.rememberTurn(turnId)
    this.history.push({ turnId, user: content })
    input.turnId = turnId
    input.revision++
    input.record({ user: content, turnId, revision: input.revision })
    input.changedAt = performance.now()
    // Steering replaces the foreground decision. A concurrent review keeps
    // its original snapshot and reconciles newer instructions before acting.
    input.interrupt?.abort()
    return true
  }

  // Returns a completion promise only when starting a new run. Submitting
  // during a run steers it without opening a second desktop stream.
  submit(content, { turnId } = {}) {
    if (this.closed || typeof content !== 'string' || !content.trim()) return
    if (this.input) {
      this.steer(content, { turnId })
      return
    }
    if (this.seenTurns.has(turnId)) return
    this.rememberTurn(turnId)
    this.history.push({ turnId, user: content })
    const controller = new AbortController()
    this.current = controller
    const { fast, slow } = this.conversation
    const input = this.input = {
      revision: 0, originalGoal: content, fast, slow, turnId, runStart: this.history.length - 1,
      record(event) { fast.record(event); slow.record(event) },
    }
    input.record({ runStart: true, user: content, turnId, revision: 0 })
    this.queue = this.queue.then(() => this.run(controller.signal, input)).catch(error => {
      if (!controller.signal.aborted) {
        this.publish({ phase: 'failed', reason: failureCode(error, 'execution') })
        this.onError(error)
      }
    }).finally(() => {
      if (this.current === controller) this.current = null
    })
    return this.queue
  }

  async run(signal, input) {
    const guard = () => {
      signal.throwIfAborted()
      if (this.closed || !this.active()) throw Error('Desktop session inactive')
    }
    const runId = randomUUID()
    const started = performance.now()
    let round = 0, actionCount = 0
    let stage = 'start', reason = 'unknown'
    const log = (event, fields = {}) => this.logger?.info('computer_use.' + event, {
      runId, round, elapsedMs: elapsed(started), ...fields,
    })
    const { ids: sessions, lastExit: previous } = this.conversation
    log('start', { ...sessions, turnId: input.turnId, sessionsReused: Boolean(previous),
      createReason: previous ? undefined : this.conversation.reason,
      previousRunId: previous?.runId, previousExitReason: previous?.reason,
      sincePreviousExitMs: previous && elapsed(previous.at) })
    const steps = []
    let role = 'fast'
    let lastFastDecision = null
    let condition = null
    let intervention = null
    let drawingRetries = 0
    const memory = { originalGoal: input.originalGoal, plan: null, progress: null }
    let pendingReview = null
    const predict = async (role, frame, revision, captureStart, roundSignal, { periodic = false, preflight, recheck, since } = {}) => {
      round++
      const session = input[role]
      const { messages, frames } = session.snapshot({
        revision, periodic, preflight, recheck, actionCount, condition, latestUser: this.history.at(-1).user,
        active: revision > 0 || steps.length > 0,
      }, since)
      const metrics = { round, role, turnId: input.turnId, brainSessionId: sessions[role + 'SessionId'], revision, periodic, frameCount: frames.length, width: frame.width, height: frame.height, cursorX: frame.x, cursorY: frame.y,
        model: this.infer.modelForRole?.(role), captureMs: elapsed(captureStart) }
      if (preflight) metrics.reviewOfRound = preflight.round
      if (role === 'slow') metrics.thinking = !recheck
      if (recheck) {
        metrics.recheckOfRound = recheck.round
        metrics.newInstructions = recheck.instructions.length
      }
      log('inference_start', metrics)
      const inferenceStart = performance.now()
      let decision
      const cancelled = Promise.withResolvers()
      const cancel = () => cancelled.reject(roundSignal.reason)
      roundSignal.addEventListener('abort', cancel, { once: true })
      try {
        // Some transports finish after cancellation. Do not wait for them
        // or dispatch their stale action/report.
        decision = await Promise.race([cancelled.promise, this.infer({
          role, silent: this.isSilent(), periodic, preflight, recheck, frame, frames, messages, memory: { ...memory, actionCount }, history: [...this.history], steps: [...steps], signal: roundSignal, condition, revision,
          onMetrics: usage => {
            for (const [key, value] of Object.entries(usage)) {
              if (Number.isSafeInteger(value)) metrics[key] = value
            }
          },
        })])
        guard()
        roundSignal.throwIfAborted()
        metrics.decision = decisions.has(decision?.op) ? decision.op : 'invalid'
        if (role === 'slow') {
          if (['completed', 'blocked', 'needs_input'].includes(decision?.outcome)) metrics.outcome = decision.outcome
          metrics.hasEvidence = typeof decision?.evidence === 'string' && Boolean(decision.evidence.trim())
        }
        // The slow model may finish after additional observations arrive.
        // Attribute its answer to the frame it actually reviewed.
        if (periodic) session.record({ reviewOf: { time: frame.time, actionCount: frame.actionCount, revision } })
        session.reply(decision)
        metrics.status = 'ok'
        return decision
      } catch (error) {
        if (roundSignal.aborted && !signal.aborted) metrics.status = 'superseded'
        throw error
      } finally {
        roundSignal.removeEventListener('abort', cancel)
        log('inference', { ...metrics, status: metrics.status ?? (signal.aborted ? 'aborted' : 'error'),
          inferenceMs: elapsed(inferenceStart), roundMs: elapsed(captureStart) })
      }
    }
    // Intervening actions are already in the fast journal. A delayed plan is
    // context for its next decision, never a replacement for an active goal.
    const recordAdvisory = review => {
      const { result, observedAfter, observedTime, revision } = review
      input.fast.record({ advisory: result.text, observedAfter, observedTime, actionCount, revision })
      log('monitor_advisory', { observedAfter, observedTime, actionCount, revision })
    }
    const pumpMonitor = () => {
      if (!pendingReview || input.monitor || intervention || role !== 'fast' || signal.aborted) return
      const { frame, revision, captureStart } = pendingReview
      pendingReview = null
      if (input.revision !== revision) return
      const monitor = input.monitor = new AbortController()
      const monitorSignal = AbortSignal.any([signal, monitor.signal])
      const current = () => !monitorSignal.aborted && input.monitor === monitor
        && !this.closed && this.active()
      const historyStart = this.history.length
      const sourceRound = round + 1
      const since = input.slow.latestObservationIndex
      void predict('slow', frame, revision, captureStart, monitorSignal, { periodic: true }).then(async proposal => {
        if (!current()) return
        let result = proposal
        let observedAfter = frame.actionCount, observedTime = frame.time
        let reviewedRevision = revision
        // A progress-only result cannot steer. Revisit even that if the user
        // changed the task. Never forward an unconfirmed plan or report.
        if (proposal?.op !== 'progress' || input.revision !== revision) {
          do {
            const refreshStart = performance.now()
            reviewedRevision = input.revision
            const beforeCapture = actionCount
            const fresh = await this.stream.capture('monitor_review')
            if (!current()) return
            if (!fresh) throw Error('Missing fresh screenshot')
            if (reviewedRevision !== input.revision || beforeCapture !== actionCount) continue
            observedAfter = beforeCapture
            observedTime = fresh.time
            const { data, width, height, time, x, y } = fresh
            const latest = { data, width, height, time, x, y, actionCount: observedAfter }
            input.slow.observe(latest)
            const recheck = {
              round: sourceRound, revision, observedAfter: frame.actionCount, proposal,
              priorInstructions: this.history.slice(input.runStart, historyStart).map(entry => entry.user),
              instructions: this.history.slice(historyStart).map(entry => entry.user),
            }
            result = await predict('slow', latest, reviewedRevision, refreshStart,
              monitorSignal, { periodic: true, recheck, since })
            if (!current()) return
            if (input.revision === reviewedRevision) break
          } while (current())
        }
        if (!current() || reviewedRevision !== input.revision) return
        if (result?.op === 'progress') {
          if (typeof result.summary === 'string' && result.summary.trim()) {
            input.fast.record({ progress: result.summary, observedAfter })
            memory.progress = result.summary.trim().slice(0, 320)
            this.publish({ phase: 'running', summary: memory.progress })
          }
          return
        }
        if (!['plan', 'report'].includes(result?.op) || !result.text?.trim()) throw Error('Invalid monitor response')
        const review = { result, observedAfter, observedTime, revision: reviewedRevision }
        if (observedAfter !== actionCount) {
          if (result.op === 'plan') recordAdvisory(review)
          return
        }
        intervention = review
        input.interrupt?.abort()
      }).catch(error => {
        if (current()) log('monitor_error', { reason: failureCode(error, 'monitor') })
      }).finally(() => {
        if (input.monitor !== monitor) return
        input.monitor = null
        if (!monitorSignal.aborted && this.active()) pumpMonitor()
      })
    }
    try {
      guard()
      let task = this.history.at(-1).user.slice(0, 320)
      let revision = 0
      let captureStart = performance.now()
      await this.stream.start()
      guard()
      this.publish({ phase: 'observing', task })
      let first = true
      while (true) {
        stage = 'capture'
        guard()
        if (!first) {
          captureStart = performance.now()
          await this.stream.capture('tool_result')
        }
        first = false
        let [frame] = await this.stream.drain()
        guard()
        if (input.changedAt > captureStart) continue
        if (!frame) throw Error('Missing fresh screenshot')
        if (revision !== input.revision) {
          revision = input.revision
          task = this.history.at(-1).user.slice(0, 320)
          role = 'fast'
          lastFastDecision = null
          pendingReview = null
          memory.plan = memory.progress = null
          drawingRetries = 0
          if (intervention?.revision !== revision) intervention = null
          condition = null
          // An earlier plan cannot override the latest instruction. Retain
          // executed actions so the model can see what already happened.
          for (let i = steps.length - 1; i >= 0; i--) {
            if (!actions.has(steps[i].op)) steps.splice(i, 1)
          }
          log('instruction_update', { ...sessions, turnId: input.turnId, sessionsReused: true, revision, dispatchMs: elapsed(input.changedAt) })
          this.publish({ phase: 'observing', task })
        }
        const { data, width, height, time, x, y } = frame
        const observation = { data, width, height, time, x, y, actionCount }
        input.fast.observe(observation)
        input.slow.observe(observation)
        stage = 'inference'
        if (role === 'slow' || intervention) {
          pendingReview = null
          input.monitor?.abort()
          input.monitor = null
        } else {
          pendingReview = { frame: observation, revision, captureStart }
          pumpMonitor()
        }
        const interrupt = input.interrupt = new AbortController()
        const roundSignal = AbortSignal.any([signal, interrupt.signal])
        // The monitor can increment the shared round while a fast request is in flight.
        let decisionRound = round + 1
        let decision
        if (!intervention) {
          try {
            const startedAt = performance.now()
            if (role === 'fast' && Number.isInteger(this.reviewAfterMs)) {
              this.stream.pollUntil = startedAt + this.reviewAfterMs
            }
            try {
              decision = await predict(role, frame, revision, captureStart, roundSignal)
            } finally {
              this.stream.pollUntil = Infinity
            }
            const ageMs = elapsed(startedAt)
            if (role === 'fast' && actions.has(decision?.op) && decision.op !== 'wait'
              && ageMs >= this.reviewAfterMs && !roundSignal.aborted) {
              // The proposed action has never reached the host. A single new
              // decision replaces it; do not recursively review a slow review.
              const preflight = { round: decisionRound, proposed: decision, executed: false, ageMs }
              input.fast.record({ pendingReview: decisionRound, executed: false })
              const refreshStart = performance.now()
              await this.stream.capture('preflight')
              const [fresh] = await this.stream.drain()
              guard()
              roundSignal.throwIfAborted()
              if (!fresh) throw Error('Missing fresh screenshot')
              frame = fresh
              const { data, width, height, time, x, y } = fresh
              const updated = { data, width, height, time, x, y, actionCount }
              input.fast.observe(updated)
              input.slow.observe(updated)
              if (pendingReview) pendingReview = { frame: updated, revision, captureStart: refreshStart }
              decisionRound = round + 1
              decision = await predict('fast', fresh, revision, refreshStart, roundSignal, { preflight })
            }
          } catch (error) {
            if (signal.aborted || !interrupt.signal.aborted) throw error
          }
        }
        guard()
        if (revision !== input.revision) continue
        if (intervention) {
          // A native action may finish after the review arrives but before consumption.
          const review = intervention
          intervention = null
          if (review.observedAfter !== actionCount) {
            if (review.result.op === 'plan') recordAdvisory(review)
            continue
          }
          role = 'slow'
          decision = review.result
        } else if (role === 'fast') {
          lastFastDecision = decision?.op
        }
        stage = 'validation'
        if (role === 'slow') {
          if (!['report', 'plan', 'progress'].includes(decision?.op)
            || typeof decision.text !== 'string' || !decision.text.trim()) throw Error('Invalid verifier response')
          if (typeof decision.condition === 'string' && decision.condition.trim()) {
            condition = decision.condition.trim().slice(0, 640)
          }
          if (decision.op === 'report') {
            stage = 'report'
            reason = ['completed', 'blocked', 'needs_input'].includes(decision.outcome) ? decision.outcome : 'reported'
            const text = decision.text.slice(0, 1200)
            if (reason === 'completed') return this.publish({ phase: 'reported', task, text, reason, lastFastDecision })
            const paused = ['blocked', 'needs_input'].includes(reason)
            return this.publish({ phase: paused ? 'paused' : 'reported', task, text, reason })
          }
          input.fast.record({ guidance: decision.text, summary: decision.summary, condition: decision.condition, revision })
          memory.plan = decision.text.slice(0, 640)
          if (typeof decision.summary === 'string') memory.progress = decision.summary.slice(0, 320)
          steps.push({ op: decision.op, text: decision.text })
          this.publish({ phase: 'running', task, summary: typeof decision.summary === 'string'
            ? decision.summary.slice(0, 320) : undefined })
          role = 'fast'
          continue
        }
        if (decision?.op === 'observe') continue
        if (decision?.op === 'done') {
          stage = 'fast_completion'
          reason = 'completed'
          const text = typeof decision.text === 'string' ? decision.text.trim().slice(0, 1200) : ''
          return this.publish({ phase: 'reported', task, text, reason, lastFastDecision })
        }
        if (decision?.op === 'idle' && !revision && !actionCount && !steps.length) {
          stage = 'idle'
          reason = 'idle'
          return this.publish({ phase: 'idle' })
        }
        if (['idle', 'check', 'ask'].includes(decision?.op)) {
          pendingReview = null
          input.monitor?.abort()
          input.monitor = null
          input.slow.record({ request: decision.op, revision })
          steps.push({ op: decision.op })
          this.publish({ phase: 'checking', task })
          role = 'slow'
          continue
        }
        const action = validateAction(decision, frame)
        stage = 'action'
        const actionStart = performance.now()
        let executed = false, receipt
        const overlay = overlayActions.has(action.op) ? {
          requestedOp: decision.op,
          overlayAction: action.op === 'clear_annotations' ? 'clear'
            : action.action === undefined ? 'add' : ['show', 'add'].includes(action.action) ? action.action : 'invalid',
          actionDefaulted: action.op !== 'clear_annotations' && action.action === undefined,
        } : undefined
        try {
          // Native input already sent cannot be taken back. Serialize those
          // actions, but cut short an interruptible model-requested wait.
          const result = await this.stream.action(action, action.op === 'wait' ? roundSignal : signal)
          if (overlayActions.has(action.op)) {
            if (result?.rendered !== true) throw Error('Missing overlay receipt')
            const { count, boxes, callouts, strokes } = result
            receipt = { rendered: true, count, boxes, callouts, strokes }
            overlay.change = result.overlayChange
          }
          executed = true
          drawingRetries = 0
          actionCount++
        } catch (error) {
          if (action.op === 'draw_screen' && !signal.aborted) {
            const code = drawingErrorCode(error)
            receipt = { rendered: false, errorCode: code || failureCode(error, 'drawing') }
            if (code && revision === input.revision && drawingRetries++ < 2) {
              input.monitor?.abort()
              input.monitor = null
              pendingReview = null
              intervention = null
              continue
            }
          }
          if (!receipt && !signal.aborted && !interrupt.signal.aborted) {
            receipt = { errorCode: failureCode(error, 'action') }
          }
          if (signal.aborted || action.op !== 'wait' || !interrupt.signal.aborted) throw error
          continue
        } finally {
          input.record({ action, actionCount, revision, receipt, result: executed ? 'dispatched' : 'interrupted' })
          log('action', { round: decisionRound, ...actionFields(action), ...overlay, ...receipt, actionMs: elapsed(actionStart), roundMs: elapsed(captureStart),
            status: executed ? 'ok' : signal.aborted ? 'aborted' : interrupt.signal.aborted ? 'superseded' : 'error', actionCount })
        }
        guard()
        steps.push(action)
        if (revision !== input.revision) continue
        this.publish({ phase: 'running', task, lastAction: action.op, step: actionCount })
      }
    } catch (error) {
      reason = signal.aborted ? signal.reason.message : drawingErrorCode(error) || failureCode(error, stage)
      throw error
    } finally {
      input.monitor?.abort()
      pendingReview = null
      input.record({ runEnd: reason, actionCount })
      if (this.input === input) this.input = null
      if (this.stream.active) await this.stream.stop()
      this.conversation.lastExit = { runId, reason, at: performance.now() }
      log('exit', { ...sessions, reason, actionCount, stage })
    }
  }

  async close(reason = 'closed') {
    if (this.closed) return this.queue
    this.closed = true
    this.cancel(reason)
    this.seenTurns.clear()
    await this.queue
    await this.host.close?.()
  }
}
