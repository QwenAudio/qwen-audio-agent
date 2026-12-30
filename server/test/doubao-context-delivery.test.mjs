import assert from 'node:assert/strict'
import test from 'node:test'
import { RealtimeFrontend } from '../src/voice/realtime-provider.mjs'
import { RealtimeAgentDeliveryRuntime } from '../src/voice/realtime-agent-delivery-runtime.mjs'
import { createRealtimeTaskPresentation } from '../src/voice/realtime-task-presentation.mjs'
import { doubaoSeeduplexProvider } from '../src/voice/providers/doubao-seeduplex.mjs'
import { doubaoSeedRealtimeProvider } from '../src/voice/providers/doubao-seed-realtime.mjs'

const tick = () => new Promise(resolve => setImmediate(resolve))

function fixture(t, provider = doubaoSeeduplexProvider) {
  const sent = []
  const frontend = new RealtimeFrontend({ provider })
  frontend.ready = true
  frontend.ws = {
    readyState: 1,
    send: value => sent.push(JSON.parse(value)),
    close() {},
  }
  t.after(() => frontend.close())
  return { frontend, sent }
}

function complete(frontend) {
  for (const event of frontend.protocol.normalizeIncoming({ type: 'response.done' })) {
    frontend.handleLifecycle(event)
  }
}

test('Seed drops pending microphone frames on mute and close, even during a burst', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { frontend, sent } = fixture(t, doubaoSeedRealtimeProvider)
  const burst = Buffer.alloc(640 * 4, 5).toString('base64')
  frontend.appendAudio(burst)
  frontend.setInputMuted(true)
  t.mock.timers.tick(120)
  frontend.setInputMuted(false)
  frontend.appendAudio(burst)
  frontend.close()
  t.mock.timers.tick(120)
  assert.deepEqual(sent.map(message => message.type), [
    'input_audio_buffer.append', 'input_audio_mute.commit', 'input_audio_unmute.commit',
    'input_audio_buffer.append', 'session.close',
  ])
})

for (const provider of [doubaoSeeduplexProvider, doubaoSeedRealtimeProvider]) {
  test(provider.key + ' joins parallel outputs in call order without delaying other batches', async t => {
    const { frontend, sent } = fixture(t, provider)
    if (provider === doubaoSeedRealtimeProvider) frontend.handleProviderEvent({ type: 'response.created', question_id: 'q1' })
    for (const ids of [['a', 'b'], ['c', 'd']]) {
      frontend.handleProviderEvent({
        type: 'response.function_call_arguments.done',
        items: ids.map(call_id => ({ name: 'lookup', call_id, arguments: '{}' })),
      })
    }
    for (const key of ['b', 'd']) await frontend.sendFunctionOutput(key, { key })
    assert.deepEqual(sent, [])
    for (const key of ['c', 'a']) await frontend.sendFunctionOutput(key, { key })
    assert.deepEqual(sent.map(event => event.items.map(item => item.call_id)), [['c', 'd'], ['a', 'b']])
    for (const event of sent) {
      assert.equal(event.type, 'conversation.item.create')
      for (const item of event.items) {
        assert.equal(item.role, 'tool')
        assert.equal(item.type, provider === doubaoSeedRealtimeProvider ? 'message' : undefined)
        assert.equal(JSON.parse(item.content[0].text).key, item.call_id)
      }
    }
  })

  test(provider.key + ' retains partial results when a tool request is repeated', async t => {
    const { frontend, sent } = fixture(t, provider)
    if (provider === doubaoSeedRealtimeProvider) frontend.handleProviderEvent({ type: 'response.created', question_id: 'q1' })
    const request = {
      type: 'response.function_call_arguments.done',
      items: ['a', 'b'].map(call_id => ({ call_id, name: 'lookup', arguments: '{}' })),
    }
    frontend.handleProviderEvent(request)
    await frontend.sendFunctionOutput('b', { key: 'b' })
    frontend.handleProviderEvent(request)
    // ToolCallHandler deduplicates call IDs, so b will not run again.
    await frontend.sendFunctionOutput('a', { key: 'a' })
    assert.deepEqual(sent.map(event => event.items.map(item => item.call_id)), [['a', 'b']])
  })

  test(provider.key + ' drops partial tool batches on error and session close', () => {
    for (const reset of ['error', 'close']) {
      const protocol = provider.createProtocol()
      const calls = ids => protocol.normalizeIncoming({
        type: 'response.function_call_arguments.done',
        items: ids.map(call_id => ({ call_id, name: 'lookup', arguments: '{}' })),
      })
      const output = id => protocol.conversationItemCreate(protocol.functionOutputItem(id, { id }))
      if (provider === doubaoSeedRealtimeProvider) protocol.normalizeIncoming({ type: 'response.created', question_id: 'q1' })
      calls(['a', 'b'])
      assert.equal(output('a'), null)
      if (reset === 'error') protocol.normalizeIncoming({ type: 'error' })
      else protocol.sessionClose()
      if (provider === doubaoSeedRealtimeProvider) protocol.normalizeIncoming({ type: 'response.created', question_id: 'q2' })
      calls(['b'])
      assert.deepEqual(output('b').items.map(item => item.call_id), ['b'])
    }
  })
}

