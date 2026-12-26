# Skydive 桌面控制（macOS）

Skydive 是现有桌面端的一种后台选项。当前支持 macOS 桌面端的内置 Gateway 和 Qwen Audio Realtime 前台。语音连接、音频和轮次管理与普通模式共享。独立的 Skydive Agent 接受文本指令，通过兼容 Chat Completions 的视觉模型控制桌面。

## 选择后台

1. 在「设置 → 语音前台」选择 Qwen Audio Realtime，例如 `qwen-audio-3.1-realtime-plus`。使用本机内置 Gateway。外部或远程 Gateway 没有桌面控制通道。
2. 在「设置 → 后台 Agent」点击当前后台名称，选择「Skydive」。也可以搜索“桌面控制”。前台不兼容时，列表会显示原因。
3. 确认「视觉模型」和「服务地址」，填写 API Key 后保存。视觉模型默认为 `deepseek-v4.1-flash-1214`，服务地址默认为百炼 `https://dashscope.aliyuncs.com/compatible-mode/v1`，已有自定义地址会保留。截图和近期转写会发送到该地址，操作前请移开敏感内容。
4. 在 macOS「系统设置 → 隐私与安全性」为 **Qwen Audio Agent** 开启屏幕录制及辅助功能权限。语音输入还需要麦克风权限。打包版由主应用直接采屏和发送键鼠事件。源码开发版通过 Electron 启动，辅助功能列表中显示 **Electron**。

设置页选择和悬浮球的显示器按钮控制同一个后台。快捷按钮可以在 Skydive 和上次使用的普通后台之间切换。切换时，本轮的工具调用仍按用户开始输入时的模式处理。退出 Skydive 时会终止桌面执行并释放输入，原后台的协议、模型和凭据不变。运行时的选择不会覆盖下次启动使用的普通后台。

## 源码启动与打包

macOS 开发环境需要 Node 开发头文件和 Xcode 命令行工具。安装项目依赖后，桌面启动脚本会自动准备原生输入组件。也可以手动运行 `sh scripts/build-pixel-input.sh`。

```sh
npm run build --workspace web
npm run desktop
```

- `npm run desktop:build:local` 会构建使用本地临时签名的 macOS 安装包。发布签名沿用仓库已有的发行流程。
- 无需设置环境变量即可在后台列表中选择 Skydive。设置 `QWEN_AUDIO_COMPUTER_USE=1` 可在已完成设置且视觉服务配置有效时启动即启用。默认关闭。
- 可在启动前提供成对的 `QWEN_AUDIO_COMPUTER_BASE_URL` 和 `QWEN_AUDIO_COMPUTER_API_KEY`。未提供这组配置时，使用 `DASHSCOPE_API_KEY` 和百炼默认地址，可通过 `DASHSCOPE_BASE_URL` 自定义地址。两组配置不会混用。
- 快脑和慢脑默认使用同一个视觉模型，各自保留独立的会话历史。快脑请求 `enable_thinking: false`，慢脑请求 `enable_thinking: true`。推理接口不做静默回退。
- 需要麦克风、屏幕录制和辅助功能权限。操作中可按 ⌘⇧Esc 本地停止并退出双脑模式。紧急停止快捷键只在执行期间注册。已经发出的操作无法自动撤回。
- **数据范围**　开启时，除识别到的纯进度追问外，用户流式转写或文本输入会先采集主屏全屏，再由快脑判断是否需要操作，包括闲聊。截图和近期转写发往配置的后台 API，前台的语音回复不作为执行指令。使用隔离桌面，移开敏感内容。前台不接收桌面截图。该模式通过模型提示要求高风险操作前询问，尚无独立的高风险动作审批器。请勿用于敏感生产环境。

## 信息流和更新节奏

