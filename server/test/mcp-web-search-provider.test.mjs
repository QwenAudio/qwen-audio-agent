import assert from 'node:assert/strict'
import test from 'node:test'
import { PACKAGE_VERSION } from '../src/core/package-version.mjs'
import {
  McpWebSearchProvider,
} from '../src/frontend/retrieval/providers/mcp.mjs'
import { createWebSearchProvider } from '../src/frontend/retrieval/providers/factory.mjs'

function fakeClient({ tools, result }, calls) {
  return {
    connect: async (transport, options) => calls.push(['connect', transport, options]),
    listTools: async () => ({ tools }),
    callTool: async request => {
      calls.push(['callTool', request])
      return result
    },
    close: async () => calls.push(['close']),
  }
}

test('search discovers its configured tool on a later MCP page', async () => {
  const calls = []
  const remote = fakeClient({ result: { structuredContent: {
    results: [{ title: 'Facts', url: 'https://example.com/facts', snippet: 'Verified facts.' }],
  }, content: [] } }, calls)
  remote.listTools = async params => params?.cursor === 'second'
    ? { tools: [{ name: 'search_web', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }] }
    : { tools: [], nextCursor: 'second' }
  const provider = new McpWebSearchProvider({
    url: 'https://search.example/mcp', toolName: 'search_web',
    clientFactory: () => remote, transportFactory: () => ({}),
  })
  await provider.search('facts')
  assert.equal(calls.find(([type]) => type === 'callTool')[1].name, 'search_web')
  assert.equal(calls.at(-1)[0], 'close')
})

test('projects structured MCP search output behind the Web Search port', async () => {
  const calls = []
  const transports = []
  const provider = new McpWebSearchProvider({
    url: 'https://search.example/mcp',
    token: 'secret-key',
    toolName: 'search_web',
    clientFactory: () => fakeClient({
      tools: [{
        name: 'search_web',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' }, count: { type: 'number' } },
        },
      }],
      result: {
        structuredContent: {
          results: [{
            title: 'First source',
            url: 'https://example.com/first',
            snippet: 'Current facts.',
          }],
        },
        content: [],
      },
    }, calls),
    transportFactory: (url, options) => {
      transports.push({ url, options })
      return { kind: 'transport' }
    },
  })

  const result = await provider.search('latest facts', { limit: 4 })

  assert.equal(transports[0].url.href, 'https://search.example/mcp')
  assert.equal(
    transports[0].options.requestInit.headers.authorization,
    'Bearer secret-key',
  )
  assert.deepEqual(calls.find(call => call[0] === 'callTool')[1], {
    name: 'search_web',
    arguments: { query: 'latest facts', count: 4 },
  })
  assert.deepEqual(result, {
    results: [{
      title: 'First source',
      url: 'https://example.com/first',
      snippet: 'Current facts.',
    }],
  })
  assert.equal(calls.at(-1)[0], 'close')
})

for (const queryField of ['query', 'q', 'search_query']) {
  test(`preserves required ${queryField} when an MCP schema also offers objective and search_queries`, async () => {
    const calls = []
    const provider = new McpWebSearchProvider({
      url: 'https://search.example/mcp',
      clientFactory: () => fakeClient({
        tools: [{
          name: 'web_search',
          inputSchema: {
            type: 'object',
            properties: {
              [queryField]: { type: 'string' },
              objective: { type: 'string' },
              search_queries: { type: 'array', items: { type: 'string' } },
              limit: { type: 'integer' },
            },
            required: [queryField],
          },
        }],
        result: { structuredContent: {
          results: [{ title: 'Facts', url: 'https://example.com/facts' }],
        }, content: [] },
      }, calls),
      transportFactory: () => ({}),
    })

    await provider.search('latest facts', { limit: 3 })
    assert.deepEqual(calls.find(call => call[0] === 'callTool')[1].arguments, {
      [queryField]: 'latest facts', limit: 3,
    })
  })
}

test('accepts text MCP results only when they contain source links', async () => {
  const provider = new McpWebSearchProvider({
    url: 'http://localhost:8765/mcp',
    clientFactory: () => fakeClient({
      tools: [{ name: 'web_search', inputSchema: { type: 'object' } }],
      result: {
        content: [{
          type: 'text',
          text: 'Current facts from [Example](https://example.com/page).',
        }],
      },
    }, []),
    transportFactory: () => ({}),
  })

  const result = await provider.search('latest facts')
  assert.equal(result.results[0].title, 'Example')
  assert.equal(result.results[0].url, 'https://example.com/page')
  assert.match(result.summary, /Current facts/)
})

