# Extending Realtime Providers

A Realtime Provider in the runtime extension API is a protocol adapter; it is neither the client nor the Orchestration Runtime itself. The public provider identifies a service, such as `openai`; different models of that service can bind to different internal adapters. A product host can inject a custom provider without changing shared session or backend-work logic. The example below assembles it through the Gateway application entry point.

For another model using an existing provider, maintain its support in that provider's data file under `shared/realtime-models/` and add tests. Model definitions and adaptation parameters belong to framework code, not user configuration. Users [select from the supported models](../configuration/frontend.md#select-a-supported-model).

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

The extension boundary is:

- Each Provider is an independent adapter that owns its URL, authentication, model, session, and error-classification semantics. Product differences should not be carried by reshaping another Provider.
- `url()`, `headers()`, and `model()` can read the service URL, token, and model from host-owned configuration closures. The Gateway does not require product-specific environment variables.
- `createProtocol()` runs once for each Realtime connection, so connection IDs and mutable state remain isolated.
- `createProtocol({ emit, send })` also receives two hooks: `emit(event)` injects a synthetic provider event through `normalizeIncoming()`, for example to close a spoken segment once output goes quiet; `send(payload, options)` sends a wire event of the protocol's own through `encodeOutgoing()`, and `{ correlate: false }` keeps a `response.create` sent this way off the pending Gateway request.
- `concurrentVoicePlayback` declares a full-duplex service: voice output runs alongside backend work, and the model decides whether a turn gets a reply, so an unanswered turn is released without an error. Mark playback-only synthetic responses `__voicePlayback: true`, and the model's own speech also `__voiceAutomatic: true`; they gate no Gateway request, and only a playback response answers a request to speak. A user interruption calls the optional `interruptPlayback()`, with `{ speech: true }` when the user spoke, any other cancel calls it with `{ stop: true }`, and it may return a frame to send. Later user turns supersede earlier tool calls only for `respond_permission` and `update_agent_task`, and an earlier turn's `cancel_agent_task` never reaches work a later turn started. Only a structured backend question requires a user turn that began after the Gateway asked it. For a pending permission, the Gateway takes the `decision` from `respond_permission` without checking a transcript or requiring a new turn. Announcements are confirmed when their response completes. Default off.
- `interruptionPlaysOut` declares a model that finishes the speech it already generated when the user interrupts. A spoken barge-in, typed input, and `interrupt` clear no playback; `voice.ready` carries `interruptionPlaysOut: true`, so clients keep playing on `listening` and on their own interrupt. Default off.
- `pacedOutputAudio` declares output audio that arrives at playback speed, with no lead. `voice.ready` carries `pacedOutputAudio: true`, and clients play it from a reserve even from a local Gateway, as they do from a remote one. Default off.
- `inputMuteOnSleep` opts into protocol input mute during client sleep while retaining the connection. The runtime combines sleep, microphone mute, and input suspension, and restores mute before buffered audio on reconnect. The Provider owns mute acknowledgements and any synthetic audio clock. Default off; currently enabled only for Qwen Live.
- `toolOutputsBeforeResponse` declares a service that refuses `response.create` while a call has no output, and continues a response that made calls only on a later `response.create`. Outputs skip the response queue, Gateway requests wait until every open call has an output, and the runtime continues that response once, through the Gateway's follow-up or `continueToolResults()`. Outputs for calls the connection is not waiting on are not sent. Default off.
- Optional synchronous `validateSessionOptions({ sessionOptions })` runs before opening the
  upstream connection. Reject known-invalid service options; other service-specific values still need upstream validation. This does not bypass the catalog check for supported model IDs.
- `connectionMessages()` emits raw handshake frames after the WebSocket opens and before `session.update`.
- All later events pass through `encodeOutgoing()` and `normalizeIncoming()`, leaving Gateway tools, tasks, and client protocols unchanged.
- Protocols without transient response instructions can implement `responseInstructionsItem(response)`. Gateway creates and awaits that conversation item before calling `responseCreate(response)`, which strips unsupported wire parameters. Set `perResponseInstructions: false`; these instructions remain in history.
- When a protocol sends both content and the request to speak in one message, `buildResultInjection` and `buildPermissionInjection` can return just `{ response }`. Return `false` from `responseCreate` to skip an unsupported request. Return `null` to wait for a reply triggered automatically by the preceding item.
- Permission prompts use response instructions by default. With `permissionGuidanceInEnvelope: true`, the request carries `response_guidance` instead. For `origin === 'permission'`, the provider's `buildResultInjection(content, { origin })` must still trigger a reply without applying final-result instructions. Only DashScope Realtime opts in.
- `conversationItemCreate(item, { contextOnly })` distinguishes context delivery from interactive user input. For message items, `contextOnly: true` must write context without triggering a reply; it must not merely cache the text for a later `responseCreate`. Gateway passes `false` for interactive text/file input. Tool receipts keep the provider's native continuation semantics.
- `automaticUserResponses: true` means a real user item starts a native reply without `response.create` (Qwen Live). Default off. This does not turn context updates into user requests.
- `contextOnlyItems: false` forbids using user-message items to inject silent context when the service would treat them as new input. Default on. Qwen Live disables it and restores history through startup instructions instead.
- `nativeSessionContext: true` permits native task-state updates without a delegation ID. Default off; currently enabled only for GPT Live. Qwen Live keeps it off because unassociated text can become user input rather than task context.
- Set `automaticToolResponses: true` only when tool results natively resume generation (Doubao Seeduplex and Google Live). Runtime sends these receipts without waiting for response completion, and the tool-batch follow-up uses `ensureResponse(..., { afterToolResults: true })` without requesting a second reply. `sendFunctionOutput` acknowledges delivery with `{ delivered: true, automatic: true }`; this is not speech completion. `createResponse: false` cannot disable the service's native continuation, nor can per-response instructions control it. Other providers keep explicit response creation and completion tracking.
- Normalize events that only prove liveness to `response.activity` with a `response_id`, without forwarding thinking text.
- An `error` that carries a `response_id` settles only that response. Leave the id off when the failure belongs to the request waiting on the frontend, so it falls back to the sole waiter.
- Set `conversationItemIdEcho: false` when the service assigns new IDs to acknowledged conversation items. Gateway correlates the single pending item without delays or skipping acknowledgment.
- Set `imageRequiresAudioStart: true` only if the service requires audio before the first video frame. Gateway primes that timeline with 20 ms of PCM16 silence so camera input does not require opening the microphone.
- Set `acknowledgesConversationItems: false` when the service accepts input or tool-response messages without sending a conversation-item acknowledgment. Gateway resolves the send after writing the frame.
- Set `restoreConversationContext: false` when injected history would be interpreted as live user input instead of passive context.
- `visibility: 'gateway-only'` lets the host select a Provider without exposing it in desktop settings or the public Provider list.

