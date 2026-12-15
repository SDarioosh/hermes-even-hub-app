import { afterEach, describe, it, expect, vi } from "vitest";
import { dispatch } from "../src/input/dispatch";
import { type AppState } from "../src/state/store";
import { sessionsNew, sessionsSwitch, textMsg, sessionsList } from "../src/protocol";
import { SCROLL_BURST_MS, THREAD_VIEWPORT_LINES, scrollStepLines, threadWindow } from "../src/ui/stream";
import { buildListView } from "../src/ui/views";
import { online } from "./helpers";

function listWith(items: { id: string; title: string; updated?: number }[]): AppState {
  return {
    ...online(),
    sessionsLoaded: true,
    sessions: { items: items.map((i) => ({ ...i, updated: i.updated ?? 0 })), active: null },
  };
}

describe("dispatch: list", () => {
  it("ignores taps until sessions hydrate", () => {
    const r = dispatch(online(), "click", 0);
    expect(r.state.screen).toBe("list");
    expect(r.effects).toEqual([]);
  });

  it("index 0 (or undefined) creates + opens a new session", () => {
    const r = dispatch(listWith([{ id: "a", title: "A" }]), "click", undefined);
    expect(r.state.screen).toBe("session");
    expect(r.state.phase).toBe("idle");
    expect(r.state.stream).toEqual([]);
    expect(r.effects).toEqual([{ kind: "send", frame: sessionsNew() }]);
  });
  it("index 1 opens the first existing session", () => {
    const r = dispatch(listWith([{ id: "a", title: "A" }, { id: "b", title: "B" }]), "click", 1);
    expect(r.state.screen).toBe("session");
    expect(r.state.sessions.active).toBe("a");
    expect(r.effects).toEqual([{ kind: "send", frame: sessionsSwitch("a") }]);
  });
  it("index 1 opens the newest session when the server sends oldest-first", () => {
    const r = dispatch(listWith([
      { id: "old", title: "Old", updated: 1 },
      { id: "new", title: "New", updated: 3 },
      { id: "middle", title: "Middle", updated: 2 },
    ]), "click", 1);
    expect(r.state.screen).toBe("session");
    expect(r.state.sessions.active).toBe("new");
    expect(r.effects).toEqual([{ kind: "send", frame: sessionsSwitch("new") }]);
  });
  it("list indexes follow newest-first order after the new row", () => {
    const r = dispatch(listWith([
      { id: "old", title: "Old", updated: 1 },
      { id: "new", title: "New", updated: 3 },
      { id: "middle", title: "Middle", updated: 2 },
    ]), "click", 2);
    expect(r.state.sessions.active).toBe("middle");
    expect(r.effects).toEqual([{ kind: "send", frame: sessionsSwitch("middle") }]);
  });
  it("double-press exits the app", () => {
    const r = dispatch(listWith([]), "doubleClick");
    expect(r.effects).toEqual([{ kind: "exit" }]);
    expect(r.state.screen).toBe("list");
  });
  it("scroll is a no-op on the list", () => {
    const r = dispatch(listWith([{ id: "a", title: "A" }]), "scrollUp");
    expect(r.effects).toEqual([]);
    expect(r.state.screen).toBe("list");
  });
  it("unresolved list selection does not create a new session", () => {
    const r = dispatch(listWith([{ id: "a", title: "A" }]), "click", -1);
    expect(r.state.screen).toBe("list");
    expect(r.effects).toEqual([]);
  });
});

function session(phase: AppState["phase"]): AppState {
  return { ...online(), screen: "session", phase };
}

describe("dispatch: session idle", () => {
  it("holding the side starts recording", () => {
    const r = dispatch({ ...session("idle"), scrollLine: 3 }, "longPress");
    expect(r.state.phase).toBe("recording");
    expect(r.state.held).toBe(true);
    expect(r.state.scrollLine).toBeNull();
    expect(r.effects).toEqual([{ kind: "startMic" }]);
  });
  it("double-press returns to the list", () => {
    const r = dispatch(session("idle"), "doubleClick");
    expect(r.state.screen).toBe("list");
    expect(r.effects).toEqual([{ kind: "send", frame: sessionsList() }]);
  });
});

