import assert from 'node:assert/strict'
import test from 'node:test'
import {
  executePermissionCommand,
  nativeTaskCompletionText,
  parsePermissionCommand,
  permissionCommandHint,
} from '../src/terminal-commands.mjs'
import { GatewayClientProtocolEvent as Event } from '../../shared/protocol/gateway-client-protocol.mjs'
import { helpText as voiceHelp } from '../src/runtime-configuration.mjs'
import { helpText as textHelp } from '../src/text-cli.mjs'

const task = (id, extra = {}) => ({ id: `task-${id}`, status: 'running',
  authorization: { id, status: 'pending', summary: 'Write a file' }, ...extra })
function client(tasks, respondError) {
  const calls = []
  return { calls, async request(type, payload) {
    calls.push({ type, payload })
    if (type === Event.TASK_LIST) return { tasks }
    if (respondError) throw respondError
    return { permission: { id: payload.permission_id, status: payload.decision === 'reject' ? 'rejected' : 'approved' } }
  } }
}

test('only explicit commands produce permission decisions; approval is task-scoped, never always', () => {
  assert.deepEqual(parsePermissionCommand('/approve'), { permissionId: '', decision: 'task' })
  assert.deepEqual(parsePermissionCommand(' /approve request-1 '), { permissionId: 'request-1', decision: 'task' })
  assert.deepEqual(parsePermissionCommand('/reject request-1'), { permissionId: 'request-1', decision: 'reject' })
  assert.equal(parsePermissionCommand('同意'), null)
  assert.equal(parsePermissionCommand('yes'), null)
  assert.equal(parsePermissionCommand('/approved'), null)
  assert.throws(() => parsePermissionCommand('/approve p1 p2'), /用法/u)
  assert.throws(() => parsePermissionCommand('/approve p1 always'), /用法/u)
})

test('one live pending request can omit its ID and uses the standard GCP request', async () => {
  const gateway = client([task('p1')])
  assert.deepEqual(await executePermissionCommand('/approve', gateway), { permissionId: 'p1', decision: 'task' })
  assert.deepEqual(gateway.calls, [
    { type: Event.TASK_LIST, payload: { active: true, limit: 100 } },
    { type: Event.PERMISSION_RESPOND, payload: { permission_id: 'p1', decision: 'task' } },
  ])
})

test('multiple pending requests require an exact ID and rejection affects only that request', async () => {
  const gateway = client([task('p1'), task('p2')])
  await assert.rejects(executePermissionCommand('/approve', gateway), /多个.*p1, p2/u)
  assert.equal(gateway.calls.filter(call => call.type === Event.PERMISSION_RESPOND).length, 0)
  assert.deepEqual(await executePermissionCommand('/reject p2', gateway), { permissionId: 'p2', decision: 'reject' })
  assert.deepEqual(gateway.calls.at(-1), { type: Event.PERMISSION_RESPOND, payload: { permission_id: 'p2', decision: 'reject' } })
})

test('empty, resolved, cancelling and unknown requests never produce an approval', async () => {
  for (const tasks of [[], [task('p1', { authorization: { id: 'p1', status: 'approved' } })], [task('p1', { status: 'cancelling' })]]) {
    const gateway = client(tasks)
    await assert.rejects(executePermissionCommand('/approve p1', gateway), /已处理或已过期/u)
    assert.equal(gateway.calls.length, 1)
  }
  const gateway = client([task('p1')])
  await assert.rejects(executePermissionCommand('/reject unknown', gateway), /没有找到/u)
  assert.equal(gateway.calls.length, 1)
})

test('a request expiring between list and approval fails without retry or target fallback', async () => {
  const expired = Object.assign(new Error('permission request not found'), { code: 'permission_not_found' })
  const gateway = client([task('p1')], expired)
  await assert.rejects(executePermissionCommand('/approve p1', gateway), error => error === expired)
  assert.equal(gateway.calls.filter(call => call.type === Event.PERMISSION_RESPOND).length, 1)
})

test('uncertain acknowledgements are not retried and chat text never invokes the command channel', async () => {
  const timeout = Object.assign(new Error('permission.respond timed out'), { code: 'request_timeout' })
  const gateway = client([task('p1')], timeout)
  await assert.rejects(executePermissionCommand('/approve', gateway), error => error === timeout)
  assert.equal(gateway.calls.length, 2)
  assert.equal(await executePermissionCommand('yes, proceed', gateway), null)
  assert.equal(gateway.calls.length, 2)
  await assert.rejects(executePermissionCommand('/reject', null), /尚未连接/u)
})

test('both terminal modes advertise manual controls and request hints include the concrete ID', () => {
  for (const help of [voiceHelp(), textHelp()]) {
    assert.match(help, /\/approve \[id\]/u)
    assert.match(help, /\/reject \[id\]/u)
  }
  assert.match(permissionCommandHint(task('p1')), /\/approve p1.*\/reject p1/u)
  assert.doesNotMatch(permissionCommandHint(task('p1')), /always/u)
})

test('native completion text reflects execution, never claims speech or delivery completion', () => {
  const event = { type: 'task.completed', task: { id: 'task-1', objective: 'Check disk capacity', notificationStatus: 'none' } }
  assert.equal(nativeTaskCompletionText(event), '[处理完成] Check disk capacity')
  assert.doesNotMatch(nativeTaskCompletionText(event), /送达|播报|已播放/u)
  assert.equal(nativeTaskCompletionText({ ...event, type: 'task.running' }), '')
  assert.equal(nativeTaskCompletionText({ ...event, task: { ...event.task, notificationStatus: 'pending' } }), '')
})
