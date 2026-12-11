import { getTextWidth } from "@evenrealities/pretext";
import type { SessionItem } from "../protocol";

export const NEW_SESSION_ROW = "＋ New session";
export const LOADING_SESSIONS_ROW = "loading sessions...";

const LIST_ROW_WIDTH_PX = 576;
const SESSION_HEADER_WIDTH_PX = 540;
const MAX_ITEM_CHARS = 64;
const MAX_ITEM_BYTES = 63;
const ELLIPSIS = "…";
const utf8 = new TextEncoder();

function activityTime(updated: number): number {
  return Number.isFinite(updated) ? updated : 0;
}

export function orderedSessions(items: SessionItem[]): SessionItem[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const byUpdated = activityTime(b.item.updated) - activityTime(a.item.updated);
      return byUpdated || a.index - b.index;
    })
    .map(({ item }) => item);
}

export function sessionForListIndex(items: SessionItem[], index: number): SessionItem | undefined {
  if (index <= 0) return undefined;
  return orderedSessions(items)[index - 1];
}

export function displayTitle(title: string): string {
  return title.trim() || "New session";
}

function sessionRowTitle(item: SessionItem): string {
  const title = displayTitle(item.title);
  if (title !== "New session") return title;

  const suffix = item.id.replace(/[^a-z0-9]/gi, "").slice(-4);
  return suffix ? `${title} ${suffix}` : title;
}

export function truncateTitle(title: string, maxWidth = SESSION_HEADER_WIDTH_PX, maxChars = MAX_ITEM_CHARS): string {
  const text = displayTitle(title);
  if (fits(text, maxWidth, maxChars)) return text;

  let end = text.length;
  while (end > 0) {
    const candidate = text.slice(0, end).trimEnd() + ELLIPSIS;
    if (fits(candidate, maxWidth, maxChars)) return candidate;
    end--;
  }
  return ELLIPSIS;
}

export function sessionListRows(
  items: SessionItem[],
  active: string | null,
  nowSeconds = Math.floor(Date.now() / 1000),
): string[] {
  return [
    NEW_SESSION_ROW,
    ...orderedSessions(items).map((item) => formatSessionRow(item, active, nowSeconds)),
  ];
}

function formatSessionRow(item: SessionItem, active: string | null, nowSeconds: number): string {
  const marker = item.id === active ? "●" : " ";
  const prefix = `${marker} ${compactAge(item.updated, nowSeconds)} `;
  const title = truncateTitle(
    sessionRowTitle(item),
    LIST_ROW_WIDTH_PX - getTextWidth(prefix),
    MAX_ITEM_CHARS - prefix.length,
  );
  return truncateBytes(prefix + title, MAX_ITEM_BYTES);
}

/**
 * Whether two drawn lists differ only in their age labels ("2m" -> "3m"). Rebuilding a
 * list throws away the wearer's scroll position, and the glasses send the app no event
 * while they scroll a list, so a rebuild for a label ticking over would yank the list
 * back to the top mid-read. The labels catch up at the next real change.
 */
const AGE_LABEL = /^([● ] )(?:now|--|\d+[mhd]) /;
export function sameRowsIgnoringAge(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((row, i) => row === b[i] || row.replace(AGE_LABEL, "$1") === b[i].replace(AGE_LABEL, "$1"));
}

/** Cut one line of text to a pixel width (no character cap). */
export function fitWidth(text: string, maxWidth: number): string {
  if (!text || getTextWidth(text) <= maxWidth) return text;
  return truncateTitle(text, maxWidth, Number.MAX_SAFE_INTEGER);
}

/** One list row that fits the glasses: width, characters and the 63-byte item limit. */
export function fitRow(text: string, prefix = ""): string {
  const body = truncateTitle(text, LIST_ROW_WIDTH_PX - getTextWidth(prefix), MAX_ITEM_CHARS - prefix.length);
  return truncateBytes(prefix + body, MAX_ITEM_BYTES);
}

function compactAge(updated: number, nowSeconds: number): string {
  const seconds = activityTime(updated);
  if (seconds <= 0) return "--";

  const elapsed = Math.max(0, nowSeconds - seconds);
  if (elapsed < 60) return "now";
  if (elapsed < 3600) return `${Math.floor(elapsed / 60)}m`;
  if (elapsed < 86_400) return `${Math.floor(elapsed / 3600)}h`;
  return `${Math.min(99, Math.floor(elapsed / 86_400))}d`;
}

function fits(text: string, maxWidth: number, maxChars: number): boolean {
  return text.length <= maxChars && getTextWidth(text) <= maxWidth;
}

function truncateBytes(text: string, maxBytes: number): string {
  if (utf8.encode(text).length <= maxBytes) return text;

  const chars = Array.from(text);
  while (chars.length > 0) {
    const candidate = chars.join("").trimEnd() + ELLIPSIS;
    if (utf8.encode(candidate).length <= maxBytes) return candidate;
    chars.pop();
  }
  return "";
}
