// Standalone macOS launch so input permission belongs to the visible Electron.app.
const {app, BrowserWindow, screen, ipcMain} = require('electron')
const {join} = require('node:path')
const {createConnection} = require('node:net')
const {createInterface} = require('node:readline')
const post = require('../dist/pixel-input.node')
const socket = createConnection(process.argv.at(-1))
let input, overlay, epoch = 0
app.setActivationPolicy('accessory')
socket.once('error',()=>socket.destroy())
socket.once('close',()=>{
  epoch++
  input?.release()
  app.quit()
})
app.whenReady().then(async()=>{
  const {createInput} = await import('./pixel-control.mjs')
  overlay = new BrowserWindow({
    // Capture coordinates start at the display origin. Without this flag
    // macOS clamps even a borderless window below the menu bar.
    enableLargerThanScreen:true,
    ...screen.getPrimaryDisplay().bounds, show:false, frame:false, transparent:true,
    focusable:false, hasShadow:false, skipTaskbar:true, resizable:false,
    webPreferences:{sandbox:true,contextIsolation:true,backgroundThrottling:false,
      preload:join(__dirname,'pixel-pointer-preload.cjs')},
  })
  overlay.setIgnoreMouseEvents(true)
  overlay.setAlwaysOnTop(true,'screen-saver')
  overlay.setVisibleOnAllWorkspaces(true,{visibleOnFullScreen:true})
  // Keep the overlay capturable so screen recordings include live annotations.
  await overlay.loadFile(join(__dirname,'pixel-pointer.html'))
  const {updateMarks,markCounts} = await import('./pixel-marks.mjs')
  let expiry, marks = [], pointerVisible = false
  function replaceMarks(next,reason,id,seconds=0) {
    const before = markCounts(marks)
    const retained = new Set(next)
    const removed = marks.filter(mark=>!retained.has(mark)).length
    marks = next
    if (!socket.destroyed && (id || removed)) {
      const overlayChange = {reason,before,after:markCounts(next),removed,durationSeconds:seconds}
      socket.write(JSON.stringify({id,overlayChange})+'\n')
    }
  }
  function scheduleExpiry() {
    clearTimeout(expiry)
    const deadline = Math.min(...marks.map(mark => mark.expiresAt || Infinity))
    if (!Number.isFinite(deadline)) return
    expiry = setTimeout(() => {
      replaceMarks(marks.filter(mark => !mark.expiresAt || mark.expiresAt > Date.now()),'expiry')
      overlay.webContents.send('ink',{marks})
      hideIfEmpty()
      scheduleExpiry()
    }, Math.max(0, deadline - Date.now()))
  }
  function hideIfEmpty() {
    if (!marks.length && !pointerVisible) overlay.hide()
  }
  function clearMarks(reason,id) {
    clearTimeout(expiry)
    replaceMarks([],reason,id)
    overlay.webContents.send('ink',{marks})
    hideIfEmpty()
  }
  screen.on('display-metrics-changed',()=>{
    clearMarks('display_changed')
    overlay.setBounds(screen.getPrimaryDisplay().bounds)
  })
  ipcMain.on('ink-rendered',(event,id,count,boxes,callouts)=>{
    if (event.sender === overlay.webContents && !socket.destroyed) {
      socket.write(JSON.stringify({id,value:{rendered:true,count,boxes,callouts,strokes:count-boxes}})+'\n')
    }
  })
  function draw(event) {
    if (!overlay.isVisible()) overlay.showInactive()
    overlay.webContents.send('pointer',event)
    pointerVisible = true
  }
  input = createInput(post,draw,()=>screen.getCursorScreenPoint())
  let work = Promise.resolve()
  createInterface({input:socket}).on('line',line=>{
    const {id,a,view} = JSON.parse(line)
    if (a.op==='reset') {
      epoch++
      input.release()
      if (a.keepPointer) return
      pointerVisible = false
      hideIfEmpty()
      overlay.webContents.send('pointer',{kind:'clear'})
      return
    }
    const now = epoch
    work = work.then(async()=>{
      try {
        if (a.op==='permission') {
          socket.write(JSON.stringify({id,granted:post(a.request?-1:0)})+'\n')
          return
        }
        if (now!==epoch) throw Error('Session changed')
        if (a.op==='clear_annotations') {
          clearMarks('explicit_clear',id)
          socket.write(JSON.stringify({id,value:{rendered:true,count:0,boxes:0,callouts:0,strokes:0}})+'\n')
          return
        }
        const display = screen.getPrimaryDisplay()
        if (!view || display.id!==view.display || display.size.width!==view.w || display.size.height!==view.h) throw Error('Display changed')
        if (a.op==='annotate_screen' || a.op==='draw_screen' || a.op==='explain_screen') {
          const next = updateMarks(marks,a,view)
          // Expire only this batch so a temporary callout cannot erase a drawing.
          const expiresAt = next.seconds ? Date.now() + next.seconds * 1000 : 0
          for (const mark of next.marks) {
            if (!marks.includes(mark)) mark.expiresAt = expiresAt
          }
          replaceMarks(next.marks,a.action==='show'?'replace':a.action==='clear'?'explicit_clear':'add',id,next.seconds)
          scheduleExpiry()
          if (!overlay.isVisible()) overlay.showInactive()
          overlay.webContents.send('ink',{id,marks})
          hideIfEmpty()
          return
        }
        await input.execute(a,view,()=>now===epoch && !socket.destroyed)
        socket.write(JSON.stringify({id})+'\n')
      } catch (err) {
        socket.write(JSON.stringify({id,error:err.message,errorCode:err.code})+'\n')
      }
    })
  })
  socket.write(JSON.stringify({ready:true,granted:post(0)})+'\n')
}).catch(()=>app.quit())
