import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'
import {
  applyResponseEvent,
  buildConversationTurns,
  mergeConversationHistory,
  upsertAssistantTranscript,
  upsertUserTranscript,
} from '../src/message-order.js'

const call = {
  type: 'tool.call',
  callId: 'a',
  name: 'lookup',
  surface: 'frontend',
  responseId: 'r1',
  status: 'received',
  arguments: { query: 'private question' },
}

test('speech interruption leaves calls pending, and a late result stays in its original turn', () => {
  let items = upsertAssistantTranscript([], {
    id: 'voice:r1', turnId: 'one', content: 'Checking',
  })
  items = applyResponseEvent(items, call, 'one')
  items = applyResponseEvent(items, { type: 'response.interrupted', responseId: 'r1' })
  assert.equal(items[0].interrupted, true)
  assert.equal(items[1].status, 'received')
  items = upsertAssistantTranscript(items, {
    id: 'voice:r2', turnId: 'one', content: 'Anything else?',
  })
  items = upsertUserTranscript(items, {
    id: 'user:two', turnId: 'two', content: 'New question',
  })
  items = applyResponseEvent(items, {
    ...call, status: 'completed', durationMs: 0, result: 'private answer',
  }, 'two')
  const [first, second] = buildConversationTurns(items, [])
  assert.deepEqual(first.beforeActivities.map(row => row.role), ['assistant', 'tool', 'assistant'])
  assert.equal(first.beforeActivities[1].status, 'completed')
  assert.equal(first.beforeActivities[1].durationMs, 0)
  assert.deepEqual(second.messages.map(row => row.role), ['user'])
  assert.doesNotMatch(JSON.stringify(items), /private|arguments|result/)
  assert.strictEqual(applyResponseEvent(items, call, 'two'), items)
})

test('parallel calls settle independently and only explicit results resolve disconnected calls', () => {
  const other = { ...call, callId: 'b', surface: 'backend', turnId: 'one' }
  let items = applyResponseEvent([], { ...call, turnId: 'one' })
  items = applyResponseEvent(items, other)
  items = applyResponseEvent(items, { ...other, status: 'failed' })
  items = applyResponseEvent(items, { type: 'gateway.disconnected' })
  assert.deepEqual(items.map(row => row.status), ['disconnected', 'failed'])
  items = applyResponseEvent(items, { ...call, status: 'completed' })
  items = applyResponseEvent(items, { ...other, status: 'completed' })
  assert.deepEqual(items.map(row => row.status), ['completed', 'failed'])
})

test('invalid tool metadata and unsupported states never enter the timeline', () => {
  const items = []
  for (const extra of [{ name: { private: true } }, { callId: '' }, { status: 'unknown' }]) {
    assert.strictEqual(applyResponseEvent(items, { ...call, ...extra }), items)
  }
})

test('the tool window does not displace transcript history on reconnect', () => {
  let items = []
  for (let i = 0; i < 80; i++) {
    items = applyResponseEvent(items, { ...call, callId: String(i), name: `tool_${i}` })
  }
  const history = Array.from({ length: 45 }, (_, i) => ({ id: `user:${i}`, role: 'user', content: 'Hi' }))
  items = mergeConversationHistory(items, history)
  assert.equal(items.length, 40 + 64)
  assert.equal(items[0].id, 'user:5')
  assert.equal(items[40].name, 'tool_16')
})

let server
let ToolActivity
let setRuntimeLanguage

before(async () => {
  server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    esbuild: { jsx: 'automatic' },
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, watch: null, hmr: false },
  })
  ToolActivity = (await server.ssrLoadModule('/src/ToolActivity.jsx')).default
  ;({ setRuntimeLanguage } = await server.ssrLoadModule('/src/i18n.js'))
})

after(async () => { await server?.close() })

test('the row shows localized tool metadata without exposing input or output', () => {
  const render = event => renderToStaticMarkup(createElement(ToolActivity, {
    call: applyResponseEvent([], event)[0],
  }))
  setRuntimeLanguage('zh')
  assert.match(render(call), /前台工具.*lookup.*已接收/)
  setRuntimeLanguage('en')
  const html = render({
    ...call, surface: 'backend', status: 'failed', durationMs: 140, result: 'private error',
  })
  assert.match(html, /Backend tool.*lookup.*Failed.*140 ms/)
  assert.doesNotMatch(html, /private/)
})
