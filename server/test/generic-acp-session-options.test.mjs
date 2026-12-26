import assert from 'node:assert/strict'
import test from 'node:test'
import { parseEnv } from 'node:util'
import { createBackendProfile } from '../src/backend/adapters/acp/drivers/registry.mjs'
import { AcpProcessClient } from '../src/backend/adapters/acp/process-client.mjs'
import { configureAcpSession } from '../src/backend/adapters/acp/session-configuration.mjs'

const key = 'QWEN_AUDIO_AGENT_BACKEND_SESSION_OPTIONS'
const profile = sessionOptions => createBackendProfile('acp', { cliPath: 'fixture', sessionOptions })
const effort = {
  id: 'thought_level', type: 'select', currentValue: 'medium',
  options: [{ group: 'Effort', options: [{ value: 'low' }, { value: 'medium' }] }],
}

function fixture(sessionOptions, configOptions = [effort], model = '') {
  const calls = []
  const client = new AcpProcessClient({ command: 'unused' })
  const session = { sessionId: 'one', response: { configOptions } }
  client.request = async (method, params) => {
    assert.equal(method, 'session/set_config_option')
    calls.push(params)
    return {
      configOptions: session.response.configOptions.map(option => (
        option.id === params.configId ? { ...option, currentValue: params.value } : option
      )),
    }
  }
  const run = role => configureAcpSession({
    client, protocol: 'acp', label: 'Fixture', model, profile: profile(sessionOptions),
  }, session, role)
  return { calls, client, run, session }
}

test('generic ACP applies config.env options to each session and skips confirmed values', async t => {
  const previous = process.env[key]
  t.after(() => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  })
  process.env[key] = parseEnv(key + '={"thought_level":"low","stream":false}')[key]
  assert.equal(profile().acpConnection.env[key], undefined)
  for (const role of ['coordinator', 'project']) {
    const options = [effort, { id: 'stream', type: 'boolean', currentValue: true }]
    const { run, calls, session } = fixture(undefined, options)
    await run(role)
    await run(role)
    assert.deepEqual(calls, [
      { sessionId: 'one', configId: 'thought_level', value: 'low' },
      { sessionId: 'one', configId: 'stream', type: 'boolean', value: false },
    ])
    assert.deepEqual(session.response.configOptions.map(option => option.currentValue), ['low', false])
  }
})

test('generic ACP reads the options advertised by the selected model', async () => {
  const selector = { id: 'llm', category: 'model', type: 'select', currentValue: 'old', options: [{ value: 'new' }] }
  const { client, run, calls } = fixture('{"thought_level":"low"}', [selector], 'new')
  const request = client.request
  client.request = async (...args) => {
    const response = await request(...args)
    if (calls.length === 1) response.configOptions.push(effort)
    return response
  }
  await run('coordinator')
  assert.deepEqual(calls.map(entry => entry.configId), ['llm', 'thought_level'])
})

test('generic ACP rejects malformed settings only when selecting this driver', () => {
  for (const value of ['{bad', '[]', 'null', '{" ":true}', '{"key":0}', '{"key":{}}', '{"key":""}']) {
    assert.throws(() => profile(value), { status: 422, message: /BACKEND_SESSION_OPTIONS/ })
  }
  for (const value of ['', '  ', '{}']) assert.doesNotThrow(() => profile(value))
  assert.doesNotThrow(() => createBackendProfile('qwen', { sessionOptions: '{bad' }))
})

test('generic ACP rejects unknown, unsupported and reserved options before sending them', async () => {
  for (const [input, option] of [
    [{ missing: 'low' }, effort],
    [{ thought_level: 'high' }, effort],
    [{ thought_level: true }, effort],
    [{ thought_level: 'low' }, { ...effort, category: 'model' }],
    [{ thought_level: 'low' }, { ...effort, category: 'mode' }],
    [{ mode: 'low' }, { ...effort, id: 'mode' }],
    [{ permissionMode: 'low' }, { ...effort, id: 'permissionMode' }],
    [{ stream: 'false' }, { id: 'stream', type: 'boolean', currentValue: true }],
  ]) {
    const { run, calls } = fixture(JSON.stringify(input), [option])
    await assert.rejects(run('project'), { status: 422 })
    assert.deepEqual(calls, [])
  }
})

test('generic ACP requires a matching receipt, including for false, without echoing values', async () => {
  for (const receipt of [{}, { configOptions: [effort] }, { configOptions: [] }]) {
    const { run, client } = fixture('{"stream":false}', [{ id: 'stream', type: 'boolean', currentValue: true }])
    client.request = async () => receipt
    await assert.rejects(run('coordinator'), { status: 502, message: /未确认.*stream/ })
  }
  const { run, client } = fixture('{"thought_level":"low"}')
  client.request = async () => { throw Error('backend echoed low') }
  await assert.rejects(run('coordinator'), error => {
    assert.match(error.message, /thought_level/)
    assert.doesNotMatch(error.message, /low|echoed/)
    return true
  })
})

test('generic ACP rejects a later option resetting an earlier choice or the requested model', async () => {
  for (const reset of ['thought_level', 'llm']) {
    const options = [
      { id: 'llm', category: 'model', type: 'select', currentValue: 'new', options: [{ value: 'new' }] },
      effort,
      { id: 'stream', type: 'boolean', currentValue: true },
    ]
    const { client, run } = fixture('{"thought_level":"low","stream":false}', options, 'new')
    const request = client.request
    client.request = async (method, params) => {
      const response = await request(method, params)
      if (params.configId === 'stream') {
        response.configOptions = response.configOptions.map(option => (
          option.id === reset ? { ...option, currentValue: 'old' } : option
        ))
      }
      return response
    }
    await assert.rejects(run('project'), { status: 502 })
  }
})
