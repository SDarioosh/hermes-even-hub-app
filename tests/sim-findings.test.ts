// Fixes for what a run through the Even Hub simulator turned up (0.2.18).
import { describe, it, expect, vi } from "vitest";
import { getTextWidth } from "@evenrealities/pretext";
import { REVIEW_GRACE_MS, dispatch } from "../src/input/dispatch";
import { barText, offlineText, reduce, type AppState, type StreamItem } from "../src/state/store";
import { STOPPED_TEXT, quietThread, threadItems } from "../src/ui/quiet";
import { setThreadWindow, shownThreadWindow } from "../src/ui/render";
import { THREAD_VIEWPORT_LINES, scrollDownLine, tailStartLine, threadLines, threadWindow } from "../src/ui/stream";
import { online } from "./helpers";

const user = (text: string): StreamItem => ({ kind: "user", text });
const said = (text: string): StreamItem => ({ kind: "assistant", text });
const tool = (name: string, running = false): StreamItem =>
  ({ kind: "tool", name, label: name, running, ok: running ? undefined : true });
const lines = (n: number, tag = "Line"): string =>
  Array.from({ length: n }, (_, i) => `${tag} ${i + 1}: the canary passed.`).join("\n");
const session = (over: Partial<AppState> = {}): AppState => ({
  ...online(), screen: "session", phase: "idle", sessions: { items: [], active: "s1" }, queueSupported: true, ...over,
});

describe("a turn stopped by 'send now'", () => {
  // Q1 was interrupted mid-tool; Q2 runs and is now writing its answer.
  const stream: StreamItem[] = [user("Q1"), said("Let me check."), tool("execute_code", true), user("Q2"), said("The answer")];

  it("its tool doesn't keep the bar on 'running code…' during later turns", () => {
    expect(barText(session({ stream, turn: "working" }))).toBe("answering…");
  });
  it("turn.done and turn.start mark cut-off tools as finished", () => {
    const done = reduce(session({ stream, turn: "working" }), { t: "turn.done" });
    expect(done.stream.some((it) => it.kind === "tool" && it.running)).toBe(false);
    const started = reduce(session({ stream: stream.slice(0, 3), turn: "working", queued: ["Q2"] }), { t: "turn.start", text: "Q2" });
    expect(started.stream.some((it) => it.kind === "tool" && it.running)).toBe(false);
  });
  it("shows (stopped) instead of narration that reads like an answer", () => {
    expect(quietThread(stream)).toEqual([user("Q1"), said(STOPPED_TEXT), user("Q2"), said("The answer")]);
  });
  it("a turn still running keeps its narration until the answer starts", () => {
    const running = [user("Q"), said("Let me check."), tool("execute_code", true)];
    expect(threadItems({ stream: running, queued: [], turn: "working" })).toEqual([user("Q"), said("Let me check.")]);
    expect(threadItems({ stream: running, queued: [], turn: "idle" })).toEqual([user("Q"), said(STOPPED_TEXT)]);
  });
});

describe("status bar words", () => {
  it("says 'answering…' while the reply is written, the tool while one runs", () => {
    expect(barText(session({ stream: [user("q"), said("Here")], turn: "working" }))).toBe("answering…");
    expect(barText(session({ stream: [user("q"), said("Let me"), tool("web_search", true)], turn: "working" })))
      .toBe("searching the web…");
    expect(barText(session({ stream: [user("q")], turn: "thinking" }))).toBe("thinking…");
  });
  it("says 'connecting…' while a reconnect is under way", () => {
    expect(offlineText(session({ conn: "connecting wss://x" }))).toBe("connecting…");
    expect(offlineText(session({ conn: "reconnecting" }))).toBe("offline · tap to reconnect");
  });
  it("review says swipe down discards, and fits on one line", () => {
    const busy = session({ phase: "review", pending: { transcript: "x" }, turn: "working" });
    expect(barText(busy)).toBe("tap = queue · 2 taps = now · swipe↓ = discard");
    expect(getTextWidth(barText(busy))).toBeLessThanOrEqual(568);
  });
  it("a reconnect that finds Hermes busy says so", () => {
    const s = reduce(session({ turn: "idle" }), { t: "hello.ok", caps: { queue: true }, active: "s1", busy: true });
    expect(s.turn).toBe("working");
  });
});

describe("back to the list and into the same chat while Hermes answers", () => {
  const listed = (over: Partial<AppState>): AppState => ({
    ...online(), screen: "list", sessionsLoaded: true, queueSupported: true,
    sessions: { items: [{ id: "s1", title: "A", updated: 2 }, { id: "s2", title: "B", updated: 1 }], active: "s1" },
    ...over,
  });
  const shown = { ids: [null, "s1", "s2"] };
  it("keeps the running turn and the queue, so a tap still queues", () => {
    const r = dispatch(listed({ turn: "working", queued: ["later"] }), "click", 1, shown);
    expect(r.state.turn).toBe("working");
    expect(r.state.queued).toEqual(["later"]);
    expect(barText(r.state)).toBe("loading session...");
  });
  it("another chat starts idle", () => {
    const r = dispatch(listed({ turn: "working", queued: ["later"] }), "click", 2, shown);
    expect(r.state.turn).toBe("idle");
    expect(r.state.queued).toEqual([]);
  });
});

