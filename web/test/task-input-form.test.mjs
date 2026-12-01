import assert from 'node:assert/strict'
import test from 'node:test'
import { inputFormFields, inputFormValues, inputRequestUrl } from '../src/task-input-form.js'

const schema = {
  type: 'object', properties: {
    q0: { type: 'string', title: '查看范围', description: '你想查看哪部分文件？',
      oneOf: [{ const: 'downloads', title: '下载目录' }, { const: 'desktop', title: '桌面' }] },
    format: { type: 'string', enum: ['text', 'json'] },
    count: { type: 'integer', minimum: 1, maximum: 10 },
    consent: { type: 'boolean' },
    note: { type: 'string', minLength: 2, maxLength: 6 },
  }, required: ['q0', 'consent'], additionalProperties: false,
}

function data(values = {}) {
  const result = new FormData()
  for (const [name, value] of Object.entries(values)) result.set(name, value)
  return result
}

test('primitive backend forms retain schema titles and exact oneOf values', () => {
  const fields = inputFormFields(schema)
  assert.equal(fields[0].label, '查看范围')
  assert.equal(fields[0].description, '你想查看哪部分文件？')
  assert.deepEqual(fields[0].options, [
    { value: 'downloads', label: '下载目录' }, { value: 'desktop', label: '桌面' },
  ])
  assert.equal(inputFormValues(fields, data()), null, 'no implicit approval or default choice')
  assert.deepEqual(inputFormValues(fields, data({ q0: '1', consent: '1', count: '3', format: '0' })), {
    q0: 'desktop', format: 'text', count: 3, consent: false,
  })
})

test('forms reject missing, invalid and out-of-range answers without silently coercing them', () => {
  const fields = inputFormFields(schema)
  const valid = { q0: '0', consent: '0' }
  for (const change of [
    { consent: '' }, { q0: 'downloads' }, { q0: '999' },
    { count: '1.5' }, { count: 'NaN' }, { count: '0' }, { count: '11' },
    { note: 'x' }, { note: 'toolong' },
  ]) assert.equal(inputFormValues(fields, data({ ...valid, ...change })), null)
  assert.deepEqual(inputFormValues(fields, data({ ...valid, note: '测试' })), {
    q0: 'downloads', consent: true, note: '测试',
  })
})

test('unknown or complex schemas are not converted to an empty successful response', () => {
  for (const value of [null, {}, { type: 'object', properties: {} },
    { type: 'object', properties: { array: { type: 'array', items: { type: 'string' } } } },
    { type: 'object', properties: { nested: { type: 'object' } } },
    { type: 'object', properties: { a: { type: 'string', anyOf: [] } } },
    { type: 'object', properties: { a: { type: 'string' } }, required: ['missing'] },
    { type: 'object', properties: { a: { oneOf: [{ type: 'string' }] } } },
    { type: 'object', properties: { a: { pattern: '[' } } },
  ]) assert.equal(inputFormFields(value), null)
  assert.equal(inputFormValues(null, data()), null)
})

test('options without explicit types preserve scalar types and external URLs stay restricted', () => {
  const fields = inputFormFields({ properties: { count: { enum: [1, 2] }, answer: { enum: [false, true] } } })
  assert.deepEqual(inputFormValues(fields, data({ count: '1', answer: '0' })), { count: 2, answer: false })
  assert.equal(inputRequestUrl('https://example.com/answer?q=1'), 'https://example.com/answer?q=1')
  for (const url of ['javascript:alert(1)', 'file:///tmp/a', 'https://user:secret@example.com', 'bad']) {
    assert.equal(inputRequestUrl(url), null)
  }
})
