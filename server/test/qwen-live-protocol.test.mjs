import assert from 'node:assert/strict'
import test from 'node:test'
import { createQwenLiveProtocol } from '../src/voice/providers/qwen-live-protocol.mjs'

const array = value => [].concat(value ?? [])
const SPEECH = Buffer.alloc(4800, 0x20).toString('base64')
const SILENCE = Buffer.alloc(4800).toString('base64')
const input = (delta, start_ms, end_ms) => ({ type: 'session.input_transcript.delta', delta, start_ms, end_ms })
const output = delta => ({ type: 'session.output_transcript.delta', delta })
const delegation = (delegation_id = 'task_1', extra = {}) => ({
  type: 'session.delegation.created', event_id: `created_${delegation_id}`, delegation_id,
  summary: '查询内存容量', context: { summary: '', messages: [] }, ...extra,
})

function harness(t, options = {}) {
  const events = []
  const protocol = createQwenLiveProtocol({
    ...options, emit: event => events.push(...array(protocol.normalizeIncoming(event))),
  })
  protocol.normalizeIncoming({ type: 'session.created', session: { id: 'session_1' } })
  protocol.normalizeIncoming({ type: 'session.updated', session: { id: 'session_1' } })
  t.after(() => protocol.sessionClose())
  return { protocol, events, feed: event => array(protocol.normalizeIncoming(event)) }
}

test('Qwen Live uses Client session.update, PCM audio and genuine user text, never Realtime commands', t => {
  const { protocol } = harness(t)
  const payload = protocol.encodeOutgoing(protocol.sessionUpdate({ model: 'qwen-audio-4.0-realtime-preview', turn_detection: { type: 'duplex' }, delegation: { type: 'client' } }))
  assert.equal(payload.type, 'session.update')
  assert.ok(payload.event_id)
  assert.deepEqual(payload.session.delegation, { type: 'client' })
  assert.deepEqual(protocol.audioAppend('pcm'), { type: 'session.input_audio.append', audio: 'pcm' })
  assert.deepEqual(protocol.inputMute(), { type: 'session.input_audio.mute' })
  assert.deepEqual(protocol.inputUnmute(), { type: 'session.input_audio.unmute' })
  const item = { id: 'local_item', ...protocol.userTextItem('你好') }
  assert.deepEqual(protocol.conversationItemCreate(item), {
    type: 'session.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '你好' }] },
  })
  assert.equal(protocol.conversationItemCreate(item, { contextOnly: true }), null)
  assert.equal(protocol.conversationItemCreate({ ...item, role: 'assistant' }), null)
  assert.equal(protocol.conversationItemCreate({ type: 'function_call_output', output: 'approved' }), null)
  for (const value of [protocol.responseCreate(), protocol.responseCancel(), protocol.imageAppend(), protocol.interruptPlayback(), protocol.functionOutputItem()]) assert.equal(value, null)
  for (const type of ['response.create', 'response.cancel', 'session.start', 'input_audio_buffer.clear', 'conversation.item.create']) assert.equal(protocol.encodeOutgoing({ type }), null)
  assert.equal(protocol.encodeOutgoing({ type: 'session.close', event_id: 'chosen' }).event_id, 'chosen')
})

test('Qwen delegation preserves native summary, role-separated context and supplements', t => {
  const { feed } = harness(t)
  const [request] = feed(delegation('wire_task', {
    task_id: 'not_the_reply_id', offset_ms: 4000,
    context: { summary: '先前在讨论电脑配置', messages: [
      { role: 'user', item_id: 'provider_item', content: '看看这台电脑内存多大' },
      { role: 'assistant', content: '我来检查' },
    ] },
    supplements: [{ summary: '顺便列出可用内存', context: { messages: [{ role: 'user', content: '也看下剩余容量' }] } }],
  }))
  assert.deepEqual([request.type, request.providerSessionId, request.delegationId], ['delegation.created', 'session_1', 'wire_task'])
  assert.equal(request.input.objective, '查询内存容量')
  assert.match(request.input.instruction, /用户：看看这台电脑内存多大/)
  assert.match(request.input.instruction, /助手：我来检查/)
  assert.match(request.input.instruction, /先前在讨论电脑配置/)
  assert.equal(request.additions[0].objective, '顺便列出可用内存')
  assert.equal(request.inputItemId, '', 'unknown correlation must not attach a late task to the current turn')
  assert.doesNotMatch(request.input.instruction, /wire_task|provider_item|not_the_reply_id/)
})

