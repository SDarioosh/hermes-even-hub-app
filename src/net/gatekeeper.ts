// Gatekeeper client: optional, and off until the wearer pairs it on the phone.
//
// Gatekeeper (hermes-gatekeeper) is a separate service on the Hermes server that
// asks the owner before Hermes gets more access (a LAN port, a folder, Docker). This client
// opens its own WebSocket to it, never through the bridge, turns its cards into the app's
// approval prompts tagged `source: "gatekeeper"`, and signs the wearer's answer with this
// device's own P-256 key.
//
// Nothing here touches the bridge. With no Gatekeeper paired, connect() opens no socket and
// makes no request; with Gatekeeper down, it retries quietly in the background. No method but
// pair() throws, so a Gatekeeper fault can never reach the bridge, the glasses or startup.

import type { Prompt } from "../protocol";

/** One card as Gatekeeper sends it (`gk.request`). */
export interface GatekeeperCard {
  t: "gk.request";
  id: string;
  title: string;
  summary: string;
  summary_hash: string;
  reason: string;
  duration: number;
  allow_label: string;
  danger: boolean;
  expires_at: number;
  grant_type?: string;
  /** What Hermes says the command does (Gatekeeper 0.x `purpose`). */
  purpose?: string;
  /** A root command card's "Allow root for …" choice: its length in seconds (0 or unset: none). */
  window?: number;
  window_label?: string;
}

/** The app's storage (Even SDK local storage): strings only. */
export interface KeyStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

/**
 * `off`: not paired, nothing runs. `connecting`, `connected`, `offline` (retrying).
 * `error: …`: something only the phone settings can fix (re-pair).
 */
export type GatekeeperDecision = "allow" | "deny" | "window";

export type GatekeeperStatus = "off" | "connecting" | "connected" | "offline" | `error: ${string}`;

interface Deps {
  store: KeyStore;
  WS?: typeof WebSocket;
  fetch?: typeof fetch;
  /** Defaults to the WebView's WebCrypto. */
  subtle?: SubtleCrypto;
  onPrompt: (p: Prompt) => void;
  onDone: (id: string, status: string) => void;
  onStatus?: (s: GatekeeperStatus) => void;
}

export const GATEKEEPER_TITLE = "Gatekeeper · Hermes asks";
/** App-side prompt ids carry this prefix, so they can never clash with the bridge's. */
export const GK_PREFIX = "gk:";
/** The "Allow root for …" choice, and the same choice after its first tap (it needs two). */
export const WINDOW_CHOICE = "window";
export const WINDOW_SURE_CHOICE = "window_sure";
export const STORE_KEYS = { url: "gatekeeper.url", device: "gatekeeper.device", key: "gatekeeper.key" } as const;

/**
 * How often an idle connection is checked with a `gk.ping` when nothing else does it. Mostly the
 * ping goes out with the bridge's own check-in instead (see nudge()), so the phone's radio and
 * Tailscale wake once for both connections. Each wake keeps Tailscale busy for about 45 s, so a
 * ping every 15 s kept it from ever resting.
 */
export const GK_PING_MS = 240_000;
/** A `gk.ping` that gets nothing back within this long means the socket is dead. */
export const GK_PONG_WAIT_MS = 20_000;
/** nudge() pings only if the last ping is at least this old. */
export const GK_NUDGE_GAP_MS = 180_000;
/** Gatekeeper sends its challenge as soon as the socket opens: none by then means it isn't Gatekeeper. */
export const GK_CHALLENGE_WAIT_MS = 15_000;
/** Reconnect waits double from 0.5 s up to this (each attempt is a TLS handshake over Tailscale). */
export const GK_RETRY_MAX_MS = 5 * 60_000;
const enc = new TextEncoder();

