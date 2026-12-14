import {
  canQueue, currentPrompt, dropPrompt, isAnswering, isAuthFailed, isConnected, isHistoryUnavailable,
  isReadOnly, MIN_HOLD_MS, showNextPrompt, type AppState,
} from "../state/store";
import { modelSet, modelsList, profileSet, profilesList, promptReply, queueNowMsg, sessionsNew, sessionsSwitch, stopMsg, textMsg, sessionsList } from "../protocol";
import { MENU } from "../ui/render";
import { READ_ROW_ID, SPEAK_ROW_ID, SKIP_CHOICE, promptPages, rowChoice } from "../ui/prompt";
import { scrollDownLine, scrollUpLine } from "../ui/stream";
import { MODEL_ROW_ID, MORE_ROW_ID, PROFILE_ROW_ID, NEWER_ROW_ID, NEW_IN_PROJECT_ROW_ID, OFFLINE_ROW_ID, buildListView, buildProjectView, rowProject } from "../ui/views";
import { threadItems } from "../ui/quiet";
import { WINDOW_CHOICE, WINDOW_SURE_CHOICE, armWindow, type GatekeeperDecision } from "../net/gatekeeper";

export type Gesture = "click" | "doubleClick" | "scrollUp" | "scrollDown" | "longPress" | "longRelease";

export type Effect =
  | { kind: "send"; frame: string }
  | { kind: "startMic" }
  | { kind: "stopMic" }
  | { kind: "exit" }
  /** Reconnect to the bridge now instead of waiting out the backoff. */
  | { kind: "reconnect" }
  /** Answer a Gatekeeper card: signed and sent on Gatekeeper's own socket, never the bridge's. */
  | { kind: "gatekeeper"; id: string; decision: GatekeeperDecision };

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
    background: same ? s.background : 0,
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

/** Taps this soon after a prompt card appears are ignored: one aimed at the chat would answer it. */
export const PROMPT_GRACE_MS = 700;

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
  if (s.screen === "profiles") {
    if (i === 0) return back();
    if (!id) return { state: s, effects: [] };
    if (!isConnected(s)) return reconnect(s);
    // Only the profile changes: stay on the list, which the bridge refills with that profile's
    // chats. The wearer opens one or taps New session; no chat is started for them.
    return {
      state: {
        ...toList(s),
        sessionsLoaded: false,
        sessions: { ...s.sessions, items: [] },
        projects: [],
        projectOpen: null,
        // The Model row belongs to the profile that is being left; main.ts asks again once
        // the switch is answered, and until then the row shows "…" instead of a wrong name.
        models: { ...s.models, current: null, requested: null, failed: "" },
        profiles: { ...s.profiles, switching: true, failed: "" },
      },
      effects: [{ kind: "send", frame: profileSet(id, false) }],
    };
  }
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

/** One project's chat list: open a chat, start one in the project, page, or go back. */
function dispatchProject(s: AppState, g: Gesture, index?: number, shown?: ListSnapshot): DispatchResult {
  const back: DispatchResult = { state: { ...s, screen: "list", projectOpen: null }, effects: [] };
  if (g === "doubleClick") return back;
  if (g !== "click") return { state: s, effects: [] };
  const view = shown ?? buildProjectView(s);
  const i = index ?? 0;
  const id = view.ids[i] ?? null;
  if (id === MORE_ROW_ID || id === NEWER_ROW_ID) {
    const from = view.page ?? s.projectPage;
    return { state: { ...s, projectPage: Math.max(0, from + (id === MORE_ROW_ID ? 1 : -1)) }, effects: [] };
  }
  if (i === 0 || !id) return back;
  if (id === NEW_IN_PROJECT_ROW_ID) {
    if (!isConnected(s) || !s.projectOpen) return reconnect(s);
    return { state: enterSession(s, null), effects: [{ kind: "send", frame: sessionsNew(undefined, s.projectOpen) }] };
  }
  return { state: enterSession(s, id), effects: [{ kind: "send", frame: sessionsSwitch(id) }] };
}

/**
 * The prompt card. A tap answers with the selected row (or opens the whole text, or starts a
 * spoken answer); a double tap goes back to the chat and leaves the prompt waiting.
 */
