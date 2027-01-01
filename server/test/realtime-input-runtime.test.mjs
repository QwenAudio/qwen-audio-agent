import assert from 'node:assert/strict'
import test from 'node:test'
import { InputAssetRegistry } from '../src/voice/input-asset-registry.mjs'
import { RealtimeInputRuntime } from '../src/voice/realtime-input-runtime.mjs'
import { RealtimeTurnState } from '../src/voice/realtime-turn-state.mjs'
import { TurnTranscripts } from '../src/frontend/tools/turn-transcripts.mjs'
import { ConversationSync } from '../src/conversation/conversation-sync.mjs'
import { createQwenLiveProtocol } from '../src/voice/providers/qwen-live-protocol.mjs'

function harness({ responseOutcome, submitUserInput, conversationSync } = {}) {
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
    conversationSync: conversationSync || { record: value => records.push(value) },
    announcementWindow: {
      beginTurn: turnId => calls.push(['beginTurn', turnId]),
      endSpeech: () => calls.push(['endSpeech']),
      responseDone: context => calls.push(['responseDone', context]),
    },
    announcements: {
      dismissActive: () => calls.push(['dismissActive']),
      flush: () => calls.push(['flush']),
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

test('a local-only turn releases speech and ignores an earlier typed request failing late', async t => {
  const pending = Promise.withResolvers()
  const submitUserInput = t.mock.fn(() => pending.promise)
  const { runtime, calls, events, records, speechStarts } = harness({ submitUserInput })
  runtime.submit({ text: '发送到语音前台' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(submitUserInput.mock.callCount(), 1)

  runtime.submit({ text: '仅交给本地处理' }, { localOnly: true })
  assert.equal(records.at(-1).content, '仅交给本地处理')
  assert.equal(events.at(-1).state, 'idle')
  const count = events.length
  pending.reject(new Error('late failure'))
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(submitUserInput.mock.callCount(), 1)
  assert.equal(events.length, count)
  assert.equal(calls.some(([name]) => name === 'reportFrontendError'), false)
  runtime.handleProviderEvent({ type: 'input_audio_buffer.speech_started', item_id: 'after-local' })
  assert.equal(speechStarts.length, 1)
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

for (const laterUtterance of [false, true]) {
  test(`Qwen late ASR revises the original client and stored transcript without reopening a turn (later=${laterUtterance})`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const observed = []
    const conversationSync = new ConversationSync({ onRecord: record => observed.push(record) })
    const { runtime, turns, events, calls } = harness({ conversationSync })
    const protocol = createQwenLiveProtocol({ emit: event => feed(event) })
    t.after(() => protocol.sessionClose())
    const feed = event => {
      const normalized = [].concat(protocol.normalizeIncoming(event) ?? [])
      normalized.forEach(value => runtime.handleProviderEvent(value))
      return normalized
    }
    const fragment = (delta, start_ms, end_ms) => ({
      type: 'session.input_transcript.delta', delta, start_ms, end_ms,
    })
    feed({ type: 'session.created', session: { id: 'qwen-session' } })
    const itemId = feed(fragment('查看', 100, 300))[0].item_id
    t.mock.timers.tick(2000)
    const original = conversationSync.list({ ownerId: 'owner-1', sessionId: 'session-1' })[0]
    assert.equal(original.content, '查看')

    if (laterUtterance) feed(fragment('你好', 4000, 4300))
    const current = turns.current()
    const committed = turns.committed()
    const voiceStartItemId = turns.voiceStartItemId
    const callsBefore = calls.length
    const eventsBefore = events.length
    const commits = t.mock.method(turns, 'commit')
    const complete = t.mock.method(turns, 'completeInput')
    // Even a pending permission candidate must not rerun on a text revision.
    runtime.shouldEnsurePermissionResponse = () => true
    const [revision] = feed(fragment('内存', 300, 700))

    assert.equal(revision.item_id, itemId)
    assert.equal(revision.__transcriptRevision, true)
    assert.deepEqual(turns.current(), current)
    assert.deepEqual(turns.committed(), committed)
    assert.equal(turns.voiceStartItemId, voiceStartItemId)
    assert.equal(commits.mock.callCount(), 0)
    assert.equal(complete.mock.callCount(), 0)
    assert.equal(calls.length, callsBefore)
    assert.deepEqual(events.slice(eventsBefore), [{
      type: 'transcript.final', role: 'user', turnId: 'voice-1', content: '查看内存',
    }])
    const stored = conversationSync.list({ ownerId: 'owner-1', sessionId: 'session-1' })
    assert.equal(stored.length, 1)
    assert.deepEqual(stored[0], { ...original, content: '查看内存' })
    assert.deepEqual(observed.map(record => record.content), ['查看', '查看内存'])
    assert.equal(await runtime.transcripts.transcript('voice-1'), '查看内存')

    if (laterUtterance) {
      t.mock.timers.tick(2000)
      assert.deepEqual(conversationSync.list({ ownerId: 'owner-1', sessionId: 'session-1' })
        .map(record => [record.turnId, record.content]), [
        ['voice-1', '查看内存'], ['voice-2', '你好'],
      ])
      assert.deepEqual(events.at(-1), {
        type: 'transcript.final', role: 'user', turnId: 'voice-2', content: '你好',
      })
    }
  })
}

test('ordinary duplicate final transcripts remain ignored without the local revision marker', () => {
  const { runtime, events, records, calls } = harness()
  runtime.handleProviderEvent({ type: 'conversation.item.input_audio_transcription.started', item_id: 'original' })
  const final = { type: 'conversation.item.input_audio_transcription.completed', item_id: 'original', transcript: '原文' }
  runtime.handleProviderEvent(final)
  const before = [events.length, records.length, calls.length]
  runtime.handleProviderEvent({ ...final, transcript: '不能覆盖' })
  assert.deepEqual([events.length, records.length, calls.length], before)
  assert.equal(records[0].content, '原文')
})

for (const state of ['unknown', 'missing-id', 'unfinished', 'invalid', 'boundary', 'closed', 'manual-input', 'empty']) {
  test(`transcript revisions cannot revive or modify ineligible input (${state})`, () => {
    const { runtime, turns, events, records, calls } = harness()
    runtime.handleProviderEvent({ type: 'conversation.item.input_audio_transcription.started', item_id: 'original' })
    if (state !== 'unfinished') runtime.handleProviderEvent({
      type: 'conversation.item.input_audio_transcription.completed', item_id: 'original', transcript: '原文',
    })
    if (state === 'invalid') turns.invalidateInput('original')
    // Mute and explicit interruption advance this same boundary; reconnect clears it.
    if (state === 'boundary') turns.advanceBoundary()
    if (state === 'closed') turns.close()
    if (state === 'manual-input') turns.beginManual('text-1')
    const current = turns.current()
    const committed = turns.committed()
    const before = [events.length, records.length, calls.length]
    runtime.handleProviderEvent({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: state === 'unknown' ? 'unknown' : state === 'missing-id' ? undefined : 'original',
      transcript: state === 'empty' ? ' ' : '不可恢复',
      __transcriptRevision: true,
    })
    assert.deepEqual([events.length, records.length, calls.length], before)
    assert.deepEqual(turns.current(), current)
    assert.deepEqual(turns.committed(), committed)
    if (state === 'unfinished') assert.equal(turns.correlation.isComplete('original'), false)
    assert.equal(turns.correlation.isComplete('unknown'), false)
  })
}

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
