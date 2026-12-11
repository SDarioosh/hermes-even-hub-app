import type { StreamItem } from "../state/store";
import { getTextWidth, measureTextWrap } from "@evenrealities/pretext";

// 26 box-drawing chars = 520px; body usable width is 568px (one ─ = 20px,
// measured via @evenrealities/pretext). 40 chars (800px) wrapped to 2 lines.
const RULE = "─".repeat(26);

export const THREAD_BODY = {
  width: 576,
  height: 200,
  padding: 4,
  lineHeight: 27,
} as const;

export const THREAD_BODY_INNER_WIDTH = THREAD_BODY.width - 2 * THREAD_BODY.padding;
export const THREAD_BODY_INNER_HEIGHT = THREAD_BODY.height - 2 * THREAD_BODY.padding;
export const THREAD_VIEWPORT_LINES = Math.floor(THREAD_BODY_INNER_HEIGHT / THREAD_BODY.lineHeight);
/** Lines a swipe down past the held window moves; matches the firmware's own one line per swipe. */
export const THREAD_SCROLL_STEP_LINES = 1;
/**
 * Lines a swipe up past the window's top moves: a whole screen, keeping one line of
 * overlap. The firmware can't scroll up into text it doesn't hold, and every redraw
 * opens the new window at its top, so moving one line per swipe meant one full redraw
 * per line. A screen per swipe shows the screen above, which then reads down natively.
 */
export const THREAD_PAGE_UP_LINES = THREAD_VIEWPORT_LINES - 1;

/** How a message waiting behind the running turn is marked in the thread. */
export const QUEUED_MARK = "(queued) ";

function renderItem(it: StreamItem): string {
  if (it.kind === "user") return `> ${it.queued ? QUEUED_MARK : ""}${it.from ? `(${it.from}) ` : ""}${it.text}`;
  if (it.kind === "tool") {
    const label = it.label?.trim() || it.name;
    return `/ ${label}${it.running ? "" : it.ok === false ? " fail" : " ok"}`;
  }
  if (it.kind === "banner") {
    const body = it.text.split("\n").map((l) => ` ${l}`).join("\n");
    return `${RULE}\n${body}\n${RULE}`;
  }
  return it.text; // assistant
}

/**
 * A blank line between messages, so a question and its answer (and one exchange and the
 * next) read as separate blocks instead of one wall of text. Consecutive tool lines stay
 * tight: they read as one list.
 */
function separator(prev: StreamItem, next: StreamItem): string {
  return prev.kind === "tool" && next.kind === "tool" ? "\n" : "\n\n";
}

export function streamToText(items: StreamItem[]): string {
  return items.map((it, i) => (i === 0 ? "" : separator(items[i - 1], it)) + renderItem(it)).join("");
}

export function wrapTextLines(text: string, maxWidth = THREAD_BODY_INNER_WIDTH): string[] {
  const lines = text.split("\n").flatMap((line) => wrapExplicitLine(line, maxWidth));
  return lines.length ? lines : [""];
}

/**
 * Per wrapped line of the thread: does it begin a line of text? Not when it continues a
 * wrapped one, nor when it's a blank separator (a page shouldn't open on empty space).
 */
function lineStarts(items: StreamItem[]): boolean[] {
  return streamToText(items).split("\n")
    .flatMap((line) => wrapExplicitLine(line, THREAD_BODY_INNER_WIDTH).map((_, i) => i === 0 && line !== ""));
}

/**
 * Scrolling is half native, half ours, because of how the firmware behaves
 * (seen in the simulator):
 *
 * - An event-capture text container whose text overflows scrolls itself, one
 *   line per swipe, with a scrollbar, and tells us nothing until a swipe hits
 *   the top or bottom edge (SCROLL_TOP_EVENT / SCROLL_BOTTOM_EVENT).
 * - Any textContainerUpgrade of that container, even with identical text,
 *   snaps it back to the top. There is no API to set the scroll position.
 *
 * So following the newest text shows the last screenful (no overflow, nothing for
 * the firmware to scroll) — unless the latest reply is longer than a screen: then
 * it shows the reply FROM ITS FIRST LINE, as a window the firmware scrolls down
 * natively, so a long answer reads top to bottom instead of ending-first.
 * Reading history shows a window that STARTS at `scrollLine` and runs down as
 * far as the byte budget allows: the firmware scrolls it downward natively, and
 * each swipe up past its top edge starts the window a screen earlier.
 */
export interface ThreadWindow {
  /** First wrapped line shown; the firmware draws the window from here. */
  startLine: number;
  /** One past the last wrapped line sent. */
  endLine: number;
  totalLines: number;
  content: string;
}