function dispatchPrompt(s: AppState, g: Gesture, index?: number, shown?: ListSnapshot): DispatchResult {
  const p = currentPrompt(s);
  if (!p) return { state: { ...s, screen: "session" }, effects: [] };
  if (s.screen === "promptText") {
    // A long text is read page by page: a tap turns the page (a swipe past a page's edge does
    // too), and the tap on the last page goes back to the answers. A double tap goes back
    // at once. Reading it is optional: the answers never wait for it.
    const last = promptPages(p).length - 1;
    if (g === "scrollDown" || (g === "click" && s.promptPage < last)) {
      return s.promptPage < last ? { state: { ...s, promptPage: s.promptPage + 1 }, effects: [] } : { state: s, effects: [] };
    }
    if (g === "scrollUp") return s.promptPage > 0 ? { state: { ...s, promptPage: s.promptPage - 1 }, effects: [] } : { state: s, effects: [] };
    if (g === "click" || g === "doubleClick") {
      return { state: { ...s, screen: "prompt", promptSince: Date.now() }, effects: [] };
    }
    return { state: s, effects: [] };
  }
  if (g === "doubleClick") return { state: { ...s, screen: "session" }, effects: [] };
  if (g !== "click" || Date.now() - s.promptSince < PROMPT_GRACE_MS) return { state: s, effects: [] };
  const id = shown?.ids[index ?? 0] ?? null;
  if (id === READ_ROW_ID) return { state: { ...s, screen: "promptText", promptPage: 0 }, effects: [] };
  if (id === SPEAK_ROW_ID) {
    if (!isConnected(s)) return reconnect(s);
    return {
      state: { ...s, screen: "session", phase: "recording", held: false, answering: p.id, scrollLine: null, recordingSince: Date.now() },
      effects: [{ kind: "startMic" }],
    };
  }
  const choice = rowChoice(id ?? undefined);
  if (choice === null) return { state: s, effects: [] };
  if (p.source === "gatekeeper") {
    // Gatekeeper has its own connection: the bridge being down doesn't stop this answer.
    if (choice === WINDOW_CHOICE) {
      // "Allow root for …" covers commands not shown yet, so the first tap only asks for a second.
      return { state: { ...s, prompts: s.prompts.map((x) => (x.id === p.id ? armWindow(x) : x)) }, effects: [] };
    }
    const decision: GatekeeperDecision | null = choice === WINDOW_SURE_CHOICE ? "window"
      : choice === "allow" || choice === "deny" ? choice : null;
    if (!decision) return { state: s, effects: [] };
    return {
      state: showNextPrompt({ ...dropPrompt(s, p.id), scrollLine: null }),
      effects: [{ kind: "gatekeeper", id: p.id, decision }],
    };
  }
  if (!isConnected(s)) return reconnect(s);
  // A question's answer joins the thread like anything else the wearer said; an approval doesn't.
  const label = p.choices.find((c) => c.id === choice)?.label;
  const said = p.kind === "clarify" && choice !== SKIP_CHOICE && label
    ? [...s.stream, { kind: "user" as const, text: label }] : s.stream;
  return {
    state: showNextPrompt({ ...dropPrompt(s, p.id), stream: said, scrollLine: null }),
    effects: [{ kind: "send", frame: promptReply(p.id, { choice }) }],
  };
}

/**
 * An item of the chat's contextual menu (render.ts MENU). Each does what a gesture elsewhere
 * does, so the menu is a shortcut, never the only way.
 */
