import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPublicKey, verify } from "node:crypto";
import {
  GATEKEEPER_TITLE, GK_PREFIX, GatekeeperClient, STORE_KEYS, cardToPrompt, defaultGatekeeperUrl, isGatekeeperPrompt,
  normalizeGatekeeperUrl,
  type GatekeeperCard, type KeyStore,
} from "../src/net/gatekeeper";
import { addGatekeeperPrompt, dropPrompt, reduce, type AppState } from "../src/state/store";
import { dispatch } from "../src/input/dispatch";
import { READ_ROW_ID, buildPromptView, choiceRowId, promptFullText } from "../src/ui/prompt";
import { promptReply, type Prompt, type ServerMsg } from "../src/protocol";
import { networkWhitelist, packGatekeeperUrl } from "../scripts/whitelist.mjs";
import { online } from "./helpers";

// ── fakes ────────────────────────────────────────────────────────────────────────────────

class FakeWS {
  static opened: FakeWS[] = [];
  static throwOnNew = false;
  onopen?: () => void;
  onmessage?: (e: { data: unknown }) => void;
  onclose?: () => void;
  onerror?: () => void;
  sent: string[] = [];
  readyState = 0;

  constructor(public url: string) {
    if (FakeWS.throwOnNew) throw new SyntaxError("bad url");
    FakeWS.opened.push(this);
  }

  send(d: string) { this.sent.push(d); }
  close() { this.readyState = 3; this.onclose?.(); }
  /** Server side: the socket opened and Gatekeeper sent its challenge. */
  accept(challenge = "c-123") {
    this.readyState = 1;
    this.onopen?.();
    this.recv({ t: "gk.challenge", challenge });
  }
  recv(frame: unknown) { this.onmessage?.({ data: JSON.stringify(frame) }); }
  frames(): any[] { return this.sent.map((s) => JSON.parse(s)); }
}

function memStore(init: Record<string, string> = {}): KeyStore & { data: Record<string, string> } {
  const data = { ...init };
  return {
    data,
    get: async (k) => data[k] ?? null,
    set: async (k, v) => { data[k] = v; },
  };
}

const CARD: GatekeeperCard = {
  t: "gk.request", id: "r1", title: "LAN access", summary: "Reach 192.168.1.20 on tcp/443 for 1 hour",
  summary_hash: "h1", reason: "check the router page", duration: 3600, allow_label: "Allow 1h",
  danger: false, expires_at: 0,
};

const flush = async (n = 20) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
/** WebCrypto settles on the host's own queue, not only microtasks. */
const settle = () => new Promise((r) => setTimeout(r, 30));

function makeClient(store = memStore(), extra: Partial<ConstructorParameters<typeof GatekeeperClient>[0]> = {}) {
  const prompts: Prompt[] = [];
  const done: [string, string][] = [];
  const statuses: string[] = [];
  const client = new GatekeeperClient({
    store, WS: FakeWS as any,
    onPrompt: (p) => prompts.push(p),
    onDone: (id, st) => done.push([id, st]),
    onStatus: (s) => statuses.push(s),
    ...extra,
  });
  return { client, store, prompts, done, statuses };
}

/** Pair through a fake Gatekeeper. Returns the device's public key (spki, base64url). */
async function pairFake(client: GatekeeperClient): Promise<string> {
  let pubkey = "";
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/api/pair/start")) {
      pubkey = JSON.parse(String(init!.body)).pubkey;
      return { json: async () => ({ ok: true, code: "123456", fingerprint: "ab:cd", pairing_id: "p1" }) };
    }
    return { json: async () => ({ ok: true, status: "approved", device_id: "dev1" }) };
  });
  (client as any).d.fetch = f;
  await client.pair("https://gk.example.ts.net:8444/", undefined, { pollMs: 1 });
  return pubkey;
}

function chat(over: Partial<AppState> = {}): AppState {
  return {
    ...online(), screen: "session", sessionsLoaded: true, promptsSupported: true,
    sessions: { items: [{ id: "s1", title: "One", updated: 0 }], active: "s1" }, ...over,
  };
}

const BRIDGE_APPROVAL: Prompt = {
  id: "r1", kind: "approval", title: "Hermes wants to run", text: "rm -rf build",
  choices: [{ id: "once", label: "Allow once" }, { id: "deny", label: "Deny" }],
};

