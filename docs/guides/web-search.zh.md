# 联网搜索

需要最新消息、天气或网页资料时，可以直接说“搜索一下……”。前台会使用可用的搜索工具，
并根据结果回答。聊天、搜索与后台工作是不同能力；搜索本身不要求配置后台 Agent。

## 默认搜索与自定义服务

语音前台的 `web_search` 工具返回可核验的来源链接，不会创建后台 Agent 工作，也不会
额外调用文本大模型。用户未配置时，默认使用无需 Key 的简易 360 搜索
Adapter，只解析一次公开搜索结果页。该基础兜底属于实验性实现，可能被拦截、结果质量
不稳定或受上游变化影响；稳定使用时应配置自己的 Provider。

在百炼开通联网搜索 MCP 后，需要显式选择内置预设；此时会复用
`DASHSCOPE_API_KEY`：

```dotenv
QWEN_AUDIO_WEB_SEARCH_PROVIDER=bailian
```

内置的 [Keenable](https://docs.keenable.ai) 预设无需账号或 Key，即可连接 Keenable
联网搜索 MCP（`https://api.keenable.ai/mcp`）。免 Key 调用按 IP 限流；设置
`KEENABLE_API_KEY` 仅用于提高调用额度：

```dotenv
QWEN_AUDIO_WEB_SEARCH_PROVIDER=keenable
# KEENABLE_API_KEY=your-key
```

启用该预设后，搜索词会发送到 Keenable，返回的标题、摘要和链接作为来源进入语音模型
上下文。预设固定使用上述地址和 `search_web_pages` 工具，不读取下方的
`QWEN_AUDIO_WEB_SEARCH_MCP_*` 设置。

内置的 [Parallel](https://docs.parallel.ai/integrations/mcp/quickstart) 预设无需账号
或 Key，即可连接 Parallel MCP 服务（`https://mcp.parallel.ai/mcp?tools=web_search`）。
免 Key 调用使用 Fast 搜索模式，调用额度较低：

```dotenv
QWEN_AUDIO_WEB_SEARCH_PROVIDER=parallel
```

启用该预设后，搜索词会发送到 Parallel，返回的标题、摘录和链接作为来源进入语音模型
上下文。`tools=web_search` 把该共享服务限定为搜索，其网页读取与研究类工具不会进入
前台。预设固定使用上述地址和 `web_search` 工具，不读取下方的
`QWEN_AUDIO_WEB_SEARCH_MCP_*` 设置；如需发送 Parallel API Key，请选择 `mcp` 并显式
配置地址与 Token。

内置的 [SpecStream](https://specstream.ai/docs) 预设连接 SpecStream MCP 服务
（`https://api.specstream.ai/mcp`），以 fast 档调用其 `search_web` 工具。该预设需要
API Key，当前计费与使用限制请以[官方服务文档](https://specstream.ai/docs/search-api)为准：

```dotenv
QWEN_AUDIO_WEB_SEARCH_PROVIDER=specstream
SPECSTREAM_API_KEY=your-key
```

启用该预设后，搜索词会发送到 SpecStream，返回的标题、摘要、站点名和链接作为来源进入
语音模型上下文。预设固定使用上述地址和 `search_web` 工具，只发送
`SPECSTREAM_API_KEY`，不读取下方的 `QWEN_AUDIO_WEB_SEARCH_MCP_*` 设置；未设置 Key
时预设保持未配置状态，不发出任何请求。

内置的 [TinyFish](https://docs.tinyfish.ai/mcp-integration) 预设连接 TinyFish MCP 服务
（`https://agent.tinyfish.ai/mcp`），调用其 `search` 工具（TinySearch）。该预设需要
TinyFish API Key（可在 [API Keys 页面](https://agent.tinyfish.ai/api-keys)创建），当前计费与使用限制请以[官方服务文档](https://docs.tinyfish.ai/tinysearch/reference)为准：

```dotenv
QWEN_AUDIO_WEB_SEARCH_PROVIDER=tinyfish
TINYFISH_API_KEY=your-key
```

启用该预设后，搜索词会发送到 TinyFish，返回的标题、摘要和链接作为来源进入语音模型
上下文。预设固定使用上述地址和 `search` 工具，只发送 `TINYFISH_API_KEY` 和
`X-TF-Client-Name: qwen-audio-agent` 请求头，不读取下方的
`QWEN_AUDIO_WEB_SEARCH_MCP_*` 设置。该服务还提供网页读取、浏览器自动化和研究等工具，
此预设只调用 `search`。预设不发送地区和语言参数，结果按 TinySearch 默认的美国、英文返回。未设置 Key 时预设保持未配置状态，不发出任何请求。

同一个与供应商无关的 Adapter 也可以接入其他兼容的 MCP 搜索服务；自定义地址必须
显式提供自己的凭据：

```dotenv
QWEN_AUDIO_WEB_SEARCH_PROVIDER=mcp
QWEN_AUDIO_WEB_SEARCH_MCP_URL=https://example.com/mcp
QWEN_AUDIO_WEB_SEARCH_MCP_TOKEN=your-token
QWEN_AUDIO_WEB_SEARCH_MCP_TOOL=web_search
```

可选 `so360`（默认）、`bing`、`bailian`、`keenable`、`parallel`、`specstream`、`tinyfish`、`mcp` 或 `none`。设置 `none` 只关闭搜索，网页读取工具仍可用；同时关闭搜索和网页读取时设置：

```dotenv
QWEN_AUDIO_WEB_TOOLS_ENABLED=false
```

## 结果与引用

WebUI 与 TUI 会在回答下方显示来源链接。来源是查询依据，不保证页面内容真实或足够新；
重要信息仍应核对原文。读取搜索结果中的网页可能再次使用 `fetch_url`。

范围明确的检索与问答可以组合搜索、网页读取和知识库检索，不会仅因需要多次调用就转为
后台工作。操作用户环境、持续执行或制作交付物则按后台声明的能力处理。

更换搜索服务优先配置 Web Search Provider，让模型仍只使用一个 `web_search` 入口。
避免在通用 MCP 配置里再次启用同一搜索能力；Gateway 不会按工具名称或描述猜测并自动合并工具。

如需通过 MCP 提供搜索以外的能力，见[前台 MCP 配置](../reference/frontend-mcp.zh.md)。
修改配置后按[当前运行方式重启 Gateway](../operations/gateway.zh.md#修改配置后生效)。
