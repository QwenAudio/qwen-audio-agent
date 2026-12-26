import { McpWebSearchProvider } from './mcp.mjs'
import { BingWebSearchProvider } from './bing.mjs'
import { SearchApiWebSearchProvider } from './searchapi.mjs'
import { So360WebSearchProvider } from './so360.mjs'

export function createWebSearchProvider(config, options = {}) {
  const provider = String(config?.webSearchProvider || 'none').toLowerCase()
  if (provider === 'none') return null
  if (provider === 'bing') {
    return new BingWebSearchProvider(options)
  }
  if (provider === 'searchapi') {
    return new SearchApiWebSearchProvider({
      apiKey: config.webSearchApiKey,
      ...options,
    })
  }
  if (provider === 'so360') {
    return new So360WebSearchProvider(options)
  }
  if (
    provider === 'mcp'
    || provider === 'bailian'
    || provider === 'keenable'
    || provider === 'parallel'
    || provider === 'specstream'
  ) {
    return new McpWebSearchProvider({
      url: config.webSearchMcpUrl,
      token: config.webSearchMcpToken,
      toolName: config.webSearchMcpTool,
      ...(provider === 'bailian'
        ? {
            key: 'bailian-mcp',
            label: 'Bailian Web Search MCP',
            requiresToken: true,
          }
        : {}),
      ...(provider === 'keenable'
        ? {
            key: 'keenable-mcp',
            label: 'Keenable Web Search MCP',
            // JSON keeps title, URL and snippet per result; snippets match
            // the 1200-character citation bound.
            toolArguments: { output_format: 'json', snippet_max_length: 1200 },
          }
        : {}),
      ...(provider === 'parallel'
        ? { key: 'parallel-mcp', label: 'Parallel Web Search MCP' }
        : {}),
      ...(provider === 'specstream'
        ? {
            key: 'specstream-mcp',
            label: 'SpecStream Web Search MCP',
            requiresToken: true,
            // Use the provider's fast search tier for this preset.
            toolArguments: { speed: 'fast' },
          }
        : {}),
      ...options,
    })
  }
  throw new Error(`不支持的 Web Search Provider：${provider}`)
}
