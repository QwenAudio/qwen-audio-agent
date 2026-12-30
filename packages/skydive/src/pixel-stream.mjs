import { setTimeout as sleep } from 'node:timers/promises'

export class PixelStream {
  active = false
  pollUntil = Infinity
  latestFrame = null
  epoch = 0
  constructor(host, wake, onError) { Object.assign(this,{host,wake,onError}) }
  async start() {
    if (this.active) return
    const epoch = ++this.epoch
    await this.host.call({op:'start'})
    if (epoch !== this.epoch) return
    this.active = true
    await this.capture('start')
    if (!this.active) throw Error('Unable to capture the primary display')
    this.timer = setInterval(() => {
      if (performance.now() < this.pollUntil) this.capture('timer')
    }, 250)
  }
  async stop() {
    clearInterval(this.timer)
    this.epoch++
    this.active = false
    this.latestFrame = null
    this.pending = null
    await this.host.call({op:'stop'}).catch(()=>{})
  }
  async action(a,signal) {
    signal?.throwIfAborted()
    if (a.op === 'clear_annotations') return this.host.call(a)
    if (!this.active) throw Error('Desktop stream is not active')
    if (a.op === 'wait') {
      if (!Number.isInteger(a.ms) || a.ms<0 || a.ms>5000) throw Error('wait expects 0–5000 ms')
      await sleep(a.ms,undefined,{signal})
      return
    }
    if (!['move','click','drag','scroll','press','hold','release','hotkey','text','annotate_screen','draw_screen','explain_screen'].includes(a.op)) throw Error('Invalid action')
    return this.host.call(a)
  }
  async capture(reason) {
    if (!this.active) return
    if (reason==='user') this.latestFrame = null
    // Coalesce overlapping timer ticks. Events get a fresh capture after any in-flight frame.
    if (this.pending) {
      if (reason==='timer') return
      if (this.next!=='user') this.next = reason
      return this.pending
    }
    const epoch = this.epoch
    this.pending = (async()=>{
      try {
        do {
          this.next = null
          const frame = await this.host.call({op:'frame'})
          if (epoch!==this.epoch) return
          if (!this.next) this.latestFrame = {...frame,reason}
          if (reason==='timer') this.wake()
          reason = this.next
        } while (reason && this.active)
        // A monitor can use this capture without consuming the fast lane's frame.
        return this.latestFrame
      } catch (error) {
        if (epoch===this.epoch) { this.onError(error); await this.stop() }
      } finally { if (epoch===this.epoch) this.pending=null }
    })()
    return this.pending
  }
  async drain() {
    await this.pending
    const frame = this.latestFrame
    this.latestFrame = null
    return frame ? [frame] : []
  }
}
