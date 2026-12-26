import { randomUUID } from 'node:crypto'

// A session-specific RPC channel over the embedded Gateway's Electron port.
// An operation with an uncertain outcome is never retried.
export function desktopChannel(port, { released, active }) {
  const id = randomUUID()
  let seq = 0
  const requests = new Map()
  function receive({ data }) {
    if (data?.type !== 'pixel-reply' || data.id !== id) return
    const request = requests.get(data.seq)
    if (data.error) request?.reject(Object.assign(new Error(data.error), { code: data.errorCode }))
    else request?.resolve(data.value)
  }
  port.on('message', receive)
  return {
    async call(action) {
      // A quick mute/unmute or reconnect can replace the agent before the
      // previous host has acknowledged stop. Never overlap desktop leases.
      if (action.op === 'start') await released
      if (!['release_inputs', 'stop'].includes(action.op) && !active()) {
        throw new Error('Desktop session inactive')
      }
      const key = ++seq
      const request = Promise.withResolvers()
      requests.set(key, request)
      const timer = setTimeout(() => request.reject(new Error('Desktop timeout')), 5000)
      try {
        port.postMessage({ type: 'pixel-request', id, seq: key, action })
        return await request.promise
      } finally {
        clearTimeout(timer)
        requests.delete(key)
      }
    },
    close() {
      port.off('message', receive)
      for (const request of requests.values()) request.reject(new Error('Disconnected'))
    },
  }
}
