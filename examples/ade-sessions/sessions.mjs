import { randomBytes } from 'node:crypto'

export const MAX_MESSAGE = 4_000
export const MAX_PAGE = 12
const MAX_TARGETS = 256
// Qwen caps structured data at 24 KiB and also includes a text copy in its tool result.
const MAX_PAGE_BYTES = 20_000
const TICKET_LIFETIME_MS = 2 * 60_000
const DELIVERIES = new Set([
  'accepted', 'started', 'submitted', 'queued', 'steered', 'stored', 'rejected',
])

function short(value, limit = 160) {
  return typeof value === 'string' ? value.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '') : undefined
}

function describe(target, session, canSend) {
  return {
    target,
    title: short(session.title),
    state: short(session.state, 64),
    kind: short(session.kind, 32),
    workspace: short(session.workspace),
    updatedAt: session.updatedAt,
    canSend,
  }
}

function identity(session) {
  return JSON.stringify([session.id, session.workspaceId, session.workspace, session.kind, session.title])
}

/** Keep provider cursors and complete routing IDs even when long titles require a shorter preview. */
function boundedPage(results, limit) {
  const page = { results }
  if (Buffer.byteLength(JSON.stringify(page)) <= MAX_PAGE_BYTES) return page
  for (const result of results) {
    for (const session of result.sessions ?? []) {
      session.title = short(session.title, 48)
      session.workspace = short(session.workspace, 32)
    }
  }
  if (Buffer.byteLength(JSON.stringify(page)) <= MAX_PAGE_BYTES) return page
  // Never let the client silently truncate a target or a page token.
  return { error: 'page_too_large', retryWithLimit: Math.max(1, Math.floor(limit / 2)) }
}

function receipt(result) {
  if (!DELIVERIES.has(result?.delivery)) return { delivery: 'unknown', retryable: false }
  return {
    delivery: result.delivery,
    ...(result.delivery === 'rejected' && result.reason && { reason: short(result.reason, 64) }),
    read: typeof result.read === 'boolean' ? result.read : undefined,
    requestId: short(result.requestId),
    runId: short(result.runId),
    retryable: false,
  }
}

/**
 * Bind messages to a previously listed, explicitly writable session.
 * Tickets prevent stale or duplicate sends. They do not provide user consent.
 *
 * @param {object} adapters Configured local ADE adapters keyed by provider.
 * @param {string[]} allowedTargets Exact provider-qualified targets enabled by the operator.
 * @returns {object} Three operations scoped to this stdio server process.
 */
export function createSessions(adapters, allowedTargets = []) {
  const providers = new Map(Object.entries(adapters))
  const writable = new Set(allowedTargets)
  const known = new Map()
  // A refresh can replace or evict a cached entry while its message is still in flight.
  const sending = new Set()

  async function list({ ade, cursor, query = '', limit = 5 }, signal) {
    if (cursor && !ade) return { error: 'choose_one_ade' }
    if (ade && !providers.has(ade)) return { error: 'not_configured' }
    const names = ade ? [ade] : [...providers.keys()]
    const search = query.trim().toLowerCase()
    const results = await Promise.all(names.map(async name => {
      try {
        const page = await providers.get(name).list({ limit, cursor, signal })
        const sessions = []
        for (const row of page.sessions.slice(0, limit)) {
          if (!row.id || typeof row.id !== 'string') continue
          if (search && ![row.title, row.workspace].some(v => v?.toLowerCase().includes(search))) continue
          const target = name + ':' + row.id
          const prior = known.get(target)
          // Keep only routing metadata, never transcripts or credentials.
          if (!prior || prior.identity !== identity(row)) {
            known.set(target, { name, id: row.id, identity: identity(row) })
          }
          if (known.size > MAX_TARGETS) known.delete(known.keys().next().value)
          sessions.push(describe(target, row, writable.has(target) && row.canSend === true))
        }
        return {
          ade: name,
          sessions,
          ...(page.nextCursor != null && { nextCursor: String(page.nextCursor) }),
          ...(page.truncated && { truncated: true }),
        }
      } catch {
        return { ade: name, error: 'unavailable' }
      }
    }))
    return boundedPage(results, limit)
  }

  async function read({ target }, signal) {
    const entry = known.get(target)
    if (!entry) return { error: 'list_first' }
    if (sending.has(target)) return { error: 'send_in_progress' }
    const reading = Symbol()
    entry.reading = reading
    delete entry.ticket
    try {
      const session = await providers.get(entry.name).read(entry.id, { signal })
      if (known.get(target) !== entry || entry.reading !== reading || identity(session) !== entry.identity) {
        return { error: 'target_changed' }
      }
      const canSend = writable.has(target) && session.canSend === true
      if (canSend) {
        entry.ticket = randomBytes(10).toString('hex')
        entry.expires = Date.now() + TICKET_LIFETIME_MS
      }
      return {
        ...describe(target, session, canSend),
        reply: short(session.reply, 2_000),
        ...(canSend && { ticket: entry.ticket }),
      }
    } catch {
      return { error: 'unavailable' }
    }
  }

  async function send({ target, message, ticket, steer = false }, signal) {
    if (!writable.has(target)) return { error: 'read_only' }
    const entry = known.get(target)
    if (!ticket || ticket !== entry?.ticket || Date.now() >= entry.expires) return { error: 'read_first' }
    if (sending.has(target)) return { error: 'send_in_progress' }
    if (!message?.trim() || message.length > MAX_MESSAGE || /^\s*\//u.test(message) || message.includes('\0')) {
      return { error: 'invalid_message' }
    }
    if (entry.name === 'openhands' && steer) return { error: 'steer_unsupported' }

    // Consume before awaiting I/O. Retrying an ambiguous delivery can run work twice.
    delete entry.ticket
    sending.add(target)
    const adapter = providers.get(entry.name)
    let dispatched = false
    try {
      const current = await adapter.read(entry.id, { signal })
      if (known.get(target) !== entry || current.canSend !== true || identity(current) !== entry.identity) {
        return { error: 'target_changed' }
      }
      signal?.throwIfAborted()
      dispatched = true
      const result = await adapter.send(entry.id, message, { steer, signal })
      return receipt(result)
    } catch {
      return dispatched ? receipt(null) : { error: 'unavailable' }
    } finally {
      sending.delete(target)
    }
  }

  return { list, read, send }
}
