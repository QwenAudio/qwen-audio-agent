# Qwen Audio 4 Live / 3.1 Live

Qwen Audio Live handles full-duplex spoken conversation and decides when to delegate
work. This integration uses **Client mode**: the Gateway executes delegated
work through the configured backend Agent and returns progress, questions, and
results. It does not use DashScope-hosted Responses execution.

## Configuration

Edit the user configuration file shown by `qwenaudio config`:

```dotenv
QWEN_AUDIO_REALTIME_PROVIDER=dashscope
QWEN_AUDIO_REALTIME_API_KEY=your-dashscope-key
QWEN_AUDIO_REALTIME_MODEL=qwen-audio-4-live
QWEN_AUDIO_REALTIME_URL=wss://<WorkspaceId>.cn-beijing.maas.aliyuncs.com/api-ws/v1/live
QWEN_AUDIO_REALTIME_VOICE=

# Example: choose an installed and authenticated backend Agent.
AGENT_PROTOCOL=qoder
QWEN_AUDIO_AGENT_BACKEND_PERMISSION_MODE=native
```

Replace `<WorkspaceId>` with the Beijing workspace that has access to Live,
and use its corresponding API key. Live needs this workspace-specific endpoint;
the public DashScope `/realtime` URL is not a substitute. The existing
`DASHSCOPE_WORKSPACE_ID` compatibility setting can construct the Live endpoint
when no explicit `QWEN_AUDIO_REALTIME_URL` is configured.

In Desktop, choose **Voice frontend → DashScope → Qwen Audio 4 Live**, then
fill in the workspace URL. The provider stays `dashscope`; protocol selection
is internal. When switching from Realtime, replace the URL and clear any
incompatible voice override. A terminal Gateway must be restarted after editing
the file; for an installed service, run `qwenaudio gateway restart`.

| QWEN_AUDIO_REALTIME_MODEL | session.model | Default voice |
| --- | --- | --- |
| `qwen-audio-4-live` | `beta` | `zhixia` |
| `qwen-audio-3.1-live` | `qwen-audio-4.0-realtime-preview` | `yunshu` |

To switch versions in the same workspace, change the model and clear the voice override.
The adapter sets the URL model parameter. Both use duplex mode and mono PCM16
at 16 kHz input and 24 kHz output.

