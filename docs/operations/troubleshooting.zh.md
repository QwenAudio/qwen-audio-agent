# 故障排查

先区分问题在哪一层：**客户端 → Gateway → 语音前台 / 后台 Agent / 前台工具**。
Gateway 连通不代表模型已经连上；后台显示已安装也不代表凭据有效。

## 先收集基本信息

确认客户端与 Gateway 的版本、运行方式，以及使用的语音前台和后台 Agent。
CLI 可执行：

```bash
qwenaudio --version
qwenaudio doctor
qwenaudio setup
```

`doctor` 是开发版的只读诊断：不启动模型、后台或麦克风，也不自动修改配置。
`setup` 检查后台程序与接入组件，不会验证登录、API Key 或剩余额度。
没有活动语音会话时，诊断会注明尚未验证语音连接；仍需实际完成一次对话。

## 连接与配置

| 现象 | 检查与处理 |
| --- | --- |
| Gateway 未连接 | 确认服务已启动，客户端地址与实际端口一致。桌面运行时和 CLI 默认独立，不要查错实例。 |
| Gateway 已连接，但语音前台异常 | 检查前台服务地址、凭据、额度和 Provider 错误。不要仅凭悬浮球动画判断连通。 |
| 修改配置后没变化 | 用 `qwenaudio config` 找准确路径，检查环境变量 / 源码 `.env.local` 覆盖，并重启实际 Gateway。 |
| `gateway restart` 提示未安装服务 | 该命令只管理用户后台服务。终端运行时退出重启；桌面版点击应用或退出重开。 |
| 客户端被占用或接管 | 同一用户在一个 Gateway 上只有一个活动连接；确认接管或关闭另一客户端。 |

运行方式见[Gateway 指南](gateway.zh.md)，目录见[配置总览](../configuration.zh.md)。

## 麦克风与播放

| 现象 | 检查与处理 |
| --- | --- |
| 没有收音 | 检查应用 / 浏览器的麦克风权限、系统输入设备、静音与休眠状态。 |
| 插拔耳机后异常 | 先确认系统输入输出已切换到目标设备；仍异常时重开该客户端，并记录设备型号与插拔顺序。 |
| 有文字但没有声音 | 检查系统输出设备与音量、客户端播放状态；本地语音服务还需检查其 TTS 日志。 |
| 扬声器回声误打断 | Linux / Windows TUI 优先用半双工；无 AEC 的全双工请佩戴耳机。 |
| 远程浏览器拿不到麦克风 | 使用可信 HTTPS 入口并允许权限，不要用普通远程 HTTP 地址。 |

详细音频模式见[TUI](../getting-started/tui.zh.md)。休眠是隐藏并停止向语音前台送麦克风输入，
保持 Realtime 连接；桌面唤醒词检测在启用后本地运行。

## 后台与工具

