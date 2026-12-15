import { describe, it, expect } from "vitest";
import { getTextWidth } from "@evenrealities/pretext";
import {
  THREAD_BODY_INNER_WIDTH,
  REPLY_MARK,
  readingPosition,
  SCROLL_STEPS,
  scrollStepLines,
  THREAD_VIEWPORT_LINES,
  VIEWPORT_BYTE_BUDGET,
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
      "> add dark mode\n\n/ terminal ok\n\n● Added it.\n\n/ grep",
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
    expect(streamToText(items)).toBe("> Is the deploy done?\n\n● Yes, at 3:12.\n\n> Any errors?\n\n● None.");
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

  it("holds one screen that starts at scrollLine, so it fits and the firmware has nothing to scroll", () => {
    const w = threadWindow(numbered(20), 3);
    const shown = w.content.split("\n");
    expect(shown[0]).toBe(lineOf(4));
    expect(shown).toHaveLength(THREAD_VIEWPORT_LINES);
    expect(w.endLine).toBe(3 + THREAD_VIEWPORT_LINES);
  });

  it("treats a held line at or past the newest screenful as following", () => {
    expect(threadWindow(numbered(20), 15)).toEqual(threadWindow(numbered(20), null));
  });
});

describe("scrolling", () => {
  const items = numbered(20);
  const tail = 20 - THREAD_VIEWPORT_LINES;
  const [step] = SCROLL_STEPS;

  it("swipe up from follow moves the screen up a step", () => {
    expect(scrollUpLine(items, null)).toBe(tail - step);
    const shown = threadWindow(items, tail - step).content.split("\n");
    expect(shown[0]).toBe(lineOf(tail - step + 1));
  });
  it("swipe up from a held window moves it another step", () => {
    expect(scrollUpLine(items, 9)).toBe(9 - step);
  });
  it("swipe up near the top stops at the first line", () => {
    expect(scrollUpLine(items, 2)).toBe(0);
  });
  it("swipe up at the very top stays put", () => {
    expect(scrollUpLine(items, 0)).toBe(0);
  });
  it("up and down are mirror images: the same step each way, so a swipe is never lost", () => {
    const at = scrollUpLine(items, 9)!;
    expect(scrollDownLine(items, at)).toBe(9);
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
  it("the last screenful doesn't open on a blank separator line either", () => {
    // Asked, no reply yet: following shows the last screenful. 7 lines from the end is the
    // blank line before "> Q2", which a screen must not open on.
    const chat: StreamItem[] = [{ kind: "user", text: "Q1" }, { kind: "assistant", text: "A1" },
      { kind: "user", text: "Q2\na\nb\nc\nd\ne" }];
    const w = threadWindow(chat, null);
    expect(w.content.split("\n")[0]).toBe("> Q2");
    expect(w.endLine).toBe(w.totalLines);
  });
  it("a swipe up moves the same number of lines through wrapped text", () => {
    const wrapped: StreamItem[] = [{ kind: "user", text: Array.from({ length: 12 }, (_, i) =>
      `Q${i + 1} point: the pipeline runs lint, unit tests and a canary before it promotes.`).join("\n") }];
    expect(threadWindow(wrapped, 0).content.split("\n")[1]).toBe("promotes."); // really wraps
    expect(scrollUpLine(wrapped, 15)).toBe(15 - step);
  });
  it("a long chat is climbed a few lines per swipe, every swipe moving the window", () => {
    const long = numbered(60);
    let at: number | null = null;
    let swipes = 0;
    while (at !== 0) {
      const to = scrollUpLine(long, at);
      expect(to).not.toBe(at);
      at = to;
      swipes++;
    }
    expect(swipes).toBe(Math.ceil((60 - THREAD_VIEWPORT_LINES) / step));
  });
  it("swipe up on a thread that fits stays in follow mode", () => {
    expect(scrollUpLine(numbered(3), null)).toBeNull();
  });
  it("swipe down while following does nothing", () => {
    expect(scrollDownLine(items, null)).toBeNull();
  });
  it("swipe down moves the window a step, whatever is held", () => {
    const long = numbered(600);
    expect(scrollDownLine(long, 100)).toBe(100 + step);
    expect(scrollDownLine(long, 0)).toBe(step);
  });
  it("swipe down that reaches the newest screenful resumes follow", () => {
    expect(scrollDownLine(items, tail - 1)).toBeNull();
    expect(scrollDownLine(items, tail - step)).toBeNull();
  });

  it("walking a 600-line chat down and back up never jumps more than the biggest step", () => {
    const long = numbered(600);
    const biggest = Math.max(...SCROLL_STEPS);
    const seen: number[] = [];
    let at: number | null = 0;
    for (let i = 0; i < 400 && at !== null; i++) {
      const to: number | null = scrollDownLine(long, at, scrollStepLines(i));
      const from = threadWindow(long, at).startLine;
      const next = threadWindow(long, to).startLine;
      expect(next - from).toBeGreaterThan(0);
      expect(next - from).toBeLessThanOrEqual(biggest);
      seen.push(next);
      at = to;
    }
    expect(at).toBeNull(); // arrived at the newest screenful, one step at a time
    for (let i = 0; i < 400; i++) {
      const to: number | null = scrollUpLine(long, at, scrollStepLines(i));
      const from = threadWindow(long, at).startLine;
      if (threadWindow(long, to).startLine === 0) break;
      expect(from - threadWindow(long, to).startLine).toBeLessThanOrEqual(biggest);
      at = to;
    }
  });
});

describe("swipe speed", () => {
  it("a lone swipe moves a few lines; a run of them goes faster, up to a screen", () => {
    expect(scrollStepLines(0)).toBe(SCROLL_STEPS[0]);
    expect(scrollStepLines(SCROLL_STEPS.length + 5)).toBe(Math.max(...SCROLL_STEPS));
    expect(Math.max(...SCROLL_STEPS)).toBeLessThanOrEqual(THREAD_VIEWPORT_LINES);
    for (let i = 1; i < 8; i++) expect(scrollStepLines(i)).toBeGreaterThanOrEqual(scrollStepLines(i - 1));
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
    for (const at of [null, 0, Math.floor(total / 2), total]) {
      expect(byteLength(threadWindow(stream, at).content)).toBeLessThanOrEqual(VIEWPORT_BYTE_BUDGET);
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

  it("following starts the window at the reply: one screen from its first line, marked", () => {
    expect(replyStartLine(items)).toBe(2);
    expect(followStartLine(items)).toBe(2);
    const w = threadWindow(items, null);
    const shown = w.content.split("\n");
    expect(shown[0]).toBe(REPLY_MARK + lineOf(1));
    expect(shown).toHaveLength(THREAD_VIEWPORT_LINES);
  });

  it("a short reply is opened on too: the screen starts at its dot, not the question above it", () => {
    const short: StreamItem[] = [...items, { kind: "user", text: "next?" }, { kind: "assistant", text: "a\nb" }];
    const w = threadWindow(short, null);
    expect(w.content.split("\n")).toEqual([REPLY_MARK + "a", "b"]);
    expect(w.endLine).toBe(w.totalLines);
    expect(followStartLine(short)).toBe(replyStartLine(short));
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

  it("reading a reply down to its end holds the last screenful instead of jumping back to its first line", () => {
    const end = tailStartLine(total);
    expect(scrollDownLine(items, end - 1)).toBe(end);
    expect(scrollDownLine(items, end)).toBe(end);
  });

  it("swipe down moves a long reply on by a step from where it starts", () => {
    expect(scrollDownLine(reply(600), null)).toBe(2 + SCROLL_STEPS[0]);
  });

  it("held at the end of the reply, the window is the last screenful", () => {
    expect(threadWindow(items, tail).startLine).toBe(tail);
  });
});

describe("every window is one upload", () => {
  const reply = Array.from({ length: 60 }, (_, i) => `Point ${i + 1}: the pipeline runs lint, unit tests and a canary.`).join("\n");
  const stream = [
    { kind: "user" as const, text: "status?" },
    { kind: "assistant" as const, text: reply },
  ];
  it("opens a long reply at its first line, one screen of it", () => {
    const w = threadWindow(stream, null);
    expect(w.startLine).toBeGreaterThan(0);
    expect(w.content.split("\n")[0]).toMatch(/^● Point 1:/);
    expect(w.endLine - w.startLine).toBe(THREAD_VIEWPORT_LINES);
  });
  it("no window, wherever it is held, is longer than a screen or the byte budget", () => {
    const total = threadWindow(stream, null).totalLines;
    for (let at = 0; at <= total; at++) {
      const w = threadWindow(stream, at);
      expect(w.content.split("\n").length).toBeLessThanOrEqual(THREAD_VIEWPORT_LINES);
      expect(byteLength(w.content)).toBeLessThan(VIEWPORT_BYTE_BUDGET);
    }
  });
});

describe("opening a chat on the latest reply", () => {
  const older: StreamItem[] = Array.from({ length: 12 }, (_, i) => [
    { kind: "user" as const, text: `question ${i}` }, { kind: "assistant" as const, text: `answer ${i}\nmore ${i}` },
  ]).flat();
  const chatWith = (reply: string): StreamItem[] => [...older, { kind: "user", text: "latest?" }, { kind: "assistant", text: reply }];
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `r${i + 1}`).join("\n");

  it.each([1, 3, 6, 7, 8, 20, 90])("a %i-line reply: the screen's first line is the reply's dot", (n) => {
    const w = threadWindow(chatWith(lines(n)), null);
    expect(w.content.split("\n")[0]).toBe(REPLY_MARK + "r1");
    expect(w.startLine).toBe(replyStartLine(chatWith(lines(n))));
    expect(w.content.split("\n").length).toBeLessThanOrEqual(THREAD_VIEWPORT_LINES);
  });

  it("marks only the first line of a reply, and never an empty one", () => {
    const text = streamToText([{ kind: "assistant", text: "a\nb\n\nc" }]);
    expect(text.split("\n").filter((l) => l.startsWith(REPLY_MARK))).toEqual([REPLY_MARK + "a"]);
    expect(streamToText([{ kind: "assistant", text: "" }])).toBe("");
  });

  it("still follows the last screenful while the newest message has no reply", () => {
    const asked: StreamItem[] = [...chatWith(lines(4)), { kind: "user", text: "and now?" }];
    const w = threadWindow(asked, null);
    expect(w.content.split("\n").at(-1)).toBe("> and now?");
    expect(w.endLine).toBe(w.totalLines);
  });

  it("a short reply: swipe up shows what is above it, swipe down returns to the reply", () => {
    const chat = chatWith(lines(3));
    const start = replyStartLine(chat)!;
    const up = scrollUpLine(chat, null)!;
    expect(up).toBeLessThan(start);
    expect(readingPosition(chat, up)).toBeNull(); // the newest lines are still on screen
    const further = scrollUpLine(chat, up)!;
    expect(readingPosition(chat, further)?.history).toBe(true);
    expect(scrollDownLine(chat, up)).toBeNull(); // follow again = back on the reply
  });

  it("a short reply, scrolled to, has nothing below it so it shows no position", () => {
    expect(readingPosition(chatWith(lines(3)), null)).toBeNull();
  });
});
