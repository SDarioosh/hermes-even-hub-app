# hermes-even-hub-app

Drive a locally-running [Hermes agent](https://github.com/NousResearch/hermes-agent) hands-free
from Even Realities G2 smart glasses. Talk to it, watch replies stream, see tool calls, and switch
sessions.

This is the **glasses-side app** (the WebSocket **client**). The server half — the Hermes plugin
that hosts the WebSocket and bridges to the agent — is its sister repo,
**[hermes-evenhub-bridge](https://github.com/huntsyea/hermes-evenhub-bridge)**.

> **The wire protocol is a contract:** `src/protocol.ts` here and `protocol.py` in the bridge must
> stay in sync — when you change one, update the other.

## Architecture

```
G2 glasses (576×288 + mic)
        ▲
        │  Even Hub WebView
  this app (TypeScript / Vite)  ──JSON frames + PCM, wss:// (Tailscale Serve)──▶  hermes-evenhub-bridge
        ▲                                                                              │
        └──────────────  assistant deltas · tool status · transcripts  ◀──────────────┘  → Hermes agent
```

## Setup

1. **Install + run the bridge** on the Mac — see
   [hermes-evenhub-bridge](https://github.com/huntsyea/hermes-evenhub-bridge):
   `hermes plugins install huntsyea/hermes-evenhub-bridge`, set `EVENHUB_BRIDGE_TOKEN` in
   `~/.hermes/.env`, enable it, restart the gateway.
2. **Expose the local bridge with Tailscale Serve**:
   ```bash
   tailscale serve --https=8443 --bg http://localhost:8765
   ```
3. **Install or sideload this app**, then open its phone companion surface in Even Hub.
   Enter:
   ```
   wss://<node>.<tailnet>.ts.net:8443
   <same shared bridge token>
   ```
   The app stores that profile at runtime with the Even SDK storage API. No token is required
   in the build.

Optional developer defaults can be set in `.env.local` to prefill the phone setup form during
local testing, but runtime entry remains the production path.

## Commands

```bash
npm run dev          # Vite dev server (for simulator or sideloading)
npm run sim          # Launch the Even Hub simulator
npm run sim:check    # Automated smoke test against the simulator
npm run qr           # QR code for sideloading to real glasses
npm run pack         # Build + package as .ehpk
npm run test         # Run vitest suite
```

## Develop with the simulator (no glasses needed)

The bridge repo ships `scripts/fake_hermes.py`: the real bridge server and adapter with a
canned Hermes behind them (fixed providers for `/model`, an echo reply, a fixed transcript).

```bash
# bridge checkout (needs the Hermes gateway package importable, as its gateway tests do)
HERMES_AGENT_ROOT=~/.hermes/hermes-agent uv run python scripts/fake_hermes.py

# this repo: .env.local
VITE_BRIDGE_URL=ws://127.0.0.1:8765
VITE_BRIDGE_TOKEN=dev
VITE_BRIDGE_AUTOCONNECT=1   # dev server only: skip the phone form the simulator can't fill

npm run dev
npm run sim           # or drive it headless: --automation-port 9898, then POST /api/input
```

To test against your real Hermes instead, point `VITE_BRIDGE_URL` at its `wss://….ts.net`
address and token.

## Runtime Connection Profile

The phone companion UI stores:

```ts
interface ConnectionProfile {
  url: string;
  token: string;
  activeSession?: string;
  updatedAt: number;
}
```

The profile is persisted under `hermes.connectionProfile.v1`. Older `hermes.lastUrl` and
`hermes.activeSession` values are read as a migration fallback. If no valid profile exists,
the glasses show `Open phone app to configure bridge.` and do not attempt a WebSocket connection.

`app.json` ships with an empty network whitelist: Even Hub does not accept wildcards, so
`npm run pack` writes your exact bridge origin into a gitignored `app.local.json` (see Packaging).

## Interaction model (Terminal-style)

The app is list-first and voice-only, mirroring Even Realities Terminal mode. It boots
to the session list; you open or create a session, then drive it by voice:
hold the side to record, let go to stop, review the transcript; it sends itself after 5 s (tap sends at once, swipe down discards).

States: `list → session(idle) → recording → transcribing → review → idle`.

### Gesture Map

| State | Swipe ↑/↓ | Tap | Double-press |
|-------|-----------|-----|--------------|
| **List** | scroll sessions | open highlighted row / `＋New` / `Model:` / a `# project` / `More…` / `< Newer` | **exit app** (system dialog) |
| **Project** | scroll its chats | open a chat / `＋ New chat in <project>` / `< Back` | back to list |
| **Model · providers** | scroll providers | open a provider's models / `< Back` | back to list |
| **Model · models** | scroll models | **switch to that model** → list / `< Back` | back to list |
| **Session · idle** | scroll chat history | tap shows Hermes's question when it is waiting on you, or **sends the most recently queued message now** (bridge `caps.queueNow`); **press and hold records** (a tap alone does nothing) | back to list (a running reply carries on; reopening the chat shows it still working) |
| **Session · recording** | — | held: **let go** to stop → transcribe → review (a tap is ignored); a spoken answer to a card is still tap to stop | cancel recording → idle |
| **Session · review** | ↓ = **discard** (tap to record again) | **send** to Hermes now (**queue** it while Hermes is answering); with no tap it **sends itself after 5 s** | **send now** (stops the running turn and goes next) |
| **Approval / question card** | scroll the answers | **answer** with the highlighted row (`Read all` opens the whole text; `Speak an answer` records one) | back to the chat (the question keeps waiting) |

A hold shorter than 0.4 s is dropped as a slip. Taps in the first 0.7 s after a transcript appears are ignored. A double tap cancels a recording
or a transcription but sends at review, so one meant as "cancel" that lands just after the
transcript arrived would otherwise send it.

The glasses list holds 20 rows, so a long session list is paged: the last row of a full page
is `More: N older…`, and later pages start with `< Newer`.

### Chats by project

With a bridge that has `caps.projects`, the list shows a row per Hermes project (the desktop's
named workspaces) after `Model:`, as `# <project> · N chats`, most recently used first (up to
10). A project row opens its chats with `＋ New chat in <project>` on top: that chat runs its
commands in the project's folder and shows up under the project on the desktop too. Opening an
existing project chat from the glasses also runs it in that chat's folder. `＋ New session` on
the main list still starts a chat in Hermes's default folder, and the main list still shows
every chat.

### Approvals and questions

When Hermes needs an OK for a command, or asks a question (`clarify`), the chat turns into a
card, like Even's Terminal mode: the command or question on top, the answers below. An
approval offers the tiers Hermes allows (`Allow once`, `Allow for this chat`, `Always allow`,
`Deny`); a question offers its options, `Speak an answer` and `Skip`. A command too long for
the card shows `Read all` and only `Deny` until you have read it whole; one too long to show
at all can only be denied. A card never interrupts a recording or a transcript under review:
the bar says `Hermes needs your answer · tap to see`, and a tap opens it. Taps in the first
0.7 s after a card appears are ignored. Needs a bridge with `caps.prompts`; with an older one
Hermes's questions arrive as chat text, as before.

### Gatekeeper cards (optional)

Gatekeeper (`hermes-gatekeeper`) is a separate service that asks
you before Hermes gets more access on its server (a LAN port, a folder, Docker). Once you pair
it on the phone (Gatekeeper section, below the bridge settings), its requests show on the
glasses as approval cards titled `Gatekeeper · Hermes asks`, with `Allow` and `Deny`, in the
same queue as Hermes's own cards. A card for a root command leads with Hermes's reason and what
it says the command does; `Read all` shows the exact command, which is what runs. It also offers
`Allow root for 15m` (or whatever length Gatekeeper is set to), which runs this command and lets
the next ones run without a card until that time is up, so it takes two taps: the first changes
it to `Tap again: …`. Your answer is signed with a key kept on this phone and goes
straight to Gatekeeper over its own connection, not through the bridge, so it also works while
the bridge is offline.

Gatekeeper is off until paired. Unpaired, the app opens no Gatekeeper connection and makes no
request; paired but not running, it retries quietly in the background. Either way the bridge,
Hermes's own cards and their answers work exactly as before. To pair, open the Gatekeeper
section on the phone: the URL is filled in for the bridge's machine on port 8446
(`https://<machine>.<tailnet>.ts.net:8446`, change it if Gatekeeper is elsewhere). Tap Pair,
and approve the six-digit code in Gatekeeper's web app on a device that's already paired, or
with `sudo hermes-gatekeeper pair <code>`. The section then shows Connected, and Forget on this
phone unpairs. The package must allow that URL too (see Packaging).

### Chat menu

The glasses' menu gesture opens a menu in a chat: `Stop Hermes` (stops the running turn and
drops the queue), `New chat`, `All chats`, `Change model`. Each is a shortcut for something taps
already do, so an Even app without menus loses nothing. The status bar is drawn dimmer than
the chat so it reads as status, not as part of the answer.

### Choosing a model

When the bridge supports it (`hello.ok` → `caps.models`), the second row of the list is
`Model: <current>`. Tap it to see the providers your Hermes has keys for (current one marked
`●`), tap a provider to see its models, and tap a model to switch. The bridge runs Hermes's own
`/model <model> --provider <provider> --session`, so the choice applies to the glasses' chats
(new ones included) and never changes Hermes's `config.yaml`. The glasses list holds 20 rows,
so a long model list (OpenRouter) pages: the last row is `More: N more…` and later pages
start with `< Previous`. The bridge sends up to 100 models per provider (the current one is
always included).

### Offline

When the bridge can't be reached, the list's first row reads `◌ offline · tap to reconnect`
in place of `＋ New session`, and inside a chat the bar says the same instead of `ready`.
A tap reconnects right away instead of waiting out the retry delay; nothing is recorded or
sent while offline. If the bridge rejects the token, the row says so: fix it on the phone.

A chat that could not be opened (or whose history failed to load) shows `tap to retry`;
the tap asks the bridge for it again rather than recording into it.

### Session screen

A terminal-style stream of what you said (`>`) and what Hermes answered, with a blank line
between each message so a question and its answer read as separate blocks. Only each turn's
answer is shown: tool calls and the narration Hermes writes between them ("let me check…")
stay off the glasses, and the bar names the activity in plain words instead (`running code…`,
`searching the web…`). Narration stays readable while a tool runs, until the answer starts.
The header shows the session title +
a connection dot (`●` connected / `◌` reconnecting). A bottom **agent-state bar** shows
what's happening now:

| Bar | Meaning |
|-----|---------|
| `ready` | session open, awaiting your tap |
| `ready · 40%` | reading the latest reply: 40% of that reply is behind the bottom of the screen |
| `ready · history 16%` | scrolled up into older messages: 16% of the whole chat |
| `offline · tap to reconnect` | no bridge connection; a tap reconnects now |
| `connecting…` | a reconnect is under way |
| `● 0:07 recording · release to stop` | mic on, with how long; it stops by itself at 2:00 (and is transcribed), saying so for the last 15 s |
| `transcribing…` | Whisper running on the Mac |
| `sending in 4s · tap = now · swipe↓ = discard` | transcript shown; counts down and sends itself (no countdown, and no auto-send, when offline or when sending would interrupt a running turn: `tap = send · swipe↓ = discard`) |
| `queue in 4s · tap = now · 2 taps = skip line · swipe↓ = discard` | transcript shown while Hermes is still answering; auto-sends as a queued message |
| `thinking…` | turn sent, before first token |
| `running code…`, `browsing…`, … | a tool is active (named by what it does) |
| `answering…` | Hermes is writing its reply |
| `… · 2 queued · tap = send now` | messages waiting to run after this turn; a tap sends the most recent one now |
| `Hermes needs your answer · tap to see` | an approval or question is waiting |
| `tap = answer · swipe↓ = discard` | a spoken answer to Hermes's question, awaiting confirm |

### Talking while Hermes answers

You can record while a turn is running. At review, a **tap queues** the message: it shows as
`> (queued) …` and runs when the current turn ends. A **double tap sends it now**: the running
turn stops and your message goes next, ahead of anything queued. The stopped turn shows
`(stopped)` in place of its narration, which would otherwise read like an answer. Queued by
accident? **A tap in the chat sends the most recently queued message now** (bridge
`caps.queueNow`): the status bar says `· 1 queued · tap = send now`, and the message goes next
instead of waiting its turn. The bridge holds the queue
(`hello.ok` → `caps.queue`), so it survives a reconnect; opening another chat drops it. An older
bridge can't hold messages; usually it's a new one that is installed but not loaded yet,
because Hermes wasn't restarted. Then opening a chat says `bridge out of date, restart Hermes`,
and at review while Hermes answers the bar reads `can't queue · tap = send now`: a tap sends
right away, and Hermes's `busy_input_mode` (by default, interrupt) decides what happens.

Your messages start with `>`; each reply from Hermes starts with `●`, so the start of an answer
is easy to find while scrolling. A chat **opens on the first line of the latest reply** (a short
one too: the question above it is a swipe up away), and new replies are followed from their
first line. With no reply yet (Hermes is thinking, or a transcript is under review), the body
follows the newest lines.

The body always holds exactly one screen, and the app does the scrolling: **each swipe moves it
3 lines**, up or down, in one small upload (the glasses report every swipe on a screen that
fits). Swipes in quick succession in one direction go further (3, 3, then 6 lines each), and a
pause or a change of direction starts slow again. Reading down to the end of a long reply stops
on its last screenful. With no scrollbar, the bar shows where you are: inside the latest reply
it counts that reply (`ready · 40%`, how much of this answer you have read); above it, in older
messages, it says `history` and counts the whole chat. Nothing is shown while following or at
the newest lines.

While a long reply is still arriving, a screen you scrolled to stays as it is (the body is only
redrawn when its own text changes). Following the newest lines keeps following, and a tap to
record jumps back to it.

## Voice Input

Inside a session, **tap to start recording**; the mic captures PCM audio (16 kHz, s16le,
mono) and streams it as binary WebSocket frames to the bridge. **Tap again to stop** — the
bridge transcribes via `faster-whisper` and returns the transcript. You **review** it inline
as the next `>` line in the thread, then **tap to send** it to Hermes (or **swipe down to
discard** it). Assistant replies stream back as incremental deltas.

## Packaging

Even Hub only lets a packaged app reach origins listed in its manifest, with no wildcards, so
the package is built for your bridge URL (the App URL that bridge setup prints):

```bash
npm run pack -- wss://<machine>.<tailnet>.ts.net:8443
```

This writes `app.local.json` (gitignored) with your `wss://` and `https://` origins and builds
`hermes.ehpk`. Upload it with Even's CLI (`npx evenhub login`, then `npx evenhub create hermes.ehpk
--name Hermes --tagline "Hermes agent on your glasses"` the first time, `npx evenhub upload
hermes.ehpk -m "<what changed>"` after bumping `version` in `app.json`). The pack script refuses
to run if `VITE_BRIDGE_TOKEN` or `VITE_BRIDGE_AUTOCONNECT` is set, so neither ends up in the
package. During development, `evenhub qr` loads the dev server instead.

The package also allows Gatekeeper's `https://` and `wss://` origins on the bridge's machine at
port 8446, so pairing works without repacking. Until you pair, the app never connects there.
If Gatekeeper is on another machine or port, give its URL as a second argument (or set
`GATEKEEPER_URL`), or give `off` to leave it out:

```bash
npm run pack -- wss://<machine>.<tailnet>.ts.net:8443 https://<machine>.<tailnet>.ts.net:8446
npm run pack -- wss://<machine>.<tailnet>.ts.net:8443 off
```

## References

- [Even Hub docs](https://hub.evenrealities.com/docs/getting-started/installation)
- [Simulator](https://hub.evenrealities.com/docs/reference/simulator)
- [CLI](https://hub.evenrealities.com/docs/reference/cli)
- [Claude Code plugin](https://hub.evenrealities.com/docs/AI-tooling/claude%20code/)