beforeEach(() => {
  FakeWS.opened = [];
  FakeWS.throwOnNew = false;
});
afterEach(() => {
  vi.useRealTimers();
});

// ── the app without Gatekeeper ───────────────────────────────────────────────────────────

describe("without Gatekeeper the app works as it always has", () => {
  it("an unpaired client opens no socket, makes no request and raises nothing", async () => {
    const fetch = vi.fn();
    const { client, prompts, done, statuses } = makeClient(memStore(), { fetch: fetch as any });
    await client.connect();
    expect(FakeWS.opened).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(prompts).toEqual([]);
    expect(done).toEqual([]);
    expect(client.getStatus()).toBe("off");
    expect(statuses.every((s) => s === "off")).toBe(true);
    expect(await client.isPaired()).toBe(false);
  });

  it("storage that fails counts as unpaired, and connect still doesn't throw", async () => {
    const broken: KeyStore = { get: async () => { throw new Error("no storage"); }, set: async () => { throw new Error("no"); } };
    const { client } = makeClient(broken as any);
    await expect(client.connect()).resolves.toBeUndefined();
    await expect(client.isPaired()).resolves.toBe(false);
    await expect(client.forget()).resolves.toBeUndefined();
    expect(FakeWS.opened).toHaveLength(0);
  });

  it("answering, disconnecting and forgetting are harmless with nothing paired", async () => {
    const { client } = makeClient();
    await expect(client.answer("gk:r1", "allow")).resolves.toBe(false);
    await expect(client.answer("r1", "allow")).resolves.toBe(false);
    expect(() => client.disconnect()).not.toThrow();
    expect(client.owns("r1")).toBe(false);
  });

  it("bridge prompts are unchanged: no source, the same queue and the same reply", () => {
    const s = reduce(chat(), { t: "prompt", ...BRIDGE_APPROVAL } as ServerMsg);
    expect(s.prompts).toEqual([BRIDGE_APPROVAL]);
    expect(s.prompts[0].source).toBeUndefined();
    expect(s.screen).toBe("prompt");
    const view = buildPromptView({ ...s, promptSince: 0 })!;
    expect(view.text.startsWith("Hermes wants to run:")).toBe(true);
    const r = dispatch({ ...s, promptSince: 0 }, "click", view.ids.indexOf(choiceRowId("once")), view);
    expect(r.effects).toEqual([{ kind: "send", frame: promptReply("r1", { choice: "once" }) }]);
  });

  it("a bridge frame can't pass itself off as a Gatekeeper card", () => {
    const s = reduce(chat(), { t: "prompt", ...BRIDGE_APPROVAL, source: "gatekeeper", title: GATEKEEPER_TITLE } as any);
    expect(s.prompts[0].source).toBeUndefined();
    expect(isGatekeeperPrompt(s.prompts[0])).toBe(false);
    const view = buildPromptView({ ...s, promptSince: 0 })!;
    const r = dispatch({ ...s, promptSince: 0 }, "click", view.ids.indexOf(choiceRowId("once")), view);
    // Still answered over the bridge, as any bridge prompt is.
    expect(r.effects[0].kind).toBe("send");
  });

  it("addGatekeeperPrompt ignores anything the Gatekeeper client didn't tag", () => {
    const s = chat();
    expect(addGatekeeperPrompt(s, BRIDGE_APPROVAL)).toBe(s);
  });

  it("the bridge's hello.ok replaces its own prompts exactly as before", () => {
    const old: Prompt = { ...BRIDGE_APPROVAL, id: "old" };
    const s = reduce(chat({ prompts: [old] }), {
      t: "hello.ok", caps: { queue: true, prompts: true }, active: "s1", prompts: [BRIDGE_APPROVAL],
    } as ServerMsg);
    expect(s.prompts).toEqual([BRIDGE_APPROVAL]);
  });

  it("pack's network whitelist is the bridge's two origins when no Gatekeeper URL is given", () => {
    expect(networkWhitelist("wss://node.tailnet.ts.net:8443").whitelist)
      .toEqual(["wss://node.tailnet.ts.net:8443", "https://node.tailnet.ts.net:8443"]);
    expect(networkWhitelist("wss://node.tailnet.ts.net:8443", "").whitelist)
      .toEqual(["wss://node.tailnet.ts.net:8443", "https://node.tailnet.ts.net:8443"]);
    expect(() => networkWhitelist("https://node:8443")).toThrow(/wss/);
  });
});

