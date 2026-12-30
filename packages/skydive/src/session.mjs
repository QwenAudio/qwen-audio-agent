import { randomUUID } from 'node:crypto'

export function frameLimit(value, fallback) {
  const n = Number(value ?? fallback)
  if (!Number.isInteger(n) || n < 1 || n > 32) throw Error('Expected 1 to 32 frames')
  return n
}

// A conversation can outlive a particular agent or transport.
export class ComputerConversation {
  history = []
  ids = { fastSessionId: randomUUID(), slowSessionId: randomUUID() }

  constructor({ reason = 'first_instruction', fastFrames, slowFrames } = {}) {
    this.reason = reason
    this.fast = new ComputerSession(frameLimit(fastFrames, 5))
    this.slow = new ComputerSession(frameLimit(slowFrames, 10))
  }
}

export class DesktopConversationStore {
  constructor({ fastFrames, slowFrames } = {}) {
    this.fastFrames = fastFrames
    this.slowFrames = slowFrames
  }

  select(ownerId, sessionId, logger) {
    if (this.current && (this.current.ownerId !== ownerId || this.current.sessionId !== sessionId)) {
      this.reset('new_session', logger)
    }
    if (!this.current) {
      const { fastFrames, slowFrames, reason } = this
      this.current = { ownerId, sessionId, memory: new ComputerConversation({ fastFrames, slowFrames, reason }) }
    }
    return this.current.memory
  }

  reset(reason, logger) {
    this.reason = reason
    if (!this.current) return
    const { memory } = this.current
    this.current = null
    memory.fast.clear()
    memory.slow.clear()
    memory.history.length = 0
    logger?.info('computer_use.session_reset', { ...memory.ids, reason })
  }
}

// One journal per brain. Text never points to image bytes:
// evicting an image leaves its timestamp, coordinates and action index intact.
export class ComputerSession {
  constructor(limit = 5) { this.limit = limit }

  #events = []
  #images = new Map()

  record(event) {
    this.#events.push({ role: 'user', text: JSON.stringify(event) })
  }

  reply(decision) {
    this.#events.push({ role: 'assistant', text: JSON.stringify(decision) })
  }

  observe(frame) {
    const { width, height, time, x, y, actionCount } = frame
    const id = this.#events.length
    this.record({ observation: { width, height, time, cursorX: x, cursorY: y, actionCount } })
    this.#images.set(id, frame)
    if (this.#images.size > this.limit) this.#images.delete(this.#images.keys().next().value)
  }

  get latestObservationIndex() {
    return [...this.#images.keys()].at(-1)
  }

  snapshot(request, since) {
    // Build an immutable request view. A slow request may still be reading
    // its images while more actions and observations arrive.
    const messages = []
    const append = (text, image) => {
      if (messages.at(-1)?.role !== 'user') messages.push({ role: 'user', content: [] })
      const parts = messages.at(-1).content
      if (parts.at(-1)?.type === 'text') parts.at(-1).text += '\n' + text
      else parts.push({ type: 'text', text })
      if (image) parts.push({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + image.data } })
    }
    const frames = []
    for (let i = since ?? 0; i < this.#events.length; i++) {
      const { role, text } = this.#events[i]
      if (role === 'assistant') {
        // A focused review carries the original proposal explicitly. Do not
        // replay it or earlier, superseded quick replies as assistant turns.
        if (since === undefined) messages.push({ role, content: text })
        continue
      }
      const image = this.#images.get(i)
      if (image) frames.push(image)
      append(text, image)
    }
    append(JSON.stringify(request))
    return { messages, frames }
  }

  clear() {
    this.#images.clear()
    this.#events.length = 0
  }
}
