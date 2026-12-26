# Mobile

Mobile is a native presentation of WebUI. The Gateway and Backend Agent keep
running on your computer; the phone owns the microphone, speaker, text/image
input, and UI. It uses the same Gateway Client Protocol as Desktop, WebUI, and
TUI, without importing Realtime Provider or backend-protocol internals.

> iOS and Android development builds are available. App-store distribution is
> not available yet.

## Get Development Builds

Open [GitHub Actions → Mobile](https://github.com/QwenAudio/qwen-audio-agent/actions/workflows/mobile.yml?query=branch%3Amain),
choose a successful `main` build, and download `mobile-android-debug-apk` under Artifacts.
Unzip it, transfer the APK to an Android phone, and install it; allow this installation source if prompted.
Actions downloads generally require signing in to GitHub. Expired artifacts require a new build
or the source-build steps below.

`mobile-ios-simulator-app` is for the **iOS Simulator**, not direct iPhone installation.
Physical iPhone testing needs Xcode and development signing. There is no app-store release yet.
The pairing steps target development builds; prefer App and Gateway builds from the same revision.

## Connect

1. If your phone and computer are on the same trusted Wi-Fi network, run `qwenaudio gateway --lan` on the computer.
   Across networks, install Tailscale on both devices, join the same tailnet, and run `qwenaudio gateway --tailnet`.
2. Run `qwenaudio gateway pair` in a second terminal on the computer. Scan the QR code or paste the connection code
   into the mobile app. Generate a separate code for each device. If you use your own HTTPS reverse proxy,
   run `qwenaudio gateway pair --endpoint https://voice.example.com` with your own endpoint.
3. Grant microphone access for the first call. Later launches reconnect automatically.
   If another client is active, the app asks before taking over.

LAN pairing codes expire and work only once. The app exchanges the code for a device token over HTTPS and
checks the scanned certificate fingerprint when pairing and reconnecting. Direct codes for Tailnet and custom
HTTPS endpoints already contain a device token. If you used HTTP, update the app and scan a new code.

Run `qwenaudio gateway devices` to list devices and `qwenaudio gateway revoke <device-id>` to revoke access.
See [Remote Access and Pairing](../operations/remote-access.md) for endpoint setup and troubleshooting.

## Development builds

```bash
npm ci
npm run mobile:sync
npm run mobile:ios
# or
npm run mobile:android
```

iOS requires full Xcode. Android requires JDK 21 and the Android SDK.
`mobile:sync` builds the local web assets before syncing the Capacitor projects.
The mobile app requires HTTPS/WSS for all Gateway connections, including LAN connections.

Bundled web assets use the fixed local origin `capacitor://qwaudio.local` on iOS
(`iosScheme: "capacitor"`) and `https://qwaudio.local` on Android. WKWebView cannot
register `https` as a custom scheme. The Gateway accepts these local origins only
for authenticated native devices; opaque `null` and other custom origins remain
rejected. This local asset scheme does not change the remote transport policy.

The GitHub `Mobile` workflow retains an Android debug APK and an iOS Simulator
App for testing without a local native toolchain. Installing on a physical iOS
device still requires Apple development signing.
