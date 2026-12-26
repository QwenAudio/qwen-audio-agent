# 移动端

移动端是 WebUI 的原生展示形态：Gateway 和后台 Agent 仍运行在你的电脑上，手机只负责
麦克风、扬声器、文本/图片输入和界面。它与 Desktop、WebUI、TUI 使用同一套 Gateway
Client Protocol，不直接接触 Realtime Provider 或后台协议。

> 当前提供 iOS/Android 开发构建，尚未发布到应用商店。

## 获取测试包

打开 [GitHub Actions → Mobile](https://github.com/QwenAudio/qwen-audio-agent/actions/workflows/mobile.yml?query=branch%3Amain)，
选择 `main` 上成功的构建，在 Artifacts 下载 `mobile-android-debug-apk`。
解压后将 APK 传到 Android 手机安装；如系统询问，允许本次安装来源。
下载 Actions 产物通常需要登录 GitHub，产物过期时需重新构建或使用下方的源码构建流程。

`mobile-ios-simulator-app` 是 **iOS 模拟器** 产物，不能直接安装到 iPhone。
iPhone 真机测试需使用 Xcode 与开发签名。当前没有应用商店正式包。
配对步骤对应开发版，建议 Gateway 与 App 使用同一批代码。

## 连接

1. 手机与电脑在同一个可信 Wi-Fi 下时，在电脑上运行 `qwenaudio gateway --lan`。
   跨网络使用时，可以在两台设备上安装 Tailscale，加入同一 Tailnet 后运行 `qwenaudio gateway --tailnet`。
2. 在电脑的另一个终端运行 `qwenaudio gateway pair`，用手机扫码或粘贴连接码。每台设备分别生成一个连接码。
   如果使用自有 HTTPS 反向代理，运行 `qwenaudio gateway pair --endpoint https://voice.example.com`，将示例地址换成自己的地址。
3. 首次通话时允许麦克风权限。以后会自动重连。若其他客户端正在使用，移动端会先请求接管确认。

局域网配对码有时效且只能用一次。手机通过 HTTPS 兑换设备令牌，配对和后续连接都会校验扫码获得的证书指纹。
Tailnet 和自有 HTTPS 入口的直连码已包含设备令牌。旧版 HTTP 配置需更新客户端后重新扫码。

使用 `qwenaudio gateway devices` 查看设备，使用 `qwenaudio gateway revoke <设备 ID>` 撤销访问。
地址配置和排障见[远程连接与配对](../operations/remote-access.zh.md)。

## 开发构建

```bash
npm ci
npm run mobile:sync
npm run mobile:ios
# 或
npm run mobile:android
```

iOS 构建需要完整 Xcode；Android 构建需要 JDK 21 和 Android SDK。`mobile:sync` 会先构建
本地 Web 资源，再同步到 Capacitor 原生工程。移动端连接 Gateway 需要 HTTPS/WSS，局域网也一样。

内置 Web 资源在 iOS 使用固定本地 Origin `capacitor://qwaudio.local`
（`iosScheme: "capacitor"`），Android 使用 `https://qwaudio.local`。WKWebView 无法将
`https` 注册为自定义 scheme。Gateway 只允许已认证原生设备使用这两个本地 Origin；
不接受不透明的 `null` 或其他自定义 Origin。本地资源 scheme 不改变远程连接的传输策略。

GitHub 的 `Mobile` 工作流会保存 Android debug APK 和 iOS Simulator App，便于在没有
本地原生工具链时下载验收。iOS 真机安装仍需要 Apple 开发签名。
