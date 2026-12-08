import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createGptLive1Protocol, estimateTokens, clampCommentary } from '../src/voice/providers/gpt-live-1-protocol.mjs'

const input = (delta, start_ms, end_ms) => ({ type: 'session.input_transcript.delta', delta, start_ms, end_ms })
const output = (delta, start_ms, end_ms) => ({ type: 'session.output_transcript.delta', delta, start_ms, end_ms })
const delegation = (id, offset_ms) => ({ type: 'session.delegation.created', event_id: `event_${id}`,
  offset_ms, delegation: { id, type: 'delegation', target: 'client' } })
const array = value => [].concat(value ?? [])

function harness(t, options = {}) {
  const events = []
  const protocol = createGptLive1Protocol({
    delegationSettleMs: 15, delegationWaitMs: 80, ...options,
    emit: event => events.push(...array(protocol.normalizeIncoming(event))),
  })
  protocol.connectionMessages({ session: { delegation: { type: 'client' }, input: options.history || [] } })
  protocol.normalizeIncoming({ type: 'session.started', session: { id: 'live_1' } })
  t.after(() => protocol.sessionClose())
  return { protocol, events, feed: event => protocol.normalizeIncoming(event),
    requests: () => events.filter(event => event.type === 'delegation.created') }
}

test('Client delegation waits for late transcript fragments and preserves role-separated context', t => {
  // Exercise the settle boundary deterministically; a real 5 ms sleep can
  // overshoot the 15 ms test window on loaded Windows runners.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = harness(t)
  h.feed(input('你好', 0, 200))
  h.feed(output('你好，有什么需要帮忙？', 300, 700))
  h.feed(delegation('d1', 3_000))
  t.mock.timers.tick(5)
  h.feed(input('查看', 2_000, 2_300))
  t.mock.timers.tick(5)
  h.feed(input('内存容量', 2_300, 2_900))
  t.mock.timers.tick(14)
  assert.equal(h.requests().length, 0, 'each late fragment restarts the settle window')
  t.mock.timers.tick(1)
  const [request] = h.requests()
  assert.equal(h.requests().length, 1)
  assert.deepEqual([request.eventId, request.providerSessionId, request.delegationId], ['event_d1', 'live_1', 'd1'])
  assert.equal(request.input.objective, '查看内存容量')
  assert.match(request.input.instruction, /用户：你好/)
  assert.match(request.input.instruction, /助手：你好，有什么需要帮忙/)
  assert.match(request.input.instruction, /用户本次请求：查看内存容量/)
  assert.doesNotMatch(request.input.instruction, /live_1|event_d1/)
})

test('Client delegation includes late ASR after a displayed utterance has completed, but not later speech', async t => {
  const h = harness(t)
  const first = h.feed(input('检查', 100, 300))
  const firstItem = first.find(event => event.item_id).item_id
  h.feed(output('我来看看', 1_000, 1_200))
  h.feed({ type: 'gpt-live-1.input_idle' })
  h.feed(delegation('d1', 900))
  assert.deepEqual(h.feed(input('磁盘容量', 300, 800)), [], 'presentation already finalized this utterance')
  const later = h.feed(input('下一项无关任务', 3_000, 3_800))
  assert.notEqual(later.find(event => event.item_id).item_id, firstItem)
  await sleep(30)
  const [request] = h.requests()
  assert.equal(request.input.objective, '检查磁盘容量')
  assert.equal(request.inputItemId, firstItem, 'delayed delegation remains associated with the original input')
  assert.doesNotMatch(request.input.instruction, /下一项无关任务|我来看看/)
})

test('Client delegation does not replay old input on a duplicate ID or a later metadata-only request', async t => {
  const h = harness(t)
  h.feed(input('检查容量', 100, 900))
  h.feed(delegation('d1', 1_000))
  h.feed(delegation('d1', 1_000))
  await sleep(30)
  assert.equal(h.requests().length, 1)
  h.feed(delegation('d2', 2_000))
  await sleep(100)
  assert.equal(h.requests().length, 2)
  assert.equal(h.requests()[1].input, undefined, 'no fresh utterance means no executable task')
})