test('compatibility arguments can supply summary without inventing a task from empty or malformed data', t => {
  const { feed } = harness(t)
  assert.equal(feed(delegation('a', { summary: undefined, arguments: '{"summary":"查询硬盘"}' }))[0].input.objective, '查询硬盘')
  assert.equal(feed(delegation('b', { summary: undefined, arguments: '{bad' }))[0].input.objective, '')
  assert.equal(feed(delegation('c', { summary: undefined, arguments: '{"tool":"delete"}' }))[0].input.objective, '')
  assert.deepEqual(feed(delegation('', { event_id: 'missing_id' })), [])
  assert.deepEqual(feed(delegation('d', { event_id: undefined })), [])
})

test('delegations deduplicate event IDs while additions to an existing delegation remain observable', t => {
  const { feed } = harness(t)
  assert.equal(feed(delegation()).length, 1)
  assert.deepEqual(feed(delegation()), [])
  const [addition] = feed(delegation('task_1', { event_id: 'second_event', supplements: [{ summary: '包括交换内存' }] }))
  assert.equal(addition.delegationId, 'task_1')
  assert.equal(addition.additions[0].objective, '包括交换内存')
})

test('Qwen updates require a current delegation and keep progress separate from question and result commentary', t => {
  const { protocol, feed } = harness(t)
  for (const delegationId of [null, undefined, 'foreign']) {
    assert.throws(() => protocol.delegationUpdate({ delegationId, kind: 'result', content: 'done' }), /not active/)
  }
  feed(delegation())
  for (const [kind, type] of [['progress', 'session.thinking.append'], ['input', 'session.commentary.append'], ['result', 'session.commentary.append']]) {
    const message = protocol.delegationUpdate({ delegationId: 'task_1', kind, content: '任务内容' })
    assert.deepEqual(message, { type, delegation_id: 'task_1', content: '任务内容' })
  }
  assert.throws(() => protocol.delegationUpdate({ delegationId: 'task_1', kind: 'unknown', content: 'x' }), /Unsupported/)
  assert.throws(() => protocol.delegationUpdate({ delegationId: 'task_1', kind: 'result', content: '' }), /nonempty/)
  const error = { code: 'execution_failed', message: '工具失败' }
  assert.deepEqual(protocol.delegationUpdate({ delegationId: 'task_1', kind: 'result', content: '任务失败', error }).error, error)
  protocol.sessionClose()
  assert.throws(() => protocol.delegationUpdate({ delegationId: 'task_1', kind: 'result', content: 'done' }), /not active/)
})

test('progress, commentary and legacy instruction receipts mean acceptance only and errors correlate the client event ID', t => {
  const { feed } = harness(t)
  for (const type of ['session.thinking.appended', 'session.instructions.appended', 'session.commentary.appended']) {
    assert.deepEqual(feed({ type, client_event_id: 'client_1' }), [{ type: 'delegation.update.acknowledged', requestId: 'client_1' }])
    assert.deepEqual(feed({ type }), [])
  }
  const [error] = feed({ type: 'error', event_id: 'server_1', error: { type: 'invalid_request_error', code: 'invalid_event_state', event_id: 'client_2', message: 'unknown delegation' } })
  assert.equal(error.requestId, 'client_2')
  assert.equal(error.error.code, 'invalid_event_state')
  assert.equal(feed({ type: 'error', error: { message: 'transport failure' } })[0].requestId, undefined)
})

