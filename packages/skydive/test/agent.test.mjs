import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SkydiveAgent, PixelStream, DesktopConversationStore, createComputerModel, validateAction,
} from '../src/index.mjs'

const completed = { op: 'report', outcome: 'completed', text: 'verified' }
const click = { op: 'click', x: 3, y: 6 }
// The privacy sentinel must not be a possible substring of a random session UUID.
const frame = { width: 10, height: 10, data: 'c2t5ZGl2ZQ==' }

function setup(t, predict) {
  // Scripted foreground tests have a silent, independent observer.
  return withMonitor(t, input => input.periodic ? { op: 'progress' } : predict(input))
}

function withMonitor(t, infer) {
  const calls = [], deliveries = [], errors = []
  const host = {
    async call(action) {
      calls.push(action.op)
      if (action.op === 'frame') return { ...frame, time: calls.length }
    },
    close() {},
  }
  const c = new SkydiveAgent({ host, infer, publish: v => deliveries.push(v), onError: e => errors.push(e) })
  t.after(() => c.close())
  return { c, calls, deliveries, errors }
}

test('the agent keeps one pending sample and refreshes after an action', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const seen = []
  const { c, calls, errors } = setup(t, async ({ frame }) => {
    seen.push(frame.time)
    if (seen.length === 1) {
      t.mock.timers.tick(250)
      await Promise.resolve()
      t.mock.timers.tick(500)
    }
    return seen.length === 1 ? click : { op: 'done', text: 'finished' }
  })
  await c.submit('click once')
  assert.deepEqual(errors, [])
  assert.deepEqual(calls, ['start', 'frame', 'frame', 'click', 'frame', 'stop'])
  assert.deepEqual(seen, [2, 5])
})

test('a failed sample during a decision stops the pending click', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const ops = [], errors = []
  const host = { async call({ op }) {
    ops.push(op)
    if (op === 'frame' && ops.length > 2) throw Error('capture unavailable')
    return frame
  } }
  const c = new SkydiveAgent({
    host, onError: e => errors.push(e.message), publish() {},
    async infer({ periodic }) {
      if (periodic) return { op: 'progress' }
      t.mock.timers.tick(250)
      return click
    },
  })
  t.after(() => c.close())
  await c.submit('click once')
  assert.deepEqual(errors, ['capture unavailable'])
  assert.ok(!ops.includes('click'))
})

test('a pixel stream with a listener still polls until stopped', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let wakes = 0
  const stream = new PixelStream({ async call() { return frame } }, () => wakes++, assert.fail)
  await stream.start()
  await stream.drain()
  t.mock.timers.tick(250)
  const [sample] = await stream.drain()
  await stream.stop()
  t.mock.timers.tick(250)
  assert.equal(sample.reason, 'timer')
  assert.equal(wakes, 1)
})

test('an explicit checkpoint lets the slow model replan and report', async t => {
  const roles = [], times = []
  const decisions = [click, { op: 'check' }, { op: 'plan', text: 'try again' },
    { op: 'check' }, completed]
  const { c, calls, deliveries, errors } = setup(t, async input => {
    roles.push(input.role)
    times.push(input.frame.time)
    return decisions.shift()
  })
  await c.submit('open')
  assert.deepEqual(roles, ['fast', 'fast', 'slow', 'fast', 'slow'])
  assert.ok(times.every((x, i) => !i || x > times[i - 1]))
  assert.deepEqual(deliveries.map(d => d.phase), ['observing', 'running', 'checking', 'running', 'checking', 'reported'])
  assert.equal(deliveries.at(-1).text, 'verified')
  assert.ok(deliveries.every(d => !d.mode))
  assert.equal(calls.at(-1), 'stop')
  assert.deepEqual(errors, [])
})

