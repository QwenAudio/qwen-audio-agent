# Google Gemini Live

qwen-audio-agent 可以把 Google Gemini Live WebSocket API 作为云端语音前台。
Gateway 仍保持同一套前台工具、记忆、提醒、任务委派和后台 Agent 编排；Provider
Adapter 只把 Gemini Live 的双向流协议转换成项目内统一的 Realtime 运行时。

## 配置

编辑 `qwenaudio config` 显示的用户配置文件：

```dotenv
QWEN_AUDIO_REALTIME_PROVIDER=google
QWEN_AUDIO_REALTIME_API_KEY=your-google-api-key
QWEN_AUDIO_REALTIME_MODEL=gemini-3.8-live
QWEN_AUDIO_REALTIME_URL=
QWEN_AUDIO_REALTIME_VOICE=
```

| 可选配置 | 默认值 | 说明 |
| --- | --- | --- |
| `QWEN_AUDIO_REALTIME_URL` | `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent` | WebSocket 端点 |
| `QWEN_AUDIO_REALTIME_MODEL` | `gemini-3.8-live` | 下表中的模型 ID |
| `QWEN_AUDIO_REALTIME_VOICE` | 空 | 使用服务默认音色，或填写 Gemini Live 预置音色名 |

桌面端在 **语音前台 → Google** 下提供相同的配置项，包括模型选择。终端 Gateway 修改文件后需重启；
若是已安装的后台服务，执行 `qwenaudio gateway restart`。

`google` 标识服务，模型定义绑定内部的 `google-live` Adapter。旧 `google-live`
配置仍可读取，保存后统一为 `google`，不改变 API、模型或凭据。

### 可选模型

将 `QWEN_AUDIO_REALTIME_MODEL` 设为以下 ID，或在桌面设置中选择对应模型：

| 模型 ID | 接入范围 |
| --- | --- |
| `gemini-3.8-live` | 默认模型，沿用现有 Live 接入 |
| `gemini-4-live` | 默认快速模式，不启用增强思考 |
| `gemini-3.1-flash-live-preview` | 较早的预览模型 |
| `gemini-2.5-flash-native-audio-preview-12-2025` | 较早的预览模型，最早于 2027 年 3 月 31 日下线 |

四个模型复用同一 Google Live 适配器和配置项。Gemini 4 Live 不设置 `thinking_level`，
保留现有 `turnComplete` 回合结束机制和工具调用行为。Google 的增强思考模式需要不同的
交互生命周期，暂不在当前接入范围内。参见
[Gemini 4 Live 迁移说明](https://aistudio.google.com/docs/models/gemini-4-live#migrating)。

预览模型的下线计划可能调整，部署前请核对
[Google Live API 下线计划](https://aistudio.google.com/docs/deprecations#live-api-models)。
模型列入可选列表不代表所有账号或地域均可访问。

## 集成边界

- Adapter 使用 Gemini Live 原生 WebSocket 端点；若 URL 中没有 `key` 或
  `access_token`，会把 API Key 追加为 `key` query 参数。
- 音频输入使用单声道 16 kHz PCM，音频输出使用 24 kHz PCM。
- Gateway 会把自己的 function declarations 注册给 Gemini Live，工具结果通过
  `toolResponse` 返回。
- Gemini Live 不按 OpenAI 风格确认 conversation item，因此 Gateway 在写入输入或工具结果
  frame 后即视为发送成功。
- 此 Provider 关闭会话历史恢复，因为注入的历史文本会被 Gemini Live 视为实时输入。
- 当前传输可在客户端协商 image-buffer capability 后，把实时 JPEG 帧作为 Gemini Live
  `video` realtime input 发送。

## 验证边界

本地协议测试覆盖 URL 构造、Session 配置、音频和图像帧、工具调用、转写事件、模型能力上报
和 Provider 注册。线上模型行为、可用音色、配额、延迟及地域可用性需要有效 Google AI
账号验证，并以 Google 当前 Gemini Live API 文档为准。

## 继续阅读

- [OpenAI Realtime](openai-realtime.zh.md)
- [前台配置参考](../configuration/frontend.zh.md)
- [自定义 Provider](custom-provider.zh.md)