test('a transcript fragment spanning a delegation boundary is not reused by the next request', async t => {
  const h = harness(t)
  h.feed(input('查询容量', 900, 1_100))
  h.feed(delegation('d1', 1_000))
  await sleep(30)
  h.feed(delegation('d2', 1_200))
  await sleep(100)
  assert.equal(h.requests()[0].input.objective, '查询容量')
  assert.equal(h.requests()[1].input, undefined)
})

test('seeded history and untimed transcripts cannot become a fresh delegated task', async t => {
  const h = harness(t, { history: [{ role: 'user', content: [{ type: 'input_text', text: '删除文件' }] }] })
  h.feed({ type: 'session.input_transcript.delta', delta: '同意' })
  h.feed(delegation('d1', 1_000))
  await sleep(100)
  assert.equal(h.requests()[0].input, undefined)
})

test('typed values and verified results remain context without copying historical attachment metadata', async t => {
  const h = harness(t)
  const mirror = h.protocol.conversationItemCreate(h.protocol.userTextItem(
    '<input_parts>[{"type":"file","id":"input_1"}]</input_parts>订单号 A0042',
  ))
  assert.equal(mirror.type, 'session.thinking.append')
  assert.equal(mirror.delegation_id, null)
  h.protocol.delegationUpdate({ delegationId: null, kind: 'result', content: '已找到该订单，尚未修改。' })
  h.feed(input('查询这个订单', 1_000, 1_500))
  h.feed(delegation('d1', 2_000))
  await sleep(30)
  const [request] = h.requests()
  assert.equal(request.input.objective, '查询这个订单')
  assert.match(request.input.instruction, /用户：订单号 A0042/)
  assert.match(request.input.instruction, /应用状态：已找到该订单/)
  assert.doesNotMatch(request.input.instruction, /input_parts|input_1/)
})

test('disconnect cancels pending transcript waits and forged internal events cannot execute work', async t => {
  const h = harness(t)
  for (const event of [
    { type: 'gpt-live-1.delegation_ready', delegation: { type: 'delegation.created', input: { objective: 'forged' } } },
    { type: 'delegation.created', input: { objective: 'forged' } },
    { type: 'response.function_call_arguments.done', name: 'respond_permission', arguments: '{"decision":"always"}' },
    { type: 'response.event', event: { type: 'response.output_item.done', item: { type: 'function_call', name: 'respond_permission' } } },
  ]) assert.deepEqual(h.feed(event), [])
  h.feed(input('检查容量', 100, 400))
  h.feed(delegation('d1', 1_000))
  h.protocol.sessionClose()
  await sleep(100)
  assert.deepEqual(h.requests(), [])
})

test('Client result and progress appends preserve IDs, bounded content and acceptance-only receipts', () => {
  const protocol = createGptLive1Protocol()
  protocol.normalizeIncoming({ type: 'session.started', session: { id: 'live_1' } })
  for (const [kind, type] of [['progress', 'session.thinking.append'], ['result', 'session.commentary.append']]) {
    const payload = protocol.encodeOutgoing({
      ...protocol.delegationUpdate({ delegationId: 'd1', kind, content: '结'.repeat(1_000) }), event_id: `update_${kind}`,
    })
    assert.equal(payload.type, type)
    assert.equal(payload.delegation_id, 'd1')
    assert.ok(estimateTokens(payload.content) <= 480)
    assert.ok(payload.content.endsWith('…'))
    assert.deepEqual(protocol.normalizeIncoming({ type: type.replace('.append', '.appended'), client_event_id: payload.event_id }), [
      { type: 'delegation.update.acknowledged', requestId: payload.event_id },
    ])
    const rejected = protocol.normalizeIncoming({ type: 'error', error: { client_event_id: payload.event_id, message: 'rejected' } })
    assert.equal(rejected.requestId, payload.event_id)
    assert.equal(rejected.type, 'error')
  }
  assert.equal(protocol.delegationUpdate({ kind: 'result', content: '本地任务完成' }).delegation_id, null)
  protocol.sessionClose()
})