// ── Gatekeeper paired but not running ────────────────────────────────────────────────────

describe("with Gatekeeper paired but down, nothing breaks", () => {
  const paired = () => memStore({ [STORE_KEYS.url]: "https://gk.example.ts.net:8444", [STORE_KEYS.device]: "dev1" });

  it("retries quietly in the background with backoff, raising nothing", async () => {
    vi.useFakeTimers();
    const { client, prompts } = makeClient(paired());
    await client.connect();
    expect(FakeWS.opened).toHaveLength(1);
    expect(FakeWS.opened[0].url).toBe("wss://gk.example.ts.net:8444/ws");
    FakeWS.opened[0].close();
    expect(client.getStatus()).toBe("offline");
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeWS.opened).toHaveLength(2);
    FakeWS.opened[1].close();
    await vi.advanceTimersByTimeAsync(999);
    expect(FakeWS.opened).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeWS.opened).toHaveLength(3);
    expect(prompts).toEqual([]);
    client.disconnect();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWS.opened).toHaveLength(3);
  });

  it("a WebSocket that can't even be made doesn't throw out of connect", async () => {
    FakeWS.throwOnNew = true;
    const { client } = makeClient(paired());
    await expect(client.connect()).resolves.toBeUndefined();
    expect(client.getStatus()).toMatch(/^error:/);
  });

  it("a device that can't sign ends in an error status, not an unhandled rejection", async () => {
    const subtle = { sign: async () => { throw new Error("no keys here"); },
      importKey: async () => ({}), generateKey: async () => ({ privateKey: {}, publicKey: {} }), exportKey: async () => ({}) };
    const { client } = makeClient(paired(), { subtle: subtle as any });
    await client.connect();
    FakeWS.opened[0].accept();
    await settle();
    expect(client.getStatus()).toBe("error: no keys here");
  });

  it("pairing with Gatekeeper unreachable rejects with a message and leaves it off", async () => {
    const fetch = vi.fn(async () => { throw new TypeError("Failed to fetch"); });
    const { client, store } = makeClient(memStore(), { fetch: fetch as any });
    await expect(client.pair("https://gk.example.ts.net:8444")).rejects.toThrow("Failed to fetch");
    expect(store.data[STORE_KEYS.device]).toBeUndefined();
    expect(client.getStatus()).toBe("off");
    expect(FakeWS.opened).toHaveLength(0);
    await expect(client.pair("wss://wrong")).rejects.toThrow(/https/);
  });

  it("a Gatekeeper card waiting while the bridge is offline can still be answered", () => {
    let s = addGatekeeperPrompt(chat({ conn: "reconnecting", screen: "list" }), cardToPrompt(CARD));
    expect(s.screen).toBe("list");
    s = { ...s, screen: "session" };
    // A tap in the chat shows the card rather than only retrying the bridge.
    s = dispatch(s, "click").state;
    expect(s.screen).toBe("prompt");
    s = { ...s, promptSince: 0 };
    const view = buildPromptView(s)!;
    const r = dispatch(s, "click", view.ids.indexOf(choiceRowId("allow")), view);
    expect(r.effects).toEqual([{ kind: "gatekeeper", id: "gk:r1", decision: "allow" }]);
  });
});

// ── Gatekeeper running ───────────────────────────────────────────────────────────────────

