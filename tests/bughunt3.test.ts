import { describe, it, expect, vi, afterEach } from "vitest";
import { dispatch } from "../src/input/dispatch";
import { barText, initialState, type AppState } from "../src/state/store";
import { sessionsSwitch } from "../src/protocol";
import {
  MORE_ROW_ID, NEWER_ROW_ID, OFFLINE_ROW_ID, PREV_MODELS_ROW, buildListView, buildPickerView, loadingText, statusText,
} from "../src/ui/views";
import { NEW_SESSION_ROW, fitWidth } from "../src/ui/session-list";
import { getTextWidth } from "@evenrealities/pretext";
import { BridgeClient } from "../src/net/ws-client";
import { online } from "./helpers";

function list(conn: string): AppState {
  return {
    ...initialState(),
    conn,
    sessionsLoaded: true,
    sessions: { items: [{ id: "a", title: "A", updated: 1 }], active: null },
  };
}

function chat(conn: string, extra: Partial<AppState> = {}): AppState {
  return {
    ...list(conn),
    screen: "session",
    sessions: { items: [{ id: "a", title: "A", updated: 1 }], active: "a" },
    stream: [{ kind: "user", text: "hi" }],
    ...extra,
  };
}

describe("offline", () => {
  it("the list's first row says offline, and a tap reconnects instead of opening a chat that can't be created", () => {
    const s = list("reconnecting");
    const view = buildListView(s);
    expect(view.rows[0]).toBe("◌ offline · tap to reconnect");
    expect(view.ids[0]).toBe(OFFLINE_ROW_ID);
    const r = dispatch(s, "click", 0, view);
    expect(r.state.screen).toBe("list");
    expect(r.effects).toEqual([{ kind: "reconnect" }]);
  });

  it("the list shows New again once connected", () => {
    expect(buildListView(list("connected")).rows[0]).toBe(NEW_SESSION_ROW);
  });

  it("a rejected token is not retried: the phone settings must change", () => {
    const s = list("error: bridge token rejected");
    const view = buildListView(s);
    expect(view.rows[0]).toContain("token rejected");
    expect(dispatch(s, "click", 0, view).effects).toEqual([]);
  });

  it("in a chat, the status says offline instead of ready, and a tap reconnects instead of recording", () => {
    const s = chat("reconnecting");
    expect(barText(s)).toBe("offline · tap to reconnect");
    const r = dispatch(s, "click");
    expect(r.state.phase).toBe("idle");
    expect(r.effects).toEqual([{ kind: "reconnect" }]);
  });

  it("the loading page speaks plainly and a tap there reconnects", () => {
    const s = { ...initialState(), conn: "websocket error; reconnecting" };
    expect(loadingText(s)).toBe("loading sessions...\ncan't reach Hermes, tap to retry");
    expect(loadingText({ ...s, conn: "connecting ws://x" })).toBe("loading sessions...\nconnecting to Hermes…");
    expect(dispatch(s, "click").effects).toEqual([{ kind: "reconnect" }]);
  });
});

describe("a chat that did not load", () => {
  it("tap retries the switch instead of recording into whatever chat the bridge still has open", () => {
    const s = chat("connected", { stream: [], history: { loadingFor: null, failedFor: "a" } });
    const r = dispatch(s, "click");
    expect(r.state.phase).toBe("idle");
    expect(r.state.history).toEqual({ loadingFor: "a", failedFor: null });
    expect(r.effects).toEqual([{ kind: "send", frame: sessionsSwitch("a") }]);
  });
});

describe("model list paging", () => {
  function models(n: number, page = 0): AppState {
    return {
      ...online(),
      screen: "models",
      modelsPage: page,
      models: {
        ...online().models,
        loaded: true,
        provider: "or",
        providers: [{ slug: "or", name: "OpenRouter", current: false, total: n,
          models: Array.from({ length: n }, (_, i) => `m${i}`) }],
      },
    };
  }

  it("a long list pages with More / Previous, and never exceeds 20 rows", () => {
    const p0 = buildPickerView(models(45));
    expect(p0.rows.length).toBe(20);
    expect(p0.rows[0]).toBe("< Back");
    expect(p0.ids[19]).toBe(MORE_ROW_ID);
    expect(p0.rows[19]).toBe("More: 27 more…");

    const r = dispatch(models(45), "click", 19, p0);
    expect(r.state.modelsPage).toBe(1);
    const p1 = buildPickerView(r.state);
    expect(p1.rows[0]).toBe(PREV_MODELS_ROW);
    expect(p1.ids[0]).toBe(NEWER_ROW_ID);
    expect(p1.ids[1]).toBe("m18");

    // "< Previous" turns back a page rather than leaving the provider.
    const back = dispatch(r.state, "click", 0, p1);
    expect(back.state.screen).toBe("models");
    expect(back.state.modelsPage).toBe(0);
  });

  it("a model on a later page is picked by its own id", () => {
    const s = models(45, 2);
    const view = buildPickerView(s);
    const r = dispatch(s, "click", 1, view);
    expect(r.state.models.requested).toEqual({ provider: "or", model: view.ids[1] });
  });

  it("a short list has no paging rows, and opening a provider starts on page 0", () => {
    expect(buildPickerView(models(3)).rows).toEqual(["< Back", "  m0", "  m1", "  m2"]);
    const providers = { ...models(45, 2), screen: "providers" as const };
    const r = dispatch(providers, "click", 1, buildPickerView(providers));
    expect(r.state.modelsPage).toBe(0);
  });
});

describe("status bar", () => {
  it("a long error is cut to one line", () => {
    const s = chat("connected", { notice: "x".repeat(200) });
    const text = statusText(s);
    expect(text.endsWith("…")).toBe(true);
    expect(getTextWidth(text)).toBeLessThanOrEqual(568);
  });

  it("fitWidth leaves short text alone", () => {
    expect(fitWidth("ready", 568)).toBe("ready");
  });
});

describe("BridgeClient.retryNow", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("skips the backoff wait, and does nothing while a socket is open", () => {
    vi.useFakeTimers();
    const opened: unknown[] = [];
    class WS {
      readyState = 0;
      onopen?: () => void; onclose?: () => void; onmessage?: unknown; onerror?: unknown;
      constructor() { opened.push(this); }
      send() {}
      close() { this.readyState = 3; }
    }
    const c = new BridgeClient({ WS: WS as any, onMessage: () => {} });
    c.connect({ url: "ws://x", token: "t", updatedAt: 0 });
    expect(opened.length).toBe(1);
    c.retryNow(); // still connecting: leave it be
    expect(opened.length).toBe(1);
    (opened[0] as WS).onclose!();
    for (let i = 0; i < 4; i++) { // back off to a long wait
      c.retryNow();
      (opened[opened.length - 1] as WS).onclose!();
    }
    const before = opened.length;
    c.retryNow();
    expect(opened.length).toBe(before + 1);
  });
});

describe("opening a chat offline", () => {
  it("says it is offline rather than loading forever", async () => {
    const calls: Record<number, string> = {};
    const bridge = { textContainerUpgrade: vi.fn(async (u: any) => { calls[u.containerID] = u.content; }) } as any;
    const { renderSession } = await import("../src/ui/views");
    await renderSession(bridge, chat("reconnecting", { stream: [], history: { loadingFor: "a", failedFor: null } }));
    expect(calls[2]).toBe("can't reach Hermes");
    expect(calls[3]).toBe("offline · tap to reconnect");
  });
});
