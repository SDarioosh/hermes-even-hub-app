import { describe, it, expect } from "vitest";
import { dispatch } from "../src/input/dispatch";
import { initialState, reduce, type AppState } from "../src/state/store";
import { modelSet, modelsList, parseServer, sessionsNew, sessionsSwitch } from "../src/protocol";
import { BACK_ROW, MODEL_ROW_ID, buildListView, buildPickerView, buildScreenView, modelRowText } from "../src/ui/views";

const PROVIDERS = [
  { slug: "anthropic", name: "Anthropic", current: true, models: ["claude-opus-4-5", "claude-sonnet-4-5"], total: 2 },
  { slug: "gemini", name: "Google Gemini", current: false, models: ["gemini-3-pro"], total: 1 },
];

function withModels(): AppState {
  let s = reduce(initialState(), { t: "hello.ok", caps: { models: true }, active: null });
  s = reduce(s, { t: "sessions", items: [{ id: "a", title: "A", updated: 2 }, { id: "b", title: "B", updated: 1 }], active: null });
  return reduce(s, { t: "models", current: { model: "claude-sonnet-4-5", provider: "anthropic" }, providers: PROVIDERS });
}

describe("protocol: model frames", () => {
  it("parses models and model", () => {
    expect(parseServer(JSON.stringify({ t: "models", current: { model: "", provider: "" }, providers: [] })).t).toBe("models");
    expect(parseServer(JSON.stringify({ t: "model", ok: true, text: "ok" })).t).toBe("model");
  });
  it("builds models.list and model.set", () => {
    expect(JSON.parse(modelsList())).toEqual({ t: "models.list" });
    expect(JSON.parse(modelSet("gemini", "gemini-3-pro"))).toEqual({ t: "model.set", provider: "gemini", model: "gemini-3-pro" });
  });
});

describe("store: models", () => {
  it("reads caps.models from hello.ok", () => {
    expect(reduce(initialState(), { t: "hello.ok", caps: {}, active: null }).modelsSupported).toBe(false);
    expect(withModels().modelsSupported).toBe(true);
  });
  it("keeps the last known current model when the bridge has no list", () => {
    const s = reduce(withModels(), { t: "models", current: { model: "", provider: "" }, providers: [], note: "No providers" });
    expect(s.models.current).toEqual({ model: "claude-sonnet-4-5", provider: "anthropic" });
    expect(s.models.note).toBe("No providers");
  });
  it("model result clears switching", () => {
    const s = reduce({ ...withModels(), models: { ...withModels().models, switching: true } }, { t: "model", ok: true, text: "Switched" });
    expect(s.models.switching).toBe(false);
    expect(s.models.note).toBe("Switched");
  });
});

describe("views: model row and picker", () => {
  it("no model row without the capability", () => {
    let s = reduce(initialState(), { t: "sessions", items: [{ id: "a", title: "A", updated: 1 }], active: null });
    s = reduce(s, { t: "hello.ok", caps: {}, active: null });
    expect(buildListView(s).ids).toEqual([null, "a"]);
  });
  it("model row sits under New and shows the current model", () => {
    const v = buildListView(withModels());
    expect(v.ids).toEqual([null, MODEL_ROW_ID, "a", "b"]);
    expect(v.rows[1]).toBe("Model: claude-sonnet-4-5");
  });
  it("model row before the first models frame", () => {
    let s = reduce(initialState(), { t: "hello.ok", caps: { models: true }, active: null });
    expect(modelRowText(s)).toBe("Model: …");
    s = { ...s, models: { ...s.models, switching: true } };
    expect(modelRowText(s)).toBe("Model: switching…");
  });
  it("providers screen lists providers with the current one marked", () => {
    const s = { ...withModels(), screen: "providers" as const };
    const v = buildPickerView(s);
    expect(v.rows).toEqual([BACK_ROW, "● Anthropic", "  Google Gemini"]);
    expect(v.ids).toEqual([null, "anthropic", "gemini"]);
  });
  it("providers screen while loading or empty", () => {
    const loading = { ...initialState(), screen: "providers" as const };
    expect(buildPickerView(loading).ids).toEqual([null, null]);
    const empty = reduce({ ...withModels(), screen: "providers" as const },
      { t: "models", current: { model: "", provider: "" }, providers: [], note: "No providers\nmore" });
    expect(buildPickerView(empty).rows).toEqual([BACK_ROW, "No providers"]);
  });
  it("models screen marks the current model", () => {
    const s = { ...withModels(), screen: "models" as const, models: { ...withModels().models, provider: "anthropic" } };
    const v = buildScreenView(s);
    expect(v.rows).toEqual([BACK_ROW, "  claude-opus-4-5", "● claude-sonnet-4-5"]);
    expect(v.ids).toEqual([null, "claude-opus-4-5", "claude-sonnet-4-5"]);
  });
});

describe("dispatch: model picker", () => {
  it("tapping the model row opens providers and asks for models", () => {
    const s = withModels();
    const r = dispatch(s, "click", 1, buildListView(s));
    expect(r.state.screen).toBe("providers");
    expect(r.effects).toEqual([{ kind: "send", frame: modelsList() }]);
  });
  it("sessions still open through the snapshot with the model row present", () => {
    const s = withModels();
    expect(dispatch(s, "click", 2, buildListView(s)).effects).toEqual([{ kind: "send", frame: sessionsSwitch("a") }]);
    expect(dispatch(s, "click", 0, buildListView(s)).effects).toEqual([{ kind: "send", frame: sessionsNew() }]);
  });
  it("without a snapshot, index 1 is the model row and sessions shift by one", () => {
    const s = withModels();
    expect(dispatch(s, "click", 1).state.screen).toBe("providers");
    expect(dispatch(s, "click", 2).effects).toEqual([{ kind: "send", frame: sessionsSwitch("a") }]);
  });
  it("provider -> model sends model.set and returns to the list", () => {
    let s: AppState = { ...withModels(), screen: "providers" };
    let r = dispatch(s, "click", 2, buildPickerView(s));
    expect(r.state.screen).toBe("models");
    expect(r.state.models.provider).toBe("gemini");
    s = r.state;
    r = dispatch(s, "click", 1, buildPickerView(s));
    expect(r.effects).toEqual([{ kind: "send", frame: modelSet("gemini", "gemini-3-pro") }]);
    expect(r.state.screen).toBe("list");
    expect(r.state.models.switching).toBe(true);
  });
  it("Back walks up one level; double-press returns to the list", () => {
    const models: AppState = { ...withModels(), screen: "models", models: { ...withModels().models, provider: "anthropic" } };
    const back = dispatch(models, "click", 0, buildPickerView(models));
    expect(back.state.screen).toBe("providers");
    expect(dispatch(back.state, "click", 0, buildPickerView(back.state)).state.screen).toBe("list");
    expect(dispatch(models, "doubleClick").state.screen).toBe("list");
    expect(dispatch(models, "doubleClick").effects).toEqual([]);
  });
  it("a loading row does nothing; the model row is ignored mid-switch", () => {
    const loading: AppState = { ...initialState(), screen: "providers" };
    expect(dispatch(loading, "click", 1, buildPickerView(loading)).state).toBe(loading);
    const switching = { ...withModels(), models: { ...withModels().models, switching: true } };
    expect(dispatch(switching, "click", 1, buildListView(switching)).effects).toEqual([]);
  });
  it("scroll on the picker is left to the native list", () => {
    const s: AppState = { ...withModels(), screen: "providers" };
    expect(dispatch(s, "scrollDown").effects).toEqual([]);
  });
});