describe("with Gatekeeper paired and running", () => {
  it("pairs, signs hello, shows the card, signs the answer and drops the card when done", async () => {
    const { client, store, prompts, done } = makeClient();
    const pubkey = await pairFake(client);
    expect(store.data[STORE_KEYS.url]).toBe("https://gk.example.ts.net:8444");
    expect(store.data[STORE_KEYS.device]).toBe("dev1");
    expect(FakeWS.opened).toHaveLength(1);
    const ws = FakeWS.opened[0];
    ws.accept("c-123");
    await settle();

    const key = createPublicKey({ key: Buffer.from(pubkey, "base64url"), format: "der", type: "spki" });
    const hello = ws.frames()[0];
    expect(hello.t).toBe("gk.hello");
    expect(JSON.parse(hello.payload)).toMatchObject({ t: "gk.hello", challenge: "c-123", device_id: "dev1" });
    expect(verify("sha256", Buffer.from(hello.payload), { key, dsaEncoding: "ieee-p1363" },
      Buffer.from(hello.sig, "base64url"))).toBe(true);

    ws.recv({ t: "gk.hello.ok", device: { id: "dev1" }, pending: [CARD] });
    await flush();
    expect(client.getStatus()).toBe("connected");
    expect(prompts).toHaveLength(1);
    const p = prompts[0];
    expect(p).toMatchObject({ id: "gk:r1", kind: "approval", title: GATEKEEPER_TITLE, source: "gatekeeper" });
    expect(p.text).toContain(CARD.summary);
    expect(p.choices.map((c) => c.label)).toEqual(["Allow 1h", "Deny"]);

    // In the app: the card opens in an idle chat, and a tap on Allow goes to Gatekeeper.
    let s = addGatekeeperPrompt(chat({ prompts: [] }), p);
    expect(s.screen).toBe("prompt");
    s = { ...s, promptSince: 0 };
    const view = buildPromptView(s)!;
    expect(view.text.startsWith(`${GATEKEEPER_TITLE}:`)).toBe(true);
    const r = dispatch(s, "click", view.ids.indexOf(choiceRowId("allow")), view);
    expect(r.effects).toEqual([{ kind: "gatekeeper", id: "gk:r1", decision: "allow" }]);
    expect(r.state.prompts).toEqual([]);
    expect(r.state.screen).toBe("session");

    expect(await client.answer("gk:r1", "allow")).toBe(true);
    const ans = ws.frames()[1];
    expect(ans.t).toBe("gk.answer");
    expect(JSON.parse(ans.payload)).toMatchObject({
      t: "gk.answer", request_id: "r1", decision: "allow", duration: 3600, summary_hash: "h1", device_id: "dev1",
    });
    expect(verify("sha256", Buffer.from(ans.payload), { key, dsaEncoding: "ieee-p1363" },
      Buffer.from(ans.sig, "base64url"))).toBe(true);

    ws.recv({ t: "gk.answer.ok" });
    ws.recv({ t: "gk.done", id: "r1", status: "allowed" });
    await flush();
    expect(done).toEqual([["gk:r1", "allowed"]]);
    expect(client.owns("gk:r1")).toBe(false);
    client.disconnect();
  });

  it("a root command card offers Allow root for 15m, with two taps, and sends window", async () => {
    const ROOT: GatekeeperCard = {
      ...CARD, id: "r9", summary: "Run as root: /home/hermes/apply.sh --restart", summary_hash: "h9",
      duration: 600, allow_label: "Run once", danger: true, window: 900, window_label: "Allow root for 15m",
    };
    const { client, prompts } = makeClient();
    await pairFake(client);
    const ws = FakeWS.opened[0];
    ws.accept();
    await settle();
    ws.recv({ t: "gk.hello.ok", pending: [ROOT] });
    await flush();
    expect(prompts[0].choices).toEqual([
      { id: "allow", label: "Run once" }, { id: "window", label: "Allow root for 15m" }, { id: "deny", label: "Deny" },
    ]);

    let s = { ...addGatekeeperPrompt(chat({ prompts: [] }), prompts[0]), promptSince: 0 };
    let view = buildPromptView(s)!;
    // The first tap only asks for a second: it covers commands not shown yet.
    let r = dispatch(s, "click", view.ids.indexOf(choiceRowId("window")), view);
    expect(r.effects).toEqual([]);
    expect(r.state.screen).toBe("prompt");
    expect(r.state.prompts[0].choices[1]).toEqual({ id: "window_sure", label: "Tap again: Allow root for 15m" });
    s = r.state;
    view = buildPromptView(s)!;
    expect(view.ids).not.toContain(choiceRowId("window"));
    r = dispatch(s, "click", view.ids.indexOf(choiceRowId("window_sure")), view);
    expect(r.effects).toEqual([{ kind: "gatekeeper", id: "gk:r9", decision: "window" }]);
    expect(r.state.prompts).toEqual([]);

    expect(await client.answer("gk:r9", "window")).toBe(true);
    expect(JSON.parse(ws.frames()[1].payload)).toMatchObject({ t: "gk.answer", request_id: "r9", decision: "window", summary_hash: "h9" });
    client.disconnect();
  });

  it("a card without a window (or a bad one) offers only Allow and Deny", () => {
    expect(cardToPrompt(CARD).choices.map((c) => c.id)).toEqual(["allow", "deny"]);
    for (const window of [0, -5, NaN, "900" as unknown as number]) {
      const ids = cardToPrompt({ ...CARD, window, window_label: "x" }).choices.map((c) => c.id);
      expect(ids).toEqual(typeof window === "string" ? ["allow", "window", "deny"] : ["allow", "deny"]);
    }
  });

  it("an Allow or Deny tap after arming the window still sends that answer", () => {
    const p = cardToPrompt({ ...CARD, window: 900, window_label: "Allow root for 15m" });
    let s = { ...addGatekeeperPrompt(chat({ prompts: [] }), p), promptSince: 0 };
    let view = buildPromptView(s)!;
    s = dispatch(s, "click", view.ids.indexOf(choiceRowId("window")), view).state;
    view = buildPromptView(s)!;
    expect(dispatch(s, "click", view.ids.indexOf(choiceRowId("deny")), view).effects)
      .toEqual([{ kind: "gatekeeper", id: "gk:r1", decision: "deny" }]);
  });

  it("a command card leads with Hermes' reason and purpose, and Read all shows the command", () => {
    const ROOT: GatekeeperCard = {
      ...CARD, id: "r7", grant_type: "run_command", reason: "Plex is stuck", purpose: "restarts Plex",
      summary: "Run as root, once: /usr/bin/systemctl restart plex (stopped after 2 minutes)",
      summary_hash: "h7", allow_label: "Run once", danger: true,
    };
    const p = cardToPrompt(ROOT);
    expect(p.text).toBe("Hermes says: Plex is stuck\nWhat it does: restarts Plex\nRuns as root, once. Read all shows the command.");
    expect(p.text).not.toContain("systemctl");
    let s = { ...addGatekeeperPrompt(chat({ prompts: [] }), p), promptSince: 0 };
    const view = buildPromptView(s)!;
    // The front fits, but Read all is offered anyway, first, and shows the exact command.
    expect(view.ids[0]).toBe(READ_ROW_ID);
    expect(view.text).toContain("Hermes says: Plex is stuck");
    expect(view.text).not.toContain("systemctl");
    s = dispatch(s, "click", 0, view).state;
    expect(s.screen).toBe("promptText");
    const full = promptFullText(s);
    expect(full).toContain("What it does: restarts Plex");
    expect(full).toContain(`Command:\n${ROOT.summary}`.slice(0, 40));
    expect(full).toContain("/usr/bin/systemctl restart plex");
  });

  it("other cards still lead with Gatekeeper's summary, and show a purpose when given", () => {
    const p = cardToPrompt({ ...CARD, grant_type: "lan_port", purpose: "the admin page" });
    expect(p.text.split("\n")).toEqual([CARD.summary, `Hermes says: ${CARD.reason}`, "What it does: the admin page"]);
    expect(p.more).toBeUndefined();
  });

  it("the bridge's hello.ok keeps Gatekeeper's cards", () => {
    const gkPrompt = cardToPrompt(CARD);
    let s = addGatekeeperPrompt(chat(), gkPrompt);
    s = reduce(s, { t: "hello.ok", caps: { queue: true, prompts: true }, active: "s1", prompts: [BRIDGE_APPROVAL] } as ServerMsg);
    expect(s.prompts.map((p) => p.id)).toEqual(["r1", "gk:r1"]);
    s = reduce(s, { t: "hello.ok", caps: { queue: true }, active: "s1" } as ServerMsg);
    expect(s.prompts.map((p) => p.id)).toEqual(["gk:r1"]);
    expect(dropPrompt(s, "gk:r1").prompts).toEqual([]);
  });

  it("a reconnect drops cards Gatekeeper no longer has, and keeps the rest without repeating them", async () => {
    const { client, prompts, done } = makeClient();
    await pairFake(client);
    FakeWS.opened[0].accept();
    await settle();
    FakeWS.opened[0].recv({ t: "gk.hello.ok", pending: [CARD, { ...CARD, id: "r2", summary_hash: "h2" }] });
    await flush();
    expect(prompts.map((p) => p.id)).toEqual(["gk:r1", "gk:r2"]);
    FakeWS.opened[0].close();
    await new Promise((r) => setTimeout(r, 600));
    FakeWS.opened[1].accept();
    await settle();
    FakeWS.opened[1].recv({ t: "gk.hello.ok", pending: [{ ...CARD, id: "r2", summary_hash: "h2" }] });
    await flush();
    expect(done).toEqual([["gk:r1", "gone"]]);
    expect(prompts).toHaveLength(2);
    client.disconnect();
    expect(done).toEqual([["gk:r1", "gone"], ["gk:r2", "offline"]]);
  });

  it("an answer Gatekeeper refuses puts the card back", async () => {
    const { client, prompts } = makeClient();
    await pairFake(client);
    const ws = FakeWS.opened[0];
    ws.accept();
    await settle();
    ws.recv({ t: "gk.hello.ok", pending: [CARD] });
    await flush();
    expect(await client.answer("gk:r1", "deny")).toBe(true);
    ws.recv({ t: "gk.error", error: "the card you answered doesn't match this request" });
    await flush();
    expect(prompts.map((p) => p.id)).toEqual(["gk:r1", "gk:r1"]);
    expect(client.getStatus()).toBe("connected");
    client.disconnect();
  });

  it("an answer while Gatekeeper is offline isn't sent and the card can come back", async () => {
    const { client } = makeClient();
    await pairFake(client);
    const ws = FakeWS.opened[0];
    ws.accept();
    await settle();
    ws.recv({ t: "gk.hello.ok", pending: [CARD] });
    await flush();
    ws.readyState = 3;
    expect(await client.answer("gk:r1", "allow")).toBe(false);
    expect(client.promptFor("gk:r1")?.id).toBe("gk:r1");
    expect(client.promptFor("r1")).toBeNull();
    client.disconnect();
  });

  it("pack adds Gatekeeper's https and wss origins only when given", () => {
    expect(networkWhitelist("wss://node.tailnet.ts.net:8443", "https://node.tailnet.ts.net:8444/").whitelist).toEqual([
      "wss://node.tailnet.ts.net:8443", "https://node.tailnet.ts.net:8443",
      "https://node.tailnet.ts.net:8444", "wss://node.tailnet.ts.net:8444",
    ]);
    expect(() => networkWhitelist("wss://node:8443", "ftp://x")).toThrow(/https/);
  });

  it("offers Gatekeeper on the bridge's machine at port 8446 before pairing", () => {
    expect(defaultGatekeeperUrl("wss://superserver.tail052e8.ts.net:8444")).toBe("https://superserver.tail052e8.ts.net:8446");
    expect(defaultGatekeeperUrl(" wss://node.tailnet.ts.net:8443/ws ")).toBe("https://node.tailnet.ts.net:8446");
    expect(defaultGatekeeperUrl("ws://192.168.4.20:8765")).toBe("http://192.168.4.20:8446");
    expect(defaultGatekeeperUrl("")).toBe("");
    expect(defaultGatekeeperUrl(undefined)).toBe("");
    expect(defaultGatekeeperUrl("https://node:8443")).toBe("");
  });

  it("pack allows Gatekeeper on the bridge's machine unless told otherwise", () => {
    expect(packGatekeeperUrl("wss://node.tailnet.ts.net:8444")).toBe("https://node.tailnet.ts.net:8446");
    expect(packGatekeeperUrl("wss://node.tailnet.ts.net:8444", "https://gk.tailnet.ts.net:9000"))
      .toBe("https://gk.tailnet.ts.net:9000");
    expect(packGatekeeperUrl("wss://node.tailnet.ts.net:8444", "off")).toBe("");
    expect(packGatekeeperUrl("ws://localhost:8765")).toBe("");
    expect(networkWhitelist("wss://node.tailnet.ts.net:8444", packGatekeeperUrl("wss://node.tailnet.ts.net:8444")).whitelist)
      .toEqual(["wss://node.tailnet.ts.net:8444", "https://node.tailnet.ts.net:8444",
        "https://node.tailnet.ts.net:8446", "wss://node.tailnet.ts.net:8446"]);
  });

  it("normalizes the Gatekeeper URL to its origin", () => {
    expect(normalizeGatekeeperUrl(" https://gk.example.ts.net:8444/desktop ")).toBe("https://gk.example.ts.net:8444");
    expect(normalizeGatekeeperUrl("wss://x")).toBeNull();
    expect(normalizeGatekeeperUrl("nope")).toBeNull();
    expect(GK_PREFIX + "r1").toBe(cardToPrompt(CARD).id);
  });
});
