import { describe, it, expect } from "vitest";
import { getTextWidth } from "@evenrealities/pretext";
import {
  THREAD_BODY_INNER_WIDTH,
  THREAD_PAGE_UP_LINES,
  THREAD_VIEWPORT_LINES,
  VIEWPORT_BYTE_BUDGET,
  THREAD_LOAD_CHARS,
  splitForUpload,
  byteLength,
  clampToBudget,
  followStartLine,
  replyStartLine,
  scrollDownLine,
  scrollUpLine,
  streamToText,
  tailStartLine,
  threadWindow,
  wrapTextLines,
} from "../src/ui/stream";
import type { StreamItem } from "../src/state/store";

const RULE = "─".repeat(26);

describe("streamToText", () => {
  it("> user, / tool (running/done/failed), plain assistant", () => {
    const items: StreamItem[] = [
      { kind: "user", text: "add dark mode" },
      { kind: "tool", name: "terminal", running: false, ok: true },
      { kind: "assistant", text: "Added it." },
      { kind: "tool", name: "grep", running: true },
    ];
    expect(streamToText(items)).toBe(
      "> add dark mode\n\n/ terminal ok\n\nAdded it.\n\n/ grep",
    );
  });
  it("renders tool labels when present", () => {
    expect(streamToText([{ kind: "tool", name: "kanban_view", label: "Kanban view", running: true }])).toBe("/ Kanban view");
  });
  it("marks a failed tool with fail", () => {
    expect(streamToText([{ kind: "tool", name: "x", running: false, ok: false }])).toBe("/ x fail");
  });
  it("keeps consecutive tool calls tight (single newline)", () => {
    const items: StreamItem[] = [
      { kind: "tool", name: "a", running: false, ok: true },
      { kind: "tool", name: "b", running: false, ok: true },
    ];
    expect(streamToText(items)).toBe("/ a ok\n/ b ok");
  });
  it("fences a banner with horizontal rules", () => {
    const items: StreamItem[] = [{ kind: "banner", text: "model: claude-opus\ncwd: ~/dev" }];
    expect(streamToText(items)).toBe(`${RULE}\n model: claude-opus\n cwd: ~/dev\n${RULE}`);
  });
  it("separates a banner from following text with a blank line", () => {
    const items: StreamItem[] = [
      { kind: "banner", text: "model: x" },
      { kind: "user", text: "hi" },
    ];
    expect(streamToText(items)).toBe(`${RULE}\n model: x\n${RULE}\n\n> hi`);
  });
  it("puts a blank line between a question and its answer, and between exchanges", () => {
    const items: StreamItem[] = [
      { kind: "user", text: "Is the deploy done?" }, { kind: "assistant", text: "Yes, at 3:12." },
      { kind: "user", text: "Any errors?" }, { kind: "assistant", text: "None." },
    ];
    expect(streamToText(items)).toBe("> Is the deploy done?\n\nYes, at 3:12.\n\n> Any errors?\n\nNone.");
  });
  it("returns empty string for an empty stream", () => {
    expect(streamToText([])).toBe("");
  });
});

describe("measured wrapping", () => {
  it("wraps long text to the measured body width", () => {
    const lines = wrapTextLines("x".repeat(140));
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(getTextWidth(line)).toBeLessThanOrEqual(THREAD_BODY_INNER_WIDTH);
  });

  it("preserves explicit line breaks", () => {
    expect(wrapTextLines("a\nb\nc")).toEqual(["a", "b", "c"]);
  });
});

