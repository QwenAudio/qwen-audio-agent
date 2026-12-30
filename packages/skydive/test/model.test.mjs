import assert from 'node:assert/strict'
import test from 'node:test'
import { createComputerModel } from '../src/model.mjs'

function infer(content, { role = 'fast', finish = 'stop', onRequest = () => {} } = {}) {
  const model = createComputerModel({
    base: 'https://example.test/v1', key: 'test',
    request: async (_, init) => {
      onRequest(JSON.parse(init.body))
      return Response.json({ choices: [{ finish_reason: finish, message: { content } }] })
    },
  })
  return model({ role, messages: [], signal: new AbortController().signal })
}

test('fast model receives a JSON keyboard example with an array of keys', async () => {
  const hotkey = { op: 'hotkey', keys: ['cmd', 'space'] }
  let prompt
  const decision = await infer(JSON.stringify(hotkey), {
    onRequest: body => { prompt = body.messages[0].content },
  })
  assert.ok(prompt.includes(JSON.stringify(hotkey)))
  assert.deepEqual(decision, hotkey)
})

test('one standalone or fenced decision survives format labels and nested data', async () => {
  const overlay = { op: 'explain_screen', boxes: [{ x: 5, y: 7, x2: 40, y2: 20, text: 'save {"foo": 1}' }] }
  const json = JSON.stringify(overlay, null, 2)
  for (const content of [
    json,
    '  ```JSON\n' + json + '\n``` ',
    '操作如下：' + json,
    'Action:\n```json\n' + json + '\n```',
  ]) assert.deepEqual(await infer(content), overlay)
  const report = { op: 'report', outcome: 'completed', text: 'Done.' }
  assert.deepEqual(await infer('Result:\n' + JSON.stringify(report), { role: 'slow' }), report)
})

test('ambiguous or malformed decisions fail once without exposing the response', async () => {
  const action = '{"op":"text","text":"private data"}'
  await assert.rejects(infer(action, { finish: 'length' }), /Invalid computer_use decision/)
  for (const content of [
    'null', 'Do not run:\n' + action, action + '\nThis was only an example.',
    'no decision', '{}', '{"op":1}', '{"op":"click",}', action + '\n' + action,
    '```json\n' + action + '\n```\n```json\n' + action + '\n```',
    '[' + action + ']', JSON.stringify(action), '```json\n' + action,
    action + '\n```', 'Do not run ' + action, '{"example":' + action + '}',
  ]) {
    let requests = 0
    await assert.rejects(infer(content, { onRequest: () => { requests++ } }), {
      message: 'Invalid computer_use decision',
    })
    assert.equal(requests, 1)
  }
})

test('periodic recheck uses the same slow model with thinking disabled', async () => {
  const bodies = []
  const model = createComputerModel({
    base: 'https://example.test/v1', key: 'test', fastModel: 'fast', slowModel: 'slow',
    request: async (_, init) => {
      bodies.push(JSON.parse(init.body))
      return Response.json({ choices: [{ message: { content: '{"op":"progress"}' } }] })
    },
  })
  const req = { role: 'slow', periodic: true, messages: [], signal: new AbortController().signal }
  await model(req)
  await model({ ...req, recheck: { proposal: { op: 'plan', text: 'previous' } } })
  assert.deepEqual(bodies.map(b => [b.model, b.enable_thinking]), [['slow', true], ['slow', false]])
  assert.match(bodies[1].messages[0].content, /recheck.proposal/)
})
