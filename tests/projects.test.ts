import { describe, it, expect } from "vitest";
import { dispatch } from "../src/input/dispatch";
import { reduce, type AppState } from "../src/state/store";
import { sessionsNew, sessionsSwitch, type SessionItem } from "../src/protocol";
import {
  BACK_ROW, MORE_ROW_ID, NEW_IN_PROJECT_ROW_ID, buildListView, buildProjectView, buildScreenView, isListScreen,
} from "../src/ui/views";
import { online } from "./helpers";

const NOW = 1_000_000;
const items: SessionItem[] = [
  { id: "a1", title: "Fix the canary", updated: NOW - 60, project: "p_a" },
  { id: "x", title: "Dinner ideas", updated: NOW - 30 },
  { id: "a2", title: "Release notes", updated: NOW - 7200, project: "p_a" },
  { id: "g1", title: "Tomatoes", updated: NOW - 90, project: "p_g" },
];
const projects = [
  { id: "p_a", name: "Athena", count: 2 },
  { id: "p_g", name: "Garden", count: 1 },
];

function withProjects(over: Partial<AppState> = {}): AppState {
  return reduce({ ...online(), modelsSupported: true }, { t: "sessions", items, active: null, projects, ...over } as never);
}

describe("chats by project", () => {
  it("the list shows a row per project after New and Model, then every chat", () => {
    const v = buildListView(withProjects(), NOW);
    expect(v.rows.slice(0, 4)).toEqual(["＋ New session", "Model: …", "# Athena · 2 chats", "# Garden · 1 chat"]);
    expect(v.ids.slice(4)).toEqual(["x", "a1", "g1", "a2"]);
  });

  it("no projects from the bridge: the list is as before", () => {
    const s = reduce(online(), { t: "sessions", items, active: null });
    expect(buildListView(s, NOW).rows).toHaveLength(5);
  });

  it("a project row opens that project's chats", () => {
    const s = withProjects();
    const r = dispatch(s, "click", 2, buildListView(s, NOW));
    expect(r.state.screen).toBe("project");
    expect(isListScreen(r.state)).toBe(true);
    const v = buildScreenView(r.state, NOW);
    expect(v.rows[0]).toBe(BACK_ROW);
    expect(v.rows[1]).toBe("＋ New chat in Athena");
    expect(v.ids).toEqual([null, NEW_IN_PROJECT_ROW_ID, "a1", "a2"]);
  });

  it("New chat in a project asks the bridge for a chat in that project", () => {
    const s: AppState = { ...withProjects(), screen: "project", projectOpen: "p_a" };
    const r = dispatch(s, "click", 1, buildProjectView(s, NOW));
    expect(r.state.screen).toBe("session");
    expect(r.state.sessions.active).toBeNull();
    expect(r.effects).toEqual([{ kind: "send", frame: sessionsNew(undefined, "p_a") }]);
    expect(JSON.parse(sessionsNew(undefined, "p_a"))).toEqual({ t: "sessions.new", project: "p_a" });
  });

  it("a chat row opens it; Back and a double tap return to the list", () => {
    const s: AppState = { ...withProjects(), screen: "project", projectOpen: "p_a" };
    const v = buildProjectView(s, NOW);
    expect(dispatch(s, "click", 3, v).effects).toEqual([{ kind: "send", frame: sessionsSwitch("a2") }]);
    expect(dispatch(s, "click", 0, v).state.screen).toBe("list");
    expect(dispatch(s, "doubleClick").state.screen).toBe("list");
  });

  it("a long project pages like the session list", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ id: `s${i}`, title: `Chat ${i}`, updated: NOW - i, project: "p_a" }));
    let s: AppState = { ...withProjects(), screen: "project", projectOpen: "p_a" };
    s = { ...s, sessions: { items: many, active: null } };
    const first = buildProjectView(s, NOW);
    expect(first.rows).toHaveLength(20);
    expect(first.ids.at(-1)).toBe(MORE_ROW_ID);
    s = dispatch(s, "click", 19, first).state;
    expect(s.projectPage).toBe(1);
    expect(buildProjectView(s, NOW).rows[0]).toBe("< Newer");
  });

  it("a project that disappears closes its screen", () => {
    const s: AppState = { ...withProjects(), screen: "project", projectOpen: "p_g" };
    const next = reduce(s, { t: "sessions", items, active: null, projects: projects.slice(0, 1) });
    expect(next.screen).toBe("list");
  });
});
