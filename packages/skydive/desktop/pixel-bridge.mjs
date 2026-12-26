import { createServer } from 'node:net'
import { createInterface } from 'node:readline'
import { mkdtempSync,rmSync } from 'node:fs'
import { join,resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'

// A per-launch private socket carries only validated desktop commands, never images.
export function inputBridge(onReady,onOverlayChange) {
  const dir = mkdtempSync(join(tmpdir(),'qinput-'))
  const path = join(dir,'input.sock')
  const pending = new Map()
  let lastCounts, closingReason
  let socket, seq=0, ready=false
  const server=createServer(conn=>{
    if (socket) return conn.destroy()
    socket=conn
    server.close()
    conn.on('error',()=>conn.destroy())
    conn.on('close',()=>{
      ready=false
      if (lastCounts?.count) onOverlayChange?.({source:'system',reason:closingReason || 'helper_closed',
        before:lastCounts,after:{count:0,strokes:0,boxes:0,callouts:0},removed:lastCounts.count})
      for(const p of pending.values()) p.reject(Error('Input helper closed'))
      pending.clear()
    })
    createInterface({input:conn}).on('line',line=>{
      const msg=JSON.parse(line)
      if (msg.ready) { ready=true; onReady?.(msg.granted); return }
      const p=pending.get(msg.id)
      if (msg.overlayChange) {
        const change = { ...msg.overlayChange, source:p?.source || 'system', requestId:msg.id }
        lastCounts = change.after
        if (p) p.change = change
        onOverlayChange?.(change)
        return
      }
      if (!p) return
      if (msg.error) p.reject(Object.assign(Error(msg.error), { code: msg.errorCode }))
      else if (p.change) p.resolve({...msg.value,overlayChange:p.change})
      else p.resolve(msg.value ?? msg.granted)
    })
  })
  server.listen(path,()=>{
    const entry=fileURLToPath(new URL('./pixel-helper.cjs',import.meta.url))
    execFile('/usr/bin/open',['-g','-n',resolve(process.execPath,'../../..'),'--args',
      '--user-data-dir='+join(dir,'profile'),entry,path],err=>{
      if(err) server.close()
    })
  })
  async function request(a,view,source='model') {
    if (!ready) throw Error('Input helper unavailable')
    const id=++seq
    let timer
    try {
      return await new Promise((resolve,reject)=>{
        pending.set(id,{resolve,reject,source})
        timer=setTimeout(()=>{socket.destroy();reject(Error('Input helper timeout'))},6000)
        socket.write(JSON.stringify({id,a,view})+'\n')
      })
    } finally { clearTimeout(timer);pending.delete(id) }
  }
  return {
    execute:request,
    release(keepPointer=false){if(ready) socket.write(JSON.stringify({a:{op:'reset',keepPointer}})+'\n')},
    async permission(requestAccess) {
      return await request({op:'permission',request:requestAccess}) ? 'granted':'not-determined'
    },
    close(reason='host_closed'){
      closingReason=reason
      socket?.destroy()
      server.close()
      rmSync(dir,{recursive:true,force:true,maxRetries:2})
    },
  }
}