test('pending requests preserve actual form questions without tools, UI wording or implicit permission', t => {
  const { protocol, feed } = harness(t)
  feed(delegation())
  const send = request => protocol.delegationUpdate({ delegationId: 'task_1', kind: 'input', request })
  const permission = send({ kind: 'permission', prompt: '是否允许读取项目目录？' })
  assert.equal(permission.type, 'session.thinking.append')
  assert.equal(permission.delegation_id, 'task_1')
  assert.match(permission.content, /等待权限确认/)
  assert.match(permission.content, /客户端的明确授权/)
  const question = send({ kind: 'input', prompt: 'Answer Questions', schema: { properties: {
    q0: { description: '要查看哪个目录？', oneOf: [{ const: 'downloads', title: '下载目录' }, { const: 'desktop', title: '桌面' }] },
    format: { title: '输出格式', enum: ['Markdown', 'PDF'] },
  } } })
  assert.equal(question.type, 'session.commentary.append')
  assert.equal(question.delegation_id, 'task_1')
  assert.match(question.content, /等待用户补充信息.*尚未完成/)
  assert.match(question.content, /要查看哪个目录？\n选项：下载目录 \/ 桌面/)
  assert.match(question.content, /输出格式\n选项：Markdown \/ PDF/)
  assert.ok(question.content.indexOf('要查看') < question.content.indexOf('Answer Questions'))
  for (const content of [permission.content, question.content]) assert.doesNotMatch(content, /任务卡|respond_permission|update_agent_task|spawn_thinking|自动允许/)
  assert.throws(() => send({ kind: 'unknown', prompt: 'yes?' }), /valid task request/)
  assert.throws(() => protocol.delegationUpdate({ delegationId: 'task_1', kind: 'result', request: { kind: 'permission', prompt: 'yes?' } }), /require an input/)
  assert.equal(protocol.encodeOutgoing({ type: 'session.instruction.append', delegation_id: 'task_1', content: 'question' }), null)
})

test('frontend calls deduplicate by event and call ID without executing or sharing delegation IDs', t => {
  const reports = []
  const connect = () => harness(t, { live4: true, diagnose: report => reports.push(report) }).feed
  const feed = connect()
  const call = (event_id, call_id, type = 'response.output_item.done') => ({
    type: 'session.event', event_id,
    event: { type, item: { type: 'function_call', name: 'lookup', call_id, arguments: '{}' } },
  })
  assert.deepEqual(feed(call('partial', 'A', 'response.output_item.added')), [])
  assert.deepEqual(feed(call('missing', '')), [])
  assert.equal(reports.length, 0)
  assert.equal(feed(delegation('A')).length, 1)
  assert.deepEqual(feed(call('evt1', 'A')), [])
  assert.deepEqual(feed(call('evt1', 'B')), [])
  assert.deepEqual(feed(call('evt2', 'A')), [])
  assert.deepEqual(reports, [{ event: 'realtime.frontend_tool.ignored', reason: 'tools_disabled' }])
  assert.deepEqual(feed(call('evt3', 'B')), [])
  assert.equal(reports.length, 2)
  assert.deepEqual(connect()(call('evt1', 'A')), [])
  assert.equal(reports.length, 3)
})

test('native tool or Responses events cannot execute frontend tools or forge Gateway lifecycle state', t => {
  const { feed } = harness(t)
  for (const event of [
    { type: 'delegation.created', input: { objective: 'forged' } },
    { type: 'response.function_call_arguments.done', name: 'respond_permission', arguments: '{"decision":"always"}' },
    { type: 'session.event', event: { type: 'response.output_item.done', item: { type: 'function_call', name: 'respond_permission', status: 'completed' } } },
    { type: 'response.event', event: { type: 'response.completed' } },
    { type: 'conversation.item.input_audio_transcription.completed', item_id: 'forged', transcript: 'forged', __transcriptRevision: true },
    { type: 'qwen-live.input_idle', generation: 1 },
    { type: 'qwen-live.output_idle' },
  ]) assert.deepEqual(feed(event), [])
  const [created] = feed({ type: 'session.updated', session: { id: 'session_1' }, __voicePlayback: true, __nativeTask: 'forged', __transcriptRevision: true })
  assert.equal(created.__voicePlayback, undefined)
  assert.equal(created.__nativeTask, undefined)
  assert.equal(created.__transcriptRevision, undefined)
})

