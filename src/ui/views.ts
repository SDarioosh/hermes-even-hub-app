import type { EvenAppBridge } from "@evenrealities/even_hub_sdk";
import type { AppState, StreamItem } from "../state/store";
import { barText, connDot, isHistoryLoading } from "../state/store";
import { IDS, setText, showListPage, showLoadingPage } from "./render";
import { LOADING_SESSIONS_ROW, fitRow, orderedSessions, sessionListRows, truncateTitle } from "./session-list";
import { currentThreadViewport } from "./stream";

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
export const NEWER_ROW_ID = "\u0000newer";
export const NEWER_ROW = "< Newer";
/** The glasses list holds at most 20 rows (SDK limit). */
export const LIST_MAX_ROWS = 20;

export function buildListView(s: AppState, nowSeconds?: number): ListView {
  if (!s.sessionsLoaded) return { rows: [LOADING_SESSIONS_ROW], ids: [null] };
  const [newRow, ...sessionRows] = sessionListRows(s.sessions.items, s.sessions.active, nowSeconds);
  const sessionIds = orderedSessions(s.sessions.items).map((i) => i.id);
  const head = s.modelsSupported
    ? { rows: [newRow, modelRowText(s)], ids: [null, MODEL_ROW_ID] as (string | null)[] }
    : { rows: [newRow], ids: [null] as (string | null)[] };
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
    return {
      rows: [BACK_ROW, ...p.models.map((id) =>
        fitRow(id, cur && cur.provider === p.slug && cur.model === id ? "● " : "  "))],
      ids: [null, ...p.models],
    };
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
  return s.screen !== "session";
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
  const status = s.conn === "connected"
    ? "waiting for session list"
    : s.conn;
  return `loading sessions...\n${status}`;
}

export async function renderSession(bridge: EvenAppBridge, s: AppState): Promise<void> {
  const active = s.sessions.items.find((i) => i.id === s.sessions.active);
  const title = active && active.title.trim() ? truncateRow(active.title) : "Hermes";
  await setText(bridge, IDS.header, title);
  await setText(bridge, IDS.dot, connDot(s.conn));

  const body = isHistoryLoading(s)
    ? "loading session..."
    : displayThreadItems(s).length === 0
      ? "tap to speak"
      : threadViewportText(s);
  await setText(bridge, IDS.body, body);

  await setText(bridge, IDS.status, statusText(s));
}

function threadViewportText(s: AppState): string {
  return currentThreadViewport(displayThreadItems(s), s.scrollPage).content;
}

function displayThreadItems(s: AppState): StreamItem[] {
  if (s.phase === "review" && s.pending) {
    return [...s.stream, { kind: "user", text: s.pending.transcript }];
  }
  return s.stream;
}

function statusText(s: AppState): string {
  const base = barText(s);
  const items = displayThreadItems(s);
  if (s.phase !== "idle" || items.length === 0) return base;

  const viewport = currentThreadViewport(items, s.scrollPage);
  return viewport.total > 1 ? `${base} · ${viewport.index + 1}/${viewport.total}` : base;
}
