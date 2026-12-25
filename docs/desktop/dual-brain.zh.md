# macOS 双脑桌面控制

目标是让桌面模型跟随用户语音执行，语音前台保持原来的说话节奏。此功能适用于 macOS 开发版、内置 Gateway 和 DashScope Realtime。桌面控制使用本机 Pi 实验版的像素采集与输入链路。模型决策直接走兼容 Chat Completions 的视觉接口，不需要启动 Pi，也不会替换普通模式下的后台配置。

## 启用和退出

先在 QAA 配置好 DashScope 语音前台，例如 qwen-audio-3.1-realtime-flash。安装依赖并准备 Node 开发头文件和 Xcode 命令行工具。确保没有旧版桌面应用占用单实例锁或复用外部 Gateway。

在仓库根目录执行。预先在进程环境注入配对的 DASHSCOPE_BASE_URL（以 /compatible-mode/v1 结尾）与 DASHSCOPE_API_KEY，或者同时提供 QWEN_AUDIO_COMPUTER_BASE_URL 和 QWEN_AUDIO_COMPUTER_API_KEY。两组变量不会混用。

```sh
sh scripts/build-pixel-input.sh
npm run build --workspace web
QWEN_AUDIO_COMPUTER_USE=0 \
QWEN_AUDIO_COMPUTER_FAST_MODEL=deepseek-v4.1-flash-1214 \
QWEN_AUDIO_COMPUTER_SLOW_MODEL=deepseek-v4.1-flash-1214 \
npm run desktop
```

- 未设置 QWEN_AUDIO_COMPUTER_USE 时运行原有系统。0 表示提供菜单开关且初始关闭，1 表示启动即开启。悬停在悬浮球上，点击齿轮左侧的显示器图标（绿色勾选表示开启），或从菜单栏选择「Computer Use · 双脑桌面控制」。两处同步，即时生效，无需点应用，不写入持久设置。关闭会终止控制、释放输入、清除会话内的临时控制器并恢复工具。前台会话更新按原队列等空闲。
- 两个模型可以分开配置。未设置时快脑默认 deepseek-v4.1-flash-1214，慢脑跟随快脑。可同时设为 qwen4-max。通过 enable_thinking 分别请求关闭和开启思考。推理接口不做静默回退。
- 需要麦克风、屏幕录制和辅助功能权限。操作中可按 ⌘⇧Esc 本地停止并退出双脑模式。紧急停止快捷键只在执行期间注册。已经发出的操作无法自动撤回。
- **数据范围**　开启时，除识别到的纯进度追问外，用户流式转写或文本输入会先采集主屏全屏，再由快脑判断是否需要操作，包括闲聊。截图和近期转写发往配置的后台 API，前台的语音回复不作为执行指令。使用隔离桌面，移开敏感内容。前台不接收桌面截图。该开发模式通过模型提示要求高风险操作前询问，尚无独立的高风险动作审批器。请勿用于敏感生产环境。

## 信息流和更新节奏

```mermaid
sequenceDiagram
 participant F as Qwen Audio 语音前台
 participant G as Gateway
 participant A as 快脑
 participant D as Electron 桌面
 participant B as 慢脑
 F->>G: 按轮更新流式转写，停顿时提交最新文本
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
 G->>F: 静默更新进展
 end
 A-->>G: 请求验收或澄清
 G->>B: 新帧、ASR 和动作记录
 alt 继续操作
 B-->>G: 后续计划
 G->>A: 计划与最新截图
 else 完成或需用户确认
 B-->>G: 核验结果或澄清问题
 G->>D: 停止采集并释放输入
 G->>F: session.update 静默替换状态
 opt needs_input
 G->>F: 只请求播报固定复述提示
 end
 end
```

快脑无法直接讲话，慢脑无法直接操作。用户开口时原语音系统自身的打断策略仍生效。前台回复不送入执行链。使用前台原连接和原 VAD，每轮缓存最新的 text + stash，在 speech_stopped 时交给快脑，即使前台返回 turn_invalid。若没有流式文本，则等待最终转写。环境音不进入执行链。流式稿可能有误，最终稿有实质修正时更新仍在执行的任务。纯进度询问由前台回答。停止请关闭开关或按 ⌘⇧Esc。屏幕定时采集只更新缓存，不会每 250 ms 调一次模型。动作与核验使用新采集画面，首帧同时发给快慢脑。每轮决策截图进入快慢脑各自的滑动窗口，慢脑在途时覆盖最老帧，返回后只审核最新窗口。快脑默认取最近五帧，按时间顺序结合光标位置、已执行动作数和画面变化判断效果，进展更新不阻塞快脑。快脑明确请求验收、澄清或执行中无法继续时等待慢脑。任务不限制决策次数。同一桌面对话为快脑和慢脑各保留一个内存会话，逐条追加用户指令、各自的模型回复、截图元数据、动作结果和共享信息。改口保留历史，最新要求覆盖冲突的旧计划。默认快脑保留最近五张决策截图，慢脑保留最近十张，淘汰图片时保留该帧文字。执行结束仅停止动作和截屏。后续指令沿用上下文，休眠、静音和同一会话重连也保留。关闭开关（含紧急停止）或新建桌面对话时重置。进程退出后内存不保留。Chat Completions 请求携带当前会话的完整文本，不压缩、不自动截断。超出模型上下文限制时请求可能失败。每次 HTTP 请求最长 60 秒。当前只支持主屏；无持续无人值守、跨任务帧归档或原生音频事件定位。

