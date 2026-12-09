import { describe, it, expect } from "vitest";
import { reduce, barText, connDot, type AppState, type StreamItem } from "../src/state/store";
import { online } from "./helpers";

describe("initialState", () => {
  it("boots on the session list, idle, empty stream", () => {
    const s = online();
    expect(s.screen).toBe("list");
    expect(s.phase).toBe("idle");
    expect(s.stream).toEqual([]);
    expect(s.pending).toBeNull();
    expect(s.turn).toBe("idle");
    expect(s.sessions).toEqual({ items: [], active: null });
    expect(s.sessionsLoaded).toBe(false);
    expect(s.history).toEqual({ loadingFor: null, failedFor: null });
  });
});

describe("reduce: sessions", () => {
  it("sets items and active from a sessions message", () => {
    const s: AppState = online();
    const next = reduce(s, { t: "sessions", items: [{ id: "a", title: "A", updated: 1 }], active: "a" });
    expect(next.sessionsLoaded).toBe(true);
    expect(next.sessions.items).toHaveLength(1);
    expect(next.sessions.active).toBe("a");
  });
  it("does not let a late sessions frame steal active while history is loading", () => {
    const s: AppState = {
      ...online(),
      screen: "session",
      sessions: { items: [{ id: "old", title: "Old", updated: 1 }], active: "selected" },
      history: { loadingFor: "selected", failedFor: null },
    };

    const next = reduce(s, {
      t: "sessions",
      items: [{ id: "selected", title: "Selected", updated: 2 }],
      active: "old",
    });

    expect(next.sessions.items).toHaveLength(1);
    expect(next.sessions.active).toBe("selected");
  });
  it("sets active from hello.ok and active messages", () => {
    let s = reduce(online(), { t: "hello.ok", caps: {}, active: "x" });
    expect(s.sessions.active).toBe("x");
    s = reduce(s, { t: "active", id: "y" });
    expect(s.sessions.active).toBe("y");
    expect(s.history).toEqual({ loadingFor: "y", failedFor: null });
  });
  it("hydrates stream from history and keeps what the wearer is doing", () => {
    const stale: StreamItem[] = [{ kind: "user", text: "stale" }];
    const items: StreamItem[] = [
      { kind: "user", text: "old question" },
      { kind: "assistant", text: "old answer" },
    ];
    const s = {
      ...online(),
      stream: stale,
      pending: { transcript: "draft" },
      phase: "review" as const,
      turn: "working" as const,
      scrollLine: 2,
      sessions: { items: [], active: "s1" },
      history: { loadingFor: "s1", failedFor: null },
    };

    const next = reduce(s, { t: "history", id: "s1", items, ok: true });

    expect(next.history).toEqual({ loadingFor: null, failedFor: null });
    expect(next.stream).toEqual(items);
    // A transcript under review, or a recording, must survive a late history frame.
    expect(next.pending).toEqual({ transcript: "draft" });
    expect(next.phase).toBe("review");
    expect(next.turn).toBe("working");
    expect(next.scrollLine).toBeNull();
  });
  it("ignores stale history for a session that is no longer active", () => {
    const s: AppState = {
      ...online(),
      sessions: { items: [], active: "current" },
      history: { loadingFor: "current", failedFor: null },
      stream: [{ kind: "user", text: "keep me" }],
    };

    const next = reduce(s, { t: "history", id: "old", items: [{ kind: "user", text: "stale" }], ok: true });

    expect(next).toBe(s);
  });
  it("hydrates pending history even after active was overwritten", () => {
    const s: AppState = {
      ...online(),
      sessions: { items: [], active: "old" },
      history: { loadingFor: "selected", failedFor: null },
    };

    const next = reduce(s, {
      t: "history",
      id: "selected",
      items: [{ kind: "user", text: "loaded" }],
      ok: true,
    });

    expect(next.sessions.active).toBe("selected");
    expect(next.stream).toEqual([{ kind: "user", text: "loaded" }]);
    expect(next.history).toEqual({ loadingFor: null, failedFor: null });
  });
  it("marks history unavailable when loading failed", () => {
    const s: AppState = {
      ...online(),
      sessions: { items: [], active: "s1" },
      history: { loadingFor: "s1", failedFor: null },
    };

    const next = reduce(s, { t: "history", id: "s1", items: [], ok: false });

    expect(next.history).toEqual({ loadingFor: null, failedFor: "s1" });
    expect(barText(next)).toBe("chat not loaded · tap to retry");
  });
});

