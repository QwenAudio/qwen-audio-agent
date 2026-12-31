# Qwen Audio 4 Live / 3.1 Live

Qwen Audio Live 负责全双工语音交流，并判断何时委派工作。本集成采用 **Client 模式**：
Gateway 通过已配置的后台 Agent 执行委派任务，再回传进度、追问与结果，
不使用百炼托管的 Responses 后台执行。

## 配置

编辑 `qwenaudio config` 显示的用户配置文件：

```dotenv
QWEN_AUDIO_REALTIME_PROVIDER=dashscope
QWEN_AUDIO_REALTIME_API_KEY=your-dashscope-key
QWEN_AUDIO_REALTIME_MODEL=qwen-audio-4-live
QWEN_AUDIO_REALTIME_URL=wss://<WorkspaceId>.cn-beijing.maas.aliyuncs.com/api-ws/v1/live
QWEN_AUDIO_REALTIME_VOICE=

# 示例：选择已经安装并完成登录的后台 Agent。
AGENT_PROTOCOL=qoder
QWEN_AUDIO_AGENT_BACKEND_PERMISSION_MODE=native
```

将 `<WorkspaceId>` 替换为已开通 Live 的北京业务空间 ID，并使用该空间对应的 API Key。
Live 必须使用业务空间专属地址，不能沿用 DashScope 公共 `/realtime` 地址。
未显式配置 `QWEN_AUDIO_REALTIME_URL` 时，也可以沿用兼容配置
`DASHSCOPE_WORKSPACE_ID`，由框架生成 Live 地址。

桌面端选择 **语音前台 → DashScope → Qwen Audio 4 Live**，然后填写业务空间地址。
供应商仍为 `dashscope`，无需另选协议。从 Realtime 切换时，应替换地址并清除不兼容的音色覆盖。
终端 Gateway 修改文件后需重启；已安装的后台服务执行 `qwenaudio gateway restart`。

| QWEN_AUDIO_REALTIME_MODEL | session.model | 默认音色 |
| --- | --- | --- |
| `qwen-audio-4-live` | `beta` | `zhixia` |
| `qwen-audio-3.1-live` | `qwen-audio-4.0-realtime-preview` | `yunshu` |

同一业务空间切换版本只需更改模型并清空音色覆盖。适配器自动设置 URL 的 `model` 参数。
两者都使用 `duplex` 和单声道 PCM16，输入 16 kHz，输出 24 kHz。

