import { describe, it, expect } from "vitest";
import { getTextWidth } from "@evenrealities/pretext";
import { dispatch, dispatchMenu, PROMPT_GRACE_MS } from "../src/input/dispatch";
import { routeEvent } from "../src/input/router";
import {
  PROMPT_WAITING_TEXT, barText, reduce, type AppState,
} from "../src/state/store";
import { promptReply, sessionsList, sessionsNew, stopMsg, type Prompt, type ServerMsg } from "../src/protocol";
import { MENU } from "../src/ui/render";
import {
  READ_ROW, READ_ROW_ID, SKIP_ROW, SPEAK_ROW, SPEAK_ROW_ID, buildPromptView, choiceRowId, promptFullText, promptPages,
} from "../src/ui/prompt";
import { currentPrompt } from "../src/state/store";
import { byteLength } from "../src/ui/stream";
import { online } from "./helpers";

const APPROVAL: Prompt = {
  id: "r1", kind: "approval", title: "Hermes wants to run",
  text: "rm -rf build\n\nWhy: recursive delete",
  choices: [
    { id: "once", label: "Allow once" }, { id: "session", label: "Allow for this chat" },
    { id: "always", label: "Always allow" }, { id: "deny", label: "Deny" },
  ],
};
const QUESTION: Prompt = {
  id: "q1", kind: "clarify", title: "Which environment?", text: "",
  choices: [{ id: "1", label: "Staging" }, { id: "2", label: "Production" }], other: true, skip: true,
};

function inChat(over: Partial<AppState> = {}): AppState {
  return {
    ...online(), screen: "session", sessionsLoaded: true, promptsSupported: true,
    sessions: { items: [{ id: "s1", title: "One", updated: 0 }], active: "s1" },
    turn: "working", ...over,
  };
}

const hello = (over: Partial<Extract<ServerMsg, { t: "hello.ok" }>> = {}): ServerMsg =>
  ({ t: "hello.ok", caps: { queue: true, prompts: true }, active: "s1", ...over });

/** The prompt card's rows as drawn, for dispatch to resolve a tap against. */
const shown = (s: AppState) => {
  const v = buildPromptView(s)!;
  return { rows: v.rows, ids: v.ids };
};
/** Past the card's tap grace. */
const settled = (s: AppState): AppState => ({ ...s, promptSince: Date.now() - PROMPT_GRACE_MS - 1 });

describe("prompts: state", () => {
  it("hello.ok turns cards on with caps.prompts and restores the waiting prompts", () => {
    const s = reduce(inChat({ promptsSupported: false }), hello({ prompts: [APPROVAL, { bad: 1 } as never] }));
    expect(s.promptsSupported).toBe(true);
    expect(s.prompts.map((p) => p.id)).toEqual(["r1"]);
  });

  it("ignores prompts from a bridge that didn't offer them", () => {
    const s = reduce(inChat({ promptsSupported: false }), { t: "prompt", ...APPROVAL });
    expect(s.prompts).toEqual([]);
    expect(s.screen).toBe("session");
  });

  it("opens the card at once in an idle chat", () => {
    const s = reduce(inChat(), { t: "prompt", ...APPROVAL });
    expect(s.screen).toBe("prompt");
    expect(s.promptSince).toBeGreaterThan(0);
  });

  it("doesn't interrupt a recording: the bar says Hermes is waiting once it is over", () => {
    let s = reduce(inChat({ phase: "recording", recordingSince: Date.now() }), { t: "prompt", ...APPROVAL });
    expect(s.screen).toBe("session");
    s = { ...s, phase: "idle" };
    expect(barText(s)).toBe(PROMPT_WAITING_TEXT);
    expect(getTextWidth(PROMPT_WAITING_TEXT)).toBeLessThanOrEqual(568);
  });

  it("prompt.done takes the card down and shows the next one", () => {
    let s = reduce(inChat(), { t: "prompt", ...APPROVAL });
    s = reduce(s, { t: "prompt", ...QUESTION });
    s = reduce(s, { t: "prompt.done", id: "r1" });
    expect(s.screen).toBe("prompt");
    expect(s.prompts.map((p) => p.id)).toEqual(["q1"]);
    s = reduce(s, { t: "prompt.done", id: "q1" });
    expect(s.screen).toBe("session");
  });

  it("a reconnect without the shown prompt goes back to the chat", () => {
    const s = reduce(reduce(inChat(), { t: "prompt", ...APPROVAL }), hello({ prompts: [] }));
    expect(s.screen).toBe("session");
    expect(s.prompts).toEqual([]);
  });
});

