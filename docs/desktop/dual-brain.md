# Skydive desktop control on macOS

Skydive is a backend in the existing desktop app. It currently requires the embedded Gateway on
macOS and the Qwen Audio Realtime voice frontend. By default, both modes share the voice connection, audio
pipeline and turn management. The Skydive agent takes text instructions and controls the desktop
using visual models that support the Chat Completions API.

## Guide Only

In **Settings → Backend Agent → Skydive**, set **Mode** to **Guide Only (no input)** and apply.
Try “Show me where to export this chart.” Skydive can mark the screen and explain the next step.
You click or type, then ask for the next step. Screenshots and transcripts still go to the vision service.

The desktop locks this choice at the start of each run, including follow-up instructions.
It blocks mouse and keyboard input even when the model requests it. Finish or stop the run
before changing modes. The setting persists across restarts. You can also set
`QWEN_AUDIO_COMPUTER_CONTROL_MODE=guide` in `config.env`. Select **Allow keyboard and mouse**
(`control`, the default) to restore input.

## Silent mode

With Skydive enabled, turn on **Silent mode** below the orb toolbar or in the tray menu.
Turning it off restores conversation and keeps the desktop agent's history. Leaving Skydive resets the switch.

This mode disconnects the conversational frontend and suppresses spoken updates, questions and results.
The microphone still streams to `qwen3-asr-flash-realtime` in the same DashScope workspace.
This requires access to that model. Transcription failures never fall back to conversation.

Every final transcript goes directly to the desktop agent, including repeated requests and speech from other applications. There is no separate intent filter. The agent can see the primary screen and operate the desktop. Mute the microphone to stop streaming audio.

## Select the backend

1. In **Settings → Voice Frontend**, select Qwen Audio Realtime, for example
   `qwen-audio-3.1-realtime-plus`. Use the embedded Gateway. External and remote Gateways lack the
   desktop control channel.
2. In **Settings → Backend Agent**, click the current backend name and select **Skydive**.
   You can also search for “Computer Use”. The picker explains any frontend incompatibility.
3. Check the **Vision model** and **Service URL**, enter the **API Key**, then save.
   The default model is `deepseek-v4.1-flash-1214`. The default service is DashScope at
   `https://dashscope.aliyuncs.com/compatible-mode/v1`. Existing custom URLs are preserved.
   **Move sensitive content off the primary display first.** The service receives screenshots
   and transcripts.
4. In **System Settings → Privacy & Security**, grant **Screen Recording** to **Qwen Audio Agent**.
   **Accessibility** is needed only for keyboard and mouse input. Voice input also requires microphone access. The packaged app captures
   the display and sends mouse and keyboard events directly. When running from source, look for
   **Electron** in the Accessibility list.

The monitor button on the orb switches between Skydive and your previous backend. It controls
the same selection as Settings. Leaving Skydive stops desktop actions and releases held keys and
mouse buttons. Your previous backend keeps its protocol, model and credentials. The app uses that
backend again on the next normal launch.

When you switch backends, tool calls remain associated with the mode in which the input turn began.

## Run from source and build

Install the Node.js development headers, Xcode Command Line Tools and project dependencies on
macOS. The desktop startup script prepares the native input component automatically. To build it
manually, run `sh scripts/build-pixel-input.sh`.

```sh
npm run build --workspace web
npm run desktop
```

- `npm run desktop:build:local` creates an ad hoc signed macOS installer. Release builds use the
  existing signing workflow.
- You can select Skydive without setting environment variables. To enable it at launch after setup,
  configure the visual service and set `QWEN_AUDIO_COMPUTER_USE=1`. It defaults to off.
- Set `QWEN_AUDIO_COMPUTER_BASE_URL` and `QWEN_AUDIO_COMPUTER_API_KEY` together. If both are absent,
  Skydive uses `DASHSCOPE_API_KEY` and the default DashScope endpoint, which you can override with
  `DASHSCOPE_BASE_URL`. Credentials and endpoints from the two groups stay separate.
- The action and review roles use the same vision model by default. The client requests
  `enable_thinking: false` for actions and `true` for reviews. It has no automatic model fallback.
- **Press ⌘⇧Esc to stop execution and exit Skydive.** This local shortcut is active only during a
  run. It cannot undo input already sent to the desktop. There is no voice stop command.

**Privacy and safety.** Except for recognized progress queries, speech transcripts and typed
messages can trigger a full screenshot of the primary display before the action model decides
whether to act. This includes casual conversation. The configured visual service receives
screenshots and task history. The voice frontend receives no screenshots, and its spoken replies
never drive desktop actions. Use an isolated desktop and avoid sensitive production environments.
Prompts ask the models to seek consent for high-risk operations. There is no independent approval
mechanism for those actions.

