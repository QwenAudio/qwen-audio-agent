import { randomUUID } from '../../shared/runtime-crypto.mjs'

// The Gateway SDK sends JSON text frames, including base64 audio. Keep one
// ordered write queue per socket, including during native bridge backpressure.
class PinnedSocket extends EventTarget {
  readyState = 0
  pendingBytes = 0
  nativeBytes = 0
  drainTimer = null
  drainPollPending = false
  writes = Promise.resolve()

  constructor(plugin, options) {
    super()
    this.plugin = plugin
    this.id = randomUUID()
    this.connect(options).catch(() => this.finish(1006))
  }

  async connect(options) {
    const listener = await this.plugin.addListener('socketEvent', event => {
      if (event.id !== this.id || this.readyState === 3) return
      if (event.type === 'open') {
        this.readyState = 1
        this.dispatchEvent(new Event('open'))
      } else if (event.type === 'message') {
        this.dispatchEvent(new MessageEvent('message', { data: event.text }))
      } else if (event.type === 'close') this.finish(event.code)
    })
    if (this.readyState === 3) return listener.remove()
    this.listener = listener
    await this.plugin.open({ ...options, id: this.id })
    if (this.readyState === 3) await this.plugin.close({ id: this.id })
  }

  send(text) {
    if (this.readyState !== 1) throw new Error('Socket is closed')
    const size = new TextEncoder().encode(text).length
    this.pendingBytes += size
    this.writes = this.writes.then(async () => {
      try {
        if (this.readyState !== 1) return
        const result = await this.plugin.send({ id: this.id, text })
        // Android returns the bytes still queued in OkHttp; iOS resolves only
        // when the send completes. Move bytes between queues, never count both.
        if (this.readyState === 1) this.nativeBytes = result?.bufferedAmount || 0
      } finally {
        this.pendingBytes -= size
      }
    }).catch(() => this.close(1006)).finally(() => this.scheduleDrainPoll())
  }

  get bufferedAmount() {
    return this.readyState === 3 ? 0 : this.pendingBytes + this.nativeBytes
  }

  scheduleDrainPoll() {
    if (this.readyState !== 1 || this.nativeBytes === 0) {
      clearTimeout(this.drainTimer)
      this.drainTimer = null
      return
    }
    if (this.drainTimer !== null || this.drainPollPending) return
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null
      this.drainPollPending = true
      // Serialize samples with sends: a sample must not include an in-flight
      // bridge write whose bytes are still counted in pendingBytes.
      this.writes = this.writes.then(async () => {
        if (this.readyState !== 1 || this.nativeBytes === 0) return
        const result = await this.plugin.getBufferedAmount({ id: this.id })
        if (this.readyState === 1) this.nativeBytes = result.bufferedAmount
      }).catch(() => this.close(1006)).finally(() => {
        this.drainPollPending = false
        this.scheduleDrainPoll()
      })
    }, 50)
    this.drainTimer.unref?.()
  }

  close(code = 1000) {
    if (this.readyState === 3) return
    void this.plugin.close({ id: this.id }).catch(() => {})
    this.finish(code)
  }

  finish(code = 1006) {
    if (this.readyState === 3) return
    this.readyState = 3
    this.nativeBytes = 0
    clearTimeout(this.drainTimer)
    this.drainTimer = null
    void this.listener?.remove()
    this.dispatchEvent(Object.assign(new Event('close'), { code }))
  }
}

export function pinnedTransport(plugin, { gatewayUrl, fingerprint }) {
  function checked(url, protocol) {
    const target = new URL(url)
    if (target.protocol !== protocol || target.host !== new URL(gatewayUrl).host
      || target.username || target.password) throw new Error('Unexpected LAN Gateway destination')
    return target.href
  }
  return {
    async fetch(url, init) {
      const result = await plugin.request({
        url: checked(url, 'https:'), fingerprint,
        method: init.method || 'GET', headers: Object.fromEntries(new Headers(init.headers)),
        body: init.body,
      })
      return new Response([204, 205, 304].includes(result.status) ? null : result.body, {
        status: result.status, headers: result.headers,
      })
    },
    socket(url, protocols) {
      return new PinnedSocket(plugin, { url: checked(url, 'wss:'), protocols, fingerprint })
    },
  }
}
