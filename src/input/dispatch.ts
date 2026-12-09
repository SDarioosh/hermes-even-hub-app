import { canQueue, isAuthFailed, isConnected, isHistoryUnavailable, type AppState } from "../state/store";
import { modelSet, modelsList, sessionsNew, sessionsSwitch, textMsg, sessionsList } from "../protocol";
import { scrollDownLine, scrollUpLine } from "../ui/stream";
import { MODEL_ROW_ID, MORE_ROW_ID, NEWER_ROW_ID, OFFLINE_ROW_ID, buildListView } from "../ui/views";
import { threadItems } from "../ui/quiet";

export type Gesture = "click" | "doubleClick" | "scrollUp" | "scrollDown";

export type Effect =
  | { kind: "send"; frame: string }
  | { kind: "startMic" }
  | { kind: "stopMic" }
  | { kind: "exit" }
  /** Reconnect to the bridge now instead of waiting out the backoff. */
  | { kind: "reconnect" };

export interface DispatchResult { state: AppState; effects: Effect[]; }

/**
 * Open a chat. Re-opening the chat that was already open (back from the list) keeps its
 * running turn and queue: Hermes is still answering it, and a tap must still queue rather
 * than interrupt. Another chat starts idle; the bridge drops the old chat's queue.
 */
const enterSession = (s: AppState, active: string | null): AppState => {
  const same = active !== null && active === s.sessions.active;
  return {
    ...s, screen: "session", phase: "idle", stream: [], pending: null,
    turn: same ? s.turn : "idle",
    scrollLine: null, queued: same ? s.queued : [],
    history: { loadingFor: active, failedFor: null },
    sessions: { ...s.sessions, active },
  };
};

/**
 * Taps that land this soon after a transcript appears are ignored. A double tap cancels a
 * recording or a transcription but sends at review, so one aimed at "cancel" that lands
 * just after the transcript arrived would send it; so would the second of two impatient taps.
 */
export const REVIEW_GRACE_MS = 700;

/**
 * The session ids of the rows currently DISPLAYED, captured at render time.
 * `ids[i]` is the session for row `i`, or null for the ＋New row.
 *
 * A tap arrives as an index into what is on screen, and the list re-sorts by
 * recency whenever a `sessions` frame lands — so the index has to be resolved
 * against the snapshot the wearer was looking at, not against live state.
 */
export interface ListSnapshot {
  ids: (string | null)[];
  /** The session-list page that was drawn, when the snapshot is the session list. */
  page?: number;
}

const toList = (s: AppState): AppState => ({ ...s, screen: "list", models: { ...s.models, provider: null } });

/** A tap while offline: there is nothing to send to, so try the connection again. */
function reconnect(s: AppState): DispatchResult {
  return { state: s, effects: isAuthFailed(s) ? [] : [{ kind: "reconnect" }] };
}

function dispatchPicker(s: AppState, g: Gesture, index?: number, shown?: ListSnapshot): DispatchResult {
  const back = (): DispatchResult => s.screen === "models"
    ? { state: { ...s, screen: "providers", models: { ...s.models, provider: null } }, effects: [] }
    : { state: toList(s), effects: [] };
  if (g === "doubleClick") return { state: toList(s), effects: [] };
  if (g !== "click") return { state: s, effects: [] };
  const i = index ?? 0;
  const id = shown?.ids[i] ?? null;
  if (s.screen === "models" && (id === MORE_ROW_ID || id === NEWER_ROW_ID)) {
    const from = shown?.page ?? s.modelsPage;
    return { state: { ...s, modelsPage: Math.max(0, from + (id === MORE_ROW_ID ? 1 : -1)) }, effects: [] };
  }
  if (i === 0) return back();
  if (!id) return { state: s, effects: [] };
  if (s.screen === "providers") {
    return { state: { ...s, screen: "models", modelsPage: 0, models: { ...s.models, provider: id } }, effects: [] };
  }
  const provider = s.models.provider;
  if (!provider) return { state: s, effects: [] };
  return {
    state: {
      ...toList(s),
      models: { ...s.models, provider: null, switching: true, note: "", requested: { provider, model: id }, failed: "" },
    },
    effects: [{ kind: "send", frame: modelSet(provider, id) }],
  };
}

/**
 * `bodyEnd`: one past the last wrapped line the thread body on the glasses actually holds.
 * The body isn't redrawn for reply text below the screen, so it can hold fewer lines than
 * the thread has; a swipe past its bottom continues from what the wearer actually saw.
 */
