import assert from 'node:assert/strict'
import test from 'node:test'
import { createWebRetrieval } from '../src/frontend/retrieval/providers/web-retrieval.mjs'
import { createWebSearchProvider } from '../src/frontend/retrieval/providers/factory.mjs'
import { resolveWebSearchConfiguration } from '../../shared/web-search-configuration.mjs'

const env = {
  QWEN_AUDIO_WEB_SEARCH_PROVIDER: 'contextdev',
  CONTEXT_DEV_API_KEY: 'test-only-key',
  QWEN_AUDIO_WEB_SEARCH_MCP_URL: 'https://other.example/mcp',
  QWEN_AUDIO_WEB_SEARCH_MCP_TOKEN: 'unrelated',
  DASHSCOPE_API_KEY: 'unrelated',
}

test('Context.dev needs explicit selection and a dedicated key before enabling search', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected request') })
  const keyOnly = { CONTEXT_DEV_API_KEY: env.CONTEXT_DEV_API_KEY }
  assert.equal(resolveWebSearchConfiguration(keyOnly).provider, 'so360')
  const runtime = createWebRetrieval({ env: { ...env, CONTEXT_DEV_API_KEY: ' ' } })
  assert.deepEqual(runtime.capabilities(), ['url-fetch'])
  await assert.rejects(runtime.search('release notes'), /未配置/)
  for (const domains of ['https://example.org', 'example.org,', Array(101).fill('example.org').join(',')]) {
    assert.throws(() => resolveWebSearchConfiguration({
      ...env, QWEN_AUDIO_CONTEXTDEV_DOMAINS: domains,
    }), /QWEN_AUDIO_CONTEXTDEV_DOMAINS/)
  }
  assert.equal(fetch.mock.callCount(), 0)
})

test('Context.dev scopes search and citations without using MCP overrides', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    results: [
      null, { url: 'https://notexample.org' }, { url: 'https://example.org.evil.test' },
      { url: 'https://user@example.org' }, { url: 'javascript:void(0)' },
      { url: 'https://example.org/echo', description: env.CONTEXT_DEV_API_KEY },
      {
        title: 'Release notes', url: 'https://docs.example.org/news#title',
        description: 'v2 released', published_at: '2026-09-11', extra: 'private metadata',
      },
      { url: 'https://example.com', title: null, description: null, published_at: null },
    ],
  }))
  const runtime = createWebRetrieval({ env: { ...env, QWEN_AUDIO_CONTEXTDEV_DOMAINS: 'Example.org, example.com' } })
  assert.equal(runtime.describe().searchProvider.key, 'contextdev')
  assert.equal(fetch.mock.callCount(), 0)
  const result = await runtime.search('  release notes  ', { limit: 20 })
  assert.equal(fetch.mock.callCount(), 1)
  const [url, options] = fetch.mock.calls[0].arguments
  assert.equal(url, 'https://api.context.dev/v1/search')
  assert.equal(options.method, 'POST')
  assert.equal(options.redirect, 'error')
  assert.deepEqual(options.headers, {
    authorization: 'Bearer test-only-key',
    'content-type': 'application/json',
    'user-agent': 'qwen-audio-agent web-search',
  })
  assert.deepEqual(JSON.parse(options.body), {
    query: 'release notes', limit: 8, index: { id: 'web', includeDomains: ['example.org', 'example.com'] },
  })
  assert.deepEqual(result.citations, [
    {
      id: 'source_1', title: 'Release notes', url: 'https://docs.example.org/news',
      snippet: 'v2 released', source: 'docs.example.org', published_at: '2026-09-11',
    },
    { id: 'source_2', title: 'example.com', url: 'https://example.com/', source: 'example.com' },
  ])
  assert.doesNotMatch(JSON.stringify({ result, runtime }), /private metadata|test-only-key|unrelated/)
})

test('Context.dev gateway factory passes cancellation through and skips invalid requests', async t => {
  const config = resolveWebSearchConfiguration(env)
  const controller = new AbortController()
  const fetchImpl = t.mock.fn(async () => {
    controller.abort()
    throw new Error('test-only-key')
  })
  const provider = createWebSearchProvider({
    webSearchProvider: config.provider, webSearchContextDev: config.contextDev,
  }, { fetchImpl })
  await assert.rejects(provider.search(' '), { code: 'missing_search_query' })
  const signal = controller.signal
  await assert.rejects(provider.search('news', { signal }), { code: 'search_aborted' })
  await assert.rejects(provider.search('news', { signal }), { code: 'search_aborted' })
  assert.equal(fetchImpl.mock.callCount(), 1)
  const options = fetchImpl.mock.calls[0].arguments[1]
  assert.equal(options.signal, signal)
  assert.deepEqual(JSON.parse(options.body), { query: 'news', limit: 5, index: { id: 'web' } })
})

test('Context.dev does not retry, follow redirects or expose response and transport details', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('test-only-key') })
  const runtime = createWebRetrieval({ env })
  for (const response of [
    new Response('test-only-key', { status: 429 }),
    Response.redirect('https://other.example/'),
    new Response('test-only-key'),
    new Response('x'.repeat(2 * 1024 * 1024 + 1)),
    Response.json({ error: 'test-only-key' }),
    null,
  ]) {
    if (response) fetch.mock.mockImplementationOnce(async () => response)
    const before = fetch.mock.callCount()
    await assert.rejects(runtime.search('news'), error => {
      assert.doesNotMatch(error.message, /test-only-key/)
      return Boolean(error.code)
    })
    assert.equal(fetch.mock.callCount(), before + 1)
  }
})
