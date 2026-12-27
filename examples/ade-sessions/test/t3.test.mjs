import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createT3 } from '../t3.mjs'

const updatedAt = '2026-10-01T01:23:45.000Z'
const thread = {
  threadId: '42', title: '修复登录', status: 'running', projectId: 'mobile', updatedAt,
  archived: false, pendingRequestCount: 0, worktreePath: 'private-token',
}

// Minimal stdio MCP peer. No network, credentials or running T3 instance.
function tool({ name, arguments: args }) {
  const { threadId } = args
  if (name === 't3_thread_list') {
    assert.equal(args.allProjects, true)
    assert.equal(args.includeSubagents, false)
    assert.ok(Number.isInteger(args.limit) && args.limit > 0 && args.limit <= 100)
    if (args.cursor === 1) return { threads: [{ ...thread, waitingForInput: true }], nextCursor: null }
    assert.ok(!args.cursor)
    return { threads: [thread], nextCursor: 1 }
  }
  if (name === 't3_thread_read') {
    assert.equal(args.view, 'messages')
    assert.equal(args.maxCharsPerItem, 2000)
    const changes = {
      moved: { movedTo: { threadId: 'elsewhere' } },
      pending: { pendingRequestCount: 1 },
      question: { pendingQuestionRequestIds: ['request-1'] },
      readonly: { readOnly: true },
      archived: { archived: true },
      unknown: { status: 'unknown' },
      wrong: { threadId: 'wrong-target' },
    }
    const reply = threadId === 'pid' ? String(process.pid) : threadId === 'long' ? '📱'.repeat(2100) : '已复现'
    return {
      thread: { ...thread, threadId, ...changes[threadId] },
      items: [
        { position: 8, type: 'assistant_message', text: reply, visibility: 'local', sourceThreadId: threadId },
        { position: 4, type: 'assistant_message', text: 'older' },
        { position: 9, type: 'user_message', text: 'private-token' },
        { position: 10, type: 'assistant_message', visibility: 'inherited', sourceThreadId: 'parent', text: 'private-token' },
        { position: 11, type: 'assistant_message', subagentId: 'child', text: 'private-token' },
      ].filter(item => threadId !== 'empty' || item.position > 8),
    }
  }
  assert.equal(name, 't3_thread_send')
  assert.ok(args.message)
  assert.match(args.clientRequestId, /^[a-f0-9-]{36}$/)
  assert.ok(['queue', 'steer'].includes(args.mode))
  const result = { threadId, messageId: 'msg-1', runId: 'run-1', status: 'running', next: 'private-token' }
  if (threadId === 'wrong') return { ...result, threadId: 'wrong-target', delivery: 'started' }
  if (threadId === 'unexpected') return { ...result, delivery: 'restarted' }
  if (threadId === 'idle') return { ...result, delivery: 'started' }
  if (threadId === 'warming' || args.mode === 'queue') return { ...result, delivery: 'queued' }
  return { ...result, delivery: 'steered', read: threadId === 'ack' }
}

async function serve() {
  console.error('private-token')
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line)
    if (id == null) continue
    let result
    if (method === 'initialize') {
      result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 't3', version: '1' } }
    } else {
      const key = params.arguments.threadId
      if (key === 'hang') continue
      if (key === 'permission') {
        const text = JSON.stringify({
          _tag: 'OrchestratorMcpFailure', code: 'runtime_mode_escalation_denied', message: 'private-token',
        })
        result = { isError: true, content: [{ type: 'text', text }] }
        console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
        continue
      }
      try {
        if (key === 'denied') throw new Error('private-token')
        if (key === 'exit') process.exit(0)
        const data = tool(params)
        const content = [{ type: 'text', text: JSON.stringify(data) }]
        result = key === 'long' ? { content } : { content, structuredContent: data }
      } catch {
        result = { isError: true, content: [{ type: 'text', text: 'private-token' }] }
      }
    }
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
  }
}

function adapter(t) {
  const provider = createT3({ command: process.execPath, args: [fileURLToPath(import.meta.url), '--fixture'] })
  t.after(() => provider.close())
  return provider
}