for (const pendingRole of ['fast', 'slow']) {
  test('latest instruction preempts a non-cooperative ' + pendingRole + ' prediction', { timeout: 1500 }, async t => {
    const started = Promise.withResolvers(), release = Promise.withResolvers()
    const inputs = []
    const { c, calls, errors, deliveries } = setup(t, async input => {
      inputs.push(input)
      if (input.revision === 0) {
        if (input.role !== pendingRole) return { op: 'check' }
        started.resolve(input)
        return release.promise
      }
      assert.equal(input.history.at(-1).user, 'latest')
      if (input.role === 'slow') return completed
      return input.steps.length ? { op: 'check' } : { op: 'scroll', dy: 3 }
    })
    const pending = c.submit('original')
    const old = await started.promise
    assert.equal(old.signal.aborted, false)
    c.submit('new', { turnId: '3' })
    assert.equal(c.steer('latest', { turnId: '3' }), true)
    assert.equal(c.steer('latest', { turnId: '3' }), false)
    assert.equal(old.signal.aborted, true)
    await pending
    release.resolve(pendingRole === 'fast' ? click : { ...completed, text: 'stale' })
    await new Promise(resolve => setImmediate(resolve))
    const next = inputs.find(i => i.revision)
    assert.equal(next.role, 'fast')
    assert.equal(next.revision, 2)
    assert.ok(next.frame.time > old.frame.time)
    assert.deepEqual(calls.filter(op => ['start', 'click', 'scroll', 'stop'].includes(op)), ['start', 'scroll', 'stop'])
    assert.deepEqual(deliveries.filter(d => d.phase === 'reported').map(d => d.task), ['latest'])
    assert.deepEqual(errors, [])
  })
}

test('a user correction cuts short a long wait and clears the old plan', { timeout: 1500 }, async t => {
  const waiting = Promise.withResolvers()
  const { c, errors } = setup(t, async ({ role, revision, condition, steps }) => {
    if (revision) {
      assert.equal(condition, null)
      assert.ok(!steps.some(s => s.op === 'plan'))
      return role === 'slow' ? completed : { op: 'check' }
    }
    if (role === 'slow') return { op: 'plan', condition: 'old', text: 'wait' }
    if (!steps.length) return { op: 'check' }
    waiting.resolve()
    return { op: 'wait', ms: 5000 }
  })
  const pending = c.submit('old')
  await waiting.promise
  await new Promise(resolve => setImmediate(resolve))
  c.submit('new', { turnId: '2' })
  await pending
  assert.deepEqual(errors, [])
})

test('an already dispatched action finishes once before changing course', async t => {
  const sent = Promise.withResolvers(), finish = Promise.withResolvers()
  const { c, calls, errors } = setup(t, async ({ revision, role, steps }) => {
    if (!revision) return click
    assert.equal(steps[0].op, 'click')
    return role === 'slow' ? completed : { op: 'check' }
  })
  const call = c.host.call
  c.host.call = async action => {
    if (action.op === 'click') {
      sent.resolve()
      await finish.promise
    }
    return call(action)
  }
  const pending = c.submit('original')
  await sent.promise
  c.submit('change', { turnId: '2' })
  finish.resolve()
  await pending
  assert.equal(calls.filter(op => op === 'click').length, 1)
  assert.deepEqual(errors, [])
})

test('only a nonempty instruction can start work, and idle steer is ignored', async t => {
  const { c, calls } = setup(t, () => ({ op: 'idle' }))
  assert.equal(c.submit({ content: 'not text' }), undefined)
  assert.equal(c.submit('   '), undefined)
  assert.equal(c.steer('correction'), false)
  assert.deepEqual(calls, [])
  await c.submit('first instruction')
  assert.equal(c.running, false)
  assert.equal(c.steer('too late'), false)
  assert.deepEqual(c.history.map(item => item.user), ['first instruction'])
})

test('a fast report or a slow action fails closed', async t => {
  for (const path of [[{ op: 'report', text: 'fake' }], [{ op: 'ask' }, click]]) {
    const { c, calls, errors, deliveries } = setup(t, async () => path.shift())
    await c.submit('select')
    assert.equal(errors.length, 1)
    assert.ok(!deliveries.some(d => d.phase === 'reported'))
    assert.ok(!calls.includes('click'))
    assert.equal(calls.at(-1), 'stop')
  }
})

test('reject unknown tools and out-of-bounds coordinates', () => {
  for (const action of [{ op: 'shell' }, { ...click, x: -1 }, { ...click, y: 10 }]) {
    assert.throws(() => validateAction(action, frame))
  }
})

test('model requests route by role and use independent thinking settings', async () => {
  const requests = []
  const call = createComputerModel({ base: 'https://example.test/v1', key: 'test',
    fastModel: 'fast-m', slowModel: 'slow-m',
    request: async (url, init) => {
      requests.push(JSON.parse(init.body))
      return Response.json({ choices: [{ message: { content: '{"op":"check"}' } }] })
    },
  })
  for (const role of ['fast', 'slow']) await call({ role, frame, signal: new AbortController().signal })
  assert.deepEqual(requests.map(r => [r.model, r.enable_thinking]), [['fast-m', false], ['slow-m', true]])
})

test('late revisions of completed turns cannot renew control', async t => {
  const { c, calls } = setup(t, async () => ({ op: 'idle' }))
  await c.submit('first', { turnId: '1' })
  await c.submit('second', { turnId: '2' })
  await c.submit('first revision', { turnId: '1' })
  await c.submit('second', { turnId: '2' })
  assert.equal(calls.filter(x => x === 'start').length, 2)
})