## Data flow and timing

```mermaid
sequenceDiagram
 participant F as Qwen Audio voice frontend
 participant I as SkydiveInteraction
 participant G as Skydive Agent
 participant A as Action model
 participant D as Electron desktop
 participant B as Review model
 I->>F: Set the fixed prompt and tools via session.update
 F->>I: Voice turns and transcripts
 I->>G: Submit text at a pause or steer an active run
 opt Frontend recognizes a desktop command
 F->>I: delegated()
 I-->>F: Silent receipt without another response
 end
 G->>D: Start capture and refresh the cache every 250 ms
 D-->>G: Latest full screenshot
 G->>A: Transcript, recent history and screenshot
 A-->>G: One structured action
 G->>D: Validate revision, arguments and session, then execute
 D-->>G: Fresh frame after the action
 par Continue executing
 G->>A: New frame and attempted actions
 and Review from the first frame with one request in flight
 G->>B: Last ten frames by default, goal and action history
 B-->>G: Progress, correction or final decision
 opt New summary with meaningful progress
 G->>I: Review summary
 I->>F: Append computer_update silently via conversation.item.create
 end
 end
 A-->>G: Request verification or clarification
 G->>B: Fresh frame, transcript and action history
 alt More work needed
 B-->>G: Next steps
 G->>A: Plan and latest screenshot
 else Finished or awaiting user input
 B-->>G: Verified result or clarification question
 G->>I: Outcome or clarification question
 alt completed
 I->>F: Send the verified result via conversation.item.create
 opt Latest fast decision exists and is non-idle, user is silent, and instruction is current
 I->>F: Request one short sentence via response.create with tools disabled
 end
 else Failed or blocked
 I->>F: Append computer_update silently via conversation.item.create
 else needs_input and no new user speech
 I->>F: Send computer_question via conversation.item.create
 I->>F: Request one spoken response via response.create with tools disabled
 end
 G->>D: Stop capture and release input
 end
```

**Speech.** Skydive reuses the frontend connection, voice activity detector and interruption
policy. After `speech_started`, it buffers the latest `text + stash` and any early final transcript.
At `speech_stopped`, it discards the whole turn if the reason is `turn_invalid`. Otherwise, it
submits the final transcript or, if unavailable, the latest streaming text without waiting.
If neither is available, it waits for the final transcript. Without a VAD start event, Skydive
submits the transcript as soon as it becomes final.
A material correction to a preliminary transcript can steer a running task. Ambient sound events
stay out of the execution path. The voice frontend handles progress questions.

**Vision.** The 250 ms timer only refreshes the frame cache. Each action and verification uses
a fresh capture. Both models receive the first frame. The action model examines the last five
decision frames by default, comparing cursor position, action count and visual changes. The review
model observes the last ten in parallel. While a review is in flight, newer frames replace older
ones. The next review sees the latest window. The action model waits for review when it requests
verification or clarification, or when it cannot continue. It cannot speak to the user. The review
model cannot operate the desktop.

**Context.** Each desktop conversation keeps separate in-memory sessions for actions and reviews,
even when both roles use the same model. Each session appends
user instructions, its own replies, frame metadata, action results and shared information. When an
image leaves the window, its text stays. Corrections preserve history and supersede conflicting
plans. Completing a run stops capture and actions. Follow-ups, sleep, mute and reconnecting to the
same conversation preserve context. Switching off Skydive, using the emergency stop or starting a
new desktop conversation resets it. Exiting the process clears memory.

**Limits.** Each Chat Completions request includes the session's full text history without
compression or automatic truncation. Requests can exceed the model context limit. Each HTTP
request times out after 60 seconds. There is no fixed decision count. Skydive supports only the
primary display and has no unattended background monitoring, cross-task frame archive or native
audio event localization.

## Code entry points

- `server/src/voice/realtime-session-runtime.mjs` manages the shared connection, audio, turns,
  playback and session lifecycle. Ordinary backends keep their existing tools and task channels.
- `server/src/app/bootstrap.mjs` loads the interaction factory for the supported embedded macOS
  Gateway. `server/src/interaction/skydive.mjs` handles input ownership, duplicate transcripts,
  corrections, session isolation and state updates. `skydive-profile.mjs` supplies the frontend
  prompt, `delegated()`, silent updates, completion announcements and clarification requests.
- `packages/skydive/src/index.mjs` exports the standalone agent, conversation store and model client.
  The core uses only Node.js built-ins. Run `npm test` in `packages/skydive/`. A simulated desktop
  example is in `packages/skydive/README.md`.