// A long message with no reply yet, so following shows the last screenful (the first
// line reads "> line 1"; the tests below never look at it).
const numbered = (n: number): StreamItem[] =>
  [{ kind: "user", text: Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n") }];
const lineOf = (n: number) => `line ${n}`;

describe("threadWindow", () => {
  it("follows with exactly the newest screenful, so the firmware has nothing to scroll", () => {
    const w = threadWindow(numbered(20), null);
    expect(w.content.split("\n")).toHaveLength(THREAD_VIEWPORT_LINES);
    expect(w.content.split("\n").at(-1)).toBe(lineOf(20));
    expect(w.startLine).toBe(20 - THREAD_VIEWPORT_LINES);
  });

  it("shows a short thread whole", () => {
    const items: StreamItem[] = [{ kind: "user", text: "hi" }];
    expect(threadWindow(items, null).content).toBe("> hi");
  });

  it("holds a window that starts at scrollLine and runs past one screen", () => {
    const w = threadWindow(numbered(20), 3);
    const shown = w.content.split("\n");
    expect(shown[0]).toBe(lineOf(4));
    expect(shown.length).toBeGreaterThan(THREAD_VIEWPORT_LINES);
    expect(w.endLine).toBe(3 + shown.length);
  });

  it("treats a held line at or past the newest screenful as following", () => {
    expect(threadWindow(numbered(20), 15)).toEqual(threadWindow(numbered(20), null));
  });
});

describe("scrolling", () => {
  const items = numbered(20);
  const tail = 20 - THREAD_VIEWPORT_LINES;

  it("swipe up from follow shows the screen above, its top line now at the bottom", () => {
    expect(THREAD_PAGE_UP_LINES).toBe(THREAD_VIEWPORT_LINES - 1);
    const up = scrollUpLine(items, null)!;
    expect(up).toBe(tail - THREAD_PAGE_UP_LINES);
    const shown = threadWindow(items, up).content.split("\n");
    expect(shown[THREAD_VIEWPORT_LINES - 1]).toBe(lineOf(tail + 1));
  });
  it("swipe up from a held window moves it another screen", () => {
    expect(scrollUpLine(items, 9)).toBe(9 - THREAD_PAGE_UP_LINES);
  });
  it("swipe up near the top stops at the first line", () => {
    expect(scrollUpLine(items, 2)).toBe(0);
  });
  it("swipe up at the very top stays put", () => {
    expect(scrollUpLine(items, 0)).toBe(0);
  });
  it("a screen opens on a full line, not the second half of a wrapped one", () => {
    // 12 sentences that each wrap onto 2 lines: 24 lines, starts on even lines.
    const wrapped: StreamItem[] = [{ kind: "user", text: Array.from({ length: 12 }, (_, i) =>
      `Q${i + 1} point: the pipeline runs lint, unit tests and a canary before it promotes.`).join("\n") }];
    const lines = threadWindow(wrapped, 0).content.split("\n");
    expect(lines[1]).toBe("promotes."); // really wraps
    const from = 15; // second half of sentence 8; a screen up lands on line 9, also a second half
    const up = scrollUpLine(wrapped, from)!;
    expect(up).toBe(10);
    expect(threadWindow(wrapped, up).content.split("\n")[0]).toMatch(/^Q6 point/);
  });
  it("the last screenful doesn't open on a blank separator line either", () => {
    // 7 lines from the end is the blank line before "> Q2".
    const chat: StreamItem[] = [{ kind: "user", text: "Q1" }, { kind: "assistant", text: "A1" },
      { kind: "user", text: "Q2" }, { kind: "assistant", text: "a\nb\nc\nd" }];
    const w = threadWindow(chat, null);
    expect(w.content.split("\n")[0]).toBe("> Q2");
    expect(w.endLine).toBe(w.totalLines);
  });
  it("a screen never opens on a blank separator line", () => {
    const chat: StreamItem[] = Array.from({ length: 8 }, (_, i) => [
      { kind: "user" as const, text: `Q${i + 1}` }, { kind: "assistant" as const, text: `A${i + 1}` },
    ]).flat();
    const all = threadWindow(chat, 0).content.split("\n");
    let at: number | null = null;
    do {
      at = scrollUpLine(chat, at);
      expect(all[at!]).not.toBe("");
    } while (at !== 0);
  });
  it("a long chat is climbed a screen per swipe, not a line", () => {
    const long = numbered(60);
    let at: number | null = null;
    let swipes = 0;
    while (at !== 0) { at = scrollUpLine(long, at); swipes++; }
    expect(swipes).toBe(Math.ceil((60 - THREAD_VIEWPORT_LINES) / THREAD_PAGE_UP_LINES));
  });
  it("swipe up on a thread that fits stays in follow mode", () => {
    expect(scrollUpLine(numbered(3), null)).toBeNull();
  });
  it("swipe down while following does nothing", () => {
    expect(scrollDownLine(items, null)).toBeNull();
  });
  it("swipe down at the bottom of a held window continues one line past its last screenful", () => {
    const long = numbered(600);
    const w = threadWindow(long, 0);
    expect(w.endLine).toBeGreaterThan(THREAD_VIEWPORT_LINES);
    expect(scrollDownLine(long, 0)).toBe(w.endLine - THREAD_VIEWPORT_LINES + 1);
  });
  it("swipe down that reaches the newest screenful resumes follow", () => {
    expect(scrollDownLine(items, tail - 1)).toBeNull();
  });
});

// body container: width 576, paddingLength 4 → 568px usable (see ui/render.ts)
const BODY_INNER_PX = 576 - 2 * 4;

describe("banner divider", () => {
  it("every banner line fits one display line", () => {
    const out = streamToText([{ kind: "banner", text: "model: claude\ncwd: /home/u" }]);
    for (const line of out.split("\n")) {
      expect(getTextWidth(line)).toBeLessThanOrEqual(BODY_INNER_PX);
    }
  });
});

describe("the SDK's silent byte limit", () => {
  // rebuildPageContainer and textContainerUpgrade reject content over ~999
  // bytes by resolving false — no throw, no log, the screen just does not
  // change. Wrapping is by pixel width, which does not bound UTF-8 length.
  it("keeps every window under the budget for wide non-ASCII text", () => {
    const stream = [{ kind: "assistant" as const, text: "日本語のとても長い返事。".repeat(60) }];
    const total = threadWindow(stream, null).totalLines;
    for (const at of [null, 0, Math.floor(total / 2)]) {
      for (const piece of splitForUpload(threadWindow(stream, at).content)) {
        expect(byteLength(piece) + 1).toBeLessThanOrEqual(VIEWPORT_BYTE_BUDGET);
      }
    }
  });

  it("caps a single oversized line, not just the joined total", () => {
    expect(byteLength(clampToBudget(["x".repeat(5_000)]))).toBeLessThanOrEqual(VIEWPORT_BYTE_BUDGET);
  });

  it("drops from the front so the newest text survives", () => {
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i} ${"y".repeat(60)}`);
    const out = clampToBudget(lines);
    expect(out).toContain("line 39");
    expect(out).not.toContain("line 0 ");
  });
});

describe("a long reply reads from its first line", () => {
  // "> q" (line 0), a blank line, then a 40-line reply (lines 2–41).
  const reply = (n: number): StreamItem[] => [
    { kind: "user", text: "q" },
    { kind: "assistant", text: Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n") },
  ];
  const items = reply(40);
  const total = 42;
  const tail = total - THREAD_VIEWPORT_LINES;

  it("following starts the window at the reply, scrollable down natively", () => {
    expect(replyStartLine(items)).toBe(2);
    expect(followStartLine(items)).toBe(2);
    const w = threadWindow(items, null);
    const shown = w.content.split("\n");
    expect(shown[0]).toBe(lineOf(1));
    expect(shown.length).toBeGreaterThan(THREAD_VIEWPORT_LINES);
  });

  it("a reply that fits under the question just shows the last screenful", () => {
    const short: StreamItem[] = [{ kind: "user", text: "q" }, { kind: "assistant", text: "a\nb" }];
    expect(followStartLine(short)).toBe(tailStartLine(4));
  });

  it("no reply yet (thinking, or a transcript under review): the last screenful", () => {
    const asked: StreamItem[] = [...items, { kind: "user", text: "next?" }];
    expect(replyStartLine(asked)).toBeNull();
    expect(threadWindow(asked, null).startLine).toBe(tailStartLine(total + 2));
  });

  it("a queued message below the reply doesn't count as asked", () => {
    const withQueued: StreamItem[] = [...items, { kind: "user", text: "later", queued: true }];
    expect(replyStartLine(withQueued)).toBe(2);
    expect(streamToText(withQueued).split("\n").at(-1)).toBe("> (queued) later");
  });

  it("swipe up from the reply's first line shows the question", () => {
    expect(scrollUpLine(items, null)).toBe(0);
  });

  it("swipe down past the window's end keeps going, and holds the end instead of jumping back up", () => {
    const long = reply(600);
    const w = threadWindow(long, null);
    expect(w.endLine).toBeLessThan(w.totalLines); // longer than the load cap
    expect(scrollDownLine(long, null)).toBe(w.endLine - THREAD_VIEWPORT_LINES + 1);
    const end = tailStartLine(w.totalLines);
    expect(scrollDownLine(long, end - 1)).toBe(end);
    expect(scrollDownLine(long, end)).toBe(end);
  });

  it("swipe down when the reply window already reaches the end does nothing", () => {
    expect(threadWindow(items, null).endLine).toBe(total);
    expect(scrollDownLine(items, null)).toBeNull();
  });

  it("held at the end of the reply, the window is the last screenful", () => {
    expect(threadWindow(items, tail).startLine).toBe(tail);
  });
});

describe("loading a long reply whole", () => {
  const reply = Array.from({ length: 60 }, (_, i) => `Point ${i + 1}: the pipeline runs lint, unit tests and a canary.`).join("\n");
  const stream = [
    { kind: "user" as const, text: "status?" },
    { kind: "assistant" as const, text: reply },
  ];
  it("follows from the reply's first line and holds several screens of it", () => {
    const w = threadWindow(stream, null);
    expect(w.startLine).toBeGreaterThan(0);
    expect(w.content.split("\n")[0]).toMatch(/^Point 1:/);
    expect(w.endLine - w.startLine).toBeGreaterThan(THREAD_VIEWPORT_LINES * 3);
    expect(Array.from(w.content).length).toBeLessThanOrEqual(THREAD_LOAD_CHARS);
  });
  it("splits into pieces of whole lines that each fit one upload and rejoin exactly", () => {
    const w = threadWindow(stream, null);
    const pieces = splitForUpload(w.content);
    expect(pieces.length).toBeGreaterThan(1);
    for (const p of pieces) expect(byteLength("\n" + p)).toBeLessThanOrEqual(VIEWPORT_BYTE_BUDGET);
    expect(pieces.join("\n")).toBe(w.content);
  });
});