4 Live updates and queries target tasks on the current connection. Replies use
the operation ID. The Gateway sends updates serially per task and reports pending
delivery before switching result routing on backend acknowledgement. If delivery
fails, the update receives an error, dependent changes are rejected, and the
previous confirmed ID remains active. A completed result is recorded locally
while its voice reply waits for delivery confirmation. Unsent changes are
discarded on disconnect. Cancellation requests return an error directing the user to
client controls. Permissions and structured answers also require client action.
See the official
[client-event reference](https://help.aliyun.com/zh/model-studio/qwen-audio-live-client-events).

Choose and configure a [backend Agent](../backends/overview.md) before requesting
work. With backend `none`, Live can converse but there is no automatic hosted
backend fallback.

## Tasks and permissions

```text
Voice or text → Qwen Live → native delegation
                          → Gateway Task → backend Agent
                          ← progress / question / result
             ← Qwen Live ← update for the same delegation
```

- Native delegation replaces `spawn_thinking` for this model. Qwen supplies the
  task summary, relevant context, and later supplements; the Gateway maps them
  to existing tasks rather than creating a separate execution system.
- Task cards, cancellation, permissions, and persisted results remain managed
  by the Gateway. Speech interruption does not cancel backend work.
- Approve or reject through Desktop/WebUI permission cards, or TUI
  `/approve [permission_id]` and `/reject [permission_id]`. These actions reach
  the waiting backend directly. Saying or typing “yes” is not permission consent.
  Switching models does not enable automatic approval.
- Answer structured backend questions through the Desktop/WebUI task form.
  Ordinary text questions do not create a form. TUI currently has no structured
  question form; use another client when the backend requests one.
- This version does not register frontend tools with Qwen Live. This is an
  integration choice, not a claim that the upstream API lacks function tools.
  Frontend search, memory, reminder, MCP/OpenAPI, and client-action tools are
  not automatically transferred to the backend. Use client controls to manage
  tasks; the backend retains its own configured tools.

See [Work and Permissions](../guides/tasks.md) for controls and
[backend permission modes](../configuration/backend.md#backend-permission-modes)
for the existing authorization policies.

## Inputs and result delivery

- **Text** goes to the Live frontend as a real user message. The Gateway does
  not also start a local task for the same text: execution starts only when
  Live delegates it.
- **Audio timeline:** text-only requests and returned results also need the
  service's audio clock to advance. When no real audio frames arrive, the
  unmuted Provider sends 100 ms frames of zero-valued PCM. This synthetic silence does
  not open or read the microphone.
- **Microphone mute and sleep:** retain the Live connection and send
  `session.input_audio.mute`. After the matching `session.input_audio.muted`
  receipt, stop all audio uploads, including synthetic silence; the service
  maintains silent input. Until confirmed, only synthetic silence continues,
  never real microphone audio. Resume with `session.input_audio.unmute` when
  the input gates allow it: waking does not override microphone mute or input
  suspension. Reconnecting during sleep restores mute without replaying old
  audio. Only Qwen Live opts into this sleep protocol; other Providers keep
  their existing behavior. Mute does not guarantee immediate result narration.
- **Images and files** remain in the Gateway's input registry. Live receives
  textual attachment metadata, not image or file bytes. A delegation must retain
  those explicit references for the Gateway to resolve the original inputs for
  the backend. It does not infer attachments from filenames or attach all history.
- **Progress and permission state** use `session.thinking.append`, including
  pending permission requests and their approved, denied, or cancelled outcomes.
  These are context updates, not guaranteed spoken announcements; use the client
  permission controls to respond. **Final task results** still use
  `session.commentary.append`. Structured questions temporarily retain their
  existing commentary path. A permission notice does not authorize work or
  complete a task; resolving it requires explicit client action. Each task update
  uses a delegation ID issued on the current connection. An
  upstream receipt means accepted, not played to the user. The official
  [server-event reference](https://help.aliyun.com/zh/model-studio/qwen-audio-live-server-events)
  describes delegation and receipt events.
- **Known limitation:** live service tests have rejected subsequent updates for
  the same delegation with `CONFLICT: Unknown Client call or stale Agent connection`
  after accepting an intermediate commentary notice. Permission notices no longer
  use that path; continuation after structured questions still needs validation.
  Accepted results are also not guaranteed to be narrated promptly or
  accurately; use the client's task state and actual result as the source of truth.
  A separate test with no progress or result feedback ended the delegation with
  `RequestTimeOut` after about 120 seconds, even with continuous audio uploads;
  subsequent results were rejected. A live connection does not guarantee an
  active delegation. This observation is not a fixed protocol timeout contract.
- **Reconnects** restore recent conversation as read-only prompt context.
  Gateway task records survive independently, but old delegation IDs and results
  are not replayed into the replacement Live connection. This adapter does not
  send GPT Live-style null-ID task snapshots or unassociated proactive speech.
- **Natural interruptions** remain under the Live service's control. The
  Gateway does not apply Realtime's speech-start audio-buffer clearing to this
  integration. This does not imply that an interrupted backend task has stopped.

## Prompt and limits

The shared `config/frontend-agent/LIVE_PROMPT.md` supplies the Live policy;
assistant profile, supplied memory, and runtime context reuse the existing
composition. It does not inherit instructions to call unavailable frontend
tools. A custom `LIVE_PROMPT.md` in `QWEN_AUDIO_AGENT_FRONTEND_PROMPT_DIR`
overrides the packaged policy; a missing file falls back to the packaged one.

Session settings are sent when establishing the connection. The service rejects
instructions-only `session.update`, so this adapter declares `mutableSession: false`:
prompt, persona, and session-configuration changes take effect on a new Live
connection, not through an in-place refresh.

This adapter does not provide direct image/video input, oral authorization,
or hosted Responses mode. Backend attachment support depends on the chosen
Agent. The behavior described here reflects this integration's configuration;
account access, latency, speech behavior, and voices still require validation
against the selected workspace. Muting the microphone does not close the Live
connection or pause its billing; disconnect when finished. Backend usage is
separate.

## Read next

- [Qwen Audio Realtime](qwen-audio-realtime.md)
- [GPT Live](gpt-live-1.md)
- [Frontend configuration](../configuration/frontend.md)
- [Custom Provider](custom-provider.md)
