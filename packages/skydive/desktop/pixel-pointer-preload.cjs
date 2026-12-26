const { ipcRenderer } = require('electron')
window.addEventListener('DOMContentLoaded', () => {
  const tip = document.getElementById('tip')
  let motion
  const at = (x,y) => `translate3d(${x}px,${y}px,0)`
  ipcRenderer.on('pointer', (_, { x, y, from, kind }) => {
    if (kind === 'clear') {
      motion?.cancel()
      tip.style.opacity = '0'
      document.querySelectorAll('.pulse').forEach(n => n.remove())
      return
    }
    const dest = at(x,y)
    if (kind === 'move') {
      // The OS cursor may have moved independently. Continue from the visible
      // animation, or its last endpoint even after the overlay was hidden.
      let origin = tip.style.transform
      if (motion?.playState === 'running') origin = getComputedStyle(tip).transform
      if (!origin && from && (from.x || from.y)) origin = at(from.x,from.y)
      motion?.cancel()
      if (origin && origin !== 'none' && origin !== dest) {
        motion = tip.animate([{transform:origin}, {transform:dest}],
          {duration:135,easing:'cubic-bezier(.18,.78,.32,1)'})
      }
    }
    if (kind === 'drag') motion?.cancel()
    tip.style.transform = dest
    tip.style.opacity = '1'
    if (kind === 'click') {
      const ring = document.createElement('div')
      ring.className = 'pulse'
      // Layout fixes the center. CSS scale would also scale a transform translation.
      ring.style.left = x+'px'
      ring.style.top = y+'px'
      document.body.insertBefore(ring,tip)
      ring.onanimationend = () => ring.remove()
    }
  })
})

function drawCallout(ctx, {coords,ink,text}, obstacles) {
  const [x,y,x2,y2] = coords
  const cx = (x+x2)/2, cy = (y+y2)/2
  const margin = 16, gap = 56, lineHeight = 23
  const limit = Math.min(264,innerWidth-2*margin-32)
  ctx.font = '600 16px -apple-system, "PingFang SC", sans-serif'
  ctx.textBaseline = 'middle'
  const lines = []
  let line = ''
  for (const {segment} of new Intl.Segmenter().segment(text)) {
    if (line && ctx.measureText(line+segment).width > limit) {
      lines.push(line)
      line = ''
    }
    line += segment
  }
  lines.push(line)
  const w = Math.ceil(Math.max(...lines.map(l=>ctx.measureText(l).width)))+32
  const h = lines.length*lineHeight+20
  const clamp = (v,max)=>Math.max(margin,Math.min(v,max-margin))
  const left = clamp(cx-w/2,innerWidth-w)
  const top = clamp(cy-h/2,innerHeight-h)
  // Each candidate joins the center of a target edge to the facing card edge.
  const candidates = [
    [x2+gap,top,x2,cy,0,h/2],
    [x-gap-w,top,x,cy,w,h/2],
    [left,y2+gap,cx,y2,w/2,0],
    [left,y-gap-h,cx,y,w/2,h],
  ].filter(([l,t])=>l>=margin && t>=margin && l+w<=innerWidth-margin && t+h<=innerHeight-margin)
  if (!candidates.length) {
    // A nearly full-screen target has no room outside. Lead inward instead.
    const t = clamp(y+gap,innerHeight-h)
    candidates.push([left,t,cx,y,w/2,0])
  }
  const overlap = ([l,t])=>obstacles.reduce((sum,[a,b,c,d])=>sum+
    Math.max(0,Math.min(l+w,c+8)-Math.max(l,a-8))*
    Math.max(0,Math.min(t+h,d+8)-Math.max(t,b-8)),0)
  const [l,t,sx,sy,dx,dy] = candidates.sort((a,b)=>overlap(a)-overlap(b))[0]
  obstacles.push([l,t,l+w,t+h])
  ctx.beginPath()
  ctx.moveTo(sx,sy)
  ctx.lineTo(l+dx,t+dy)
  ctx.strokeStyle = '#101218ce'
  ctx.lineWidth = 5
  ctx.stroke()
  ctx.strokeStyle = ink
  ctx.lineWidth = 2.5
  ctx.stroke()
  ctx.beginPath()
  ctx.arc(sx,sy,4,0,2*Math.PI)
  ctx.fillStyle = ink
  ctx.fill()
  ctx.beginPath()
  ctx.roundRect(l,t,w,h,11)
  ctx.fillStyle = '#111927f7'
  ctx.fill()
  ctx.lineWidth = 2
  ctx.stroke()
  ctx.fillStyle = '#ffffff'
  lines.forEach((value,i)=>ctx.fillText(value,l+16,t+10+(i+0.5)*lineHeight))
}

window.addEventListener('DOMContentLoaded', () => {
  const canvas = document.getElementById('ink')
  ipcRenderer.on('ink', (_, {id, marks}) => {
    const dpr = window.devicePixelRatio
    canvas.width = Math.round(innerWidth*dpr)
    canvas.height = Math.round(innerHeight*dpr)
    const ctx = canvas.getContext('2d')
    ctx.scale(dpr,dpr)
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'
    for (const {coords,box,weight,ink} of marks) {
      const [x,y,x2,y2] = coords
      ctx.beginPath()
      if (box) ctx.roundRect(x,y,x2-x,y2-y,5)
      else {
        ctx.moveTo(x,y)
        for (let i=2;i<coords.length;i+=2) ctx.lineTo(coords[i],coords[i+1])
      }
      ctx.lineWidth = weight + (box ? 3 : 1.5)
      ctx.strokeStyle = box ? '#101218ce' : '#10121870'
      ctx.stroke()
      ctx.lineWidth = weight
      ctx.strokeStyle = ink
      ctx.stroke()
    }
    const obstacles = marks.filter(m=>m.box).map(m=>m.coords)
    const boxes = obstacles.length
    const callouts = marks.filter(m=>m.text)
    for (const mark of callouts) drawCallout(ctx,mark,obstacles)
    if (id) requestAnimationFrame(()=>ipcRenderer.send('ink-rendered',id,marks.length,boxes,callouts.length))
  })
})