test('cancel abandons pending work and allows a fresh command', { timeout: 1500 }, async t => {
  const started = Promise.withResolvers()
  const { c, calls, errors } = setup(t, async ({ history }) => {
    if (history.at(-1).user === 'cancel this') {
      started.resolve()
      return new Promise(() => {})
    }
    return { op: 'idle' }
  })
  c.submit('cancel this')
  await started.promise
  assert.equal(c.running, true)
  await c.cancel()
  assert.equal(c.running, false)
  assert.deepEqual(calls, ['start', 'frame', 'release_inputs', 'stop'])
  await c.submit('new instruction')
  assert.equal(calls.filter(op => op === 'start').length, 2)
  await c.close()
  assert.equal(c.submit('closed'), undefined)
  assert.deepEqual(errors, [])
})

test('long runs retain full text and bounded images and log safe timings', async t => {
  let actions = 0
  const logs = []
  const { c, errors } = setup(t, async ({ role, periodic, steps, messages, frames, onMetrics }) => {
    assert.ok(frames.length <= (role === 'fast' ? 5 : 10))
    if (actions === 40 && role === 'fast') {
      assert.equal(steps.length, 40)
      assert.equal(messages.filter(m => m.role === 'assistant').length, 40)
      assert.match(JSON.stringify(messages), /private input/)
    }
    onMetrics({ outputTokens: 9 })
    if (role === 'slow') {
      assert.equal(actions % 5, 0)
      return periodic ? { op: 'progress', summary: 'private result' } : completed
    }
    if (actions === 40) return { op: 'check' }
    actions++
    return actions === 1 ? { op: 'text', text: 'private input' } : { op: 'press', key: 'right' }
  })
  c.logger = { info: (event, fields) => logs.push({ event, ...fields }) }
  await c.submit('private speech')
  assert.deepEqual(errors, [])
  const rounds = logs.filter(l => l.event === 'computer_use.inference')
  const moves = logs.filter(l => l.event === 'computer_use.action')
  assert.equal(rounds.filter(l => !l.periodic).length, 42)
  assert.equal(moves.length, 40)
  assert.equal(moves.at(-1).key, 'right')
  assert.ok(rounds.every(l => l.inferenceMs >= 0 && (l.periodic || l.outputTokens === 9)))
  assert.ok(moves.every(l => l.actionMs >= 0 && l.status === 'ok'))
  assert.ok(logs.every(l => l.runId === logs[0].runId && l.elapsedMs >= 0))
  assert.equal(logs.at(-1).reason, 'completed')
  assert.equal(logs.at(-1).actionCount, 40)
  assert.doesNotMatch(JSON.stringify(logs), /private/)
  assert.ok(!JSON.stringify(logs).includes(frame.data))
})

test('failed requests and interrupted inferences record distinct exit reasons', async t => {
  const logs = []
  const { c } = setup(t, async () => { throw Error('computer_use HTTP 429') })
  c.logger = { info: (event, fields) => logs.push({ event, ...fields }) }
  await c.submit('one')
  assert.equal(logs.at(-1).reason, 'http_429')
  const started = Promise.withResolvers()
  c.infer = ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason))
    started.resolve()
  })
  c.submit('two', { turnId: '2' })
  await started.promise
  await c.close('emergency_stop')
  assert.equal(logs.at(-2).status, 'aborted')
  assert.equal(logs.at(-1).reason, 'emergency_stop')
})

test('repetition is dispatched unchanged and the slow decision ends work directly', async t => {
  const path = [click, click, click, click, click, { op: 'check' }, completed]
  const { c, calls, errors, deliveries } = setup(t, async () => path.shift())
  await c.submit('increase the value five times')
  assert.equal(calls.filter(op => op === 'click').length, 5)
  assert.deepEqual(errors, [])
  assert.equal(deliveries.at(-1).reason, 'completed')
})

test('idle during work delegates to the slow model and progress preserves the goal', async t => {
  const path = [click, { op: 'idle' }, { op: 'progress', condition: 'all items processed', text: 'one left' },
    { op: 'scroll', dy: 1 }, { op: 'check' }, completed]
  const inputs = []
  const { c, calls, deliveries, errors } = setup(t, async ({ role, condition }) => {
    inputs.push({ role, condition })
    return path.shift()
  })
  await c.submit('process the whole list')
  assert.deepEqual(errors, [])
  assert.ok(calls.includes('scroll'))
  assert.equal(inputs[2].role, 'slow')
  assert.equal(inputs.at(-1).condition, 'all items processed')
  assert.equal(deliveries.at(-1).phase, 'reported')
  assert.equal(deliveries.at(-1).lastFastDecision, 'check')
})

