import assert from 'node:assert/strict'
import test from 'node:test'
import { InputAssetRegistry } from '../src/voice/input-asset-registry.mjs'
import { RealtimeInputRuntime } from '../src/voice/realtime-input-runtime.mjs'
import { RealtimeTurnState } from '../src/voice/realtime-turn-state.mjs'
import { TurnTranscripts } from '../src/frontend/tools/turn-transcripts.mjs'

function harness({ responseOutcome, submitUserInput } = {}) {
  const events = []
  const records = []
  const calls = []
  const speechStarts = []
  const speechStops = []
  const frontend = {
    cancel: () => calls.push(['cancel']),
    sendUserInput: async (parts, context) => {
      calls.push(['sendUserInput', parts, context])
      return responseOutcome
    },
  }
  const turns = new RealtimeTurnState({
    createVoiceTurnId: generation => `voice-${generation}`,
  })
  let permissionCandidate = null
  const runtime = new RealtimeInputRuntime({
    ownerId: 'owner-1',
    sessionId: 'session-1',
    turns,
    transcripts: new TurnTranscripts(),
    inputAssets: new InputAssetRegistry(),
    conversationSync: { record: value => records.push(value) },
    announcementWindow: {
      beginTurn: turnId => calls.push(['beginTurn', turnId]),
      endSpeech: () => calls.push(['endSpeech']),
    },
    announcements: {
      dismissActive: () => calls.push(['dismissActive']),
    },
    send: event => events.push(event),
    getFrontend: () => frontend,
    ensureFrontend: async () => {},
    submitUserInput,
    clearResponseCandidate: () => calls.push(['clearResponseCandidate']),
    expectResponseFor: context => {
      permissionCandidate = context
      calls.push(['expectResponseFor', context])
    },
    shouldEnsurePermissionResponse: context => context === permissionCandidate,
    ensurePermissionResponseFor: context => calls.push([
      'ensurePermissionResponseFor',
      context,
    ]),
    reportFrontendError: error => calls.push(['reportFrontendError', error]),
    onSpeechStarted: fields => speechStarts.push(fields),
    onSpeechStopped: fields => speechStops.push(fields),
    createInputTurnId: () => 'text-1',
  })
  return { runtime, turns, events, records, calls, speechStarts, speechStops }
}