```mermaid
sequenceDiagram
 participant F as Qwen Audio 语音前台
 participant I as SkydiveInteraction
 participant G as Skydive Agent
 participant A as 快脑
 participant D as Electron 桌面
 participant B as 慢脑
 F->>I: 语音轮次和转写
 I->>G: 停顿时提交文本，执行中用 steer 改口
 opt 前台识别到操作指令
 F->>I: delegated()
 I-->>F: 静默回执，不请求下一次回复
 end
 G->>D: 开始采屏，活动期每 250 ms 更新缓存
 D-->>G: 最新全屏图
 G->>A: 用户 ASR、近期历史、截图
 A-->>G: 单个结构化动作
 G->>D: 检查版本、参数和会话后执行
 D-->>G: 动作后补采新帧
 par 快脑继续操作
 G->>A: 新帧与已尝试动作
 and 从首帧起异步观察，最多一个在途
 G->>B: 默认最近十帧、用户目标与执行记录
 B-->>G: 进展摘要，或明确纠偏、结束
 G->>I: 进展摘要
 I->>F: 静默更新进展
 end
 A-->>G: 请求验收或澄清
 G->>B: 新帧、ASR 和动作记录
 alt 继续操作
 B-->>G: 后续计划
 G->>A: 计划与最新截图
 else 完成或需用户确认
 B-->>G: 核验结果或澄清问题
 G->>D: 停止采集并释放输入
 G->>I: 任务终态
 I->>F: session.update 静默替换状态
 opt 仅在 needs_input 且用户未插话时
 I->>F: conversation.item.create 传入慢脑的具体问题
 I->>F: response.create 禁用工具并请求播报一次
 end
 end
```

快脑无法直接讲话，慢脑无法直接操作。用户开口时原语音系统自身的打断策略仍生效。前台回复不送入执行链。使用前台原连接和原 VAD，每轮缓存最新的 text + stash，在 speech_stopped 时交给快脑，即使前台返回 turn_invalid。若没有流式文本，则等待最终转写。环境音不进入执行链。流式稿可能有误，最终稿有实质修正时更新仍在执行的任务。纯进度询问由前台回答。停止请关闭开关或按 ⌘⇧Esc。屏幕定时采集只更新缓存，不会每 250 ms 调一次模型。动作与核验使用新采集画面，首帧同时发给快慢脑。每轮决策截图进入快慢脑各自的滑动窗口，慢脑在途时覆盖最老帧，返回后只审核最新窗口。快脑默认取最近五帧，按时间顺序结合光标位置、已执行动作数和画面变化判断效果，进展更新不阻塞快脑。快脑明确请求验收、澄清或执行中无法继续时等待慢脑。任务不限制决策次数。同一桌面对话为快脑和慢脑各保留一个内存会话，逐条追加用户指令、各自的模型回复、截图元数据、动作结果和共享信息。改口保留历史，最新要求覆盖冲突的旧计划。默认快脑保留最近五张决策截图，慢脑保留最近十张，淘汰图片时保留该帧文字。执行结束仅停止动作和截屏。后续指令沿用上下文，休眠、静音和同一会话重连也保留。关闭开关（含紧急停止）或新建桌面对话时重置。进程退出后内存不保留。Chat Completions 请求携带当前会话的完整文本，不压缩、不自动截断。超出模型上下文限制时请求可能失败。每次 HTTP 请求最长 60 秒。当前只支持主屏；无持续无人值守、跨任务帧归档或原生音频事件定位。

## 代码入口

- `server/src/voice/realtime-session-runtime.mjs` 负责共享的连接、音频、轮次、播放与会话生命周期。常规前后台沿用原有工具和任务通道。
- `server/src/app/bootstrap.mjs` 只为启用该功能的 macOS 内置 Gateway 加载交互工厂。`server/src/interaction/skydive.mjs` 管理输入归属、转写去重、改口、会话隔离与状态回传。`skydive-profile.mjs` 加载前台提示词、附加桌面状态，定义 `delegated()` 工具和单次澄清请求。
- `packages/skydive/src/index.mjs` 提供独立的 Agent、对话存储和模型客户端。核心只依赖 Node.js 内置模块，可单独执行 `npm test`。模拟桌面示例见 `packages/skydive/README.md`。
- `desktop/src/main.mjs` 管理模式开关与 Electron 生命周期。`packages/skydive/desktop/` 提供主屏截图、输入、标注和紧急停止。`server/src/interaction/desktop-channel.mjs` 适配内置 Gateway 与 Electron 的通信。
- `server/test/skydive-interaction.test.mjs` 和 `server/test/realtime-session-runtime.test.mjs` 覆盖改口、连接替换和跨模式隔离。独立执行与视觉复核测试位于 `packages/skydive/test/`。

