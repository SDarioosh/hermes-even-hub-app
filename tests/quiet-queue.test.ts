import { describe, it, expect } from "vitest";
import { getTextWidth } from "@evenrealities/pretext";
import { dispatch } from "../src/input/dispatch";
import { MAX_RECORDING_MS, barText, clock, reduce, type AppState, type StreamItem } from "../src/state/store";
import { parseServer, queueNowMsg, textMsg } from "../src/protocol";
import { activityLabel, quietThread, threadItems } from "../src/ui/quiet";
import { SCROLL_STEPS, THREAD_VIEWPORT_LINES, readingPosition, replyStartLine, scrollDownLine, streamToText } from "../src/ui/stream";
import { positionBar, statusText } from "../src/ui/views";
import { online } from "./helpers";

const user = (text: string): StreamItem => ({ kind: "user", text });
const said = (text: string): StreamItem => ({ kind: "assistant", text });
const tool = (name: string, running = false): StreamItem =>
  ({ kind: "tool", name, label: `${name}: print("hi")`, running, ok: running ? undefined : true });

describe("quiet thread: the answer, not the working", () => {
  it("drops tool calls and the narration before them, keeping the turn's last text", () => {
    const items = [
      user("what's the weather"),
      said("Let me check."), tool("web_search"), said("Looking closer."), tool("execute_code"),
      said("Sunny, 21°C."),
    ];
    expect(quietThread(items)).toEqual([user("what's the weather"), said("Sunny, 21°C.")]);
    expect(streamToText(quietThread(items))).not.toContain("execute_code");
  });

  it("keeps each turn's own answer", () => {
    const items = [user("a"), said("x"), tool("t"), said("A"), user("b"), said("B")];
    expect(quietThread(items)).toEqual([user("a"), said("A"), user("b"), said("B")]);
  });

  it("while a tool runs, the narration so far stays readable", () => {
    const items = [user("q"), said("Let me check."), tool("terminal", true)];
    expect(quietThread(items, true)).toEqual([user("q"), said("Let me check.")]);
  });

  it("keeps the session banner", () => {
    const banner: StreamItem = { kind: "banner", text: "model: x" };
    expect(quietThread([banner, user("q"), said("a")])).toEqual([banner, user("q"), said("a")]);
  });

  it("shows queued messages after the thread, marked", () => {
    const items = threadItems({ stream: [user("q"), said("a")], queued: ["next one"] });
    expect(items[items.length - 1]).toEqual({ kind: "user", text: "next one", queued: true });
    expect(streamToText(items).split("\n").at(-1)).toBe("> (queued) next one");
  });
});

describe("activityLabel", () => {
  it.each([
    ["execute_code", "running code"],
    ["terminal", "running code"],
    ["mcp__browser_exec", "browsing"],
    ["web_search", "searching the web"],
    ["web_extract", "searching the web"],
    ["read_file", "reading files"],
    ["search_files", "reading files"],
    ["patch", "editing files"],
    ["skill_view", "checking skills"],
    ["memory", "checking memory"],
    ["delegate_task", "delegating"],
    ["vision_analyze", "looking"],
    ["something_new", "working"],
  ])("%s → %s", (name, label) => {
    expect(activityLabel(name)).toBe(label);
  });
});

function busyReview(text: string, extra: Partial<AppState> = {}): AppState {
  return {
    ...online(), screen: "session", phase: "review", pending: { transcript: text },
    turn: "working", queueSupported: true, sessions: { items: [], active: "s1" }, ...extra,
  };
}

describe("sending while Hermes is answering", () => {
  it("a tap queues the message behind the running turn", () => {
    const r = dispatch(busyReview("and the weekend?", { queued: ["first"] }), "click");
    expect(r.state.phase).toBe("idle");
    expect(r.state.pending).toBeNull();
    expect(r.state.queued).toEqual(["first", "and the weekend?"]);
    expect(r.state.turn).toBe("working");               // the running turn carries on
    expect(r.effects).toEqual([{ kind: "send", frame: textMsg("and the weekend?", "queue") }]);
  });

  it("a double tap sends it now, ahead of anything queued", () => {
    const r = dispatch(busyReview("stop, do this", { queued: ["first"] }), "doubleClick");
    expect(r.state.queued).toEqual(["stop, do this", "first"]);
    expect(r.effects).toEqual([{ kind: "send", frame: textMsg("stop, do this", "now") }]);
  });

  it("an older bridge without a queue gets a plain message", () => {
    const r = dispatch(busyReview("hi", { queueSupported: false }), "click");
    expect(r.effects).toEqual([{ kind: "send", frame: textMsg("hi") }]);
    expect(r.state.queued).toEqual([]);
  });

  it("offline, either tap reconnects instead of losing the message", () => {
    for (const g of ["click", "doubleClick"] as const) {
      const r = dispatch(busyReview("hi", { conn: "reconnecting" }), g);
      expect(r.effects).toEqual([{ kind: "reconnect" }]);
      expect(r.state.pending).not.toBeNull();
    }
  });

  it("the status bar says what tap and double tap do, and fits on one line", () => {
    const s = busyReview("hi");
    expect(barText(s)).toBe("tap = queue · 2 taps = now · swipe↓ = discard");
    expect(statusText(s)).toBe(barText(s));             // not cut short
    expect(getTextWidth(barText(s))).toBeLessThanOrEqual(568);
  });

  it("the status bar counts what is waiting", () => {
    const s = { ...busyReview("x"), phase: "idle" as const, pending: null, queued: ["a", "b"],
      stream: [user("q"), tool("execute_code", true)] };
    expect(barText(s)).toBe("running code… · 2 queued");
  });
});