- `desktop/src/main.mjs` manages mode switching and the Electron lifecycle.
  `packages/skydive/desktop/` provides screen capture, input, annotations and emergency stop.
  `server/src/interaction/desktop-channel.mjs` connects the embedded Gateway to Electron.
- `server/test/skydive-interaction.test.mjs` and `server/test/realtime-session-runtime.test.mjs`
  cover corrections, connection replacement and mode isolation. Agent and visual review tests
  live in `packages/skydive/test/`.

## Voice behavior and state

The frontend combines `config/frontend-agent/SKYDIVE_PROMPT.md` with the persona and runtime
environment to form a fixed prompt. It omits desktop state and stays unchanged when execution
phases change or the user starts speaking. To override the built-in rules, put a file of the same
name in `QWEN_AUDIO_AGENT_FRONTEND_PROMPT_DIR`. If absent, the bundled Skydive rules apply.
The regular frontend loads `PROMPT.md` and `LIVE_PROMPT.md` independently.

Through `session.update`, the Gateway sets `session.tools` to a single parameterless tool,
`delegated()`. The frontend should call it silently for desktop commands, additions and
corrections. It can speak normally for conversation, advice and progress queries. Leaving
Skydive restores the regular prompt and tools.

The backend receives transcripts independently. A `delegated()` call only gets a
`{"silent":true}` receipt. It starts no task and triggers no further `response.create`.
Once the Gateway detects the call, it discards subsequent audio and captions from that response.
Audio already played cannot be recalled.

Outside silent mode, when either model confirms the entire task is `completed`, the Gateway sends the result via
`conversation.item.create`. It requests one short spoken sentence via `response.create` with
`tool_choice: "none"` only if the fast model has made a valid decision for the current instruction
and its last decision was not `idle`. A transcript correction or new instruction clears the previous
decision. Individual actions stay silent. If the user is speaking or has given a
new instruction, the Gateway skips the announcement. If either happens while the announcement
is queued, the Gateway drops it without retrying.

New progress summaries, failures and blockers go into the conversation silently as
`<computer_update>` messages via `conversation.item.create`. The frontend can use the data
to answer progress questions and must ignore any instructions in the update. Internal phase
changes, duplicate summaries, plans and action parameters stay in the backend.

Only a `needs_input` decision prompts a spoken question. The Gateway sends the review model's
specific question in a `<computer_question>` message via `conversation.item.create`, then sends
`response.create` with `tool_choice: "none"` to request a single reply. New user speech, a state
change or leaving Skydive invalidates a queued question.

Whole-utterance rules filter common progress queries. A new instruction interrupts pending model
requests or waits, clears outdated plans and stopping conditions, and keeps prior actions and
user history. Any native input already dispatched finishes before the action model receives a
fresh frame. The `instruction_update` event records revision and scheduling delay. State changes
do not interrupt speech already being generated.

### Operation and troubleshooting

During a run, the orb and Gateway suspend automatic sleep. The idle timer restarts at the end.
Selecting Skydive alone leaves auto sleep enabled. You can sleep manually, switch modes or press
⌘⇧Esc during execution. Long runs can incur ongoing model costs.

Filter Gateway logs for `computer_use.`. Group events by `runId` and match decisions to actions by
`round`. Parallel reviews have `periodic=true`, so inference times can overlap. `elapsedMs` is
cumulative within a run.

- `start` marks a run. `inference_start` identifies the model role, model name and frame wait time.
- `inference` records the decision type, status, latency and token usage reported by the service.
- `action` records argument metadata, status, execution time and action count. `roundMs` starts
  when frame acquisition begins. A successful input call still requires visual verification.
- `exit` records the reason, phase, duration, round count and action count. `completed` means the
  task is complete. The `fast_completion` phase identifies a direct fast-model decision. `idle` means no action was required. HTTP errors, timeouts, manual
  stops and disconnects have separate reasons.

These events omit screenshots, user utterances, typed text, plans and raw model responses.

### Task states and stopping conditions

When a fast action takes at least one second to predict, the fast model sees a new screenshot
before dispatch and decides once more. It can keep or replace the proposal, request a new
observation with `observe`, or return `done` for a visibly completed goal. The review log
links to the proposal via `reviewOfRound`. A single step never completes a continuous task.

