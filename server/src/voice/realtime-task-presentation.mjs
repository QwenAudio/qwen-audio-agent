import { randomUUID } from 'node:crypto'
import { PERMISSION_DECISIONS } from '../../../shared/permission-decisions.mjs'
import { createAgentDelivery } from '../delivery/agent-delivery.mjs'
import {
  inputRequestResponseInstructions,
} from '../frontend/frontend-tools.mjs'
import { resolveTaskAnnouncementRuntime } from './announcement/task-announcement-runtime.mjs'

function inputSchemaSummary(schema) {
  const properties = schema?.properties
  if (!properties || typeof properties !== 'object') return ''
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  const fields = Object.entries(properties).slice(0, 32).map(([name, field]) => ({
    name: String(name).slice(0, 160),
    type: String(field?.type || 'string').slice(0, 40),
    required: required.has(name),
    ...(field?.title ? { title: String(field.title).slice(0, 200) } : {}),
    ...(Array.isArray(field?.enum)
      ? { options: field.enum.slice(0, 32).map(value => String(value).slice(0, 200)) }
      : {}),
  }))
  return fields.length ? JSON.stringify(fields) : ''
}

/** Realtime presentation adapter; no Task state, execution or transport ownership. */
export function createRealtimeTaskPresentation({
  getState, getFrontend, deliveryRuntime, updateContext, cancelPermission,
  taskAnnouncementFactory, config, onError, onProgressError, onPresentRequest = () => {},
}) {
  return {
    state: getState,
    updateContext,
    createAnnouncements({ isTaskActive, onDelivered, onLeaseRenew, onRelease }) {
      return resolveTaskAnnouncementRuntime(taskAnnouncementFactory, {
        resultOptions: {
          getFrontend,
          deliveryRuntime,
          isDeliveryBlocked: () => {
            const state = getState()
            return state.sleeping || state.waking || !state.outputEnabled || state.windowBlocked
          },
          announceIntoContext: config.announceIntoContext,
          resultContextMaxChars: config.resultContextMaxChars,
          maxBatchItems: config.announcementMaxBatchItems,
          batchWindowMs: config.announcementBatchMs,
          acknowledgementTimeoutMs: config.announcementAcknowledgementTimeoutMs,
          maxRetryAttempts: config.announcementMaxRetryAttempts,
          leaseRenewIntervalMs: Math.max(1000, Math.floor(config.taskNotificationClaimTtlMs / 3)),
          onDelivered,
          onLeaseRenew,
          onRelease,
          onError: error => onError(`后台结果暂时无法播报，正在自动重试：${error.message}`),
        },
        progressOptions: {
          getFrontend,
          deliveryRuntime,
          isDeliveryBlocked: () => {
            const state = getState()
            return state.sleeping || state.waking || !state.outputEnabled || !state.ready || state.busy
          },
          isTaskActive,
          intervalMs: config.announcementIntervalMs ?? 60_000,
          quietMs: config.announcementQuietMs,
          onError: onProgressError,
        },
      })
    },
    presentRequest(kind, task, options) {
      const permission = kind === 'permission'
      const request = permission ? task.authorization : task.inputRequest
      const fields = permission ? '' : inputSchemaSummary(request.schema)
      return deliveryRuntime.deliver(createAgentDelivery({
        id: `${permission ? 'permission' : 'input'}_${request.id}`,
        causeEventId: request.id,
        mode: 'respond',
        origin: permission ? 'permission' : 'backend-input',
        text: (permission ? [
          '<permission_request>',
          `permission_id=${request.id}`,
          `task_id=${task.id}`,
          'recipient=customer; state=waiting_for_customer; nothing_is_completed_by_this_request',
          'kind=authorization',
          `operation=${request.summary}`,
          `allowed_decisions=${PERMISSION_DECISIONS.join(',')}`,
          'response_guidance=这是后台 Agent 的权限请求。自然、简短地说明待执行的工作，并询问用户是否同意授权此任务及其后续操作。不要规定具体回答方式，也不要提供或要求复述固定口令。不要调用工具或朗读内部字段，等待用户回答',
          '</permission_request>',
        ] : [
          '<backend_input_request>',
          `task_id=${task.id}`,
          `input_request_id=${request.id}`,
          `kind=${request.kind || 'input'}`,
          `request=${request.prompt}`,
          ...(fields ? [`fields=${fields}`] : []),
          ...(request.mode === 'url' && request.url ? [`url=${request.url}`] : []),
          '</backend_input_request>',
        ]).join('\n'),
        correlation: {
          turnId: `gateway_${randomUUID().replaceAll('-', '')}`,
          taskId: task.id,
          ...(permission ? { authorizationId: request.id } : { inputRequestId: request.id }),
        },
        presentation: {
          // Permission speech guidance lives in the envelope, so this request
          // does not need an additional response-scoped instruction.
          instructions: permission ? null : inputRequestResponseInstructions,
          contextTiming: 'immediate',
        },
      }), options).then(outcome => {
        // Asked once the question was put to the user, not while it waited.
        if (outcome?.completed) onPresentRequest(request.id)
        return outcome
      })
    },
    resolveRequest(kind, id, { announced }) {
      const frontend = getFrontend()
      if (kind === 'permission') {
        if (announced && getState().ready) {
          frontend.appendUserInputContext([{
            type: 'text',
            text: '（系统提示：刚才的后台权限请求已处理完毕，任务继续执行；'
              + '无需再询问或回应该请求。）',
          }]).catch(() => {})
        }
        frontend?.cancelResponses((context, origin) => (
          origin === 'permission' && context?.authorizationId === id
        ))
        cancelPermission(id)
      } else {
        frontend?.cancelResponses((context, origin) => (
          origin === 'backend-input' && context?.inputRequestId === id
        ))
      }
    },
    reportRequestError(kind, error) {
      onError(kind === 'permission'
        ? `暂时无法询问权限：${error.message}`
        : `暂时无法转达后台问题：${error.message}`)
    },
  }
}