test('projects the Bailian Web Search MCP pages response', async () => {
  const provider = new McpWebSearchProvider({
    url: 'https://dashscope.aliyuncs.com/api/v1/mcps/WebSearch/mcp',
    toolName: 'bailian_web_search',
    clientFactory: () => fakeClient({
      tools: [{
        name: 'bailian_web_search',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' }, count: { type: 'integer' } },
        },
      }],
      result: {
        content: [{
          type: 'text',
          text: JSON.stringify({
            pages: [{
              title: 'Example',
              url: 'https://example.com/page',
              snippet: 'Current facts.',
              hostname: 'Example Site',
            }],
            status: 0,
          }),
        }],
      },
    }, []),
    transportFactory: () => ({}),
  })

  assert.deepEqual(await provider.search('latest facts'), {
    results: [{
      title: 'Example',
      url: 'https://example.com/page',
      snippet: 'Current facts.',
      source: 'Example Site',
    }],
  })
})

test('projects SpecStream search_web sources and sends the key and fast tier', async () => {
  const calls = []
  const transports = []
  const provider = createWebSearchProvider({
    webSearchProvider: 'specstream',
    webSearchMcpUrl: 'https://api.specstream.ai/mcp',
    webSearchMcpToken: 'specstream-key',
    webSearchMcpTool: 'search_web',
  }, {
    clientFactory: () => fakeClient({
      tools: [{
        name: 'search_web',
        inputSchema: {
          type: 'object',
          properties: {
            q: { type: 'string' },
            num: { type: 'integer' },
            speed: { type: 'string' },
            passages: { type: 'boolean' },
          },
        },
      }],
      result: {
        structuredContent: {
          query: 'latest facts',
          kind: 'list',
          answer: null,
          rows: [],
          sources: [{
            url: 'https://example.com/page',
            title: 'Example',
            site: 'example.com',
            snippet: 'Current facts.',
            cited: false,
            read_at: '2026-11-26T07:12:47+00:00',
          }],
          took_ms: 812,
        },
        content: [{ type: 'text', text: '{"sources":[]}' }],
      },
    }, calls),
    transportFactory: (url, options) => {
      transports.push({ url, options })
      return {}
    },
  })

  assert.equal(provider.describe().key, 'specstream-mcp')
  assert.equal(provider.isConfigured(), true)
  const result = await provider.search('latest facts', { limit: 3 })

  assert.equal(transports[0].url.href, 'https://api.specstream.ai/mcp')
  assert.equal(
    transports[0].options.requestInit.headers.authorization,
    'Bearer specstream-key',
  )
  // Only the declared fields are sent: q, num and the fast tier.
  assert.deepEqual(calls.find(call => call[0] === 'callTool')[1], {
    name: 'search_web',
    arguments: { q: 'latest facts', num: 3, speed: 'fast' },
  })
  assert.deepEqual(result, {
    results: [{
      title: 'Example',
      url: 'https://example.com/page',
      snippet: 'Current facts.',
      source: 'example.com',
    }],
  })
})

test('the TinyFish preset calls search with the key and client header only', async () => {
  const calls = []
  const transports = []
  const provider = createWebSearchProvider({
    webSearchProvider: 'tinyfish',
    webSearchMcpUrl: 'https://agent.tinyfish.ai/mcp',
    webSearchMcpToken: 'tinyfish-key',
    webSearchMcpTool: 'search',
  }, {
    clientFactory: () => fakeClient({
      tools: [{
        name: 'search',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            location: { type: 'string' },
            language: { type: 'string' },
            page: { type: 'integer' },
            purpose: { type: 'string' },
          },
        },
      }],
      // Shape recorded from the live TinyFish search tool: JSON in a text block.
      result: {
        content: [{
          type: 'text',
          text: JSON.stringify({
            query: 'latest facts',
            results: [{
              date: 'Jul 28, 2026',
              position: 1,
              site_name: 'example.com',
              snippet: 'Current facts.',
              title: 'Example',
              url: 'https://example.com/page',
            }, {
              position: 2,
              site_name: 'example.org',
              snippet: 'More facts.',
              title: 'Second',
              url: 'https://example.org/more',
            }],
          }),
        }],
      },
    }, calls),
    transportFactory: (url, options) => {
      transports.push({ url, options })
      return {}
    },
  })

  assert.equal(provider.describe().key, 'tinyfish-mcp')
  assert.equal(provider.isConfigured(), true)
  const result = await provider.search('latest facts', { limit: 3 })

  assert.equal(transports[0].url.href, 'https://agent.tinyfish.ai/mcp')
  const { headers } = transports[0].options.requestInit
  assert.equal(headers.authorization, 'Bearer tinyfish-key')
  assert.equal(headers['X-TF-Client-Name'], 'qwen-audio-agent')
  assert.equal(headers['User-Agent'], `qwen-audio-agent/${PACKAGE_VERSION}`)
  // The tool has no count field, so only the query is sent.
  assert.deepEqual(calls.find(call => call[0] === 'callTool')[1], {
    name: 'search',
    arguments: { query: 'latest facts' },
  })
  // The runtime trims to the requested limit; the tool has no count field.
  assert.deepEqual(result, {
    results: [{
      title: 'Example',
      url: 'https://example.com/page',
      snippet: 'Current facts.',
      source: 'example.com',
      publishedAt: 'Jul 28, 2026',
    }, {
      title: 'Second',
      url: 'https://example.org/more',
      snippet: 'More facts.',
      source: 'example.org',
    }],
  })
})

