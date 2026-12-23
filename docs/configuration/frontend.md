# Voice Frontends

The voice frontend handles realtime conversation; the backend Agent executes work. You can choose them independently.

Keep provider selection, credentials, endpoints, and the selected model in the `config.env` shown by `qwenaudio config`. Desktop's voice frontend settings edit these connection settings and select from the framework's supported models. Model definitions and adaptation parameters are maintained in code.

## Choose a Service

| Service | Provider value | Required configuration or preparation | Guide |
| --- | --- | --- | --- |
| Qwen Audio / Audio Live / Omni | `dashscope` (default) | DashScope API key; Audio Live and Omni 3.8 also require a workspace-specific URL | [Audio Realtime](../voice-frontends/qwen-audio-realtime.md) / [Audio Live](../voice-frontends/qwen-audio-live.md) / [Omni vision](../voice-frontends/qwen-omni-realtime.md) |
| StepAudio 3 | `stepfun` | StepFun API key | [StepFun](../voice-frontends/stepfun.md) |
| OpenAI | `openai` | OpenAI API key | [GPT Realtime](../voice-frontends/openai-realtime.md) / [GPT Live](../voice-frontends/gpt-live-1.md) |
| Google | `google` | Google API key | [Gemini Live](../voice-frontends/google-live.md) |
| Volcengine | `volcengine` | Volcengine Speech API key | [Seeduplex 3.0 / Seed Realtime 1.0](#volcengine) |
| speech-to-speech service | `speech-to-speech` | Start the service; default: `ws://127.0.0.1:8765/v1/realtime` | [Self-hosted model pipeline](../voice-frontends/speech-to-speech.md) |
| ModelBest / MiniCPM-o service | `minicpm-o` | Start the service or obtain a compatible endpoint; local default: `ws://127.0.0.1:8006/v1/realtime?mode=audio` | [Audio/video modes and limits](../voice-frontends/minicpm-o.md) |

For the default frontend:

```dotenv
QWEN_AUDIO_REALTIME_PROVIDER=dashscope
QWEN_AUDIO_REALTIME_API_KEY=your-key
QWEN_AUDIO_REALTIME_MODEL=qwen-audio-3.1-realtime-plus
QWEN_AUDIO_REALTIME_URL=
QWEN_AUDIO_REALTIME_VOICE=
```

To switch to StepFun, select it and supply its own credentials:

```dotenv
QWEN_AUDIO_REALTIME_PROVIDER=stepfun
QWEN_AUDIO_REALTIME_API_KEY=your-stepfun-key
QWEN_AUDIO_REALTIME_MODEL=stepaudio-3-realtime-preview
QWEN_AUDIO_REALTIME_URL=
QWEN_AUDIO_REALTIME_VOICE=
```

All frontends use the same five fields. They describe one active connection, not a collection of saved provider profiles. When switching providers, replace the key and model, and clear or replace the URL and voice. Frontend credentials are separate from backend, search, and memory-service credentials.

**Provider identifies the supplier or service; model selection depends on what that service exposes.** For OpenAI, choose `openai`, then `gpt-realtime-2.1` or `gpt-live-1`. The framework selects the matching protocol adapter from the model definition. Adapter selection is internal: it is neither a third user setting nor inferred from the model name. For speech-to-speech and MiniCPM-o, models are managed by the upstream service, so the Gateway does not offer a model selector.

## Connection Fields

| Field | Meaning |
| --- | --- |
| `QWEN_AUDIO_REALTIME_PROVIDER` | Service to connect to; defaults to `dashscope` |
| `QWEN_AUDIO_REALTIME_MODEL` | Model ID; empty uses the provider default |
| `QWEN_AUDIO_REALTIME_API_KEY` | Credential for the selected service |
| `QWEN_AUDIO_REALTIME_URL` | WebSocket endpoint; empty uses the selected model's or provider's default |
| `QWEN_AUDIO_REALTIME_VOICE` | Voice override; empty uses the model or service default |

Provider defaults:

| Provider | Default model | Default endpoint |
| --- | --- | --- |
| `dashscope` | `qwen-audio-3.1-realtime-plus` | `wss://dashscope.aliyuncs.com/api-ws/v1/realtime` |
| `stepfun` | `stepaudio-3-realtime-preview` | `wss://api.stepfun.com/v1/realtime` |
| `openai` | `gpt-realtime-2.1` | `wss://api.openai.com/v1/realtime` |
| `google` | `gemini-3.8-live` | `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent` |
| `volcengine` | `1.2.6.1` | `wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue` |
| `speech-to-speech` | Set upstream | `ws://127.0.0.1:8765/v1/realtime` |
| `minicpm-o` | Set upstream | `ws://127.0.0.1:8006/v1/realtime?mode=audio` |

With `openai`, selecting `gpt-live-1` instead uses `wss://api.openai.com/v1/live/sessions` by default. Desktop keeps the API key when switching models within the same provider and clears URL/voice overrides when the protocol adapter changes; `qwenaudio config set --realtime-model` applies the same cross-protocol reset. If editing the configuration file directly, clear or replace those overrides yourself.

For speech-to-speech and MiniCPM-o, leave model and voice empty: the upstream service controls them. Set the API key only if that service requires a Bearer token. Qwen3.8 Omni requires an explicit [workspace-specific URL](../voice-frontends/qwen-omni-realtime.md#setup), not the public DashScope default. [Qwen Audio Live](../voice-frontends/qwen-audio-live.md#configuration) also uses a workspace endpoint, with the `/live` path. Uniform configuration does not change each service's protocol or capability limits; the Provider adapter handles those differences.

GPT Live and Qwen Audio Live use Client delegation to the configured backend Agent. These integrations do not register frontend function tools or accept spoken permission approval. See the [GPT Live](../voice-frontends/gpt-live-1.md#configuration) and [Qwen Audio Live](../voice-frontends/qwen-audio-live.md#configuration) guides for setup and client-based task controls.

Current built-in DashScope model profiles:

| Model ID | Realtime input |
| --- | --- |
| `qwen-audio-3.1-realtime-plus` (default) | Text, audio |
| `qwen-audio-3.1-realtime-flash` | Text, audio |
| `qwen-audio-3.1-live` | Text, full-duplex audio; native Client delegation |
| `qwen-audio-3.0-realtime-plus` | Text, audio |
| `qwen-audio-3.0-realtime-flash` | Text, audio |
| `qwen3.5-omni-flash-realtime` | Text, audio, live visual frames |
| `qwen3.5-omni-plus-realtime` | Text, audio, live visual frames |
| `qwen3.8-omni-flash-realtime` | Text, audio, live visual frames |

The Realtime profiles support frontend tool calls; the Live profile uses native Client delegation instead. Live vision also requires client and transport support; see [Visual Input](../guides/vision.md).

Audio 3.1 Plus / Flash use the existing `dashscope` provider and default to
`longanqian_v3.1`; Audio 3.0 Plus / Flash keep `longanqian`. An explicit
`QWEN_AUDIO_REALTIME_VOICE` must match the selected model. Audio models do not
support visual input. See the [Audio guide](../voice-frontends/qwen-audio-realtime.md)
for model switching and workspace endpoint overrides.

The Audio Live profile instead uses the official duplex configuration and
defaults to `yunshu`. Its service ID remains `qwen-audio-3.1-live`; the internal
session model is 4.0 Realtime Preview. See the [Live guide](../voice-frontends/qwen-audio-live.md#configuration)
before reusing a Realtime endpoint or voice.

## Volcengine

`volcengine` defaults to Doubao Seeduplex 3.0 (`1.2.6.1`). To switch to [Doubao Seed Realtime 1.0](https://docs.volcengine.com/docs/doubao-voice/seedrealtime?lang=zh), select it in Desktop or set `QWEN_AUDIO_REALTIME_MODEL=1.3.0.0`. Leave `QWEN_AUDIO_REALTIME_URL` empty to use `wss://openspeech.bytedance.com/api/v3/realtime` instead of the Seeduplex endpoint. Both models default to the `zh_female_vv_jupiter_bigtts` voice.

The framework currently supports only audio input for Seed Realtime 1.0, with full-duplex microphone conversations and frontend tool calls. The integration does not yet handle typed prompts, images, or video.

## Select a Supported Model

The model list is maintained by the framework. Desktop and `qwenaudio config show` use this same list; choose a model for the selected provider in Desktop or set `QWEN_AUDIO_REALTIME_MODEL`. Leave it empty to use the provider default. For example, with `dashscope` selected, use `qwen-audio-3.1-realtime-flash` to switch to the built-in 3.1 Flash model. The default remains 3.1 Plus.

An unsupported model ID is a configuration error. User configuration cannot add models, redefine existing models, or change their API bindings, capabilities, turn detection, or integration constraints. These are fixed by the framework's model support. The existing `QWEN_AUDIO_REALTIME_VOICE` and session-scoped voice overrides still work; choose a voice compatible with the selected model.

The list describes implemented support, not live service availability or account authorization. Check the account, region, endpoint, and voice for your chosen model, then apply and verify the connection below. Models behind speech-to-speech and MiniCPM-o remain configured in those external services.

## Apply and Verify

1. Click Apply in Desktop. For a terminal Gateway, stop and restart it. For an installed background service, run `qwenaudio gateway restart`.
2. Connect a client and check that the voice frontend is connected.
3. Speak and confirm that audio plays. If you need tools, also test search or a simple backend request.

To inspect the configured provider and supported model list:

```bash
qwenaudio config show
qwenaudio config set --realtime-model qwen-audio-3.1-realtime-flash
```

`config set` changes the current provider's model; it neither switches providers nor restarts the Gateway. Remote clients use the remote Gateway's settings, not local model settings.

## Service Differences

- **MiniCPM-o:** the current adapter does not support text input, structured tool calls, proactive replies, or conversation context restoration. It supports voice/visual chat, not backend orchestration.
- **speech-to-speech:** recognition languages, voices, and tool-call quality depend on the STT, LLM, and TTS you configure.
- **Google Live:** the current adapter does not restore conversation context into a reconnected upstream session. Visible chat history does not mean the model received that history.
- **Qwen Audio Live / GPT Live:** both reuse Gateway tasks, but their native input and result protocols differ. See their guides; a shared `Live` name does not imply identical API behavior.
- Other supported features and limits are documented in the service-specific guides.

Configure frontend tools separately: [Search](../guides/web-search.md), [MCP](../reference/frontend-mcp.md), [OpenAPI](../reference/frontend-openapi.md).

## Older Configuration

Older OpenAI provider values remain readable: `gpt-live`, `openai-realtime`, `gptlive`, and `gpt-realtime` retain the Realtime default; `gpt-live-1`, `openai-live`, and `gptlive1` retain the Live default. Saving through the configuration settings normalizes them to `openai` with the corresponding model. In particular, the old `gpt-live` value does not switch to the Live API.

The older `google-live` and `doubao-seeduplex` provider values also remain readable and save as `google` and `volcengine`. Their model IDs, credentials, and API behavior are unchanged; `google-live` and `doubao-seeduplex` now identify the internal protocol adapters.

Provider-specific frontend variables are read only for compatibility. The five unified fields take precedence, including explicitly empty values. If an older file contains both unified model/voice fields and another provider's model/voice fields, put the selected provider's intended values in the unified fields. For Omni, move an existing `QWEN_OMNI_REALTIME_VOICE` value to `QWEN_AUDIO_REALTIME_VOICE`.

Only the active connection is saved; separate provider drafts are no longer persisted. Old variables are not automatically deleted because a backend Agent, search, or another module may still use them. Remove obsolete frontend-only overrides yourself after migration. See [configuration priority](../configuration.md#configuration-priority).