describe("dispatch: session recording", () => {
  it("tap stops + moves to transcribing", () => {
    const r = dispatch(session("recording"), "click");
    expect(r.state.phase).toBe("transcribing");
    expect(r.effects).toEqual([{ kind: "stopMic" }]);
  });
  it("double-press cancels back to idle (still stops the mic)", () => {
    const r = dispatch(session("recording"), "doubleClick");
    expect(r.state.phase).toBe("idle");
    expect(r.effects).toEqual([{ kind: "stopMic" }]);
  });
});

function review(transcript: string): AppState {
  return { ...online(), screen: "session", phase: "review", pending: { transcript } };
}

describe("dispatch: session review", () => {
  it("tap does not send while offline (the message would be dropped)", () => {
    const s = { ...review("hello"), conn: "reconnecting" };
    const r = dispatch(s, "click");
    expect(r.effects).toEqual([{ kind: "reconnect" }]);
    expect(r.state.phase).toBe("review");
    expect(r.state.pending).toEqual({ transcript: "hello" });
  });
  it("tap sends: pushes a user item, clears pending, thinks", () => {
    const r = dispatch(review("add dark mode"), "click");
    expect(r.state.stream).toEqual([{ kind: "user", text: "add dark mode" }]);
    expect(r.state.pending).toBeNull();
    expect(r.state.phase).toBe("idle");
    expect(r.state.turn).toBe("thinking");
    expect(r.effects).toEqual([{ kind: "send", frame: textMsg("add dark mode") }]);
  });
  it("swipe-down redoes: clears pending, no send, stream untouched", () => {
    const r = dispatch(review("oops"), "scrollDown");
    expect(r.state.pending).toBeNull();
    expect(r.state.phase).toBe("idle");
    expect(r.state.stream).toEqual([]);
    expect(r.effects).toEqual([]);
  });
  it("double-press sends too (\"send now\"), so it never discards a message", () => {
    const r = dispatch(review("add dark mode"), "doubleClick");
    expect(r.state.screen).toBe("session");
    expect(r.state.pending).toBeNull();
    expect(r.state.turn).toBe("thinking");
    expect(r.effects).toEqual([{ kind: "send", frame: textMsg("add dark mode") }]);
  });
  it("tap send resets scroll to follow mode (null)", () => {
    const r = dispatch({ ...review("hello"), scrollLine: 3 }, "click");
    expect(r.state.scrollLine).toBeNull();
  });
});

describe("dispatch: session transcribing", () => {
  it("double-press escapes a stuck transcribing back to idle", () => {
    const r = dispatch(session("transcribing"), "doubleClick");
    expect(r.state.phase).toBe("idle");
    expect(r.effects).toEqual([]);
  });
  it("tap/scroll are no-ops while transcribing", () => {
    expect(dispatch(session("transcribing"), "click").state.phase).toBe("transcribing");
    expect(dispatch(session("transcribing"), "scrollDown").effects).toEqual([]);
  });
});

function longSession(): AppState {
  const big = "x".repeat(800); // multiple measured viewport windows
  return {
    ...online(),
    screen: "session",
    phase: "idle",
    stream: [{ kind: "user", text: "hi" }, { kind: "assistant", text: big }],
  };
}

