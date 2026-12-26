import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import { createSkydiveInteractionFactory } from '../src/interaction/skydive.mjs'

const audio = { key: 'dashscope', model: () => 'qwen-audio-3.1-realtime-plus' }

test('only desktop Qwen Audio Realtime connections attach to the desktop port', () => {
  const port = new EventEmitter()
  const create = createSkydiveInteractionFactory({ port, enabled: true, env: {} })
  for (const [key, model] of [
    ['dashscope', 'qwen3-omni-flash-realtime'],
    ['dashscope', 'qwen-omni-3.8-realtime'],
    ['dashscope-live', 'qwen-audio-3.1-live'],
    ['openai', 'gpt-live-1'],
  ]) {
    assert.equal(create({ clientType: 'desktop', provider: { key, model: () => model } }), null)
  }
  assert.equal(create({ clientType: 'web', provider: audio }), null)
  assert.equal(port.listenerCount('message'), 0)
})

function setup(t, { infer, beforeReply } = {}) {
  const port = new EventEmitter()
  const actions = []
  const errors = []
  port.postMessage = message => {
    if (message.type !== 'pixel-request') return
    const { op } = message.action
    actions.push(op)
    const value = op === 'frame' ? { data: 'image', width: 80, height: 80, time: Date.now() } : undefined
    void Promise.resolve(beforeReply?.(op)).then(() => {
      port.emit('message', { data: { ...message, type: 'pixel-reply', value } })
    })
  }
  const create = createSkydiveInteractionFactory({
    port, enabled: true, env: {},
    createModel: () => infer ?? (async ({ periodic }) => ({ op: periodic ? 'progress' : 'idle' })),
  })
  const settled = Promise.withResolvers()
  const connect = () => create({
    clientType: 'desktop', provider: audio, ownerId: 'desktop', sessionId: 'one',
    logger: { info() {}, warn() {} }, canSubmit: () => true, refresh() {}, modeChanged() {},
    onError: error => errors.push(error), onSettled: settled.resolve,
  })
  t.after(async () => {
    await tick()
    assert.deepEqual(errors, [])
    assert.equal(port.listenerCount('message'), 0)
  })
  return { connect, actions, settled: settled.promise }
}

for (const action of ['mute', 'reconnect']) {
  test('wait for desktop stop acknowledgement before restarting after ' + action, { timeout: 2000 }, async t => {
    const stop = Promise.withResolvers()
    const release = Promise.withResolvers()
    const { connect, actions, settled } = setup(t, {
      beforeReply(op) {
        if (op === 'stop') {
          stop.resolve()
          return release.promise
        }
      },
    })
    let interaction = connect()
    function submit(turnId) {
      interaction.onInput({ type: 'turn.started', turnId }, { source: 'manual' })
      interaction.onInput({ type: 'transcript.final', role: 'user', content: 'open', turnId })
    }
    try {
      submit('first')
      await stop.promise
      if (action === 'mute') interaction.pause('mic_muted')
      else {
        interaction.close('disconnect')
        interaction = connect()
      }
      submit('second')
      await tick()
      assert.deepEqual(actions, ['start', 'frame', 'stop'])
      release.resolve()
      await settled
      assert.deepEqual(actions, ['start', 'frame', 'stop', 'start', 'frame', 'stop'])
    } finally {
      release.resolve()
      interaction.close('disconnect')
    }
  })
}

test('a corrected final steers the in-flight run, a duplicate or old final cannot restart it', { timeout: 2000 }, async t => {
  const first = Promise.withResolvers()
  const inputs = []
  const { connect, actions, settled } = setup(t, {
    async infer({ role, periodic, history, signal }) {
      if (periodic) return { op: 'progress' }
      if (role === 'slow') return { op: 'report', outcome: 'completed', text: 'Done' }
      inputs.push(history.at(-1).user)
      if (inputs.length === 1) {
        first.resolve(signal)
        return new Promise(() => {})
      }
      return { op: 'check' }
    },
  })
  const interaction = connect()
  const turnId = 'voice'
  const final = content => interaction.onInput({ type: 'transcript.final', role: 'user', content, turnId })
  try {
    interaction.onSpeechStarted({ turnId })
    interaction.onInput({ type: 'transcript.delta', role: 'user', content: 'open', turnId })
    interaction.onSpeechStopped({ turnId })
    const signal = await first.promise
    final('open Edge')
    assert.equal(signal.aborted, true)
    await settled
    final('open Edge.')
    final('open another app')
    await tick()
    assert.deepEqual(inputs, ['open', 'open Edge'])
    assert.deepEqual(actions, ['start', 'frame', 'frame', 'frame', 'stop'])
    assert.deepEqual(interaction.state, { phase: 'reported', text: 'Done' })
  } finally {
    interaction.close('disconnect')
  }
})

test('input permission failure crosses the desktop bridge once without replay or leaking host details', { timeout: 2000 }, async t => {
  const port = new EventEmitter()
  const ops = [], logs = [], errors = []
  port.postMessage = message => {
    if (message.type !== 'pixel-request') return
    const { op } = message.action
    ops.push(op)
    const reply = op === 'hotkey'
      ? { error: 'private host details', errorCode: 'input_permission_denied' }
      : { value: { width: 100, height: 100, data: 'fake' } }
    queueMicrotask(() => port.emit('message', { data: { ...message, type: 'pixel-reply', ...reply } }))
  }
  const settled = Promise.withResolvers()
  const create = createSkydiveInteractionFactory({
    port, enabled: true, env: {},
    createModel: () => async ({ periodic }) => periodic
      ? { op: 'progress' } : { op: 'hotkey', keys: ['cmd', 'space'] },
  })
  const interaction = create({
    clientType: 'desktop', provider: audio, ownerId: 'desktop', sessionId: 's',
    logger: { info: (event, fields) => logs.push({ event, ...fields }), warn() {} },
    canSubmit: () => true, refresh() {}, modeChanged() {},
    onError: error => errors.push(error), onSettled: settled.resolve,
  })
  t.after(() => interaction.close('disconnect'))
  const turnId = 'voice'
  interaction.onSpeechStarted({ turnId })
  interaction.onInput({ type: 'transcript.final', role: 'user', content: 'open', turnId })
  await settled.promise
  assert.deepEqual(ops, ['start', 'frame', 'hotkey', 'stop'])
  assert.equal(errors.length, 1)
  assert.equal(errors[0].code, 'input_permission_denied')
  assert.equal(logs.find(l => l.event === 'computer_use.action').errorCode, 'input_permission_denied')
  assert.equal(logs.find(l => l.event === 'computer_use.exit').reason, 'input_permission_denied')
  assert.match(interaction.state.text, /辅助功能/)
  assert.doesNotMatch(JSON.stringify([logs, interaction.state]), /private host details/)
})
