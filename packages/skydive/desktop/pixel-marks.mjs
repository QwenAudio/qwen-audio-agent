// Keep model coordinates in the same screenshot space as click/drag. Convert
// only after checking the complete batch, so invalid input leaves old ink intact.
const colors = {
  red:'#ff4141', orange:'#ff951a', yellow:'#ffde32', green:'#24d572',
  cyan:'#14ddff', blue:'#438aff', purple:'#ad68ff', pink:'#ff609b',
  magenta:'#fa49ea', white:'#ffffff', black:'#101216', gray:'#8c929f',
}

function integer(value, min, max, name) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw Error(`${name} must be an integer in ${min}–${max}`)
  }
  return value
}

// SuperDrive's compact stroke format uses independent 0..1000 axes.
// Keep these normalized until the final conversion to desktop points.
function parseStrokes(program) {
  if (program.length > 16000) throw Error('Drawing exceeds 16000 characters')
  const lines = program.split(/\r?\n|\\n/).map(line => line.trim()).filter(Boolean)
  if (!lines.length || lines.length > 128) throw Error('Expected 1–128 strokes')
  return lines.map(line => {
    const [name, size, ...pairs] = line.split(/\s+/)
    if (!/^\d{1,2}$/.test(size) || pairs.length < 2 || pairs.length > 128) throw Error('Invalid stroke')
    const points = pairs.flatMap(pair => {
      if (!/^\d{1,4},\d{1,4}$/.test(pair)) throw Error('Expected x,y')
      return pair.split(',').map(Number)
    })
    if (!points.some((value, i) => value !== points[i % 2])) throw Error('Empty stroke')
    return { color: name.toLowerCase(), width: Number(size), points }
  })
}

export function markCounts(marks) {
  const boxes = marks.filter(mark => mark.box).length
  return { count: marks.length, strokes: marks.length - boxes, boxes,
    callouts: marks.filter(mark => mark.text).length }
}

export function updateMarks(previous, command, view) {
  if (command.op === 'clear_annotations') return { marks:[], seconds:0 }
  const explain = command.op === 'explain_screen'
  const box = explain || command.op === 'annotate_screen'
  if (!box && command.op !== 'draw_screen') throw Error('Invalid drawing operation')
  if (command.action === 'clear') return { marks: [], seconds: 0 }
  const { action='add', duration_seconds=box ? 30 : 0 } = command
  if (!['show','add'].includes(action)) throw Error('Use show or add')
  const seconds = integer(duration_seconds,0,120,'duration_seconds')
  const compact = !box && typeof command.strokes === 'string'
  const batch = compact ? parseStrokes(command.strokes)
    : box ? command.boxes ?? [command] : command.strokes
  if (!Array.isArray(batch) || !batch.length || batch.length > (box ? 12 : 128)) {
    throw Error(box ? 'Provide 1–12 boxes' : 'Provide 1–128 strokes')
  }
  const marks = action === 'add' ? previous.slice() : []
  const {w,h} = view
  const {width,height} = compact ? {width:1000,height:1000} : view
  for (const item of batch) {
    const { id, color=box ? 'cyan':'blue', width:weight=4 } = item
    if (id != null && (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,48}$/.test(id))) throw Error('Invalid mark id')
    const ink = Object.hasOwn(colors,color) ? colors[color] : color
    if (typeof ink !== 'string' || !/^#[0-9a-f]{6}$/i.test(ink)) throw Error('Use a named color or #RRGGBB')
    const points = box ? [item.x,item.y,item.x2,item.y2] : item.points
    if (!Array.isArray(points) || points.length < 4 || points.length > 256 || points.length % 2) {
      throw Error('Use 2–128 points as [x1,y1,x2,y2,...]')
    }
    const coords = Array.from(points,(n,index)=> index%2
      ? integer(n,0,height,'y')*h/height : integer(n,0,width,'x')*w/width)
    if (box && (coords[2]<=coords[0] || coords[3]<=coords[1])) throw Error('Expected top left then bottom right')
    const mark = { id, box, ink, coords, weight:integer(weight,1,24,'width') }
    if (explain || (box && item.text !== undefined)) {
      const text = typeof item.text === 'string' ? item.text.trim().replace(/\s+/gu,' ') : ''
      if (!text || Array.from(text).length > 100) throw Error('Provide 1–100 characters of explanation')
      mark.text = text
    }
    const index = id ? marks.findIndex(m=>m.id===id) : -1
    if (index >= 0) marks[index] = mark
    else marks.push(mark)
  }
  if (marks.length>128) throw Error('Clear or replace marks before adding more')
  return { marks, seconds }
}
