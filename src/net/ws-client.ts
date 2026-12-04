import { hello, parseServer, type ServerMsg } from "../protocol";
import type { ConnectionProfile } from "../storage/persist";

interface Deps {
  WS?: typeof WebSocket;
  onMessage: (m: ServerMsg) => void;
  onStatus?: (s: string) => void;
}

export class BridgeClient {
  private readonly d: Deps;
  private ws?: WebSocket;
  private profile?: ConnectionProfile;
  private delay = 500;
  private alive = false;
  private watchdog?: ReturnType<typeof setInterval>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private lastRecv = 0;
  private socketErrored = false;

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
    this.delay = 500;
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
    this.delay = 500;
    this.open();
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
    (ws as any).onopen = () => {
      if (this.ws !== ws) return;
      this.delay = 500;
      this.d.onStatus?.("connected");
      (ws as any).send(hello(token, "g2"));
      this.lastRecv = Date.now();
      this.watchdog = setInterval(() => {
        // A half-open socket (phone changed networks) can take minutes to report its
        // close, so don't wait for it: drop it and reconnect now.
        if (Date.now() - this.lastRecv >= 45_000) this.lost(ws);
      }, 15_000);
    };
    (ws as any).onmessage = (e: { data: unknown }) => {
      if (this.ws !== ws) return;
      this.lastRecv = Date.now();
      void decodeWebSocketData(e.data)
        .then((raw) => { this.d.onMessage(parseServer(raw)); })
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
    this.delay = Math.min(this.delay * 2, 8000);
  }

  private clearTimers(): void {
    clearInterval(this.watchdog);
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
