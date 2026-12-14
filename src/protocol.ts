export interface SessionItem {
  id: string;
  title: string;
  updated: number;
  tokens?: number;
  /** The Hermes project this chat belongs to (bridge caps.projects). */
  project?: string;
  /** A chat started on a messaging platform (bridge caps.gateway): it can be read, not continued. */
  readonly?: boolean;
}

/** A Hermes project (the desktop's named workspaces), with how many listed chats are in it. */
export interface ProjectItem {
  id: string;
  name: string;
  count: number;
}

export type HistoryItem =
  /** `queued`: app-side only, a message waiting behind the running turn. */
  /** `from`: a message sent from another surface (bridge caps.live), e.g. "desktop". */
  | { kind: "user"; text: string; queued?: boolean; from?: string }
  | { kind: "tool"; name: string; label?: string; running: boolean; ok?: boolean }
  | { kind: "assistant"; text: string }
  | { kind: "banner"; text: string };

export interface ModelProvider {
  slug: string;
  name: string;
  current: boolean;
  models: string[];
  total: number;
}

/** One Hermes profile (agent) the glasses can use (bridge caps.profiles). */
export interface ProfileItem {
  name: string;
  current: boolean;
}

export interface CurrentModel {
  model: string;
  provider: string;
}

/** One row of a prompt card: `id` is what `prompt.reply` sends back. */
export interface PromptChoice { id: string; label: string }

/**
 * Hermes is waiting on the wearer (bridge caps.prompts). `approval`: a command needs an OK,
 * `text` is the command. `clarify`: `title` is the question; `other` takes a spoken answer.
 */
export interface Prompt {
  id: string;
  kind: "approval" | "clarify";
  title: string;
  text: string;
  choices: PromptChoice[];
  other?: boolean;
  skip?: boolean;
  /**
   * App-side only, never on the wire: set to "gatekeeper" by src/net/gatekeeper.ts for a card
   * from Gatekeeper. Unset means the prompt came from the bridge. toPrompt never reads it, so
   * a bridge frame can't pass itself off as a Gatekeeper card.
   */
  source?: "gatekeeper";
  /**
   * App-side only, never on the wire: text the card keeps for "Read all" alone (a Gatekeeper
   * command card's exact command). A prompt with it always offers Read all.
   */
  more?: string;
}

export type ServerMsg =
  /**
   * `heartbeat`: how often (seconds) the bridge sends its `ping` on this connection. The app keeps
   * a silent socket for about two of them (bridges without it ping every 20 s).
   */
  | { t: "hello.ok"; caps: Record<string, unknown>; active: string | null; busy?: boolean; queued?: string[]; prompts?: Prompt[]; heartbeat?: number }
  | { t: "sessions"; items: SessionItem[]; active: string | null; projects?: ProjectItem[] }
  | { t: "active"; id: string }
  | { t: "history"; id: string; items: HistoryItem[]; ok?: boolean }
  | { t: "transcript"; text: string }
  | { t: "assistant"; text: string }
  | { t: "assistant.delta"; text: string }
  | { t: "tool.start"; name: string; label?: string; emoji?: string }
  | { t: "tool.end"; name: string; ok: boolean }
  | { t: "turn.done" }
  /**
   * How many subagents / background processes Hermes still runs for the open chat (bridge
   * caps.background): a turn can end right after starting them, and the chat is not idle.
   */
  | { t: "background"; n: number }
  /** The messages waiting behind the running turn (bridge caps.queue). */
  | { t: "queue"; items: string[] }
  /**
   * A message sent with a send mode started running as a turn. With `from` (bridge caps.live)
   * the turn was started elsewhere (Desktop, or `hermes` for an automation; `text` may be empty).
   */
  | { t: "turn.start"; text: string; from?: string }
  | { t: "models"; current: CurrentModel; providers: ModelProvider[]; note?: string }
  | { t: "model"; ok: boolean; text: string }
  /** The profiles the gateway serves and this device's current one (bridge caps.profiles). */
  | { t: "profiles"; current: string; items: ProfileItem[] }
  /** Result of `profile.set`; `ok=false` means the device stayed on `current`. */
  | { t: "profile"; ok: boolean; text: string; current: string }
  | ({ t: "prompt" } & Prompt)
  | { t: "prompt.done"; id: string }
  | { t: "ping" }
  | { t: "error"; msg: string };