describe("reduce: stream", () => {
  it("assistant output BEFORE the first user item is a banner", () => {
    let s = online();
    s = reduce(s, { t: "assistant.delta", text: "model: x" });
    s = reduce(s, { t: "assistant.delta", text: "\ncwd: y" });
    expect(s.stream).toEqual([{ kind: "banner", text: "model: x\ncwd: y" }]);
  });
  it("assistant output AFTER a user item is assistant text", () => {
    let s: AppState = { ...online(), stream: [{ kind: "user", text: "hi" }], scrollLine: 2 };
    s = reduce(s, { t: "assistant.delta", text: "It's" });
    s = reduce(s, { t: "assistant.delta", text: " Friday" });
    expect(s.stream).toEqual([
      { kind: "user", text: "hi" },
      { kind: "assistant", text: "It's Friday" },
    ]);
    expect(s.scrollLine).toBeNull();
  });
  it("a full assistant frame after a user item appends assistant text", () => {
    let s: AppState = { ...online(), stream: [{ kind: "user", text: "hi" }] };
    s = reduce(s, { t: "assistant", text: "hello there" });
    expect(s.stream).toEqual([
      { kind: "user", text: "hi" },
      { kind: "assistant", text: "hello there" },
    ]);
  });
  it("full assistant frames replace the current assistant snapshot", () => {
    let s: AppState = { ...online(), stream: [{ kind: "user", text: "hi" }] };
    s = reduce(s, { t: "assistant", text: "hello" });
    s = reduce(s, { t: "assistant", text: "hello there" });
    expect(s.stream).toEqual([
      { kind: "user", text: "hi" },
      { kind: "assistant", text: "hello there" },
    ]);
  });
  it("a delta after a tool opens a NEW assistant segment", () => {
    let s: AppState = { ...online(), stream: [{ kind: "user", text: "hi" }] };
    s = reduce(s, { t: "assistant.delta", text: "Checking…" });
    s = reduce(s, { t: "tool.start", name: "terminal" });
    s = reduce(s, { t: "tool.end", name: "terminal", ok: true });
    s = reduce(s, { t: "assistant.delta", text: "Done." });
    expect(s.stream).toEqual([
      { kind: "user", text: "hi" },
      { kind: "assistant", text: "Checking…" },
      { kind: "tool", name: "terminal", running: false, ok: true },
      { kind: "assistant", text: "Done." },
    ]);
  });
  it("pushes a running tool on tool.start and sets turn=working", () => {
    let s = reduce({ ...online(), scrollLine: 2 }, { t: "tool.start", name: "terminal" });
    expect(s.turn).toBe("working");
    expect(s.scrollLine).toBeNull();
    expect(s.stream).toEqual([{ kind: "tool", name: "terminal", running: true }]);
  });
  it("patches the matching running tool to done on tool.end", () => {
    let s = online();
    s = reduce(s, { t: "tool.start", name: "terminal", label: "Run terminal" });
    s = reduce(s, { t: "tool.end", name: "terminal", ok: true });
    expect(s.stream).toEqual([{ kind: "tool", name: "terminal", label: "Run terminal", running: false, ok: true }]);
  });
  it("sets turn=idle on turn.done", () => {
    let s = reduce(online(), { t: "tool.start", name: "x" });
    s = reduce(s, { t: "turn.done" });
    expect(s.turn).toBe("idle");
  });
  it("consecutive assistant deltas coalesce into one item", () => {
    let s = { ...online(), stream: [{ kind: "user", text: "hi" } as StreamItem] };
    s = reduce(s, { t: "assistant.delta", text: "First." });
    s = reduce(s, { t: "assistant.delta", text: "Second." });
    const assistant = s.stream.filter((i) => i.kind === "assistant");
    expect(assistant).toHaveLength(1);
    expect(assistant[0].kind === "assistant" && assistant[0].text).toBe("First.Second.");
  });
});