describe("taps right after the transcript appears", () => {
  const review = (since: number): AppState =>
    session({ phase: "review", pending: { transcript: "hello" }, reviewSince: since });
  it("are ignored, so a double tap meant to cancel can't send", () => {
    for (const g of ["click", "doubleClick"] as const) {
      const r = dispatch(review(Date.now()), g);
      expect(r.state.phase).toBe("review");
      expect(r.effects).toEqual([]);
    }
  });
  it("send once the grace is over", () => {
    const r = dispatch(review(Date.now() - REVIEW_GRACE_MS - 10), "click");
    expect(r.state.phase).toBe("idle");
    expect(r.effects[0].kind).toBe("send");
  });
  it("swipe down still discards at once", () => {
    expect(dispatch(review(Date.now()), "scrollDown").state.phase).toBe("idle");
  });
});

describe("reading while a reply streams in", () => {
  const history: StreamItem[] = [user("old"), said(lines(30, "Old"))];
  it("a window scrolled up to stays put as reply text arrives", () => {
    const s = session({ stream: [...history, user("q"), said("Part")], turn: "working", scrollLine: 3 });
    expect(reduce(s, { t: "assistant.delta", text: " more" }).scrollLine).toBe(3);
    expect(reduce(s, { t: "tool.start", name: "web_search" }).scrollLine).toBe(3);
  });
  it("following, or held at the newest lines, keeps following", () => {
    const stream = [...history, user("q"), said("Part")];
    expect(reduce(session({ stream, turn: "working" }), { t: "assistant.delta", text: "x" }).scrollLine).toBeNull();
    const atEnd = tailStartLine(threadLines(threadItems({ stream, queued: [] })).length);
    expect(reduce(session({ stream, turn: "working", scrollLine: atEnd }), { t: "assistant.delta", text: "x" }).scrollLine)
      .toBeNull();
  });
  it("a swipe past the bottom continues from what the glasses hold, not from text drawn since", () => {
    const early: StreamItem[] = [user("q"), said(lines(10))];
    const late: StreamItem[] = [user("q"), said(lines(25))];
    const held = threadWindow(early, null);
    expect(scrollDownLine(late, null, held.endLine)).toBe(held.endLine - THREAD_VIEWPORT_LINES + 1);
  });
});

describe("the body isn't redrawn for reply text below the screen", () => {
  const bridge = () => ({ textContainerUpgrade: vi.fn(async () => true) }) as any;
  const win = (n: number) => threadWindow([user("q"), said(lines(n))], null);

  it("once the reply fills the screen, more lines below it don't touch the body", async () => {
    const b = bridge();
    await setThreadWindow(b, win(12), THREAD_VIEWPORT_LINES);
    await setThreadWindow(b, win(14), THREAD_VIEWPORT_LINES);
    await setThreadWindow(b, win(18), THREAD_VIEWPORT_LINES);
    expect(b.textContainerUpgrade).toHaveBeenCalledTimes(1);
    expect(shownThreadWindow(b)?.endLine).toBe(win(12).endLine);
  });
  it("a reply still within the screen redraws as it grows", async () => {
    const b = bridge();
    await setThreadWindow(b, win(2), THREAD_VIEWPORT_LINES);
    await setThreadWindow(b, win(3), THREAD_VIEWPORT_LINES);
    expect(b.textContainerUpgrade).toHaveBeenCalledTimes(2);
  });
  it("a different window (a scroll) redraws", async () => {
    const b = bridge();
    await setThreadWindow(b, win(20), THREAD_VIEWPORT_LINES);
    await setThreadWindow(b, threadWindow([user("q"), said(lines(20))], 5), THREAD_VIEWPORT_LINES);
    expect(b.textContainerUpgrade).toHaveBeenCalledTimes(2);
  });
});

describe("a bridge that can't queue (installed but not loaded: Hermes wasn't restarted)", () => {
  // What happened: the app was sent to an old bridge without caps.queue, so a tap at review
  // while Hermes answered sent a plain message, which Hermes's default busy mode turned into
  // an interrupt, and the bar had said only "tap = send".
  const old = { t: "hello.ok" as const, caps: { models: true }, active: "s1" };
  it("says so once on connecting", () => {
    const s = reduce(session({ queueSupported: false }), old);
    expect(barText(s)).toBe("error: bridge out of date, restart Hermes");
    const again = reduce({ ...s, notice: "" }, old);
    expect(again.notice).toBe("");
  });
  it("survives the tap that opens a chat, where the bar can show it", () => {
    const listed: AppState = { ...reduce(session({ queueSupported: false }), old), screen: "list", sessionsLoaded: true,
      sessions: { items: [{ id: "s1", title: "A", updated: 1 }], active: null } };
    const opened = dispatch(listed, "click", 1, { ids: [null, "s1"] }).state;
    expect(opened.screen).toBe("session");
    expect(opened.notice).toBe("bridge out of date, restart Hermes");
    expect(dispatch(opened, "scrollUp").state.notice).toBe("");
  });
  it("a current bridge says nothing", () => {
    expect(reduce(session(), { t: "hello.ok", caps: { queue: true }, active: "s1" }).notice).toBe("");
  });
  it("at review while Hermes answers, the bar says a tap will send now, not queue", () => {
    const s = session({ queueSupported: false, phase: "review", pending: { transcript: "x" }, turn: "working" });
    expect(barText(s)).toBe("can't queue · tap = send now · swipe↓ = discard");
    expect(getTextWidth(barText(s))).toBeLessThanOrEqual(568);
    expect(barText({ ...s, turn: "idle" })).toBe("tap = send · swipe↓ = discard");
  });
});