## 模式和状态

Skydive 前台直接加载 `config/frontend-agent/SKYDIVE_PROMPT.md` 中的完整规则，再附加人设、运行环境和当前桌面状态。可以在 `QWEN_AUDIO_AGENT_FRONTEND_PROMPT_DIR` 下放置同名文件覆盖内置规则。缺少该文件时使用内置 Skydive 规则，普通前台的 `PROMPT.md` 和 `LIVE_PROMPT.md` 独立加载。

网关通过 `session.update` 的 `session.tools` 向 Skydive 前台提供唯一的无参数工具 `delegated()`。用户要求操作电脑、补充指令或改口时，前台应只调用这个工具。聊天、咨询和询问进度时正常语音回答。退出 Skydive 后恢复普通提示和工具。

后台始终独立接收转写，无需等待工具调用。网关收到 `delegated()` 后只回传 `{"silent":true}`，不启动任务，也不发起新的 `response.create`。检测到此工具后，网关丢弃同一响应后续的音频和字幕。工具出现前已经播放的声音无法撤回。

前台通过 `session.update` 静默接收阶段、进展摘要和终态信息。慢脑的下一步计划和动作参数仅供执行使用。用户开口时立即更新状态，供前台回答进度问题。

只有慢脑最终返回 `needs_input` 才会主动询问。后台暂停后，网关将慢脑的 `text` 作为 `computer_question` 消息中的问题交给前台，再以 `tool_choice: "none"` 请求一次语音回复。用户已插话、任务状态改变或退出 Skydive 时，排队中的旧问题失效。完成、受阻、失败和进度更新均不主动播报。

通过整句规则过滤常见纯进度询问。执行中收到新指令时，取消尚未完成的模型请求或等待，清除过时计划和结束条件，保留已执行动作和用户历史，重新取帧交给快脑。已下发的原生输入执行完毕后再切换。instruction_update 日志记录版本和调度延迟。没有语音停止通道。已经开始生成的语音不会被新状态强制打断。


### 运行和排查

执行期间悬浮球和 Gateway 暂停自动休眠，执行结束后重新计算空闲时间。仅打开开关不会阻止休眠。可以手动休眠、关闭模式或按 Cmd/Ctrl + Shift + Esc 紧急停止。长任务可能持续请求模型并产生费用。

在 Gateway 日志中过滤 `computer_use.`，按 `runId` 串联任务，按 `round` 对齐推理与动作。periodic=true 表示并行观察，推理耗时可能重叠。每个事件带累计毫秒数 `elapsedMs`。

- `start` 和 `inference_start` 分别标记任务开始和模型调用开始。后者记录快慢脑、模型名和本轮取帧等待时间。
- `inference` 记录决策类别、状态、推理耗时及服务返回的 token 统计。
- `action` 记录动作参数摘要、执行状态、耗时和已执行动作数。`roundMs` 是本轮取帧开始到该事件的时间。动作成功表示执行接口已返回，目标是否达成仍由慢脑判断。
- `exit` 记录退出原因、阶段、总耗时、推理轮数和动作数。`completed` 表示复核完成，`idle` 表示无需操作。HTTP 错误、超时、手动停止与断连分别记录。

以上事件不保存截图、用户原话、输入文本、计划及推理原文。

### 通用任务状态与结束条件

