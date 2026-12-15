import { toPrompt, type CurrentModel, type HistoryItem, type ModelProvider, type ProfileItem, type ProjectItem, type Prompt, type ServerMsg, type SessionItem } from "../protocol";
import { activityLabel, threadItems } from "../ui/quiet";
import { tailStartLine, threadLines } from "../ui/stream";

/**
 * `providers` and `models` are the two levels of the model picker. `prompt` is the card for
 * the oldest prompt Hermes is waiting on; `promptText` shows that card's whole text.
 */
export type Screen = "list" | "session" | "providers" | "models" | "profiles" | "prompt" | "promptText" | "project";
export type Phase = "idle" | "recording" | "transcribing" | "review";
export type Turn = "idle" | "thinking" | "working";

export type StreamItem = HistoryItem;

export interface AppState {
  screen: Screen;
  phase: Phase;
  conn: string;
  sessions: { items: SessionItem[]; active: string | null };
  sessionsLoaded: boolean;
  history: { loadingFor: string | null; failedFor: string | null };
  stream: StreamItem[];
  pending: { transcript: string } | null;
  turn: Turn;
  /** Subagents / background processes still running for the open chat after its turn ended (bridge caps.background). */
  background: number;
  scrollLine: number | null; // null = follow the newest lines; number = wrapped line the held window starts at
  /** The run of body swipes in one direction (up = -1, down = 1) the next swipe speeds up from. */
  scrollRun: { dir: -1 | 1; at: number; streak: number } | null;
  /** The bridge supports models.list / model.set (hello.ok caps.models). */
  modelsSupported: boolean;
  models: ModelsState;
  /** The bridge supports profiles.list / profile.set (hello.ok caps.profiles). */
  profilesSupported: boolean;
  profiles: ProfilesState;
  /** A bridge error to show in the status bar until the wearer's next gesture. */
  notice: string;
  /** Page of the session list: the glasses list holds 20 rows. */
  listPage: number;
  /** Page of the model picker's model list. */
  modelsPage: number;
  /** The bridge can hold messages until the running turn ends (hello.ok caps.queue). */
  queueSupported: boolean;
  /** The bridge can send the most recently queued message now (hello.ok caps.queueNow). */
  queueNowSupported: boolean;
  /** Messages waiting to run after the current turn, in order (the bridge's list). */
  queued: string[];
  /** When the current recording started (ms epoch); 0 when not recording. */
  recordingSince: number;
  /** The recording was started by holding the side (so releasing stops it), not by a tap. */
  held: boolean;
  /** When the transcript under review appeared (ms epoch). */
  reviewSince: number;
  /** The wearer was told this bridge is out of date (once per launch). */
  staleBridgeWarned: boolean;
  /** The bridge sends approvals and questions as cards (hello.ok caps.prompts). */
  promptsSupported: boolean;
  /** What Hermes is waiting on, oldest first; the card shows the first. */
  prompts: Prompt[];
  /** Which page of a long prompt the whole-text screen shows. */
  promptPage: number;
  /** The prompt the next recording answers ("Speak an answer"). */
  answering: string | null;
  /** When the prompt card appeared (ms epoch): taps right after it are ignored. */
  promptSince: number;
  /** Hermes's projects, most recently used first (bridge caps.projects); empty without them. */
  projects: ProjectItem[];
  /** The project whose chats the `project` screen lists. */
  projectOpen: string | null;
  /** Page of that project's chat list. */
  projectPage: number;
}

/** Shown once on connecting to a bridge that predates the queue (Hermes not restarted). */
export const STALE_BRIDGE_NOTICE = "bridge out of date, restart Hermes";

/** A recording stops itself (and is transcribed) at this length, so the mic is never left on. */
export const MAX_RECORDING_MS = 120_000;
/** A hold shorter than this is a slip of the finger, not a message: it is dropped. */
export const MIN_HOLD_MS = 400;
/** A transcript under review is sent by itself after this long, unless discarded or sent sooner. */
export const AUTO_SEND_MS = 5_000;
/** From this long before the limit, the bar says when the recording will stop. */
const RECORDING_WARN_MS = 15_000;

