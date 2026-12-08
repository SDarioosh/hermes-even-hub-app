import { describe, it, expect } from "vitest";
import { getTextWidth } from "@evenrealities/pretext";
import {
  THREAD_BODY_INNER_WIDTH,
  THREAD_VIEWPORT_LINES,
  VIEWPORT_BYTE_BUDGET,
  byteLength,
  clampToBudget,
  scrollDownLine,
  scrollUpLine,
  streamToText,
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
      "> add dark mode\n/ terminal ok\nAdded it.\n/ grep",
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
    expect(streamToText(items)).toBe(`${RULE}\n model: x\n${RULE}\n> hi`);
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

const numbered = (n: number): StreamItem[] =>
  [{ kind: "assistant", text: Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n") }];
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

describe("scrolling by line", () => {
  const items = numbered(20);
  const tail = 20 - THREAD_VIEWPORT_LINES;

  it("swipe up from follow starts the window one line earlier", () => {
    expect(scrollUpLine(items, null)).toBe(tail - 1);
  });
  it("swipe up from a held window moves it one more line", () => {
    expect(scrollUpLine(items, 5)).toBe(4);
  });
  it("swipe up at the very top stays put", () => {
    expect(scrollUpLine(items, 0)).toBe(0);
  });
  it("swipe up on a thread that fits stays in follow mode", () => {
    expect(scrollUpLine(numbered(3), null)).toBeNull();
  });
  it("swipe down while following does nothing", () => {
    expect(scrollDownLine(items, null)).toBeNull();
  });
  it("swipe down at the bottom of a held window continues one line past its last screenful", () => {
    const long = numbered(200);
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
