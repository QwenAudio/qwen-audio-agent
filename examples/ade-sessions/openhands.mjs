import { isIPv4 } from 'node:net'
import { z } from 'zod'

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024
const MAX_REPLY_LENGTH = 2_000
const REQUEST_TIMEOUT_MS = 10_000
const WRITABLE_STATES = new Set(['idle', 'running', 'finished'])
const REJECTED_STATUSES = new Set([400, 401, 403, 404, 405, 409, 422])

// Agent Server v1.73.1. Keep credentials, prompts, hooks, and tool output out of MCP results.
const sessionId = z.guid()
const cursorId = z.string().min(1).max(2048)
const conversation = z.object({
  id: sessionId,
  title: z.string().nullish(),
  execution_status: z.string(),
  updated_at: z.iso.datetime({ offset: true, local: true }).max(64).nullish(),
  archived_at: z.string().nullish(),
  workspace: z.object({ working_dir: z.string().nullish() }).nullish(),
  runtime_info: z.object({ runtime_status: z.string() }).nullish(),
})
const page = z.object({ items: z.array(conversation).max(100), next_page_id: cursorId.nullish() })
const lastReply = z.object({ response: z.string() })
const receipt = z.object({ success: z.literal(true) })

/** Only send the configured session key to a fixed server, preserving its ingress path. */
function conversationRoot(baseUrl) {
  const url = typeof baseUrl === 'string' ? URL.parse(baseUrl) : null
  if (!url || url.username || url.password || /[?#\\]/.test(baseUrl)) {
    throw new Error('Invalid OpenHands Agent Server URL')
  }
  const local = url.hostname === 'localhost' || url.hostname === '[::1]'
    || (isIPv4(url.hostname) && url.hostname.startsWith('127.'))
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error('OpenHands requires HTTPS or a loopback HTTP server')
  }
  return url.href.replace(/\/+$/, '') + '/api/conversations'
}

/** Enforce the byte limit on the decoded stream even for compressed or chunked bodies. */
async function readJson(response, schema) {
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > MAX_RESPONSE_BYTES) throw new Error('OpenHands response too large')
    chunks.push(chunk)
  }
  return schema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
}

/** Expose only the minimal metadata needed to recognize and address a conversation. */
function session(row) {
  const workspace = row.workspace?.working_dir?.split(/[\\/]/).filter(Boolean).at(-1)
  const state = row.execution_status
  return {
    id: row.id,
    title: row.title?.trim() || 'Untitled conversation',
    state,
    kind: 'chat',
    ...(workspace && { workspace }),
    ...(row.updated_at && { updatedAt: row.updated_at }),
    canSend: WRITABLE_STATES.has(state) && row.archived_at == null
      && (!row.runtime_info || row.runtime_info.runtime_status === 'available'),
  }
}

/**
 * Connect to the V1 Agent Server REST API, with an optional X-Session-API-Key.
 * The caller rechecks the session and authorizes the message before calling send.
 *
 * @param {object} options Trusted server configuration.
 * @param {string} options.baseUrl Agent Server origin, optionally with an ingress path.
 * @param {string} [options.sessionKey] Server-scoped API key.
 * @returns {object} Operations for listing, reading, and messaging conversations.
 */
export function createOpenHands({ baseUrl, sessionKey } = {}) {
  const root = conversationRoot(baseUrl)
  if (sessionKey != null && (typeof sessionKey !== 'string' || /[^!-~]/.test(sessionKey))) {
    throw new Error('Invalid OpenHands session key')
  }

  async function request(path, schema, signal, message) {
    const sending = message !== undefined
    try {
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      const response = await fetch(root + path, {
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        method: sending ? 'POST' : 'GET',
        headers: {
          ...(sessionKey && { 'X-Session-API-Key': sessionKey }),
          ...(sending && { 'Content-Type': 'application/json' }),
        },
        body: sending ? JSON.stringify({
          role: 'user', content: [{ type: 'text', text: message }], run: true,
        }) : undefined,
      })
      if (!response.ok) {
        await response.body?.cancel()
        // The event endpoint saves the message before attempting to acquire a run slot.
        if (sending && response.status === 429) return { delivery: 'stored' }
        if (sending && REJECTED_STATUSES.has(response.status)) return { delivery: 'rejected' }
        throw new Error('OpenHands request failed')
      }
      const result = await readJson(response, schema)
      return sending ? { delivery: 'accepted' } : result
    } catch {
      // Never surface HTTP bodies, URL details, abort reasons or validation errors.
      throw new Error(sending ? 'OpenHands delivery is unconfirmed' : 'OpenHands read failed')
    }
  }

  return {
    async list({ limit = 20, cursor, signal } = {}) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100
        || (cursor != null && !cursorId.safeParse(cursor).success)) {
        throw new Error('Invalid OpenHands page')
      }
      const params = new URLSearchParams({ limit: String(limit), sort_order: 'UPDATED_AT_DESC' })
      if (cursor) params.set('page_id', cursor)
      const result = await request('/search?' + params, page, signal)
      return {
        sessions: result.items.map(session),
        ...(result.next_page_id && { nextCursor: result.next_page_id }),
      }
    },

    async read(id, { signal } = {}) {
      if (!sessionId.safeParse(id).success) throw new Error('Invalid OpenHands conversation ID')
      const row = await request('/' + id, conversation, signal)
      if (row.id !== id) throw new Error('OpenHands conversation mismatch')
      // Agent Server extracts both finish-tool replies and ordinary assistant messages.
      const { response } = await request(`/${id}/agent_final_response`, lastReply, signal)
      const reply = response.trim().slice(0, MAX_REPLY_LENGTH).replace(/[\uD800-\uDBFF]$/, '')
      return { ...session(row), ...(reply && { reply }) }
    },

    async send(id, message, { steer, signal } = {}) {
      if (steer) throw new Error('OpenHands does not guarantee in-turn steering')
      if (!sessionId.safeParse(id).success || typeof message !== 'string' || !message.trim()
        || message.includes('\0') || message.trimStart().startsWith('/')) {
        throw new Error('Invalid OpenHands message or conversation ID')
      }
      return request(`/${id}/events`, receipt, signal, message)
    },
  }
}