/** m:ss */
export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export interface ModelsState {
  /** True once a `models` frame has arrived. */
  loaded: boolean;
  current: CurrentModel | null;
  providers: ModelProvider[];
  /** Hermes's text when it had no picker list, or the last switch result. */
  note: string;
  /** Provider whose models the second picker level shows. */
  provider: string | null;
  /** A model.set was sent and its result has not arrived. */
  switching: boolean;
  /** The model last asked for, until a `models` frame confirms or contradicts it. */
  requested: CurrentModel | null;
  /** The last switch did not take: Hermes's text for it. */
  failed: string;
}

export interface ProfilesState {
  /** True once a `profiles` frame has arrived. */
  loaded: boolean;
  /** The profile this device's new chats start in. */
  current: string;
  items: ProfileItem[];
  /** A profile.set was sent and its result has not arrived. */
  switching: boolean;
  /** The last switch did not take: the bridge's text for it. */
  failed: string;
}

export function initialState(): AppState {
  return {
    screen: "list",
    phase: "idle",
    conn: "connecting",
    sessions: { items: [], active: null },
    sessionsLoaded: false,
    history: { loadingFor: null, failedFor: null },
    stream: [],
    pending: null,
    turn: "idle",
    background: 0,
    scrollLine: null,
    scrollRun: null,
    modelsSupported: false,
    models: { loaded: false, current: null, providers: [], note: "", provider: null, switching: false, requested: null, failed: "" },
    profilesSupported: false,
    profiles: { loaded: false, current: "default", items: [], switching: false, failed: "" },
    notice: "",
    listPage: 0,
    modelsPage: 0,
    queueSupported: false,
    queueNowSupported: false,
    queued: [],
    recordingSince: 0,
    held: false,
    reviewSince: 0,
    staleBridgeWarned: false,
    promptsSupported: false,
    prompts: [],
    promptPage: 0,
    answering: null,
    promptSince: 0,
    projects: [],
    projectOpen: null,
    projectPage: 0,
  };
}

/** The prompt the card shows: the oldest one Hermes is waiting on. */
export function currentPrompt(s: AppState): Prompt | null {
  return s.prompts[0] ?? null;
}

/** Whether the screen is one of the prompt card's two pages. */
export function isPromptScreen(s: AppState): boolean {
  return s.screen === "prompt" || s.screen === "promptText";
}

/** Open the card for the oldest prompt (fresh tap grace), or go back to the chat when none is left. */
export function showNextPrompt(s: AppState, now = Date.now()): AppState {
  return s.prompts.length
    ? { ...s, screen: "prompt", promptSince: now }
    : { ...s, screen: "session" };
}

/**
 * Bring a new prompt up only when it interrupts nothing: in an open chat with no recording or
 * transcript in hand. Otherwise the status bar says Hermes is waiting, and a tap opens it.
 */
function openPromptIfIdle(s: AppState): AppState {
  if (s.screen !== "session" || s.phase !== "idle" || !s.prompts.length) return s;
  return showNextPrompt(s);
}

/**
 * A card from Gatekeeper (src/net/gatekeeper.ts) joins the same queue as the bridge's prompts
 * and is shown the same way. Only a prompt the Gatekeeper client tagged is taken: this is never
 * reached from a bridge frame, and doesn't depend on the bridge's caps.
 */
export function addGatekeeperPrompt(s: AppState, p: Prompt): AppState {
  if (p.source !== "gatekeeper") return s;
  const i = s.prompts.findIndex((x) => x.id === p.id && x.source === "gatekeeper");
  const prompts = i >= 0 ? s.prompts.map((x, j) => (j === i ? p : x)) : [...s.prompts, p];
  return openPromptIfIdle({ ...s, prompts });
}

/** Drop a prompt that ended; a card showing it moves on to the next or back to the chat. */
export function dropPrompt(s: AppState, id: string): AppState {
  if (!s.prompts.some((p) => p.id === id)) return s;
  const showing = isPromptScreen(s) && currentPrompt(s)?.id === id;
  const next: AppState = {
    ...s,
    prompts: s.prompts.filter((p) => p.id !== id),
    answering: s.answering === id ? null : s.answering,
  };
  return showing ? showNextPrompt(next) : next;
}

/** A turn ended (or another began): no tool of it is still running, even one an interrupt cut off. */
function finishTools(stream: StreamItem[]): StreamItem[] {
  return stream.some((it) => it.kind === "tool" && it.running)
    ? stream.map((it) => (it.kind === "tool" && it.running ? { ...it, running: false } : it))
    : stream;
}

