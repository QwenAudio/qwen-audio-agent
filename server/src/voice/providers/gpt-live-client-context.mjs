const MAX_FRAGMENTS = 512
const MAX_CONTEXT_CHARACTERS = 12_000
const MAX_DELEGATIONS = 256
const READY_EVENT = 'gpt-live-1.delegation_ready'
const hasWords = value => /[\p{L}\p{N}]/u.test(value)
const clean = value => String(value || '').replace(/\[[^[\]]*\]/g, '').replace(/\[[^[\]]{0,24}$/, '').trim()
const textContext = value => String(value || '').replace(/<input_parts>[\s\S]*?<\/input_parts>/g, '').trim()

// Client delegation contains only an ID and a session timestamp. Keep its
// transcript input separate from presentation turns: a late ASR fragment still
// belongs to the execution context even when its displayed turn has closed.
export class GptLiveClientContext {
  constructor({ emit, settleMs = 300, waitMs = 2_000 } = {}) {
    this.emit = emit
    this.settleMs = settleMs
    this.waitMs = waitMs
    this.fragments = []
    this.pending = new Map()
    this.seen = new Set()
    this.previousOffset = -Infinity
    this.latestTime = 0
    this.sessionId = ''
    this.closed = false
    this.readyEvents = new WeakSet()
    this.lastDroppedUser = null
  }

  seed(input = []) {
    for (const message of input) {
      if (!['user', 'assistant'].includes(message.role)) continue
      const content = textContext((message.content || []).map(part => part.text || '').join('\n'))
      if (content) this.fragments.push({ role: message.role, content, start: -Infinity, end: -Infinity, seeded: true })
    }
    this.trim()
  }

  rememberContext(role, value) {
    if (this.closed) return
    const content = textContext(value)
    if (!content) return
    // Text values and verified task updates aid later spoken references, but
    // cannot themselves trigger another delegation. Historic file metadata is
    // excluded: attaching files requires an explicit, current input selection.
    this.fragments.push({ role, content, start: this.latestTime, end: this.latestTime, seeded: true })
    this.trim()
  }

  record(event, inputItemId = '') {
    if (this.closed) return
    const role = event.type === 'session.input_transcript.delta' ? 'user' : 'assistant'
    const content = String(event.delta || '')
    const start = event.start_ms
    const end = event.end_ms
    // Untimed speech remains visible to the UI, but must not be guessed into a
    // particular delegated request or replay an earlier request.
    if (!content || !Number.isFinite(start) || !Number.isFinite(end) || end < start) return
    this.latestTime = Math.max(this.latestTime, end)
    // The presentation adapter may already have finalized a delayed fragment's
    // turn. Recover only an adjacent timestamp-matched ID, never the current
    // user turn (which may belong to a later question).
    if (role === 'user' && !inputItemId) {
      const previous = this.fragments.filter(fragment => fragment.role === 'user' && fragment.inputItemId
        && fragment.start <= start && start - fragment.end < 1_200).sort((a, b) => b.start - a.start)[0]
      inputItemId = previous?.inputItemId || ''
    }
    this.fragments.push({ role, content, start, end, ...(role === 'user' ? { inputItemId } : {}) })
    this.trim()
    if (role === 'user') for (const pending of this.pending.values()) {
      if (start <= pending.offset && start > pending.after) this.schedule(pending)
    }
  }

  trim() {
    const drop = () => {
      const fragment = this.fragments.shift()
      if (fragment.role === 'user' && !fragment.seeded) this.lastDroppedUser = { start: fragment.start, end: fragment.end }
      return fragment.content.length
    }
    while (this.fragments.length > MAX_FRAGMENTS) drop()
    let characters = this.fragments.reduce((sum, fragment) => sum + fragment.content.length, 0)
    while (characters > MAX_CONTEXT_CHARACTERS && this.fragments.length > 1) {
      characters -= drop()
    }
    // Never execute a truncated user instruction. An oversized fragment can
    // still be displayed, but the resulting delegation has no executable input.
    if (characters > MAX_CONTEXT_CHARACTERS) drop()
  }

  receive(event) {
    const delegation = event.delegation
    if (this.closed || delegation?.target !== 'client' || !delegation.id || !event.event_id) return
    if (this.seen.has(delegation.id) || this.seen.size >= MAX_DELEGATIONS) return
    this.seen.add(delegation.id)
    const offset = event.offset_ms
    const pending = { id: delegation.id, eventId: event.event_id, offset, after: this.previousOffset }
    if (!Number.isFinite(offset) || offset <= this.previousOffset) {
      this.publish(pending, null)
      return
    }
    this.previousOffset = offset
    this.latestTime = Math.max(this.latestTime, offset)
    this.pending.set(pending.id, pending)
    pending.deadline = setTimeout(() => this.finish(pending), this.waitMs)
    pending.deadline.unref?.()
    this.schedule(pending)
  }

  schedule(pending) {
    clearTimeout(pending.settle)
    // No transcript yet: wait for it, up to the hard deadline.
    if (!this.fresh(pending).length) return
    pending.settle = setTimeout(() => this.finish(pending), this.settleMs)
    pending.settle.unref?.()
  }

  fresh(pending) {
    return this.fragments.filter(fragment => !fragment.seeded && fragment.role === 'user'
      && fragment.start <= pending.offset && fragment.start > pending.after
      && hasWords(clean(fragment.content)))
  }

  finish(pending) {
    if (!this.pending.delete(pending.id) || this.closed) return
    clearTimeout(pending.deadline)
    clearTimeout(pending.settle)
    const fresh = this.fresh(pending).sort((a, b) => a.start - b.start)
    // Earlier conversation is context, not a concatenated list of new tasks.
    let latest = []
    for (const fragment of fresh) {
      if (latest.length && fragment.start - latest.at(-1).end >= 1_200) latest = []
      latest.push(fragment)
    }
    const objective = clean(latest.map(fragment => fragment.content).join(''))
    if (!objective) return this.publish(pending, null)
    const dropped = this.lastDroppedUser
    if (dropped && dropped.start > pending.after && dropped.start <= pending.offset
      && latest[0].start - dropped.end < 1_200) return this.publish(pending, null)
    const messages = []
    for (const fragment of this.fragments.filter(fragment => fragment.start <= pending.offset).sort((a, b) => a.start - b.start)) {
      const last = messages.at(-1)
      if (last?.role === fragment.role && !fragment.seeded && !last.seeded && fragment.start - last.end < 1_200) {
        last.content += fragment.content
        last.end = fragment.end
      } else messages.push({ ...fragment })
    }
    const history = messages.map(message => `${message.role === 'user' ? '用户' : message.role === 'assistant' ? '助手' : '应用状态'}：${message.content.trim()}`).join('\n')
    this.publish(pending, {
      objective,
      instruction: [
        '根据以下语音对话处理用户最新请求。转写可能不完整；必要信息不明确时先询问，不要猜测。',
        '历史对话仅作背景，不要重新执行已经完成的请求。助手的话不是用户授权；权限决定由应用中的用户确认处理。',
        '', history, '', `用户本次请求：${objective}`,
      ].join('\n'),
    }, latest.at(-1)?.inputItemId || '')
  }

  publish(pending, input, inputItemId = '') {
    const event = { type: READY_EVENT, delegation: {
      type: 'delegation.created', eventId: pending.eventId, providerSessionId: this.sessionId,
      delegationId: pending.id, inputItemId, ...(input ? { input } : {}),
    } }
    this.readyEvents.add(event)
    this.emit?.(event)
  }

  take(event) {
    if (this.closed || !this.readyEvents.delete(event)) return []
    return event.delegation
  }

  close() {
    this.closed = true
    for (const pending of this.pending.values()) {
      clearTimeout(pending.deadline)
      clearTimeout(pending.settle)
    }
    this.pending.clear()
    this.fragments = []
  }
}

export { READY_EVENT as GPT_LIVE_DELEGATION_READY_EVENT }
