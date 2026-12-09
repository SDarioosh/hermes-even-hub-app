import type { EvenAppBridge } from "@evenrealities/even_hub_sdk";
import { getTextWidth } from "@evenrealities/pretext";
import type { AppState, StreamItem } from "../state/store";
import { barText, connDot, isAuthFailed, isConnected, isHistoryLoading, isHistoryUnavailable, offlineText } from "../state/store";
import { IDS, setBodyText, setText, setThreadWindow, showListPage, showLoadingPage } from "./render";
import { LOADING_SESSIONS_ROW, fitRow, fitWidth, orderedSessions, sessionListRows, truncateTitle } from "./session-list";
import { THREAD_VIEWPORT_LINES, followStartLine, threadWindow } from "./stream";
import { threadItems } from "./quiet";

export function truncateRow(title: string): string {
  return truncateTitle(title);
}

/**
 * What is on screen, and what each row MEANS.
 *
 * `rows` and `ids` are built together and must stay together: the glasses report
 * a tap as an INDEX into the rows they are currently displaying, and the session
 * list re-sorts by recency underneath us every time a `sessions` frame arrives.
 * Re-deriving the mapping from live state at tap time therefore opens whatever
 * sits at that index NOW, which after any reorder is not the row the wearer
 * touched.
 *
 * `ids[i]` is the session for row `i`, or null for the ＋New row.
 */
export interface ListView {
  rows: string[];
  ids: (string | null)[];
  /** Session list only: the page actually shown (the requested one, clamped). */
  page?: number;
}

/** The id of the "Model: …" row in a ListView; no session id can be this. */
export const MODEL_ROW_ID = "\u0000model";
// ASCII: the glasses font has no arrow glyphs and drops them silently.
export const BACK_ROW = "< Back";

export const MORE_ROW_ID = "\u0000more";
/** Row 0 of the session list while offline: a tap reconnects now. */
export const OFFLINE_ROW_ID = "\u0000offline";
export const NEWER_ROW_ID = "\u0000newer";
export const NEWER_ROW = "< Newer";
export const PREV_MODELS_ROW = "< Previous";
/** The glasses list holds at most 20 rows (SDK limit). */
export const LIST_MAX_ROWS = 20;

export function buildListView(s: AppState, nowSeconds?: number): ListView {
  if (!s.sessionsLoaded) return { rows: [LOADING_SESSIONS_ROW], ids: [null] };
  const [newRow, ...sessionRows] = sessionListRows(s.sessions.items, s.sessions.active, nowSeconds);
  const sessionIds = orderedSessions(s.sessions.items).map((i) => i.id);
  // Offline, a new chat could not be created: the first row says so and reconnects instead.
  const first = isConnected(s)
    ? { row: newRow, id: null }
    : { row: fitRow(offlineText(s), "◌ "), id: OFFLINE_ROW_ID };
  const head = s.modelsSupported
    ? { rows: [first.row, modelRowText(s)], ids: [first.id, MODEL_ROW_ID] as (string | null)[] }
    : { rows: [first.row], ids: [first.id] as (string | null)[] };
  const page = listPageSlice(sessionIds.length, head.rows.length, s.listPage);
  const rows = page.page === 0 ? [...head.rows] : [NEWER_ROW];
  const ids: (string | null)[] = page.page === 0 ? [...head.ids] : [NEWER_ROW_ID];
  rows.push(...sessionRows.slice(page.start, page.end));
  ids.push(...sessionIds.slice(page.start, page.end));
  if (page.end < sessionIds.length) {
    rows.push(`More: ${sessionIds.length - page.end} older…`);
    ids.push(MORE_ROW_ID);
  }
  return { rows, ids, page: page.page };
}

/**
 * Which sessions a list page shows. Page 0 starts with the fixed rows (New, Model); later
 * pages start with "< Newer". A page that is not the last ends with "More…". The page is
 * clamped, so a list that shrank underneath the wearer still shows something.
 */
export function listPageSlice(total: number, headRows: number, requested: number) {
  const firstCap = LIST_MAX_ROWS - headRows;
  const restCap = LIST_MAX_ROWS - 1; // "< Newer"
  const bounds: { start: number; end: number }[] = [];
  let start = 0;
  for (let p = 0; p === 0 || start < total; p++) {
    let cap = p === 0 ? firstCap : restCap;
    if (start + cap < total) cap -= 1; // room for "More…"
    const end = Math.min(total, start + cap);
    bounds.push({ start, end });
    start = end;
  }
  const page = Math.max(0, Math.min(requested, bounds.length - 1));
  return { page, ...bounds[page] };
}

export function modelRowText(s: AppState): string {
  if (s.models.switching) return fitRow("Model: switching…");
  const current = s.models.current?.model;
  const failed = s.models.failed ? " · not switched" : "";
  return fitRow(`Model: ${current || "…"}${failed}`);
}

/**
 * The model picker's two levels, as list rows. Row 0 is always Back; `ids[i]` is
 * the provider slug (providers screen) or model id (models screen) for row `i`,
 * or null for a row that does nothing (Back, loading, a note).
 */
