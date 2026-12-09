export interface SessionItem {
  id: string;
  title: string;
  updated: number;
  tokens?: number;
}

export type HistoryItem =
  /** `queued`: app-side only, a message waiting behind the running turn. */
  | { kind: "user"; text: string; queued?: boolean }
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

export interface CurrentModel {
  model: string;
  provider: string;
}

export type ServerMsg =
  | { t: "hello.ok"; caps: Record<string, unknown>; active: string | null; busy?: boolean; queued?: string[] }
  | { t: "sessions"; items: SessionItem[]; active: string | null }
  | { t: "active"; id: string }
  | { t: "history"; id: string; items: HistoryItem[]; ok?: boolean }
  | { t: "transcript"; text: string }
  | { t: "assistant"; text: string }
  | { t: "assistant.delta"; text: string }
  | { t: "tool.start"; name: string; label?: string; emoji?: string }
  | { t: "tool.end"; name: string; ok: boolean }
  | { t: "turn.done" }
  /** The messages waiting behind the running turn (bridge caps.queue). */
  | { t: "queue"; items: string[] }
  /** A message sent with a send mode started running as a turn. */
  | { t: "turn.start"; text: string }
  | { t: "models"; current: CurrentModel; providers: ModelProvider[]; note?: string }
  | { t: "model"; ok: boolean; text: string }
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
  "queue",
  "turn.start",
  "models",
  "model",
  "ping",
  "error",
]);

export const hello = (token: string, device: string) =>
  JSON.stringify({ t: "hello", token, device });

export const sessionsList = () => JSON.stringify({ t: "sessions.list" });

export const sessionsSwitch = (id: string) =>
  JSON.stringify({ t: "sessions.switch", id });

export const sessionsNew = (title?: string) =>
  JSON.stringify({ t: "sessions.new", title });

/**
 * `mode` (bridge caps.queue): "queue" runs the message after the current turn, "now" stops
 * the current turn and runs it next. Without one, Hermes's own busy setting decides.
 */
export type SendMode = "queue" | "now";

export const textMsg = (text: string, mode?: SendMode) =>
  JSON.stringify(mode ? { t: "text", text, mode } : { t: "text", text });

export const stopMsg = () => JSON.stringify({ t: "stop" });

export const modelsList = () => JSON.stringify({ t: "models.list" });

export const modelSet = (provider: string, model: string) =>
  JSON.stringify({ t: "model.set", provider, model });

export const audioStart = () => JSON.stringify({ t: "audio.start" });
export const audioStop = () => JSON.stringify({ t: "audio.stop" });

export function parseServer(raw: string): ServerMsg {
  const m = JSON.parse(raw);
  if (!m || typeof m.t !== "string" || !SERVER_TYPES.has(m.t))
    throw new Error(`bad server msg: ${raw}`);
  return m as ServerMsg;
}