首次 idle 表示无需执行。执行中的 idle、check、ask 交给慢脑判断。慢脑给出的结束条件与原始用户请求一起保留，与执行记录一起保存在会话中。周期观察的 progress 只更新摘要，plan 表示需要纠偏，可撤销尚未执行的旧决策。新用户指令优先于旧观察结果。慢脑通过 report 决定结束，completed 发布结果，blocked、needs_input 保留暂停原因。前台静默接收状态。

程序不根据动作重复次数暂停任务，也不强制复核慢脑的完成结论。快脑根据新画面和执行记录选动作，慢脑负责判断进展、调整方案。关闭模式、紧急停止仍能中断任务。

### 模型设置

桌面端的 Skydive 设置只有「视觉模型」「服务地址」和「API Key」三项。快慢脑共享一个兼容 Chat Completions 的 HTTPS 地址与密钥，普通后台 Agent 的模型不参与。切换服务地址必须重新输入密钥。输入的密钥保存在本机 Gateway 的私有配置文件中，留空保持不变。更改生效时重启内置 Gateway。

在 `config.env` 中使用 `QWEN_AUDIO_COMPUTER_MODEL` 指定视觉模型。旧配置中的 `QWEN_AUDIO_COMPUTER_FAST_MODEL` 仍可读取。以下可选项在 `.env.example` 中默认注释，如需调整，请手动写入 `config.env` 并重启桌面端。

- `QWEN_AUDIO_COMPUTER_SLOW_MODEL` 只覆盖慢脑模型。未设置时，慢脑跟随视觉模型。
- `QWEN_AUDIO_COMPUTER_FAST_FRAMES` 和 `QWEN_AUDIO_COMPUTER_SLOW_FRAMES` 分别控制快慢脑保留的最近截图数，默认值为 5 和 10，取值范围为 1–32。截图窗口按决策帧计数，N 张连续帧覆盖约 N−1 个决策间隔。文件配置优先。

### 屏幕绘画与框选说明

在悬浮球切换到 Skydive 后，可以说“在屏幕左边画一个红色爱心”“再加一颗蓝色星星”“框出搜索按钮并说明用途”“清除屏幕上的画”。绘制在主屏的鼠标穿透层，不修改底下的网页或文件。也可以从菜单栏选择“清除屏幕绘画和标注”。

- draw_screen 兼容 SuperDrive 的字符串笔画格式。每行由颜色、线宽和 2–128 对 x,y 组成。两个轴独立归一化到 0–1000。show 替换，首批建议 6 笔，add 追加建议每批 12 笔。允许一次提交更多完整笔画，总量不超过 128 个标记。校验失败会反馈错误类别，最多重试两次。等待渲染回执超时不自动重发。默认保留至清除、退出模式或屏幕配置变化。旧的数组式 strokes 仍使用截图像素。
- annotate_screen 与 explain_screen 使用截图像素，左上角 x,y 到右下角 x2,y2。可单独框选或用 boxes 一批标注 1–12 个区域。text 为引线说明，最长 100 字。add 时同 id 替换，默认 30 秒消失，duration_seconds 为 0 时常驻。所有标记合计最多 128 个。
- clear_annotations 清空透明层。快脑负责发出绘图动作，显示回执写入两个会话，慢脑结合截图审核。日志只记录数量等元数据。不会把笔画或说明发给语音前台朗读。

### 会话与画层排查

对比 computer_use.start 的 runId、fastSessionId、slowSessionId 和 sessionsReused。previousRunId、previousExitReason、sincePreviousExitMs 关联上轮执行，computer_use.session_reset 记录重置原因。
computer_use.action 记录 requestedOp、overlayAction 和是否采用默认值。computer_use.overlay_change 记录来源、替换或追加、清空、到期、显示变更、画层关闭以及变更前后的笔数、框数和说明数。removed 包括同 ID 更新时被替换的旧标记。画层状态变动与渲染回执分开记录，不写入笔画内容和说明文字。

computer_use.transcript 记录 turnId、转写来源、更新次数和字符数。按 turnId 关联 start、instruction_update、inference_start。no_stream_text 表示停顿前未收到可用转写，若该轮随后无最终稿，则后台没有文本可用。
