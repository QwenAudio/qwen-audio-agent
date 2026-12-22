// Pure configuration projection: safe to use from a standalone Agent without
// loading Gateway configuration files or preparing its runtime directories.
export function resolveWebSearchConfiguration(env = process.env) {
  const bailianMcpUrl = 'https://dashscope.aliyuncs.com/api/v1/mcps/WebSearch/mcp'
  const keenableMcpUrl = 'https://api.keenable.ai/mcp?keenable_title=qwen-audio-agent'
  const parallelMcpUrl = 'https://mcp.parallel.ai/mcp?tools=web_search'
  const specstreamMcpUrl = 'https://api.specstream.ai/mcp'
  const explicitMcpUrl = String(env.QWEN_AUDIO_WEB_SEARCH_MCP_URL || '').trim()
  const dashscopeApiKey = String(env.DASHSCOPE_API_KEY || '').trim()
  const requestedProvider = String(env.QWEN_AUDIO_WEB_SEARCH_PROVIDER || '').trim().toLowerCase()
  const provider = requestedProvider || (explicitMcpUrl ? 'mcp' : 'so360')
  if (!['bailian', 'bing', 'keenable', 'mcp', 'none', 'parallel', 'searchapi', 'so360', 'specstream'].includes(provider)) {
    throw new Error(
      '不支持的 Web Search Provider：'
      + `${provider}（可选 bailian、bing、keenable、mcp、none、parallel、searchapi、so360、specstream）`,
    )
  }
  if (provider === 'keenable') {
    // Keyless by default. Only KEENABLE_API_KEY is sent, so endpoint, token
    // and tool overrides saved for another MCP service never reach Keenable.
    return {
      provider,
      mcpUrl: keenableMcpUrl,
      mcpToken: String(env.KEENABLE_API_KEY || '').trim(),
      mcpTool: 'search_web_pages',
    }
  }
  if (provider === 'parallel') {
    // Keyless by default, and `tools=web_search` keeps the shared Parallel MCP
    // server scoped to search. Never forward credentials or endpoint overrides
    // saved for another MCP service; use the custom mcp route for an API key.
    return {
      provider,
      mcpUrl: parallelMcpUrl,
      mcpToken: '',
      mcpTool: 'web_search',
    }
  }
  if (provider === 'specstream') {
    // Needs SPECSTREAM_API_KEY. Only that key is sent, so endpoint, token and
    // tool overrides saved for another MCP service never reach SpecStream.
    return {
      provider,
      mcpUrl: specstreamMcpUrl,
      mcpToken: String(env.SPECSTREAM_API_KEY || '').trim(),
      mcpTool: 'search_web',
    }
  }
  if (provider === 'searchapi') {
    // REST API, not MCP. Needs SEARCHAPI_API_KEY and sends only that key, so
    // endpoint, token and tool overrides saved for an MCP service are unused.
    return {
      provider,
      mcpUrl: '',
      mcpToken: '',
      mcpTool: '',
      apiKey: String(env.SEARCHAPI_API_KEY || '').trim(),
    }
  }
  const usesBailianMcp = provider === 'bailian'
  return {
    provider,
    mcpUrl: usesBailianMcp ? bailianMcpUrl : explicitMcpUrl,
    mcpToken: String(env.QWEN_AUDIO_WEB_SEARCH_MCP_TOKEN
      || (usesBailianMcp ? dashscopeApiKey : '')).trim(),
    mcpTool: String(env.QWEN_AUDIO_WEB_SEARCH_MCP_TOOL || '').trim()
      || (usesBailianMcp ? 'bailian_web_search' : 'web_search'),
  }
}