/**
 * Where the body stands once new reply text arrives. Following (null), or held at the
 * newest lines, keeps following; a window the wearer scrolled up to stays where it is,
 * so they can read back while Hermes is still answering.
 */
function keepReading(s: AppState): number | null {
  if (s.scrollLine === null) return null;
  return s.scrollLine >= tailStartLine(threadLines(threadItems(s)).length) ? null : s.scrollLine;
}

// Assistant output before the first user item is the session banner (model,
// cwd, …); after the user has spoken it is normal assistant text. Either kind
// extends its own trailing segment so streamed deltas coalesce.
function appendStream(stream: StreamItem[], delta: string): StreamItem[] {
  const kind: "assistant" | "banner" =
    stream.some((it) => it.kind === "user") ? "assistant" : "banner";
  const last = stream[stream.length - 1];
  if (last && last.kind === kind) {
    return [...stream.slice(0, -1), { kind, text: last.text + delta }];
  }
  return [...stream, { kind, text: delta }];
}

function replaceAssistantSnapshot(stream: StreamItem[], text: string): StreamItem[] {
  const kind: "assistant" | "banner" =
    stream.some((it) => it.kind === "user") ? "assistant" : "banner";
  const last = stream[stream.length - 1];
  if (last && last.kind === kind) {
    return [...stream.slice(0, -1), { kind, text }];
  }
  return [...stream, { kind, text }];
}

function patchTool(stream: StreamItem[], name: string, ok: boolean): StreamItem[] {
  for (let i = stream.length - 1; i >= 0; i--) {
    const it = stream[i];
    if (it.kind === "tool" && it.running && it.name === name) {
      const patched: StreamItem = { kind: "tool", name: it.name, label: it.label, running: false, ok };
      return [...stream.slice(0, i), patched, ...stream.slice(i + 1)];
    }
  }
  return stream;
}