test('the TinyFish preset stays off until TINYFISH_API_KEY is set', async () => {
  const provider = createWebSearchProvider({
    webSearchProvider: 'tinyfish',
    webSearchMcpUrl: 'https://agent.tinyfish.ai/mcp',
    webSearchMcpToken: '',
    webSearchMcpTool: 'search',
  }, {
    clientFactory: () => assert.fail('no MCP client without a key'),
  })
  assert.equal(provider.isConfigured(), false)
  await assert.rejects(provider.search('facts'), { code: 'search_not_configured' })
})

test('preset headers cannot set credentials or session headers', async () => {
  const transports = []
  const provider = new McpWebSearchProvider({
    url: 'https://search.example/mcp',
    token: 'real-key',
    headers: {
      Authorization: 'Bearer other',
      'Proxy-Authorization': 'other',
      Cookie: 'other',
      'X-API-Key': 'other',
      'Mcp-Session-Id': 'other',
      'MCP-Protocol-Version': 'other',
      'user-agent': 'other',
      'X-Client': 'kept',
    },
    clientFactory: () => fakeClient({
      tools: [{ name: 'web_search', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }],
      result: { structuredContent: { results: [{ title: 'A', url: 'https://example.com/a' }] }, content: [] },
    }, []),
    transportFactory: (url, options) => {
      transports.push(options)
      return {}
    },
  })
  await provider.search('facts')
  assert.deepEqual(transports[0].requestInit.headers, {
    'User-Agent': `qwen-audio-agent/${PACKAGE_VERSION}`,
    'X-Client': 'kept',
    authorization: 'Bearer real-key',
  })
})

test('the SpecStream preset stays off until SPECSTREAM_API_KEY is set', async () => {
  const calls = []
  const provider = createWebSearchProvider({
    webSearchProvider: 'specstream',
    webSearchMcpUrl: 'https://api.specstream.ai/mcp',
    webSearchMcpToken: '',
    webSearchMcpTool: 'search_web',
  }, {
    clientFactory: () => fakeClient({ tools: [], result: {} }, calls),
    transportFactory: () => ({}),
  })

  assert.equal(provider.isConfigured(), false)
  await assert.rejects(
    provider.search('latest facts'),
    error => error.code === 'search_not_configured',
  )
  assert.deepEqual(calls, [])
})

test('projects the keyless Keenable Web Search MCP JSON response', async () => {
  const calls = []
  const transports = []
  const provider = createWebSearchProvider({
    webSearchProvider: 'keenable',
    webSearchMcpUrl: 'https://api.keenable.ai/mcp?keenable_title=qwen-audio-agent',
    webSearchMcpToken: '',
    webSearchMcpTool: 'search_web_pages',
  }, {
    clientFactory: () => fakeClient({
      tools: [{
        name: 'search_web_pages',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            max_results: { type: 'integer' },
            snippet_max_length: { type: 'integer' },
            output_format: { type: 'string', enum: ['text', 'json'] },
          },
        },
      }],
      result: {
        content: [{
          type: 'text',
          text: JSON.stringify({
            query: 'latest facts',
            results: [{
              title: 'Example',
              url: 'https://example.com/page',
              description: '',
              snippet: 'Current facts.',
              published_at: '2026-10-01T00:00:00Z',
              acquired_at: '2026-10-02T00:00:00Z',
            }],
          }),
        }],
      },
    }, calls),
    transportFactory: (url, options) => {
      transports.push({ url, options })
      return {}
    },
  })

  assert.equal(provider.isConfigured(), true)
  const result = await provider.search('latest facts', { limit: 3 })

  assert.equal(
    transports[0].url.href,
    'https://api.keenable.ai/mcp?keenable_title=qwen-audio-agent',
  )
  // Keyless: the shared User-Agent is the only header, so no Authorization and
  // no credentials saved for another MCP service reach Keenable.
  assert.deepEqual(transports[0].options.requestInit.headers, {
    'User-Agent': `qwen-audio-agent/${PACKAGE_VERSION}`,
  })
  assert.deepEqual(calls.find(call => call[0] === 'callTool')[1], {
    name: 'search_web_pages',
    arguments: {
      query: 'latest facts',
      max_results: 3,
      output_format: 'json',
      snippet_max_length: 1200,
    },
  })
  assert.deepEqual(result, {
    results: [{
      title: 'Example',
      url: 'https://example.com/page',
      snippet: 'Current facts.',
      publishedAt: '2026-10-01T00:00:00Z',
    }],
  })
})