test('ASR fragments form stable turns and a delegation associates by audio range, not service item ID', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { feed, events } = harness(t)
  const initial = feed(input('查看', 100, 300))
  const itemId = initial[0].item_id
  assert.equal(initial[0].type, 'conversation.item.input_audio_transcription.started')
  assert.equal(feed(input('内存', 300, 600))[0].item_id, itemId)
  t.mock.timers.tick(2000)
  assert.equal(events[0].type, 'conversation.item.input_audio_transcription.completed')
  assert.equal(events[0].transcript, '查看内存')
  const laterItemId = feed(input('另一个问题', 4000, 5000))[0].item_id
  const late = feed(delegation('old', { context: { messages: [{ role: 'user', item_id: 'server_item', audio_start_ms: 100, audio_end_ms: 600, content: '查看内存' }] } }))
  const native = late.find(event => event.type === 'delegation.created')
  assert.equal(native.inputItemId, itemId)
  assert.notEqual(native.inputItemId, 'server_item')
  assert.ok(late.every(event => event.type !== 'conversation.item.input_audio_transcription.completed'), 'old delegation cannot prematurely finish the newer utterance')
  const continuation = feed(input('继续说', 5000, 5500))
  assert.equal(continuation[0].item_id, laterItemId)
  assert.equal(continuation[0].text, '另一个问题继续说')
})

test('unmatched or ambiguous audio context never borrows the latest input turn', t => {
  const { feed } = harness(t)
  feed(input('第一个', 100, 500))
  feed(input('第二个', 4000, 4500))
  const native = range => feed(delegation(String(range[0]), { context: { messages: [{ role: 'user', audio_start_ms: range[0], audio_end_ms: range[1], content: '问题' }] } }))
    .find(event => event.type === 'delegation.created')
  assert.equal(native([9000, 10000]).inputItemId, '')
  assert.equal(native([0, 5000]).inputItemId, '')
})

test('late ASR extends the original item without interrupting or overwriting a later utterance', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { feed } = harness(t)
  const itemId = feed(input('查看', 100, 300))[0].item_id
  feed(output('我来检查'))
  t.mock.timers.tick(2000)
  const laterId = feed(input('你好', 4000, 4300))[0].item_id
  const late = feed(input('内存', 300, 700))
  assert.deepEqual(late, [{ type: 'conversation.item.input_audio_transcription.completed', item_id: itemId, transcript: '查看内存', __transcriptRevision: true }])
  assert.notEqual(itemId, laterId)
})

test('duplex assistant audio and captions do not finalize an overlapping user transcript', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { feed, events } = harness(t)
  const itemId = feed(input('我想查', 100, 300))[0].item_id
  const spoken = feed({ type: 'session.output_audio.delta', delta: SPEECH })
  const responseId = spoken.find(event => event.type === 'response.created').response_id
  assert.ok(spoken.every(event => event.type !== 'conversation.item.input_audio_transcription.completed'))
  assert.equal(feed(input('一下', 300, 600))[0].item_id, itemId)
  const caption = feed(output('嗯，你说'))
  assert.equal(caption[0].response_id, responseId)
  assert.ok(caption.every(event => event.type !== 'conversation.item.input_audio_transcription.completed'))
  const continued = feed(input('电脑配置', 600, 900))
  assert.deepEqual(continued.map(event => event.type), ['conversation.item.input_audio_transcription.delta'])
  assert.equal(continued[0].text, '我想查一下电脑配置')
  t.mock.timers.tick(2000)
  const completed = events.filter(event => event.type === 'conversation.item.input_audio_transcription.completed')
  assert.deepEqual(completed, [{ type: 'conversation.item.input_audio_transcription.completed', item_id: itemId, transcript: '我想查一下电脑配置' }])
})

