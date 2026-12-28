# 使用 MiniCPM-o Realtime 前台

## 云端 MiniCPM-o 5.5 语音与工具调用

选择 `minicpm-o`，将模型和音色字段留空，填写下列官方地址之一，即可使用
[ModelBest 全双工工具调用协议](https://platform.modelbest.cn/console/docs/api/o5_5)。

```bash
QWEN_AUDIO_REALTIME_PROVIDER=minicpm-o
QWEN_AUDIO_REALTIME_URL='wss://api.modelbest.cn/v1/realtime?model=MiniCPM-o-5.5&mode=audio'
```

国际站地址为 `wss://api.modelbest.ai/v1/realtime?model=MiniCPM-o-5.5&mode=audio`。
请在本机私密配置中将 `QWEN_AUDIO_REALTIME_API_KEY` 设为所选站点的密钥。连接失败时不会跨站重试。
从本地服务切换到云端后，麦克风音频、系统指令、已启用工具的定义和执行结果都会发送给面壁智能。
使用前请核对工具权限和云端费用。

Gateway 每秒发送一个音频单元，按原调用编号回传各项工具结果。停顿时保持输入流继续发送静音，
以便模型接收回执并完成播报。当前仅接入语音和原生工具调用，未启用视频、文字输入、用户转写、
历史上下文恢复或主动播报。恢复原来的服务地址及凭据即可切回。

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
QWEN_AUDIO_REALTIME_PROVIDER=minicpm-o
QWEN_AUDIO_REALTIME_URL=ws://127.0.0.1:8006/v1/realtime?mode=audio
QWEN_AUDIO_REALTIME_API_KEY=
QWEN_AUDIO_REALTIME_MODEL=
QWEN_AUDIO_REALTIME_VOICE=
```

默认地址假设上游 Gateway 以 `--http` 方式监听本机回环地址；连接面壁智能云端或其他
TLS 部署时，改为对应的 `wss://` 地址。服务要求 Bearer 认证时，可用
`QWEN_AUDIO_REALTIME_API_KEY` 配置令牌。桌面版在“语音前台 → 面壁智能”中填写相同配置，
模型固定显示为 `MiniCPM-o 4.5`。模型和音色由上游服务配置，Gateway 中这两个字段留空。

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
