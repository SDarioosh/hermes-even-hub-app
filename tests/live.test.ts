import { describe, it, expect } from "vitest";
import { getTextWidth } from "@evenrealities/pretext";
import { dispatch } from "../src/input/dispatch";
import { CLIENT_CAPS, hello } from "../src/protocol";
import { READ_ONLY_TEXT, barText, isReadOnly, reduce, type AppState } from "../src/state/store";
import { threadLines } from "../src/ui/stream";
import { threadItems } from "../src/ui/quiet";
import { online } from "./helpers";

function inChat(over: Partial<AppState> = {}): AppState {
  return {
    ...online(), screen: "session",
    sessions: { items: [{ id: "c1", title: "Chat", updated: 1 }], active: "c1" },
    stream: [{ kind: "user", text: "hi" }, { kind: "assistant", text: "hello" }],
    ...over,
  };
}

describe("turns started on another surface (caps.live)", () => {
  it("the app asks for them in its hello", () => {
    expect(CLIENT_CAPS.live).toBe(true);
    expect(JSON.parse(hello("t", "g2")).caps).toEqual({ prompts: true, live: true, background: true, heartbeat: true });
  });

  it("a Desktop message joins the thread, marked, and Hermes is thinking", () => {
    const s = reduce(inChat(), { t: "turn.start", text: "typed on my laptop", from: "desktop" });
    expect(s.stream.at(-1)).toEqual({ kind: "user", text: "typed on my laptop", from: "desktop" });
    expect(s.turn).toBe("thinking");
    expect(threadLines(threadItems(s))).toContain("> (desktop) typed on my laptop");
  });

  it("its reply streams in and the turn ends like any other", () => {
    let s = reduce(inChat(), { t: "turn.start", text: "status?", from: "desktop" });
    s = reduce(s, { t: "assistant.delta", text: "All green." });
    s = reduce(s, { t: "turn.done" });
    expect(s.stream.slice(-2)).toEqual([
      { kind: "user", text: "status?", from: "desktop" }, { kind: "assistant", text: "All green." }]);
    expect(s.turn).toBe("idle");
    expect(barText(s)).toBe("ready");
  });

  it("an automation's turn adds no user line", () => {
    const s = reduce(inChat(), { t: "turn.start", text: "", from: "hermes" });
    expect(s.stream).toHaveLength(2);
    expect(s.turn).toBe("thinking");
  });

  it("does not take a queued message of the same text off the queue", () => {
    const s = reduce(inChat({ queued: ["status?"], turn: "working" }), { t: "turn.start", text: "status?", from: "desktop" });
    expect(s.queued).toEqual(["status?"]);
  });
});

describe("read-only chats (old glasses chats, bridge caps.gateway)", () => {
  const readOnly = () => inChat({ sessions: { items: [{ id: "c1", title: "Old", updated: 1, readonly: true }], active: "c1" } });

  it("the bar says so instead of ready", () => {
    expect(isReadOnly(readOnly())).toBe(true);
    expect(barText(readOnly())).toBe(READ_ONLY_TEXT);
    expect(getTextWidth(READ_ONLY_TEXT)).toBeLessThanOrEqual(568);
    expect(isReadOnly(inChat())).toBe(false);
  });

  it("a tap does not start a recording; a double tap still goes back", () => {
    const tap = dispatch(readOnly(), "click");
    expect(tap.state.phase).toBe("idle");
    expect(tap.effects).toEqual([]);
    expect(dispatch(readOnly(), "doubleClick").state.screen).toBe("list");
  });

  it("a prompt still opens from a read-only chat", () => {
    const s = readOnly();
    const withPrompt = { ...s, promptsSupported: true, prompts: [{ id: "p", kind: "clarify" as const, title: "Q", text: "", choices: [] }] };
    expect(dispatch(withPrompt, "click").state.screen).toBe("prompt");
  });
});