export function reduce(s: AppState, m: ServerMsg): AppState {
  switch (m.t) {
    case "hello.ok": {
      // A reconnect while a chat is open: keep the wearer's session (a restarted bridge
      // reports none) and reload it, since frames sent while offline were lost. Without
      // `busy`, the turn's turn.done was lost with them.
      const resync = s.screen === "session" && Boolean(s.sessions.active);
      return {
        ...s,
        sessions: { ...s.sessions, active: resync ? s.sessions.active : m.active },
        history: resync ? { loadingFor: s.sessions.active, failedFor: null } : s.history,
        // Busy after a reconnect: say so even if this screen had lost track of the turn.
        turn: m.busy ? (s.turn === "idle" ? "working" : s.turn) : "idle",
        // The reload after a reconnect (sessions.switch) makes the bridge say it again.
        background: 0,
        modelsSupported: Boolean(m.caps && (m.caps as Record<string, unknown>).models),
        profilesSupported: Boolean(m.caps && (m.caps as Record<string, unknown>).profiles),
        // A switch in flight on the old socket will never be answered on this one.
        profiles: s.profiles.switching ? { ...s.profiles, switching: false } : s.profiles,
        queueSupported: Boolean(m.caps && (m.caps as Record<string, unknown>).queue),
        queueNowSupported: Boolean(m.caps && (m.caps as Record<string, unknown>).queueNow),
        // The bridge's queue survives a reconnect; a restarted bridge has none.
        queued: Array.isArray(m.queued) ? m.queued.filter((q) => typeof q === "string") : [],
        // A switch in flight on the old socket will never be answered on this one.
        models: s.models.switching ? { ...s.models, switching: false, requested: null } : s.models,
        // A bridge without the queue is older than this app, usually one installed but not
        // loaded yet (Hermes wasn't restarted). Say so: a message sent while Hermes answers
        // would otherwise interrupt it instead of waiting.
        // Once per launch: a reconnect to the same bridge needn't repeat it.
        notice: m.caps && (m.caps as Record<string, unknown>).queue || s.staleBridgeWarned ? s.notice : STALE_BRIDGE_NOTICE,
        staleBridgeWarned: s.staleBridgeWarned || !(m.caps && (m.caps as Record<string, unknown>).queue),
        ...helloPrompts(s, m),
      };
    }
    case "prompt": {
      const p = toPrompt(m);
      if (!p || !s.promptsSupported) return s;
      const i = s.prompts.findIndex((x) => x.id === p.id);
      const prompts = i >= 0 ? s.prompts.map((x, j) => (j === i ? p : x)) : [...s.prompts, p];
      return openPromptIfIdle({ ...s, prompts });
    }
    case "prompt.done":
      return dropPrompt(s, m.id);
    case "models": {
      const current = m.current.model ? m.current : s.models.current;
      const req = s.models.requested;
      // The first list after a switch says whether it took.
      const failed = req && !s.models.switching
        ? (current && current.model === req.model && current.provider === req.provider ? "" : (s.models.note || "not switched"))
        : s.models.failed;
      return {
        ...s,
        models: {
          ...s.models,
          loaded: true,
          current,
          providers: m.providers,
          note: m.providers.length ? "" : (m.note ?? "no models available"),
          requested: s.models.switching ? req : null,
          failed,
        },
      };
    }
    case "model":
      return { ...s, models: { ...s.models, switching: false, note: m.text, failed: m.ok ? s.models.failed : m.text } };
    case "profiles":
      return {
        ...s,
        profiles: {
          ...s.profiles,
          loaded: true,
          current: typeof m.current === "string" && m.current ? m.current : "default",
          items: Array.isArray(m.items)
            ? m.items.filter((p): p is ProfileItem => !!p && typeof p.name === "string").map((p) => ({ name: p.name, current: Boolean(p.current) }))
            : [],
        },
      };
    case "profile":
      return {
        ...s,
        // A refused switch started no chat: back to the list, whose row says it did not take.
        screen: m.ok || s.screen !== "session" ? s.screen : "list",
        profiles: {
          ...s.profiles,
          switching: false,
          current: m.current || s.profiles.current,
          failed: m.ok ? "" : m.text,
        },
      };
    case "ping":
      return s;
    case "sessions": {
      const projects = Array.isArray(m.projects)
        ? m.projects.filter((p): p is ProjectItem => !!p && typeof p.id === "string" && typeof p.name === "string")
          .map((p) => ({ id: p.id, name: p.name, count: typeof p.count === "number" ? p.count : 0 }))
        : [];
      // A project that is gone takes its screen with it.
      const gone = s.screen === "project" && !projects.some((p) => p.id === s.projectOpen);
      return {
        ...s,
        projects,
        ...(gone ? { screen: "list" as const, projectOpen: null } : {}),
        sessionsLoaded: true,
        sessions: {
          items: m.items,
          active: isHistoryLoading(s) ? s.sessions.active : m.active,
        },
      };
    }
    case "active":
      return {
        ...s,
        background: m.id === s.sessions.active ? s.background : 0,
        sessions: { ...s.sessions, active: m.id },
        history: { loadingFor: m.id, failedFor: null },
      };
    case "history":
      if (m.id !== s.sessions.active && m.id !== s.history.loadingFor) return s;
      return {
        ...s,
        sessions: { ...s.sessions, active: m.id },
        history: { loadingFor: null, failedFor: m.ok === false ? m.id : null },
        stream: m.items,
        // Leave phase, pending and turn alone: the wearer may already be recording, or
        // reviewing a transcript, when a slow history (or a reconnect's reload) lands.
        scrollLine: null,
      };
    case "error":
      // The socket is still up, so the connection state stays as it is. A failed
      // transcription would otherwise leave the wearer stuck on "transcribing…".
      return { ...s, notice: m.msg, phase: s.phase === "transcribing" ? "idle" : s.phase };
    case "assistant.delta":
      return { ...s, history: { loadingFor: null, failedFor: null }, stream: appendStream(s.stream, m.text), scrollLine: keepReading(s) };
    case "assistant":
      return { ...s, history: { loadingFor: null, failedFor: null }, stream: replaceAssistantSnapshot(s.stream, m.text), scrollLine: keepReading(s) };
    case "tool.start":
      return {
        ...s,
        history: { loadingFor: null, failedFor: null },
        stream: [...s.stream, { kind: "tool", name: m.name, label: m.label, running: true }],
        turn: "working",
        scrollLine: keepReading(s),
      };
    case "tool.end":
      return { ...s, stream: patchTool(s.stream, m.name, m.ok) };
    case "turn.done":
      return { ...s, turn: "idle", stream: finishTools(s.stream) };
    case "background":
      return { ...s, background: Number.isFinite(m.n) && m.n > 0 ? Math.floor(m.n) : 0 };
    case "queue":
      return { ...s, queued: Array.isArray(m.items) ? m.items.filter((q) => typeof q === "string") : [] };
    case "turn.start": {
      if (m.from) {
        // A turn started on another surface (Desktop): its message joins the thread, marked;
        // an automation's turn (no text) only shows that Hermes is working.
        const said: StreamItem[] = m.text.trim() ? [{ kind: "user", text: m.text, from: m.from }] : [];
        return { ...s, stream: [...finishTools(s.stream), ...said], turn: "thinking", scrollLine: keepReading(s) };
      }
      // A queued message (or one sent with a mode) is running: it joins the thread now.
      const i = s.queued.indexOf(m.text);
      const queued = i >= 0 ? [...s.queued.slice(0, i), ...s.queued.slice(i + 1)] : s.queued;
      return {
        ...s,
        queued,
        stream: [...finishTools(s.stream), { kind: "user", text: m.text }],
        turn: "thinking",
        scrollLine: keepReading(s),
      };
    }
    case "transcript":
      if (s.phase !== "transcribing") return s;
      return m.text.trim()
        ? { ...s, pending: { transcript: m.text }, phase: "review", scrollLine: null, reviewSince: Date.now() }
        : { ...s, phase: "idle" };
    default:
      return s;
  }
}