test('a client-owned input handler receives registered input after the visible user turn', async () => {
  const submitted = []
  const h = harness({ submitUserInput: async (parts, context) => {
    assert.equal(h.records.at(-1).content, '分析附件')
    submitted.push({ parts, context })
    return { delegated: true }
  } })
  h.runtime.submit({ text: '分析附件' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(submitted.length, 1)
  assert.equal(submitted[0].context.turnId, 'text-1')
  assert.deepEqual(submitted[0].parts, [{ type: 'text', text: '分析附件' }])
  assert.equal(h.calls.some(([name]) => name === 'sendUserInput'), false)
})

test('handles only provider input lifecycle events', () => {
  const { runtime } = harness()

  assert.equal(runtime.handleProviderEvent({ type: 'response.created' }), false)
  assert.equal(runtime.handleProviderEvent({
    type: 'conversation.item.ambient_audio_transcription.completed',
    item_id: 'ambient-1',
  }), true)
})

test('projects one voice turn from speech start through final transcript', () => {
  const {
    runtime,
    turns,
    events,
    records,
    calls,
    speechStarts,
    speechStops,
  } = harness()

  runtime.handleProviderEvent({
    type: 'input_audio_buffer.speech_started',
    item_id: 'item-1',
  })
  runtime.handleProviderEvent({
    type: 'conversation.item.input_audio_transcription.delta',
    item_id: 'item-1',
    text: '你',
  })
  runtime.handleProviderEvent({
    type: 'input_audio_buffer.speech_stopped',
    item_id: 'item-1',
  })
  runtime.handleProviderEvent({
    type: 'conversation.item.input_audio_transcription.completed',
    item_id: 'item-1',
    transcript: '你好',
  })

  assert.equal(turns.userSpeaking, false)
  assert.deepEqual(turns.committed(), {
    turnId: 'voice-1',
    turnGeneration: 1,
  })
  assert.deepEqual(events.map(event => event.type), [
    'playback.clear',
    'turn.started',
    'voice.state',
    'transcript.delta',
    'voice.state',
    'transcript.final',
  ])
  assert.equal(records.length, 1)
  assert.equal(records[0].content, '你好')
  assert.equal(records[0].source, 'voice-user')
  assert.deepEqual(speechStops, [{
    turnId: 'voice-1',
    source: 'realtime_provider',
  }])
  assert.deepEqual(speechStarts, [{
    turnId: 'voice-1',
    source: 'realtime_provider',
  }])
  assert.equal(
    calls.some(([name]) => name === 'ensurePermissionResponseFor'),
    true,
  )
})

for (const itemId of ['vad-old', 'asr-old']) {
  test(`a late transcript (${itemId}) does not end the current speech boundary`, () => {
    const { runtime, turns, calls } = harness()
    runtime.handleProviderEvent({
      type: 'input_audio_buffer.speech_started',
      item_id: 'vad-old',
    })
    runtime.handleProviderEvent({
      type: 'input_audio_buffer.speech_stopped',
      item_id: 'vad-old',
    })
    runtime.handleProviderEvent({
      type: 'input_audio_buffer.speech_started',
      item_id: 'vad-current',
    })
    const current = turns.current()
    const speechEndCount = () => calls.filter(([name]) => name === 'endSpeech').length
    const endsBeforeFinal = speechEndCount()
    assert.equal(turns.userSpeaking, true)

    // ASR and speech-boundary ids can differ. Completing text alone must not
    // release the current speech gate, even if correlation uses its fallback.
    runtime.handleProviderEvent({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: itemId,
      transcript: '上一轮迟到的转写',
    })

    assert.deepEqual(turns.current(), current)
    assert.equal(turns.userSpeaking, true)
    assert.equal(speechEndCount(), endsBeforeFinal)

    runtime.handleProviderEvent({
      type: 'input_audio_buffer.speech_stopped',
      item_id: 'vad-current',
    })
    assert.equal(turns.userSpeaking, false)
    assert.equal(speechEndCount(), endsBeforeFinal + 1)
  })
}

test('keeps consecutive utterances separate when the provider reuses an item id', () => {
  const { runtime, events, records } = harness()
  const utterances = ['梁家辉最近有什么新闻', '我靠，这么牛逼']

  for (const transcript of utterances) {
    runtime.handleProviderEvent({
      type: 'input_audio_buffer.speech_started',
      item_id: 'provider-reused-item',
    })
    runtime.handleProviderEvent({
      type: 'input_audio_buffer.speech_stopped',
      item_id: 'provider-reused-item',
    })
    runtime.handleProviderEvent({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'provider-reused-item',
      transcript,
    })
  }

  const finals = events.filter(event => (
    event.type === 'transcript.final' && event.role === 'user'
  ))
  assert.deepEqual(finals.map(event => [event.turnId, event.content]), [
    ['voice-1', utterances[0]],
    ['voice-2', utterances[1]],
  ])
  assert.deepEqual(records.map(record => record.turnId), ['voice-1', 'voice-2'])
})

test('manual text input supersedes speech and reaches the frontend once', async () => {
  const { runtime, turns, events, records, calls } = harness()
  runtime.handleProviderEvent({
    type: 'input_audio_buffer.speech_started',
    item_id: 'item-voice',
  })
  events.length = 0
  calls.length = 0

  runtime.submit({ text: '看一下这个问题' })
  await Promise.resolve()
  await Promise.resolve()

  assert.deepEqual(turns.committed(), {
    turnId: 'text-1',
    turnGeneration: 2,
  })
  assert.deepEqual(events.map(event => event.type), [
    'playback.clear',
    'transcript.discard',
    'turn.started',
    'voice.state',
    'transcript.final',
  ])
  assert.equal(records.at(-1).source, 'text-user')
  const sent = calls.find(([name]) => name === 'sendUserInput')
  assert.deepEqual(sent[1], [{ type: 'text', text: '看一下这个问题' }])
  assert.deepEqual(sent[2], {
    turnId: 'text-1',
    turnGeneration: 2,
  })
  assert.equal(
    calls.some(([name]) => name === 'expectResponseFor'),
    false,
  )
})

test('user speech and typed input cancel the frontend as a user interruption', async () => {
  const { runtime } = harness()
  const reasons = []
  runtime.getFrontend().cancel = options => reasons.push(options?.reason)
  runtime.handleProviderEvent({ type: 'input_audio_buffer.speech_started', item_id: 'item-voice' })
  runtime.submit({ text: '看一下这个问题' })
  await Promise.resolve()
  assert.deepEqual(reasons, ['user_interruption', 'user_interruption'])
})

test('a frontend whose model plays out interrupted speech keeps playback on speech and typed input', async () => {
  const { runtime, events } = harness()
  const cancels = []
  Object.assign(runtime.getFrontend(), { capabilities: { interruptionPlaysOut: true }, cancel: options => cancels.push(options) })
  runtime.handleProviderEvent({ type: 'input_audio_buffer.speech_started', item_id: 'item-voice' })
  runtime.submit({ text: '看一下这个问题' })
  await Promise.resolve()
  assert.ok(!events.some(event => event.type === 'playback.clear'), 'neither clears playback')
  assert.deepEqual(events.find(event => event.type === 'voice.state'), { type: 'voice.state', state: 'listening', turnId: 'voice-1' })
  assert.deepEqual(cancels, [{ reason: 'user_interruption', speech: true }, { reason: 'user_interruption' }])
})

for (const interruptionPlaysOut of [false, true]) {
  test(`provider-owned interruption skips duplicate cancellation independently of playback policy (${interruptionPlaysOut})`, async () => {
    const { runtime, events, speechStarts } = harness()
    const cancels = []
    Object.assign(runtime.getFrontend(), {
      capabilities: { interruptionPlaysOut },
      cancel: options => cancels.push(options),
    })

    runtime.handleProviderEvent({
      type: 'input_audio_buffer.speech_started',
      item_id: 'provider-interruption',
      providerHandlesInterruption: true,
    })

    assert.deepEqual(cancels, [])
    assert.equal(speechStarts.length, 1)
    assert.deepEqual(events.find(event => event.type === 'voice.state'), {
      type: 'voice.state', state: 'listening', turnId: 'voice-1',
    })
    assert.equal(events.some(event => event.type === 'playback.clear'), !interruptionPlaysOut)

    runtime.submit({ text: '新的文字问题' })
    await Promise.resolve()
    assert.deepEqual(cancels, [{ reason: 'user_interruption' }])
  })
}

test('transcription without a VAD start keeps one turn without interrupting playback', () => {
  const { runtime, turns, events, records, calls, speechStarts } = harness()
  runtime.handleProviderEvent({
    type: 'conversation.item.input_audio_transcription.started',
    item_id: 'transcript-only',
  })
  runtime.handleProviderEvent({
    type: 'conversation.item.input_audio_transcription.delta',
    item_id: 'transcript-only',
    text: '你好',
  })
  runtime.handleProviderEvent({
    type: 'conversation.item.input_audio_transcription.completed',
    item_id: 'transcript-only',
    transcript: '你好',
  })

  assert.deepEqual(turns.committed(), { turnId: 'voice-1', turnGeneration: 1 })
  assert.equal(turns.userSpeaking, false)
  assert.deepEqual(speechStarts, [])
  assert.ok(!calls.some(([name]) => ['cancel', 'dismissActive'].includes(name)))
  assert.ok(!events.some(event => event.type === 'playback.clear' || event.state === 'listening'))
  assert.equal(events.filter(event => event.type === 'turn.started').length, 1)
  assert.deepEqual(events.filter(event => event.type === 'transcript.final').map(event => [event.turnId, event.content]), [
    ['voice-1', '你好'],
  ])
  assert.equal(records.length, 1)
  assert.equal(records[0].content, '你好')
})

test('invalid manual input fails before changing the current turn', () => {
  const { runtime, turns, events } = harness()

  runtime.submit({ parts: [{ type: 'unknown' }] })

  assert.deepEqual(turns.current(), { turnId: '', turnGeneration: 0 })
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'error')
  assert.match(events[0].message, /不支持的输入片段类型/)
})

test('reports an explicit text response that never starts without an implicit watchdog', async () => {
  const { runtime, events, calls } = harness({
    responseOutcome: { timedOut: true, phase: 'start' },
  })

  runtime.submit({ text: '你好' })
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(
    calls.some(([name]) => name === 'expectResponseFor'),
    false,
  )
  assert.match(
    calls.find(([name]) => name === 'reportFrontendError')?.[1]?.message || '',
    /没有开始回复/,
  )
  assert.equal(events.at(-1).type, 'voice.state')
  assert.equal(events.at(-1).state, 'idle')
})