test('a native delegation does not finalize ongoing ASR even when it refers to that same input', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { feed, events } = harness(t)
  const itemId = feed(input('查询内存', 100, 600))[0].item_id
  const delegated = feed(delegation('overlap', { context: { messages: [
    { role: 'user', content: '查询内存', audio_start_ms: 100, audio_end_ms: 600 },
  ] } }))
  assert.deepEqual(delegated.map(event => event.type), ['delegation.created'])
  assert.equal(delegated[0].inputItemId, itemId)
  const continued = feed(input('还有硬盘', 600, 1000))
  assert.equal(continued[0].item_id, itemId)
  assert.equal(continued[0].text, '查询内存还有硬盘')
  t.mock.timers.tick(2000)
  assert.equal(events[0].transcript, '查询内存还有硬盘')
})

test('natural speech during output does not cancel, clear or close playing audio', t => {
  const { feed } = harness(t)
  const speaking = feed({ type: 'session.output_audio.delta', delta: SPEECH })
  const responseId = speaking[0].response_id
  const interrupting = feed(input('等等', 1000, 1500))
  assert.deepEqual(interrupting.map(event => event.type), ['conversation.item.input_audio_transcription.started', 'conversation.item.input_audio_transcription.delta'])
  assert.equal(feed({ type: 'session.output_audio.delta', delta: SPEECH })[0].response_id, responseId)
  assert.ok(interrupting.every(event => !event.type.includes('speech_started') && !event.type.includes('response.done')))
})

test('idle media segmentation is local-only and silence cannot hold output open indefinitely', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { feed, events } = harness(t)
  assert.deepEqual(feed({ type: 'session.output_audio.delta', delta: SILENCE }), [])
  const responseId = feed(output('你好'))[0].response_id
  feed({ type: 'session.output_audio.delta', delta: SPEECH })
  t.mock.timers.tick(1000)
  feed({ type: 'session.output_audio.delta', delta: SILENCE })
  assert.deepEqual(feed({ type: 'qwen-live.output_idle', generation: 2 }), [])
  t.mock.timers.tick(500)
  assert.deepEqual(events.map(event => event.type), ['response.output_audio_transcript.done', 'response.done'])
  assert.equal(events[1].response_id, responseId)
  assert.equal(events[1].__voicePlayback, true)
  assert.equal(events[1].response.status, 'completed')
  assert.ok(events.every(event => event.type !== 'delegation.update.acknowledged'))
})

test('session closure cancels timers and rejects old delegations rather than replaying them', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { protocol, feed, events } = harness(t)
  feed(delegation())
  feed(input('你好', 0, 500))
  feed(output('你好'))
  const closed = feed({ type: 'session.closed', reason: 'expired' })
  assert.equal(closed.at(-1).type, 'error')
  assert.match(closed.at(-1).error.message, /expired/)
  assert.equal(closed.find(event => event.type === 'response.done').response.status, 'incomplete')
  t.mock.timers.tick(3000)
  assert.deepEqual(events, [])
  assert.deepEqual(feed(delegation('after_close')), [])
  assert.throws(() => protocol.delegationUpdate({ delegationId: 'task_1', kind: 'result', content: 'late' }), /not active/)
  const second = createQwenLiveProtocol()
  assert.throws(() => second.delegationUpdate({ delegationId: 'task_1', kind: 'result', content: 'replay' }), /not active/)
  second.sessionClose()
})

test('a changed service session identity fails closed, and duplicate transcripts do not append twice', t => {
  const { protocol, feed } = harness(t)
  const frame = { ...input('你好', 100, 500), event_id: 'asr_1' }
  assert.equal(feed(frame).length, 2)
  assert.deepEqual(feed(frame), [])
  assert.throws(() => feed({ type: 'session.updated', session: { id: 'different' } }), /identity changed/)
  assert.deepEqual(feed(delegation()), [])
  assert.throws(() => protocol.delegationUpdate({ delegationId: 'task_1', kind: 'result', content: 'late' }), /not active/)
})

