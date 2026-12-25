import { randomUUID } from 'node:crypto'
import { frameLimit } from '../../../shared/computer-settings.mjs'

// One desktop conversation survives transport and controller replacement.
export class ComputerConversation {
  history = []
  fast = new ComputerSession(frameLimit(process.env.QWEN_AUDIO_COMPUTER_FAST_FRAMES, 5))
  slow = new ComputerSession(frameLimit(process.env.QWEN_AUDIO_COMPUTER_SLOW_FRAMES, 10))
  ids = { fastSessionId: randomUUID(), slowSessionId: randomUUID() }
  constructor(reason = 'first_instruction') { this.reason = reason }
}

export class DesktopConversationStore {
  select(ownerId, sessionId, logger) {
    if (this.current && (this.current.ownerId !== ownerId || this.current.sessionId !== sessionId)) {
      this.reset('new_session', logger)
    }
    if (!this.current) this.current = { ownerId, sessionId, memory: new ComputerConversation(this.reason) }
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

  snapshot(request) {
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
    this.#events.forEach(({ role, text }, index) => {
      if (role === 'assistant') messages.push({ role, content: text })
      else append(text, this.#images.get(index))
    })
    append(JSON.stringify(request))
    return { messages, frames: [...this.#images.values()] }
  }

  clear() {
    this.#images.clear()
    this.#events.length = 0
  }
}