/** The prompts a (re)connect reports: the bridge's list replaces ours. */
function helloPrompts(s: AppState, m: Extract<ServerMsg, { t: "hello.ok" }>): Partial<AppState> {
  const promptsSupported = Boolean(m.caps && (m.caps as Record<string, unknown>).prompts);
  const fromBridge = promptsSupported && Array.isArray(m.prompts)
    ? m.prompts.map(toPrompt).filter((p): p is Prompt => p !== null)
    : [];
  // Gatekeeper's cards aren't the bridge's to replace: they stay until Gatekeeper ends them.
  const prompts = [...fromBridge, ...s.prompts.filter((p) => p.source === "gatekeeper")];
  const ids = new Set(prompts.map((p) => p.id));
  const keep = (id: string | null) => (id && ids.has(id) ? id : null);
  const showingGone = isPromptScreen(s) && !ids.has(currentPrompt(s)?.id ?? "");
  return {
    promptsSupported, prompts,
    answering: keep(s.answering),
    ...(showingGone ? { screen: prompts.length ? "prompt" : "session", promptSince: Date.now() } : {}),
  };
}

/**
 * The connection dropped. A recording's audio.start went to the old socket and a
 * transcription's result will never arrive, so neither can finish: end them and say why.
 * A transcript under review is kept; it can be sent once the bridge is back.
 */
export function connectionLost(s: AppState): AppState {
  if (s.phase !== "recording" && s.phase !== "transcribing") return s;
  return { ...s, phase: "idle", notice: "connection lost, tap to try again" };
}

/**
 * Whether the transcript under review goes out by itself. Not offline (nowhere to send it),
 * and not when sending would interrupt a running turn (a bridge without the queue): that
 * needs the wearer's own tap.
 */
export function autoSendEligible(s: AppState): boolean {
  if (s.phase !== "review" || !s.pending || !isConnected(s)) return false;
  return s.turn === "idle" || isAnswering(s) || canQueue(s);
}