describe("queue frames", () => {
  it("parses the new frames", () => {
    expect(parseServer(JSON.stringify({ t: "queue", items: ["a"] }))).toEqual({ t: "queue", items: ["a"] });
    expect(parseServer(JSON.stringify({ t: "turn.start", text: "a" }))).toEqual({ t: "turn.start", text: "a" });
  });

  it("hello.ok turns the queue on and restores what the bridge still holds", () => {
    const s = reduce(online(), { t: "hello.ok", caps: { queue: true }, active: null, queued: ["a"] });
    expect(s.queueSupported).toBe(true);
    expect(s.queued).toEqual(["a"]);
    const old = reduce(s, { t: "hello.ok", caps: {}, active: null });
    expect(old.queueSupported).toBe(false);
    expect(old.queued).toEqual([]);
  });

  it("queue replaces the list; turn.start moves the message into the thread", () => {
    let s: AppState = { ...online(), screen: "session", turn: "working", queued: ["a", "b"],
      stream: [user("q"), said("partial")] };
    s = reduce(s, { t: "queue", items: ["b"] });
    expect(s.queued).toEqual(["b"]);
    s = reduce(s, { t: "turn.start", text: "a" });
    expect(s.stream[s.stream.length - 1]).toEqual(user("a"));
    expect(s.turn).toBe("thinking");
    expect(s.queued).toEqual(["b"]);
    s = reduce(s, { t: "turn.start", text: "b" });
    expect(s.queued).toEqual([]);
  });

  it("opening another chat forgets the old chat's queue", () => {
    const s: AppState = { ...online(), sessionsLoaded: true, queued: ["a"],
      sessions: { items: [{ id: "x", title: "X", updated: 1 }], active: null } };
    const r = dispatch(s, "click", 1, { ids: [null, "x"] });
    expect(r.state.screen).toBe("session");
    expect(r.state.queued).toEqual([]);
  });
});