export function threadLines(items: StreamItem[]): string[] {
  return wrapTextLines(streamToText(items));
}

/** Where the follow-latest screenful starts. */
export function tailStartLine(totalLines: number): number {
  return Math.max(0, totalLines - THREAD_VIEWPORT_LINES);
}

/** Wrapped line where `items[index]` begins (after the blank line that separates it). */
function lineOfItem(items: StreamItem[], index: number): number {
  if (index <= 0) return 0;
  return threadLines(items.slice(0, index + 1)).length - wrapTextLines(renderItem(items[index])).length;
}

/**
 * Wrapped line where the reply to the newest message the wearer sent begins, or
 * null while that message has no reply yet (thinking, or a transcript under
 * review). Queued messages below the reply don't count as sent.
 */
export function replyStartLine(items: StreamItem[]): number | null {
  let sent = -1;
  items.forEach((it, i) => { if (it.kind === "user" && !it.queued) sent = i; });
  for (let i = sent + 1; i < items.length; i++) {
    if (items[i].kind === "assistant") return lineOfItem(items, i);
  }
  return null;
}

/**
 * Where following the newest text starts: the latest reply's first line when the
 * reply is longer than a screen (so it is read from the top), else the last screenful.
 */
export function followStartLine(items: StreamItem[], totalLines = threadLines(items).length): number {
  const tail = tailStartLine(totalLines);
  const reply = replyStartLine(items);
  return reply !== null && reply < tail ? reply : tail;
}

export function threadWindow(items: StreamItem[], scrollLine: number | null): ThreadWindow {
  const lines = threadLines(items);
  const total = lines.length;
  const tail = tailStartLine(total);
  const start = scrollLine ?? followStartLine(items, total);
  if (start >= tail) {
    // The last screenful, minus a leading blank separator line (wasted space at the top).
    const from = lines[tail] === "" && tail + 1 < total ? tail + 1 : tail;
    return { startLine: from, endLine: total, totalLines: total, content: clampToBudget(lines.slice(from)) };
  }
  const startLine = Math.max(0, start);
  const { content, count } = fillFromFront(lines.slice(startLine));
  return { startLine, endLine: startLine + count, totalLines: total, content };
}

/**
 * Swipe up hit the top edge: show the screen above (one line of overlap), or stay put
 * when already at the first line. A screen that would open on the second half of a
 * wrapped sentence opens on the next full line instead, keeping the overlap.
 */
export function scrollUpLine(items: StreamItem[], scrollLine: number | null): number | null {
  const w = threadWindow(items, scrollLine);
  if (w.startLine === 0) return scrollLine;
  const target = Math.max(0, w.startLine - THREAD_PAGE_UP_LINES);
  const starts = lineStarts(items);
  for (let line = target; line < w.startLine; line++) if (starts[line]) return line;
  return target; // one wrapped line runs the whole screen: keep the full step
}

/**
 * Swipe down hit the bottom edge of the held window, so the wearer is looking
 * at its last screenful. Continue one step past that; reaching the newest
 * screenful resumes follow mode (null).
 */
export function scrollDownLine(items: StreamItem[], scrollLine: number | null, shownEnd?: number): number | null {
  const w = threadWindow(items, scrollLine);
  // The glasses may hold fewer lines than the window has now (reply text that arrived
  // below the screen isn't drawn): the wearer is at the bottom of what they hold.
  const end = shownEnd !== undefined && shownEnd > w.startLine ? Math.min(shownEnd, w.endLine) : w.endLine;
  const tail = tailStartLine(w.totalLines);
  const visibleTop = Math.max(w.startLine, end - THREAD_VIEWPORT_LINES);
  const next = visibleTop + THREAD_SCROLL_STEP_LINES;
  if (next < tail) return next;
  // At the newest lines. Follow again when following shows the last screenful; when
  // it would jump back up to the reply's first line, hold the last screenful instead.
  if (followStartLine(items, w.totalLines) >= tail) return null;
  if (scrollLine === null && end >= w.totalLines) return null; // the reply window already reaches the end
  return tail;
}

/**
 * The SDK rejects text over ~999 bytes on `rebuildPageContainer` and
 * `textContainerUpgrade`, and it fails SILENTLY — it resolves `false`, throws
 * nothing, logs nothing, and the screen simply does not update. That is
 * indistinguishable from a stale render, which is what makes it expensive to
 * diagnose.
 *
 * Wrapping here is by PIXEL width, which does not bound UTF-8 byte length: a
 * viewport of non-ASCII text can be correctly sized on screen and still bust the
 * budget. Any assistant reply containing CJK, Cyrillic or accented text can hit
 * it, and when it does the thread stops updating with no error anywhere.
 */
