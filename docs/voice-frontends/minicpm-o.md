# Using the MiniCPM-o Realtime Frontend

In Desktop, choose **Voice frontend → ModelBest**, then select a model. The default
is local MiniCPM-o 4.5. Existing provider names `minicpm-o` and `minicpmo` still work.
The model selects the protocol. Desktop resets the URL and clears the credential
when you switch models. When editing the file manually, clear the URL and replace the key.

## Hosted MiniCPM-o 5.5 audio with tools

Choose **MiniCPM-o 5.5** and enter the API key for your region. For file configuration,
set `QWEN_AUDIO_REALTIME_API_KEY` privately alongside these settings.

```bash
QWEN_AUDIO_REALTIME_PROVIDER=modelbest
QWEN_AUDIO_REALTIME_MODEL=MiniCPM-o-5.5
QWEN_AUDIO_REALTIME_URL=
QWEN_AUDIO_REALTIME_VOICE=
```

The default connects to [ModelBest mainland China](https://platform.modelbest.cn/console/docs/api/o5_5).
For the international site set `QWEN_AUDIO_REALTIME_URL` to
`wss://api.modelbest.ai/v1/realtime?model=MiniCPM-o-5.5&mode=audio`.
A trusted compatible proxy also works. There is no automatic retry across regions.
The configured service receives microphone audio, instructions, enabled tool definitions,
tool results and background results queued for announcement. Review permissions and costs before connecting.

The Gateway returns each tool result via `input.tool_result` with the original call ID.
After acknowledging an asynchronous task, it sends the final result separately via
`input.standalone_event`. Compatible proxies must echo the `event_id` in the
`standalone_events` array of `response.unit.started`. The Gateway marks the notification
as delivered when the voice client confirms that playback of the associated reply has started.
While the microphone is muted, the Gateway sends one second of silence every second
so the model can process results and finish speaking. MiniCPM-o 5.5 carries the content
and speech request in one event and does not support silent context insertion.
The current protocol provides assistant text in `response.spoken.delta` and
`response.spoken.end` but omits user transcripts. With a configured backend,
the initial tool list includes `respond_permission`. The Gateway accepts the
model's `decision` for a valid pending request without a transcript. You can
also answer using the client's permission card.
Video, typed input and context restoration remain unsupported.

## MiniCPM-o 4.5

qwen-audio-agent connects to
[MiniCPM-o 4.5](https://github.com/OpenBMB/MiniCPM-o-Demo) through ModelBest's public Realtime
protocol. The endpoint may be a user-managed local deployment or a compatible hosted service;
the Gateway does not install the model or manage the inference process.

The integration targets the official audio full-duplex WebSocket protocol:

```text
ws://127.0.0.1:8006/v1/realtime?mode=audio
```

Set the provider and endpoint after the service is ready:

```bash
QWEN_AUDIO_REALTIME_PROVIDER=modelbest
QWEN_AUDIO_REALTIME_URL=ws://127.0.0.1:8006/v1/realtime?mode=audio
QWEN_AUDIO_REALTIME_API_KEY=
QWEN_AUDIO_REALTIME_MODEL=openbmb/MiniCPM-o-4_5
QWEN_AUDIO_REALTIME_VOICE=
```

The default assumes the upstream Gateway was started with `--http` on the loopback interface.
For ModelBest cloud or another TLS deployment, set its corresponding `wss://` endpoint instead.
`QWEN_AUDIO_REALTIME_API_KEY` is sent as a Bearer token when the endpoint requires one. The legacy
`MINICPM_O_REALTIME_URL` and `MINICPM_O_AUTH_TOKEN` variables apply only to 4.5.
The service controls the voice.

The adapter converts the clients' 16-bit PCM stream to the protocol's 16 kHz mono float32 input,
converts its 24 kHz mono float32 output back to 16-bit PCM, and maps MiniCPM-o session and response
events into the shared realtime runtime.

### Live vision

Use MiniCPM-o's video full-duplex endpoint to enable the negotiated WebUI
visual-frame stream:

```bash
QWEN_AUDIO_REALTIME_URL=ws://127.0.0.1:8006/v1/realtime?mode=video
```

The public GCP shape remains `input_image_buffer.append`. The MiniCPM-o adapter
holds only the latest JPEG frame and adds it to the next one-second audio
`input.append` as `video_frames`. With the default `mode=audio` URL, the Gateway
does not negotiate `input.image_buffer`, so clients cannot accidentally present
an unsupported camera control.

The 4.5 Realtime protocol does not currently define conversation items, structured
function-call events, client-triggered responses, or input transcription events. This integration
therefore focuses on realtime voice conversation. Typed input, restored transcript history,
proactive announcements, memory writes, and backend-Agent tools remain unavailable with this
provider. UI chat history is still retained locally where the client has content to display.
