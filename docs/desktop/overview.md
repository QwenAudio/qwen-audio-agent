# Desktop

Desktop provides a voice orb and conversation panel with an embedded Gateway; no terminal service
needs to be started first. Configuration, memory, and workspace are shared with CLI by default,
but runtime directories are separate. A Gateway already running in the same Desktop runtime
directory is reused; otherwise the app starts and manages one.

## First Run

1. Download an installer from the [release page](https://github.com/QwenAudio/qwen-audio-agent/releases/latest) and open the app.
2. In the setup guide, allow microphone access for voice input. You can allow it later in System
   Settings. macOS also shows optional Screen Recording and Accessibility permissions for desktop actions.
3. Select a voice service and enter its API key or service URL. The default DashScope service links to
   the Bailian API key page. If you have a Gateway, paste its address or pairing link to use its voice
   service and backend agent.
4. Start with voice chat or choose a backend agent to run tasks. Click **Get started**, open the assistant,
   and say “Hello.” Reopen the guide from **Settings → Application → Open Setup Guide**.

Existing configuration is reused on startup. Filled settings or an installed backend do not prove
valid credentials or quota. See [Troubleshooting](../operations/troubleshooting.md) for errors.

## Orb and Conversation Panel

Use the “Open conversation” button beside the orb to open the panel. It shows conversation and
work cards and accepts text, images, and files. The panel and orb are two views of the same client,
not separate voice connections. The panel's collapse button returns to the orb.

Clicking the orb itself does not toggle mute. Use the microphone button instead; muting does not
stop current or future replies. See [Conversation & Attachments](../guides/conversation.md) for
manual input behavior.

On macOS, supported backend sessions can show Computer Use activity when Desktop owns the local
Gateway. Open Computer Use draws the cursor in the target app. The window preview follows the orb
directly beneath it. Its header uses the selected orb palette and shows a pointer icon and the current
action. Closing it keeps the task running. Reopen it from the orb controls or the conversation header.
Choose **Computer Use Permissions…** from the Qwen Audio Agent menu bar icon to check both permissions.
In System Settings, grant **Screen Recording** and **Accessibility** to **Qwen Audio Agent**.
Click **Enable Accessibility** in the setup guide to open the system Accessibility pane directly.
If the app is missing from the list or still reports that permission is missing after you turn the switch on,
expand the troubleshooting section and use **Show component in Finder** to locate the component.
Add it using **+** in the system pane. For a stale grant after an upgrade, first remove the old component
entry, which may appear as **Open Computer Use** or **Qwen Audio Agent**.
Qwen Audio Agent captures the target window for both the live preview and
the agent’s screenshots. The agent can request a screenshot while the preview is closed.

## Backend Agent Connection

The app manages the selected backend by default. Agents supporting an external service can offer
“Connect to existing service” with an address and optional token; OpenClaw currently supports this.
This selects a **Backend Agent service**, not another Gateway for the Desktop client.
See [backend settings](../configuration/backend.md).

## Orb and Auto Sleep

After the configured idle period, the orb can hide automatically. You can also ask it to step down.
Sleep **hides the UI and stops microphone input to the voice frontend while retaining the Realtime
connection and conversation context**. The app stays in the menu bar; backend work is not cancelled,
and pending announcements continue after waking.

Wake it from the menu bar or show shortcut. The macOS default is `⇧⌘ Space`; view or change the
actual binding in Settings. If wake-word detection is enabled, the microphone is used only for local
keyword detection during sleep. Say “你好千问” by default to wake it, or customize one or more
comma-separated wake words (Chinese, toned pinyin, English, or raw tokens) in
**Settings → Application → Wake word** (`QWEN_AUDIO_WAKE_WORD`). Clearing the field restores the
default, and changes take effect immediately. The first enable downloads and verifies
an approximately 33 MB [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) model, then reuses its cache.
Detection runs in an isolated Desktop worker; wake-word audio is not uploaded.

## Appearance

Settings offers the built-in Aurora Soundwave Orb, Liquid Gradient Orb, and imported pet skins.
These are animation examples of the built-in appearances:

| Aurora Soundwave Orb | Liquid Gradient Orb |
| --- | --- |
| ![Aurora Soundwave Orb animation](../desktop-fluid-orb-thinking.gif) | ![Liquid Gradient Orb animation](../desktop-goo-orb-thinking.gif) |

## Skins

In Settings → Application → Appearance, click “Import Skin…” and select a skin directory, `pet.json`,
or a zip archive. Imported skins can be selected or deleted; built-in appearances cannot be deleted.

Codex pet packages and optional animation-frame descriptions are supported; Codex is not required.
See the [Pet Skin Protocol](pet-skin-spec.md) for resource creation and
[Desktop Animation Integration](../reference/desktop-animations.md) for state mappings,
loops, and one-shot playback.

## Remote Connections

Enter a local or remote Gateway URL in Settings → Application → Gateway and click Apply.
For the first connection to a remote Gateway requiring authentication, paste the complete
pairing link generated on its host into the same field. Desktop pairs automatically,
then displays the plain URL and reuses the saved credential for later connections.
See [Remote Connections and Pairing](../operations/remote-access.md). The Gateway and Backend Agent
stay on the remote host; Desktop only handles input and output, without its own relay service.
Tailnet mode requires official Tailscale on both devices; LAN and an external HTTPS endpoint do not.

## Installation

For stable packages and updates, see [Install & Update](../getting-started/install.md#desktop-installation).
From a source checkout with dependencies installed, build a local test package:

```bash
npm run desktop:build:local      # macOS
npm run desktop:build:win        # Windows
npm run desktop:build:linux      # Linux: AppImage + deb
```

macOS builds and `npm run desktop` require Swift 6.2 or later and access to the pinned Open Computer Use source on GitHub.
Outputs are in `dist/desktop/`. Local test builds are not equivalent to officially signed releases.

## Data Directory and Isolation

Desktop-hosted and CLI-hosted Gateways share configuration, identity, memory and workspace, but keep runtime state separate.
Desktop preferences, window placement, skins, wake-word models and connection credentials stay in the client application directory.
Both can run at once, but that does not mean they connect to the same Gateway.
See [configuration directories](../configuration.md#configuration-and-data-directories) for paths and overrides.

## Auto Update and Logs

Check for updates in Settings, then restart after download. Quitting stops the Gateway and backend
processes started by this app, not borrowed or remote services.

Open this Desktop runtime's log directory through Settings → Application → Logs. Logs are redacted and
rotated. See [local logs](../configuration/advanced.md#local-logs) for configuration.
