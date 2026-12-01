import assert from 'node:assert/strict'
import test from 'node:test'
import { RealtimeFrontend, REALTIME_PROVIDERS } from '../src/voice/realtime-provider.mjs'

function harness(t, timeout = 1000) {
  const sent = [], events = []
  const frontend = new RealtimeFrontend({
    provider: { ...REALTIME_PROVIDERS.s2s, key: 'native-test',
      capabilities: { nativeDelegation: true },
      createProtocol: () => ({ ...REALTIME_PROVIDERS.s2s.protocol,
        normalizeIncoming: event => event,
        encodeOutgoing: event => event,
        delegationUpdate: update => ({ type: 'native.update', ...update }),
      }),
    },
    delegationUpdateTimeoutMs: timeout,
    onEvent: event => events.push(event),
  })
  frontend.ready = true
  frontend.ws = { readyState: 1, send: raw => sent.push(JSON.parse(raw)), close() {} }
  t.after(() => frontend.close())
  return { frontend, sent, events }
}

test('native updates bypass active responses and settle only on their own service receipt', async t => {
  const { frontend, sent, events } = harness(t)
  frontend.activeResponses.add('still-speaking')
  const pending = frontend.sendDelegationUpdate({ delegationId: 'work', kind: 'result', content: 'done' })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].delegationId, 'work')
  let settled = false
  pending.then(() => { settled = true })
  frontend.handleProviderEvent({ type: 'delegation.update.acknowledged', requestId: 'unrelated' })
  await Promise.resolve()
  assert.equal(settled, false)
  frontend.handleProviderEvent({ type: 'delegation.update.acknowledged', requestId: sent[0].event_id })
  assert.deepEqual(await pending, { accepted: true })
  assert.deepEqual(events, [], 'no synthesized playback completion')
  assert.equal(frontend.activeResponses.has('still-speaking'), true)
})

test('native update failures, timeout and reset never cancel another response', async t => {
  const { frontend, sent, events } = harness(t, 15)
  const rejected = frontend.sendDelegationUpdate({ delegationId: null, kind: 'progress', content: 'pending' })
  frontend.handleProviderEvent({ type: 'error', requestId: sent[0].event_id, error: { message: 'refused' } })
  await assert.rejects(rejected, /refused/)
  const timedOut = frontend.sendDelegationUpdate({ delegationId: 'work', kind: 'result', content: 'done' })
  await assert.rejects(timedOut, /确认超时/)
  frontend.handleProviderEvent({ type: 'error', requestId: sent[1].event_id, error: { message: 'late' } })
  assert.deepEqual(events, [])
  const reset = frontend.sendDelegationUpdate({ delegationId: 'work', kind: 'progress', content: 'still working' })
  frontend.resetResponses()
  await assert.rejects(reset, /重置/)
  assert.equal(frontend.delegationUpdateWaiters.size, 0)
})

test('ordinary realtime providers do not send native task messages', async () => {
  const frontend = new RealtimeFrontend({ provider: REALTIME_PROVIDERS.s2s })
  await assert.rejects(frontend.sendDelegationUpdate({ delegationId: 'work', kind: 'result', content: 'done' }), /不支持原生/)
})

test('tool-less native providers reject accidental function outputs explicitly', async () => {
  const frontend = new RealtimeFrontend({ provider: { ...REALTIME_PROVIDERS.s2s,
    capabilities: { nativeDelegation: true, clientResponses: false },
  } })
  await assert.rejects(frontend.sendFunctionOutput('unused', { ok: true }), /不支持 Function Call/)
})
