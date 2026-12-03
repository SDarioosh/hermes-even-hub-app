import { describe, it, expect } from "vitest";
import { dispatch } from "../src/input/dispatch";
import { barText, initialState, reduce, type AppState } from "../src/state/store";
import { parseServer, sessionsNew, sessionsSwitch } from "../src/protocol";
import {
  LIST_MAX_ROWS, MODEL_ROW_ID, MORE_ROW_ID, NEWER_ROW, NEWER_ROW_ID,
  buildListView, listPageSlice, modelRowText,
} from "../src/ui/views";

function listOf(n: number, models = false): AppState {
  let s = reduce(initialState(), { t: "hello.ok", caps: models ? { models: true } : {}, active: null });
  const items = Array.from({ length: n }, (_, i) => ({ id: `s${i}`, title: `S${i}`, updated: 1000 - i }));
  return reduce(s, { t: "sessions", items, active: null });
}

describe("ping", () => {
  it("parses and changes nothing", () => {
    const s = initialState();
    expect(reduce(s, parseServer(JSON.stringify({ t: "ping" })))).toBe(s);
  });
});

describe("error frames", () => {
  it("do not mark a live connection as broken", () => {
    const s = reduce({ ...initialState(), conn: "connected" }, { t: "error", msg: "internal error" });
    expect(s.conn).toBe("connected");
    expect(s.notice).toBe("internal error");
  });
  it("end a transcription that failed instead of hanging on transcribing…", () => {
    const s = reduce({ ...initialState(), conn: "connected", screen: "session", phase: "transcribing" },
      { t: "error", msg: "internal error" });
    expect(s.phase).toBe("idle");
    expect(barText(s)).toBe("error: internal error");
  });
  it("are cleared by the next gesture", () => {
    const s = { ...initialState(), conn: "connected", screen: "session" as const, notice: "boom" };
    expect(dispatch(s, "scrollDown").state.notice).toBe("");
  });
});

describe("model switch outcome", () => {
  function switched(): AppState {
    let s = listOf(2, true);
    s = reduce(s, { t: "models", current: { model: "a", provider: "p" }, providers: [
      { slug: "p", name: "P", current: true, models: ["a", "b"], total: 2 }] });
    return { ...s, models: { ...s.models, switching: true, requested: { provider: "p", model: "b" } } };
  }
  it("a list that confirms the pick clears it", () => {
    let s = reduce(switched(), { t: "model", ok: true, text: "Switched" });
    s = reduce(s, { t: "models", current: { model: "b", provider: "p" }, providers: s.models.providers });
    expect(s.models.failed).toBe("");
    expect(s.models.requested).toBeNull();
    expect(modelRowText(s)).toBe("Model: b");
  });
  it("a list that contradicts the pick marks the row", () => {
    let s = reduce(switched(), { t: "model", ok: true, text: "Unknown model b" });
    s = reduce(s, { t: "models", current: { model: "a", provider: "p" }, providers: s.models.providers });
    expect(s.models.failed).toBe("Unknown model b");
    expect(modelRowText(s)).toBe("Model: a · not switched");
  });
  it("a refused switch marks the row at once", () => {
    const s = reduce(switched(), { t: "model", ok: false, text: "Hermes is still answering." });
    expect(s.models.switching).toBe(false);
    expect(modelRowText(s)).toBe("Model: a · not switched");
  });
  it("a reconnect releases a switch that will never be answered", () => {
    const s = reduce(switched(), { t: "hello.ok", caps: { models: true }, active: null });
    expect(s.models.switching).toBe(false);
  });
  it("model.set records what was asked for", () => {
    let s = listOf(1, true);
    s = reduce(s, { t: "models", current: { model: "a", provider: "p" }, providers: [
      { slug: "p", name: "P", current: true, models: ["a", "b"], total: 2 }] });
    s = { ...s, screen: "models", models: { ...s.models, provider: "p" } };
    const r = dispatch(s, "click", 2, { ids: [null, "a", "b"] });
    expect(r.state.models.requested).toEqual({ provider: "p", model: "b" });
  });
});

describe("session list paging", () => {
  it("a short list is one page with no paging rows", () => {
    const v = buildListView(listOf(5, true));
    expect(v.ids).toEqual([null, MODEL_ROW_ID, "s0", "s1", "s2", "s3", "s4"]);
  });
  it("exactly filling the list needs no More row", () => {
    const v = buildListView(listOf(LIST_MAX_ROWS - 2, true));
    expect(v.rows.length).toBe(LIST_MAX_ROWS);
    expect(v.ids).not.toContain(MORE_ROW_ID);
  });
  it("a long list reaches every session across pages, never over 20 rows", () => {
    const total = 60;
    let s = listOf(total, true);
    const seen: string[] = [];
    for (let guard = 0; guard < 10; guard++) {
      const v = buildListView(s);
      expect(v.rows.length).toBeLessThanOrEqual(LIST_MAX_ROWS);
      seen.push(...v.ids.filter((id): id is string => !!id && !id.startsWith("\u0000")));
      const more = v.ids.indexOf(MORE_ROW_ID);
      if (more < 0) break;
      expect(v.rows[more]).toMatch(/^More: \d+ older…$/);
      s = dispatch(s, "click", more, v).state;
    }
    expect(seen).toEqual(Array.from({ length: total }, (_, i) => `s${i}`));
  });
  it("later pages start with Newer, which goes back; index 0 there is not New", () => {
    let s = listOf(40, true);
    s = dispatch(s, "click", buildListView(s).ids.indexOf(MORE_ROW_ID), buildListView(s)).state;
    const v = buildListView(s);
    expect(v.rows[0]).toBe(NEWER_ROW);
    expect(v.ids[0]).toBe(NEWER_ROW_ID);
    const r = dispatch(s, "click", 0, v);
    expect(r.effects).toEqual([]);
    expect(r.state.listPage).toBe(0);
  });
  it("sessions on page 2 open the right id", () => {
    let s = listOf(40, false);
    s = dispatch(s, "click", buildListView(s).ids.indexOf(MORE_ROW_ID), buildListView(s)).state;
    const v = buildListView(s);
    const r = dispatch(s, "click", 1, v);
    expect(r.effects).toEqual([{ kind: "send", frame: sessionsSwitch(v.ids[1]!) }]);
  });
  it("a page past the end (the list shrank) is clamped", () => {
    expect(listPageSlice(5, 2, 7)).toEqual({ page: 0, start: 0, end: 5 });
    const s = { ...listOf(5, true), listPage: 3 };
    const v = buildListView(s);
    expect(v.page).toBe(0);
    expect(dispatch(s, "click", 0, v).effects).toEqual([{ kind: "send", frame: sessionsNew() }]);
  });
  it("an empty list still shows New", () => {
    expect(buildListView(listOf(0)).rows.length).toBe(1);
  });
});
