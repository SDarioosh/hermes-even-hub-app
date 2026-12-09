import type { CurrentModel, HistoryItem, ModelProvider, ServerMsg, SessionItem } from "../protocol";
import { activityLabel } from "../ui/quiet";

/** `providers` and `models` are the two levels of the model picker. */
export type Screen = "list" | "session" | "providers" | "models";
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
  scrollLine: number | null; // null = follow the newest lines; number = wrapped line the held window starts at
  /** The bridge supports models.list / model.set (hello.ok caps.models). */
  modelsSupported: boolean;
  models: ModelsState;
  /** A bridge error to show in the status bar until the wearer's next gesture. */
  notice: string;
  /** Page of the session list: the glasses list holds 20 rows. */
  listPage: number;
  /** Page of the model picker's model list. */
  modelsPage: number;
  /** The bridge can hold messages until the running turn ends (hello.ok caps.queue). */
  queueSupported: boolean;
  /** Messages waiting to run after the current turn, in order (the bridge's list). */
  queued: string[];
  /** When the current recording started (ms epoch); 0 when not recording. */
  recordingSince: number;
}

/** A recording stops itself (and is transcribed) at this length, so the mic is never left on. */
export const MAX_RECORDING_MS = 120_000;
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
    scrollLine: null,
    modelsSupported: false,
    models: { loaded: false, current: null, providers: [], note: "", provider: null, switching: false, requested: null, failed: "" },
    notice: "",
    listPage: 0,
    modelsPage: 0,
    queueSupported: false,
    queued: [],
    recordingSince: 0,
  };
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
        turn: m.busy ? s.turn : "idle",
        modelsSupported: Boolean(m.caps && (m.caps as Record<string, unknown>).models),
        queueSupported: Boolean(m.caps && (m.caps as Record<string, unknown>).queue),
        // The bridge's queue survives a reconnect; a restarted bridge has none.
        queued: Array.isArray(m.queued) ? m.queued.filter((q) => typeof q === "string") : [],
        // A switch in flight on the old socket will never be answered on this one.
        models: s.models.switching ? { ...s.models, switching: false, requested: null } : s.models,
      };
    }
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
    case "ping":
      return s;
    case "sessions":
      return {
        ...s,
        sessionsLoaded: true,
        sessions: {
          items: m.items,
          active: isHistoryLoading(s) ? s.sessions.active : m.active,
        },
      };
    case "active":
      return {
        ...s,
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
      return { ...s, history: { loadingFor: null, failedFor: null }, stream: appendStream(s.stream, m.text), scrollLine: null };
    case "assistant":
      return { ...s, history: { loadingFor: null, failedFor: null }, stream: replaceAssistantSnapshot(s.stream, m.text), scrollLine: null };
    case "tool.start":
      return {
        ...s,
        history: { loadingFor: null, failedFor: null },
        stream: [...s.stream, { kind: "tool", name: m.name, label: m.label, running: true }],
        turn: "working",
        scrollLine: null,
      };
    case "tool.end":
      return { ...s, stream: patchTool(s.stream, m.name, m.ok) };
    case "turn.done":
      return { ...s, turn: "idle" };
    case "queue":
      return { ...s, queued: Array.isArray(m.items) ? m.items.filter((q) => typeof q === "string") : [] };
    case "turn.start": {
      // A queued message (or one sent with a mode) is running: it joins the thread now.
      const i = s.queued.indexOf(m.text);
      const queued = i >= 0 ? [...s.queued.slice(0, i), ...s.queued.slice(i + 1)] : s.queued;
      return {
        ...s,
        queued,
        stream: [...s.stream, { kind: "user", text: m.text }],
        turn: "thinking",
        scrollLine: null,
      };
    }
    case "transcript":
      if (s.phase !== "transcribing") return s;
      return m.text.trim()
        ? { ...s, pending: { transcript: m.text }, phase: "review", scrollLine: null }
        : { ...s, phase: "idle" };
    default:
      return s;
  }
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

export function barText(s: AppState, now = Date.now()): string {
  switch (s.phase) {
    // NOT an emoji. The firmware font has none and drops them SILENTLY, so this
    // rendered as a stray leading space and a bare word — on the one state that
    // most needs to be unmistakable at a glance. `●` is in the font.
    case "recording": {
      if (!s.recordingSince) return "● recording · tap to stop";
      const elapsed = now - s.recordingSince;
      const time = clock(Math.min(elapsed, MAX_RECORDING_MS));
      return elapsed >= MAX_RECORDING_MS - RECORDING_WARN_MS
        ? `● ${time} · stops at ${clock(MAX_RECORDING_MS)} · tap to stop`
        : `● ${time} recording · tap to stop`;
    }
    case "transcribing": return "transcribing…";
    case "review":
      if (!isConnected(s)) return `${offlineText(s)} · swipe↓ = redo`;
      return canQueue(s) ? "tap = queue · 2 taps = now · swipe↓ = redo" : "tap = send · swipe↓ = redo";
    case "idle":
    default: {
      if (s.notice) return `error: ${s.notice}`;
      // Before "loading session...": a chat opened offline would otherwise look like it loads.
      if (!isConnected(s)) return offlineText(s);
      if (isHistoryLoading(s)) return "loading session...";
      if (isHistoryUnavailable(s)) return "chat not loaded · tap to retry";
      const waiting = s.queued.length ? ` · ${s.queued.length} queued` : "";
      if (s.turn === "working") {
        // What Hermes is doing in a word or two; the tool's name and arguments stay off the glasses.
        for (let i = s.stream.length - 1; i >= 0; i--) {
          const it = s.stream[i];
          if (it.kind === "tool" && it.running) return `${activityLabel(it.name)}…${waiting}`;
        }
        return `working…${waiting}`;
      }
      return s.turn === "thinking" ? `thinking…${waiting}` : "ready";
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

export function isConnected(s: AppState): boolean {
  return s.conn === "connected";
}

/** The bridge refused the token: retrying cannot help, the phone settings must change. */
export function isAuthFailed(s: AppState): boolean {
  return s.conn.startsWith("error:");
}

/** What to say while there is no bridge, and what a tap will do about it. */
export function offlineText(s: AppState): string {
  return isAuthFailed(s) ? "token rejected · fix it on the phone" : "offline · tap to reconnect";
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