- 后台执行失败：用 `qwenaudio setup --backend <名称>` 检查安装；再用后台自己的入口检查登录和模型配置。
- 没指定后台模型：Gateway 不负责猜测默认模型，使用 Agent 自身配置。
- 显式模型覆盖失败：ACP 后台必须提供标准模型配置且接受目标值，否则按错误提示处理，不会静默回退。DeepSeek / Muse 等接入的专属设置见[后台配置](../configuration/backend.zh.md#模型选择)。
- MCP 命令找不到：检查 `command` 与 PATH。新装命令后重新启动 Gateway；后台服务执行 `gateway restart` 刷新路径缓存。
- MCP 变量缺失：放入该 Gateway 使用的 `config.env`，不要依赖另一个终端的临时 `export`。
- 资料库打不开或导入失败：确认已开启，路径属于 Gateway 主机；复杂文档还要求可用的隔离转换能力。

详见[MCP 配置](../reference/frontend-mcp.zh.md)与[资料库](../guides/knowledge.zh.md)。

## 远程连接

Tailnet 连接先确认两端官方 Tailscale 在线、同一 Tailnet 且访问策略允许，再检查 Gateway
的 HTTPS 发布是否就绪。LAN 连接检查网段、防火墙和 Gateway 是否用 `--lan` 启动。外部
HTTPS Endpoint 检查证书、反向代理与 WebSocket 转发。连接码只显示一次；泄露时撤销对应
设备并重新生成。步骤见[远程连接](remote-access.zh.md)。

## 日志与反馈

桌面版从“设置 → 应用程序 → 日志”打开日志目录。CLI 默认日志在
`~/.config/qwaudio/state/logs`；桌面代管的 Gateway 在 `~/.config/qwaudio/state/desktop/logs`，
桌面客户端日志在其应用数据目录的 `logs/` 下。

### Live 回复延迟与音频断续

对 Qwen Live、GPT Live 等按播放速率输出音频的前台，Gateway 每 5 秒记录一条
`realtime.audio.transport`，连接关闭时补记最后一个统计窗口；不逐帧写日志。

- `inputAudioMs` / `outputAudioMs`：本窗口发送／收到的 PCM 时长。上行包含适配器补充的静音，
  仅代表本地 WebSocket 接受发送，不代表服务端已经处理；下行是适配后的 PCM，不含适配器过滤的原生帧。
- `clientInputPackets` / `clientInputAudioMs` / `lastClientInputAgeMs`：单独统计来自客户端、已接受发送的
  音频，不包含适配器补充的静音；它不区分用户人声和客户端采集的环境静音。
- `inputGapMaxMs` / `outputGapMaxMs`、`lastOutputAgeMs`：包间隔与距最近下行 PCM 的时间。
  没有回复时静默本身是正常现象，需要结合用户转写与回复开始日志判断。
- `bufferedBytes` / `bufferedBytesPeak`：向服务发送的 WebSocket 当前／窗口峰值积压。
  `monitorTickDelayMs` 表示网关统计定时器的迟到量，可辅助发现本地事件循环停顿。
- `realtime.audio.input_buffer_flushed`：建连或重连后补发输入时，记录保留包数、丢弃包数、
  保留 PCM 时长和整个等待建连窗口的时长；后者不是最老保留帧的年龄。

桌面版与 WebUI 在现有 `realtime.playback.started` / `ended` / `cancelled` 日志中附带
`audioDiagnostics`：收片数与 PCM 总时长、最大收片间隔、首次收片到确认开始播放的等待、
最大已调度缓冲、同一回复内调度空隙的次数／最大值、欠载恢复次数，以及 AudioContext 暂停次数。
开始回执是部分统计，结束或取消回执是最终统计；不同回复间的自然静默不计为调度空隙。
这些是客户端观察值，不是扬声器实际发声时间，TUI 或其他客户端可不提供。

上述新增指标不包含音频、转写内容或凭据，不进入模型上下文，也不改变播放、打断或授权行为。
用同一会话／连接及 `responseId` 对齐日志，可区分上行积压、下行无回复和本地播放排队；
仅凭这些指标仍不能直接认定是网络或供应商服务故障。

### 会话历史留存

`state/sessions/` 保存恢复记录，与诊断日志分开，不是永久审计档案：

- 单个日志达到 2,000 条事件或 8 MiB 时压缩，优先保留未结束／定时任务、未送达结果、最近对话和任务最新快照，序号不重置。
- 内存最多缓存 8 个空闲日志，待写队列也有上限；过载时报告错误，不无限堆积。
- 写入时触发维护，间隔至少 10 分钟。空闲日志保留 30 天；每个 Gateway 状态目录超过 256 个文件或 128 MiB 时，也会从最旧的可清理文件开始删除。
- 包含可恢复任务或未送达结果的文件，以及损坏／无法读取的文件，不自动删除，因此可能使目录超过预算；日志会记录 `session_journal.retention_protected`。单个日志的必要恢复数据超限时，拒绝新增写入并告警，不删除恢复状态。任务自身的持久化仍独立保留。

压缩通过原子替换完成，日志头的 `retention.discardedEvents` 标记已省略的历史数量；事件去重覆盖保留范围。已清理的历史无法从日志恢复，需要长期归档时请另行备份 `state/sessions/`。嵌入式应用可在构造 `SessionJournalRegistry` 时覆盖默认限制。

开发版可按单轮记录整理时间线：

```bash
qwenaudio doctor --turn <turnId>
```

范围和限制见[只读诊断](../configuration/advanced.zh.md#只读诊断)。
提交 [Issue](https://github.com/QwenAudio/qwen-audio-agent/issues/new/choose) 时，附上版本、
操作系统、客户端 / Gateway 运行方式、复现步骤、发生时间及相关日志片段。
**不要附 API Key、配对码、设备令牌、完整配置文件或未经检查的私密对话。**