describe("prompts: the card", () => {
  it("an approval that fits offers Hermes's tiers in order", () => {
    const v = buildPromptView(reduce(inChat(), { t: "prompt", ...APPROVAL }))!;
    expect(v.text).toContain("rm -rf build");
    expect(v.rows).toEqual(["Allow once", "Allow for this chat", "Always allow", "Deny"]);
  });

  it("a command too long for the card offers every answer at once, plus Read all", () => {
    const long = { ...APPROVAL, text: Array.from({ length: 12 }, (_, i) => `step ${i}: cp -r a b`).join("\n") };
    let s = reduce(inChat(), { t: "prompt", ...long });
    expect(buildPromptView(s)!.rows).toEqual([READ_ROW, "Allow once", "Allow for this chat", "Always allow", "Deny"]);
    s = dispatch(settled(s), "click", 0, shown(s)).state;
    expect(s.screen).toBe("promptText");
    expect(promptFullText(s)).toContain("step 11: cp -r a b");
    s = dispatch(s, "click").state;
    expect(s.screen).toBe("prompt");
    expect(buildPromptView(s)!.rows).toEqual([READ_ROW, "Allow once", "Allow for this chat", "Always allow", "Deny"]);
  });

  it("a command of many screens can be read page by page, but allowing never waits for it", () => {
    const huge = { ...APPROVAL, text: Array.from({ length: 120 }, (_, i) => `step ${i}: cp -r source/dir destination/dir`).join("\n") };
    let s = reduce(inChat(), { t: "prompt", ...huge });
    expect(buildPromptView(s)!.rows).toEqual([READ_ROW, "Allow once", "Allow for this chat", "Always allow", "Deny"]);
    s = dispatch(settled(s), "click", 0, shown(s)).state;
    const pages = promptPages(currentPrompt(s)!);
    expect(pages.length).toBeGreaterThan(2);
    expect(promptFullText(s)).toContain("step 0:");
    expect(promptFullText(s)).toContain(`1/${pages.length}`);
    // a double tap leaves at once, and the answers are still all there
    const left = dispatch(s, "doubleClick").state;
    expect(left.screen).toBe("prompt");
    expect(buildPromptView(left)!.rows).toEqual([READ_ROW, "Allow once", "Allow for this chat", "Always allow", "Deny"]);
    // swipe up on the first page stays; taps turn the pages to the last one
    expect(dispatch(s, "scrollUp").state.promptPage).toBe(0);
    for (let i = 1; i < pages.length; i++) {
      s = dispatch(s, "click").state;
      expect(s.screen).toBe("promptText");
    }
    expect(s.promptPage).toBe(pages.length - 1);
    expect(promptFullText(s)).toContain("step 119:");
    expect(dispatch(s, "scrollUp").state.promptPage).toBe(pages.length - 2);
    expect(dispatch(s, "scrollDown").state.promptPage).toBe(pages.length - 1);
    s = dispatch(dispatch(s, "scrollDown").state, "click").state;
    expect(s.screen).toBe("prompt");
    expect(buildPromptView(s)!.rows).toEqual([READ_ROW, "Allow once", "Allow for this chat", "Always allow", "Deny"]);
  });

  it("every page of a long text fits one upload with its footer, and the pages hold all of it", () => {
    const huge = { ...APPROVAL, text: "日本語のコマンド ".repeat(300) + "x ".repeat(900) };
    let s = reduce(inChat(), { t: "prompt", ...huge });
    s = dispatch(settled(s), "click", 0, shown(s)).state;
    const pages = promptPages(currentPrompt(s)!);
    for (let i = 0; i < pages.length; i++) {
      expect(byteLength(promptFullText({ ...s, promptPage: i }))).toBeLessThanOrEqual(999);
    }
    expect(pages.join(" ").replace(/\s+/g, "")).toContain("x".repeat(900));
  });

  it("a question offers its options, a spoken answer and skip", () => {
    const v = buildPromptView(reduce(inChat(), { t: "prompt", ...QUESTION }))!;
    expect(v.rows).toEqual(["Staging", "Production", SPEAK_ROW, SKIP_ROW]);
    expect(v.ids).toEqual([choiceRowId("1"), choiceRowId("2"), SPEAK_ROW_ID, choiceRowId("skip")]);
    expect(v.ids).not.toContain(READ_ROW_ID);
  });
});

