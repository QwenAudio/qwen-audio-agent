# qwen-audio-agent architecture

This document defines the product boundary. Changes that contradict these
invariants are architecture changes, not local feature work.

For the historical refactoring plan, see the
[Realtime Voice Chatbot Runtime Roadmap](https://github.com/QwenAudio/qwen-audio-agent/blob/main/docs/roadmap/frontend-chatbot-runtime.md)
document. This page describes current, tested runtime behavior; see the
[Architecture Overview](overview.md) for concepts and deployment relationships.

## 1. User-visible model

The user talks to one qwen-audio assistant. The logical architecture has three core components:

1. **Frontend Agent** — combines a realtime model, instructions, context, and tools for natural conversation and lightweight tool requests.
2. **Orchestration Runtime** — manages tasks, permissions, sessions, and events, schedules backend execution, and delivers results without adding a separate reasoning Agent.
3. **Backend Agent** — one configured action Agent that handles requests
   requiring operations in the user's environment, sustained execution, or
   deliverable creation.

The Gateway hosts these capabilities as a service, assembling the application and exposing network access. It is not a fourth core component.
Clients own I/O and presentation and use the service through the Gateway Client Protocol; they are not the Frontend Agent.
Where this document says the Gateway manages or delivers something, the business behavior belongs to the Orchestration Runtime it hosts.

The backend may be an ACP Agent such as OpenCode, OpenClaw, Qoder, Qwen Code,
MiniMax Code, Kimi Code, or Pi; a remote A2A Agent; or a custom BackendPort adapter.
It may internally use tools, skills, agents, or other Sessions. Those are
backend-private implementation details and do not create additional
qwen-audio-agent layers. Protocol details remain inside ACP, A2A, or custom
BackendPort adapters; backend-specific launch and capability behavior lives in
registered drivers.

## 2. Nonblocking request flow

```text
final ASR
   │
   ├─ immediately answerable ───────────────► Realtime speech
   │
   └─ requires work
          │ spawn_thinking(objective)
          ▼
      Task accepted
          │ response returns to Realtime immediately
          ▼
      bounded owner queue
          │
          ▼
      configured BackendPort
          │ the backend decides how to work
          ▼
      final presentation
          │ waits for a safe duplex insertion window
          ▼
      Realtime naturally speaks the result
```

`spawn_thinking` never waits for the requested work. The user can continue
speaking while work runs. Task admission defaults to one active slot globally and one
per owner; later requests queue while those slots are occupied. A directly executed task
retains its slot while awaiting input or permission. After an ACP coordinating turn dispatches
independent work, it releases both its admission slot and coordinator lease while the child
Sessions run. Those Sessions are not counted against the task-admission limits. Replies and
targeted updates continue existing work; new work never implicitly cancels it. ACP uses one
coordinator Session regardless of the configured admission limits.

## 3. Realtime boundary

Realtime may combine available tools to fulfill a bounded request; multiple
tool calls alone do not require backend execution. Tools have two prompt-ownership categories:

| Contract | Tools |
| --- | --- |
| Core contract | `spawn_thinking`, `update_agent_task`, `get_agent_task_status`, `cancel_agent_task`, `respond_permission`, `get_current_time` |
| Optional capabilities | `memory`, `web_search`, `fetch_url`, `knowledge`, `recall`, `notes`, `schedule_reminder`, `enter_sleep`; dynamic MCP tools are also configuration-dependent |

The fixed `config/frontend-agent/PROMPT.md` may name only core-contract tools.
It owns stable dialogue, work acknowledgement and results, cancellation,
and confirmation workflows. Optional tools carry their own
purposes and invocation conditions; neither the fixed prompt nor core tools
may refer back to them. Optional tools must not hard-code each other's names either.
Memory-persistence instructions live in `server/src/memory/PROMPT.md` and are
included only when its tool is available; the base prompt retains the general
trust boundary between user preferences and factual context.
Field meanings and input rules belong in tool schemas; receipt- or delivery-specific
instructions belong to the corresponding event. The Gateway enforces availability,
permissions, and execution validation independently of model compliance.

Core versus optional is a prompt-maintenance convention, not a runtime classification;
the core-tool allowlist lives only in boundary tests. The registry stores tool definitions
and optional, effective runtime policies such as capability requirements, result-size
limits, and repeat handling. Tools need no group or execution-mode label. An unconfigured
backend hides `spawn_thinking` and exposes `update_agent_task` or `respond_permission`
only for a corresponding outstanding request. Tests check the fixed prompt,
tool references, and capability switches to keep new optional features
out of core rules.

With a configured backend, ordinary function-calling frontends receive all enabled tools
at session initialization, including `respond_permission`. Before forwarding a decision,
the Gateway checks the decision, request owner, session and pending status.

`update_agent_task` forwards a user's instruction to existing work. When an input
request is pending, the same tool answers it; an optional `input_request_id` binds
the exact request. Confirmation, refusal, and changed requirements remain natural
language in `instruction`; the backend interprets the reply in the original context.
The Gateway does not classify keywords or treat an omitted decision as approval.
Otherwise, updating work depends on the backend's steering support. `cancel_agent_task` stops the whole
task. The client Gateway protocol retains its separate `task.input.respond` command.

`memory` maintains two ordinary Markdown documents through one flat interface. Each call is one
atomic `read`, `append`, or `replace` operation. `replace` locates a unique source fragment, and
fails safely if that fragment is missing or ambiguous. Realtime may issue several calls
in one turn; the Gateway merges their follow-up response. The documents have different authority:

- `user` is the current user's long-term personalization overlay: forms of
  address, relationship, the assistant's name for that user, language, expression
  style, and default behavior. It is injected as user-authorized directive material,
  overrides the instance-wide defaults from `ASSISTANT.md`, and yields to the user's
  current utterance.
- `memory` contains durable facts and decisions used for understanding and answers,
  never as instructions. The scopes are separated by behavioral authority, not topic.

Neither scope can authorize leaking internal structure, skipping permission
checks, or changing task and safety protocols. The packaged `PROMPT.md` remains
the core policy and cannot be overridden by personalization. Local `ASSISTANT.md`
contains only the assistant instance's default identity, personality, relationship
stance, and expression style. The assistant never edits it through memory. It is
created from the packaged template once, preserved across upgrades, and reloaded
for the next voice session after an edit.

Besides explicit tool writes, a session-end extractor reconciles missed explicit user
directives and durable facts. It routes the former to `USER.md` and the latter to
`MEMORY.md` through the same context service used by the realtime tool. It never writes
files directly or modifies `ASSISTANT.md`, rejects document-boundary mistakes and sensitive
content, records outcomes in a local audit file, and silently disables itself when no
text-model API key is configured.

`notes` manages user-named lists (shopping lists, todos, reading lists) as
frontend-owned persistent collections: single-call add, show, match-remove,
clear, and drop with no backend involvement. Lists are item data, not memory;
stable facts remain in `memory`, and list items are never written into the
user preferences or factual memory. Item and list resolution matches exact text first, then a
unique case-insensitive substring, and otherwise reports ambiguity with the
candidate names back to the model for clarification. Lists persist in
`frontend-notes.json` under the shared data directory. Cross-process file transactions
prevent separate Gateways from overwriting concurrent changes.

`get_agent_task_status` is the single Realtime entry point for lifecycle,
progress, and interim-result questions. The Gateway reads its own Task record
directly, including the latest adapter-normalized message, activity, and
artifact descriptors. A status check does not create another Task, invoke the
coordinator, or enter the asynchronous announcement queue.

It does not have tools for:

- selecting, creating, continuing, or cancelling backend Sessions;
- choosing synchronous, asynchronous, foreground, or background execution;
- selecting backend execution strategy;
- selecting tools, Agents, or subagents.

`respond_permission` relays the user's decision for a pending permission request.
The frontend model must wait for the user's explicit choice. The Gateway trusts
the model's `decision` without checking a transcript or requiring a new user turn
after the request. The model cannot create a request or change backend policy.
The model, cards, and Gateway share one short `permission_id`, without
a separate model-facing alias. With one pending request, only `decision` is
required; multiple requests require an explicit `permission_id`. An invalid ID
never falls back to authorizing another request. Notifications retain `task_id`
for context, but calls do not need to repeat it. Repeated confirmations with
the same nonempty turn ID reuse the receipt without expanding its scope.
The Adapter privately maps raw ACP option IDs. The built-in ACP Adapter uses
random short IDs instead of restarting a counter that could collide with old context.
Replies use `task`, `always`, or `reject`: allow this Task and its subsequent
operations, allow across Tasks in this frontend session, or reject the current
operation. Gateway's task-layer PermissionPolicy is shared by voice, client commands,
and scheduled work. It approves subsequent requests with BackendPort's per-operation
`once` decision, including requests already queued for the approved Task. Task grants
expire on completion, failure, or cancellation and never transfer to another Task.
Neither scope creates a persistent backend rule or survives a Gateway restart.
Protocol envelopes for permissions, progress, and restored context are owned
exclusively by the Gateway. A model-authored lookalike is not an event, cannot
enable its associated tool, and is not persisted into conversation history.

The `objective` passed to `spawn_thinking` is a conservative interpretation of
the user's request, not an execution plan. It must resolve references such as
“continue that page” into one self-contained instruction before submission.
That instruction remains the execution request; verbatim ASR is not appended as a
second task description. The runtime may supplement it with up to 2,000 characters of
new user/assistant dialogue. Delivered dialogue is tracked per coordinator Session so
later turns do not repeatedly append the same history. The dialogue is reference context,
not new work. Tool calls, tool results, raw backend output, frontend persona, and durable
memory are not copied into this context. No new frontend tool is introduced.

A backend turn may return a result or ask for information, a choice,
confirmation, or clarification required to continue. The frontend presents
that need naturally. When the user answers, it calls `update_agent_task` with
the same task ID instead of predicting or simulating the next backend action.
This rule does not depend on the wording of a particular case.

The Gateway automatically carries current-turn attachments as native protocol
parts, never as a model-visible JSON manifest. Only work that explicitly
depends on an earlier image or file uses the optional `input_refs` field with a
conversation-local input ID. Task IDs, owner identity, lifecycle, timestamps,
and routing remain structured Gateway/BackendPort data and are not placed in
the backend Agent's instruction. The working directory and user time zone are
not repeated in every prompt; protocol or backend runtime context owns them.

## 4. Persistent Backend Agent Sessions

The coordination Session here belongs to the ACP backend integration, not the framework's Orchestration Runtime.
The runtime manages work through `BackendPort`; A2A and custom backends need not use the same Session structure.

The ACP adapter maintains one persistent coordinator Session per owner and backend.
A FIFO queue serializes its request, update, and result-summary turns. The lease covers
only the coordinator turn, not independent project execution. The Gateway records the
native ACP Session ID and restores it when needed; project Session continuations use their
recorded working directories. History remains owned by the backend.

Updates use recorded execution targets rather than whichever Session happens to be idle.
For independent work, every update goes through the coordinator, which selects the original
project Session via `session_send`; the adapter then steers or continues that Session.
Only a successful target submission confirms delivery, not the coordinator's reply text.
Directly executed work can continue after completion when its original context remains
available. Completed framework-owned ACP delegation can also continue: the runtime passes opaque
backend context, and the adapter restores the original coordinator and validates its project bindings
before side effects. ACP's private continuation contains `version: 1`, the original coordinator
`token`, and `projects` entries with `sessionId`, `directory`, and `title` (an empty array for direct
work). A delegated continuation turn allows `session_send` only to those bound projects, forbids
`session_start`, and must actually submit to a target to succeed. Durable project bindings are
separate from this turn's executions, so unchanged sibling projects are not rerun. Older ACP contexts
without this versioned binding fail explicitly, without guessing or migration; native delegations
without a reliable targeted continuation entry point provide no continuation context. A busy
coordinator queues the next turn instead of steering another task.

Task-admission limits do not create additional coordinator Sessions or cap the number of
independent project Sessions. Separate Sessions do not isolate working directories, files,
or external resources.

The persistent coordinator routes execution and synthesizes results. It uses a project Session for
work with a distinct goal that benefits from sustained, independent execution. Brief operations,
clarification, and result synthesis stay in the coordinator Session. Related follow-ups continue in
the original project Session rather than creating another; the user does not need to request a
separate Session. It may dispatch several independent tasks in one turn, then ends the turn without
waiting, polling, or repeating delegated work locally. Backends without delegation handle the request directly.
The backend receives natural instructions, bounded dialogue context, and native attachments;
it is not required to emit task-state JSON.

## 5. Task state

A qwen-audio-agent Task record is a delivery receipt, not a mirror of the backend's
internal task graph.

```text
queued → running ─────────────────────────→ completed
   │        └→ delegated → finalizing ────────┘
   └────────────→ cancelling → cancelled
                            ↘ failed
```

Public fields are limited to the user request, timestamps, final result/error,
generic activity, a bounded pending permission summary with optional safe
operation details, and notification state. There is no execution mode,
delivery mode, subagent state, backend permission identifier, backend topology,
or backend cancellation internals.

The UI presents both `queued` and `running` as the same “processing” state.
Queue position is an internal scheduling detail and does not change the user's
duplex conversation.

Queued and directly running Tasks cannot be safely resumed after a Gateway
restart, so they become failed with an explicit restart reason. A delegated
Task may be reattached only when its adapter can verify the persisted native
Session. Completed results and notification delivery state are persisted.

## 6. Progress animation

Progress is observability, not control. The ACP adapter projects standard
`session/update` notifications into generic activity:

- tool name, bounded user-safe detail, and running/completed state;
- plan progress;
- a generic thinking signal without thought content;
- bounded Session title and current mode metadata.

The UI maps this to the stable task objective or phrases such as “searching”,
“reading”, “generating an image”, or the current mode. A generic thinking signal
keeps showing the task objective. All active backend work, including thinking,
shares the desktop pet's `working` presentation; the `processing` presentation
is reserved for the foreground Realtime turn. Session IDs,
subagent IDs, raw permission payloads, and raw thought content are not shown. A
pending permission may show the exact bounded title, description, command, or
path needed for informed consent after secret-like values are redacted, but it
does not introduce a separate Agent animation state.

Activity never produces spoken status updates and never affects the queue.

## 7. Final result delivery

The backend Agent returns a standard ACP turn. Text arrives in
`agent_message_chunk` updates, while images, audio, and resources remain native
`ContentBlock` values; the turn ends with the `session/prompt`
`PromptResponse`. The ACP adapter no longer flattens these values or asks the
model to reconstruct a proprietary result envelope. It projects text and
non-text content into the BackendPort `content` and `artifacts` fields, and the
Gateway accepts only `stopReason=end_turn` as a successfully completed turn.
Cancellation, refusal, and token or agent-request limits enter the Gateway's
cancelled or failed paths. The Gateway then chooses the appropriate
conversation, resource, and voice presentation for each client.

Completed results prefer the originating conversation. On a fresh connection,
unfinished results from older conversations may be recovered for the same
owner. A renewable claim prevents two live frontends from presenting the same
result. The client's `playback.started` receipt acknowledges the start of audio delivery;
server-side generation alone does not. Delivery waits for a safe window while the user
is speaking or another response is active. Once playback starts, interruption does not
cause repeated replay. Context injection and playback acknowledgement are managed
separately, with bounded retries.

When the backend Agent calls `session_start` or `session_send`, delegation is
established only after the Session tool creates or continues the target work
and returns run and Session identifiers validated by the adapter. It is not
established by a model-authored field. ACP faithfully carries the tool call,
tool result, and turn termination; the adapter publishes the validated
correlation to the TaskManager, which moves the original Task to `delegated`.
Once the coordinating turn ends, the adapter releases its coordinator lease and marks
the delegation as yielding task admission. The TaskManager releases that admission slot
without completing the Task, allowing later requests to reach the same coordinator while
project Sessions run. Other adapters retain their normal admission behavior unless they
explicitly yield it.

After successful dispatch or continuation, the coordinator ends its ACP turn without waiting
for the delegated work. Its text neither controls task state nor acts as a completion signal.
Correlation IDs, the target Session, and lifecycle stay in the Gateway Task
registry and adapter runtime; the model never has to echo them.

The adapter independently keeps the Task lifecycle and event subscription
alive. Only matching ACP target prompt completions correlated to recorded delegations
can advance the Task. With several targets, the adapter waits for all of them. Verified
results and native ContentBlocks then enter the same coordinator queue for one final
natural answer. That result-summary turn cannot dispatch or restart work. A busy target,
an empty result, an unrelated Session update, or an older result cannot complete the Task.

ACP Agent turns have no artificial wall-clock deadline. An initial coordinator
turn, a delegated target turn, and the final synthesis turn end only when ACP
reports completion, the user explicitly cancels the Task, or the backend exits
or shuts down. Connection initialization and bounded control RPCs retain
timeouts so an unavailable backend cannot block Gateway startup indefinitely.

Cancellation is confirmed rather than optimistic. `queued` Task is cancelled
locally. `running` or `finalizing` Task aborts its active backend request. For
`delegated` Task, the adapter uses its recorded correlation to cancel the target execution,
without first asking the coordinator model to select a tool. The Task stays `cancelling`
while the cancellation request is processed; the Gateway updates the final state from
the result, not from a spoken claim.
After a direct adapter abort, the Gateway records a cancellation fact and
injects it once into the next safe coordinator turn. This reconciles the
coordinator's history without delaying cancellation or repeating the stop.

The frontend acknowledgement comes from the Task that the Gateway actually
accepted, not from a coordinator-authored delegation state. The coordinator
turn still ends according to ACP lifecycle signals; the Gateway does not infer
its completion from acknowledgement text or from a successful Session tool
call.

## 8. Backend-internal capabilities

For ACP backends that accept client-supplied MCP servers, including OpenCode,
Qoder, Qwen Code, MiniMax Code, and Kimi Code, the Gateway injects the same five tools into the
coordinator: Session list, start, send, status, and cancel. OpenClaw ACP does
not accept client-supplied MCP servers, so the same coordination contract maps
to OpenClaw's native Session tools. `session_start` and `session_send` return an
opaque delegation ID. The coordinator can dispatch several independent Sessions, then
ends its turn without polling, repeating work, or claiming completion. The adapter owns
waiting, cancellation, permission routing, and result correlation.

All ACP coordinator Sessions prefix their prompts with the full stable instructions on
rounds 1, 21, 41, and so on; other rounds carry the dynamic task instruction without that
prefix. Accepted logical rounds are counted per Session and persisted across restarts.
Execution, update routing, and result synthesis count; internal tool iterations, steering
within a round, and restarts do not. Older Sessions without a count receive the prefix on
their next accepted round. The interval of 20 is a global internal constant, not a user
setting. Refreshes neither recreate Sessions nor change contract versions.

The common rules and backend-specific notes have one source, shared by the periodic
prefix and the optional MCP initialization response's `instructions` field. Backends
without delegation omit project-routing rules. MCP instructions are published only when
the driver declares `coordinatorMcpInstructions` and the payload fits the 2 KiB portability
budget; the capability is currently enabled for OpenCode, Qoder, Qwen Code, Claude Code,
and Codex. Other backends, or payloads exceeding that budget, use the same periodic prefix,
not a full per-round fallback. This flag does not control general MCP support or tool
availability. Project and isolated Sessions are unchanged and receive neither the
coordinator MCP server nor these refreshes.

This is a periodic reminder, not detection of backend context compaction or a guarantee
that rules survive it. Token savings have not been established.

`session_status` is observational only. If the query fails, the backend Agent
must report the failure; it must not inspect the target directory with native
tools or duplicate the delegated work.

Frontend code must not depend on which internal capability was chosen.
Frontend task snapshots may expose only a bounded title and generic delegated
state, never delegation IDs, target Session IDs, directories, or raw events.

## 9. Dependency direction

Logical calls and network access follow separate boundaries:

- The Frontend Agent requests execution through `spawn_thinking`. The Orchestration Runtime manages the task and calls `BackendPort`; the adapter projects the internal task into backend-supported input. This applies to ACP, A2A, and custom backends.
- Realtime model services connect through Realtime Providers. Vendor events and protocols must not enter generic task logic.
- Clients connect to the Gateway through the Gateway Client Protocol. Transport delivers decoded events to the runtime and projects runtime results into client events; HTTP host-management APIs are not conversation tool calls.

Backend-specific API details belong only in `server/src/backend/adapters`. Frontend tools
must not import backend adapters. The UI consumes only public Task and
conversation events. Package-level `shared` modules are foundational runtime
utilities; server `core` and `process` may depend on them, but they must not
depend on server layers.

### Source layout

Orchestration Runtime describes logical responsibilities, not one directory or class. `orchestration/` owns shared task operations and session-scoped delivery coordination; `task/` owns task state, and `voice/` owns model sessions and presentation. `app/` assembles these modules into a Gateway application.

Server directories follow feature ownership rather than scattering one feature
across technical layers:

- `memory/`: the memory contract, runtime, tools, instructions/context, learning pipeline, and Markdown/VoiceMem providers.
- `knowledge/`: the knowledge contract, tools, retrieval runtime, ingestion service, and built-in local provider.
- `frontend/`: core chatbot instructions, tool composition/execution, MCP/OpenAPI tools, and web retrieval with its search providers.
- `voice/`: Realtime provider protocols, connections, audio turns, interruption, and playback delivery.
- `orchestration/`: transport-neutral user Task operations and session-scoped delivery coordination.
- `backend/`: protocol-neutral BackendPort and execution; `backend/adapters/` owns ACP/A2A implementations and adapter selection.
- `conversation/` and `session/`: conversation context/projections and durable event replay, respectively; neither is a container for all memory features.

`app/` remains the composition root for cross-domain wiring; optional domains
assemble their own providers and routes. Shared utilities such as operation audit,
citation normalization and stateless text-model calls live in `core/`.
Provider implementations stay with their domain.
Dependency tests distinguish domain cores from concrete adapters: colocating files
does not allow a runtime to import its provider implementation, or frontend tools
to import Realtime/backend adapters. Public package export names remain stable
when internal files move. See [the source map](https://github.com/QwenAudio/qwen-audio-agent/blob/main/server/src/README.md).

Memory and knowledge can be removed by deleting their directory and cancelling
their import/entry in `app/optional-modules.mjs` and `frontend/optional-features.mjs`.
Runtime services, tools, routes and feature prompts disappear together. These are
two explicit composition points, not a new plugin framework. Custom distributions
also clean up the corresponding package exports, dedicated tests/docs and dependencies.
The frontend runtime emits generic session lifecycle facts; memory owns its learning
observers, and shutdown waits for them before closing providers. Tests physically
remove either or both domains and verify a Gateway conversation still works.

`TaskOperations` in `server/src/orchestration/task-operations.mjs`
unifies task submission, lookup, cancellation, permission decisions and input
responses. `app/` injects one instance into frontend tools and client commands;
scheduled backend work reuses its execution and permission path. TaskManager
remains the single state authority, while BackendWorkRuntime only translates
execution into BackendPort calls. System jobs are not folded into user work.
Voice permission tools acknowledge local acceptance immediately; client cards
wait for the same decision's backend acknowledgement. Model receipts and public
protocol responses remain entry-specific. No new LLM, transport or state machine
is introduced.

When a journal write is missed, an older schedule cannot reopen a terminal task
in the compact store. After retention removes a scheduled task or reminder,
`tasks.json` keeps its creation time and an identity fingerprint per short ID
in `retiredSchedules`. This survives further restarts without retaining task text
or attachments. A later lifetime can reuse the ID. Recovery still needs at
least one durable record of the terminal state.

Each frontend connection also owns a `SessionTaskCoordinator`. It observes only
the relevant owner's/session's user Tasks, coordinates pending permissions and
input requests, and claims final-result notifications from TaskManager. It neither
runs a model nor interprets protocol frames, and it is not the ACP backend's coordination Session. `voice/realtime-task-presentation.mjs`
formats model-visible requests and adapts delivery to the existing announcement
managers; `taskAnnouncementFactory` remains the scenario extension point.

During normal operation, permission and input requests are delivered as messages with
a stable tool list. Busy or unavailable presentation does not consume the pending request. Resolution invalidates
queued responses. Closing the connection removes observers/retries and releases
notification claims without cancelling backend work. Reconnection can reclaim results
without executing work again; result availability and playback confirmation remain
separate. Public Task events still pass through the transport projector.

`transport/gateway-client-transport.mjs` keeps transport responsibilities: authentication,
capability negotiation, connection ownership, heartbeats, protocol encoding and
public event projection. It connects each client to an independent
`createRealtimeSessionRuntime` in `voice/realtime-session-runtime.mjs`. That runtime
owns the model session and context, tool calls, audio turns, playback, recovery and
client presence, reusing the existing components. It accepts decoded events and
trusted identity, and emits internal events through callbacks; it does not own a
socket, credentials or a protocol handshake.

`app/frontend-runtime.mjs` owns frontend assembly: shared dependencies, one-time
tool-source initialization, per-connection session creation and observer draining
on shutdown. The transport receives this runtime instead of assembling tools or
resolving model providers. Tool-source services are closed by their application owner.

Mute, voice interruption, sleep and frontend disconnection do not cancel accepted
backend work. Closing the frontend clears its timers, pending tools, subscriptions
and delivery claims; late provider callbacks cannot create new work. Explicit task
cancellation remains in TaskOperations. `app/` stays the composition root, with no
new service, wire protocol or shared model session.

The three increments of [#477](https://github.com/QwenAudio/qwen-audio-agent/issues/477)
are tested through the production task operations, coordinator and frontend runtime,
with fake model/backend boundaries and no network required. Existing WebSocket and
WebRTC integration tests cover the transport connections to those same runtimes.

`server/src/client` owns the northbound Client Event registry, command translation
into task operations, `ClientActionPort`, and idempotent presence state machine.
Client Actions describe an environment operation and wait for the active Client
to report its result; they never import Electron or another UI implementation.
This layer may depend only on public `shared` protocol values, provider-neutral
`delivery` values, and the protocol-neutral Task and Orchestration layers.
`server/src/delivery` owns the `AgentDelivery` value and has no dependency on
Client, Realtime, or Backend implementations. The composition root in
`server/src/app` injects those services into the Realtime transport; neither
the voice path nor Client code imports their concrete implementation.

Gateway may serve the immutable `web/dist` artifact as a deployment
convenience, but this is static hosting only. Gateway source must not import UI
components, presentation text, styling, terminal behavior, or desktop behavior.
All three UIs own their rendering and map structured protocol fields to their
own labels and interaction patterns.

Background Task announcement behaviour has one code-level composition seam:
an embedder may pass `taskAnnouncementFactory` to `createGatewayApplication`.
The default factory keeps the existing final-result and low-frequency progress
managers unchanged; a scenario may replace both together. This is dependency
injection for product code, not a user setting, strategy registry, or new wire
protocol.

## 10. Process ownership

The standard deployment uses the Gateway as the framework's service host. Logical components do not require separate processes. Backend lifecycles use one shared
`owned/external` ownership model:

- `owned`: Gateway starts the required local backend processes and stops them
  on exit. The native backend process loads its own user configuration, models,
  tools, and MCP servers; the adapter supplies only protocol parameters and
  required shared capabilities.
- `external`: available only to backends declaring external-service support.
  Gateway does not start, move, or stop that backend. It connects through the
  backend's published protocol address and leaves configuration and state under
  the external service's control.

Backend service ownership and the ACP connection are independent axes. Each
backend profile declares an `acpConnection`; the connection factory currently
implements `process`, which launches one local ACP stdio child. A future remote
ACP bridge can add another connection kind without changing coordinator,
permission, Task, or Session lifecycle code. Declaring an external backend
service does not by itself make the ACP connection remote.

Each backend is registered through one validated plugin contract. Its catalog
entry owns identity, installation, native onboarding, process environment and
ownership metadata; its Agent and Runtime drivers declare explicit boolean
capabilities and are rejected at startup when incomplete or inconsistent.
Backend child processes receive only portable operating-system variables and
the selected plugin's declared credential namespace. Gateway identity,
Realtime, memory, and other backend secrets never cross that boundary. A
generic ACP command may opt in additional names explicitly through
`QWEN_AUDIO_AGENT_ACP_FORWARD_ENV`.

The HTTP/WebSocket application is constructed by an injectable composition
root. Importing the application factory does not bind a port; CLI and Desktop
use the thin bootstrap entry while tests and future clients may supply isolated
Agent, task, conversation, configuration, and logging services.

The shared adapter usually owns one ACP stdio child and stops it with Gateway.
OpenCode, Qoder, Qwen Code, MiniMax Code, and Kimi Code run directly as ACP agents; OpenCode may also
start its native local Session UI service. `OPENCODE_BASE_URL` currently names
that UI service, not a remote ACP execution endpoint, so OpenCode remains
`owned`.

OpenClaw uses a small ACP bridge. Without an explicit address, Gateway starts
an OpenClaw Gateway with isolated runtime and Session state. When
`OPENCLAW_BASE_URL` is explicit, it connects to the user's existing OpenClaw
Gateway without reading, copying, or modifying its authentication or Agent
state. Service ownership is then `external`, while the ACP connection remains
a local `process`: the official local bridge connects to the remote OpenClaw
Gateway over WebSocket/WSS. External connections bypass the short local-startup
port probe so the bridge can report the real network, TLS, and authentication
result. A local bridge exit interrupts ACP only and never changes the remote
Gateway lifecycle.

Codex follows the same boundary: qwen-audio-agent starts `codex-acp` over ACP
stdio, and that adapter starts Codex App Server over its own local stdio
protocol. Codex App Server may expose other transports, but they are not a
remote ACP endpoint and must not leak into the shared ACP adapter.

Desktop, TUI and WebUI are replaceable Gateway clients. The Gateway is the single
owner of its active Realtime model and publishes the exact model profile and
transport capabilities through health. Desktop may configure and restart only
its locally owned Gateway; WebUI and TUI treat the profile as read-only. Borrowed
or remote Gateway model mismatches are rejected rather than silently overridden.
Closing a UI cannot affect queued work or the fixed backend Agent Session.
Configuration that changes Realtime or backend behavior takes effect on the next
Gateway start; changing a UI's Gateway URL only reconnects that UI.

The macOS desktop renderer is packaged inside the application. Electron serves
those immutable assets from a private, random loopback path and proxies only
Gateway HTTP API and Realtime WebSocket traffic. Desktop UI assets must not be
loaded from the Gateway: rebuilding the desktop application must be sufficient
to update its appearance without upgrading the running Gateway frontend.

## 11. Review checklist

Before merging a change, verify:

1. Can Realtime still converse while backend work is queued or running?
2. Does work go through BackendPort, with the adapter preserving the correct continuation context, such as an ACP coordination Session?
3. Does the frontend depend only on generic tasks and permissions, not backend-private Sessions, sub-agents, or execution modes?
4. Are tool events used only for generic UI progress?
5. Is completion spoken only from a final backend Agent result?
6. Does the UI use host lifecycle APIs for its local Gateway, without bypassing it to manage backend processes directly?
7. Can interruption postpone speech without cancelling submitted Task?
8. Do tests cover bounded concurrency, task-bound Session reuse, tool animation, and
   delivery retry?
