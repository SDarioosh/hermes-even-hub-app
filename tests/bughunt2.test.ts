import { describe, it, expect } from "vitest";
import { barText, connectionLost, reduce, type AppState } from "../src/state/store";
import { online } from "./helpers";

/** In a chat, mid-turn: the wearer sent a question and the reply is streaming. */
function midTurn(): AppState {
  return {
    ...online(),
    screen: "session",
    sessions: { items: [], active: "s1" },
    stream: [{ kind: "user", text: "status?" }, { kind: "assistant", text: "Part" }],
    turn: "thinking",
  };
}

describe("reconnecting inside a chat", () => {
  it("keeps the open chat when a restarted bridge reports no active session, and reloads it", () => {
    const s = reduce(midTurn(), { t: "hello.ok", caps: { queue: true }, active: "" });
    expect(s.sessions.active).toBe("s1");
    expect(s.history.loadingFor).toBe("s1");
    expect(barText(s)).toBe("loading session...");
  });

  it("ends a turn whose turn.done was lost while offline", () => {
    const s = reduce(midTurn(), { t: "hello.ok", caps: {}, active: "s1", busy: false });
    expect(s.turn).toBe("idle");
  });

  it("keeps waiting when the bridge says the turn is still running", () => {
    const s = reduce(midTurn(), { t: "hello.ok", caps: {}, active: "s1", busy: true });
    expect(s.turn).toBe("thinking");
  });

  it("the reloaded history replaces the half-streamed reply, so the resent text is not doubled", () => {
    let s = reduce(midTurn(), { t: "hello.ok", caps: { queue: true }, active: "s1", busy: true });
    s = reduce(s, { t: "active", id: "s1" });
    s = reduce(s, { t: "history", id: "s1", ok: true, items: [{ kind: "user", text: "status?" }] });
    // After a reconnect the bridge resends the reply from its start.
    s = reduce(s, { t: "assistant.delta", text: "Partial answer" });
    expect(s.stream).toEqual([{ kind: "user", text: "status?" }, { kind: "assistant", text: "Partial answer" }]);
    s = reduce(s, { t: "turn.done" });
    expect(barText(s)).toBe("ready");
  });

  it("does not reload on the list screen", () => {
    const s = reduce({ ...midTurn(), screen: "list" }, { t: "hello.ok", caps: {}, active: "s2" });
    expect(s.sessions.active).toBe("s2");
    expect(s.history.loadingFor).toBeNull();
  });
});

describe("a history frame that lands while the wearer is busy", () => {
  it("does not turn a live recording into idle", () => {
    const s = reduce(
      { ...midTurn(), turn: "idle", phase: "recording", history: { loadingFor: "s1", failedFor: null } },
      { t: "history", id: "s1", ok: true, items: [] },
    );
    expect(s.phase).toBe("recording");
  });
});

describe("connection lost", () => {
  it("ends a recording and says why", () => {
    const s = connectionLost({ ...midTurn(), phase: "recording" });
    expect(s.phase).toBe("idle");
    expect(barText(s)).toBe("error: connection lost, tap to try again");
  });
  it("ends a transcription that can no longer answer", () => {
    expect(connectionLost({ ...midTurn(), phase: "transcribing" }).phase).toBe("idle");
  });
  it("keeps a transcript under review", () => {
    const s = { ...midTurn(), phase: "review" as const, pending: { transcript: "hi" } };
    expect(connectionLost(s)).toBe(s);
  });
});