const SERVER_TYPES = new Set([
  "hello.ok",
  "sessions",
  "active",
  "history",
  "transcript",
  "assistant",
  "assistant.delta",
  "tool.start",
  "tool.end",
  "turn.done",
  "background",
  "queue",
  "turn.start",
  "models",
  "model",
  "profiles",
  "profile",
  "prompt",
  "prompt.done",
  "ping",
  "error",
]);

/**
 * What this app can draw: prompt cards, and turns started on another surface (`live`: the bridge
 * streams them as `turn.start` with `from`, instead of reloading the chat when they end), and
 * `background`: the chat has subagents or background processes running after its turn ended.
 * `heartbeat`: the app reads `hello.ok` `heartbeat` and waits that long for a ping, so the bridge
 * may check in rarely (a frame every few minutes, not every 20 s, saves the phone's battery).
 */
export const CLIENT_CAPS = { prompts: true, live: true, background: true, heartbeat: true } as const;

export const hello = (token: string, device: string) =>
  JSON.stringify({ t: "hello", token, device, caps: CLIENT_CAPS });

/** Answer a prompt card: a row's id, or a spoken answer to a question. */
export const promptReply = (id: string, answer: { choice: string } | { text: string }) =>
  JSON.stringify({ t: "prompt.reply", id, ...answer });

export const sessionsList = () => JSON.stringify({ t: "sessions.list" });

export const sessionsSwitch = (id: string) =>
  JSON.stringify({ t: "sessions.switch", id });

/** `project` (bridge caps.projects): start the chat in that project's folder. */
export const sessionsNew = (title?: string, project?: string) =>
  JSON.stringify(project ? { t: "sessions.new", title, project } : { t: "sessions.new", title });

/**
 * `mode` (bridge caps.queue): "queue" runs the message after the current turn, "now" stops
 * the current turn and runs it next. Without one, Hermes's own busy setting decides.
 */
export type SendMode = "queue" | "now";

export const textMsg = (text: string, mode?: SendMode) =>
  JSON.stringify(mode ? { t: "text", text, mode } : { t: "text", text });

export const stopMsg = () => JSON.stringify({ t: "stop" });

/**
 * `queue.now` (bridge caps.queueNow): the most recently queued message runs next instead of
 * waiting its turn — the bridge answers it as a `text` with mode "now" would.
 */
export const queueNowMsg = () => JSON.stringify({ t: "queue.now" });

export const modelsList = () => JSON.stringify({ t: "models.list" });

export const modelSet = (provider: string, model: string) =>
  JSON.stringify({ t: "model.set", provider, model });

export const profilesList = () => JSON.stringify({ t: "profiles.list" });

/**
 * Switch to this profile; new chats stay there until another is picked. `chat: false` only
 * changes profile (the bridge answers with that profile's chat list); the default starts a
 * new chat there, as bridges before 0.8 always do.
 */
export const profileSet = (name: string, chat?: boolean) =>
  JSON.stringify(chat === false ? { t: "profile.set", name, chat } : { t: "profile.set", name });

export const audioStart = () => JSON.stringify({ t: "audio.start" });
export const audioStop = () => JSON.stringify({ t: "audio.stop" });

/** A prompt from the wire, or null when it is malformed (it would be unanswerable). */
export function toPrompt(p: unknown): Prompt | null {
  if (!p || typeof p !== "object") return null;
  const o = p as Record<string, unknown>;
  if (typeof o.id !== "string" || !o.id || (o.kind !== "approval" && o.kind !== "clarify")) return null;
  const choices = Array.isArray(o.choices)
    ? o.choices.filter((c): c is PromptChoice => !!c && typeof c.id === "string" && typeof c.label === "string")
    : [];
  return {
    id: o.id, kind: o.kind,
    title: typeof o.title === "string" ? o.title : "",
    text: typeof o.text === "string" ? o.text : "",
    choices,
    other: o.other === true || undefined,
    skip: o.skip === true || undefined,
  };
}

export function parseServer(raw: string): ServerMsg {
  const m = JSON.parse(raw);
  if (!m || typeof m.t !== "string" || !SERVER_TYPES.has(m.t))
    throw new Error(`bad server msg: ${raw}`);
  return m as ServerMsg;
}
