# Web Search

For current news, weather, or web sources, ask the assistant to “Search for…”. It can use
available search tools and answer from the results. Chat, search, and backend work are separate
capabilities; search itself does not require a Backend Agent.

## Default Search and Custom Services

The frontend `web_search` tool returns verifiable source links, does not create
backend Agent work, and does not invoke another text model. Without explicit
configuration it uses a small, key-free 360 search adapter that parses one
public search results page. This basic
fallback is experimental: it may be blocked, return weak results, or break
with upstream changes. Configure your own provider for reliable search.

After enabling Model Studio's Web Search MCP service, select its built-in preset
explicitly; it then reuses `DASHSCOPE_API_KEY`:

```dotenv
QWEN_AUDIO_WEB_SEARCH_PROVIDER=bailian
```

The built-in [Keenable](https://docs.keenable.ai) preset connects to the
Keenable Web Search MCP (`https://api.keenable.ai/mcp`) without an account or
key. Keyless use is rate limited per IP; set `KEENABLE_API_KEY` only to raise
those limits:

```dotenv
QWEN_AUDIO_WEB_SEARCH_PROVIDER=keenable
# KEENABLE_API_KEY=your-key
```

With this preset, search queries go to Keenable, and the returned titles,
snippets and links enter the voice model's context as sources. It always uses
this endpoint and the `search_web_pages` tool and does not read the
`QWEN_AUDIO_WEB_SEARCH_MCP_*` settings below.

The built-in [Parallel](https://docs.parallel.ai/integrations/mcp/quickstart)
preset connects to the Parallel MCP server
(`https://mcp.parallel.ai/mcp?tools=web_search`) without an account or key.
Keyless use runs Parallel's Fast search mode at lower rate limits:

```dotenv
QWEN_AUDIO_WEB_SEARCH_PROVIDER=parallel
```

With this preset, search queries go to Parallel, and the returned titles,
excerpts and links enter the voice model's context as sources. `tools=web_search`
keeps that shared server scoped to search, so its fetch and research tools stay
out of the frontend. It always uses this endpoint and the `web_search` tool and
does not read the `QWEN_AUDIO_WEB_SEARCH_MCP_*` settings below; to send a
Parallel API key, choose `mcp` and configure the URL and token explicitly.

The built-in [SpecStream](https://specstream.ai/docs) preset connects to the
SpecStream MCP server (`https://api.specstream.ai/mcp`) and calls its
`search_web` tool in the fast tier. It requires an API key; see the
[official service documentation](https://specstream.ai/docs/search-api) for
current pricing and usage limits:

```dotenv
QWEN_AUDIO_WEB_SEARCH_PROVIDER=specstream
SPECSTREAM_API_KEY=your-key
```

With this preset, search queries go to SpecStream, and the returned titles,
snippets, site names and links enter the voice model's context as sources. It
always uses this endpoint and the `search_web` tool, sends only
`SPECSTREAM_API_KEY`, and does not read the `QWEN_AUDIO_WEB_SEARCH_MCP_*`
settings below. Without the key the preset stays unconfigured and no request
is made.

The built-in [TinyFish](https://docs.tinyfish.ai/mcp-integration) preset
connects to the TinyFish MCP server (`https://agent.tinyfish.ai/mcp`) and calls
its `search` tool (TinySearch). It requires a TinyFish API key (create one on the
[API Keys page](https://agent.tinyfish.ai/api-keys)); see the
[official service documentation](https://docs.tinyfish.ai/tinysearch/reference)
for current pricing and usage limits:

```dotenv
QWEN_AUDIO_WEB_SEARCH_PROVIDER=tinyfish
TINYFISH_API_KEY=your-key
```

With this preset, search queries go to TinyFish, and the returned titles,
snippets and links enter the voice model's context as sources. It always uses
this endpoint and the `search` tool, sends only `TINYFISH_API_KEY` plus an
`X-TF-Client-Name: qwen-audio-agent` header, and does not read the
`QWEN_AUDIO_WEB_SEARCH_MCP_*` settings below. The server also offers other
tools (page reading, browser automation, research); this preset calls only
`search`. The preset sends no region or language, so results follow
TinySearch's default of US/English. Without the key the preset stays
unconfigured and no request is made.

The same provider-neutral adapter can connect to another compatible MCP search
service. Custom endpoints must provide their own credentials explicitly:

```dotenv
QWEN_AUDIO_WEB_SEARCH_PROVIDER=mcp
QWEN_AUDIO_WEB_SEARCH_MCP_URL=https://example.com/mcp
QWEN_AUDIO_WEB_SEARCH_MCP_TOKEN=your-token
QWEN_AUDIO_WEB_SEARCH_MCP_TOOL=web_search
```

Choose `so360` (default), `bing`, `bailian`, `keenable`, `parallel`, `specstream`, `tinyfish`, `mcp`, or `none`. Setting `none` disables search, not page fetching. Disable both search and page fetching with:

```dotenv
QWEN_AUDIO_WEB_TOOLS_ENABLED=false
```

## Results and Citations

WebUI and TUI show source links below the answer. Sources support the answer but do not guarantee
accuracy or freshness; check the original page for important information. Opening a search result
may also use `fetch_url`.

Focused research and Q&A can combine search, page reading, and knowledge retrieval; multiple
tool calls alone do not require backend work. Operations on the user's environment, ongoing
execution, and deliverable creation are routed according to the backend's declared capabilities.

To change search services, prefer configuring a Web Search Provider so the model keeps a single
`web_search` entry point. Avoid enabling the same search capability again through general MCP
configuration; the Gateway does not guess overlaps or merge tools based on names or descriptions.

For tools beyond search, see [frontend MCP configuration](../reference/frontend-mcp.md).
After changing settings, [restart the Gateway for your run mode](../operations/gateway.md#applying-configuration-changes).
