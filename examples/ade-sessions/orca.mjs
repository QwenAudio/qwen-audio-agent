import childProcess from 'node:child_process'
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import { z } from 'zod'

const PREFIX = 'orca_session_id:'
const REQUEST_TIMEOUT_MS = 8_000
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024
const MAX_REPLY_LENGTH = 2_000
const HISTORY_LIMIT = 20

// Orca v1.4.291 src/shared/agent-conversations/agent-conversation-contracts.ts.
// JSON uses bare IDs, including older non-UUID IDs. Terminal handles are separate.
const sessionId = z.string().regex(/^(?!term_|structworker_)[A-Za-z0-9_-]{8,128}$/)
const kind = z.enum(['chat', 'terminal'])
const state = z.enum(['working', 'blocked', 'waiting', 'done'])
const row = z.object({
  orcaSessionId: sessionId.nullable(), kind, state,
  hostId: z.string().optional(), workspace: z.string(), updatedAt: z.number(),
  repo: z.string().optional(), worktreeId: z.string().optional(),
  title: z.string().nullable(), agent: z.string().nullable(),
})
const listing = z.object({ agents: z.array(row), truncated: z.boolean() })
const location = z.object({ orcaSessionId: sessionId, kind, places: z.array(row) })
const history = z.object({
  orcaSessionId: sessionId, kind, source: z.enum(['chat', 'transcript']),
  state: state.optional(), limited: z.boolean(),
  entries: z.array(z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('message'), role: z.string(), text: z.string() }),
    z.object({ kind: z.literal('tool'), name: z.string() }),
    z.object({ kind: z.enum(['approval', 'question']), pending: z.boolean() }),
    z.object({ kind: z.literal('error'), text: z.string() }),
  ])),
})
const nonempty = z.string().min(1)
const admission = z.object({
  status: z.literal('accepted'),
  receipt: z.object({
    v: z.literal(1), kind: z.literal('chat'), orcaSessionId: sessionId, requestId: z.guid(),
    delivery: z.enum(['admitted_queued', 'admitted_submitted']),
    chat: z.object({
      sessionId: nonempty, operationId: nonempty, fingerprint: nonempty, epoch: nonempty, fence: z.number(),
    }),
  }),
})

function validateAddress(id) {
  if (typeof id !== 'string' || !id.startsWith(PREFIX) || !sessionId.safeParse(id.slice(PREFIX.length)).success) {
    throw new Error('Invalid Orca session address.')
  }
}

function isLocal(place) {
  return place.hostId === undefined || place.hostId === 'local'
}

function session(place) {
  const { orcaSessionId, kind, state, workspace, updatedAt } = place
  const project = place.repo?.split(/[\\/]/).filter(Boolean).at(-1)
  return {
    id: PREFIX + orcaSessionId, title: place.title || place.agent || workspace,
    state, workspace: project && project !== workspace ? project + ' / ' + workspace : workspace, updatedAt, kind,
    workspaceId: place.worktreeId,
    canSend: kind === 'chat' && !orcaSessionId.startsWith('bot-group-'),
  }
}

/**
 * Creates a local Orca CLI adapter for listing, reading and messaging sessions.
 * @param {object} options Configuration with an optional executable path in command.
 * @returns {object} Session operations scoped to this computer.
 */
export function createOrca({ command = process.platform === 'linux' ? 'orca-ide' : 'orca' } = {}) {
  async function run(args, schema, signal) {
    if (signal?.aborted) throw new Error('Orca request cancelled.')
    try {
      const stdout = await new Promise((resolve, reject) => {
        childProcess.execFile(command, ['agent', ...args, '--environment', 'local', '--json'], {
          env: getDefaultEnvironment(), shell: false, signal, encoding: 'utf8', windowsHide: true,
          timeout: REQUEST_TIMEOUT_MS, maxBuffer: MAX_RESPONSE_BYTES,
        }, (error, output) => error ? reject(error) : resolve(output))
      })
      return z.object({ ok: z.literal(true), result: schema }).parse(JSON.parse(stdout)).result
    } catch {
      // Process errors can echo the entire message, CLI output and environment paths.
      throw new Error('Orca is unavailable or returned an invalid response.')
    }
  }

  async function show(id, signal) {
    validateAddress(id)
    const result = await run(['show', id], location, signal)
    if (PREFIX + result.orcaSessionId !== id || !result.places.length
      || result.places.some(p => !isLocal(p) || p.kind !== result.kind || p.orcaSessionId !== result.orcaSessionId)) {
      throw new Error('Orca session is unavailable or changed.')
    }
    return session(result.places.sort((a, b) => b.updatedAt - a.updatedAt)[0])
  }

  return {
    async list({ limit = 20, cursor = '0', signal } = {}) {
      const offset = typeof cursor === 'string' ? Number(cursor) : NaN
      if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset)
        || offset < 0 || String(offset) !== cursor) {
        throw new Error('Invalid Orca page.')
      }
      const { agents, truncated } = await run(['list'], listing, signal)
      const unique = new Map()
      for (const place of agents.sort((a, b) => b.updatedAt - a.updatedAt)) {
        if (place.orcaSessionId && isLocal(place) && !unique.has(place.orcaSessionId)) {
          unique.set(place.orcaSessionId, session(place))
        }
      }
      const sessions = [...unique.values()].slice(offset, offset + limit)
      const next = offset + sessions.length
      return {
        sessions,
        ...(next < unique.size && { nextCursor: String(next) }),
        ...(truncated && { truncated: true }),
      }
    },

    async read(id, { signal } = {}) {
      const target = await show(id, signal)
      const result = await run(['read', id, '--limit', String(HISTORY_LIMIT)], history, signal)
      if (PREFIX + result.orcaSessionId !== id || result.kind !== target.kind
        || result.source !== (target.kind === 'chat' ? 'chat' : 'transcript')) {
        throw new Error('Orca session changed while reading.')
      }
      // A chat keeps its root ID across /clear. Stop at the system divider.
      const latest = result.entries.findLast(entry =>
        entry.kind === 'message' && (entry.role === 'system' || entry.role === 'assistant'))
      if (latest?.role === 'assistant' && latest.text) {
        target.reply = latest.text.slice(0, MAX_REPLY_LENGTH).replace(/[\uD800-\uDBFF]$/, '')
      }
      if (result.entries.some(entry => entry.pending)) target.canSend = false
      return target
    },

    async send(id, message, { steer = false, signal } = {}) {
      if (typeof message !== 'string' || !message.trim() || message.includes('\0')
        || message.trimStart().startsWith('/') || typeof steer !== 'boolean') {
        throw new Error('Invalid Orca message.')
      }
      const target = await show(id, signal)
      if (!target.canSend) throw new Error('This Orca session cannot receive messages.')
      // --text= keeps even a leading -- inside one argument on older Orca versions.
      const args = ['send', id, '--text=' + message, ...(steer ? ['--now'] : [])]
      try {
        const { receipt } = await run(args, admission, signal)
        if (PREFIX + receipt.orcaSessionId !== id) throw new Error('Orca receipt mismatch.')
        // Admission proves neither that --now steered a turn nor that a reply exists.
        return {
          delivery: receipt.delivery === 'admitted_queued' ? 'queued' : 'submitted',
          requestId: receipt.requestId,
        }
      } catch {
        throw new Error('Orca delivery is unconfirmed. Do not retry automatically.')
      }
    },
  }
}
