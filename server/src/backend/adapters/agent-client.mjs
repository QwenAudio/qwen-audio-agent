import { config } from '../../core/config.mjs'
import { assertBackendPort } from '../backend-port.mjs'
import { AgentError } from '../agent-error.mjs'
import { createAcpBackendAdapter } from './acp/backend-factory.mjs'
import { createLlmBackendAdapter } from './llm/backend-adapter.mjs'
import { createMuseBackendAdapter } from './muse/backend-adapter.mjs'

export { AgentError }

function modelFailureReason(error) {
  const status = Number(error?.status)
  const detail = [error?.code, error?.message, error?.body, error?.data?.details].filter(Boolean).join(' ')
  if (/model.not.found|model.{0,160}(?:not available|not supported|does not exist|access denied|not configured)|no access to (?:the )?model/i.test(detail)) return 'model'
  if (status === 401 || status === 403 || /invalid.api.key|incorrect.api.key|unauthenticated|authentication (?:failed|required)|not logged in|HTTP\s+40[13]\b/i.test(detail)) return 'credentials'
  if (status === 429 || /insufficient.quota|rate.limit.exceeded|HTTP\s+429\b/i.test(detail)) return 'quota'
  if (status === 504 || /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|network error|fetch failed|LLM backend request failed with HTTP 5\d\d/i.test(detail)) return 'connection'
  return null
}

export class AgentClient {
  #nextRequest = 0
  #lastModelResult = 0
  #modelVerification = { state: 'untested' }

  constructor({ adapter } = {}) {
    this.adapter = assertBackendPort(adapter, { name: 'AgentClient adapter' })
  }

  get protocol() {
    return this.adapter.protocol
  }

  get label() {
    return this.adapter.label
  }

  describe() {
    return this.adapter.describe()
  }

  async health() {
    try {
      return await this.adapter.health()
    } catch (error) {
      return { ok: false, error: error.message, protocol: this.protocol }
    }
  }

  status(taskId, options = {}) {
    const status = this.adapter.status(taskId, options)
    return !taskId
      ? { ...status, modelVerification: this.#modelVerification }
      : status
  }

  start(options = {}) {
    return this.adapter.start(options)
  }

  async submit(work, options = {}) {
    const request = ++this.#nextRequest
    const record = result => {
      if (request < this.#lastModelResult) return
      this.#lastModelResult = request
      this.#modelVerification = result
    }
    try {
      const outcome = await this.adapter.submit(work, options)
      record({ state: 'verified' })
      return outcome
    } catch (error) {
      const reason = options.signal?.aborted ? null : modelFailureReason(error)
      if (reason) record({ state: 'failed', reason })
      throw error
    }
  }

  cancel(taskId, options = {}) {
    return this.adapter.cancel(taskId, options)
  }

  update(taskId, input, options = {}) {
    return this.adapter.update(taskId, input, options)
  }

  respondAuthorization(taskId, authorizationId, decision, options = {}) {
    return this.adapter.respondAuthorization(
      taskId,
      authorizationId,
      decision,
      options,
    )
  }

  respondInput(taskId, inputRequestId, response, options = {}) {
    return this.adapter.respondInput(taskId, inputRequestId, response, options)
  }

  subscribe(listener) {
    return this.adapter.subscribe(listener)
  }

  canRecoverDelegatedWork(task) {
    return this.adapter.canRecoverDelegatedWork?.(task) === true
  }

  recoverDelegatedWork(task, options = {}) {
    if (!this.adapter.recoverDelegatedWork) {
      throw new AgentError('当前后台 Agent 不支持恢复第三层 Session', {
        protocol: this.protocol,
      })
    }
    return this.adapter.recoverDelegatedWork(task, options)
  }

  uiUrl(options = {}) {
    return this.adapter.uiUrl?.(options.ownerId) || Promise.resolve(null)
  }

  close() {
    return this.adapter.close()
  }
}

export function createAgentClient(options = {}) {
  const protocol = options.protocol ?? config.agentProtocol
  if (protocol === 'llm') {
    const backend = {
      ...(config.backends?.llm || {}),
      ...(options.backends?.llm || {}),
    }
    return new AgentClient({
      adapter: createLlmBackendAdapter({
        timeoutMs: options.timeoutMs ?? config.agentTimeoutMs,
        ...backend,
        ...(options.llmFetch ? { fetchImpl: options.llmFetch } : {}),
      }),
    })
  }
  if (protocol === 'muse') {
    const backend = {
      ...(config.backends?.muse || {}),
      ...(options.backends?.muse || {}),
    }
    return new AgentClient({
      adapter: createMuseBackendAdapter({
        permissionMode: options.permissionMode ?? config.backendPermissionMode,
        timeoutMs: options.timeoutMs ?? config.agentTimeoutMs,
        ...backend,
        ...(options.museClientFactory
          ? { clientFactory: options.museClientFactory }
          : {}),
      }),
    })
  }
  return new AgentClient({
    adapter: createAcpBackendAdapter({ ...options, protocol }),
  })
}

let sharedAgent = null

function requireAgent() {
  if (!sharedAgent) {
    if (!config.agentProtocol) {
      throw new AgentError('当前未配置后台 Agent', {
        protocol: '',
      })
    }
    sharedAgent = createAgentClient()
  }
  return sharedAgent
}

export const agent = {
  get enabled() {
    return Boolean(config.agentProtocol)
  },
  get protocol() {
    return config.agentProtocol || null
  },
  get label() {
    return config.agentProtocol ? requireAgent().label : '仅前台聊天'
  },
  describe: () => config.agentProtocol
    ? requireAgent().describe()
    : {
        enabled: false,
        protocol: null,
        kind: null,
        label: '仅前台聊天',
        status: 'not_configured',
        capabilities: {
          backendUi: false,
        },
      },
  health: () => config.agentProtocol
    ? requireAgent().health()
    : Promise.resolve({
        enabled: false,
        ok: true,
      status: 'not_configured',
    }),
  status: (taskId, options = {}) => config.agentProtocol
    ? requireAgent().status(taskId, options)
    : {
        enabled: false,
        ok: true,
        status: 'not_configured',
        code: 'NOT_CONFIGURED',
      },
  start: (options = {}) => requireAgent().start(options),
  submit: (work, options = {}) => requireAgent().submit(work, options),
  cancel: (taskId, options = {}) => requireAgent().cancel(taskId, options),
  update: (taskId, input, options = {}) => requireAgent().update(taskId, input, options),
  respondAuthorization: (
    taskId,
    authorizationId,
    decision,
    options = {},
  ) => requireAgent().respondAuthorization(
    taskId,
    authorizationId,
    decision,
    options,
  ),
  respondInput: (
    taskId,
    inputRequestId,
    response,
    options = {},
  ) => requireAgent().respondInput(taskId, inputRequestId, response, options),
  subscribe: listener => requireAgent().subscribe(listener),
  canRecoverDelegatedWork: task => config.agentProtocol
    ? requireAgent().canRecoverDelegatedWork(task)
    : false,
  recoverDelegatedWork: (task, options = {}) =>
    requireAgent().recoverDelegatedWork(task, options),
  uiUrl: (options = {}) => requireAgent().uiUrl(options),
  close: () => {
    const current = sharedAgent
    sharedAgent = null
    return current ? current.close() : Promise.resolve()
  },
}