describe("reduce: transcript guard", () => {
  it("sets pending + review only when phase is transcribing", () => {
    const s = { ...online(), screen: "session" as const, phase: "transcribing" as const, scrollLine: 2 };
    const next = reduce(s, { t: "transcript", text: "add dark mode" });
    expect(next.pending).toEqual({ transcript: "add dark mode" });
    expect(next.phase).toBe("review");
    expect(next.scrollLine).toBeNull();
  });
  it("ignores a transcript that arrives in any other phase (cancel path)", () => {
    const s = { ...online(), screen: "session" as const, phase: "idle" as const };
    const next = reduce(s, { t: "transcript", text: "stale" });
    expect(next.pending).toBeNull();
    expect(next.phase).toBe("idle");
  });
  it("drops an empty/whitespace transcript back to idle (nothing to review)", () => {
    const s = { ...online(), screen: "session" as const, phase: "transcribing" as const };
    const next = reduce(s, { t: "transcript", text: "   " });
    expect(next.phase).toBe("idle");
    expect(next.pending).toBeNull();
  });
  it("a non-empty transcript still goes to review", () => {
    const s = { ...online(), screen: "session" as const, phase: "transcribing" as const };
    const next = reduce(s, { t: "transcript", text: "hello" });
    expect(next.phase).toBe("review");
    expect(next.pending).toEqual({ transcript: "hello" });
  });
});

describe("barText", () => {
  const base = { ...online(), screen: "session" as const };
  it("recording / transcribing / review", () => {
    expect(barText({ ...base, phase: "recording" })).toBe("● recording · tap to stop");
    expect(barText({ ...base, phase: "transcribing" })).toBe("transcribing…");
    expect(barText({ ...base, phase: "review", conn: "connected" })).toBe("tap = send · swipe↓ = discard");
    expect(barText({ ...base, phase: "review", conn: "reconnecting" })).toBe("offline · tap to reconnect · swipe↓ = discard");
  });
  it("idle reflects the turn state", () => {
    expect(barText({ ...base, phase: "idle", turn: "idle" })).toBe("ready");
    expect(barText({ ...base, phase: "idle", turn: "thinking" })).toBe("thinking…");
  });
  it("shows history loading before idle status", () => {
    expect(barText({
      ...base,
      phase: "idle",
      sessions: { items: [], active: "s1" },
      history: { loadingFor: "s1", failedFor: null },
    })).toBe("loading session...");
  });
  it("working says what the active tool does, not its name", () => {
    const s = { ...base, phase: "idle" as const, turn: "working" as const,
      stream: [{ kind: "tool" as const, name: "terminal", running: true }] };
    expect(barText(s)).toBe("running code…");
  });
});

describe("connDot", () => {
  it("filled when connected, hollow otherwise", () => {
    expect(connDot("connected")).toBe("●");
    expect(connDot("reconnecting")).toBe("◌");
  });
});

describe("glyphs the firmware can actually render", () => {
  // Unknown glyphs are dropped SILENTLY — no error, no placeholder, just a gap.
  // The mic emoji in the recording bar rendered as nothing at all.
  it("no bar string contains an emoji", () => {
    const emoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/u;
    const base = online();
    for (const phase of ["idle", "recording", "transcribing", "review"] as const) {
      expect(barText({ ...base, phase })).not.toMatch(emoji);
    }
  });
});
