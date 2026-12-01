# GPT-Live 1（OpenAI Live API）

GPT-Live 1 负责全双工语音对话。本集成采用 **Client 委派模式**：Gateway 把委派请求交给已配置的后台 Agent，
再把进度、追问和结果回传给 Live 会话，不使用 OpenAI 托管的 Responses 委派。

## 配置

编辑 `qwenaudio config` 显示的用户配置文件：

```dotenv
QWEN_AUDIO_REALTIME_PROVIDER=openai
QWEN_AUDIO_REALTIME_API_KEY=your-openai-key
QWEN_AUDIO_REALTIME_MODEL=gpt-live-1
QWEN_AUDIO_REALTIME_URL=
QWEN_AUDIO_REALTIME_VOICE=

# 示例：选择已经安装并完成登录的后台 Agent。
AGENT_PROTOCOL=qoder
QWEN_AUDIO_AGENT_BACKEND_PERMISSION_MODE=native
```

先选择并配置一个[后台 Agent](../backends/overview.zh.md)。执行委派任务需要后台可用；选择 `none` 时，
仅保留 Live 模型自身的对话能力，不会自动切换为云端后台执行。

| 可选配置 | 默认值 | 说明 |
| --- | --- | --- |
| `QWEN_AUDIO_REALTIME_URL` | `wss://api.openai.com/v1/live/sessions` | Live API WebSocket 端点 |
| `QWEN_AUDIO_REALTIME_VOICE` | 空 | 使用服务默认音色，或填写支持的音色 |

必须显式选择 `gpt-live-1`，因为 `openai` 的默认模型是 `gpt-realtime-2.1`。
模型定义会选择内部 `openai-live` Adapter，用户无需另行配置协议。
手动编辑文件从 Realtime 切换时，应清空或替换地址和音色覆盖。
原有的 `GPT_LIVE_1_DELEGATION_MODEL` 配置不再使用。

桌面端选择 **语音前台 → OpenAI → GPT-Live 1** 即可配置。
终端 Gateway 修改文件后需重启；若是已安装的后台服务，执行 `qwenaudio gateway restart`。

### 可选时间参数

Live 连续传输音频与转写片段，不提供 Realtime 风格的轮次边界。这些参数控制本地字幕和播放分段，
不用于判断后台任务是否完成。单位为毫秒，限制在 100–10,000；非数字的值会被忽略。

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `GPT_LIVE_1_OUTPUT_IDLE_MS` | `1500` | 输出安静多久后结束一段展示中的回答 |
| `GPT_LIVE_1_WORD_GAP_MS` | `600` | 打断后用于区分新回答的文字间隔 |
| `GPT_LIVE_1_INPUT_SEGMENT_GAP_MS` | `1200` | 用于区分用户语句的语音间隔 |
| `GPT_LIVE_1_INPUT_IDLE_MS` | `2000` | 输入安静多久后结束当前用户语句 |

## 任务执行与授权

```text
语音请求 → GPT-Live 原生委派
         → Gateway 任务 → 已配置的后台 Agent
         ← 进度 / 权限请求 / 结果
         → Live 上下文更新或语音播报
```

- **原生委派替代此模型的 `spawn_thinking` 入口。**云端委派事件只有标识和时间位置，不包含任务正文；
  Gateway 根据转写与对话上下文组织后台请求。缺失或不完整的输入不能成为授权依据。
- **Gateway 仍管理任务。**任务状态、取消、授权和持久化结果继续使用现有任务系统。
  打断语音不等于取消后台执行。
- **通过客户端控件明确授权。**在桌面端或 WebUI 的权限卡片中操作，或在 TUI 使用
  `/approve [permission_id]`、`/reject [permission_id]`。有多个待确认请求时需填写展示的权限 ID；
  `/approve` 仅授权所选任务，不授予整个会话权限。决定直接交给 Gateway 和等待中的后台，
  无需再次调用模型。本版说出或输入“同意”均不会批准权限请求。
  切换到 GPT-Live 不会开启自动授权，也不会改变已配置的后台权限策略。
- **等待追问不等于执行完成。**桌面悬浮卡会显示“等待你的回答”，点击“回答问题”打开
  对话面板填写；WebUI 可直接在任务下填写。停止工作使用“取消任务”，口头表达不会自动取消后台执行。
- **不向 GPT-Live 注册前台工具。**后台使用自己的工具及已配置的能力；Gateway 原有的前台搜索、
  记忆、提醒、MCP/OpenAPI 和客户端操作工具不会自动转移到后台。
  任务管理使用客户端控件，本集成不承诺对这些前台专属功能的语音控制。

卡片操作参见[任务与权限](../guides/tasks.zh.md)，现有权限策略参见[后台权限模式](../configuration/backend.zh.md#后台权限模式)。

## 提示词结构

Live 的精简规则保存在 `config/frontend-agent/LIVE_PROMPT.md`，与工具调用式前台的
`PROMPT.md` 分开维护；两者复用相同的人设、已提供的记忆上下文和运行环境上下文。
Live 不包含调用其无法使用的前台工具的指令。需要自定义时，在
`QWEN_AUDIO_AGENT_FRONTEND_PROMPT_DIR` 下放置 `LIVE_PROMPT.md`；缺少此文件时使用内置
Live 规则，已存在但为空或不可读的文件则报错。

## 输入与结果回传

- **语音：**WebSocket 使用 Bearer 认证，上下行均为单声道 24 kHz PCM16。
  近期文字历史在会话启动时传入。
- **文字和文件：**文字请求直接交给已配置的后台，简短文本摘要同步到 Live 上下文。
  请把问题和相关图片、文件同次提交；附件按后台支持的能力传递，不走 GPT-Live 图像输入接口。
  本集成暂不支持后续语音引用历史附件，Gateway 不会自动把全部历史文件交给后台。
- **进度与结果：**无需立即播报的进度使用 `session.thinking.append`，需要自然表达的内容使用
  `session.commentary.append`。云端发起的任务保留对应委派 ID；本地发起的工作使用空委派 ID。
  收到 append 回执只代表上下文被接收，不代表用户已经听到结果。
  每次回传材料按上游长度限制做保守截断；完整结果保留在本地任务记录中。
- **自然插话：**Live 模型控制连续语音输出，已经生成的音频继续播放，不套用 Realtime 的语音起始清空逻辑。
  文字输入和明确的停止操作可以要求模型停播，但不取消后台任务。

## 限制与验证边界

- 尚未实现口头授权。后台可能请求权限时，应使用具备权限确认控件的客户端。
- TUI 暂不支持后台结构化追问的表单答复，请在桌面端或 WebUI 任务卡片中填写。
- GPT-Live 不直接接收图片，本集成不协商实时视觉帧；后台能否理解图片取决于所选 Agent。
- 音频与转写时序受上游服务影响。本地轮次分段不是“用户已听到”或“操作已完成”的协议保证。
- Live 连接保持打开时，即使麦克风静音也可能产生服务费用；后台用量另计。

本地测试覆盖 Client 会话配置、委派与回传事件、任务隔离、明确授权，以及原有 Realtime 行为不受影响。
测试不替代账号可用性、模型行为、延迟与音色的线上验证。上游协议参见 OpenAI 的
[委派说明](https://developers.openai.com/api/docs/guides/live-delegation)。

## 继续阅读

- [OpenAI Realtime](openai-realtime.zh.md)
- [前台配置参考](../configuration/frontend.zh.md)
- [自定义 Provider](custom-provider.zh.md)
