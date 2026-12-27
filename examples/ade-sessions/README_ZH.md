# 用语音跟进已有的 ADE 会话

[English](README.md) | 中文

这个可选示例让 qwen-audio-agent 通过[前台 MCP](../../docs/reference/frontend-mcp.zh.md)
查询 Orca、T3 Code 和 OpenHands 中已有的工作。它运行在 Gateway 所在的电脑上，
适合在几个项目之间切换时询问进度，或把一句补充送回原会话。

## 核心能力

- “查一下登录问题，哪个项目还在跑？” 按标题或工作区筛选，列出来源、状态和可写性。
- “读一下移动端那个最近的回复。” 返回选中会话的状态和最近一条可用的助手回复，最多 2,000 个 UTF-16 代码单元。回复可能来自上一轮。
- “告诉它先复现，别改数据库。” 默认只读。仅手动放行的目标可以接收追问或更正。

## 架构边界

Gateway 启动 [server.mjs](server.mjs) 并通过 stdio 调用工具。前台模型负责理解指代和追问，
[sessions.mjs](sessions.mjs) 核对目标并返回送达结果。任务、权限和运行环境由各 ADE 管理。

| 服务 | 公开接口 | 发送行为 |
| --- | --- | --- |
| [Orca](https://orca.dev/docs/cli/reference) | 本机 `orca agent` CLI | Chat 支持普通发送和 `--now` 请求，终端只读 |
| [T3 Code](https://github.com/pingdotgg/t3code/blob/main/docs/user/outside-agents.md) | 通过 [mcp-remote](https://github.com/punkpeye/mcp-remote) 调用 `t3_thread_*` | 请求排队或中途更正，受 T3 授权限制 |
| [OpenHands](https://github.com/OpenHands/software-agent-sdk/tree/v1.73.1/openhands-agent-server) | V1 Agent Server 的 `/api/conversations` | 提交用户事件并设置 `run: true`，不保证打断当前轮次 |

Gateway 退出时关闭示例和 T3 桥接进程。独立启动的 ADE 与已提交的任务继续运行。

## 快速开始

在源码仓库根目录运行以下命令。使用 [.nvmrc](../../.nvmrc) 指定的 Node.js 或
[仓库支持的版本](../../package.json)、npm 10+ 和类 Unix shell。先启动本机 Orca，
确认 CLI 在 PATH 中，准备一个允许查询的会话。只需其他 ADE 时可直接使用下节的对应选项。

```bash
npm ci
npm run build
node cli/bin/qwenaudio.mjs config
node examples/ade-sessions/server.mjs --orca --list-targets
```

最后一条命令只在本地显示目标和元数据。按[快速开始](../../docs/getting-started/quickstart.zh.md)
在 `config` 显示的文件中配置支持工具的[语音前台](../../docs/configuration/frontend.zh.md)。
例如默认 Qwen Audio 3.1 Realtime 需要有效的 `QWEN_AUDIO_REALTIME_API_KEY`，服务可能计费。

在终端一生成独立的只读配置并启动 Gateway。已有前台 MCP 配置时，可把新文件的
`servers.ade` 合入原文件并指向合并后的路径。示例命令会覆盖同名的示例 JSON。

```bash
mkdir -p runtime
node examples/ade-sessions/server.mjs --orca --print-config > runtime/ade.json
export QWEN_AUDIO_FRONTEND_MCP_CONFIG="$PWD/runtime/ade.json"
AGENT_PROTOCOL=none npm start
```

在终端二打开客户端。

```bash
node cli/bin/qwenaudio.mjs webui
```

连接后允许麦克风并开启收音，说“用 ADE 工具列出 Orca 最近的会话”。应听到与本地列表
相符的会话或空列表。退出时关闭页面，在运行中的终端按 Ctrl+C。

## 配置与数据

只启用需要的服务。[环境变量示例](.env.example)供手动设置，示例不会自动读取该文件。
`--orca-bin` 可指定 CLI 绝对路径，默认 macOS 用 `orca`，
Linux 用 `orca-ide`。T3 和 OpenHands 的地址须使用 HTTPS 或回环 HTTP，不接受内嵌凭据、查询参数或片段。

**T3 Code** 需要正在运行的 T3 Server。先在 Gateway 的同一用户下安装可选的桥接工具。

```bash
npm install --prefix "$PWD/runtime/bridge" --no-save mcp-remote@0.20.0
t3 mcp url
```

将输出中的 MCP 地址赋给 `T3_MCP_URL`，用下列命令提前完成浏览器授权。优先选择只读。
需要发送时，授权必须覆盖目标线程的权限等级。省略 `--t3-bridge` 时从 PATH 查找 `mcp-remote`。

```bash
"$PWD/runtime/bridge/node_modules/.bin/mcp-remote-client" "$T3_MCP_URL" --transport http-only
```

**OpenHands** 使用自己运行的 V1 Agent Server 根地址，按实际端口替换示例地址。
启用 `--openhands-auth` 时，在启动进程的环境中设置 `OPENHANDS_SESSION_API_KEY`，
它通过 `X-Session-API-Key` 发送。生成的 JSON 只含变量引用。无需认证时省略该标志。

停止原 Gateway 后可同时启用三项。进程环境变量优先于配置文件，详见[配置总览](../../docs/configuration.zh.md)。

```bash
node examples/ade-sessions/server.mjs --orca \
  --t3 "$T3_MCP_URL" --t3-bridge "$PWD/runtime/bridge/node_modules/.bin/mcp-remote" \
  --openhands http://127.0.0.1:8000 --openhands-auth --print-config > runtime/ade-all.json
export QWEN_AUDIO_FRONTEND_MCP_CONFIG="$PWD/runtime/ade-all.json"
AGENT_PROTOCOL=none npm start
```

**允许发送**。用相同服务参数将 `--print-config` 换为 `--list-targets`，去掉输出重定向。
每个来源最多显示 12 条。只选一个来源时可加 `--cursor` 继续。复制目标的完整 `target`
到 `TARGET`，例如从 Orca 列表中选择一条 Chat。停止原 Gateway 后运行下列命令。

```bash
node examples/ade-sessions/server.mjs --orca --allow-send "$TARGET" --print-config > runtime/ade-write.json
export QWEN_AUDIO_FRONTEND_MCP_CONFIG="$PWD/runtime/ade-write.json"
AGENT_PROTOCOL=none npm start
```

可重复 `--allow-send` 指定多个确切目标，不接受通配符。**仅用于可信的单用户 Gateway**。
放行是预授权，工具不会另弹确认框。普通文本也可能触发代码执行或其他操作。工具描述要求模型
遇到歧义先澄清、只按明确指令发送。这些提示不能代替权限控制。

- `mcp__ade__list_sessions` 默认每个来源 5 条，`limit` 为 1–12。`query` 仅筛选当前页。用 `ade` 和上页 `nextCursor` 作为 `cursor` 续查。`truncated` 表示上游结果不完整。长列表会缩短预览，遇到 `page_too_large` 时改查单个来源并减小 `limit`。
- `mcp__ade__read_session` 只接受本进程列过的目标，最多记住 256 个。可写时返回两分钟内有效的一次性票据。
- `mcp__ade__send_message` 必须带同一目标、最新票据和非空文本，最多 4,000 个 UTF-16 代码单元。拒绝斜杠命令和 NUL。发送前重查身份和可写性。仅 Orca Chat 和 T3 支持 `steer: true`。

标题、工作区、标识符、回复节选与回执可能进入前台模型和 Gateway 历史。仅连接允许披露的服务。
Orca 发送文本会出现在本机进程参数中。示例进程退出后丢弃路由与票据。配置文件含路径及放行的 ID，请妥善保管。
T3 桥接凭据默认缓存在 `~/.mcp-auth`。停用后可撤销对应授权，清理示例配置和专属凭据。
删除本地文件无法清除服务商历史或撤销已发送的指令。

## 验证与限制

```bash
node --test test/ade-sessions.test.mjs
```

预期零失败。自动测试使用模拟的 CLI、MCP 和 HTTP 服务及真实的千问前台 MCP 客户端，
覆盖同名目标、过期票据、权限拒绝、重复提交和连接中断。无需模型密钥。

在 Apple 芯片 Mac、Node.js 26.13.1 上使用隔离会话验证了以下路径。

- Orca 1.4.291 和 GPT Realtime 2.1 通过千问 Gateway 接收三段合成中文语音。
  先查蓝色项目的进度，再给“刚才那个会话”发补充，最后只查橙色项目。
  在 Orca 历史中核对到蓝色项目收到一次补充，橙色项目没有收到。编程 Agent 使用本地模拟程序。
- T3 Code 0.1.18 使用临时授权，验证了读写和权限拒绝。未验证浏览器登录。
- OpenHands Agent Server 1.73.1 验证了读写，模型由本机模拟。

仅说“进度怎么样”时，模型也可能查询语音助手自己的工作列表。建议带上项目名和会话名，
有歧义时说出 ADE 名称。上述语音测试只覆盖一次流程，未测试真人麦克风、DashScope 或后台任务完成情况。

`queued`、`submitted`、`started`、`accepted` 只反映提交状态。`steered` 且 `read: false`
表示尚未确认读到更正。OpenHands `stored` 表示事件已保存但未获得运行槽位。`rejected`
表示明确拒绝。遇到 `unknown` 或超时应在 ADE 中核实，切勿自动重发。示例不创建、取消或持续订阅任务，也不提供审批工具。

## 替换扩展

修改服务参数后重新生成配置并重启。新增来源需实现与 [orca.mjs](orca.mjs)、
[t3.mjs](t3.mjs) 或 [openhands.mjs](openhands.mjs) 相同的 `list`、`read`、`send`
接口，在 [server.mjs](server.mjs) 注册并补测试。恢复原配置时移除 `servers.ade`
或还原 `QWEN_AUDIO_FRONTEND_MCP_CONFIG`，再重启 Gateway。

## 作者与致谢

[duroey](https://github.com/duroey) 提出交互场景和接入范围，使用 Codex 辅助实现与验证。

感谢 [qwen-audio-agent](https://github.com/QwenAudio/qwen-audio-agent)、
[MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)
和上表所列项目提供公开接口与工具。
