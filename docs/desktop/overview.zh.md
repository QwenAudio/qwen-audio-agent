# 桌面版

桌面版提供语音悬浮球与对话面板，并内置 Gateway，无需先在终端启动服务。
默认与 CLI 共享配置、记忆和工作区，但运行时目录独立；若同一桌面运行时目录已有
Gateway，会复用该实例，否则由应用启动和管理。

## 首次使用

1. 从[发布页](https://github.com/QwenAudio/qwen-audio-agent/releases/latest)下载安装包并打开应用。
2. 在设置向导中为语音输入开启麦克风权限，也可以稍后在系统设置中开启。macOS 还会显示桌面操作可选的屏幕录制和辅助功能权限。
3. 选择语音服务并填写 API Key 或服务地址。默认的 DashScope 提供百炼 API Key 入口。已有 Gateway 时，可以粘贴地址或连接链接，使用它配置的语音服务与后台 Agent。
4. 只想语音聊天，可直接点“开始使用”。需要执行任务时再选后台 Agent。打开语音助手说一句“你好”即可开始。可从“设置 → 应用程序 → 打开设置向导”重新进入。

已存在配置时会沿用配置启动。配置已填写或后台已安装，不等于模型凭据或额度已经验证。
遇到错误时查看[故障排查](../operations/troubleshooting.zh.md)。

## 悬浮球与对话面板

使用悬浮球旁的“打开对话”按钮切换到面板，可以查看对话与工作卡片，并输入文字、
添加图片或文件。面板与悬浮球是同一客户端的两种展示形态，不会另开一个语音连接。
面板中的收起按钮可切回悬浮球。

点击悬浮球本身不会切换静音。使用麦克风按钮控制收音；静音不影响正在播放或之后
到达的回复。发送文字或附件的行为见[对话与附件](../guides/conversation.zh.md)。

在 macOS 上，桌面版启动的内置 Gateway 可为支持会话 MCP 的后台 Agent 显示 Computer Use
操作进度。原生 Open Computer Use 在目标窗口上显示光标。画中画停靠在悬浮球正下方，
标题栏显示鼠标图标和操作状态，并跟随悬浮球的配色。关闭预览后，后台任务继续运行，
可通过悬浮球控制条或对话面板标题栏中的预览按钮重新打开。
从 macOS 菜单栏的 Qwen Audio Agent 图标选择「桌面操作权限…」，可查看两项授权状态。
在系统设置中为 **Qwen Audio Agent** 开启**屏幕录制**和**辅助功能**。
在引导页点击「开启辅助功能」会直接打开系统辅助功能授权页。
如果列表中找不到应用，或打开开关后仍提示待授权，可展开帮助，点击「在 Finder 中显示组件」，
再用系统辅助功能页面的「+」添加新版组件。升级后若旧授权失效，请先移除旧组件条目，
该条目可能显示为 **Open Computer Use** 或 **Qwen Audio Agent**。
Qwen Audio Agent 采集目标窗口，同时用于画中画实时预览和 Agent 截图。关闭预览后，Agent 仍可请求截图。

## 后台 Agent 连接

默认由应用管理所选后台 Agent。支持外部服务的 Agent 可以选择“连接现有服务”，填写
服务地址和可选令牌；目前 OpenClaw 支持。这里连接的是**后台 Agent 服务**，
不是让桌面客户端切换到另一台 Gateway。具体限制见[后台设置](../configuration/backend.zh.md)。

## 悬浮球与自动休眠

闲置达到设置时长后，悬浮球可以自动隐藏；也可以说“可以退下了”。
休眠是**隐藏界面并停止向语音前台发送麦克风输入，保持 Realtime 连接与上下文**。
应用仍常驻菜单栏，后台工作不会因此取消，待播报结果在唤醒后继续处理。

可以从菜单栏或显示快捷键唤醒。macOS 默认快捷键为 `⇧⌘ Space`；
实际按键可在设置中查看或修改。若启用唤醒词，休眠时麦克风仅供本地关键词检测，
说“你好千问”即可唤醒。首次启用会下载并校验约 33 MB 的
[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) 模型，之后使用本地缓存；
检测在桌面客户端独立 Worker 中运行，不上传唤醒词音频。

## 外观

设置页可切换内置流光声波球、液态渐变球或导入的桌宠皮肤。下图是内置外观的动态示例：

| 流光声波球 | 液态渐变球 |
| --- | --- |
| ![流光声波球动态示例](../desktop-fluid-orb-thinking.gif) | ![液态渐变球动态示例](../desktop-goo-orb-thinking.gif) |

## 皮肤

在“设置 → 应用程序 → 外观”点击“导入皮肤…”，选择皮肤目录、`pet.json` 或 zip 包。
导入的皮肤可在外观列表选择或删除，内置外观不能删除。

支持 Codex pet 包格式及可选动画帧描述，无需安装 Codex。制作资源时参考
[桌宠皮肤协议](pet-skin-spec.zh.md)；状态映射、循环与单次播放规则见
[桌面动画对接](../reference/desktop-animations.zh.md)。

## 远程连接

在“设置 → 应用程序 → Gateway”填入本机或远程 Gateway 地址，点击“应用”。首次连接
需要认证的远程 Gateway 时，在同一输入框粘贴其主机生成的完整连接链接，即可自动配对；
保存后显示普通地址，后续连接自动使用已保存的凭据。配对步骤见
[远程连接与配对](../operations/remote-access.zh.md)。远程模式下，Gateway 与后台 Agent
都在远端运行，桌面版只承担输入输出，不负责发布远端 Gateway。
Tailnet 模式需要两端安装官方 Tailscale；LAN 和外部 HTTPS Endpoint 不需要。

## 安装

正式包与更新见[安装与升级](../getting-started/install.zh.md#桌面安装)。
从已安装源码依赖的仓库生成本机测试包：

```bash
npm run desktop:build:local      # macOS
npm run desktop:build:win        # Windows
npm run desktop:build:linux      # Linux：AppImage + deb
```

在 macOS 打包或运行 `npm run desktop` 需要 Swift 6.2 或更新版本，以及访问 GitHub 上固定版本的 Open Computer Use 源码。
产物在 `dist/desktop/`。本地测试构建不等同于正式签名发布包。

## 数据目录与隔离

桌面与 CLI 启动的 Gateway 共用配置、身份、记忆和默认工作区，运行状态各自独立。
桌面偏好、窗口位置、皮肤、唤醒模型和连接凭据留在客户端应用目录。
两者可以同时运行，不代表连接的是同一个 Gateway。
完整路径及覆盖规则见[配置总览](../configuration.zh.md#配置与数据目录)。

## 自动更新与日志

设置页可检查更新，下载完成后重启安装。退出应用会停止它自己启动的 Gateway 与后台进程，
不会停止借用的或远程的服务。

从“设置 → 应用程序 → 日志”打开当前桌面版日志目录。日志会脱敏和轮转，详细配置见
[本地日志](../configuration/advanced.zh.md#本地日志)。
