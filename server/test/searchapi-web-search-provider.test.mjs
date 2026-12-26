import assert from 'node:assert/strict'
import test from 'node:test'
import { createWebSearchProvider } from '../src/frontend/retrieval/providers/factory.mjs'
import {
  SearchApiWebSearchProvider,
  projectSearchApiResults,
} from '../src/frontend/retrieval/providers/searchapi.mjs'
import { FrontendRetrievalRuntime } from '../src/frontend/retrieval/frontend-retrieval-runtime.mjs'

const SEARCH_RESPONSE = {
  search_metadata: { status: 'Success' },
  organic_results: [{
    position: 1,
    title: 'Realtime API overview',
    link: 'https://www.google.com/goto?url=CAESdAHEIkXX',
    domain: 'help.example.com',
    snippet: 'Stream audio in and out of the model.',
    date: 'May 7, 2026',
  }, {
    position: 2,
    title: 'Second source',
    link: 'https://example.org/second',
    domain: 'example.org',
    snippet: 'Another source.',
  }, {
    position: 3,
    title: 'Third source',
    link: 'https://example.net/third',
  }],
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

test('sends the query to the SearchApi Google engine with the Bearer key', async () => {
  const requests = []
  const provider = new SearchApiWebSearchProvider({
    apiKey: 'searchapi-key',
    fetchImpl: async (url, options) => {
      requests.push({ url, options })
      return jsonResponse(SEARCH_RESPONSE)
    },
  })

  const result = await provider.search('  latest   facts  ', { limit: 5 })

  assert.equal(requests.length, 1)
  const { url, options } = requests[0]
  assert.equal(url.origin + url.pathname, 'https://www.searchapi.io/api/v1/search')
  assert.equal(url.searchParams.get('engine'), 'google')
  assert.equal(url.searchParams.get('q'), 'latest facts')
  assert.equal(url.searchParams.get('num'), null)
  assert.equal(url.searchParams.get('api_key'), null)
  assert.equal(options.method, 'GET')
  assert.equal(options.headers.authorization, 'Bearer searchapi-key')
  assert.match(options.headers['user-agent'], /^qwen-audio-agent\//)
  assert.equal(options.redirect, 'error')
  assert.deepEqual(result, {
    results: [{
      title: 'Realtime API overview',
      url: 'https://www.google.com/goto?url=CAESdAHEIkXX',
      snippet: 'Stream audio in and out of the model.',
      source: 'help.example.com',
      publishedAt: 'May 7, 2026',
    }, {
      title: 'Second source',
      url: 'https://example.org/second',
      snippet: 'Another source.',
      source: 'example.org',
    }, {
      title: 'Third source',
      url: 'https://example.net/third',
      source: 'example.net',
    }],
  })
})

test('trims the Google page to the requested limit', async () => {
  const organic = Array.from({ length: 10 }, (_, index) => ({
    title: `Result ${index + 1}`,
    link: `https://example.com/${index + 1}`,
  }))
  const provider = new SearchApiWebSearchProvider({
    apiKey: 'searchapi-key',
    fetchImpl: async () => jsonResponse({ organic_results: organic }),
  })
  assert.equal((await provider.search('facts', { limit: 3 })).results.length, 3)
  assert.equal((await provider.search('facts', { limit: 50 })).results.length, 8)
})

test('never names google.com as the source of a redirect link', () => {
  const [result] = projectSearchApiResults({
    organic_results: [{
      title: 'Redirect without domain',
      link: 'https://www.google.com/goto?url=CAES',
    }],
  })
  assert.equal(result.url, 'https://www.google.com/goto?url=CAES')
  assert.equal(result.source, undefined)
})

test('drops malformed, duplicate and credential-bearing result links', () => {
  const results = projectSearchApiResults({
    organic_results: [
      { title: 'No link' },
      { title: 'Script', link: 'javascript:alert(1)' },
      { title: 'Credentials', link: 'https://user:secret@example.com/' },
      { title: '', link: 'https://example.com/untitled' },
      { title: 'Kept', link: 'https://example.com/kept' },
      { title: 'Duplicate', link: 'https://example.com/kept' },
      null,
    ],
  })
  assert.deepEqual(results.map(result => result.title), ['Kept'])
})

test('treats the no-results answer and an empty success as no results', async () => {
  for (const body of [
    { error: "Google didn't return any results." },
    { search_metadata: { status: 'Success' } },
  ]) {
    const provider = new SearchApiWebSearchProvider({
      apiKey: 'searchapi-key',
      fetchImpl: async () => jsonResponse(body),
    })
    await assert.rejects(
      provider.search('facts'),
      error => error.code === 'search_results_missing',
    )
  }
})

test('fails on any other error reported with HTTP 200', async () => {
  const provider = new SearchApiWebSearchProvider({
    apiKey: 'searchapi-key',
    fetchImpl: async () => jsonResponse({
      error: 'Unsupported parameter.',
      organic_results: [{ title: 'Stale', link: 'https://example.com/' }],
    }),
  })
  await assert.rejects(
    provider.search('facts'),
    error => error.code === 'search_request_failed'
      && /Unsupported parameter/.test(error.message),
  )
})

test('reports the HTTP status and API message on an invalid key', async () => {
  const provider = new SearchApiWebSearchProvider({
    apiKey: 'wrong-key',
    fetchImpl: async () => jsonResponse({ error: 'Invalid API key.' }, 401),
  })
  await assert.rejects(
    provider.search('facts'),
    error => error.code === 'search_request_failed'
      && /HTTP 401/.test(error.message)
      && /Invalid API key/.test(error.message)
      && !/wrong-key/.test(error.message),
  )
})

test('fails on a body that is not JSON', async () => {
  const provider = new SearchApiWebSearchProvider({
    apiKey: 'searchapi-key',
    fetchImpl: async () => new Response('<html>gateway</html>'),
  })
  await assert.rejects(
    provider.search('facts'),
    error => error.code === 'search_request_failed',
  )
})

test('propagates an aborted request', async () => {
  const controller = new AbortController()
  controller.abort()
  const provider = new SearchApiWebSearchProvider({
    apiKey: 'searchapi-key',
    fetchImpl: async () => {
      throw new Error('aborted')
    },
  })
  await assert.rejects(
    provider.search('facts', { signal: controller.signal }),
    error => error.code === 'search_aborted',
  )
})

test('stays unconfigured and sends nothing without SEARCHAPI_API_KEY', async () => {
  const requests = []
  const provider = createWebSearchProvider({
    webSearchProvider: 'searchapi',
    webSearchApiKey: '',
  }, {
    fetchImpl: async url => {
      requests.push(url)
      return jsonResponse(SEARCH_RESPONSE)
    },
  })
  assert.equal(provider.describe().key, 'searchapi')
  assert.equal(provider.isConfigured(), false)
  await assert.rejects(
    provider.search('facts'),
    error => error.code === 'search_not_configured',
  )
  assert.equal(requests.length, 0)
  assert.deepEqual(new FrontendRetrievalRuntime({
    searchProvider: provider,
    urlFetcher: null,
  }).capabilities(), [])
})

test('runs through the frontend retrieval runtime as numbered citations', async () => {
  const provider = createWebSearchProvider({
    webSearchProvider: 'searchapi',
    webSearchApiKey: 'searchapi-key',
  }, {
    fetchImpl: async () => jsonResponse(SEARCH_RESPONSE),
  })
  const runtime = new FrontendRetrievalRuntime({
    searchProvider: provider,
    urlFetcher: null,
  })
  assert.deepEqual(runtime.describe().searchProvider, {
    key: 'searchapi',
    label: 'SearchApi Google Search',
  })
  const response = await runtime.search('facts', { limit: 2 })
  assert.equal(response.results.length, 2)
  assert.equal(response.results[0].citation_id, 'source_1')
  assert.equal(response.results[0].source, 'help.example.com')
})
