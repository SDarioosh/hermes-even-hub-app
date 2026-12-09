import { describe, it, expect } from "vitest";
import { getTextWidth } from "@evenrealities/pretext";
import { dispatch } from "../src/input/dispatch";
import { barText, reduce, type AppState, type StreamItem } from "../src/state/store";
import { parseServer, textMsg } from "../src/protocol";
import { QUEUED_PREFIX, activityLabel, quietThread, threadItems } from "../src/ui/quiet";
import { streamToText } from "../src/ui/stream";
import { statusText } from "../src/ui/views";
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
    expect(quietThread(items)).toEqual([user("q"), said("Let me check.")]);
  });

  it("keeps the session banner", () => {
    const banner: StreamItem = { kind: "banner", text: "model: x" };
    expect(quietThread([banner, user("q"), said("a")])).toEqual([banner, user("q"), said("a")]);
  });

  it("shows queued messages after the thread, marked", () => {
    const items = threadItems({ stream: [user("q"), said("a")], queued: ["next one"] });
    expect(items[items.length - 1]).toEqual(user(`${QUEUED_PREFIX}next one`));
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
    expect(barText(s)).toBe("tap = queue · 2 taps = now · swipe↓ = redo");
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
