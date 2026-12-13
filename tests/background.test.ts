import { describe, it, expect } from "vitest";
import { getTextWidth } from "@evenrealities/pretext";
import { dispatch } from "../src/input/dispatch";
import { barText, reduce, type StreamItem } from "../src/state/store";
import { CLIENT_CAPS, parseServer } from "../src/protocol";
import { STOPPED_TEXT, quietThread, threadItems } from "../src/ui/quiet";
import { online } from "./helpers";

const user = (text: string): StreamItem => ({ kind: "user", text });
const said = (text: string): StreamItem => ({ kind: "assistant", text });
const tool = (name: string): StreamItem => ({ kind: "tool", name, label: name, running: false, ok: true });
const msg = (m: object) => parseServer(JSON.stringify(m));

/** Hermes starts a subagent and ends the turn with no answer: what the glasses saw ("(stopped)" + "ready"). */
function afterSilentTurn() {
  let s = { ...online(), screen: "session" as const };
  s = reduce(s, msg({ t: "turn.start", text: "check the deploy" }));
  s = reduce(s, msg({ t: "tool.start", name: "delegate_task" }));
  s = reduce(s, msg({ t: "tool.end", name: "delegate_task", ok: true }));
  return s;
}

describe("a turn that ends while subagents still run", () => {
  it("was shown as (stopped) and ready: the bug", () => {
    const s = reduce(afterSilentTurn(), msg({ t: "turn.done" }));
    expect(barText(s)).toBe("ready");
    expect(threadItems(s)).toEqual([user("check the deploy"), said(STOPPED_TEXT)]);
  });

  it("says Hermes is working in the background instead, and does not call the turn stopped", () => {
    let s = afterSilentTurn();
    s = reduce(s, msg({ t: "background", n: 1 }));
    s = reduce(s, msg({ t: "turn.done" }));
    expect(barText(s)).toBe("working in background…");
    expect(threadItems(s)).toEqual([user("check the deploy")]);
    expect(getTextWidth(barText(s))).toBeLessThanOrEqual(568);
  });

  it("is ready again once the background work is over", () => {
    let s = reduce(afterSilentTurn(), msg({ t: "background", n: 2 }));
    s = reduce(s, msg({ t: "turn.done" }));
    s = reduce(s, msg({ t: "background", n: 0 }));
    expect(barText(s)).toBe("ready");
  });

  it("keeps the narration that was shown, not (stopped)", () => {
    const items = [user("q"), said("Starting a subagent."), tool("delegate_task")];
    expect(quietThread(items, false)).toEqual([user("q"), said(STOPPED_TEXT)]);
    expect(threadItems({ stream: items, queued: [], turn: "idle", background: 1 })).toEqual([user("q"), said("Starting a subagent.")]);
  });

  it("a running turn's own status wins over the count", () => {
    let s = reduce(afterSilentTurn(), msg({ t: "background", n: 1 }));
    s = reduce(s, msg({ t: "turn.start", text: "", from: "hermes" }));
    expect(barText(s)).toBe("thinking…");
  });

  it("shows queued messages next to it", () => {
    let s = reduce(afterSilentTurn(), msg({ t: "background", n: 1 }));
    s = reduce(s, msg({ t: "turn.done" }));
    s = reduce(s, msg({ t: "queue", items: ["next"] }));
    expect(barText(s)).toBe("working in background… · 1 queued");
  });

  it("another chat starts with none; the same chat keeps it", () => {
    let s = { ...afterSilentTurn(), sessions: { items: [], active: "a" } };
    s = reduce(s, msg({ t: "background", n: 1 }));
    const list = { ...s, screen: "list" as const, sessionsLoaded: true };
    const open = (id: string) => dispatch(list, "click", 0, { ids: [id] }).state;
    expect(open("a")).toMatchObject({ screen: "session", background: 1 });
    expect(open("b")).toMatchObject({ screen: "session", background: 0 });
    expect(reduce(s, msg({ t: "active", id: "b" })).background).toBe(0);
    expect(reduce(s, msg({ t: "active", id: "a" })).background).toBe(1);
  });

  it("a reconnect clears it until the bridge says again", () => {
    let s = reduce(afterSilentTurn(), msg({ t: "background", n: 1 }));
    s = reduce(s, msg({ t: "hello.ok", caps: {}, active: null }));
    expect(s.background).toBe(0);
  });

  it("ignores a nonsense count", () => {
    const s = reduce(online(), msg({ t: "background", n: "x" }));
    expect(s.background).toBe(0);
    expect(reduce(online(), msg({ t: "background", n: -3 })).background).toBe(0);
  });

  it("the app tells the bridge it can show it", () => {
    expect(CLIENT_CAPS.background).toBe(true);
  });
});