test('sends preset tool arguments only when the tool declares them', async () => {
  const calls = []
  const provider = new McpWebSearchProvider({
    url: 'https://search.example/mcp',
    toolArguments: { output_format: 'json', query: 'override' },
    clientFactory: () => fakeClient({
      tools: [{
        name: 'web_search',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
      }],
      result: { structuredContent: {
        results: [{ title: 'Facts', url: 'https://example.com/facts' }],
      }, content: [] },
    }, calls),
    transportFactory: () => ({}),
  })

  await provider.search('facts')
  assert.deepEqual(
    calls.find(call => call[0] === 'callTool')[1].arguments,
    { query: 'facts' },
  )
})

test('fails closed for missing tools, sources, and insecure token transport', async () => {
  const missingTool = new McpWebSearchProvider({
    url: 'https://search.example/mcp',
    clientFactory: () => fakeClient({ tools: [], result: {} }, []),
    transportFactory: () => ({}),
  })
  await assert.rejects(
    missingTool.search('facts'),
    error => error.code === 'search_tool_missing',
  )

  const missingSources = new McpWebSearchProvider({
    url: 'https://search.example/mcp',
    clientFactory: () => fakeClient({
      tools: [{ name: 'web_search', inputSchema: { type: 'object' } }],
      result: { content: [{ type: 'text', text: 'Unsourced answer.' }] },
    }, []),
    transportFactory: () => ({}),
  })
  await assert.rejects(
    missingSources.search('facts'),
    error => error.code === 'search_sources_missing',
  )

  let clientCreated = false
  const insecure = new McpWebSearchProvider({
    url: 'http://127.0.0.1:8765/mcp',
    token: 'secret-key',
    clientFactory: () => {
      clientCreated = true
      return fakeClient({ tools: [], result: {} }, [])
    },
  })
  await assert.rejects(
    insecure.search('facts'),
    error => error.code === 'invalid_search_endpoint',
  )
  assert.equal(clientCreated, false)
})

test('factory selects only configured built-in search adapters', () => {
  assert.equal(createWebSearchProvider({ webSearchProvider: 'none' }), null)
  assert.equal(createWebSearchProvider({
    webSearchProvider: 'bing',
  }).describe().key, 'bing')
  assert.equal(createWebSearchProvider({
    webSearchProvider: 'so360',
  }).describe().key, 'so360')
  const provider = createWebSearchProvider({
    webSearchProvider: 'mcp',
    webSearchMcpUrl: 'https://search.example/mcp',
    webSearchMcpToken: 'key',
    webSearchMcpTool: 'web_search',
  })
  assert.equal(provider.describe().key, 'mcp')
  assert.equal(provider.isConfigured(), true)
  assert.equal(createWebSearchProvider({
    webSearchProvider: 'bailian',
    webSearchMcpUrl: 'https://dashscope.aliyuncs.com/api/v1/mcps/WebSearch/mcp',
    webSearchMcpToken: 'key',
    webSearchMcpTool: 'bailian_web_search',
  }).describe().key, 'bailian-mcp')
  assert.equal(createWebSearchProvider({
    webSearchProvider: 'bailian',
    webSearchMcpUrl: 'https://dashscope.aliyuncs.com/api/v1/mcps/WebSearch/mcp',
    webSearchMcpToken: '',
    webSearchMcpTool: 'bailian_web_search',
  }).isConfigured(), false)
  const keenable = createWebSearchProvider({
    webSearchProvider: 'keenable',
    webSearchMcpUrl: 'https://api.keenable.ai/mcp?keenable_title=qwen-audio-agent',
    webSearchMcpToken: '',
    webSearchMcpTool: 'search_web_pages',
  })
  assert.equal(keenable.describe().key, 'keenable-mcp')
  assert.equal(keenable.isConfigured(), true)
  assert.throws(
    () => createWebSearchProvider({ webSearchProvider: 'unknown' }),
    /不支持的 Web Search Provider/,
  )
})
