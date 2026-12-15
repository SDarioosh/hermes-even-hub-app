import { waitForEvenAppBridge, OsEventTypeList } from "@evenrealities/even_hub_sdk";
import "./style.css";
import { loadBridgeDefaults } from "./config";
import { BridgeClient } from "./net/ws-client";
import {
  AUTO_SEND_MS, MAX_RECORDING_MS, addGatekeeperPrompt, autoSendEligible, connectionLost, dropPrompt, initialState, reduce,
  type AppState,
} from "./state/store";
import { GatekeeperClient, defaultGatekeeperUrl, normalizeGatekeeperUrl, type GatekeeperDecision, type KeyStore } from "./net/gatekeeper";
import {
  createLoadingStartup, createSetupStartup, showListPage, showLoadingPage, showPromptPage, showPromptTextPage,
  showSessionPage, shownThreadWindow,
} from "./ui/render";
import { buildPromptView, promptFullText } from "./ui/prompt";
import { loadingText, renderSession, buildListView, buildScreenView, isListScreen, type ListView } from "./ui/views";
import { sameRowsIgnoringAge } from "./ui/session-list";
import { renderPhoneSetup, type GatekeeperPhoneState } from "./ui/phone";
import { routeEvent, type ListSelection } from "./input/router";
import { dispatch, dispatchMenu, type Gesture, type Effect, type DispatchResult } from "./input/dispatch";
import { modelsList, profilesList, sessionsList, sessionsSwitch } from "./protocol";
import { serializeLatest } from "./util/coalesce";
import { createCapture } from "./audio/capture";
import {
  loadConnectionProfile,
  saveConnectionProfile,
  updateActiveSession,
  validateConnectionProfile,
  type ConnectionProfile,
} from "./storage/persist";

const fireAndForget = (p: Promise<unknown>): void => { void p.catch(() => {}); };

/**
 * How long after a scroll the list is treated as "being read", and rebuilds are
 * held back. Long enough to page through a full list without being yanked to
 * the top by an incoming `sessions` frame.
 */
const LIST_SCROLL_GRACE_MS = 8_000;

/** Longer than the bridge's 30 s wait for Hermes's /model reply. */
const MODEL_SWITCH_TIMEOUT_MS = 35_000;

