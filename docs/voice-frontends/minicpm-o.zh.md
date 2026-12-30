# 使用 MiniCPM-o Realtime 前台

在桌面版“语音前台”中选择“面壁智能”，再选择模型。默认使用本地 MiniCPM-o 4.5。
旧供应商名称 `minicpm-o` 和 `minicpmo` 仍然有效。模型决定协议，地址只用于连接。
切换模型时，桌面版会恢复对应的默认地址并清空密钥。手动编辑配置时请同步清空地址并更换密钥。

## 云端 MiniCPM-o 5.5 语音与工具调用

选择 **MiniCPM-o 5.5**，填写所选站点的 API Key。也可以在本机私密配置中设置
`QWEN_AUDIO_REALTIME_API_KEY`，并使用以下配置。

```bash
QWEN_AUDIO_REALTIME_PROVIDER=modelbest
QWEN_AUDIO_REALTIME_MODEL=MiniCPM-o-5.5
QWEN_AUDIO_REALTIME_URL=
QWEN_AUDIO_REALTIME_VOICE=
```

默认连接[面壁智能中国大陆站](https://platform.modelbest.cn/console/docs/api/o5_5)。
使用国际站时将 `QWEN_AUDIO_REALTIME_URL` 设为
`wss://api.modelbest.ai/v1/realtime?model=MiniCPM-o-5.5&mode=audio`。
也可使用可信的兼容代理地址。连接失败时不会自动跨站重试。
麦克风音频、系统指令、已启用工具的定义、工具结果和待播报的后台任务结果都会发送到所配置的服务。使用前请核对权限和费用。

Gateway 通过 `input.tool_result` 按原调用编号回传工具结果。异步任务受理后，Gateway 默认通过
`input.standalone_event` 单独投递最终结果。兼容代理需要在 `response.unit.started` 的
`standalone_events` 中回显 `event_id`。语音客户端确认开始播放对应的回复后，任务通知才会标记为已送达。
只静音麦克风时，Gateway 每秒发送一个全零音频单元，让模型继续处理结果并完成播报。
MiniCPM-o 5.5 将内容和播报请求合在同一个事件中，不支持单独静默写入上下文。
当前协议的 `response.spoken.delta` 和 `response.spoken.end` 提供助手的回复文字，未提供用户语音转写。
配置后台后，前台在会话初始化时会收到 `respond_permission` 工具。Gateway 校验待确认请求后
直接采用模型给出的 `decision`，无需用户语音转写。你也可以使用客户端权限卡片确认。
暂不支持视频、文字输入或历史上下文恢复。

## MiniCPM-o 4.5

qwen-audio-agent 可以通过面壁智能公开的 Realtime 协议连接
[MiniCPM-o 4.5](https://github.com/OpenBMB/MiniCPM-o-Demo)。服务可以是用户自行部署的
本地实例，也可以是兼容该协议的云端实例；Gateway 不安装模型或管理推理进程。

该接入面向官方 Audio Full-Duplex WebSocket 协议：

```text
ws://127.0.0.1:8006/v1/realtime?mode=audio
```

服务就绪后配置 Provider 和地址：

```bash
QWEN_AUDIO_REALTIME_PROVIDER=modelbest
QWEN_AUDIO_REALTIME_URL=ws://127.0.0.1:8006/v1/realtime?mode=audio
QWEN_AUDIO_REALTIME_API_KEY=
QWEN_AUDIO_REALTIME_MODEL=openbmb/MiniCPM-o-4_5
QWEN_AUDIO_REALTIME_VOICE=
```

默认地址假设上游 Gateway 以 `--http` 方式监听本机回环地址；连接面壁智能云端或其他
TLS 部署时，改为对应的 `wss://` 地址。服务要求 Bearer 认证时，可用
`QWEN_AUDIO_REALTIME_API_KEY` 配置令牌。原有的 `MINICPM_O_REALTIME_URL` 和
`MINICPM_O_AUTH_TOKEN` 仅用于 4.5。音色由上游服务配置。

Adapter 会把客户端的 16-bit PCM 转换成协议要求的 16 kHz 单声道 float32 输入，将 24 kHz
单声道 float32 输出转换回 16-bit PCM，并把 MiniCPM-o 的 Session 和响应事件映射到统一的
Realtime Runtime。

### 实时视觉

要启用协商后的 WebUI 视觉帧流，需要使用 MiniCPM-o 的视频全双工端点：

```bash
QWEN_AUDIO_REALTIME_URL=ws://127.0.0.1:8006/v1/realtime?mode=video
```

公开 GCP 仍使用统一的 `input_image_buffer.append`。MiniCPM-o Adapter 只保留最近一张
JPEG 帧，并在下一批一秒音频的 `input.append` 中作为 `video_frames` 发送。使用默认
`mode=audio` 地址时，Gateway 不协商 `input.image_buffer`，客户端不会展示不可用的
摄像头控制。

MiniCPM-o 4.5 的 Realtime 协议没有定义对话项、结构化 Function Call、客户端主动
触发回复或输入转写事件。因此该接入聚焦实时语音对话；文字输入、历史转写恢复、
主动播报、记忆写入和后台 Agent 工具在此 Provider 下暂不可用。客户端能够获得的内容
仍会保留在本地 UI 聊天记录中。
