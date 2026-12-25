import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

export function desktopChannel(port) {
  const id = randomUUID()
  let seq = 0
  const requests = new Map()
  function receive({ data }) {
    if (data?.type !== 'pixel-reply' || data.id !== id) return
    const req = requests.get(data.seq)
    if (!req) return
    if (data.error) req.reject(Error(data.error))
    else req.resolve(data.value)
  }
  port.on('message',receive)
  return {
    async call(action) {
      const key = ++seq
      let timer
      try {
        return await new Promise((resolve,reject)=>{
          requests.set(key,{resolve,reject})
          timer = setTimeout(()=>reject(Error('Desktop timeout')),5000)
          port.postMessage({ type:'pixel-request',id,seq:key,action })
        })
      } finally { clearTimeout(timer); requests.delete(key) }
    },
    close() {
      port.off('message',receive)
      for (const r of requests.values()) r.reject(Error('Disconnected'))
    },
  }
}

// Frames are transient, never inserted in the persisted Pi conversation.
export class PixelStream {
  active = false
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
    this.timer = setInterval(()=>this.capture('timer'),250)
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
    if (!this.active) throw Error('Call computer_mode(start) first')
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
