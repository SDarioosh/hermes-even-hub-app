import { describe, it, expect } from "vitest";
import { setThreadWindow, shownThreadWindow } from "../src/ui/render";
import { threadWindow, THREAD_VIEWPORT_LINES } from "../src/ui/stream";
import type { StreamItem } from "../src/ui/stream";

/** A body container that applies contentOffset / contentLength like the firmware is documented to. */
function fakeBridge(refuseAfter = Infinity) {
  let text = "";
  const calls: { offset: number; length: number; bytes: number; heldBefore: number }[] = [];
  const bridge = {
    textContainerUpgrade: async (c: { containerID: number; contentOffset?: number; contentLength?: number; content?: string }) => {
      if (c.containerID !== 2) return true;
      const offset = c.contentOffset ?? 0;
      const length = c.contentLength ?? 0;
      const content = c.content ?? "";
      calls.push({ offset, length, bytes: new TextEncoder().encode(content).length, heldBefore: Array.from(text).length });
      if (calls.length > refuseAfter) return false;
      const chars = Array.from(text);
      text = offset === 0 && length === 0 ? content : [...chars.slice(0, offset), content, ...chars.slice(offset + length)].join("");
      return true;
    },
  };
  return { bridge: bridge as never, calls, body: () => text };
}

const reply = Array.from({ length: 60 }, (_, i) => `Point ${i + 1}: the pipeline runs lint, unit tests and a canary.`).join("\n");
const stream: StreamItem[] = [{ kind: "user", text: "status?" }, { kind: "assistant", text: reply }];

describe("opening a chat with a long latest reply", () => {
  it("uploads it in pieces that add up to the whole window, each under the byte limit", async () => {
    const f = fakeBridge();
    const w = threadWindow(stream, null);
    await setThreadWindow(f.bridge, w, THREAD_VIEWPORT_LINES);
    expect(f.calls.length).toBeGreaterThan(1);
    for (const c of f.calls) expect(c.bytes).toBeLessThanOrEqual(999);
    expect(f.calls[0]).toMatchObject({ offset: 0, length: 0 });
    for (const c of f.calls.slice(1)) {
      expect(c.length).toBe(0);
      expect(c.offset).toBe(c.heldBefore); // inserted at the end, nothing replaced
    }
    expect(f.body()).toBe(w.content);
    expect(shownThreadWindow(f.bridge)).toMatchObject({ startLine: w.startLine, endLine: w.endLine, content: w.content });
  });
  it("if an append is refused, the glasses are taken to hold only what went through", async () => {
    const f = fakeBridge(2);
    const w = threadWindow(stream, null);
    await setThreadWindow(f.bridge, w, THREAD_VIEWPORT_LINES);
    const held = shownThreadWindow(f.bridge)!;
    expect(held.content).toBe(f.body());
    expect(held.endLine).toBe(held.startLine + held.content.split("\n").length);
    expect(held.endLine).toBeLessThan(w.endLine);
    expect(w.content.startsWith(held.content)).toBe(true);
  });
});