async function boot(): Promise<void> {
  const root = document.querySelector<HTMLElement>("#app");
  if (!root) throw new Error("Missing #app root");

  const bridge = await waitForEvenAppBridge();
  const defaults = loadBridgeDefaults();
  let profile = await loadConnectionProfile(bridge);
  // Dev only (the simulator has no way to fill the phone form): connect with the
  // .env.local defaults when no profile is saved. Never in a packed build.
  if (!profile && import.meta.env.DEV && import.meta.env.VITE_BRIDGE_AUTOCONNECT === "1"
      && defaults.url && defaults.token) {
    profile = { url: defaults.url, token: defaults.token, updatedAt: Date.now() };
  }
  let state: AppState = initialState();
  let phoneErrors: string[] = [];
  let glassesView: "setup" | "list" = profileIsReady(profile) ? "list" : "setup";
  let shownList: ListView = buildListView(state);
  let visibleListRows = shownList.rows;
  /** When the wearer last scrolled the list — a rebuild while reading is hostile. */
  let lastListScrollAt = 0;
  /** Whether the list page is the one currently built on the glasses. */
  let listRendered = false;
  /**
   * Which page the glasses hold now, besides the list: the chat, or a prompt card (keyed by
   * what it shows, since a list can't update in place). Server frames can switch between
   * them (a prompt arrives, or ends), not only gestures.
   */
  let builtPage = "";
  /** The prompt card's rows as drawn: a tap resolves against them. */
  let shownPrompt: ListView = { rows: [], ids: [] };
  let helloOk = false;
  /** The phone's Gatekeeper section. Gatekeeper is optional: unpaired, nothing of it runs. */
  let gk: GatekeeperPhoneState = { url: "", paired: false, status: "off", open: false };
  let gkPairing: AbortController | null = null;
  let sessionsRetryTimer: ReturnType<typeof setTimeout> | undefined;

  if (glassesView === "list") {
    await createLoadingStartup(bridge);
  } else {
    state = { ...state, conn: "not configured" };
    await createSetupStartup(bridge);
  }

  const renderQueue = serializeLatest(async (s: AppState) => {
    if (glassesView === "setup") return;
    if (isListScreen(s)) {
      if (s.screen === "list" && !s.sessionsLoaded) {
        builtPage = "";
        await showLoadingPage(bridge, loadingText(s));
        return;
      }
      const next = buildScreenView(s);
      // A list cannot be updated in place, so every render is a full rebuild —
      // and a rebuild throws away the native scroll position and selection.
      // Two guards, because `sessions` frames arrive on their own schedule and
      // would otherwise yank the wearer back to the top mid-scroll:
      //   1. identical rows (age labels aside) → nothing to show, skip
      //   2. scrolled in the last few seconds → they are reading, defer
      const unchanged = sameRowsIgnoringAge(next.rows, shownList.rows);
      const browsing = Date.now() - lastListScrollAt < LIST_SCROLL_GRACE_MS;
      if (listRendered && (unchanged || browsing)) return;

      // Only adopt the snapshot when it is actually drawn — a tap resolves
      // against it, so a stale one would open the wrong row.
      shownList = next;
      visibleListRows = next.rows;
      listRendered = true;
      builtPage = "";
      await showListPage(bridge, next.rows);
      return;
    }
    listRendered = false;
    if (s.screen === "prompt") {
      const view = buildPromptView(s);
      if (view && builtPage !== `prompt:${view.key}`) {
        builtPage = `prompt:${view.key}`;
        shownPrompt = { rows: view.rows, ids: view.ids };
        await showPromptPage(bridge, view.text, view.rows);
      }
      return;
    }
    if (s.screen === "promptText") {
      const text = promptFullText(s);
      if (builtPage !== `promptText:${text}`) {
        builtPage = `promptText:${text}`;
        await showPromptTextPage(bridge, text);
      }
      return;
    }
    if (builtPage !== "session") {
      builtPage = "session";
      await showSessionPage(bridge);
    }
    await renderSession(bridge, s);
  });

  /**
   * While recording, redraw once a second so the bar's clock runs, and stop the recording
   * at MAX_RECORDING_MS exactly as letting go (or a tap) would: it is transcribed, not thrown
   * away. While a transcript is under review, count down to sending it by itself (AUTO_SEND_MS).
   */
  let ticker: ReturnType<typeof setInterval> | undefined;
  let tickerPhase: AppState["phase"] | undefined;
  const syncRecordingTicker = (s: AppState): void => {
    const want = s.phase === "recording" || autoSendEligible(s) ? s.phase : undefined;
    if (want === tickerPhase) return;
    clearInterval(ticker);
    ticker = undefined;
    tickerPhase = want;
    if (!want) return;
    ticker = setInterval(() => {
      if (state.phase !== want || (want === "review" && !autoSendEligible(state))) return syncRecordingTicker(state);
      if (want === "recording") {
        if (Date.now() - state.recordingSince >= MAX_RECORDING_MS) fireAndForget(applyGesture(state.held ? "longRelease" : "click"));
        else renderQueue(state);
      } else if (Date.now() - state.reviewSince >= AUTO_SEND_MS) {
        fireAndForget(applyGesture("click"));
      } else renderQueue(state);
    }, want === "review" ? 500 : 1000);
  };

  const scheduleRender = (s: AppState): void => {
    syncRecordingTicker(s);
    renderQueue(s);
  };

  const renderPhone = (): void => {
    renderPhoneSetup(root, {
      profile,
      defaults,
      status: state.conn,
      errors: phoneErrors,
      // Before pairing, offer Gatekeeper on the bridge's machine, so pairing is one tap.
      gatekeeper: gk.paired || gk.url ? gk : { ...gk, url: defaultGatekeeperUrl(profile?.url || defaults.url) },
    }, {
      onSaveConnect: (url, token) => {
        fireAndForget(saveAndConnect(url, token));
      },
      onDisconnect: () => {
        client.disconnect();
      },
      gatekeeper: {
        onUrlInput: (url) => { gk = { ...gk, url }; },
        onToggle: (open) => { gk = { ...gk, open }; },
        onPair: (url) => { fireAndForget(pairGatekeeper(url)); },
        onCancel: () => {
          gkPairing?.abort();
          gkPairing = null;
          gk = { ...gk, status: gatekeeper.getStatus(), code: undefined, fingerprint: undefined };
          renderPhone();
        },
        onForget: () => {
          fireAndForget(gatekeeper.forget().then(() => {
            gk = { url: "", paired: false, status: "off", open: true };
            renderPhone();
          }));
        },
      },
    });
  };

  const setStatus = (conn: string): void => {
    state = { ...state, conn };
    if (conn !== "connected") {
      // Whatever was recording or transcribing went to the socket that just dropped.
      if (state.phase === "recording") void capture.stop();
      state = connectionLost(state);
    }
    scheduleRender(state);
    renderPhone();
  };

  const persistActiveSession = (activeSession: string | null): void => {
    if (!profile) return;
    fireAndForget(updateActiveSession(bridge, profile, activeSession).then((next) => {
      profile = next;
      renderPhone();
    }));
  };

  /**
   * Ask for the chat list again until it comes: after 2 s, then waiting twice as long each time
   * up to a minute, so a bridge that never answers isn't asked every 2 s all day.
   */
  const startSessionsRetry = (): void => {
    if (sessionsRetryTimer) return;
    let wait = 2000;
    const again = (): void => {
      sessionsRetryTimer = setTimeout(() => {
        if (helloOk && !state.sessionsLoaded) client.send(sessionsList());
        wait = Math.min(wait * 2, 60_000);
        again();
      }, wait);
    };
    again();
  };

  const stopSessionsRetry = (): void => {
    clearTimeout(sessionsRetryTimer);
    sessionsRetryTimer = undefined;
  };

  const client = new BridgeClient({
    onMessage: (m) => {
      // The phone's radio is awake for this frame: Gatekeeper checks its own connection now,
      // if that is due, so the two connections don't wake the phone separately.
      gatekeeper.nudge();
      state = reduce(state, m);
      scheduleRender(state);
      if (m.t === "hello.ok") {
        helloOk = true;
        // Reconnected inside a chat: reload it (the reducer kept it and marked it loading).
        const active = state.sessions.active;
        if (state.screen === "session" && active && state.history.loadingFor === active) {
          client.send(sessionsSwitch(active));
        }
        client.send(sessionsList());
        startSessionsRetry();
        persistActiveSession(state.sessions.active);
        // Learn the current model for the list's "Model: …" row.
        if (state.modelsSupported) client.send(modelsList());
        // ... and the profile for its row.
        if (state.profilesSupported) client.send(profilesList());
      }
      // A switch finished (or was refused): ask again so the row shows what Hermes now uses.
      if (m.t === "model") client.send(modelsList());
      // A refused profile switch started no chat: show the list again.
      if (m.t === "profile" && !m.ok) client.send(sessionsList());
      // Each profile has its own model for new chats: re-read it, or the Model row keeps
      // showing the previous profile's (and after a refusal, the row we blanked).
      if (m.t === "profile" && state.modelsSupported) client.send(modelsList());
      if (m.t === "sessions") stopSessionsRetry();
      if (m.t === "active") persistActiveSession(m.id);
    },
    onStatus: setStatus,
  });
  const capture = createCapture(bridge, client);

  /**
   * Check both connections now: the app came back to the front, or the phone's network changed.
   * Lets them retry rarely while nothing happens, and still come back at once when it matters.
   */
  const wakeConnections = (): void => {
    client.wake();
    gatekeeper.wake();
  };
  window.addEventListener("online", wakeConnections);
  const netInfo = (navigator as { connection?: EventTarget }).connection;
  netInfo?.addEventListener?.("change", wakeConnections);

  // Gatekeeper (optional, src/net/gatekeeper.ts): its own socket, its own storage keys, and
  // nothing shared with the bridge client above. Unpaired, connect() opens nothing.
  const gkStore: KeyStore = {
    get: async (key) => (await bridge.getLocalStorage(`hermes.${key}`)) || null,
    set: async (key, value) => { await bridge.setLocalStorage(`hermes.${key}`, value); },
  };
  const gatekeeper = new GatekeeperClient({
    store: gkStore,
    onPrompt: (p) => {
      state = addGatekeeperPrompt(state, p);
      scheduleRender(state);
    },
    onDone: (id) => {
      state = dropPrompt(state, id);
      scheduleRender(state);
    },
    onStatus: (status) => {
      if (gk.status === "pairing") return;
      gk = { ...gk, status, error: status.startsWith("error:") ? status.slice("error: ".length) : undefined };
      renderPhone();
    },
  });

  async function pairGatekeeper(raw: string): Promise<void> {
    const base = normalizeGatekeeperUrl(raw);
    if (!base) {
      gk = { ...gk, error: "Gatekeeper URL must start with https://" };
      renderPhone();
      return;
    }
    gkPairing?.abort();
    const ctl = new AbortController();
    gkPairing = ctl;
    gk = { ...gk, url: base, status: "pairing", error: undefined, code: undefined, fingerprint: undefined, open: true };
    renderPhone();
    try {
      await gatekeeper.pair(base, (code, fingerprint) => {
        if (gkPairing !== ctl) return;
        gk = { ...gk, code, fingerprint };
        renderPhone();
      }, { signal: ctl.signal });
      if (gkPairing !== ctl) return;
      gk = { ...gk, paired: true, status: gatekeeper.getStatus(), code: undefined, fingerprint: undefined };
    } catch (err) {
      if (gkPairing !== ctl) return;
      gk = { ...gk, status: gatekeeper.getStatus(), code: undefined, fingerprint: undefined,
        error: err instanceof Error ? err.message : String(err) };
    } finally {
      if (gkPairing === ctl) gkPairing = null;
    }
    renderPhone();
  }

  /** An answer that couldn't be sent puts its card back, and the bar says why. */
  async function answerGatekeeper(id: string, decision: GatekeeperDecision): Promise<void> {
    if (await gatekeeper.answer(id, decision)) return;
    const p = gatekeeper.promptFor(id);
    if (!p) return;
    state = { ...addGatekeeperPrompt(state, p), notice: "Gatekeeper offline, answer not sent" };
    scheduleRender(state);
  }

  async function saveAndConnect(url: string, token: string): Promise<void> {
    const candidate: ConnectionProfile = {
      url,
      token,
      activeSession: profile?.activeSession,
      updatedAt: Date.now(),
    };
    const validation = validateConnectionProfile(candidate);
    if (!validation.valid) {
      phoneErrors = validation.errors;
      setStatus("not configured");
      return;
    }

    phoneErrors = [];
    profile = await saveConnectionProfile(bridge, candidate);
    if (glassesView === "setup") {
      glassesView = "list";
      await showLoadingPage(bridge, loadingText(state));
    }
    helloOk = false;
    client.connect(profile);
    renderPhone();
  }

  renderPhone();
  if (profileIsReady(profile)) {
    helloOk = false;
    client.connect(profile);
  }
  // After the bridge, and not awaited: Gatekeeper can never hold up or break startup.
  fireAndForget((async () => {
    const paired = await gatekeeper.isPaired();
    gk = { ...gk, paired, url: paired ? await gatekeeper.pairedUrl() : gk.url, open: gk.open || paired };
    renderPhone();
    await gatekeeper.connect();
  })());

  function runEffect(e: Effect): void {
    if (e.kind === "send") client.send(e.frame);
    else if (e.kind === "startMic") void capture.start();
    else if (e.kind === "stopMic") void capture.stop();
    else if (e.kind === "exit") bridge.shutDownPageContainer(1);
    else if (e.kind === "reconnect") client.retryNow();
    else if (e.kind === "gatekeeper") fireAndForget(answerGatekeeper(e.id, e.decision));
  }

  function selectedListIndex(selection?: ListSelection): number | undefined {
    if (selection?.index !== undefined) return selection.index;
    if (selection?.name !== undefined) {
      const rows = state.screen === "prompt" ? shownPrompt.rows : visibleListRows;
      const index = rows.indexOf(selection.name);
      return index >= 0 ? index : -1;
    }
    return undefined;
  }

  async function applyGesture(g: Gesture, index?: number): Promise<void> {
    if (glassesView === "setup") {
      if (g === "doubleClick") bridge.shutDownPageContainer(1);
      return;
    }

    const prevScreen = state.screen;
    if (isListScreen(state) && (g === "scrollUp" || g === "scrollDown")) lastListScrollAt = Date.now();

    // Resolve the tap against what is ON SCREEN — the list re-sorts underneath us.
    const wasSwitching = state.models.switching;
    const prevPage = pageKey(state);
    const shown = state.screen === "prompt" ? shownPrompt : shownList;
    const r = dispatch(state, g, index, shown, shownThreadWindow(bridge)?.endLine);
    await applyResult(r, prevScreen, prevPage, wasSwitching);
  }

  async function applyMenu(itemId: number): Promise<void> {
    if (glassesView === "setup") return;
    const prevScreen = state.screen;
    const prevPage = pageKey(state);
    const wasSwitching = state.models.switching;
    await applyResult(dispatchMenu(state, itemId), prevScreen, prevPage, wasSwitching);
  }

  async function applyResult(r: DispatchResult, prevScreen: AppState["screen"], prevPage: string, wasSwitching: boolean): Promise<void> {
    state = r.state;
    if (state.models.switching && !wasSwitching) armSwitchTimeout();
    for (const e of r.effects) runEffect(e);
    if (isListScreen(state) && state.screen === prevScreen && pageKey(state) !== prevPage) {
      // A page turn is the wearer's own action: draw it now, past the scroll grace.
      shownList = buildScreenView(state);
      visibleListRows = shownList.rows;
      listRendered = true;
      builtPage = "";
      await showListPage(bridge, visibleListRows);
    }
    if (state.screen !== prevScreen) {
      // A scroll on the previous screen must not hold back this one's first update.
      lastListScrollAt = 0;
      if (isListScreen(state)) {
        shownList = buildScreenView(state);
        visibleListRows = shownList.rows;
        listRendered = true;
        builtPage = "";
        await showListPage(bridge, visibleListRows);
      }
      else if (state.screen === "session" && builtPage !== "session") {
        listRendered = false;
        builtPage = "session";
        await showSessionPage(bridge);
      }
      // A prompt page is drawn by the render below (it rebuilds whenever its rows change).
    }
    scheduleRender(state);
  }

  /** A switch whose answer never comes (lost frame, bridge restart) must not lock the row. */
  let switchTimer: ReturnType<typeof setTimeout> | undefined;
  function armSwitchTimeout(): void {
    clearTimeout(switchTimer);
    switchTimer = setTimeout(() => {
      if (!state.models.switching) return;
      state = { ...state, models: { ...state.models, switching: false, note: "no answer from Hermes" } };
      client.send(modelsList());
      scheduleRender(state);
    }, MODEL_SWITCH_TIMEOUT_MS);
  }

  let torn = false;
  function teardown(): void {
    if (torn) return;
    torn = true;
    off();
    window.removeEventListener("online", wakeConnections);
    netInfo?.removeEventListener?.("change", wakeConnections);
    clearTimeout(switchTimer);
    clearInterval(ticker);
    void capture.stop();
    stopSessionsRetry();
    client.disconnect();
    gkPairing?.abort();
    gatekeeper.disconnect();
  }

  const off = bridge.onEvenHubEvent((e) => {
    capture.handleEvent(e);
    const et = e.sysEvent?.eventType ?? e.listEvent?.eventType ?? e.textEvent?.eventType;
    if (et === OsEventTypeList.FOREGROUND_ENTER_EVENT) {
      wakeConnections();
      return;
    }
    if (et === OsEventTypeList.FOREGROUND_EXIT_EVENT) {
      if (profile) fireAndForget(updateActiveSession(bridge, profile, state.sessions.active ?? ""));
      // Leaving the app must not leave the microphone streaming in the background.
      if (state.phase === "recording") {
        void capture.stop();
        state = { ...state, phase: "idle" };
        scheduleRender(state);
      }
      return;
    }
    if (et === OsEventTypeList.SYSTEM_EXIT_EVENT || et === OsEventTypeList.ABNORMAL_EXIT_EVENT) {
      teardown();
      return;
    }
    routeEvent(e, {
      onClick: (selection) => { fireAndForget(applyGesture("click", selectedListIndex(selection))); },
      onDoubleClick: () => { fireAndForget(applyGesture("doubleClick")); },
      onScrollUp: () => { fireAndForget(applyGesture("scrollUp")); },
      onScrollDown: () => { fireAndForget(applyGesture("scrollDown")); },
      onLongPress: () => { fireAndForget(applyGesture("longPress")); },
      onLongRelease: () => { fireAndForget(applyGesture("longRelease")); },
      onMenu: (itemId) => { fireAndForget(applyMenu(itemId)); },
    });
  });

  window.addEventListener("beforeunload", teardown);
  console.log("[glasses] ready");
}

/** Which page of a paged list (sessions, or a provider's models) is shown. */
function pageKey(s: AppState): string {
  return `${s.listPage}:${s.modelsPage}:${s.projectOpen}:${s.projectPage}`;
}

function profileIsReady(profile: ConnectionProfile | null): profile is ConnectionProfile {
  return !!profile && validateConnectionProfile(profile).valid;
}

boot().catch((err) => console.error("[glasses] boot failed", err));
