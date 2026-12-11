import { describe, it, expect } from "vitest";
import { dispatch, dispatchMenu } from "../src/input/dispatch";
import { reduce, type AppState } from "../src/state/store";
import { parseServer, profileSet, profilesList, sessionsList } from "../src/protocol";
import { BACK_ROW, MODEL_ROW_ID, modelRowText, PROFILE_ROW_ID, buildListView, buildPickerView, buildScreenView, isListScreen } from "../src/ui/views";
import { MENU } from "../src/ui/render";
import { online } from "./helpers";

const ITEMS = [{ name: "default", current: true }, { name: "coding", current: false }];

function withProfiles(): AppState {
  let s = reduce(online(), { t: "hello.ok", caps: { models: true, profiles: true }, active: null });
  s = reduce(s, { t: "sessions", items: [{ id: "a", title: "A", updated: 1 }], active: null });
  return reduce(s, { t: "profiles", current: "default", items: ITEMS });
}

describe("profiles: protocol and store", () => {
  it("parses and builds the frames", () => {
    expect(parseServer(JSON.stringify({ t: "profiles", current: "default", items: [] })).t).toBe("profiles");
    expect(parseServer(JSON.stringify({ t: "profile", ok: true, text: "x", current: "coding" })).t).toBe("profile");
    expect(JSON.parse(profilesList())).toEqual({ t: "profiles.list" });
    expect(JSON.parse(profileSet("coding"))).toEqual({ t: "profile.set", name: "coding" });
  });
  it("reads caps.profiles and keeps the current profile", () => {
    expect(reduce(online(), { t: "hello.ok", caps: {}, active: null }).profilesSupported).toBe(false);
    const s = withProfiles();
    expect(s.profilesSupported).toBe(true);
    expect(s.profiles).toMatchObject({ loaded: true, current: "default", items: ITEMS });
  });
  it("a result updates the current profile and records a refusal", () => {
    const switching: AppState = { ...withProfiles(), profiles: { ...withProfiles().profiles, switching: true } };
    const ok = reduce(switching, { t: "profile", ok: true, text: "Now", current: "coding" });
    expect(ok.profiles).toMatchObject({ switching: false, current: "coding", failed: "" });
    const refused = reduce({ ...switching, screen: "session" }, { t: "profile", ok: false, text: "nope", current: "default" });
    expect(refused.profiles).toMatchObject({ switching: false, current: "default", failed: "nope" });
    expect(refused.screen).toBe("list");
  });
});

describe("profiles: list row and picker", () => {
  it("no row without the capability", () => {
    const s = reduce(online(), { t: "hello.ok", caps: { models: true }, active: null });
    expect(buildListView(s).ids).not.toContain(PROFILE_ROW_ID);
  });
  it("the row sits under Model and shows the current profile", () => {
    const v = buildListView(withProfiles());
    expect(v.ids).toEqual([null, MODEL_ROW_ID, PROFILE_ROW_ID, "a"]);
    expect(v.rows[2]).toBe("Profile: default");
  });
  it("tapping the row opens the picker and asks for the list", () => {
    const s = withProfiles();
    const r = dispatch(s, "click", 2, buildListView(s));
    expect(r.state.screen).toBe("profiles");
    expect(r.effects).toEqual([{ kind: "send", frame: profilesList() }]);
    expect(isListScreen(r.state)).toBe(true);
    expect(buildScreenView(r.state).rows).toEqual([BACK_ROW, "● default", "  coding"]);
  });
  it("choosing a profile sends profile.set without a chat and stays on the list", () => {
    const s: AppState = { ...withProfiles(), screen: "profiles" };
    const r = dispatch(s, "click", 2, buildPickerView(s));
    expect(r.effects).toEqual([{ kind: "send", frame: profileSet("coding", false) }]);
    expect(JSON.parse(profileSet("coding", false))).toEqual({ t: "profile.set", name: "coding", chat: false });
    expect(r.state.screen).toBe("list");
    expect(r.state.sessions.active).toBe(s.sessions.active);
    expect(r.state.profiles.switching).toBe(true);
    expect(r.state.sessionsLoaded).toBe(false);
  });
  it("choosing a profile blanks the Model row until the new profile's model arrives", () => {
    let s: AppState = { ...withProfiles(), screen: "profiles" };
    s = reduce(s, { t: "models", current: { provider: "google", model: "gemini-3-flash" }, providers: [] });
    expect(buildListView({ ...s, screen: "list" }).rows[1]).toBe("Model: gemini-3-flash");
    const n = dispatch(s, "click", 2, buildPickerView(s)).state;
    expect(n.models.current).toBeNull();
    expect(modelRowText(n)).toBe("Model: …");
    const back = reduce(n, { t: "models", current: { provider: "anthropic", model: "claude-sonnet-4-5" }, providers: [] });
    expect(modelRowText(back)).toBe("Model: claude-sonnet-4-5");
  });
  it("the new profile's chat list replaces the old one; nothing is opened", () => {
    const s: AppState = { ...withProfiles(), screen: "profiles" };
    let n = dispatch(s, "click", 2, buildPickerView(s)).state;
    n = reduce(n, { t: "sessions", items: [{ id: "c1", title: "Refactor the parser", updated: 1 }], active: "" });
    n = reduce(n, { t: "profile", ok: true, text: "Now on profile coding.", current: "coding" });
    expect(n.screen).toBe("list");
    expect(n.profiles).toMatchObject({ switching: false, current: "coding" });
    expect(buildListView(n).ids).toContain("c1");
  });
  it("Back and double tap return to the list; a loading row does nothing", () => {
    const s: AppState = { ...withProfiles(), screen: "profiles" };
    expect(dispatch(s, "click", 0, buildPickerView(s)).state.screen).toBe("list");
    expect(dispatch(s, "doubleClick").state.screen).toBe("list");
    const loading: AppState = { ...online(), screen: "profiles" };
    expect(dispatch(loading, "click", 1, buildPickerView(loading)).effects).toEqual([]);
  });
  it("offline, choosing a profile reconnects instead", () => {
    const s: AppState = { ...withProfiles(), conn: "offline", screen: "profiles" };
    expect(dispatch(s, "click", 2, buildPickerView(s)).effects).toEqual([{ kind: "reconnect" }]);
  });
  it("the chat menu has Change profile", () => {
    const s: AppState = { ...withProfiles(), screen: "session" };
    const r = dispatchMenu(s, MENU.profile);
    expect(r.state.screen).toBe("profiles");
    expect(r.effects).toEqual([{ kind: "send", frame: profilesList() }]);
    const plain = { ...s, profilesSupported: false };
    expect(dispatchMenu(plain, MENU.profile).effects).toEqual([]);
    expect(sessionsList()).toBeTruthy();
  });
});
