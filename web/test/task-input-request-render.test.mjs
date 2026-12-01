import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'

let server
let TaskInputRequest
let setRuntimeLanguage

before(async () => {
  server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)), configFile: false,
    esbuild: { jsx: 'automatic' }, optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, watch: null, hmr: false },
  })
  TaskInputRequest = (await server.ssrLoadModule('/src/TaskInputRequest.jsx')).default
  ;({ setRuntimeLanguage } = await server.ssrLoadModule('/src/i18n.js'))
  setRuntimeLanguage('zh')
})
after(async () => { await server?.close() })

function markup(request) {
  return renderToStaticMarkup(createElement(TaskInputRequest, { request: {
    id: 'input-1', status: 'pending', mode: 'form', prompt: 'Answer Questions', ...request,
  }, onRespond() { throw new Error('Rendering must never submit an answer') } }))
}

test('form rendering exposes actual questions and never selects an authorization answer by default', () => {
  const html = markup({ kind: 'authorization', schema: { type: 'object', properties: {
    q0: { type: 'string', title: '查看范围', description: '你想查看哪部分文件？',
      oneOf: [{ const: 'downloads', title: '下载目录' }, { const: 'desktop', title: '桌面' }] },
    approved: { type: 'boolean', default: true },
  }, required: ['q0', 'approved'] } })
  assert.match(html, /查看范围 \*/)
  assert.match(html, /你想查看哪部分文件？/)
  assert.match(html, /<option value="0">下载目录/)
  assert.equal([...html.matchAll(/selected=""/g)].length, 2)
  assert.equal([...html.matchAll(/value="" selected=""/g)].length, 2)
  assert.match(html, /提交回答/)
  assert.match(html, /拒绝回答/)
  assert.match(html, /取消追问/)
  assert.match(html, /title="取消当前追问；后台可能同时停止任务。"/)
})

test('unsupported fields disable submission but leave explicit decline and cancel controls', () => {
  const html = markup({ schema: { type: 'object', properties: { items: { type: 'array' } } } })
  assert.match(html, /role="alert"/)
  assert.match(html, /<button type="submit" disabled="">提交回答/)
  assert.match(html, /<button type="button">拒绝回答/)
})

test('URL requests are external links, not implicit completion or authorization', () => {
  const html = markup({ mode: 'url', url: 'https://example.com/confirm' })
  assert.match(html, /href="https:\/\/example.com\/confirm"/)
  assert.match(html, /rel="noopener noreferrer"/)
  assert.match(html, /是否完成由后台确认/)
  assert.doesNotMatch(html, /type="submit"/)
  assert.doesNotMatch(markup({ mode: 'url', url: 'javascript:alert(1)' }), /href=/)
})

test('pending submissions disable input and surface failure; resolved requests are hidden', () => {
  const html = markup({ mode: 'text', submitting: true, error: 'Connection failed' })
  assert.match(html, /aria-busy="true"/)
  assert.match(html, /<fieldset[^>]*disabled=""/)
  assert.match(html, /<textarea[^>]*required=""/)
  assert.match(html, /role="status">正在提交/)
  assert.match(html, /role="alert">Connection failed/)
  assert.equal(markup({ status: 'answered' }), '')
})