test('Doubao sends consecutive context-only deliveries without triggering inference', async t => {
  const { frontend, sent } = fixture(t)
  await frontend.appendUserContext('camera is off')
  await frontend.appendUserInputContext([{ type: 'text', text: 'desktop is hidden' }])
  const outcome = await frontend.injectDelivery('work has finished', 'agent', {}, { route: 'context' })
  assert.equal(outcome.contextInjected, true)
  assert.equal(sent.length, 3)
  assert.ok(sent.every(event => event.type === 'conversation.item.create'))
  assert.match(sent[0].items[0].content[0].text, /camera is off/)
  assert.match(sent[1].items[0].content[0].text, /desktop is hidden/)
  assert.match(sent[2].items[0].content[0].text, /work has finished/)

  const reply = frontend.sendUserText('hello')
  await tick()
  assert.equal(sent.length, 4)
  assert.equal(sent[3].type, 'speech_text_buffer.commit')
  assert.equal(sent[3].text, 'hello')
  complete(frontend)
  assert.equal((await reply).completed, true)
})

test('Doubao interactive input parts still trigger exactly one text response', async t => {
  const { frontend, sent } = fixture(t)
  const reply = frontend.sendUserInput([{ type: 'text', text: 'hello from parts' }])
  await tick()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].type, 'speech_text_buffer.commit')
  assert.match(sent[0].text, /hello from parts/)
  complete(frontend)
  assert.equal((await reply).completed, true)
})

test('Doubao preserves permission identity even when its spoken question is skipped', async t => {
  const { frontend, sent } = fixture(t)
  const reply = await frontend.injectPermission({
    id: 'auth_1', taskId: 'task_2', summary: 'read system memory',
  }, {}, { shouldSpeak: () => false })
  assert.equal(reply.skipped, true)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].type, 'conversation.item.create')
  assert.match(sent[0].items[0].content[0].text, /permission_id=auth_1/)
  assert.match(sent[0].items[0].content[0].text, /task_id=task_2/)
})

test('Doubao does not commit a task permission question answered before its turn', async t => {
  const { frontend, sent } = fixture(t)
  const getFrontend = () => frontend
  const presentation = createRealtimeTaskPresentation({
    getFrontend,
    deliveryRuntime: new RealtimeAgentDeliveryRuntime({ getFrontend }),
  })
  let pending = true
  frontend.activeResponses.add('previous')
  const reply = presentation.presentRequest('permission', {
    id: 'task_2', authorization: { id: 'auth_1', summary: 'read system memory' },
  }, { shouldDeliver: () => pending })
  await tick()
  assert.deepEqual(sent.map(message => message.type), ['conversation.item.create'])
  assert.match(sent[0].items[0].content[0].text, /permission_id=auth_1/)
  pending = false
  frontend.handleLifecycle({ type: 'response.done', response: { id: 'previous', status: 'completed' } })
  assert.equal((await reply).skipped, true)
  assert.equal(sent.length, 1)
})

test('Doubao asynchronous announcement preserves context separately from reply guidance', async t => {
  const { frontend, sent } = fixture(t)
  const reply = frontend.injectDelivery('task_2: 24 GB', 'agent', {}, {
    instructions: 'summarize the result',
  })
  await tick()
  assert.equal(sent.length, 2)
  assert.equal(sent[0].type, 'conversation.item.create')
  assert.equal(sent[0].items[0].content[0].text, 'task_2: 24 GB')
  assert.equal(sent[1].type, 'speech_text_buffer.commit')
  assert.equal(sent[1].text, 'summarize the result')
  complete(frontend)
  assert.equal((await reply).completed, true)
})

test('Doubao tool receipts keep their native automatic continuation without a second commit', async t => {
  const { frontend, sent } = fixture(t)
  const reply = frontend.sendFunctionOutput('call_1', { status: 'accepted' })
  await tick()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].type, 'conversation.item.create')
  assert.equal(sent[0].items[0].role, 'tool')
  assert.equal(sent[0].items[0].call_id, 'call_1')
  complete(frontend)
  assert.deepEqual(await reply, { delivered: true, automatic: true })
})
