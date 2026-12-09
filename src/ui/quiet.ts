import type { StreamItem } from "../state/store";

/**
 * What the glasses thread shows: what the wearer said and what Hermes answered, without
 * the working in between.
 *
 * A turn is everything between two user messages. Tool calls are dropped (the status bar
 * says what Hermes is doing instead), and of the assistant text only the turn's LAST
 * segment is kept: Hermes narrates before each tool call ("let me check…"), and the
 * answer is the text after the final one. While a turn runs, its narration shows until
 * the next segment starts, so there is still something to read during a long tool call.
 */
export function quietThread(items: StreamItem[]): StreamItem[] {
  const out: StreamItem[] = [];
  let turn: StreamItem[] = [];
  const flush = (): void => {
    let last = -1;
    turn.forEach((it, i) => { if (it.kind === "assistant") last = i; });
    turn.forEach((it, i) => {
      if (it.kind === "tool") return;
      if (it.kind === "assistant" && i !== last) return;
      out.push(it);
    });
    turn = [];
  };
  for (const it of items) {
    if (it.kind === "user") {
      flush();
      out.push(it);
    }
    else turn.push(it);
  }
  flush();
  return out;
}

/** How a message waiting behind the running turn is marked in the thread. */
export const QUEUED_PREFIX = "(queued) ";

/**
 * The thread as drawn (before a transcript under review): the quiet thread, then the
 * messages queued to run after the current turn. Scrolling measures this same list.
 */
export function threadItems(s: { stream: StreamItem[]; queued: string[] }): StreamItem[] {
  const queued: StreamItem[] = s.queued.map((text) => ({ kind: "user", text: QUEUED_PREFIX + text }));
  return queued.length ? [...quietThread(s.stream), ...queued] : quietThread(s.stream);
}

// Tool names vary (built-ins, MCP servers' `mcp__server__tool`), so match on words in them.
// First match wins: "mcp__browser_exec" is browsing, not running code.
const ACTIVITIES: [RegExp, string][] = [
  [/browser/, "browsing"],
  [/web|fetch|http|url/, "searching the web"],
  [/terminal|execute_code|process|shell|bash|command/, "running code"],
  [/read_file|search_files|list_dir|grep|glob/, "reading files"],
  [/write_file|patch|edit/, "editing files"],
  [/skill/, "checking skills"],
  [/memory|context_notes|session_search|history|recall/, "checking memory"],
  [/delegate|subagent|agent/, "delegating"],
  [/vision|image|screenshot/, "looking"],
  [/todo|plan/, "planning"],
  [/cron|schedule/, "scheduling"],
];

/** A tool call as a couple of plain words for the status bar ("running code"), never its arguments. */
export function activityLabel(toolName: string): string {
  const name = toolName.toLowerCase();
  for (const [pattern, label] of ACTIVITIES) if (pattern.test(name)) return label;
  return "working";
}