4 Live 的修改和查询按目标委派定位当前连接的任务，用本次操作的 ID 回传。
同一任务的修改依次投递。Gateway 先报告等待确认，后台确认收到修改后才切换后续结果的回传 ID。
投递失败时，Gateway 向本次修改报告错误，保留上一次已确认的 ID，并拒绝依赖失败修改的后续请求。
若任务先完成，本地照常记录结果，语音回传等待投递确认。断线后不重放尚未发出的修改。
取消请求返回错误并提示用户通过客户端取消。授权与结构化追问仍须通过客户端处理。
详见官方
[客户端事件说明](https://help.aliyun.com/zh/model-studio/qwen-audio-live-client-events)。

请先选择并配置[后台 Agent](../backends/overview.zh.md)。后台设为 `none` 时，仅保留 Live
自身的对话能力，不会自动切换到云端后台执行。

## 任务与授权

```text
语音或文字 → Qwen Live → 原生委派
                      → Gateway 任务 → 后台 Agent
                      ← 进度 / 追问 / 结果
           ← Qwen Live ← 同一委派的更新
```

- 此模型通过原生委派替代 `spawn_thinking`。Qwen 提供任务摘要、相关上下文与后续补充，
  Gateway 将其映射到现有任务，不另建一套执行系统。
- 任务卡片、取消、授权及持久化结果仍由 Gateway 管理。打断语音不等于取消后台工作。
- 在桌面端 / WebUI 权限卡片中授权或拒绝，或使用 TUI 的 `/approve [permission_id]`、
  `/reject [permission_id]`。操作直接到达等待中的后台；说出或输入“同意”不构成授权。
  切换模型不会自动开启权限批准。
- 后台结构化追问在桌面端 / WebUI 任务表单中回答，普通文字问题不会生成表单。
  TUI 暂无结构化追问表单，需要时请使用其他客户端。
- 本版不向 Qwen Live 注册前台工具，这是集成选择，不代表上游 API 不支持函数工具。
  前台搜索、记忆、提醒、MCP/OpenAPI 与客户端操作工具不会自动转移给后台。
  任务管理使用客户端控件，后台仍使用自身配置的工具。

操作说明见[任务与权限](../guides/tasks.zh.md)，现有权限策略见
[后台权限模式](../configuration/backend.zh.md#后台权限模式)。

## 输入与结果回传

- **文字**作为真实用户消息发给 Live 前台，不同时在本地重复建任务；Live 发出委派后才开始执行。
- **音频时间线：**纯文字请求和结果回传也需要服务端音频时钟继续推进。没有真实音频帧时，
  未静音的 Provider 补充每帧 100 毫秒的全零 PCM 静音；这是合成数据，不会开启或读取麦克风。
- **麦克风静音与休眠：**保持 Live 连接，发送 `session.input_audio.mute`；收到匹配的
  `session.input_audio.muted` 回执后，停止上传音频，包括合成静音帧，由服务端维持静音输入。
  未确认静音时仍保留合成静音帧，不发送真实录音。恢复输入时发送 `session.input_audio.unmute`；
  唤醒不会越过手动静音或输入占用限制。休眠期间意外重连仍恢复静音状态，不回放旧录音。
  该休眠协议目前仅由 Qwen Live 启用，其他 Provider 保持原行为。静音不保证任务结果立即播报。
- **图片与文件**保留在 Gateway 输入注册表中，Live 仅接收附件文字元数据，不接收原始内容。
  委派必须保留明确的附件引用，Gateway 才能向后台提供原始输入；不会根据文件名猜测附件，
  也不会自动附带全部历史文件。
- **进度与权限状态**通过 `session.thinking.append` 回传，包括权限申请以及批准、拒绝或取消的
  处理结果。这些是上下文状态更新，不保证主动语音播报；请通过客户端权限控件处理请求。
  **最终任务结果**仍通过 `session.commentary.append` 回传。结构化追问暂时保留原有的
  `commentary` 路径。发送权限通知不代表授权或任务完成，只有客户端的明确操作才会处理请求。
  每次任务更新都关联当前连接实际收到的委派 ID。
  上游回执只代表接收成功，不代表用户已经听到。委派及回执格式见官方
  [服务端事件说明](https://help.aliyun.com/zh/model-studio/qwen-audio-live-server-events)。
- **已知限制：**当前服务实测中，使用 `commentary` 发送中间通知后，同一委派的后续更新可能返回
  `CONFLICT: Unknown Client call or stale Agent connection`。权限通知不再使用该路径，
  结构化追问的续接仍需验证。已接收的结果也不保证立即、准确播报，请以客户端任务状态和实际结果为准。
  另一次实测中，未回传任何进度或结果的委派约 120 秒后被服务端以 `RequestTimeOut` 结束；
  持续上传音频也会发生，之后再回传结果被拒绝。连接存活不等于委派仍有效；该观察不代表固定的协议时限。
- **重新连接**时，近期对话作为只读提示词上下文恢复。Gateway 任务记录独立保留，
  但不会向新 Live 连接回放旧委派 ID 和旧结果；也不会发送 GPT Live 式的空 ID 任务快照，
  或无关联的主动播报。
- **自然插话**由 Live 服务控制，Gateway 不套用 Realtime 的语音起始清空音频缓存逻辑。
  这不表示被打断的后台任务已停止。

## 提示词与限制

Live 规则复用 `config/frontend-agent/LIVE_PROMPT.md`；人设、已提供的记忆与运行环境上下文
沿用现有组合方式，不混入调用不可用前台工具的指令。在 `QWEN_AUDIO_AGENT_FRONTEND_PROMPT_DIR`
放置 `LIVE_PROMPT.md` 可覆盖内置规则；缺少文件时使用内置版本。

会话设置在建连时发送。服务不接受仅更新指令的 `session.update`，因此适配器声明
`mutableSession: false`：提示词、人设和会话配置变更在新 Live 连接中生效，不做连接内热更新。

本适配不提供直接图像 / 视频输入、口头授权或托管 Responses 模式。后台能否处理附件取决于
所选 Agent。以上行为说明基于当前集成配置；账号权限、延迟、语音行为及音色仍需在对应业务空间验证。
麦克风静音不会关闭 Live 连接，也不会暂停其计费；使用结束后请断开连接。后台用量另计。

## 继续阅读

- [Qwen Audio Realtime](qwen-audio-realtime.zh.md)
- [GPT Live](gpt-live-1.zh.md)
- [前台配置](../configuration/frontend.zh.md)
- [自定义 Provider](custom-provider.zh.md)
