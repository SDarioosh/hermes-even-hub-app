import { describe, it, expect, vi } from "vitest";
import { getTextWidth } from "@evenrealities/pretext";
import { OsEventTypeList } from "@evenrealities/even_hub_sdk";
import { dispatch, REVIEW_GRACE_MS } from "../src/input/dispatch";
import { routeEvent, type InputActions } from "../src/input/router";
import { AUTO_SEND_MS, MIN_HOLD_MS, autoSendEligible, barText, type AppState } from "../src/state/store";
import { textMsg } from "../src/protocol";
import { online } from "./helpers";

const chat = (over: Partial<AppState> = {}): AppState =>
  ({ ...online(), screen: "session", phase: "idle", sessions: { items: [], active: "s1" }, ...over });

const held = (since: number): AppState => chat({ phase: "recording", held: true, recordingSince: since });

describe("hold to talk", () => {
  it("a tap in an idle chat no longer records", () => {
    const r = dispatch(chat(), "click");
    expect(r.state.phase).toBe("idle");
    expect(r.effects).toEqual([]);
  });

  it("holding starts the mic; letting go transcribes", () => {
    const start = dispatch(chat(), "longPress");
    expect(start.state).toMatchObject({ phase: "recording", held: true });
    expect(start.effects).toEqual([{ kind: "startMic" }]);
    const end = dispatch({ ...start.state, recordingSince: Date.now() - 2000 }, "longRelease");
    expect(end.state.phase).toBe("transcribing");
    expect(end.effects).toEqual([{ kind: "stopMic" }]);
  });

  it("a hold shorter than a slip of the finger is dropped, not transcribed", () => {
    const end = dispatch(held(Date.now() - (MIN_HOLD_MS - 100)), "longRelease");
    expect(end.state.phase).toBe("idle");
    expect(end.effects).toEqual([{ kind: "stopMic" }]);
  });

  it("a stray tap does not end a recording that is still held; a double tap still cancels", () => {
    const s = held(Date.now() - 3000);
    expect(dispatch(s, "click")).toEqual({ state: s, effects: [] });
    const cancel = dispatch(s, "doubleClick");
    expect(cancel.state.phase).toBe("idle");
    expect(cancel.effects).toEqual([{ kind: "stopMic" }]);
  });

  it("a release with nothing recording does nothing", () => {
    for (const phase of ["idle", "transcribing", "review"] as const) {
      const s = chat({ phase, pending: phase === "review" ? { transcript: "hi" } : null, reviewSince: Date.now() });
      expect(dispatch(s, "longRelease").effects).toEqual([]);
    }
  });

  it("holding while offline reconnects instead of recording", () => {
    const r = dispatch({ ...chat(), conn: "closed" }, "longPress");
    expect(r.state.phase).toBe("idle");
    expect(r.effects).toEqual([{ kind: "reconnect" }]);
  });

  it("holding does nothing in a read-only chat or while Hermes waits on a prompt", () => {
    const waiting = chat({ prompts: [{ id: "p", kind: "approval", text: "ok?", choices: [] } as never] });
    expect(dispatch(waiting, "longPress").effects).toEqual([]);
    expect(dispatch(waiting, "longPress").state.phase).toBe("idle");
  });

  it("the recording cap (a release) still transcribes a held recording", () => {
    expect(dispatch(held(Date.now() - 120_000), "longRelease").state.phase).toBe("transcribing");
  });

  it("holding is ignored on lists", () => {
    const r = dispatch({ ...online(), screen: "list", sessionsLoaded: true }, "longPress");
    expect(r.effects).toEqual([]);
    expect(r.state.screen).toBe("list");
  });

  it("the bar says to release while held, to tap otherwise", () => {
    expect(barText(held(1000), 4000)).toBe("● 0:03 recording · release to stop");
    expect(barText({ ...held(1000), held: false }, 4000)).toBe("● 0:03 recording · tap to stop");
  });
});

describe("auto-send after review", () => {
  const review = (over: Partial<AppState> = {}): AppState =>
    chat({ phase: "review", pending: { transcript: "hello" }, reviewSince: 1_000_000, ...over });

  it("is five seconds", () => expect(AUTO_SEND_MS).toBe(5000));

  it("the bar counts down and every state fits the bar", () => {
    const idle = review();
    const busy = review({ turn: "working", queueSupported: true });
    const answering = review({ answering: "q1", prompts: [{ id: "q1", kind: "clarify", text: "?", choices: [] } as never] });
    expect(barText(idle, 1_000_000)).toBe("sending in 5s · tap = now · swipe↓ = discard");
    expect(barText(idle, 1_002_100)).toBe("sending in 3s · tap = now · swipe↓ = discard");
    expect(barText(idle, 1_009_000)).toBe("sending in 0s · tap = now · swipe↓ = discard");
    for (const s of [idle, busy, answering]) {
      for (const now of [1_000_000, 1_004_999]) {
        expect(getTextWidth(barText(s, now))).toBeLessThanOrEqual(568);
      }
    }
  });

  it("eligibility: only when a send would not interrupt and the bridge is there", () => {
    expect(autoSendEligible(review())).toBe(true);
    expect(autoSendEligible(review({ turn: "working", queueSupported: true }))).toBe(true);
    // Sending would interrupt a running turn on a bridge without the queue: the wearer must tap.
    expect(autoSendEligible(review({ turn: "working", queueSupported: false }))).toBe(false);
    expect(autoSendEligible({ ...review(), conn: "closed" })).toBe(false);
    expect(autoSendEligible(chat())).toBe(false);
    expect(barText(review({ turn: "working", queueSupported: false }), 1_000_000))
      .toBe("can't queue · tap = send now · swipe↓ = discard");
  });

  it("the auto-send is the same click as a tap; swipe down still discards", () => {
    const s = review({ reviewSince: Date.now() - AUTO_SEND_MS });
    expect(Date.now() - s.reviewSince).toBeGreaterThan(REVIEW_GRACE_MS);
    const sent = dispatch(s, "click");
    expect(sent.effects).toEqual([{ kind: "send", frame: textMsg("hello") }]);
    expect(sent.state.phase).toBe("idle");
    const discarded = dispatch(s, "scrollDown");
    expect(discarded.state).toMatchObject({ phase: "idle", pending: null });
    expect(discarded.effects).toEqual([]);
  });
});

describe("router: long press", () => {
  const actions = (): InputActions => ({
    onClick: vi.fn(), onDoubleClick: vi.fn(), onScrollUp: vi.fn(), onScrollDown: vi.fn(),
    onLongPress: vi.fn(), onLongRelease: vi.fn(),
  });
  it("routes press and release, from sys, text and list events", () => {
    for (const key of ["sysEvent", "textEvent", "listEvent"]) {
      const a = actions();
      routeEvent({ [key]: { eventType: OsEventTypeList.LONG_PRESS_EVENT } } as never, a);
      routeEvent({ [key]: { eventType: OsEventTypeList.LONG_PRESS_RELEASE_EVENT } } as never, a);
      expect(a.onLongPress).toHaveBeenCalledOnce();
      expect(a.onLongRelease).toHaveBeenCalledOnce();
      expect(a.onClick).not.toHaveBeenCalled();
    }
  });
});
