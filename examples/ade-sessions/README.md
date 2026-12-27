# Follow up on existing ADE sessions by voice

English | [中文](README_ZH.md)

This optional example lets qwen-audio-agent check on work in Orca, T3 Code and OpenHands
through [frontend MCP](../../docs/reference/frontend-mcp.md). It runs on the Gateway host
and lets you follow up on an existing session while switching between projects.

## Core capabilities

- “Which project is still working on the login bug?” Filter by title or workspace and see each session's source, state and write access.
- “Read the latest reply from the mobile one.” Get its state and up to 2,000 UTF-16 code units of the latest available assistant reply. It may be from a previous turn.
- “Tell it to reproduce the issue first and leave the database alone.” The default is read-only. Only explicitly enabled targets can receive follow-ups or corrections.

## Architecture and boundaries

The Gateway launches [server.mjs](server.mjs) over stdio. The frontend model interprets
references and asks for clarification. [sessions.mjs](sessions.mjs) checks the target
and reports delivery. Each ADE manages its own tasks, permissions and runtime.

| Service | Public interface | Sending |
| --- | --- | --- |
| [Orca](https://orca.dev/docs/cli/reference) | Local `orca agent` CLI | Regular messages or an explicit `--now` request for Chat. Terminals are read-only. |
| [T3 Code](https://github.com/pingdotgg/t3code/blob/main/docs/user/outside-agents.md) | `t3_thread_*` via [mcp-remote](https://github.com/punkpeye/mcp-remote) | Queue or request an in-turn correction, subject to T3 permissions. |
| [OpenHands](https://github.com/OpenHands/software-agent-sdk/tree/v1.73.1/openhands-agent-server) | V1 Agent Server `/api/conversations` | Post a user event with `run: true`. In-turn interruption is not guaranteed. |

Stopping the Gateway closes the example and its T3 bridge. Independently launched ADEs and submitted work keep running.

## Quick start

Run the commands from the source checkout root with the Node.js version in
[.nvmrc](../../.nvmrc) or another [supported version](../../package.json), npm 10+
and a Unix shell. Start Orca locally, make its CLI available on PATH and pick a session
you can share. For other ADEs, substitute the options in the next section.

```bash
npm ci
npm run build
node cli/bin/qwenaudio.mjs config
node examples/ade-sessions/server.mjs --orca --list-targets
```

The last command displays targets and metadata locally. Follow the
[quick start](../../docs/getting-started/quickstart.md) to configure a tool-capable
[voice frontend](../../docs/configuration/frontend.md) in the file shown by `config`.
The default Qwen Audio 3.1 Realtime requires a valid `QWEN_AUDIO_REALTIME_API_KEY`.
Provider charges may apply.

In terminal one, generate a separate read-only configuration and start the Gateway.
If you already use frontend MCP, merge `servers.ade` into your file and point to the merged
path. These commands overwrite example JSON files with the same names.

```bash
mkdir -p runtime
node examples/ade-sessions/server.mjs --orca --print-config > runtime/ade.json
export QWEN_AUDIO_FRONTEND_MCP_CONFIG="$PWD/runtime/ade.json"
AGENT_PROTOCOL=none npm start
```

Open the client in terminal two.

```bash
node cli/bin/qwenaudio.mjs webui
```

Connect, allow microphone access and turn on recording. Say “Use the ADE tools to list
recent Orca sessions.” Expect a summary matching the local list or an empty list.
Close the page and press Ctrl+C in the running terminals to exit.

## Configuration and data

Enable only the services you need. Set variables manually using the [environment example](.env.example).
The file is not loaded automatically. `--orca-bin` takes an absolute CLI path. The default is
`orca` on macOS and `orca-ide` on Linux. T3 and OpenHands require HTTPS or loopback HTTP.
Embedded credentials, queries and fragments are rejected.

**T3 Code** requires a running T3 Server. Install the optional bridge under the same user as the Gateway.

```bash
npm install --prefix "$PWD/runtime/bridge" --no-save mcp-remote@0.20.0
t3 mcp url
```

Set `T3_MCP_URL` to the MCP URL in the output and complete browser authorization in advance.
Start with read access. To send, the grant must cover the target thread's permission level.
Without `--t3-bridge` the example looks for `mcp-remote` on PATH.

```bash
"$PWD/runtime/bridge/node_modules/.bin/mcp-remote-client" "$T3_MCP_URL" --transport http-only
```

**OpenHands** requires your V1 Agent Server base URL. Replace the sample port as appropriate.
With `--openhands-auth`, set `OPENHANDS_SESSION_API_KEY` in the launching environment.
The key is sent as `X-Session-API-Key`. Only the variable reference appears in the generated
JSON. Omit the flag for a server without authentication.

To enable all three, stop the previous Gateway first. Process environment variables take
precedence over configuration files. See the [configuration overview](../../docs/configuration.md).

```bash
node examples/ade-sessions/server.mjs --orca \
  --t3 "$T3_MCP_URL" --t3-bridge "$PWD/runtime/bridge/node_modules/.bin/mcp-remote" \
  --openhands http://127.0.0.1:8000 --openhands-auth --print-config > runtime/ade-all.json
export QWEN_AUDIO_FRONTEND_MCP_CONFIG="$PWD/runtime/ade-all.json"
AGENT_PROTOCOL=none npm start
```

**Enabling sends.** Run the same provider options with `--list-targets` in place of
`--print-config` and no output redirection. This shows up to 12 sessions per service.
Use `--cursor` with one service to continue. Set `TARGET` to the exact `target` from a
listing, for example a Chat from Orca. Stop the previous Gateway and run the following.

```bash
node examples/ade-sessions/server.mjs --orca --allow-send "$TARGET" --print-config > runtime/ade-write.json
export QWEN_AUDIO_FRONTEND_MCP_CONFIG="$PWD/runtime/ade-write.json"
AGENT_PROTOCOL=none npm start
```

Repeat `--allow-send` for each exact target. Wildcards are rejected.
**Use only on a trusted single-user Gateway.** This is prior authorization without an
additional confirmation dialog. Plain text may trigger code execution or other actions.
The tool descriptions ask the model to clarify ambiguity and send only on explicit
requests. These prompts cannot enforce access control.

- `mcp__ade__list_sessions` defaults to five per service. `limit` accepts 1–12. `query` filters the current page only. Continue with `ade` and the previous `nextCursor` as `cursor`. `truncated` indicates an incomplete upstream list. Long previews may be shortened. For `page_too_large`, request one service and reduce `limit`.
- `mcp__ade__read_session` requires a target listed by this process, which remembers up to 256 targets. Writable sessions return a single-use ticket valid for two minutes.
- `mcp__ade__send_message` requires the same target, the latest ticket and nonblank text up to 4,000 UTF-16 code units. Slash commands and NUL are rejected. The server rechecks identity and write access before sending. Only Orca Chat and T3 support `steer: true`.

Titles, workspaces, IDs, reply excerpts and receipts may reach the frontend model and
Gateway history. Only connect services whose data you can share. Orca message text appears
in local process arguments. Routing state and tickets expire on exit. Protect the JSON files,
which contain paths and permitted IDs. The T3 bridge caches credentials in `~/.mcp-auth` by
default. After disabling the integration, revoke the relevant grants and remove dedicated
credentials and example configurations. Local cleanup cannot erase provider history or
undo messages.

## Validation and limitations

```bash
node --test test/ade-sessions.test.mjs
```

Expect zero failures. The tests use simulated CLI, MCP and HTTP services with the actual
Qwen frontend MCP client. They cover ambiguous titles, expired tickets, permission denials,
duplicate submission and disconnections without a model key.

The following checks used isolated sessions on Apple Silicon macOS with Node.js 26.13.1.

- Orca 1.4.291 and GPT Realtime 2.1 received three synthesized Mandarin requests through
  the Qwen Gateway. The first checked progress on the blue project, the second sent a
  correction to “that session” and the third only checked the orange project. Orca history
  showed one follow-up in blue and none in orange. The coding agent was a local test double.
- T3 Code 0.1.18 handled reads, sends and permission denials with a temporary grant.
  Browser sign-in was not tested.
- OpenHands Agent Server 1.73.1 handled reads and sends with a local mock model.

An ambiguous progress question may lead the model to check the voice assistant's own jobs.
Include the project and session name, and name the ADE if needed. The voice check covers
one scenario. It does not cover a live microphone, DashScope or task completion.

`queued`, `submitted`, `started` and `accepted` report submission only. `steered` with
`read: false` does not confirm the agent read the correction. OpenHands `stored` means
the event was saved but no run slot was available. `rejected` indicates a definite refusal.
Check the ADE after `unknown` or a timeout. Never retry automatically. The example does
not create, cancel or subscribe to tasks or expose approval tools.

## Replacement and extension

Regenerate the configuration and restart after changing provider options. To add a service,
implement `list`, `read` and `send` as in [orca.mjs](orca.mjs), [t3.mjs](t3.mjs) or
[openhands.mjs](openhands.mjs), register it in [server.mjs](server.mjs) and add tests.
To restore the previous setup, remove `servers.ade` or restore the previous
`QWEN_AUDIO_FRONTEND_MCP_CONFIG` and restart the Gateway.

## Authors and acknowledgements

[duroey](https://github.com/duroey) defined the interaction and integration scope.
Codex assisted with implementation and validation.

Thanks to [qwen-audio-agent](https://github.com/QwenAudio/qwen-audio-agent),
the [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)
and the projects in the table above for their public interfaces and tools.
