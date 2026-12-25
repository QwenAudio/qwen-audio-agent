import test from 'node:test'
import assert from 'node:assert/strict'
import { updateMarks, markCounts } from '../../desktop/src/pixel-marks.mjs'
import { PixelStream } from '../src/voice/pixel-stream.mjs'

const view = {width:800,height:500,w:1600,h:1000}
const box = {x:50,y:100,x2:120,y2:160,id:'b'}
const first = updateMarks([],{op:'annotate_screen',boxes:[box]},view)

test('boxes and line paths use screenshot pixels, add or update by ID, clear independently',()=>{
  assert.equal(first.seconds,30)
  assert.deepEqual(first.marks[0].coords,[100,200,240,320])
  const both = updateMarks(first.marks,{op:'draw_screen',strokes:[
    {points:[0,0,300,200,800,500],color:'#0066ff'},
  ]},view)
  assert.equal(both.seconds,0)
  assert.deepEqual(both.marks[1].coords,[0,0,600,400,1600,1000])
  const changed = updateMarks(both.marks,{op:'annotate_screen',action:'add',boxes:[{...box,x:40}]},view)
  assert.equal(changed.marks.length,2)
  assert.equal(changed.marks[0].coords[0],80)
  assert.deepEqual(updateMarks(changed.marks,{op:'clear_annotations'}).marks,[])
})

test('out-of-range and incomplete batches leave the previous layer intact',()=>{
  for (const points of [[0,0,1],[0,0,801,1],[20,30,9,-1]]) {
    assert.throws(()=>updateMarks(first.marks,{op:'draw_screen',action:'add',strokes:[
      {points:[0,0,10,0]}, {points},
    ]},view))
    assert.equal(first.marks.length,1)
  }
  assert.throws(()=>updateMarks([],{op:'annotate_screen',boxes:[{...box,x2:0}]},view))
})

test('only clearing is allowed without capture and render receipts reach Pi',async()=>{
  const received=[]
  const stream = new PixelStream({call:async a=>{received.push(a.op);return {count:1}}},()=>{},assert.fail)
  await stream.action({op:'clear_annotations'})
  await assert.rejects(stream.action({op:'annotate_screen'}))
  assert.deepEqual(received,['clear_annotations'])
  await assert.rejects(stream.action({op:'explain_screen'}))
  await stream.start()
  try {
    assert.equal((await stream.action({op:'draw_screen'})).count,1)
    assert.equal((await stream.action({op:'annotate_screen'})).count,1)
    assert.equal((await stream.action({op:'explain_screen'})).count,1)
  } finally {await stream.stop()}
})

test('a callout replaces the matching box with a single scaled and validated mark',()=>{
  const command = {...box,op:'explain_screen',text:'  开始测试\n 按钮 '}
  const {marks,seconds} = updateMarks(first.marks,command,view)
  assert.equal(seconds,30)
  assert.deepEqual(marks,[{...first.marks[0],text:'开始测试 按钮'}])
  for (const text of [undefined,12,'  ','字'.repeat(101)]) {
    assert.throws(()=>updateMarks(marks,{...command,text},view),/explanation/)
  }
  assert.equal(updateMarks(marks,{...command,text:'🟢'.repeat(100),id:'next'},view).marks.length,2)
})

test('SuperDrive lines use normalized axes while callouts stay in screenshot pixels', () => {
  const strokes = 'red 5 0,0 500,500 1000,0\n#88aaff 2 1000,0 0,1000'
  const drawing = updateMarks(first.marks, { op: 'draw_screen', action: 'show', strokes }, view)
  assert.equal(drawing.seconds, 0)
  assert.deepEqual(drawing.marks.map(m => m.coords), [[0,0,800,500,1600,0], [1600,0,0,1000]])
  const next = updateMarks(drawing.marks, { op: 'explain_screen', boxes: [
    { ...box, text: '说明' }, { ...box, id: 'c', x: 70, text: '对比' },
  ] }, view)
  assert.equal(next.marks.length, 4)
  assert.deepEqual(next.marks[2].coords, [100,200,240,320])
  assert.equal(next.marks[3].text, '对比')
  assert.deepEqual(updateMarks(next.marks, { op: 'draw_screen', action: 'clear' }, view).marks, [])
})

test('invalid SuperDrive batches cannot replace existing marks', () => {
  const line = 'green 2 0,0 500,300'
  for (const strokes of [line + '\nred 2 1,1', 'red 25 1,1 5,5', 'red 1 0,0 1001,2',
    'blue 2 2,2 2,2', Array(129).fill(line).join('\n')]) {
    assert.throws(() => updateMarks(first.marks, { op: 'draw_screen', action: 'show', strokes }, view))
    assert.equal(first.marks.length, 1)
  }
  assert.equal(updateMarks([], { op: 'draw_screen', action: 'add',
    strokes: Array(12).fill(line).join('\n') }, view).marks.length, 12)
})

test('a complete multi-stroke drawing is accepted beyond the first six strokes', () => {
  const line = 'black 4 100,100 400,300'
  for (const n of [7, 10, 13, 128]) {
    const strokes = Array(n).fill(line).join('\n')
    assert.equal(updateMarks([], { op: 'draw_screen', action: 'show', strokes }, view).marks.length, n)
  }
  const escaped = [line, line].join('\\n')
  assert.equal(updateMarks([], { op: 'draw_screen', strokes: escaped }, view).marks.length, 2)
})

test('overlay totals distinguish callouts from strokes and replacement', () => {
  const draw = {op:'draw_screen',strokes:'red 3 10,10 50,50'}
  const old = updateMarks(first.marks,{op:'explain_screen',...box,text:'example'},view)
  const next = updateMarks(old.marks,draw,view)
  assert.deepEqual(markCounts(next.marks),{count:2,boxes:1,callouts:1,strokes:1})
  assert.deepEqual(markCounts(updateMarks(next.marks,{...draw,action:'show'},view).marks),
    {count:1,boxes:0,callouts:0,strokes:1})
})