export function dispatchMenu(s: AppState, itemId: number): DispatchResult {
  if (s.screen !== "session") return { state: s, effects: [] };
  const stopMic: Effect[] = s.phase === "recording" ? [{ kind: "stopMic" }] : [];
  const calm: AppState = { ...s, phase: "idle", pending: null, notice: "" };
  if (itemId === MENU.stop) {
    if (s.turn === "idle" && !s.queued.length) return { state: { ...calm, notice: "nothing to stop" }, effects: stopMic };
    if (!isConnected(s)) return reconnect(s);
    // The bridge drops the queue and stops the turn; turn.done follows when it has stopped.
    return { state: { ...calm, queued: [] }, effects: [...stopMic, { kind: "send", frame: stopMsg() }] };
  }
  if (itemId === MENU.newChat) {
    if (!isConnected(s)) return reconnect(s);
    return { state: enterSession(calm, null), effects: [...stopMic, { kind: "send", frame: sessionsNew() }] };
  }
  if (itemId === MENU.chats) {
    return { state: { ...calm, screen: "list" }, effects: [...stopMic, { kind: "send", frame: sessionsList() }] };
  }
  if (itemId === MENU.model && s.modelsSupported && !s.models.switching) {
    return {
      state: { ...calm, screen: "providers", models: { ...s.models, provider: null } },
      effects: [...stopMic, { kind: "send", frame: modelsList() }],
    };
  }
  if (itemId === MENU.profile && s.profilesSupported && !s.profiles.switching) {
    return {
      state: { ...calm, screen: "profiles" },
      effects: [...stopMic, { kind: "send", frame: profilesList() }],
    };
  }
  return { state: s, effects: [] };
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
  if (s.screen === "providers" || s.screen === "models" || s.screen === "profiles") return dispatchPicker(s, g, index, shown);
  if (s.screen === "project") return dispatchProject(s, g, index, shown);
  if (s.screen === "prompt" || s.screen === "promptText") return dispatchPrompt(s, g, index, shown);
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
      const project = rowProject(id);
      if (project) return { state: { ...s, screen: "project", projectOpen: project, projectPage: 0 }, effects: [] };
      if (id === PROFILE_ROW_ID) {
        if (s.profiles.switching) return { state: s, effects: [] };
        return { state: { ...s, screen: "profiles" }, effects: [{ kind: "send", frame: profilesList() }] };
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
    // A Gatekeeper card waits: it doesn't need the bridge, so a tap shows it even offline.
    if (g === "click" && !isConnected(s) && s.prompts.some((p) => p.source === "gatekeeper")) {
      return { state: { ...showNextPrompt(s), answering: null }, effects: [] };
    }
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
    // Hermes is waiting on an answer: a tap shows the question rather than starting a message.
    if (g === "click" && s.prompts.length) return { state: { ...showNextPrompt(s), answering: null }, effects: [] };
    // A read-only chat: nothing to record into (the bar says so).
    if (g === "click" && isReadOnly(s)) return { state: s, effects: [] };
    // Queued by accident: a tap sends the most recently queued message now (bridge
    // caps.queueNow) — the running turn stops at its next check and it goes next, ahead of
    // anything still waiting. A tap does nothing here without the cap, as before.
    if (g === "click" && s.queueNowSupported && s.queued.length) {
      const text = s.queued[s.queued.length - 1];
      return {
        state: { ...s, queued: [text, ...s.queued.slice(0, -1)] },
        effects: [{ kind: "send", frame: queueNowMsg() }],
      };
    }
    // Holding the side records; letting go stops (see the recording phase). A tap no longer starts one.
    if (g === "longPress") {
      if (isHistoryUnavailable(s) || s.prompts.length || isReadOnly(s)) return { state: s, effects: [] };
      if (!isConnected(s)) return reconnect(s);
      return { state: { ...s, phase: "recording", held: true, scrollLine: null, recordingSince: Date.now() }, effects: [{ kind: "startMic" }] };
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
    if (s.held) {
      // Let go: transcribe it, unless it was too short to be a message.
      if (g === "longRelease") {
        return Date.now() - s.recordingSince < MIN_HOLD_MS
          ? { state: { ...s, phase: "idle" }, effects: [{ kind: "stopMic" }] }
          : { state: { ...s, phase: "transcribing" }, effects: [{ kind: "stopMic" }] };
      }
      // A stray tap must not end a recording the wearer is still holding.
      if (g === "click") return { state: s, effects: [] };
    }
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
    if (send && s.pending && isAnswering(s) && s.answering) {
      // A spoken answer to Hermes's question: the turn that asked goes on with it.
      const text = s.pending.transcript;
      return {
        state: { ...dropPrompt(s, s.answering), stream: [...s.stream, { kind: "user", text }], pending: null, phase: "idle", answering: null, scrollLine: null },
        effects: [{ kind: "send", frame: promptReply(s.answering, { text }) }],
      };
    }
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
