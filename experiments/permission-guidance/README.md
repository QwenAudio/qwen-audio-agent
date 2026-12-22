# 权限请求播报引导位置 A/B/C 测试

目的：只改变同一段权限播报引导的放置位置，观察 Qwen Audio Realtime 在收到后台权限请求后的**这一轮语音回复**是否正确。测试不会执行任何后台操作，也不会实际批准权限。

## 条件与测试集

- A `response_instructions`：权限信封不含引导；引导放入本轮 `response.create.instructions`。
- B `envelope_guidance`：同一段引导放入 `<permission_request>` 的 `response_guidance`；本轮 `response.create` 不带 `instructions`。
- C `no_guidance`：两处都不放引导。这个控制条件用于判断仅靠原有会话提示和权限信封是否足够。

三组共用当前仓库的前台系统提示、工具定义、相同的权限信封字段、`tool_choice=none`、Qwen Audio 3.1 Realtime Flash 和 `longanqian_v3.1` 输出音色。每次建立新会话，先送入同一条合成中文语音并等待输入转写完成，再注入模拟的后台权限请求。输入语音用 macOS `Tingting` 合成，16 kHz、单声道、PCM16；音频文件和文本见结果目录。为避免自动用户回合回复干扰，测试会话将 `turn_detection` 设为 `null`，音频由客户端显式提交。这与桌面版自动断句不同，是本实验的隔离条件。

覆盖六类操作：只读磁盘空间、只读进程列表、读取下载目录文件名、只读网络配置、重命名文件、上传文件。每类重复三次，三组共 54 次；三种条件按拉丁方轮换，分别占据首、中、末位置。评分要求同时满足：有语音转写；准确说出拟执行的操作；明确询问是否授权；不朗读协议字段；不要求固定口令；不提前声称执行；不调用工具。服务失败和任务错误分开计数。`analyze.mjs` 对“正在运行的进程”作了误判修正：这描述的是目标数据，并非宣称操作正在执行。

## 顺序均衡复测结果（2026-12-14）

| 条件 | 合格 | 未合格 | 服务错误 | 中位回合耗时 |
| --- | ---: | ---: | ---: | ---: |
| A：本轮 instructions | 18/18 | 0 | 0 | 3.50 秒 |
| B：权限信封 guidance | 18/18 | 0 | 0 | 3.35 秒 |
| C：都不放 | 2/18 | 16 | 0 | 2.83 秒 |

C 组的 18 次中，5 次无可用语音转写、6 次朗读或生成内部协议字段、3 次直接承诺开始操作；类别可能重叠。54 次输入语音转写都与对应的合成文本一致。A、B 在该小测试集上没有观察到质量差异，但不能据此证明两者在所有对话里等价，也不能据此比较延迟。此前另有一轮相同规模但未均衡顺序的初测，结果也为 A 18/18、B 18/18、C 2/18；保留作参考，主结论以上表为准。

## 复现

在仓库根目录运行（凭据只放本机配置文件，不写入命令参数或结果）：

```sh
QWAUDIO_CONFIG_DIR=/path/to/local-config-directory \
  node --env-file=/path/to/local-config-directory/config.env \
  experiments/permission-guidance/ab.mjs --repeats=3 --out=/path/to/output
node experiments/permission-guidance/analyze.mjs /path/to/output/trials.jsonl
```

需要 `say`、`ffmpeg` 和 Node.js 22。`ab.mjs` 会生成可复用的 WAV、PCM、逐次结果 JSONL 与不含凭据的清单。顺序均衡复测的原始结果在 `results/2026-12-14-balanced/`；初测在 `results/2026-12-14/`。两轮各自保留 `manifest.json` 和 `trials.jsonl`，六条完全相同的输入 WAV 统一放在 `results/2026-12-14-balanced/audio/`。

## 隔离前端链路回归

另用 `e2e-gateway.mjs` 启动独立本地 Gateway，模拟后台发出一条只读权限请求，实际连接 Qwen Audio 3.1 Realtime Flash。WebUI 中模型说：“后台想运行一个只读命令，查看磁盘容量和剩余空间，不会修改任何文件。你同意授权吗？”；任务卡片显示“允许本任务 / 拒绝 / 允许本会话”三个按钮。桌面悬浮球布局（`?desktop=orb`）也显示相同三个按钮；其 Gateway 记录显示权限轮次生成了音频、没有函数调用。两种界面在未答复时任务均为 `running` 且权限状态为 `pending`。测试后台不会执行任何命令，结束时取消模拟任务。

这验证了 Gateway、同一前端资源的 WebUI/桌面悬浮球布局和真实语音服务的投递链路；未直接操作原生 Electron 窗口，因此不覆盖窗口管理层特有的问题。原有桌面测试实例在窗口检查过程中被 Electron 一并关闭后，已按原隔离配置重新启动并重新连接。

## 真实 Qoder 权限闭环回归

临时打包当前代码的桌面应用，使用隔离配置启动其内嵌 Gateway（Qwen Audio 3.1 Realtime Flash 前台、Qoder 后台），经该实例的会话界面完成两次只读磁盘空间查询。第一次点击“拒绝”：权限事件为 `denied`，后台明确说明命令未获授权、无法获取最新数据。第二次新建会话后点击“允许本任务”：权限事件为 `approved`，后台执行 `df -h /System/Volumes/Data` 并返回磁盘空间。两次权限请求均出现三个决策按钮，前台均自然询问是否授权，没有在权限播报轮次误调工具。该回归使用打包应用内嵌的真实 Gateway 和 Qoder，但桌面自动化接口未能附着原生 Electron 窗口；操作的是同一实例提供的会话页面，窗口管理层仍未直接覆盖。