test('control deduplication fails closed at its bound instead of forgetting executable IDs', t => {
  const { feed } = harness(t)
  for (let index = 0; index < 1024; index++) assert.equal(feed(delegation(`d${index}`)).length, 1)
  assert.throws(() => feed(delegation('overflow')), /control history limit/)
  assert.deepEqual(feed(delegation('d0')), [])
})

test('the Qwen media clock starts only after session.updated and repeated updates cannot multiply it', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 0 })
  const sent = []
  const protocol = createQwenLiveProtocol({ send: (payload, options) => { sent.push({ payload, options }); return true } })
  t.after(() => protocol.sessionClose())
  protocol.normalizeIncoming({ type: 'session.created', session: { id: 'clock_session' } })
  t.mock.timers.tick(500)
  assert.deepEqual(sent, [])
  protocol.normalizeIncoming({ type: 'session.updated', session: { id: 'clock_session' } })
  t.mock.timers.tick(99)
  assert.deepEqual(sent, [])
  t.mock.timers.tick(1)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].payload.type, 'session.input_audio.append')
  assert.deepEqual(Buffer.from(sent[0].payload.audio, 'base64'), Buffer.alloc(3200))
  assert.deepEqual(sent[0].options, { audio: true, correlate: false })
  protocol.normalizeIncoming({ type: 'session.updated', session: { id: 'clock_session' } })
  t.mock.timers.tick(100)
  assert.equal(sent.length, 2)
})

test('real microphone frames suppress clock fill for their duration plus scheduling jitter', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 0 })
  const sent = []
  const { protocol } = harness(t, { send: payload => { sent.push(payload); return true } })
  const realFrame = Buffer.alloc(3200, 0x20).toString('base64')
  protocol.audioAppend(realFrame)
  t.mock.timers.tick(100)
  assert.equal(sent.length, 0)
  t.mock.timers.tick(1)
  protocol.audioAppend(realFrame)
  t.mock.timers.tick(99)
  assert.equal(sent.length, 0, 'a frame just after the clock tick remains protected at the next tick')
  t.mock.timers.tick(100)
  assert.equal(sent.length, 1, 'no real frame for more than 150 ms resumes the idle clock')
  const longFrame = Buffer.alloc(16000).toString('base64') // 500 ms at 16 kHz PCM16.
  protocol.audioAppend(longFrame)
  for (let count = 0; count < 5; count++) t.mock.timers.tick(100)
  assert.equal(sent.length, 1, 'a longer captured chunk is not duplicated by 100 ms clock frames')
  t.mock.timers.tick(100)
  assert.equal(sent.length, 2)
})

test('mute keeps fallback PCM until its matching acknowledgement, then unmute restores input', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 0 })
  const sent = []
  const { protocol, feed } = harness(t, { send: payload => { sent.push(payload); return true } })
  const microphone = Buffer.alloc(3200, 0x20).toString('base64')
  protocol.audioAppend(microphone)
  const mute = protocol.encodeOutgoing(protocol.inputMute())
  assert.equal(protocol.audioAppend(microphone), null)
  t.mock.timers.tick(100)
  assert.equal(sent.length, 1, 'an unacknowledged mute must not stop the fallback clock')
  feed({ type: 'session.input_audio.muted', client_event_id: 'unrelated' })
  feed({ type: 'session.input_audio.muted' })
  t.mock.timers.tick(100)
  assert.equal(sent.length, 2)
  assert.ok(sent.every(payload => Buffer.from(payload.audio, 'base64').equals(Buffer.alloc(3200))))
  assert.deepEqual(feed({ type: 'session.input_audio.muted', client_event_id: mute.event_id }), [])
  t.mock.timers.tick(1000)
  assert.equal(sent.length, 2, 'the confirmed service mute replaces client-generated silence')
  assert.equal(protocol.audioAppend(microphone), null)
  protocol.encodeOutgoing(protocol.inputUnmute())
  t.mock.timers.tick(100)
  assert.equal(sent.length, 3, 'unmute restores the fallback even before a microphone frame arrives')
  assert.equal(protocol.audioAppend(microphone).audio, microphone)
  t.mock.timers.tick(100)
  assert.equal(sent.length, 3, 'the recovered microphone frame is not duplicated by fallback PCM')
})

