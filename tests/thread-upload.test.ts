import { describe, it, expect } from "vitest";
import { setThreadWindow } from "../src/ui/render";
import { SCROLL_STEPS, scrollDownLine, scrollUpLine, threadWindow, THREAD_VIEWPORT_LINES } from "../src/ui/stream";
import type { StreamItem } from "../src/ui/stream";

/** A body container that records every upload and shows what a replace/append would leave. */
function fakeBridge() {
  let text = "";
  const calls: { offset: number; length: number; bytes: number }[] = [];
  const bridge = {
    textContainerUpgrade: async (c: { containerID: number; contentOffset?: number; contentLength?: number; content?: string }) => {
      if (c.containerID !== 2) return true;
      const content = c.content ?? "";
      calls.push({ offset: c.contentOffset ?? 0, length: c.contentLength ?? 0, bytes: new TextEncoder().encode(content).length });
      text = content;
      return true;
    },
  };
  return { bridge: bridge as never, calls, body: () => text };
}

const reply = Array.from({ length: 60 }, (_, i) => `Point ${i + 1}: the pipeline runs lint, unit tests and a canary.`).join("\n");
const stream: StreamItem[] = [{ kind: "user", text: "status?" }, { kind: "assistant", text: reply }];

// The bug this guards: a window longer than one upload went up in appended pieces, and the
// simulator (and probably the glasses) showed only the LAST piece, so after a couple of swipes
// up the screen opened on the end of the window and the next swipe jumped to the bottom.
describe("scrolling a long reply uploads one whole screen at a time", () => {
  it("every window is a single replace under the byte limit, never an append", async () => {
    const f = fakeBridge();
    let at: number | null = null;
    const visited: (number | null)[] = [];
    for (let i = 0; i < 40; i++) { at = scrollUpLine(stream, at) ?? null; visited.push(at); }
    for (let i = 0; i < 40; i++) { at = scrollDownLine(stream, at); visited.push(at); }
    for (const to of visited) await setThreadWindow(f.bridge, threadWindow(stream, to));
    expect(f.calls.length).toBeGreaterThan(10);
    for (const c of f.calls) {
      expect(c).toMatchObject({ offset: 0, length: 0 });
      expect(c.bytes).toBeLessThanOrEqual(999);
    }
  });

  it("what the body holds after a swipe is exactly the screen at the window's start", async () => {
    const f = fakeBridge();
    let at: number | null = 40;
    for (let i = 0; i < 5; i++) {
      at = scrollUpLine(stream, at);
      const w = threadWindow(stream, at);
      await setThreadWindow(f.bridge, w);
      expect(f.body()).toBe(w.content);
      expect(f.body().split("\n")).toHaveLength(THREAD_VIEWPORT_LINES);
    }
    expect(at).toBe(40 - 5 * SCROLL_STEPS[0]);
    expect(f.body().split("\n")[0]).toMatch(/^Point 2[34]:/); // line 25 is "Point 24" (line 2 is "Point 1")
  });

  it("the same screen twice is not uploaded twice", async () => {
    const f = fakeBridge();
    const w = threadWindow(stream, 10);
    await setThreadWindow(f.bridge, w);
    await setThreadWindow(f.bridge, threadWindow(stream, 10));
    expect(f.calls).toHaveLength(1);
  });
});