export function buildPickerView(s: AppState): ListView {
  const m = s.models;
  if (!m.loaded) return { rows: [BACK_ROW, "loading models…"], ids: [null, null] };
  if (s.screen === "models") {
    const p = m.providers.find((x) => x.slug === m.provider);
    if (!p) return { rows: [BACK_ROW], ids: [null] };
    const cur = m.current;
    // Long model lists (OpenRouter) page like the session list: Back, then "< Previous".
    const page = listPageSlice(p.models.length, 1, s.modelsPage);
    const shown = p.models.slice(page.start, page.end);
    const rows = [page.page === 0 ? BACK_ROW : PREV_MODELS_ROW, ...shown.map((id) =>
      fitRow(id, cur && cur.provider === p.slug && cur.model === id ? "● " : "  "))];
    const ids: (string | null)[] = [page.page === 0 ? null : NEWER_ROW_ID, ...shown];
    if (page.end < p.models.length) {
      rows.push(`More: ${p.models.length - page.end} more…`);
      ids.push(MORE_ROW_ID);
    }
    return { rows, ids, page: page.page };
  }
  if (m.providers.length === 0) {
    return { rows: [BACK_ROW, fitRow(m.note.split("\n")[0] || "no models available")], ids: [null, null] };
  }
  return {
    rows: [BACK_ROW, ...m.providers.map((p) => fitRow(p.name, p.current ? "● " : "  "))],
    ids: [null, ...m.providers.map((p) => p.slug)],
  };
}

/** Screens drawn as a native list (and resolved through a ListView snapshot). */
export function isListScreen(s: AppState): boolean {
  return s.screen === "list" || s.screen === "providers" || s.screen === "models";
}

export function buildScreenView(s: AppState, nowSeconds?: number): ListView {
  return s.screen === "list" ? buildListView(s, nowSeconds) : buildPickerView(s);
}

export function listRows(s: AppState, nowSeconds?: number): string[] {
  return buildListView(s, nowSeconds).rows;
}

export async function renderList(bridge: EvenAppBridge, s: AppState): Promise<void> {
  if (!s.sessionsLoaded) {
    await showLoadingPage(bridge, loadingText(s));
    return;
  }
  // Lists can't update in place — rebuild the page (glasses-ui).
  await showListPage(bridge, listRows(s));
}

export function loadingText(s: AppState): string {
  return `loading sessions...\n${connectionLine(s.conn)}`;
}

/** The connection state in words for the loading page, without socket jargon. */
function connectionLine(conn: string): string {
  if (conn === "connected") return "waiting for session list";
  if (conn.startsWith("connecting")) return "connecting to Hermes…";
  if (conn.startsWith("error:")) return "token rejected, fix it on the phone";
  return "can't reach Hermes, tap to retry";
}

export async function renderSession(bridge: EvenAppBridge, s: AppState): Promise<void> {
  const active = s.sessions.items.find((i) => i.id === s.sessions.active);
  const title = active && active.title.trim() ? truncateRow(active.title) : "Hermes";
  await setText(bridge, IDS.header, title);
  await setText(bridge, IDS.dot, connDot(s.conn));

  // Offline, a chat that is still loading will not load until the bridge is back.
  if (isHistoryLoading(s)) await setBodyText(bridge, isConnected(s) ? "loading session..." : offlineBody(s));
  else if (displayThreadItems(s).length === 0) await setBodyText(bridge, emptyBody(s));
  else await setThreadWindow(bridge, threadViewportWindow(s), THREAD_VIEWPORT_LINES);

  await setText(bridge, IDS.status, statusText(s));
}

/** The status bar says what a tap does; the body says what is wrong. */
function offlineBody(s: AppState): string {
  return isAuthFailed(s) ? "the bridge rejected the token" : "can't reach Hermes";
}

function emptyBody(s: AppState): string {
  if (!isConnected(s)) return offlineBody(s);
  if (isHistoryUnavailable(s)) return "couldn't load this chat\ntap to retry";
  return "tap to speak";
}

function threadViewportWindow(s: AppState) {
  // Review shows the pending transcript at the bottom, so it always follows.
  return threadWindow(displayThreadItems(s), s.phase === "idle" ? s.scrollLine : null);
}

function displayThreadItems(s: AppState): StreamItem[] {
  const items = threadItems(s);
  if (s.phase === "review" && s.pending) {
    return [...items, { kind: "user", text: s.pending.transcript }];
  }
  return items;
}

/** The status bar is one line: a long error would wrap out of sight, so cut it to fit. */
const STATUS_WIDTH_PX = 568;

export function statusText(s: AppState): string {
  const base = barText(s);
  if (!isReadingHistory(s)) return fitWidth(base, STATUS_WIDTH_PX);
  const suffix = " · history";
  return fitWidth(base, STATUS_WIDTH_PX - getTextWidth(suffix)) + suffix;
}

/** Scrolled above where following would show (moving within the latest reply isn't history). */
function isReadingHistory(s: AppState): boolean {
  if (s.phase !== "idle" || s.scrollLine === null) return false;
  return s.scrollLine < followStartLine(threadItems(s));
}
