# Even Realities G2 ↔ Hermes Bridge — Wire Protocol

Version: 1.0  
Transport: WebSocket (text frames = JSON, binary frames = raw PCM — see below)  
Discriminator field: `t` (string, required on every frame)

---

## Client → Server (glasses app sends)

| `t`               | Fields                              | Description |
|-------------------|-------------------------------------|-------------|
| `hello`           | `token: string`, `device: string`, `caps?: {prompts?: boolean, live?: boolean, background?: boolean}` | First frame after connect. Authenticates the client and identifies the device model. `caps.prompts` says this app draws approval / question cards; `caps.live` that it shows turns started on another surface (`turn.start` with `from`); `caps.background` that it shows the `background` frame; `caps.heartbeat` that it sets its silence limit from `hello.ok` `heartbeat`, so the bridge may ping rarely. |
| `sessions.list`   | _(none)_                            | Request the full session list. |
| `sessions.switch` | `id: string`                        | Activate an existing session by ID. |
| `sessions.new`    | `title?: string`, `project?: string` | Create a new session, optionally with a title. `project` (bridge `caps.projects`) starts it in that project's folder. |
| `text`            | `text: string`, `mode?: "queue" \| "now"` | Send a user text message to the active session. With `mode` (bridge `caps.queue`) the bridge decides when it runs: `queue` waits for the running turn to end, `now` stops it and runs next (ahead of the queue; with bridge `caps.gateway` it redirects the running turn, ahead of Desktop's queue too). Sent while idle, either mode runs at once and the bridge answers `turn.start`. Without `mode`, Hermes's `busy_input_mode` applies. |
| `stop`            | _(none)_                            | Interrupt the active assistant turn. |
| `queue.now`       | _(none)_                            | Send the most recently queued message now (bridge `caps.queueNow`): it moves to the head of the queue, the running turn stops at its next check and it goes next, ahead of anything still queued. A no-op when nothing is waiting. |
| `audio.start`     | _(none)_                            | Begin streaming PCM audio (see Binary Frames below). |
| `audio.stop`      | _(none)_                            | End PCM audio stream. |
| `models.list`     | _(none)_                            | Ask for the model choices (only when `hello.ok` `caps.models` is true). |
| `model.set`       | `provider: string`, `model: string` | Switch the glasses' chats to this model (Hermes `/model … --session`). |
| `profiles.list`   | _(none)_                            | Ask for the Hermes profiles (only when `hello.ok` `caps.profiles` is true). |
| `profile.set`     | `name: string`, `chat?: boolean`    | Switch to that profile; new chats stay there until another is picked. With `chat: false` no chat is started: the bridge answers with that profile's `sessions`, then `profile`. Without it, a new chat starts there (older apps). |
| `prompt.reply`    | `id: string`, `choice?: string`, `text?: string` | Answer a `prompt` card (bridge `caps.prompts`): exactly one of `choice` (a row id the card offered, or `"skip"`) or `text` (a spoken answer to a question). |

---

## Server → Client (bridge sends to glasses)

| `t`          | Fields                                                          | Description |
|--------------|-----------------------------------------------------------------|-------------|
| `hello.ok`   | `caps: Record<string, unknown>`, `active: string \| null`, `busy?: boolean`, `queued?: string[]`, `heartbeat?: number` | Handshake acknowledgement. `heartbeat` is the seconds between the bridge's `ping` frames; the app calls the socket dead after twice that plus 15 s of silence (45 s when a bridge doesn't say). `caps.queue` means `text` accepts `mode`; `caps.queueNow` means `queue.now` sends the most recently queued message now; `queued` is the bridge's current queue. `caps` lists server capabilities; `active` is the currently active session ID (or null); `busy` is true when a turn is still running (a reconnect mid-reply). After a reconnect inside a chat the app sends `sessions.switch` for that chat to reload what it missed. |
| `sessions`   | `items: SessionItem[]`, `active: string \| null`, `projects?: {id, name, count}[]` | Full session list. `active` is the currently active session ID. With bridge `caps.gateway` an item may be `readonly` (an old glasses chat): the app shows it but doesn't record into it. With `caps.projects`, `projects` lists Hermes's projects (most recently used first) and an item's optional `project` says which one it belongs to. |
| `active`     | `id: string`                                                    | Notifies the client which session is now active (after switch or new). |
| `transcript` | `text: string`                                                  | A transcription chunk of user speech. |
| `assistant`  | `text: string`                                                  | Full assistant text snapshot for the current message segment. The client replaces the current assistant segment when this arrives. |
| `assistant.delta` | `text: string`                                             | Append-only assistant text chunk. This is the normal bridge streaming path. |
| `tool.start` | `name: string`, `label?: string`, `emoji?: string`              | A tool invocation has started. `label` and `emoji` are optional and omitted from the frame when empty. |
| `tool.end`   | `name: string`, `ok: boolean`                                   | A tool invocation completed. `ok=false` indicates failure. |
| `turn.done`  | _(none)_                                                        | The assistant turn is complete; no further `assistant` or `tool.*` frames will arrive for this turn. With messages queued, the bridge sends `turn.start` for the next one instead, and `turn.done` only when the queue is empty. |
| `queue`      | `items: string[]`                                              | The messages waiting behind the running turn, in run order. Sent whenever it changes (including `[]` when a chat switch drops it). |
| `background` | `n: number`                                                     | Bridge `caps.background`, app `caps.background`. Subagents and background processes Hermes still runs for the open chat. Hermes can end a turn right after starting them, so a chat whose turn is over may not be idle: while `n > 0` and no turn runs the status bar says `working in background…` (not `ready`), and a turn that ended on a tool is not shown as `(stopped)`. Sent before the `turn.done` that ends a turn, when the count changes, and after `history` when a chat is opened; a reconnect or another chat resets it to 0 until the bridge says again. |
| `turn.start` | `text: string`, `from?: string`                                | A message sent with a `mode` is now running as a turn: the app adds it to the thread. With `from` (bridge `caps.live`, app `caps.live`) a turn started elsewhere (`desktop`, or `hermes` for an automation with empty `text`): shown as `> (desktop) …`, then streamed and ended with `turn.done` like the glasses' own. |
| `models`     | `current: {model, provider}`, `providers: {slug, name, current, models[], total}[]`, `note?: string` | Model choices, current provider first (at most 19 providers × 100 models; the app pages long model lists). Empty `providers` with `note` when Hermes had no list. |
| `model`      | `ok: boolean`, `text: string`                                   | Result of `model.set` (Hermes's confirmation or refusal). The app then sends `models.list` to refresh the current model. |
| `profiles`   | `current: string`, `items: {name, current}[]`                    | The profiles the gateway serves and this device's current one. |
| `profile`    | `ok: boolean`, `text: string`, `current: string`                 | Result of `profile.set`; `ok=false` means the switch did not happen and the device stayed on `current`. |
| `prompt`     | `id`, `kind: "approval" \| "clarify"`, `title`, `text`, `choices: {id, label}[]`, `other?`, `skip?` | Hermes waits on the wearer (sent only when the app's `hello` had `caps.prompts`). An approval's `text` is the whole command then `Why: …`, its choices among `once` / `session` / `always` / `deny`; a question's `title` is the question, `other` means a spoken answer is taken. `hello.ok` `prompts` replays the ones still waiting after a reconnect. |
| `prompt.done` | `id: string` | The prompt was answered, withdrawn or timed out, or its turn ended. |
| `ping`       | _(none)_                                                        | Heartbeat every `heartbeat` seconds (20 s from older bridges); keeps the idle watchdog from dropping a healthy socket. Ignored. |
| `error`      | `msg: string`                                                   | A recoverable error (the socket stays open). Shown in the status bar until the next gesture; ends a pending transcription. |

### `SessionItem` shape

```jsonc
{
  "id":      "string",   // unique session ID
  "title":   "string",   // human-readable title
  "updated": 1234567890, // Unix timestamp (seconds) of last activity
  "tokens":  1024,       // optional token count
  "project": "p_1",      // optional: the Hermes project it belongs to (bridge caps.projects)
  "readonly": true       // optional: can be read, not continued (bridge caps.gateway)
}
```

---

## Binary Frames (M4)

Between an `audio.start` and the matching `audio.stop` JSON frame, the client MAY send **binary WebSocket frames** containing raw PCM audio data:

- Encoding: **signed 16-bit little-endian (s16le)**
- Sample rate: **16 000 Hz**
- Channels: **mono**

The server buffers and transcribes these frames. No acknowledgement is sent per chunk. Binary frames outside an audio stream window are ignored. The app sends the audio in chunks of about 250 ms (8000 bytes) and the rest just before `audio.stop`, not one frame per mic event: the server only transcribes after `audio.stop`, so this adds no delay and saves the phone a packet per event.

---

## Internal: Hermes SSE Mapping

The bridge connects to a Hermes API server that emits Server-Sent Events. This section records the authoritative mapping from Hermes SSE event types to glasses protocol frames.

| Hermes SSE event       | Relevant data fields                                                   | Glasses frame emitted |
|------------------------|------------------------------------------------------------------------|-----------------------|
| `assistant.delta`      | `data.delta` — incremental text chunk                                  | Bridge diffs the gateway's accumulated text and emits `assistant.delta{text=<unsent suffix>}` |
| `assistant.completed`  | `data.content` — full final text                                       | `assistant{text=data.content}` — authoritative final snapshot when available |
| `tool.started`         | `data.tool_name`, `data.preview` (human label), `data.args`            | `tool.start{name=tool_name, label=preview}` |
| `tool.completed`       | `data.tool_name`                                                        | `tool.end{name=tool_name, ok=true}` |
| `done`                 | _(named terminal event, no data fields required)_                       | `turn.done{}` |
| `tool.progress` where `tool_name="_thinking"` | —                                                | **Ignored** (swallowed by bridge, not forwarded) |

### Session creation

When `sessions.new` is handled, the bridge POSTs to the Hermes API. The response JSON shape is:

```jsonc
{
  "object": "hermes.session",
  "session": {
    "id": "<session-id>",
    // ... other fields
  }
}
```

The session ID is nested at `response.session.id` (not at the top level).

---

## STT Engine (M4)

**Choice: `faster-whisper`** — a CTranslate2-based Whisper binding (CPU-capable, low latency for short utterances).

Hermes has internal STT (Discord voice pipeline) but doesn't expose it as a reusable endpoint. The bridge runs its own `faster-whisper` instance in-process. The glasses send raw PCM (s16le, 16 kHz, mono) over binary WS frames; the bridge buffers between `audio.start`/`audio.stop`, converts to a numpy float32 array, and calls `WhisperModel.transcribe()`. The resulting transcript is emitted as a `transcript{text}` frame, then fed into `run_turn()` as the user message.