test('a request for user input pauses immediately without extra decisions', async t => {
  const path = [{ op: 'ask' }, { op: 'report', outcome: 'needs_input', text: 'Which item?' }]
  const { c, deliveries, errors } = setup(t, async () => path.shift())
  await c.submit('select an item')
  assert.deepEqual(errors, [])
  assert.equal(deliveries.at(-1).phase, 'paused')
  assert.equal(deliveries.at(-1).reason, 'needs_input')
})

test('a pending monitor does not stall actions or replace the fast prediction on progress', { timeout: 1500 }, async t => {
  const monitor = Promise.withResolvers()
  let actions = 0, samples = 0
  const { c, calls, deliveries, errors } = withMonitor(t, async ({ periodic, role, signal }) => {
    if (periodic) {
      samples++
      if (samples > 1) return new Promise(() => {})
      return monitor.promise
    }
    if (role === 'slow') return completed
    if (actions === 10) {
      monitor.resolve({ op: 'progress', summary: 'ten processed' })
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(signal.aborted, false)
      return { op: 'check' }
    }
    actions++
    return click
  })
  await c.submit('process items')
  assert.deepEqual(errors, [])
  assert.equal(samples, 2)
  assert.equal(calls.filter(op => op === 'click').length, 10)
  assert.ok(deliveries.some(d => d.summary === 'ten processed'))
})

test('monitor correction preempts a pending fast action without executing it', { timeout: 1500 }, async t => {
  const monitor = Promise.withResolvers()
  let count = 0
  let recheckMessages
  const { c, calls, errors } = withMonitor(t, async ({ periodic, role, steps, recheck, messages }) => {
    if (recheck) recheckMessages = messages
    if (periodic) return monitor.promise
    if (role === 'slow') return completed
    if (++count <= 5) return click
    if (count === 6) {
      monitor.resolve({ op: 'plan', text: 'check the result' })
      return new Promise(() => {})
    }
    assert.equal(steps.at(-1).op, 'plan')
    return { op: 'check' }
  })
  await c.submit('process items')
  assert.deepEqual(errors, [])
  assert.equal(calls.filter(op => op === 'click').length, 5)
  assert.equal(JSON.stringify(recheckMessages).match(/dispatched/g)?.length, 5)
})

test('stale terminal report refreshes asynchronously without blocking the new fast action', { timeout: 1500 }, async t => {
  const firstFrame = Promise.withResolvers(), refreshed = Promise.withResolvers()
  const { c, calls, errors, deliveries } = withMonitor(t, async ({ periodic, role, memory, frames }) => {
    if (periodic) {
      if (!memory.actionCount) return firstFrame.promise
      refreshed.resolve(frames.at(-1).actionCount)
      return new Promise(() => {})
    }
    assert.equal(role, 'fast')
    if (!memory.actionCount) return click
    firstFrame.resolve({ ...completed, text: 'stale' })
    assert.equal(await refreshed.promise, 1)
    return { op: 'done', text: 'verified' }
  })
  await c.submit('click once')
  assert.deepEqual(errors, [])
  assert.equal(calls.filter(op => op === 'click').length, 1)
  assert.deepEqual(deliveries.filter(d => d.phase === 'reported').map(d => d.text), ['verified'])
  assert.equal(deliveries.at(-1).lastFastDecision, 'done')
})

test('a late monitor cannot stop a newer user instruction', { timeout: 1500 }, async t => {
  const stale = Promise.withResolvers()
  let count = 0, monitorSignal
  const { c, errors, deliveries } = withMonitor(t, async ({ periodic, role, revision, signal }) => {
    if (periodic) {
      if (!revision) monitorSignal = signal
      return stale.promise
    }
    if (revision) {
      stale.resolve({ op: 'report', text: 'old result' })
      return role === 'slow' ? completed : { op: 'check' }
    }
    if (++count <= 5) return click
    queueMicrotask(() => c.submit('new instruction', { turnId: '2' }))
    return new Promise(() => {})
  })
  await c.submit('old')
  assert.equal(monitorSignal.aborted, true)
  assert.deepEqual(errors, [])
  assert.deepEqual(deliveries.filter(d => d.phase === 'reported').map(d => d.task), ['new instruction'])
})