if (process.argv[2] === '--fixture') {
  await serve()
} else {
  test('list and read use a single bridge, returning only session fields and latest assistant reply', async t => {
    const provider = adapter(t)
    const [a, b, page] = await Promise.all([provider.read('pid'), provider.read('pid'), provider.list({ limit: 5 })])
    assert.equal(a.reply, b.reply)
    const session = { id: '42', title: '修复登录', state: 'running', workspace: 'mobile', updatedAt, canSend: true }
    assert.deepEqual(page, { sessions: [session], nextCursor: 1 })
    assert.deepEqual(await provider.list({ cursor: '1' }), { sessions: [{ ...session, canSend: false }] })
    assert.deepEqual(await provider.read('42'), { ...session, reply: '已复现' })
    assert.equal((await provider.read('long')).reply, '📱'.repeat(2000))
    assert.equal((await provider.read('empty')).reply, undefined)
    await provider.close()
    await assert.rejects(provider.list({}))
    assert.throws(() => process.kill(Number(a.reply), 0), { code: 'ESRCH' })
  })

  test('blocked targets, identity mismatches, invalid cursors and MCP errors fail safely', async t => {
    const provider = adapter(t)
    for (const id of ['moved', 'pending', 'question', 'readonly', 'archived', 'unknown']) {
      assert.equal((await provider.read(id)).canSend, false)
    }
    for (const op of [() => provider.read('wrong'), () => provider.send('wrong', 'hi'),
      () => provider.list({ cursor: 'private-token' }), () => provider.read('denied'),
      () => provider.send('unexpected', 'hi')]) {
      await assert.rejects(op, error => !String(error).includes('private-token'))
    }
  })

  test('send reflects T3 delivery, even if steering starts a turn or queues a message', async t => {
    const provider = adapter(t)
    assert.deepEqual(await provider.send('permission', 'hi'), {
      delivery: 'rejected', reason: 'runtime_mode_escalation_denied',
    })
    const queued = await provider.send('42', 'later')
    assert.equal(queued.delivery, 'queued')
    assert.equal(queued.runId, 'run-1')
    assert.equal(queued.read, undefined)
    assert.doesNotMatch(JSON.stringify(queued), /private-token/)
    const steer = await provider.send('42', 'correct', { steer: true })
    assert.equal(steer.delivery, 'steered')
    assert.equal(steer.read, false)
    assert.equal((await provider.send('ack', 'now', { steer: true })).read, true)
    assert.notEqual(queued.requestId, steer.requestId)
    assert.equal((await provider.send('idle', 'go', { steer: true })).delivery, 'started')
    assert.equal((await provider.send('warming', 'wait', { steer: true })).delivery, 'queued')
  })

  test('aborting the first caller keeps a concurrent dial alive and later calls reconnect after exit', async t => {
    const provider = adapter(t)
    const controller = new AbortController()
    const failed = provider.read('hang', { signal: controller.signal })
    const next = provider.read('pid')
    controller.abort(new Error('private-token'))
    await assert.rejects(failed, error => !String(error).includes('private-token'))
    const original = await next
    await assert.rejects(provider.read('exit'))
    assert.notEqual((await provider.read('pid')).reply, original.reply)
  })

  test('missing bridges fail with a static error and can be safely closed', async () => {
    const provider = createT3({ command: '/nonexistent/private-token' })
    await assert.rejects(provider.list(), error => !String(error).includes('private-token'))
    await provider.close()
    assert.throws(() => createT3({ command: {} }), /Invalid T3 bridge configuration/)
  })

  test('cancelling a call leaves the shared connection usable', async t => {
    const provider = adapter(t)
    const { reply } = await provider.read('pid')
    await assert.rejects(provider.read('hang', { signal: AbortSignal.timeout(25) }))
    const pending = assert.rejects(provider.read('hang'))
    assert.equal((await provider.read('pid')).reply, reply)
    await provider.close()
    await pending
  })
}