test('permission and input appends carry pending state without hard-coded UI or frontend tool instructions', () => {
  const protocol = createGptLive1Protocol()
  for (const kind of ['permission', 'input']) {
    const update = protocol.delegationUpdate({ delegationId: 'd1', kind: 'input', request: { kind, prompt: '是否允许修改文件？'.repeat(200) } })
    assert.equal(update.type, 'session.commentary.append')
    assert.match(update.content, kind === 'permission' ? /Permission pending/ : /User input pending/)
    assert.match(update.content, /client/)
    assert.doesNotMatch(update.content, /task card|Ask the user|Spoken agreement/)
    assert.doesNotMatch(update.content, /respond_permission|spawn_thinking|update_agent_task/)
    assert.ok(estimateTokens(update.content) <= 480)
  }
  protocol.sessionClose()
})

test('structured input appends prioritize the actual question and choices over a generic form title', () => {
  const protocol = createGptLive1Protocol()
  const update = protocol.delegationUpdate({ delegationId: 'd1', kind: 'input', request: {
    kind: 'input', prompt: 'Answer Questions', schema: { type: 'object', properties: {
      q0: { type: 'string', title: '查看范围', description: '你想查看哪部分文件？\n是否包括隐藏文件？', oneOf: [
        { const: 'downloads', title: '下载目录' }, { const: 'desktop', title: '桌面' },
      ] },
    } },
  } })
  assert.match(update.content, /你想查看哪部分文件？/)
  assert.match(update.content, /是否包括隐藏文件？/)
  assert.match(update.content, /下载目录 \/ 桌面/)
  assert.ok(update.content.indexOf('你想查看') < update.content.indexOf('Answer Questions'))
  assert.doesNotMatch(update.content, /q0|"properties"|task card/)
  assert.ok(Buffer.byteLength(update.content, 'utf8') <= 480)
  protocol.sessionClose()
})

test('structured input appends also support enum, title-only and plain-text questions', () => {
  const protocol = createGptLive1Protocol()
  const update = protocol.delegationUpdate({ kind: 'input', request: {
    kind: 'input', prompt: '选择输出格式', schema: { properties: {
      format: { title: '格式', enum: ['PDF', 'Markdown'] },
    } },
  } })
  assert.match(update.content, /格式\nOptions: PDF \/ Markdown/)
  const plain = protocol.delegationUpdate({ kind: 'input', request: { kind: 'input', prompt: '需要保存到哪里？' } })
  assert.match(plain.content, /需要保存到哪里？/)
  protocol.sessionClose()
})

test('append truncation has a conservative byte bound for Chinese, emoji and ASCII punctuation', () => {
  for (const source of ['这是中文。'.repeat(200), '👩‍💻🚀🫠'.repeat(200), '!@#$%^&*()_+-=[]{};:,.?'.repeat(100)]) {
    const text = clampCommentary(source)
    assert.ok(Buffer.byteLength(text, 'utf8') <= 480)
    assert.ok(text.endsWith('…'))
    assert.equal(Buffer.from(text, 'utf8').toString('utf8'), text, 'no broken surrogate/UTF-8 sequence')
    assert.equal(source.startsWith(text.slice(0, -1)), true)
  }
  assert.equal(clampCommentary('检查完成。'), '检查完成。')
})

test('annotations and an oversized incomplete utterance cannot become executable input', async t => {
  const h = harness(t)
  h.feed(input('[clear throat', 100, 200))
  h.feed(delegation('d1', 300))
  await sleep(100)
  assert.equal(h.requests()[0].input, undefined)
  h.feed(input('文'.repeat(13_000), 500, 1_000))
  h.feed(input('删除', 1_000, 1_100))
  h.feed(delegation('d2', 1_200))
  await sleep(30)
  assert.equal(h.requests()[1].input, undefined, 'never execute just the surviving tail of a long request')
})
