import { hello, parseServer, type ServerMsg } from "../protocol";
import type { ConnectionProfile } from "../storage/persist";

interface Deps {
  WS?: typeof WebSocket;
  onMessage: (m: ServerMsg) => void;
  onStatus?: (s: string) => void;
}

/**
 * How long the socket may stay silent before it is treated as dead, when the bridge doesn't
 * say how often it checks in (older bridges send a ping every 20 s).
 */
export const LEGACY_SILENCE_MS = 45_000;
/** Reconnect waits double from RETRY_FIRST_MS up to RETRY_MAX_MS. */
export const RETRY_FIRST_MS = 500;
/**
 * The longest wait between reconnect attempts. Each attempt over Tailscale is a full TLS
 * handshake that wakes the phone's radio, so a bridge that stays down (server off, phone off
 * the tailnet) is retried every few minutes, not every few seconds. Coming back to the app,
 * the network changing, or the wearer's reconnect skip the wait.
 */
export const RETRY_MAX_MS = 5 * 60_000;

/**
 * How long a silent socket is kept, for a bridge that checks in every `heartbeatSeconds`
 * (`hello.ok` `heartbeat`): two missed check-ins and a margin. Bounded, so a bad value can't
 * keep a dead socket for hours or drop a live one every few seconds.
 */
export function silenceLimitMs(heartbeatSeconds: unknown): number {
  const s = Number(heartbeatSeconds);
  if (!Number.isFinite(s) || s <= 0) return LEGACY_SILENCE_MS;
  return Math.min(Math.max(s * 2_000 + 15_000, LEGACY_SILENCE_MS), 20 * 60_000);
}

export class BridgeClient {
  private readonly d: Deps;
  private ws?: WebSocket;
  private profile?: ConnectionProfile;
  private delay = RETRY_FIRST_MS;
  private alive = false;
  private watchdog?: ReturnType<typeof setTimeout>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private lastRecv = 0;
  private socketErrored = false;
  /** Silence after which the socket counts as dead (see silenceLimitMs). */
  private silenceMs = LEGACY_SILENCE_MS;
  /** How often the bridge said it checks in, in ms (0: it didn't say). */
  private heartbeatMs = 0;

  constructor(d: Deps) {
    this.d = d;
  }

  connect(profile: ConnectionProfile | null): void {
    if (!profile) {
      this.disconnect("not configured");
      return;
    }

    this.disconnect("reconnecting");
    this.profile = profile;
    this.alive = true;
    this.delay = RETRY_FIRST_MS;
    this.open();
  }

  disconnect(status = "disconnected"): void {
    this.alive = false;
    this.clearTimers();
    const ws = this.ws;
    this.ws = undefined;
    if (ws && (ws as any).readyState !== 3) (ws as any).close();
    this.d.onStatus?.(status);
  }

  /** The wearer asked to reconnect: skip the rest of the backoff wait. */
  retryNow(): void {
    if (!this.alive || this.ws || !this.profile) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.delay = RETRY_FIRST_MS;
    this.open();
  }

  /**
   * Something suggests the connection should be checked now: the app came back to the front,
   * or the phone's network changed. Waiting to reconnect: try now. Connected but overdue for
   * the bridge's check-in (a socket that died quietly): drop it and reconnect now. Otherwise
   * nothing, so this costs no traffic.
   */
  wake(): void {
    if (!this.alive || !this.profile) return;
    if (!this.ws) {
      this.retryNow();
      return;
    }
    const ws = this.ws as any;
    if (ws.readyState !== 1) return;
    const expected = this.heartbeatMs || LEGACY_SILENCE_MS / 2;
    if (Date.now() - this.lastRecv > expected + 15_000) {
      this.delay = RETRY_FIRST_MS;
      this.lost(ws);
    }
  }

  /** Whether a socket is open (it may still be waiting for hello.ok). */
  get connected(): boolean {
    return !!this.ws && (this.ws as any).readyState === 1;
  }

  send(raw: string): void {
    if (this.ws && (this.ws as any).readyState === 1) (this.ws as any).send(raw);
  }

  sendBinary(data: Uint8Array): void {
    if (this.ws && (this.ws as any).readyState === 1) (this.ws as any).send(data);
  }