describe("long replies in the status bar", () => {
  // "> q", a blank line, then a 40-line reply: lines 2-41 of 42. Following opens at line 2.
  const reply: StreamItem[] = [user("q"), said(Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n"))];
  const s: AppState = { ...online(), screen: "session", phase: "idle", stream: reply };
  const VIEW = THREAD_VIEWPORT_LINES;

  it("says nothing while following, or once the newest lines are on screen", () => {
    expect(statusText({ ...s, scrollLine: null })).toBe("ready");
    expect(statusText({ ...s, scrollLine: 42 - VIEW })).toBe("ready");
  });
  it("inside the latest reply it counts that reply, not the whole chat", () => {
    // Window 12..18 of a reply that runs lines 2..41: 17 of its 40 lines are behind the bottom.
    const at = readingPosition(reply, 12)!;
    expect(at.history).toBe(false);
    expect(at.fraction).toBeCloseTo((12 + VIEW - 2) / 40);
    expect(statusText({ ...s, scrollLine: 12 })).toBe("ready · [####------] 42%");
  });
  it("a long chat before the reply doesn't push the reading position up", () => {
    const older: StreamItem[] = Array.from({ length: 30 }, (_, i) => [user(`old ${i}`), said(`older answer ${i}`)]).flat();
    const chat = [...older, ...reply];
    const start = replyStartLine(chat)!;
    // The first swipe down from the reply's first line must read as near its beginning.
    const first = scrollDownLine(chat, null)!;
    expect(first).toBe(start + SCROLL_STEPS[0]);
    expect(readingPosition(chat, first)!.fraction).toBeLessThan(0.3);
  });
  it("above the reply it is history, counted over the whole chat", () => {
    const at = readingPosition(reply, 0)!;
    expect(at.history).toBe(true);
    expect(at.fraction).toBeCloseTo(VIEW / 42);
    expect(statusText({ ...s, scrollLine: 0 })).toBe("ready · history [#---------] 16%");
  });
  it("the bar is never full or empty before the text ends", () => {
    expect(positionBar(0)).toBe("[#---------] 1%");
    expect(positionBar(0.999)).toBe("[#########-] 99%");
    expect(positionBar(0.5)).toBe("[#####-----] 50%");
  });
  it("reading down a reply only ever moves the bar forward, and ends with no bar", () => {
    let at: number | null = replyStartLine(reply);
    let last = 0;
    for (let i = 0; i < 40 && at !== null; i++) {
      at = scrollDownLine(reply, at);
      const pos = at === null ? null : readingPosition(reply, at);
      if (!pos) break;
      expect(pos.history).toBe(false);
      expect(pos.fraction).toBeGreaterThan(last);
      last = pos.fraction;
    }
    expect(last).toBeGreaterThan(0.8);
    expect(statusText({ ...s, scrollLine: at })).toBe("ready");
  });
  it("shows nothing while recording or reviewing", () => {
    expect(statusText({ ...s, phase: "recording", scrollLine: 12 })).not.toMatch(/\[#/);
  });
  it("still fits the one-line bar next to a long notice", () => {
    expect(getTextWidth(statusText({ ...s, scrollLine: 0, notice: "x".repeat(200) }))).toBeLessThanOrEqual(568);
    expect(statusText({ ...s, scrollLine: 0, notice: "x".repeat(200) })).toMatch(/\] 16%$/);
  });
});

describe("recording timer", () => {
  const t0 = 1_000_000;
  const rec = (since: number): AppState => ({ ...online(), screen: "session", phase: "recording", recordingSince: since });
  it("counts up while recording", () => {
    expect(barText(rec(t0), t0 + 7_400)).toBe("● 0:07 recording · tap to stop");
    expect(barText(rec(t0), t0 + 65_000)).toBe("● 1:05 recording · tap to stop");
  });
  it("says when it will stop near the limit, and never shows past it", () => {
    expect(MAX_RECORDING_MS).toBe(120_000);
    expect(barText(rec(t0), t0 + 110_000)).toBe("● 1:50 · stops at 2:00 · tap to stop");
    expect(barText(rec(t0), t0 + 125_000)).toBe("● 2:00 · stops at 2:00 · tap to stop");
    expect(getTextWidth(barText(rec(t0), t0 + 110_000))).toBeLessThanOrEqual(568);
  });
  it("a hold that starts recording starts the clock", () => {
    const before = Date.now();
    const r = dispatch({ ...online(), screen: "session", phase: "idle", sessions: { items: [], active: "s1" } }, "longPress");
    expect(r.state.phase).toBe("recording");
    expect(r.state.recordingSince).toBeGreaterThanOrEqual(before);
  });
  it("clock formats m:ss", () => {
    expect(clock(0)).toBe("0:00");
    expect(clock(59_999)).toBe("0:59");
    expect(clock(600_000)).toBe("10:00");
  });
});

describe("send a queued message now (caps.queueNow)", () => {
  const queuedChat = (extra: Partial<AppState> = {}): AppState => ({
    ...online(), screen: "session", phase: "idle", turn: "working",
    queueSupported: true, queueNowSupported: true, queued: ["first", "second"],
    sessions: { items: [], active: "s1" }, sessionsLoaded: true, ...extra,
  });

  it("a tap sends the most recently queued message now, ahead of the rest", () => {
    const r = dispatch(queuedChat(), "click");
    expect(r.state.queued).toEqual(["second", "first"]);
    expect(r.effects).toEqual([{ kind: "send", frame: queueNowMsg() }]);
  });
  it("an older bridge without the cap: the tap still does nothing", () => {
    const r = dispatch(queuedChat({ queueNowSupported: false }), "click");
    expect(r.effects).toEqual([]);
    expect(r.state.queued).toEqual(["first", "second"]);
  });
  it("nothing queued: the tap still does nothing", () => {
    const r = dispatch(queuedChat({ queued: [] }), "click");
    expect(r.effects).toEqual([]);
  });
  it("offline: the tap reconnects instead", () => {
    const r = dispatch(queuedChat({ conn: "reconnecting" }), "click");
    expect(r.effects).toEqual([{ kind: "reconnect" }]);
  });
  it("a waiting question still opens instead", () => {
    const r = dispatch(queuedChat({
      prompts: [{ id: "p", kind: "clarify", title: "?", text: "", choices: [] }],
    }), "click");
    expect(r.state.screen).toBe("prompt");
    expect(r.effects).toEqual([]);
  });
  it("the bar offers the tap and fits on one line", () => {
    const s = queuedChat({ stream: [user("q"), tool("execute_code", true)] });
    expect(barText(s)).toBe("running code… · 2 queued · tap = send now");
    expect(getTextWidth(barText(s))).toBeLessThanOrEqual(568);
    expect(barText({ ...s, queueNowSupported: false })).toBe("running code… · 2 queued");
  });
  it("hello.ok turns the cap on, and an old bridge does not have it", () => {
    const s = reduce(online(), { t: "hello.ok", caps: { queue: true, queueNow: true }, active: null });
    expect(s.queueNowSupported).toBe(true);
    const old = reduce(s, { t: "hello.ok", caps: { queue: true }, active: null });
    expect(old.queueNowSupported).toBe(false);
  });
  it("queueing at review, then tapping, sends the message now", () => {
    const q = dispatch(busyReview("oops", { queued: [], queueNowSupported: true }), "click");
    expect(q.state.queued).toEqual(["oops"]);
    expect(q.state.phase).toBe("idle");
    const r = dispatch(q.state, "click");
    expect(r.effects).toEqual([{ kind: "send", frame: queueNowMsg() }]);
    expect(r.state.queued).toEqual(["oops"]);
  });
});
