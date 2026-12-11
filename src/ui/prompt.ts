import type { Prompt } from "../protocol";
import { currentPrompt, type AppState } from "../state/store";
import { fitRow } from "./session-list";
import { byteLength, wrapTextLines } from "./stream";

/**
 * The prompt card: what Hermes is waiting on, in a text box above a list of answers.
 * Only the list takes gestures (one event-capturing container per page), so the text box
 * can't be scrolled: what doesn't fit is offered through a "Read all" row instead, which
 * opens the whole text on its own scrollable page.
 */
// Four lines of text leave room for four answer rows (an approval's tiers) without scrolling.
export const PROMPT_TEXT_BOX = { y: 0, height: 124, padding: 4 } as const;
export const PROMPT_LIST_BOX = { y: 124, height: 164 } as const;
const PROMPT_TEXT_INNER_WIDTH = 576 - 2 * PROMPT_TEXT_BOX.padding;
const FULL_TEXT_WIDTH = 556;
/** Lines the text box shows (27 px a line, as in the chat body). */
export const PROMPT_TEXT_LINES = Math.floor((PROMPT_TEXT_BOX.height - 2 * PROMPT_TEXT_BOX.padding) / 27);
/** One text upgrade carries at most ~999 bytes; the whole-text page must fit in one. */
const FULL_TEXT_BYTES = 900;

export const READ_ROW_ID = "\u0000read";
export const SPEAK_ROW_ID = "\u0000speak";
/** A choice row's id is the prompt choice id with this prefix (so it can't clash with the above). */
const CHOICE_PREFIX = "c:";
export const SKIP_CHOICE = "skip";

export const READ_ROW = "Read all";
export const SPEAK_ROW = "Speak an answer";
export const SKIP_ROW = "Skip";
const BACK_HINT = "tap = back to the answers";
/** Room kept on every page of the whole text for its footer line. */
const FOOTER_BYTES = 80;

export interface PromptView {
  /** Changes whenever the page must be rebuilt (a list can't update in place). */
  key: string;
  text: string;
  rows: string[];
  ids: string[];
}

export function choiceRowId(choiceId: string): string {
  return CHOICE_PREFIX + choiceId;
}

/** The prompt choice a row id stands for, or null for a row that isn't one. */
export function rowChoice(rowId: string | undefined): string | null {
  return rowId?.startsWith(CHOICE_PREFIX) ? rowId.slice(CHOICE_PREFIX.length) : null;
}

/** Everything the prompt says, as the whole-text page shows it. */
function fullText(p: Prompt): string {
  if (p.kind === "approval") return `${p.title}:\n${p.text}`;
  const options = p.choices.map((c, i) => `${i + 1}. ${c.label}`);
  return [p.title, ...(p.text ? [p.text] : []), ...(options.length ? ["", ...options] : [])].join("\n");
}

/** The first lines of the prompt for the card's text box, cut with "…" when there is more. */
function cardText(p: Prompt): { text: string; whole: boolean } {
  const lines = wrapTextLines(p.kind === "approval" ? `${p.title}:\n${p.text}` : [p.title, p.text].filter(Boolean).join("\n"),
    PROMPT_TEXT_INNER_WIDTH);
  if (lines.length <= PROMPT_TEXT_LINES) return { text: lines.join("\n"), whole: true };
  const shown = lines.slice(0, PROMPT_TEXT_LINES);
  shown[shown.length - 1] = `${shown[shown.length - 1].replace(/\s*\S?$/, "")}…`;
  return { text: shown.join("\n"), whole: false };
}

/**
 * The whole text cut into pages of whole lines, each small enough for one text upgrade
 * (the page also carries a footer). A long command is read page by page, never cut off.
 */
export function promptPages(p: Prompt): string[] {
  const pages: string[] = [];
  let cur: string[] = [];
  let bytes = 0;
  for (const line of wrapTextLines(fullText(p), FULL_TEXT_WIDTH)) {
    const cost = byteLength(line) + 1;
    if (cur.length && bytes + cost > FULL_TEXT_BYTES - FOOTER_BYTES) {
      pages.push(cur.join("\n"));
      cur = [];
      bytes = 0;
    }
    cur.push(line);
    bytes += cost;
  }
  pages.push(cur.join("\n"));
  return pages;
}

export function buildPromptView(s: AppState): PromptView | null {
  const p = currentPrompt(s);
  if (!p) return null;
  const card = cardText(p);
  const read = card.whole || s.promptRead === p.id;
  const rows: string[] = [];
  const ids: string[] = [];
  const add = (row: string, id: string): void => { rows.push(fitRow(row)); ids.push(id); };
  if (!card.whole) add(READ_ROW, READ_ROW_ID);
  // Nobody approves a command they could not read: until the whole command has been paged
  // through to its end, an approval offers Deny only.
  const readable = read;
  for (const c of p.choices) {
    if (p.kind === "approval" && c.id !== "deny" && !readable) continue;
    add(c.label, choiceRowId(c.id));
  }
  if (p.kind === "clarify" && p.other) add(SPEAK_ROW, SPEAK_ROW_ID);
  if (p.kind === "clarify" && p.skip) add(SKIP_ROW, choiceRowId(SKIP_CHOICE));
  return { key: `${p.id}:${readable ? "read" : "unread"}:${rows.join("|")}`, text: card.text, rows: rows.slice(0, 20), ids: ids.slice(0, 20) };
}

/** The whole-text page the wearer is on: a page of the prompt and a footer saying what a gesture does. */
export function promptFullText(s: AppState): string {
  const p = currentPrompt(s);
  if (!p) return "";
  const pages = promptPages(p);
  const i = Math.min(Math.max(0, s.promptPage), pages.length - 1);
  const footer = pages.length === 1 ? BACK_HINT
    : i === pages.length - 1 ? `${i + 1}/${pages.length} · ${BACK_HINT}`
    : `${i + 1}/${pages.length} · tap = next · double tap = back`;
  return `${pages[i]}\n\n${footer}`;
}