test('busy observer skips backlog, retains the larger slow window and carries progress to fast memory', { timeout: 1500 }, async t => {
  const release = Promise.withResolvers()
  const samples = [], fast = []
  const { c, errors } = withMonitor(t, async ({ frames, memory, role, periodic }) => {
    const ids = frames.map(f => f.actionCount)
    if (periodic) {
      samples.push(ids)
      if (samples.length === 1) return release.promise
      return new Promise(() => {})
    }
    if (role === 'slow') return completed
    fast.push(ids)
    assert.equal(memory.originalGoal, 'process list')
    if (memory.actionCount === 8) {
      release.resolve({ op: 'progress', summary: 'observed changes' })
      await new Promise(resolve => setImmediate(resolve))
    }
    if (memory.actionCount === 9) {
      assert.equal(memory.progress, 'observed changes')
      return { op: 'check' }
    }
    return click
  })
  await c.submit('process list')
  assert.deepEqual(errors, [])
  assert.deepEqual(samples, [[0], [0, 1, 2, 3, 4, 5, 6, 7, 8]])
  assert.deepEqual(fast.at(-1), [5, 6, 7, 8, 9])
})

test('model receives ordered images, cursor feedback and task memory', async () => {
  let body
  const infer = createComputerModel({ base: 'https://example.test/v1', key: 'test',
    request: async (_, init) => {
      body = JSON.parse(init.body)
      return Response.json({ choices: [{ message: { content: '{"op":"check"}' } }] })
    },
  })
  const frames = ['old', 'new'].map((data, i) => ({ ...frame, data, actionCount: i, x: i, y: 3 }))
  await infer({ role: 'fast', frame: frames[1], frames, memory: { originalGoal: 'goal' }, signal: new AbortController().signal })
  const [context, ...images] = body.messages[1].content
  const meta = JSON.parse(context.text)
  assert.equal(meta.memory.originalGoal, 'goal')
  assert.deepEqual(meta.observations.map(o => o.cursorX), [0, 1])
  assert.deepEqual(images.map(i => i.image_url.url.split(',')[1]), ['old', 'new'])
})