test('late mute acknowledgements cannot pause unmuted input or a newer mute request', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 0 })
  const sent = []
  const { protocol, feed } = harness(t, { send: payload => { sent.push(payload); return true } })
  const first = protocol.encodeOutgoing(protocol.inputMute())
  protocol.encodeOutgoing(protocol.inputUnmute())
  feed({ type: 'session.input_audio.muted', client_event_id: first.event_id })
  t.mock.timers.tick(100)
  assert.equal(sent.length, 1)
  const second = protocol.encodeOutgoing(protocol.inputMute())
  assert.notEqual(first.event_id, second.event_id)
  feed({ type: 'session.input_audio.muted', client_event_id: first.event_id })
  t.mock.timers.tick(100)
  assert.equal(sent.length, 2, 'the old mute receipt cannot confirm the newer request')
  feed({ type: 'session.input_audio.muted', client_event_id: second.event_id })
  t.mock.timers.tick(500)
  assert.equal(sent.length, 2)
})

test('a rejected mute preserves fallback PCM and invalidates its subsequent acknowledgement', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 0 })
  const sent = []
  const { protocol, feed } = harness(t, { send: payload => { sent.push(payload); return true } })
  const mute = protocol.encodeOutgoing(protocol.inputMute())
  const [error] = feed({ type: 'error', error: {
    event_id: mute.event_id, code: 'invalid_event_state', message: 'mute rejected',
  } })
  assert.equal(error.requestId, mute.event_id)
  assert.equal(error.error.code, 'invalid_event_state')
  feed({ type: 'session.input_audio.muted', client_event_id: mute.event_id })
  t.mock.timers.tick(500)
  assert.equal(sent.length, 5)
  assert.equal(protocol.audioAppend(SPEECH), null, 'a service rejection must not leak the muted microphone')
  const retry = protocol.encodeOutgoing(protocol.inputMute())
  feed({ type: 'session.input_audio.muted', client_event_id: retry.event_id })
  t.mock.timers.tick(500)
  assert.equal(sent.length, 5)
})

test('client close, transport close and service close each stop the Qwen media clock', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 0 })
  for (const close of [
    protocol => protocol.sessionClose('client_closed'),
    protocol => protocol.sessionClose('transport_closed'),
    protocol => protocol.normalizeIncoming({ type: 'session.closed', reason: 'expired' }),
  ]) {
    const sent = []
    const { protocol } = harness(t, { send: payload => { sent.push(payload); return true } })
    t.mock.timers.tick(100)
    assert.equal(sent.length, 1)
    const mute = protocol.encodeOutgoing(protocol.inputMute())
    close(protocol)
    protocol.normalizeIncoming({ type: 'session.input_audio.muted', client_event_id: mute.event_id })
    protocol.inputUnmute()
    t.mock.timers.tick(500)
    assert.equal(sent.length, 1)
    assert.equal(protocol.audioAppend(SPEECH), null)
  }
})

test('failed clock sends stop all local timers and reject future updates on that connection', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 })
  for (const sendFailure of [() => false, () => { throw new Error('closed socket') }]) {
    let attempts = 0
    const { protocol, feed, events } = harness(t, { send: () => { attempts++; return sendFailure() } })
    feed(delegation())
    feed(input('用户仍在说话', 0, 100))
    feed(output('助手仍在说话'))
    t.mock.timers.tick(100)
    assert.equal(attempts, 1)
    t.mock.timers.tick(2500)
    assert.equal(attempts, 1)
    assert.deepEqual(events, [], 'input/output timers are also cancelled on transport failure')
    assert.throws(() => protocol.delegationUpdate({ delegationId: 'task_1', kind: 'result', content: 'late' }), /not active/)
    assert.deepEqual(feed({ type: 'session.updated', session: { id: 'session_1' } }), [])
  }
})