  private open(): void {
    if (!this.profile) return;
    const WS = this.d.WS ?? WebSocket;
    const { url, token } = this.profile;
    this.d.onStatus?.(`connecting ${url}`);

    const ws = new WS(url);
    this.ws = ws as unknown as WebSocket;
    this.socketErrored = false;
    // Until this bridge says how often it checks in, assume an older one.
    this.silenceMs = LEGACY_SILENCE_MS;
    this.heartbeatMs = 0;
    (ws as any).onopen = () => {
      if (this.ws !== ws) return;
      this.d.onStatus?.("connected");
      (ws as any).send(hello(token, "g2"));
      this.lastRecv = Date.now();
      this.armWatchdog(ws);
    };
    (ws as any).onmessage = (e: { data: unknown }) => {
      if (this.ws !== ws) return;
      this.lastRecv = Date.now();
      void decodeWebSocketData(e.data)
        .then((raw) => {
          const m = parseServer(raw);
          if (this.ws === ws && m.t === "hello.ok") {
            // The bridge accepted us: a later drop starts its retries from the shortest wait.
            this.delay = RETRY_FIRST_MS;
            const hb = Number((m as { heartbeat?: unknown }).heartbeat);
            this.heartbeatMs = Number.isFinite(hb) && hb > 0 ? hb * 1000 : 0;
            this.silenceMs = silenceLimitMs(hb);
          }
          this.d.onMessage(m);
        })
        .catch((err) => { console.warn("[bridge] ignored malformed frame", err); });
    };
    (ws as any).onclose = (event?: { code?: number; reason?: string }) => this.lost(ws, event);
    (ws as any).onerror = () => {
      if (this.ws !== ws) return;
      this.socketErrored = true;
      this.d.onStatus?.("websocket error");
      (ws as any).close();
    };
  }

  /**
   * The socket `ws` is gone: reconnect with backoff. A socket that was already replaced
   * (a new connect(), or dropped by the watchdog) closes late, and must not touch the
   * current one's timers or start a second reconnect.
   */
  private lost(ws: WebSocket | unknown, event?: { code?: number; reason?: string }): void {
    if (this.ws !== ws) return;
    this.clearTimers();
    this.ws = undefined;
    const stale = ws as any;
    stale.onopen = stale.onmessage = stale.onclose = stale.onerror = null;
    if (stale.readyState !== 3) {
      try { stale.close(); } catch { /* already closing */ }
    }
    if (!this.alive) return;
    if (isAuthClose(event)) {
      this.alive = false;
      this.d.onStatus?.("error: bridge token rejected");
      return;
    }
    this.d.onStatus?.(this.socketErrored ? "websocket error; reconnecting" : "reconnecting");
    this.reconnectTimer = setTimeout(() => this.open(), this.delay);
    this.delay = Math.min(this.delay * 2, RETRY_MAX_MS);
  }

  /**
   * One timer for the whole silence limit, not a check every few seconds: a timer that fires
   * often keeps waking the phone for nothing. When it fires early (frames came in), it waits
   * out the rest. A half-open socket (phone changed networks) can take minutes to report its
   * close, so silence past the limit drops it and reconnects now.
   */
  private armWatchdog(ws: unknown): void {
    clearTimeout(this.watchdog);
    const left = Math.max(this.silenceMs - (Date.now() - this.lastRecv), 1_000);
    this.watchdog = setTimeout(() => {
      this.watchdog = undefined;
      if (this.ws !== ws) return;
      if (Date.now() - this.lastRecv >= this.silenceMs) this.lost(ws);
      else this.armWatchdog(ws);
    }, left);
  }

  private clearTimers(): void {
    clearTimeout(this.watchdog);
    clearTimeout(this.reconnectTimer);
    this.watchdog = undefined;
    this.reconnectTimer = undefined;
  }
}

function isAuthClose(event?: { code?: number; reason?: string }): boolean {
  const reason = event?.reason?.toLowerCase() ?? "";
  return event?.code === 1008 && (
    reason.includes("unauthorized")
    || reason.includes("bad hello")
    || reason.includes("token")
  );
}

export async function decodeWebSocketData(data: unknown): Promise<string> {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(data);
  }
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    return data.text();
  }
  return String(data);
}
