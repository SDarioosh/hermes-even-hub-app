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
/**
 * Lines one swipe moves the body, by how many swipes of the same direction came just before
 * it (`SCROLL_BURST_MS` apart at most): a slow swipe moves a little, a quick run speeds up,
 * so climbing a long chat takes a few swipes instead of a hundred. The last step repeats.
 */
export const SCROLL_STEPS = [3, 3, 6] as const;
/** Swipes closer than this count as one run and speed up. */
export const SCROLL_BURST_MS = 700;

/** How a message waiting behind the running turn is marked in the thread. */
export const QUEUED_MARK = "(queued) ";

/**
 * Opens each reply from Hermes, as `>` opens each message of the wearer's, so the start of an
 * answer is easy to find while scrolling. `●` is in the glasses font (the status bar uses it).
 */
export const REPLY_MARK = "● ";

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
  return it.text ? REPLY_MARK + it.text : it.text; // assistant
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
 * The body shows ONE SCREEN of the thread at a time, and the app does all the scrolling.
 *
 * Why not hand the firmware a long window and let it scroll natively (what 0.7.4-0.7.12
 * did): the firmware only reports a swipe at the window's top or bottom edge, can't scroll up
 * into text it doesn't hold, snaps to the top on every upload, and a window longer than one
 * upload (~999 bytes) had to be appended piece by piece. Appends don't land where we put them
 * (the simulator shows only the last piece, so the screen opened on the END of the window),
 * and a window's size varied with the text, so the glitch came after "a couple of" swipes
 * that differed from chat to chat, then the next swipe jumped to the bottom.
 *
 * A body whose text fits the screen doesn't scroll by itself and the firmware reports EVERY
 * swipe on it (verified in the simulator). So each swipe moves the window `SCROLL_STEPS`
 * lines either way and redraws one small screen, ~300 bytes, in a single upload. Up and down
 * behave the same, nothing depends on append behaviour, and a missed or doubled event can't
 * leave the wearer somewhere unexpected.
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
 * Where following the newest text starts: the latest reply's first line, whatever its length,
 * so a chat opens at the start of the answer; the last screenful while there is no reply yet
 * (thinking, or a transcript under review).
 */
export function followStartLine(items: StreamItem[], totalLines = threadLines(items).length): number {
  const reply = replyStartLine(items);
  return reply !== null && reply < totalLines ? reply : tailStartLine(totalLines);
}

export function threadWindow(items: StreamItem[], scrollLine: number | null): ThreadWindow {
  const lines = threadLines(items);
  const total = lines.length;
  const tail = tailStartLine(total);
  const reply = scrollLine === null ? replyStartLine(items) : null;
  const start = scrollLine ?? followStartLine(items, total);
  // Held at (or past) the newest screenful, or following with no reply to open on: the last
  // full screen. Following a reply that starts there opens ON the reply instead, with
  // whatever of it there is below its first line.
  if (start >= tail && !(reply !== null && start === reply)) {
    // The last screenful, minus a leading blank separator line (wasted space at the top).
    const from = lines[tail] === "" && tail + 1 < total ? tail + 1 : tail;
    return { startLine: from, endLine: total, totalLines: total, content: clampToBudget(lines.slice(from)) };
  }
  // One screen from `start`. Text past the byte budget is cut from the END, so the top
  // line stays where the wearer put it.
  const startLine = Math.max(0, start);
  const { content, count } = fitFromTop(lines.slice(startLine, startLine + THREAD_VIEWPORT_LINES));
  return { startLine, endLine: startLine + count, totalLines: total, content };
}

/**
 * Where a held screen sits, for the status bar (the body has no scrollbar of its own, since it
 * holds exactly one screen). Inside the latest reply it is the share of THAT REPLY the screen's
 * bottom has reached ("how much of this answer is left"); above it, in older messages, it is
 * the share of the whole chat. null while following, and once the newest lines are on screen.
 */
export interface ReadingPosition { history: boolean; fraction: number }

export function readingPosition(items: StreamItem[], scrollLine: number | null): ReadingPosition | null {
  if (scrollLine === null) return null;
  const w = threadWindow(items, scrollLine);
  if (w.endLine >= w.totalLines) return null;
  const from = followStartLine(items, w.totalLines);
  const history = w.startLine < from;
  const span = history ? w.totalLines : w.totalLines - from;
  const done = history ? w.endLine : w.endLine - from;
  return { history, fraction: Math.min(1, Math.max(0, done / span)) };
}

/** Lines a swipe moves: `streak` is how many swipes of this direction came just before it. */
export function scrollStepLines(streak: number): number {
  return SCROLL_STEPS[Math.min(Math.max(streak, 0), SCROLL_STEPS.length - 1)];
}

/** A screen doesn't open on a blank separator line (wasted row), unless that is all it can do. */
function skipBlank(lines: string[], target: number, limit: number): number {
  return lines[target] === "" && target + 1 < limit ? target + 1 : target;
}

/**
 * Swipe up: the window moves `step` lines toward the first line (and stops there).
 * Returns `scrollLine` itself when it can't move, so callers can tell nothing changed.
 */
export function scrollUpLine(items: StreamItem[], scrollLine: number | null, step: number = SCROLL_STEPS[0]): number | null {
  const w = threadWindow(items, scrollLine);
  if (w.startLine === 0) return scrollLine;
  const target = Math.max(0, w.startLine - step);
  return skipBlank(threadLines(items), target, w.startLine);
}

/**
 * Swipe down: the window moves `step` lines toward the newest text. Reaching the newest
 * screenful resumes follow mode (null) when following shows the last screenful; when it
 * would jump back up to the latest reply's first line, the last screenful is held instead
 * (a number), so the wearer at the end of a long reply isn't thrown back to its top.
 */
export function scrollDownLine(items: StreamItem[], scrollLine: number | null, step: number = SCROLL_STEPS[0]): number | null {
  const w = threadWindow(items, scrollLine);
  const tail = tailStartLine(w.totalLines);
  const target = skipBlank(threadLines(items), w.startLine + step, tail);
  if (target < tail) return target;
  if (followStartLine(items, w.totalLines) >= tail) return null;
  // Already on the last screenful: nothing more to show, stay put.
  if (scrollLine !== null && scrollLine >= tail) return scrollLine;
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
 * Lines from the top that fit the byte budget (a screen almost always does; this guards
 * wide characters). Each line is capped too, so one unbroken line can't bust the budget.
 */
function fitFromTop(lines: string[], maxBytes = VIEWPORT_BYTE_BUDGET): { content: string; count: number } {
  const kept: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    const capped = clampLineBytes(line, maxBytes);
    const cost = byteLength(capped) + (kept.length ? 1 : 0);
    if (kept.length && bytes + cost > maxBytes) break;
    kept.push(capped);
    bytes += cost;
  }
  return { content: kept.join("\n"), count: kept.length };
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