test('wire requests preserve each brain’s own replies and drop only the oldest image', async t => {
  const bodies = []
  let fastCalls = 0
  const model = createComputerModel({
    base: 'https://example.test/v1', key: 'test', fastModel: 'fast', slowModel: 'slow',
    request: async (_, init) => {
      const body = JSON.parse(init.body)
      bodies.push(body)
      const decision = body.model === 'fast'
        ? (++fastCalls <= 6 ? click : { op: 'check' })
        : body.messages[0].content.includes('observing concurrently')
          ? { op: 'progress', summary: 'public update', privateNote: 'slow only' } : completed
      return Response.json({ choices: [{ message: { content: JSON.stringify(decision) } }] })
    },
  })
  const { c, errors } = withMonitor(t, model)
  let index = 0
  c.host.call = async ({ op }) => op === 'frame' ? { ...frame, data: 'image' + ++index, time: index } : undefined
  await c.submit('first goal')
  assert.deepEqual(errors, [])
  for (const role of ['fast', 'slow']) {
    const body = bodies.filter(b => b.model === role).at(-1)
    const images = body.messages.flatMap(m => Array.isArray(m.content) ? m.content : [])
      .filter(part => part.type === 'image_url').map(part => part.image_url.url.split(',')[1])
    assert.deepEqual(images, role === 'fast' ? ['image3','image4','image5','image6','image7']
      : ['image1','image2','image3','image4','image5','image6','image7','image8'])
    const transcript = JSON.stringify(body.messages)
    assert.match(transcript, /first goal/)
    assert.match(transcript, /observation.*time\\":1/)
    const replies = body.messages.filter(m => m.role === 'assistant').map(m => JSON.parse(m.content))
    assert.ok(replies.length > 0)
    assert.ok(replies.every(r => r.op === (role === 'fast' ? 'click' : 'progress')))
    if (role === 'fast') assert.doesNotMatch(transcript, /slow only/)
  }
  const before = bodies.length
  await c.submit('second goal', { turnId: '2' })
  for (const role of ['fast', 'slow']) {
    const body = bodies.slice(before).find(b => b.model === role)
    assert.match(JSON.stringify(body.messages), /first goal.*runEnd.*second goal/)
    const images = body.messages.flatMap(m => Array.isArray(m.content) ? m.content : [])
      .filter(part => part.type === 'image_url')
    assert.equal(images.length, role === 'fast' ? 5 : 9)
  }
})

test('overlay operations dispatch without pointer input and include receipts in both sessions', async t => {
  const path = [
    { op: 'draw_screen', action: 'show', strokes: 'red 3 20,30 40,70' },
    { op: 'annotate_screen', boxes: [{ x: 1, y: 1, x2: 5, y2: 6 }] },
    { op: 'explain_screen', x: 2, y: 2, x2: 5, y2: 6, text: 'private explanation' },
    { op: 'draw_screen', action: 'clear' }, { op: 'check' }, completed,
  ]
  const logs = []
  const { c, calls, errors } = setup(t, async ({ messages, role, steps }) => {
    if (steps.length >= 4 || role === 'slow') assert.match(JSON.stringify(messages), /rendered/)
    return path.shift()
  })
  const call = c.host.call
  c.host.call = async a => (await call(a)) ?? { rendered: true, count: 1, boxes: 1 }
  c.logger = { info: (event, fields) => logs.push({ event, ...fields }) }
  await c.submit('draw and explain')
  assert.deepEqual(errors, [])
  assert.deepEqual(calls.filter(op => op !== 'frame'),
    ['start', 'draw_screen', 'annotate_screen', 'explain_screen', 'clear_annotations', 'stop'])
  assert.equal(logs.filter(l => l.rendered).length, 4)
  const actions = logs.filter(l => l.rendered)
  assert.deepEqual(actions.map(l=>l.overlayAction), ["show","add","add","clear"])
  assert.equal(actions[1].actionDefaulted,true)
  assert.equal(actions[3].requestedOp,"draw_screen")
  assert.doesNotMatch(JSON.stringify(logs), /private explanation|red 3/)
})

test('drawing validation returns safe feedback to the fast model before retrying', async t => {
  const draw = { op: 'draw_screen', action: 'show', strokes: 'red 3 0,0 100,200' }
  const decisions = [{ ...draw, strokes: 'bad stroke' }, draw, { op: 'check' }, completed]
  const logs = []
  const { c, errors, deliveries } = setup(t, async ({ messages }) => {
    if (decisions.length === 3) assert.match(JSON.stringify(messages), /stroke_format/)
    return decisions.shift()
  })
  const call = c.host.call
  c.host.call = async a => {
    if (a.strokes === 'bad stroke') throw Error('Invalid stroke')
    if (a.op === 'draw_screen') return { rendered: true, strokes: 1 }
    return call(a)
  }
  c.logger = { info: (event, fields) => logs.push({ event, ...fields }) }
  await c.submit('draw')
  assert.deepEqual(errors, [])
  assert.equal(deliveries.at(-1).reason, 'completed')
  assert.equal(logs.find(l => l.status === 'error').errorCode, 'stroke_format')
  assert.doesNotMatch(JSON.stringify(logs), /bad stroke/)
})

test('new runs reuse the same pair of brain sessions', async t => {
  const logs = []
  const { c } = setup(t, async ({role}) => role === 'fast' ? {op:'check'} : completed)
  c.logger = { info: (event, fields) => logs.push({event,...fields}) }
  await c.submit('draw')
  await c.submit('add ears', { turnId: '2' })
  const [first,next] = logs.filter(l=>l.event==='computer_use.start')
  assert.equal(first.createReason,'first_instruction')
  assert.equal(next.previousRunId,first.runId)
  assert.equal(next.previousExitReason,'completed')
  assert.equal(next.sessionsReused,true)
  assert.notEqual(next.runId,first.runId)
  assert.ok(next.sincePreviousExitMs >= 0)
  assert.notEqual(first.fastSessionId,first.slowSessionId)
  assert.equal(first.fastSessionId,next.fastSessionId)
  assert.equal(first.slowSessionId,next.slowSessionId)
})

test('reconnect retains desktop context, new session and mode off erase it', () => {
  const store = new DesktopConversationStore()
  const first = store.select('owner','one')
  first.fast.observe(frame)
  first.slow.record({ user: 'old' })
  assert.equal(store.select('owner','one'),first)
  const second = store.select('owner','two')
  assert.notEqual(first,second)
  assert.equal(first.fast.snapshot({}).frames.length,0)
  assert.doesNotMatch(JSON.stringify(first.slow.snapshot({})),/old/)
  assert.equal(second.reason,'new_session')
  store.reset('mode_off')
  const third = store.select('owner','two')
  assert.notEqual(second,third)
  assert.equal(third.reason,'mode_off')
  assert.notEqual(third,store.select('another','two'))
})

test('hosts supply independent frame limits and explicit model credentials', () => {
  const store = new DesktopConversationStore({ fastFrames: 1, slowFrames: 2 })
  const session = store.select('owner', 'one')
  for (let time = 1; time <= 3; time++) {
    session.fast.observe({ ...frame, time })
    session.slow.observe({ ...frame, time })
  }
  assert.deepEqual(session.fast.snapshot({}).frames.map(f => f.time), [3])
  assert.deepEqual(session.slow.snapshot({}).frames.map(f => f.time), [2, 3])
  assert.throws(() => new DesktopConversationStore({ fastFrames: 0 }).select('owner', 'one'), /frames/)
  assert.throws(() => createComputerModel(), /configuration/)
})

for (const [name, reviewed] of [
  ['keep', click], ['move target', { ...click, x: 7 }], ['already done', { op: 'done', text: 'connected' }], ['drop and refresh', { op: 'observe' }],
]) {
  test('cross-frame preflight before dispatch: ' + name, async t => {
    const executed = [], requests = [], logs = []
    let n = 0
    const agent = new SkydiveAgent({
      reviewAfterMs: 0, onError: assert.fail,
      logger: { info(event, fields) { logs.push({ event, ...fields }) } },
      host: { async call(action) {
        if (action.op === 'frame') return { ...frame, time: ++n, data: Buffer.from(String(n)).toString('base64') }
        if (action.op === 'click') executed.push(action)
      } },
      async infer(input) {
        if (input.periodic) return new Promise(() => {})
        assert.equal(input.role, 'fast')
        requests.push(input)
        if (input.preflight) return reviewed
        return requests.length > 1 ? { op: 'done', text: 'complete' } : click
      },
    })
    t.after(() => agent.close())
    await agent.submit('open')
    assert.deepEqual(executed, reviewed.op === 'click' ? [reviewed] : [])
    assert.equal(logs.at(-1).reason, 'completed')
    assert.equal(requests.length, reviewed.op === 'done' ? 2 : 3)
    assert.ok(!logs.some(l => l.role === 'slow' && !l.periodic))
    const reviews = requests.filter(r => r.preflight)
    assert.equal(reviews.length, 1)
    const [review] = reviews
    assert.equal(review.preflight.executed, false)
    assert.deepEqual(review.preflight.proposed, click)
    assert.equal(review.frame.reason, 'preflight')
    assert.notEqual(review.frame.data, requests[0].frame.data)
    assert.equal(review.frames.at(-1).data, review.frame.data)
    assert.match(JSON.stringify(review.messages), /preflight/)
    assert.equal(review.steps.length, 0)
    const check = logs.find(l => l.event === 'computer_use.inference' && l.reviewOfRound)
    assert.equal(check.reviewOfRound, review.preflight.round)
    if (executed.length) assert.equal(logs.find(l => l.event === 'computer_use.action').round, check.round)
  })
}

test('a newer instruction interrupts preflight and the old click never runs', async t => {
  const started = Promise.withResolvers(), late = Promise.withResolvers()
  const { c, calls, errors } = setup(t, input => {
    if (input.role === 'slow') return completed
    if (input.revision) return { op: 'check' }
    if (!input.preflight) return click
    started.resolve(input.signal)
    return late.promise
  })
  c.reviewAfterMs = 0
  const work = c.submit('click')
  const signal = await started.promise
  c.submit('another task')
  assert.equal(signal.aborted, true)
  late.resolve(click)
  await work
  assert.deepEqual(errors, [])
  assert.ok(!calls.includes('click'))
})

test('failed preflight never falls back to the proposal', async t => {
  const { c, calls, errors } = setup(t, input => {
    if (input.preflight) throw Error('failed review')
    return click
  })
  c.reviewAfterMs = 0
  await c.submit('click')
  assert.equal(errors.length, 1)
  assert.ok(!calls.includes('click'))
})

test('ongoing review survives steering and only the latest recheck can intervene', { timeout: 2000 }, async t => {
  const deep = Promise.withResolvers(), firstQuick = Promise.withResolvers()
  const started = Promise.withResolvers(), revised = Promise.withResolvers(), checking = Promise.withResolvers()
  const reviews = [], fastPlans = []
  let source, pendingFast
  const { c, errors, deliveries } = withMonitor(t, async req => {
    if (req.recheck) {
      reviews.push(req)
      if (reviews.length === 1) {
        checking.resolve()
        return firstQuick.promise
      }
      return { op: 'plan', text: 'updated guidance' }
    }
    if (req.periodic) {
      if (source) return new Promise(() => {})
      source = req
      return deep.promise
    }
    if (req.memory.plan) {
      fastPlans.push(req.memory.plan)
      return { op: 'done', text: 'finished' }
    }
    if (!req.revision) started.resolve()
    if (req.revision === 2) {
      pendingFast = req.signal
      revised.resolve()
    }
    return new Promise(() => {})
  })
  const work = c.submit('start', { turnId: '0' })
  await started.promise
  c.submit('one', { turnId: '1' })
  c.submit('two', { turnId: '2' })
  await revised.promise
  assert.equal(source.signal.aborted, false)
  deep.resolve({ op: 'plan', text: 'old guidance' })
  await checking.promise
  assert.equal(pendingFast.aborted, false)
  c.submit('three', { turnId: '3' })
  firstQuick.resolve(completed)
  await work
  assert.deepEqual(errors, [])
  assert.deepEqual(reviews.map(r => r.recheck.instructions), [['one', 'two'], ['one', 'two', 'three']])
  for (const r of reviews) {
    assert.equal(r.role, 'slow')
    assert.equal(r.recheck.proposal.text, 'old guidance')
    assert.ok(r.frames.at(-1).time > source.frame.time)
    assert.equal(r.frames.at(-1), r.frame)
    assert.equal(r.messages.flatMap(m => m.content).filter(p => p.type === 'image_url').length, r.frames.length)
    assert.match(r.messages.at(-1).content.at(-1).text, /"recheck"/)
  }
  assert.deepEqual(fastPlans, ['updated guidance'])
  assert.equal(deliveries.at(-1).text, 'finished')
})

test('recheck can withdraw a correction without interrupting fast inference', { timeout: 2000 }, async t => {
  const fast = Promise.withResolvers(), checked = Promise.withResolvers()
  let signal
  const { c, errors, deliveries } = withMonitor(t, async req => {
    if (req.recheck) {
      checked.resolve()
      return { op: 'progress' }
    }
    if (req.periodic) return { op: 'plan', text: 'obsolete' }
    signal = req.signal
    return fast.promise
  })
  const work = c.submit('open')
  await checked.promise
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(signal.aborted, false)
  fast.resolve({ op: 'done', text: 'opened' })
  await work
  assert.deepEqual(errors, [])
  assert.equal(deliveries.at(-1).text, 'opened')
})

test('a plan overtaken by an action becomes dated advice without interrupting fast inference', { timeout: 2000 }, async t => {
  const reviewing = Promise.withResolvers(), reply = Promise.withResolvers()
  const second = Promise.withResolvers(), release = Promise.withResolvers()
  let deep, quick, pending, next
  const { c, errors, calls } = withMonitor(t, async req => {
    if (req.recheck) {
      quick = req
      reviewing.resolve()
      return reply.promise
    }
    if (req.periodic) {
      if (deep) return new Promise(() => {})
      deep = req
      return { op: 'plan', text: 'initial proposal' }
    }
    if (!req.memory.actionCount) {
      await reviewing.promise
      return click
    }
    if (!pending) {
      pending = req
      second.resolve()
      return release.promise
    }
    next = req
    return { op: 'done', text: 'finished' }
  })
  c.conversation.slow.record({ progress: 'earlier session detail' })
  for (let i = 0; i < 8; i++) c.conversation.slow.observe({ ...frame, time: -i })
  const work = c.submit('open once')
  await second.promise
  reply.resolve({ op: 'plan', text: 'click again', condition: 'obsolete condition' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(pending.signal.aborted, false)
  release.resolve({ op: 'observe' })
  await work
  assert.deepEqual(errors, [])
  assert.equal(calls.filter(op => op === 'click').length, 1)
  assert.equal(next.memory.plan, null)
  assert.equal(next.condition, null)
  assert.ok(next.frame.time > quick.frame.time)
  const events = next.messages.filter(m => m.role === 'user').flatMap(m => m.content)
    .filter(part => part.type === 'text').flatMap(part => part.text.split('\n').map(line => JSON.parse(line)))
  assert.deepEqual(events.find(e => e.advisory), {
    advisory: 'click again', observedAfter: 0, observedTime: quick.frame.time, actionCount: 1, revision: 0,
  })
  assert.ok(events.some(e => e.action?.op === 'click' && e.actionCount === 1))
  assert.doesNotMatch(JSON.stringify(next.messages), /initial proposal|obsolete condition/)
  assert.equal(deep.frames.length, 9)
  assert.deepEqual(quick.frames.map(f => f.time), [deep.frame.time, quick.frame.time])
  assert.deepEqual(quick.recheck.priorInstructions, ['open once'])
  assert.doesNotMatch(JSON.stringify(quick.messages), /earlier session detail/)
  assert.match(JSON.stringify(c.conversation.slow.snapshot({}).messages), /earlier session detail/)
})