describe("dispatch: session idle scrolling", () => {
  it("following a long reply shows it from its first line; scrollUp reaches the question", () => {
    expect(threadWindow(longSession().stream, null).startLine).toBe(2); // "> question", blank, reply
    const r = dispatch(longSession(), "scrollUp");
    expect(r.state.scrollLine).toBe(0);
    expect(r.effects).toEqual([]);
  });
  it("scrollUp clamps at the first line", () => {
    const r = dispatch({ ...longSession(), scrollLine: 0 }, "scrollUp");
    expect(r.state.scrollLine).toBe(0);
  });
  it("scrollDown to the end of a long reply holds the last screenful, not its first line", () => {
    const total = threadWindow(longSession().stream, null).totalLines;
    const end = total - THREAD_VIEWPORT_LINES;
    const r = dispatch({ ...longSession(), scrollLine: end - 1 }, "scrollDown");
    expect(r.state.scrollLine).toBe(end);
  });
  it("scrollDown back to the newest screenful resumes follow when the reply is short", () => {
    const s: AppState = { ...longSession(), stream: [...longSession().stream, { kind: "user", text: "ok" }, { kind: "assistant", text: "fine" }] };
    const total = threadWindow(s.stream, null).totalLines;
    const r = dispatch({ ...s, scrollLine: total - THREAD_VIEWPORT_LINES - 1 }, "scrollDown");
    expect(r.state.scrollLine).toBeNull();
  });
  it("scrollUp on a single-page stream stays in follow mode (no-op)", () => {
    const s: AppState = {
      ...online(), screen: "session", phase: "idle",
      stream: [{ kind: "user", text: "hi" }],
    };
    const r = dispatch(s, "scrollUp");
    expect(r.state.scrollLine).toBeNull();
  });
});

describe("dispatch: swipe speed", () => {
  const long = (): AppState => ({ ...longSession(), stream: [{ kind: "user", text: Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join("\n") }], scrollLine: 100 });
  afterEach(() => vi.useRealTimers());

  it("every swipe moves the window, in either direction", () => {
    let s = long();
    for (let i = 0; i < 6; i++) {
      const to = dispatch(s, "scrollUp").state;
      expect(to.scrollLine).toBeLessThan(s.scrollLine!);
      s = dispatch(to, "scrollDown").state;
    }
  });
  it("swipes in quick succession move further, and a pause starts slow again", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    let s = long();
    const moved: number[] = [];
    for (let i = 0; i < 5; i++) {
      const before = s.scrollLine!;
      s = dispatch(s, "scrollUp").state;
      moved.push(before - s.scrollLine!);
      vi.advanceTimersByTime(SCROLL_BURST_MS - 100);
    }
    expect(moved[0]).toBe(scrollStepLines(0));
    expect(moved[4]).toBe(scrollStepLines(4));
    expect(moved[4]).toBeGreaterThan(moved[0]);
    vi.advanceTimersByTime(SCROLL_BURST_MS + 1);
    const before = s.scrollLine!;
    expect(before - dispatch(s, "scrollUp").state.scrollLine!).toBe(scrollStepLines(0));
  });
  it("reversing direction starts slow again", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    let s = long();
    for (let i = 0; i < 4; i++) { s = dispatch(s, "scrollUp").state; vi.advanceTimersByTime(100); }
    const before = s.scrollLine!;
    expect(dispatch(s, "scrollDown").state.scrollLine! - before).toBe(scrollStepLines(0));
  });
});

describe("a tap resolves against the rows on screen", () => {
  // The glasses report a tap as an INDEX into what they are displaying, and the
  // list re-sorts by recency whenever a `sessions` frame lands. Resolving that
  // index against live state opens whatever moved into the slot.
  it("opens the row the wearer touched, even after the list re-sorts", () => {
    const before = listWith([
      { id: "a", title: "A", updated: 200 },
      { id: "b", title: "B", updated: 100 },
    ]);
    const shown = buildListView(before);
    expect(shown.ids).toEqual([null, "a", "b"]);

    // A `sessions` frame lands and B is now the most recent.
    const after = listWith([
      { id: "a", title: "A", updated: 200 },
      { id: "b", title: "B", updated: 300 },
    ]);

    // Row 1 still shows A on screen.
    expect(dispatch(after, "click", 1, shown).effects).toEqual([
      { kind: "send", frame: sessionsSwitch("a") },
    ]);
    // Without the snapshot it resolves against live state and opens B.
    expect(dispatch(after, "click", 1).effects).toEqual([
      { kind: "send", frame: sessionsSwitch("b") },
    ]);
  });
});