export function dispatch(s: AppState, g: Gesture, index?: number, shown?: ListSnapshot, bodyEnd?: number): DispatchResult {
  // A gesture in a chat acknowledges the last error. The list has no status bar to show one
  // in, so a notice raised there (an out-of-date bridge, on connecting) waits for the chat.
  if (s.notice && s.screen === "session") s = { ...s, notice: "" };
  if (s.screen === "providers" || s.screen === "models") return dispatchPicker(s, g, index, shown);
  if (s.screen === "list") {
    if (!s.sessionsLoaded) {
      return g === "click" && !isConnected(s) ? reconnect(s) : { state: s, effects: [] };
    }
    if (g === "click") {
      const i = index ?? 0; // proto3 omits index 0 → undefined means the ＋New row
      // Falls back to live state when no snapshot is supplied, so existing
      // callers keep their current behaviour.
      const view = shown ?? buildListView(s);
      if (i === 0 && view.ids[0] === null) {
        return { state: enterSession(s, null), effects: [{ kind: "send", frame: sessionsNew() }] };
      }
      const id = view.ids[i] ?? null;
      if (id === OFFLINE_ROW_ID) return reconnect(s);
      if (id === MORE_ROW_ID || id === NEWER_ROW_ID) {
        const from = view.page ?? s.listPage;
        const page = Math.max(0, from + (id === MORE_ROW_ID ? 1 : -1));
        return { state: { ...s, listPage: page }, effects: [] };
      }
      if (id === MODEL_ROW_ID) {
        if (s.models.switching) return { state: s, effects: [] };
        return {
          state: { ...s, screen: "providers", models: { ...s.models, provider: null } },
          effects: [{ kind: "send", frame: modelsList() }],
        };
      }
      if (!id) return { state: s, effects: [] };
      return { state: enterSession(s, id), effects: [{ kind: "send", frame: sessionsSwitch(id) }] };
    }
    if (g === "doubleClick") return { state: s, effects: [{ kind: "exit" }] };
    return { state: s, effects: [] };
  }
  // screen === "session"
  if (s.phase === "idle") {
    // Offline, a recording would go nowhere and sit on "transcribing…".
    if (g === "click" && !isConnected(s)) return reconnect(s);
    // The chat did not open (or its history did not load): ask again rather than
    // record into it, since the bridge may still have another chat open.
    if (g === "click" && isHistoryUnavailable(s) && s.sessions.active) {
      const id = s.sessions.active;
      return {
        state: { ...s, history: { loadingFor: id, failedFor: null } },
        effects: [{ kind: "send", frame: sessionsSwitch(id) }],
      };
    }
    if (g === "click") {
      return { state: { ...s, phase: "recording", scrollLine: null, recordingSince: Date.now() }, effects: [{ kind: "startMic" }] };
    }
    if (g === "doubleClick") return { state: { ...s, screen: "list", phase: "idle", pending: null }, effects: [{ kind: "send", frame: sessionsList() }] };
    // The firmware scrolls the body itself and only reports a swipe at the top or
    // bottom edge; these move the window it scrolls (see ui/stream.ts).
    if (g === "scrollUp") {
      const prev = scrollUpLine(threadItems(s), s.scrollLine);
      return prev === s.scrollLine ? { state: s, effects: [] } : { state: { ...s, scrollLine: prev }, effects: [] };
    }
    if (g === "scrollDown") {
      const next = scrollDownLine(threadItems(s), s.scrollLine, bodyEnd);
      return next === s.scrollLine ? { state: s, effects: [] } : { state: { ...s, scrollLine: next }, effects: [] };
    }
    return { state: s, effects: [] };
  }
  if (s.phase === "recording") {
    if (g === "click") return { state: { ...s, phase: "transcribing" }, effects: [{ kind: "stopMic" }] };
    if (g === "doubleClick") return { state: { ...s, phase: "idle" }, effects: [{ kind: "stopMic" }] };
    return { state: s, effects: [] };
  }
  if (s.phase === "transcribing") {
    if (g === "doubleClick") return { state: { ...s, phase: "idle" }, effects: [] };
    return { state: s, effects: [] };
  }
  if (s.phase === "review") {
    // Tap sends; so does a double tap, which while Hermes is busy means "send now".
    const send = g === "click" || g === "doubleClick";
    if (send && Date.now() - s.reviewSince < REVIEW_GRACE_MS) return { state: s, effects: [] };
    // Sending while offline would drop the message and leave "thinking…" forever.
    if (send && s.pending && !isConnected(s)) return reconnect(s);
    if (send && s.pending && canQueue(s)) {
      // Hermes is answering: a tap waits for that turn, a double tap stops it and goes next.
      // Shown as queued until the bridge says it started (turn.start).
      const text = s.pending.transcript;
      const now = g === "doubleClick";
      return {
        state: {
          ...s, pending: null, phase: "idle", scrollLine: null,
          queued: now ? [text, ...s.queued] : [...s.queued, text],
        },
        effects: [{ kind: "send", frame: textMsg(text, now ? "now" : "queue") }],
      };
    }
    if (send && s.pending) {
      const text = s.pending.transcript;
      return {
        state: { ...s, stream: [...s.stream, { kind: "user", text }], pending: null, phase: "idle", turn: "thinking", scrollLine: null },
        effects: [{ kind: "send", frame: textMsg(text) }],
      };
    }
    if (g === "scrollDown") return { state: { ...s, pending: null, phase: "idle" }, effects: [] };
    return { state: s, effects: [] };
  }
  return { state: s, effects: [] };
}