describe("prompts: answering", () => {
  it("ignores a tap right after the card appears", () => {
    const s = reduce(inChat(), { t: "prompt", ...APPROVAL });
    const r = dispatch(s, "click", 0, shown(s));
    expect(r.effects).toEqual([]);
    expect(r.state.prompts).toHaveLength(1);
  });

  it("a row answers the approval and goes back to the chat", () => {
    const s = settled(reduce(inChat(), { t: "prompt", ...APPROVAL }));
    const r = dispatch(s, "click", 3, shown(s));
    expect(r.effects).toEqual([{ kind: "send", frame: promptReply("r1", { choice: "deny" }) }]);
    expect(r.state.screen).toBe("session");
    expect(r.state.prompts).toEqual([]);
    expect(r.state.stream).toEqual([]);
  });

  it("a picked option joins the thread as what the wearer said", () => {
    const s = settled(reduce(inChat(), { t: "prompt", ...QUESTION }));
    const r = dispatch(s, "click", 1, shown(s));
    expect(r.effects).toEqual([{ kind: "send", frame: promptReply("q1", { choice: "2" }) }]);
    expect(r.state.stream).toEqual([{ kind: "user", text: "Production" }]);
  });

  it("a double tap leaves the card for the chat; a tap there brings it back", () => {
    const s = settled(reduce(inChat(), { t: "prompt", ...APPROVAL }));
    const back = dispatch(s, "doubleClick").state;
    expect(back.screen).toBe("session");
    expect(back.prompts).toHaveLength(1);
    const again = dispatch(back, "click").state;
    expect(again.screen).toBe("prompt");
    expect(again.phase).toBe("idle");
  });

  it("a spoken answer is recorded, reviewed and sent as the prompt's answer", () => {
    let s = settled(reduce(inChat(), { t: "prompt", ...QUESTION }));
    let r = dispatch(s, "click", 2, shown(s));
    expect(r.effects).toEqual([{ kind: "startMic" }]);
    expect(r.state).toMatchObject({ screen: "session", phase: "recording", answering: "q1" });
    s = dispatch(r.state, "click").state;                       // stop recording
    s = reduce(s, { t: "transcript", text: "Production, then staging" });
    expect(barText(s, s.reviewSince)).toBe("answering in 5s · tap = now · swipe↓ = discard");
    s = { ...s, reviewSince: 0 };
    r = dispatch(s, "click");
    expect(r.effects).toEqual([{ kind: "send", frame: promptReply("q1", { text: "Production, then staging" }) }]);
    expect(r.state.prompts).toEqual([]);
    expect(r.state.answering).toBeNull();
    expect(r.state.stream.at(-1)).toEqual({ kind: "user", text: "Production, then staging" });
  });

  it("a spoken answer whose prompt ended meanwhile goes as a normal message", () => {
    let s = settled(reduce(inChat(), { t: "prompt", ...QUESTION }));
    s = dispatch(s, "click", 2, shown(s)).state;
    s = dispatch(s, "click").state;
    s = reduce(s, { t: "prompt.done", id: "q1" });
    s = { ...reduce(s, { t: "transcript", text: "hello" }), reviewSince: 0, turn: "idle" };
    const r = dispatch(s, "click");
    expect(JSON.parse((r.effects[0] as { frame: string }).frame).t).toBe("text");
  });
});

describe("chat menu", () => {
  it("Stop sends stop and drops the queue", () => {
    const r = dispatchMenu(inChat({ queued: ["later"] }), MENU.stop);
    expect(r.effects).toEqual([{ kind: "send", frame: stopMsg() }]);
    expect(r.state.queued).toEqual([]);
  });

  it("Stop with nothing running says so", () => {
    const r = dispatchMenu(inChat({ turn: "idle" }), MENU.stop);
    expect(r.effects).toEqual([]);
    expect(r.state.notice).toBe("nothing to stop");
  });

  it("Stop during a recording ends the recording too", () => {
    const r = dispatchMenu(inChat({ phase: "recording" }), MENU.stop);
    expect(r.effects).toEqual([{ kind: "stopMic" }, { kind: "send", frame: stopMsg() }]);
    expect(r.state.phase).toBe("idle");
  });

  it("New chat, All chats and Change model do what their rows do", () => {
    expect(dispatchMenu(inChat(), MENU.newChat).effects).toEqual([{ kind: "send", frame: sessionsNew() }]);
    const list = dispatchMenu(inChat(), MENU.chats);
    expect(list.state.screen).toBe("list");
    expect(list.effects).toEqual([{ kind: "send", frame: sessionsList() }]);
    expect(dispatchMenu(inChat(), MENU.model).state.screen).toBe("session");   // no models caps
    expect(dispatchMenu(inChat({ modelsSupported: true }), MENU.model).state.screen).toBe("providers");
  });

  it("does nothing off the chat page", () => {
    const s = { ...inChat(), screen: "list" as const };
    expect(dispatchMenu(s, MENU.stop)).toEqual({ state: s, effects: [] });
  });

  it("the router reports menu picks and nothing else for them", () => {
    const got: string[] = [];
    const a = {
      onClick: () => got.push("click"), onDoubleClick: () => got.push("double"),
      onScrollUp: () => got.push("up"), onScrollDown: () => got.push("down"),
      onMenu: (id: number) => got.push(`menu ${id}`),
    };
    routeEvent({ menuItemClickEvent: { itemID: 2 } } as never, a);
    routeEvent({ menuItemClickEvent: {} } as never, a);
    expect(got).toEqual(["menu 2"]);
  });
});
