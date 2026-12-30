# Skydive Agent

Skydive accepts text instructions and uses two visual model sessions. One selects desktop actions. The other checks progress, suggests corrections and verifies the result. The host owns input routing, credentials, consent and presentation.

## Run without a voice frontend

Use Node.js 22 or newer. The core and tests only need Node built-ins. From this directory run `npm test`, or paste this example into a shell. It uses a simulated desktop and a scripted decision sequence. It never captures your display or contacts a model.

```sh
node --input-type=module <<'JS'
import { SkydiveAgent } from './src/index.mjs'

let clicked = false
const agent = new SkydiveAgent({
  host: {
    async call(action) {
      if (action.op === 'frame') return { width: 100, height: 100, data: 'fake', time: Date.now() }
      if (action.op === 'click') clicked = true
    },
  },
  async infer({ periodic, role }) {
    if (periodic) return { op: 'progress' }
    if (role === 'slow') return { op: 'report', outcome: 'completed', text: 'Clicked once' }
    return clicked ? { op: 'check' } : { op: 'click', x: 50, y: 50 }
  },
  publish: state => console.log(state.phase, state.text ?? ''),
  onError: error => console.error(error),
})
try {
  await agent.submit('Click the center', { turnId: 'example' })
} finally {
  await agent.close()
}
JS
```

## Host interface

- `submit(text, { turnId } = {})` starts a run and returns its completion promise. During a run it steers that run and returns `undefined`. Supplying the same ID and text twice never creates a second run within the recent 128 IDs of this agent.
- `steer(text, { turnId } = {})` returns whether the agent accepted an update. It can supersede an in-flight prediction or wait. Dispatched desktop operations finish once. A correction to a completed turn cannot start new work.
- `running` indicates whether an active instruction can be steered. Await `cancel(reason)` to stop pending work or `close(reason)` to stop and dispose of the host. Already delivered input cannot be undone.
- The required `onError(error)` handler receives failures. Use `publish(state)` for progress, requests for user input and terminal status. The host can inject an `active()` predicate to guard the session.
- The desktop adapter supplies `host.call(action)` returning a promise and optionally `host.close()`. It handles `start`, `frame`, `stop`, `release_inputs` and the operations in [agent.mjs](src/agent.mjs). A frame contains `width`, `height`, cursor coordinates `x` and `y`, timestamp `time`, and base64 JPEG `data`. Drawing operations require a `rendered: true` receipt.
- If the host includes a `viewRevision` on a frame, the agent echoes it on desktop actions based on that frame. The macOS adapter rejects stale actions when a capture detects a change in the primary display, its logical size or the screenshot dimensions. Routine captures with the same mapping keep the revision.
- Inject `infer` directly or call `createComputerModel({ base, key, fastModel, slowModel })` with an HTTPS Chat Completions base URL. This client sends recent screenshots, instructions and action history to that service. Keep unrelated private content off the captured screen. The model must support images and `enable_thinking`.
- Pass a `ComputerConversation({ fastFrames, slowFrames })` instance as `conversation` to retain context across agent replacements. Defaults are five and ten recent images respectively. Full text stays in memory. A `DesktopConversationStore` can select or reset the conversation by owner and session.

## Optional macOS desktop adapter

Build the input addon with `npm run build:native` on macOS with Xcode command-line tools and Node headers. Set `NODE_INCLUDE_DIR` if necessary. The output is `dist/pixel-input.node`.

The separate `@qwen-audio-agent/skydive/desktop` export provides `nativeInputAvailable()` and `pixelHost()`. The Electron host supplies its screen, capture, system preferences, tray, shortcut and lifecycle APIs and bridges requests to `pixelHost.handle`. Screen recording and input permissions are required for real operations. The adapter captures the primary display and posts global input. Press Command+Shift+Esc during execution to stop it.

The packaged macOS desktop app builds a universal addon at `Resources/runtime/native/pixel-input.node`. The Qwen Audio Agent main process injects the native function into `createHostInput` and passes that input adapter to `pixelHost`. The application that asks for input access also posts the events. Development launches keep the separate Electron helper. Neither path requests access just by opening the backend picker.
