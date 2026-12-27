import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { z } from 'zod'

const REQUEST_TIMEOUT_MS = 10_000
const MAX_REPLY_LENGTH = 2_000
const REFUSALS = new Set(['capability_denied', 'runtime_mode_escalation_denied', 'thread_not_sendable'])
const WRITABLE_STATES = new Set([
  'idle', 'preparing', 'starting', 'queued', 'running', 'completed', 'cancelled', 'interrupted', 'failed', 'rolled_back',
])

// Project only the necessary fields from T3's orchestratorMcp thread contracts.
const id = z.string().min(1)
const index = z.int().nonnegative()
const thread = z.object({
  threadId: id, title: z.string(), status: id, projectId: id, updatedAt: z.string(),
  readOnly: z.boolean().optional(), movedTo: z.object({}).optional(),
  archivedAt: z.string().optional(), waitingForInput: z.boolean().optional(),
})
const page = z.object({ threads: z.array(thread), nextCursor: index.nullable() })
const detail = z.object({
  thread: thread.extend({
    archived: z.boolean(), pendingRequestCount: index, pendingQuestionRequestIds: z.array(id).optional(),
  }),
  items: z.array(z.object({
    position: index, type: z.string(), text: z.string().nullish(),
    visibility: z.string().optional(), sourceThreadId: id.optional(), subagentId: id.optional(),
  })),
})
const receipt = z.object({
  threadId: id, runId: id, delivery: z.enum(['started', 'queued', 'steered']), read: z.boolean().optional(),
})

function session(row) {
  const blocked = row.readOnly || row.movedTo || row.archivedAt || row.archived
    || row.waitingForInput || row.pendingRequestCount || row.pendingQuestionRequestIds?.length
  return {
    id: row.threadId, title: row.title, state: row.status, workspace: row.projectId, updatedAt: row.updatedAt,
    canSend: WRITABLE_STATES.has(row.status) && !blocked,
  }
}

// One cancelled request must not cancel a concurrent caller's handshake.
async function ready(connection, signal) {
  if (!signal) return connection
  let cancel
  const aborted = new Promise((_, reject) => {
    cancel = () => reject(new Error('Cancelled'))
    signal.addEventListener('abort', cancel, { once: true })
  })
  try {
    return await Promise.race([connection, aborted])
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

/**
 * Connect to T3 Code's outside-agent MCP through an operator-authorized stdio bridge.
 * @param {{command: string, args?: string[]}} options Local executable and literal arguments.
 * @returns {object} Thread list, read, send and close operations sharing one lazy MCP client.
 */
export function createT3({ command, args = [] } = {}) {
  if (typeof command !== 'string' || !command.trim()
    || !Array.isArray(args) || args.some(arg => typeof arg !== 'string')) {
    throw new Error('Invalid T3 bridge configuration')
  }
  let client
  let connection
  let closed = false

  async function connect() {
    const next = new Client({ name: 'qwen-audio-agent-t3', version: '1.0.0' })
    client = next
    const reset = () => {
      if (client !== next) return
      client = undefined
      connection = undefined
    }
    next.onclose = reset
    try {
      await next.connect(new StdioClientTransport({ command, args, stderr: 'ignore' }), { timeout: REQUEST_TIMEOUT_MS })
      return next
    } catch {
      await next.close()
      reset()
      throw new Error('T3 bridge unavailable')
    }
  }

  async function call(name, params, schema, signal) {
    try {
      if (closed || signal?.aborted) throw new Error()
      connection ??= connect()
      const active = await ready(connection, signal)
      if (closed || signal?.aborted) throw new Error()
      const options = { timeout: REQUEST_TIMEOUT_MS, signal }
      const result = await active.callTool({ name, arguments: params }, undefined, options)
      const data = result.structuredContent ?? JSON.parse(result.content[0].text)
      if (!result.isError) return schema.parse(data)
      // T3 can return a structured refusal inside a text block. Do not relay its raw message.
      if (name === 't3_thread_send' && data?._tag === 'OrchestratorMcpFailure' && REFUSALS.has(data.code)) {
        return { delivery: 'rejected', reason: data.code }
      }
      throw new Error()
    } catch {
      // MCP, JSON and schema errors can contain credentials, prompts or raw transcripts.
      throw new Error('T3 request failed')
    }
  }

  return {
    async list({ limit = 5, cursor, signal } = {}) {
      if (typeof cursor === 'string' && /^\d+$/u.test(cursor)) cursor = Number(cursor)
      if (!Number.isInteger(limit) || limit < 1 || limit > 100 || (cursor != null && !index.safeParse(cursor).success)) {
        throw new Error('Invalid T3 page')
      }
      const result = await call('t3_thread_list', {
        allProjects: true, includeSubagents: false, limit, ...(cursor != null && { cursor }),
      }, page, signal)
      return {
        sessions: result.threads.map(session),
        ...(result.nextCursor != null && { nextCursor: result.nextCursor }),
      }
    },

    async read(threadId, { signal } = {}) {
      if (!id.safeParse(threadId).success) throw new Error('Invalid T3 thread ID')
      const { thread, items } = await call('t3_thread_read', {
        threadId, view: 'messages', limit: 20, runLimit: 1, maxCharsPerItem: MAX_REPLY_LENGTH,
      }, detail, signal)
      if (thread.threadId !== threadId) throw new Error('T3 thread changed')
      // Forks can include inherited replies from another thread.
      const last = items.filter(item => item.type === 'assistant_message' && item.text?.trim()
        && !item.subagentId && (!item.visibility || item.visibility === 'local')
        && (!item.sourceThreadId || item.sourceThreadId === threadId))
        .sort((a, b) => b.position - a.position)[0]
      const reply = last && Array.from(last.text.slice(0, 2 * MAX_REPLY_LENGTH)).slice(0, MAX_REPLY_LENGTH).join('')
      return { ...session(thread), ...(reply && { reply }) }
    },

    async send(threadId, message, { steer = false, signal } = {}) {
      if (!id.safeParse(threadId).success || typeof message !== 'string' || !message.trim()) {
        throw new Error('Invalid T3 message or thread ID')
      }
      const requestId = randomUUID()
      const result = await call('t3_thread_send', {
        threadId, message, mode: steer ? 'steer' : 'queue', clientRequestId: requestId,
      }, receipt, signal)
      if (result.delivery === 'rejected') return result
      if (result.threadId !== threadId) throw new Error('T3 thread changed')
      const { delivery, read, runId } = result
      return { delivery, requestId, runId, ...(delivery === 'steered' && read != null && { read }) }
    },

    async close() {
      closed = true
      await client?.close()
    },
  }
}