function b64url(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Whether a prompt in the app's queue is one of Gatekeeper's (never one from the bridge). */
export function isGatekeeperPrompt(p: Pick<Prompt, "source"> | null | undefined): boolean {
  return p?.source === "gatekeeper";
}

/**
 * What the glasses show. Built only from Gatekeeper's own fields. A command card leads with
 * Hermes' reason and what it says the command does; the exact command, Gatekeeper's own
 * summary and what the answer is signed for, is under Read all.
 */
export function cardToPrompt(card: GatekeeperCard): Prompt {
  const said: string[] = [];
  if (card.reason) said.push(`Hermes says: ${card.reason}`);
  if (card.purpose) said.push(`What it does: ${card.purpose}`);
  const command = card.grant_type === "run_command";
  const lines = command
    ? [...said, "Runs as root, once. Read all shows the command."]
    : [card.summary, ...(card.danger ? ["This gives Hermes full control of the server."] : []), ...said];
  return {
    id: GK_PREFIX + card.id,
    kind: "approval",
    title: GATEKEEPER_TITLE,
    text: lines.join("\n"),
    ...(command ? { more: `Command:\n${card.summary}` } : {}),
    choices: [
      { id: "allow", label: card.allow_label || "Allow" },
      // A root command card also offers "Allow root for 15m", as the web app does.
      ...(windowSeconds(card) ? [{ id: WINDOW_CHOICE, label: card.window_label || "Allow root for a while" }] : []),
      { id: "deny", label: "Deny" },
    ],
    source: "gatekeeper",
  };
}

function windowSeconds(card: GatekeeperCard): number {
  const w = Number(card.window);
  return Number.isFinite(w) && w > 0 ? w : 0;
}

/**
 * The card after a first tap on "Allow root for …". That choice lets every root command Hermes
 * asks for next run without a card, so it takes a second tap, as in Gatekeeper's web app.
 */
export function armWindow(p: Prompt): Prompt {
  return {
    ...p,
    choices: p.choices.map((c) => (c.id === WINDOW_CHOICE ? { id: WINDOW_SURE_CHOICE, label: `Tap again: ${c.label}` } : c)),
  };
}

function isCard(c: unknown): c is GatekeeperCard {
  if (!c || typeof c !== "object") return false;
  const o = c as Record<string, unknown>;
  return typeof o.id === "string" && !!o.id && typeof o.summary === "string" && typeof o.summary_hash === "string";
}

/** The https origin to use, or null when it isn't one. */
/** Gatekeeper's default port on the tailnet (hermes-gatekeeper's install and move-port). */
export const GATEKEEPER_PORT = 8446;

/**
 * The Gatekeeper URL to offer before pairing: the bridge's own machine, on Gatekeeper's port.
 * Empty when the bridge URL isn't set or isn't a URL.
 */
export function defaultGatekeeperUrl(bridgeUrl: string | undefined | null): string {
  try {
    const u = new URL(String(bridgeUrl || "").trim());
    if (u.protocol !== "wss:" && u.protocol !== "ws:") return "";
    return `${u.protocol === "wss:" ? "https" : "http"}://${u.hostname}:${GATEKEEPER_PORT}`;
  } catch {
    return "";
  }
}

export function normalizeGatekeeperUrl(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

export class GatekeeperClient {
  private readonly d: Deps;
  private ws?: any;
  private url = "";
  private deviceId: string | null = null;
  private alive = false;
  private delay = 500;
  private timer?: ReturnType<typeof setTimeout>;
  private pingTimer?: ReturnType<typeof setTimeout>;
  private pongTimer?: ReturnType<typeof setTimeout>;
  private challengeTimer?: ReturnType<typeof setTimeout>;
  private lastRecv = 0;
  private lastPing = 0;
  private keys?: CryptoKeyPair;
  private cards = new Map<string, GatekeeperCard>();
  private status: GatekeeperStatus = "off";
  /** The card whose answer was sent last and not yet confirmed (gk.answer.ok). */
  private answered: string | null = null;

  constructor(d: Deps) {
    this.d = d;
  }

  private get subtle(): SubtleCrypto {
    const s = this.d.subtle ?? globalThis.crypto?.subtle;
    if (!s) throw new Error("this device can't sign answers (no WebCrypto)");
    return s;
  }

  private setStatus(s: GatekeeperStatus): void {
    if (s === this.status) return;
    this.status = s;
    this.d.onStatus?.(s);
  }

  getStatus(): GatekeeperStatus {
    return this.status;
  }

  /** Whether a Gatekeeper is paired on this phone (read from storage). */
  async isPaired(): Promise<boolean> {
    try {
      return Boolean((await this.d.store.get(STORE_KEYS.url)) && (await this.d.store.get(STORE_KEYS.device)));
    } catch {
      return false;
    }
  }

  async pairedUrl(): Promise<string> {
    try { return (await this.d.store.get(STORE_KEYS.url)) ?? ""; } catch { return ""; }
  }

  // ── key ──────────────────────────────────────────────────────────────────────────────

  /** The device key. The Even SDK storage holds strings only, so it is kept as JWK there,
   * the way the bridge token is kept. */
  private async key(): Promise<CryptoKeyPair> {
    if (this.keys) return this.keys;
    const subtle = this.subtle;
    const saved = await this.d.store.get(STORE_KEYS.key);
    if (saved) {
      const { priv, pub } = JSON.parse(saved);
      this.keys = {
        privateKey: await subtle.importKey("jwk", priv, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]),
        publicKey: await subtle.importKey("jwk", pub, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]),
      };
    } else {
      const k = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
      const priv = await subtle.exportKey("jwk", k.privateKey);
      const pub = await subtle.exportKey("jwk", k.publicKey);
      await this.d.store.set(STORE_KEYS.key, JSON.stringify({ priv, pub }));
      this.keys = k;
    }
    return this.keys;
  }

  private async sign(body: Record<string, unknown>): Promise<{ payload: string; sig: string }> {
    const nonce = b64url(globalThis.crypto.getRandomValues(new Uint8Array(16)));
    const payload = JSON.stringify({ ...body, device_id: this.deviceId, ts: Date.now(), nonce });
    const sig = await this.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, (await this.key()).privateKey, enc.encode(payload));
    return { payload, sig: b64url(sig) };
  }

  // ── pairing ──────────────────────────────────────────────────────────────────────────

  /**
   * Pair with the Gatekeeper at `url`. `onCode` gets the six-digit code and key fingerprint to
   * show on the phone; the owner approves it in Gatekeeper's web app or with
   * `sudo hermes-gatekeeper pair <code>`. Resolves once approved, then connects.
   * The one method that throws: its caller shows the error on the phone.
   */
  async pair(rawUrl: string, onCode?: (code: string, fingerprint: string) => void,
    opts: { name?: string; pollMs?: number; signal?: AbortSignal } = {}): Promise<void> {
    const base = normalizeGatekeeperUrl(rawUrl);
    if (!base) throw new Error("Gatekeeper URL must start with https://");
    const f = this.d.fetch ?? fetch;
    const pubkey = b64url(await this.subtle.exportKey("spki", (await this.key()).publicKey));
    const r = await (await f(`${base}/api/pair/start`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: opts.name ?? "G2 glasses", kind: "g2", pubkey }),
    })).json();
    if (!r?.ok) throw new Error(r?.error || "Gatekeeper refused the pairing");
    onCode?.(String(r.code), String(r.fingerprint ?? ""));
    for (;;) {
      await new Promise((res) => setTimeout(res, opts.pollMs ?? 2000));
      if (opts.signal?.aborted) throw new Error("pairing cancelled");
      const s = await (await f(`${base}/api/pair/status?id=${encodeURIComponent(r.pairing_id)}`)).json();
      if (s?.status === "approved" && typeof s.device_id === "string") {
        await this.d.store.set(STORE_KEYS.url, base);
        await this.d.store.set(STORE_KEYS.device, s.device_id);
        await this.connect();
        return;
      }
      if (s?.status === "expired" || s?.status === "denied") throw new Error(`pairing code ${s.status}`);
    }
  }

  /** Forget the pairing on this phone (the server's device entry is revoked there). */
  async forget(): Promise<void> {
    this.disconnect();
    try {
      await this.d.store.set(STORE_KEYS.url, "");
      await this.d.store.set(STORE_KEYS.device, "");
    } catch { /* storage unavailable: nothing to forget */ }
  }

  // ── connection ───────────────────────────────────────────────────────────────────────

  /** Connect if paired. Unpaired: no socket, no request, status `off`. Never throws. */
  async connect(): Promise<void> {
    try {
      this.url = (await this.d.store.get(STORE_KEYS.url)) ?? "";
      this.deviceId = await this.d.store.get(STORE_KEYS.device);
    } catch {
      this.url = "";
      this.deviceId = null;
    }
    if (!this.url || !this.deviceId) {
      this.disconnect();
      return;
    }
    this.closeSocket();
    this.alive = true;
    this.delay = 500;
    this.open();
  }

  /** Stop, and drop every card this client raised. */
  disconnect(): void {
    this.alive = false;
    this.closeSocket();
    this.dropAll("offline");
    this.setStatus("off");
  }

  private clearSocketTimers(): void {
    clearTimeout(this.pingTimer);
    clearTimeout(this.pongTimer);
    clearTimeout(this.challengeTimer);
    this.pingTimer = this.pongTimer = this.challengeTimer = undefined;
  }

  private closeSocket(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.clearSocketTimers();
    const ws = this.ws;
    this.ws = undefined;
    try { if (ws && ws.readyState !== 3) ws.close(); } catch { /* already gone */ }
  }

  private dropAll(status: string): void {
    const ids = [...this.cards.keys()];
    this.cards.clear();
    for (const id of ids) this.d.onDone(GK_PREFIX + id, status);
  }

  private retry(status: GatekeeperStatus = "offline"): void {
    if (!this.alive) return;
    this.setStatus(status);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.open(), this.delay);
    this.delay = Math.min(this.delay * 2, GK_RETRY_MAX_MS);
  }

  /** Send a `gk.ping` now, and drop the socket if nothing comes back. */
  private ping(): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return;
    this.lastPing = Date.now();
    try { ws.send(JSON.stringify({ t: "gk.ping" })); } catch { /* onclose follows */ }
    clearTimeout(this.pongTimer);
    this.pongTimer = setTimeout(() => {
      this.pongTimer = undefined;
      if (this.ws === ws && this.lastRecv < this.lastPing) { try { ws.close(); } catch { /* gone */ } }
    }, GK_PONG_WAIT_MS);
    this.schedulePing();
  }

  /** The fallback check, for when nothing nudges this client (the bridge is down or quiet). */
  private schedulePing(): void {
    clearTimeout(this.pingTimer);
    this.pingTimer = setTimeout(() => { this.pingTimer = undefined; this.ping(); }, GK_PING_MS);
  }

  /**
   * The phone's radio is awake anyway (the bridge connection just got a frame): check this
   * connection now if its last check is a few minutes old, so both connections share one wake.
   */
  nudge(): void {
    if (this.status !== "connected") return;
    if (Date.now() - this.lastPing >= GK_NUDGE_GAP_MS) this.ping();
  }

  /**
   * The app came back to the front, or the phone's network changed. Waiting to reconnect: try
   * now. Connected and quiet for a while: check the connection with one ping.
   */
  wake(): void {
    if (!this.alive) return;
    if (!this.ws) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.delay = 500;
      this.open();
      return;
    }
    if (this.status === "connected" && Date.now() - this.lastRecv > 30_000) this.ping();
  }

  private open(): void {
    if (!this.alive) return;
    const WS = this.d.WS ?? globalThis.WebSocket;
    let ws: any;
    try {
      ws = new WS(this.url.replace(/^http/, "ws") + "/ws");
    } catch {
      // A malformed URL, or no WebSocket at all: retrying can't help.
      this.alive = false;
      this.setStatus("error: can't open Gatekeeper's address");
      return;
    }
    this.ws = ws;
    this.setStatus("connecting");
    ws.onmessage = (ev: { data: unknown }) => {
      if (this.ws !== ws) return;
      this.lastRecv = Date.now();
      void this.handle(ws, ev.data).catch((err: unknown) => {
        // A signing failure (no WebCrypto, a damaged key) must not become an unhandled rejection.
        this.alive = false;
        this.closeSocket();
        this.setStatus(`error: ${err instanceof Error ? err.message : String(err)}`);
      });
    };
    let notGatekeeper = false;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.lastRecv = Date.now();
      clearTimeout(this.challengeTimer);
      // Something answered at this address but never says it is Gatekeeper (an old pairing that
      // points at the bridge's port, say): stop and retry slowly, rather than every few seconds.
      this.challengeTimer = setTimeout(() => {
        this.challengeTimer = undefined;
        if (this.ws !== ws || this.status === "connected") return;
        notGatekeeper = true;
        this.delay = GK_RETRY_MAX_MS;
        try { ws.close(); } catch { /* gone */ }
      }, GK_CHALLENGE_WAIT_MS);
    };
    ws.onerror = () => { /* onclose follows */ };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.clearSocketTimers();
      this.ws = undefined;
      this.retry(notGatekeeper ? "error: no Gatekeeper answered at this address; check its URL and port" : "offline");
    };
  }

  private async handle(ws: any, data: unknown): Promise<void> {
    let f: any;
    try { f = JSON.parse(String(data)); } catch { return; }
    if (!f || typeof f.t !== "string") return;
    if (f.t === "gk.challenge" && typeof f.challenge === "string") {
      clearTimeout(this.challengeTimer);
      this.challengeTimer = undefined;
      const signed = await this.sign({ t: "gk.hello", challenge: f.challenge });
      if (this.ws === ws) ws.send(JSON.stringify({ t: "gk.hello", ...signed }));
    } else if (f.t === "gk.hello.ok") {
      this.delay = 500;
      this.setStatus("connected");
      // hello.ok counts as a check: the next one is a few minutes away.
      this.lastPing = Date.now();
      this.schedulePing();
      // The pending list is the whole truth after a (re)connect: cards it lacks have ended.
      const pending: GatekeeperCard[] = Array.isArray(f.pending) ? f.pending.filter(isCard) : [];
      const keep = new Set(pending.map((c) => c.id));
      for (const id of [...this.cards.keys()]) {
        if (!keep.has(id)) { this.cards.delete(id); this.d.onDone(GK_PREFIX + id, "gone"); }
      }
      for (const c of pending) this.take(c);
    } else if (f.t === "gk.request") {
      if (isCard(f)) this.take(f);
    } else if (f.t === "gk.done") {
      if (typeof f.id === "string" && this.cards.delete(f.id)) this.d.onDone(GK_PREFIX + f.id, String(f.status ?? ""));
    } else if (f.t === "gk.answer.ok") {
      this.answered = null;
    } else if (f.t === "gk.error") {
      const msg = String(f.error ?? "error");
      // An answer Gatekeeper refused (stale card, clock): put the card back so it can be retried.
      const refused = this.answered;
      this.answered = null;
      if (refused && this.cards.has(refused)) {
        this.d.onPrompt(cardToPrompt(this.cards.get(refused)!));
        return;
      }
      // A revoked or unknown device can't recover by retrying: say so on the phone.
      if (/device|revoked|unknown|signature/i.test(msg) && this.status !== "connected") {
        this.alive = false;
        this.closeSocket();
        this.setStatus(`error: ${msg}`);
      }
    }
  }

  private take(c: GatekeeperCard): void {
    if (this.cards.has(c.id)) return;
    this.cards.set(c.id, c);
    this.d.onPrompt(cardToPrompt(c));
  }

  /** Is this app prompt id one of Gatekeeper's live cards? Only then may an answer go here. */
  owns(promptId: string): boolean {
    return promptId.startsWith(GK_PREFIX) && this.cards.has(promptId.slice(GK_PREFIX.length));
  }

  /** Re-raise a card whose answer couldn't be sent, so the wearer can try again. */
  promptFor(promptId: string): Prompt | null {
    const c = this.cards.get(promptId.slice(GK_PREFIX.length));
    return promptId.startsWith(GK_PREFIX) && c ? cardToPrompt(c) : null;
  }

  /**
   * The wearer tapped Allow, Deny or "Allow root for …" (`window`) on a Gatekeeper card. Allow
   * uses the length Gatekeeper offered. Resolves false when the answer could not be sent
   * (offline, card gone). Never throws.
   */
  async answer(promptId: string, decision: GatekeeperDecision): Promise<boolean> {
    if (!this.owns(promptId)) return false;
    const id = promptId.slice(GK_PREFIX.length);
    const c = this.cards.get(id)!;
    const ws = this.ws;
    if (!ws || ws.readyState !== 1 || this.status !== "connected") return false;
    try {
      const signed = await this.sign({ t: "gk.answer", v: 1, request_id: id, decision, duration: c.duration,
        summary_hash: c.summary_hash });
      if (this.ws !== ws || ws.readyState !== 1) return false;
      ws.send(JSON.stringify({ t: "gk.answer", ...signed }));
      this.answered = id;
      return true;
    } catch {
      return false;
    }
  }
}