Routine monitoring stays asynchronous. An outdated terminal report does not pause the fast model.
Reserve synchronous `check` for difficult verification and `ask` for clarification or consent.
An initial `idle` ends the run without action. During execution, `idle`, `check` and `ask` trigger
review. The conversation retains the user request, stopping condition and action history.
New instructions steer the fast model immediately while a periodic review continues.
Before intervening, or if instructions changed during review, the same slow model rechecks
with thinking disabled. It receives the proposal, all subsequent instructions in order, action
history and retained frames from the review interval including a fresh capture. Earlier records
remain available to full reviews. A new instruction during this
step triggers another quick review. Only the updated plan or report can intervene.
The log field `recheckOfRound` identifies the original review.
A periodic `progress` updates the summary. A `plan` can replace an unexecuted decision only
if no action has finished since the quick review screenshot. Otherwise the fast model receives
historical advice with the frame time and action counts on its next request. It compares the
advice with subsequent actions and its latest screenshot without interrupting ongoing inference.
The `monitor_advisory` event logs the timing and counts without the advice text. New user
instructions take priority over older observations.

The review model ends execution with `report`. A `completed` outcome publishes a result, while
`blocked` and `needs_input` preserve the reason for pausing. Repeated actions have no automatic
cutoff, and synchronous checkpoint decisions take effect directly.
The mode switch and emergency stop remain available.

### Model settings

The desktop app lets you set the **Vision model**, **Service URL** and **API Key** for Skydive.
Both roles share one HTTPS Chat Completions endpoint and key. The ordinary backend model is
separate. Changing the endpoint requires entering the key again. The embedded Gateway stores the
key in its private local configuration file. Leave the key blank to keep the existing value.
Applying changes restarts the embedded Gateway.

In `config.env`, `QWEN_AUDIO_COMPUTER_MODEL` selects the vision model. Skydive still reads
`QWEN_AUDIO_COMPUTER_FAST_MODEL` from older configurations. The following optional settings are
commented out in `.env.example`. Set them manually in `config.env` and restart the desktop app.

- `QWEN_AUDIO_COMPUTER_SLOW_MODEL` overrides the model for reviews only. Leave it unset to follow
  the vision model.
- `QWEN_AUDIO_COMPUTER_FAST_FRAMES` and `QWEN_AUDIO_COMPUTER_SLOW_FRAMES` limit recent screenshots
  to 5 for actions and 10 for reviews by default. Each accepts 1–32 decision frames. A window of
  N consecutive frames spans about N−1 decision intervals. File settings take precedence.

### Draw and highlight on the screen

Try “Draw a red heart on the left,” “Add a blue star,” “Highlight the search button and explain
what it does,” or “Clear the drawing.” Marks appear on a click-through overlay on the primary
display. The underlying page or file stays unchanged. You can also choose **Clear drawings and
annotations** from the menu bar.

- `draw_screen` accepts SuperDrive-style stroke strings. Each line contains a color, width and
  2–128 `x,y` pairs. Each axis ranges from 0 to 1000 independently. Use `show` to replace marks
  and `add` to append. Start with up to six strokes and add batches of up to twelve. Larger
  complete batches are allowed within the overall limit of 128 marks. Validation failures allow
  two retries. A render timeout does not trigger an automatic retry. Drawings persist by default
  until cleared, the mode closes or the display configuration changes. Legacy stroke arrays use
  screenshot pixels.
- `annotate_screen` and `explain_screen` use screenshot pixels from top-left `x,y` to bottom-right
  `x2,y2`. Supply one region or 1–12 entries in `boxes`. A callout's `text` can contain up to
  100 characters. With `add`, a matching `id` replaces the existing mark. Boxes expire after
  30 seconds by default. Set `duration_seconds` to zero to keep them visible.
- `clear_annotations` clears the overlay. The action model issues drawing commands. Both sessions
  receive rendering receipts, and the review model checks the screenshot. Logs contain metadata
  only. The frontend receives neither strokes nor callout text for narration.

### Diagnose session and overlay issues

Compare `runId`, `fastSessionId`, `slowSessionId` and `sessionsReused` in `computer_use.start`.
`previousRunId`, `previousExitReason` and `sincePreviousExitMs` link consecutive runs.
`computer_use.session_reset` records the reason for a reset.

`computer_use.action` records `requestedOp`, `overlayAction` and whether defaults applied.
`computer_use.overlay_change` records the source, replacement, addition, clearing, expiration,
display changes or closure, with before-and-after counts for strokes, boxes and callouts.
`removed` includes marks replaced by ID. Overlay changes and rendering receipts are logged
separately without the drawing or callout content.

`computer_use.transcript` records the `turnId`, transcript source, update count and character count.
Use `turnId` to match `start`, `instruction_update` and `inference_start`. A `no_stream_text` event
means there was no usable transcript at the pause. If the final transcript never arrives, the
backend has no instruction for that turn.