## 代码入口

- desktop/src/main.mjs、pixel-control.mjs 管理开关、主屏截图、执行权与紧急停止。
- server/src/voice/realtime-session-runtime.mjs、providers/dashscope.mjs 管理前台会话、ASR、切换和工具隔离。
- server/src/voice/computer-controller.mjs 管理快慢脑状态、取消、执行和非打断回传。computer-model.mjs 管理模型配置和请求。
- server/test/computer-controller.test.mjs 覆盖延迟返回、越权指令、重新规划、过期修订及前台反馈隔离。realtime-session-runtime.test.mjs 覆盖模拟桌面端口与前台路由。

## 模式和状态

Computer Use 前台只保留原版 PROMPT.md 的身份、个性化层级和语音交互章节、人设与运行环境，不载入任务路由、委托、权限和可选工具指令。工具列表清空。前台仅接收阶段、最新进展摘要和终态结果，原始任务、计划和动作参数不注入。慢脑的 summary 只写可观察的进展，text 中的下一步计划仅供快脑使用。状态更新不创建对话消息。只有 needs_input 另行请求播报“我没听清，能再说一遍吗？”，用户新开口后取消排队中的提示。检测到用户开口时立即发送最新状态，尽量赶在服务端自动回复前生效。退出时恢复普通提示和工具。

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

### 齿轮设置

打开齿轮中的 Computer Use 标签页，单独配置快脑与慢脑的模型和截图数。两个模型共享一个兼容 Chat Completions 的 HTTPS 地址与密钥，普通后台 Agent 的模型不参与。切换服务地址必须重新输入密钥。输入的密钥保存在本机 Gateway 的私有配置文件中，留空保持不变。更改生效时重启内置 Gateway。使用悬浮球上的独立开关开启模式。

截图窗口按决策帧计数，不按秒过期。N 张连续帧覆盖约 N−1 个决策间隔。可通过 QWEN_AUDIO_COMPUTER_FAST_FRAMES 与 QWEN_AUDIO_COMPUTER_SLOW_FRAMES 指定启动值，文件配置优先。

### 屏幕绘画与框选说明

在悬浮球开启 Computer Use 后，可以说“在屏幕左边画一个红色爱心”“再加一颗蓝色星星”“框出搜索按钮并说明用途”“清除屏幕上的画”。绘制在主屏的鼠标穿透层，不修改底下的网页或文件。也可以从菜单栏选择“清除屏幕绘画和标注”。

- draw_screen 兼容 SuperDrive 的字符串笔画格式。每行由颜色、线宽和 2–128 对 x,y 组成。两个轴独立归一化到 0–1000。show 替换，首批建议 6 笔，add 追加建议每批 12 笔。允许一次提交更多完整笔画，总量不超过 128 个标记。校验失败会反馈错误类别，最多重试两次。等待渲染回执超时不自动重发。默认保留至清除、退出模式或屏幕配置变化。旧的数组式 strokes 仍使用截图像素。
- annotate_screen 与 explain_screen 使用截图像素，左上角 x,y 到右下角 x2,y2。可单独框选或用 boxes 一批标注 1–12 个区域。text 为引线说明，最长 100 字。add 时同 id 替换，默认 30 秒消失，duration_seconds 为 0 时常驻。所有标记合计最多 128 个。
- clear_annotations 清空透明层。快脑负责发出绘图动作，显示回执写入两个会话，慢脑结合截图审核。日志只记录数量等元数据。不会把笔画或说明发给语音前台朗读。

### 会话与画层排查

对比 computer_use.start 的 runId、fastSessionId、slowSessionId 和 sessionsReused。previousRunId、previousExitReason、sincePreviousExitMs 关联上轮执行，computer_use.session_reset 记录重置原因。
computer_use.action 记录 requestedOp、overlayAction 和是否采用默认值。computer_use.overlay_change 记录来源、替换或追加、清空、到期、显示变更、画层关闭以及变更前后的笔数、框数和说明数。removed 包括同 ID 更新时被替换的旧标记。画层状态变动与渲染回执分开记录，不写入笔画内容和说明文字。

computer_use.transcript 记录 turnId、转写来源、更新次数和字符数。按 turnId 关联 start、instruction_update、inference_start。no_stream_text 表示停顿前未收到可用转写，若该轮随后无最终稿，则后台没有文本可用。
