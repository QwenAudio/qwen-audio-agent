# 扩展 Realtime Provider

运行时扩展 API 中的 Realtime Provider 是协议适配器，不是客户端，也不是编排运行时本身。用户配置中的 Provider 则标识服务，如 `openai`；同一服务的不同模型可以绑定不同的内部 Adapter。业务宿主可以注入自定义 Provider，而不必修改通用会话与后台工作逻辑。下面通过 Gateway 应用入口进行装配。

为已有供应商新增模型支持时，在 `shared/realtime-models/` 下对应的供应商数据文件中维护并补充测试。模型定义与适配参数属于框架代码，不是用户配置；用户只需[选择受支持模型](../configuration/frontend.zh.md#选择受支持模型)。

```js
import { createGatewayApplication } from 'qwen-audio-agent/gateway-application'
import {
  createRealtimeProviderRegistry,
} from 'qwen-audio-agent/realtime-provider'
import { privateRealtimeProvider } from './private-realtime-provider.mjs'

const realtimeProviderRegistry = createRealtimeProviderRegistry({
  providers: [privateRealtimeProvider],
  defaultProvider: privateRealtimeProvider.key,
})

createGatewayApplication({
  realtimeProviderRegistry,
  realtimeProvider: privateRealtimeProvider.key,
})
```

扩展边界如下：

- 每个 Provider 都是独立适配器，完整拥有自己的 URL、认证、模型、Session 和错误分类语义；不要通过改造另一个 Provider 来承载业务差异。
- `url()`、`headers()`、`model()` 可从宿主配置闭包读取服务地址、令牌和模型；Gateway 不要求为业务 Provider 增加环境变量。
- `createProtocol()` 每条 Realtime 连接调用一次，适合生成连接级 ID 和隔离状态。
- `createProtocol({ emit, send })` 还会收到两个钩子：`emit(event)` 注入一条经 `normalizeIncoming()` 的合成服务端事件，例如在输出静默后收掉当前语音段；`send(payload, options)` 经 `encodeOutgoing()` 发出协议自己的事件，以 `{ correlate: false }` 发出的 `response.create` 不关联等待中的 Gateway 请求。
- `concurrentVoicePlayback` 声明全双工服务：语音输出与后端工作并行，是否回复某一轮由模型决定，没有得到回复的轮次会被释放，不报错。只代表播放的合成 response 标 `__voicePlayback: true`，模型自发的发言再标 `__voiceAutomatic: true`；它们不阻挡 Gateway 请求，要求说话的请求只由播放 response 回复。用户打断调用可选的 `interruptPlayback()`，用户是开口打断时带 `{ speech: true }`，其他取消以 `{ stop: true }` 调用它，它可以返回一帧由运行时发出。用户后续的轮次只对 `respond_permission` 与 `update_agent_task` 顶掉更早的工具调用，更早轮次的 `cancel_agent_task` 也取消不到后来轮次发起的工作。后台追问要求用户在 Gateway 提问后开始新一轮输入。权限请求直接采用 `respond_permission` 的 `decision`，无需转写或确认用户开始了新一轮输入。播报在其 response 完成时确认送达。默认关闭。
- `interruptionPlaysOut` 声明模型在用户打断时把已经生成的语音说完。插话、文字输入和 `interrupt` 都不清空播放；`voice.ready` 带上 `interruptionPlaysOut: true`，客户端在 `listening` 和自己发起打断时继续播放。默认关闭。
- `pacedOutputAudio` 声明输出音频按播放速度到达、没有提前量。`voice.ready` 带上 `pacedOutputAudio: true`，客户端连本机 Gateway 时也先缓冲再播放，和连远程 Gateway 时一样。默认关闭。
- `inputMuteOnSleep` 允许客户端休眠时使用协议静音并保留连接。运行时合并休眠、麦克风静音和输入占用状态，重连时在缓冲音频之前恢复静音；静音回执及合成音频时钟由 Provider 管理。默认关闭，目前仅 Qwen Live 启用。
- `toolOutputsBeforeResponse` 声明服务在有调用未回传结果时拒绝 `response.create`，且发起调用的 response 只在之后的 `response.create` 上继续。函数结果不进响应队列，Gateway 请求等所有调用都有结果后才发出，运行时把这个 response 续上一次：由 Gateway 的后续请求，或由 `continueToolResults()`。当前连接并未在等的调用，其结果不发送。默认关闭。
- 可选的同步 `validateSessionOptions({ sessionOptions })` 在上游连接前执行；拒绝已确认无效的服务参数，其他服务特有参数仍需上游验证。这不绕过受支持模型 ID 的目录检查。
- `connectionMessages()` 在 WebSocket 打开后、`session.update` 之前发送原始握手帧。
- 其余事件通过 `encodeOutgoing()` 与 `normalizeIncoming()` 转换，Gateway 的工具调用、任务和客户端协议保持不变。
- 不支持临时回复指令的协议可实现 `responseInstructionsItem(response)`，将内部回复指令转为普通对话项。Gateway 等待确认后调用 `responseCreate(response)`，后者负责去掉上游不支持的参数。此时 `perResponseInstructions` 为 `false`，指令会进入会话历史。
- 如果协议将内容和播报请求合在同一条消息中，`buildResultInjection` 和 `buildPermissionInjection` 可以只返回 `{ response }`。无法触发回复时，`responseCreate` 返回 `false`，让 Gateway 跳过本次请求。若前一条消息已自动触发回复，返回 `null`，让 Gateway 等待该回复。
- 默认通过本轮指令引导权限播报。`permissionGuidanceInEnvelope: true` 将引导放进权限消息的 `response_guidance`。启用时，Provider 的 `buildResultInjection(content, { origin })` 在 `origin === 'permission'` 时应保留协议需要的回复触发参数，不要套用任务完成提示。当前仅 DashScope Realtime 启用。
- `conversationItemCreate(item, { contextOnly })` 区分上下文投递和用户交互输入。对于消息项，`contextOnly: true` 必须写入上下文且不触发回复，不能只缓存到下一次 `responseCreate`；用户主动发送文本或文件时，Gateway 传入 `false`。工具回执仍遵循供应商原生的续答语义。
- `automaticUserResponses: true` 表示真实用户消息项会触发原生回复，无需 `response.create`（Qwen Live），默认关闭；不意味着可以把上下文更新作为用户请求发送。
- `contextOnlyItems: false` 禁止把用户消息项当作静默上下文注入，避免服务将其视为新输入；默认开启。Qwen Live 关闭此能力，历史通过建连提示词恢复。
- `nativeSessionContext: true` 允许不关联委派 ID 的原生任务状态更新，默认关闭，目前仅 GPT Live 开启。Qwen Live 保持关闭，避免无关联文本被当成用户输入。
- 仅当工具结果会由服务原生续答时声明 `automaticToolResponses: true`（豆包 Seeduplex、Google Live）。运行时发送这类回执不等待当前响应结束；工具批次结束时通过 `ensureResponse(..., { afterToolResults: true })` 避免再次请求回复。`sendFunctionOutput` 返回 `{ delivered: true, automatic: true }` 只表示回执已投递，不表示播报完成。`createResponse: false` 不能禁止服务原生续答，单次回复指令也不能控制它。其他 Provider 保持显式请求回复和完成跟踪。
- 只表示响应仍在进行的事件可转换为带 `response_id` 的 `response.activity`，无需转发原始思考内容。
- 带 `response_id` 的 `error` 只结算它点名的那个回复；失败属于前端正在等待的请求时不要带 id，以回落到唯一等待者。
- 服务端确认对话项时会重分配 ID 的 Provider，应声明 `conversationItemIdEcho: false`；网关按唯一待确认项关联，无需增加延时或跳过确认。
- 仅当服务要求首帧视频之前必须先有音频时，声明 `imageRequiresAudioStart: true`；网关用 20 毫秒 PCM16 静音初始化时间线，视频输入无需开启麦克风。
- 服务接受输入或工具结果但不返回 conversation-item 确认事件时，应声明 `acknowledgesConversationItems: false`；Gateway 写出 frame 后即完成本次发送。
- 注入的历史会被服务解释为实时用户输入而非被动上下文时，应声明 `restoreConversationContext: false`。
- `visibility: 'gateway-only'` 可让 Provider 仅供宿主选择，不出现在桌面设置和公共 Provider 列表中。

Provider 必须实现完整契约——`model()`、`voice()`、`isConfigured()`、`url()`、`headers()`、`classifyError()`、`buildSession()`、`buildSpeakResponse()`、`buildResultInjection()`、`buildPermissionInjection()`——并提供数值字段 `inputSampleRate` 与 `outputSampleRate`；缺少任一成员会在注册时抛错。

Provider 和 Protocol 会在注册与建连时校验；缺少方法或返回无效结构会立即报错。

## 行为验证

在仓库根目录运行 `node --test server/test/realtime-provider-behavior.test.mjs`。同一套测试通过真实会话运行时和本地 WebSocket 服务，覆盖全部内置 Provider 的上下文投递、工具续答、授权、取消、异步播报排队与重连恢复。不支持的能力必须明确返回 unsupported 或报错，不能视作投递成功。

模拟服务按原生协议返回消息，不调用适配器生成模拟回复。新增协议时补充对应 fixture，再运行共享测试。这是可重复的契约验证，不能替代真实服务联调或音频设备测试。

`server/test/native-tool-continuation.test.mjs` 进一步覆盖 MCP 结果归一化、`ToolCallHandler` 和本地原生协议服务的完整链路，包括工具失败、请求异常与混合结果。[豆包 Seeduplex](https://docs.volcengine.com/docs/doubao-voice/access-must-read?lang=zh) 的工具调用可能先于 `response.done`，服务要收到匹配的工具结果后才结束该轮交互。当单个事件包含多次调用时，两种豆包适配器都会按原调用顺序将结果合并到一条 `conversation.item.create` 中。测试应保留这一时序。

[Google Live](https://ai.google.dev/api/live) 使用 `clientContent` 和 `turnComplete: false` 写入上下文，提交 turn 才触发回复。与部分协议的被动历史注入不同，Google 规定 `clientContent` 也会打断当前生成：排队投递会等待空闲，立即投递的授权或上下文则可能打断。工具结果由服务原生续答；`generationComplete` 不代表该轮结束，收到 `turnComplete` 后才释放回复槽位。

## 桌面设置

仓库内置前台的设置统一定义在 `shared/realtime-provider-definitions.mjs`，它不依赖 Node.js，也不包含密钥值或连接实现。各服务显式声明名称、可编辑槽位 `fields`、必填槽位 `required` 和默认值，不再通过是否存在模型目录推断是否必填密钥或允许修改模型、音色。各供应商共用当前连接的 `QWEN_AUDIO_REALTIME_*` 环境变量，不需再新增一套 Key、模型、地址和音色变量。

供应商专属模型和 API 数据分别位于 `shared/realtime-models/dashscope.mjs`、`stepfun.mjs`、`openai.mjs`、`google.mjs`、`volcengine.mjs`，`shared/realtime-model-catalog.mjs` 是公共入口。这些代码数据定义模型 ID、Adapter/API 绑定、默认地址、能力、会话默认参数和接入约束，聚合与解析层不包含供应商具体配置。服务开放模型选择时，桌面下拉框使用其静态支持列表，不接受用户自定义模型记录，也不通过自由输入的模型名称推断支持情况。

例如，公开 Provider `openai` 支持 `gpt-realtime-2.1` 和 `gpt-live-1`，模型记录分别绑定 `openai-realtime`、`openai-live`。内置注册表依据绑定选择实现，用户仍只选择供应商和模型，不能配置 Adapter 字段。上面的自定义注册表注入契约保持不变。

同样，`google` 的模型绑定 `google-live`。在 `volcengine` 下，Seeduplex 3.0 绑定 `doubao-seeduplex`，Seed Realtime 1.0 绑定 `doubao-seed-realtime`。在 `modelbest` 下，MiniCPM-o 4.5 和 5.5 分别绑定 `minicpm-o` 与 `minicpm-o-55`。仅 5.5 必须提供密钥。`speech-to-speech` 的模型由上游服务管理。

界面显示“服务地址、API Key、模型、音色”四行，分别对应 `endpoint`、`credential`、`model`、`voice` 配置槽位。Provider 只暴露可配置槽位；由上游管理的模型、音色保持禁用。Bearer 令牌使用 API Key 字段。切换供应商时应清空或替换旧连接值，不能将旧凭据发送给另一家服务。同一供应商下换模型保留 Key；跨协议 Adapter 时清空地址和音色覆盖。旧变量别名只在配置读取边界处理，不进入 Adapter。连接远端 Gateway 时，仍由远端管理前台配置。

这份设置定义与运行时适配器分离；宿主注入的自定义 Provider 不会自动注册到桌面设置页。