export function barText(s: AppState, now = Date.now()): string {
  switch (s.phase) {
    // NOT an emoji. The firmware font has none and drops them SILENTLY, so this
    // rendered as a stray leading space and a bare word — on the one state that
    // most needs to be unmistakable at a glance. `●` is in the font.
    case "recording": {
      const stop = s.held ? "release to stop" : "tap to stop";
      if (!s.recordingSince) return `● recording · ${stop}`;
      const elapsed = now - s.recordingSince;
      const time = clock(Math.min(elapsed, MAX_RECORDING_MS));
      return elapsed >= MAX_RECORDING_MS - RECORDING_WARN_MS
        ? `● ${time} · stops at ${clock(MAX_RECORDING_MS)} · ${stop}`
        : `● ${time} recording · ${stop}`;
    }
    case "transcribing": return "transcribing…";
    case "review": {
      if (!isConnected(s)) return `${offlineText(s)} · swipe↓ = discard`;
      // Sent by itself after AUTO_SEND_MS; the bar counts down, and a tap sends at once.
      const left = autoSendEligible(s) && s.reviewSince
        ? Math.max(0, Math.ceil((s.reviewSince + AUTO_SEND_MS - now) / 1000)) : null;
      if (isAnswering(s)) return left === null ? "tap = answer · swipe↓ = discard" : `answering in ${left}s · tap = now · swipe↓ = discard`;
      if (canQueue(s)) return left === null ? "tap = queue · 2 taps = now · swipe↓ = discard" : `queue in ${left}s · tap = now · 2 taps = skip line · swipe↓ = discard`;
      // Hermes is answering and this bridge can't hold the message: sending interrupts.
      if (s.turn !== "idle") return "can't queue · tap = send now · swipe↓ = discard";
      return left === null ? "tap = send · swipe↓ = discard" : `sending in ${left}s · tap = now · swipe↓ = discard`;
    }
    case "idle":
    default: {
      if (s.notice) return `error: ${s.notice}`;
      // Before "loading session...": a chat opened offline would otherwise look like it loads.
      if (!isConnected(s)) return offlineText(s);
      if (isHistoryLoading(s)) return "loading session...";
      if (isHistoryUnavailable(s)) return "chat not loaded · tap to retry";
      if (s.prompts.length) return PROMPT_WAITING_TEXT;
      if (isReadOnly(s)) return READ_ONLY_TEXT;
      // With a message waiting, the bar also offers the recovery tap: send it now.
      const waiting = s.queued.length
        ? ` · ${s.queued.length} queued${s.queueNowSupported ? " · tap = send now" : ""}`
        : "";
      // The turn is over but Hermes is still working (a subagent, a background process): not ready.
      if (s.turn === "idle") return s.background > 0 ? `working in background…${waiting}` : "ready";
      // What Hermes is doing in a word or two, from this turn's items only (an earlier turn's
      // tool can't still be running); the tool's name and arguments stay off the glasses.
      for (let i = s.stream.length - 1; i >= 0; i--) {
        const it = s.stream[i];
        if (it.kind === "user") break;
        if (it.kind === "tool" && it.running) return `${activityLabel(it.name)}…${waiting}`;
        if (it.kind === "assistant" && i === s.stream.length - 1) return `answering…${waiting}`;
      }
      return s.turn === "thinking" ? `thinking…${waiting}` : `working…${waiting}`;
    }
  }
}

/**
 * A message sent now would wait behind a running turn (or behind others already waiting),
 * so a tap queues it and a double tap sends it now. Needs a bridge that holds the queue.
 */
export function canQueue(s: AppState): boolean {
  return s.queueSupported && (s.turn !== "idle" || s.queued.length > 0);
}

/** The status bar in a chat the glasses can read but not continue. */
export const READ_ONLY_TEXT = "read-only chat · start a new one to talk";

/** The open chat came from a messaging platform: the bridge can show it, not send to it. */
export function isReadOnly(s: AppState): boolean {
  const id = s.sessions.active;
  return Boolean(id && s.sessions.items.some((it) => it.id === id && it.readonly));
}

/** The status bar while a prompt waits behind the chat (a tap opens it). */
export const PROMPT_WAITING_TEXT = "Hermes needs your answer · tap to see";

/** The transcript in hand answers a prompt that is still waiting. */
export function isAnswering(s: AppState): boolean {
  return s.answering !== null && s.prompts.some((p) => p.id === s.answering);
}

export function isConnected(s: AppState): boolean {
  return s.conn === "connected";
}

/** The bridge refused the token: retrying cannot help, the phone settings must change. */
export function isAuthFailed(s: AppState): boolean {
  return s.conn.startsWith("error:");
}

/** What to say while there is no bridge, and what a tap will do about it. */
export function offlineText(s: AppState): string {
  if (isAuthFailed(s)) return "token rejected · fix it on the phone";
  // A reconnect is under way (a tap's, or the automatic retry): say so, so a tap visibly did something.
  return s.conn.startsWith("connecting") ? "connecting…" : "offline · tap to reconnect";
}

export function connDot(conn: string): string {
  return conn === "connected" ? "●" : "◌";
}

export function isHistoryLoading(s: AppState): boolean {
  return Boolean(s.sessions.active && s.history.loadingFor === s.sessions.active);
}

export function isHistoryUnavailable(s: AppState): boolean {
  return Boolean(s.sessions.active && s.history.failedFor === s.sessions.active);
}