export const VIEWPORT_BYTE_BUDGET = 960;
const utf8 = new TextEncoder();

export function byteLength(text: string): number {
  return utf8.encode(text).length;
}

/** Trim one line to a byte budget without splitting a UTF-8 sequence. */
function clampLineBytes(line: string, maxBytes: number): string {
  if (byteLength(line) <= maxBytes) return line;
  const chars = Array.from(line);
  while (chars.length && byteLength(chars.join("") + "…") > maxBytes) chars.pop();
  return chars.join("") + "…";
}

/**
 * Fit lines into the budget, dropping from the FRONT so the newest text
 * survives — and capping each surviving line too, because a single unwrapped
 * line can exceed the budget on its own, which a drop-from-front loop alone
 * would still ship.
 */
export function clampToBudget(lines: string[], maxBytes = VIEWPORT_BYTE_BUDGET): string {
  const capped = lines.map((l) => clampLineBytes(l, maxBytes));
  let start = 0;
  while (start < capped.length - 1 && byteLength(capped.slice(start).join("\n")) > maxBytes) start++;
  return capped.slice(start).join("\n");
}



/**
 * How much of the thread a held window may carry, in characters. The documented limit of one
 * text container's content is 2000 characters; beyond it the firmware's behaviour is unknown.
 */
export const THREAD_LOAD_CHARS = 2000;

/**
 * The held window: keep lines from the FRONT (the window's top) while they fit the load cap.
 * It is sent in several pieces (see `splitForUpload`), so only each line has to fit one.
 */
function fillFromFront(lines: string[], maxChars = THREAD_LOAD_CHARS): { content: string; count: number } {
  const kept: string[] = [];
  let chars = 0;
  for (const line of lines) {
    const capped = clampLineBytes(line, VIEWPORT_BYTE_BUDGET - 2);
    const cost = Array.from(capped).length + (kept.length ? 1 : 0);
    if (kept.length && chars + cost > maxChars) break;
    kept.push(capped);
    chars += cost;
  }
  return { content: kept.join("\n"), count: kept.length };
}

/**
 * Cut a window's text into pieces of whole lines that each fit one upload: the SDK drops a
 * single text change over ~999 bytes. The first piece replaces the body, the rest are appended
 * after a newline, so a piece is kept two bytes under the budget.
 */
export function splitForUpload(content: string): string[] {
  const pieces: string[] = [];
  let cur: string[] = [];
  let bytes = 0;
  for (const line of content.split("\n")) {
    const cost = byteLength(line) + (cur.length ? 1 : 0);
    if (cur.length && bytes + cost > VIEWPORT_BYTE_BUDGET - 2) {
      pieces.push(cur.join("\n"));
      cur = [];
      bytes = 0;
    }
    bytes += byteLength(line) + (cur.length ? 1 : 0);
    cur.push(line);
  }
  pieces.push(cur.join("\n"));
  return pieces;
}

function wrapExplicitLine(line: string, maxWidth: number): string[] {
  if (line === "") return [""];
  if (fitsOneMeasuredLine(line, maxWidth)) return [line];

  const tokens = line.match(/\S+\s*/g) ?? [line];
  const wrapped: string[] = [];
  let current = "";

  for (const token of tokens) {
    const candidate = current + token;
    if (current && !fitsOneMeasuredLine(candidate.trimEnd(), maxWidth)) {
      wrapped.push(current.trimEnd());
      current = "";
    }

    if (!fitsOneMeasuredLine(token.trimEnd(), maxWidth)) {
      const split = splitLongToken(token.trimEnd(), maxWidth);
      if (current) {
        wrapped.push(current.trimEnd());
        current = "";
      }
      wrapped.push(...split.slice(0, -1));
      current = split[split.length - 1] ?? "";
      continue;
    }

    current += token;
  }

  if (current || wrapped.length === 0) wrapped.push(current.trimEnd());
  return wrapped;
}

function fitsOneMeasuredLine(text: string, maxWidth: number): boolean {
  return measureTextWrap(text, maxWidth).lineCount <= 1;
}

function splitLongToken(token: string, maxWidth: number): string[] {
  const parts: string[] = [];
  let current = "";
  for (const char of Array.from(token)) {
    const candidate = current + char;
    if (current && getTextWidth(candidate) > maxWidth) {
      parts.push(current);
      current = char;
    } else {
      current = candidate;
    }
  }
  if (current) parts.push(current);
  return parts;
}