A Provider must implement the full contract — `model()`, `voice()`, `isConfigured()`, `url()`, `headers()`, `classifyError()`, `buildSession()`, `buildSpeakResponse()`, `buildResultInjection()`, `buildPermissionInjection()` — plus numeric `inputSampleRate` and `outputSampleRate` fields; registration throws on any missing member.

Provider and Protocol contracts are validated during registration and connection setup, so missing methods or invalid values fail immediately.

## Behavior verification

Run `node --test server/test/realtime-provider-behavior.test.mjs` from the repository root. The same suite exercises every built-in Provider through the real session runtime and a local WebSocket service: context-only updates, tool continuation, permissions, cancellation, queued asynchronous replies, and reconnect/context restoration. Unsupported features must return an explicit unsupported result or error; the suite does not treat them as successful delivery.

The fixtures implement native wire behavior rather than calling the adapters to construct mock replies. When adding a dialect, add its fixture and run the shared suite. This is deterministic contract coverage, not a substitute for live service validation or audio/device testing.

`server/test/native-tool-continuation.test.mjs` additionally covers MCP result normalization through `ToolCallHandler` to a local native-protocol service, including failures, transport errors, and mixed results. In [Doubao Seeduplex](https://docs.volcengine.com/docs/doubao-voice/access-must-read?lang=en), function calls can precede `response.done`. The service waits for the matching tool results before completing the interaction. For a single event with multiple calls, both Doubao adapters return one `conversation.item.create` with the results in the original call order. Tests must preserve this ordering.

For [Google Live](https://ai.google.dev/api/live), context-only history uses `clientContent` with `turnComplete: false`; committing the turn starts a reply. Unlike passive history insertion in some protocols, Google documents that `clientContent` also interrupts active generation. Queued context waits for idle, while an immediate permission/context delivery can interrupt. Tool responses resume generation natively, and `generationComplete` does not release the response slot until `turnComplete` arrives.

## Desktop settings

Built-in frontend settings live in `shared/realtime-provider-definitions.mjs`, a browser-safe catalog without credentials or connection implementations. Each service explicitly declares its name, configurable slots (`fields`), required slot (`required`), and defaults. Required credentials and editable model/voice fields are not inferred from whether a model catalog exists. All providers share the active connection's `QWEN_AUDIO_REALTIME_*` environment fields; adding a provider does not require another set of credential, model, URL, and voice variables.

Provider-specific model and API data live in `shared/realtime-models/dashscope.mjs`, `stepfun.mjs`, `openai.mjs`, `google.mjs`, and `volcengine.mjs`; `shared/realtime-model-catalog.mjs` is their public facade. These code-owned records define model IDs, adapter/API bindings, default endpoints, capabilities, session defaults, and constraints. Aggregation and resolution contain no provider-specific configuration. When a service exposes model selection, the desktop dropdown uses its static supported-model list; it does not accept user-defined model records or infer support from a free-form model name.

For example, public provider `openai` supports `gpt-realtime-2.1` and `gpt-live-1`. Their model records bind to `openai-realtime` and `openai-live` respectively. The built-in registry selects the implementation from those bindings, while user configuration stays at provider + model. Adapter is not a configurable field. The custom registry injection contract above is unchanged.

Likewise, `google` models bind to `google-live`. Under `volcengine`, Seeduplex 3.0 binds to `doubao-seeduplex` and Seed Realtime 1.0 to `doubao-seed-realtime`. Under `modelbest`, MiniCPM-o 4.5 and 5.5 bind to `minicpm-o` and `minicpm-o-55` respectively. Only 5.5 requires an API key. The `speech-to-speech` service manages its models upstream.

The form displays Service URL, API Key, Model, and Voice, mapped to the `endpoint`, `credential`, `model`, and `voice` slots. Providers expose only configurable slots; upstream-owned model and voice controls remain disabled. Bearer tokens use the API Key field. Switching provider must clear or replace the previous connection's values rather than send its credential to another service. Switching models within the same provider keeps the key; changing protocol adapters clears URL and voice overrides. Legacy variable names are handled at the configuration-read boundary, not in adapters. A remote Gateway continues to own its frontend configuration.

Settings metadata is separate from runtime adapters. Host-injected custom Providers are not automatically registered in the desktop chooser.
