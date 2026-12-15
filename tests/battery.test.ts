// Battery: an idle connection should wake the phone (and Tailscale) rarely, a server that stays
// down is retried rarely, and both still come back at once when the wearer or the network acts.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  BridgeClient, LEGACY_SILENCE_MS, RETRY_MAX_MS, silenceLimitMs,
} from "../src/net/ws-client";
import {
  GK_CHALLENGE_WAIT_MS, GK_NUDGE_GAP_MS, GK_PING_MS, GK_PONG_WAIT_MS, GK_RETRY_MAX_MS, GatekeeperClient, STORE_KEYS,
  type KeyStore,
} from "../src/net/gatekeeper";
import type { ConnectionProfile } from "../src/storage/persist";

const profile: ConnectionProfile = { url: "wss://node.tailnet.ts.net:8443", token: "tok", updatedAt: 1 };

class FakeWS {
  static opened: FakeWS[] = [];
  onopen?: () => void;
  onmessage?: (e: { data: unknown }) => void;
  onclose?: (event?: { code?: number; reason?: string }) => void;
  onerror?: () => void;
  sent: unknown[] = [];
  readyState = 0;
  constructor(public url: string) { FakeWS.opened.push(this); }
  send(d: unknown) { this.sent.push(d); }
  close(code?: number, reason?: string) { this.readyState = 3; this.onclose?.({ code, reason }); }
  open() { this.readyState = 1; this.onopen?.(); }
  recv(frame: unknown) { this.onmessage?.({ data: JSON.stringify(frame) }); }
  frames(): any[] { return this.sent.filter((s) => typeof s === "string").map((s) => JSON.parse(s as string)); }
}

const last = () => FakeWS.opened[FakeWS.opened.length - 1];
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

beforeEach(() => {
  FakeWS.opened = [];
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
});
afterEach(() => { vi.useRealTimers(); });

describe("bridge connection", () => {
  it("keeps a quiet socket for two of the bridge's check-ins when hello.ok says how often", async () => {
    const c = new BridgeClient({ WS: FakeWS as any, onMessage: () => {} });
    c.connect(profile);
    const ws = last();
    ws.open();
    ws.recv({ t: "hello.ok", caps: {}, active: null, heartbeat: 240 });
    await flush();
    await vi.advanceTimersByTimeAsync(240_000);
    ws.recv({ t: "ping" });
    await flush();
    await vi.advanceTimersByTimeAsync(400_000);
    expect(ws.readyState).toBe(1);
    expect(FakeWS.opened).toHaveLength(1);
    // Two check-ins missed and the margin: the socket is dropped and a new one opened.
    await vi.advanceTimersByTimeAsync(silenceLimitMs(240) - 400_000);
    expect(ws.readyState).toBe(3);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeWS.opened).toHaveLength(2);
    c.disconnect();
  });

  it("an older bridge (no heartbeat) still gets the 45 s limit", () => {
    expect(silenceLimitMs(undefined)).toBe(LEGACY_SILENCE_MS);
    expect(silenceLimitMs(20)).toBe(55_000);
    expect(silenceLimitMs(-1)).toBe(LEGACY_SILENCE_MS);
    expect(silenceLimitMs(1e9)).toBe(20 * 60_000);
  });

  it("uses one timer, not one that fires every few seconds", async () => {
    const c = new BridgeClient({ WS: FakeWS as any, onMessage: () => {} });
    c.connect(profile);
    last().open();
    last().recv({ t: "hello.ok", caps: {}, active: null, heartbeat: 240 });
    await flush();
    expect(vi.getTimerCount()).toBe(1);
    c.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries a bridge that stays down every few minutes at most, not every 8 s", async () => {
    const c = new BridgeClient({ WS: FakeWS as any, onMessage: () => {} });
    c.connect(profile);
    for (let i = 0; i < 30; i++) {
      last().close(1006, "");
      await vi.advanceTimersByTimeAsync(RETRY_MAX_MS);
    }
    // 0.5 s doubling to 5 min: the first hour takes a dozen tries or so, not 450.
    expect(FakeWS.opened.length).toBeLessThanOrEqual(31);
    const before = FakeWS.opened.length;
    last().close(1006, "");
    await vi.advanceTimersByTimeAsync(RETRY_MAX_MS - 1);
    expect(FakeWS.opened).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeWS.opened).toHaveLength(before + 1);
    c.disconnect();
  });

  it("an open socket that never gets hello.ok doesn't reset the wait to 0.5 s", async () => {
    const c = new BridgeClient({ WS: FakeWS as any, onMessage: () => {} });
    c.connect(profile);
    for (let i = 0; i < 6; i++) {
      last().open();
      last().close(1011, "");
      await vi.advanceTimersByTimeAsync(60_000);
    }
    const before = FakeWS.opened.length;
    last().open();
    last().close(1011, "");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(FakeWS.opened).toHaveLength(before);
    c.disconnect();
  });

  it("hello.ok resets the wait, so a drop after a good connection reconnects quickly", async () => {
    const c = new BridgeClient({ WS: FakeWS as any, onMessage: () => {} });
    c.connect(profile);
    for (let i = 0; i < 6; i++) {
      last().close(1006, "");
      await vi.advanceTimersByTimeAsync(60_000);
    }
    last().open();
    last().recv({ t: "hello.ok", caps: {}, active: null });
    await flush();
    const before = FakeWS.opened.length;
    last().close(1006, "");
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeWS.opened).toHaveLength(before + 1);
    c.disconnect();
  });

  it("wake() while waiting to retry reconnects now", async () => {
    const c = new BridgeClient({ WS: FakeWS as any, onMessage: () => {} });
    c.connect(profile);
    for (let i = 0; i < 12; i++) {
      last().close(1006, "");
      await vi.advanceTimersByTimeAsync(RETRY_MAX_MS);
    }
    last().close(1006, "");
    const before = FakeWS.opened.length;
    c.wake();
    expect(FakeWS.opened).toHaveLength(before + 1);
    c.disconnect();
  });

  it("wake() leaves a healthy socket alone and drops one that is overdue", async () => {
    const c = new BridgeClient({ WS: FakeWS as any, onMessage: () => {} });
    c.connect(profile);
    const ws = last();
    ws.open();
    ws.recv({ t: "hello.ok", caps: {}, active: null, heartbeat: 240 });
    await flush();
    await vi.advanceTimersByTimeAsync(200_000);
    c.wake();
    expect(ws.readyState).toBe(1);
    expect(ws.sent).toHaveLength(1); // the hello: a wake costs no traffic
    await vi.advanceTimersByTimeAsync(60_000); // 260 s quiet: past one check-in and the margin
    c.wake();
    expect(ws.readyState).toBe(3);
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeWS.opened).toHaveLength(2);
    c.disconnect();
  });

  it("wake() does nothing when not configured or disconnected", () => {
    const c = new BridgeClient({ WS: FakeWS as any, onMessage: () => {} });
    c.wake();
    c.connect(profile);
    c.disconnect();
    c.wake();
    expect(FakeWS.opened).toHaveLength(1);
  });
});

// ── Gatekeeper ───────────────────────────────────────────────────────────────────────────

function memStore(): KeyStore {
  const data: Record<string, string> = { [STORE_KEYS.url]: "https://gk.example.ts.net:8446", [STORE_KEYS.device]: "dev1" };
  return { get: async (k) => data[k] ?? null, set: async (k, v) => { data[k] = v; } };
}

async function connectedGatekeeper() {
  const statuses: string[] = [];
  // A stand-in signer: these tests are about timing, not signatures.
  const subtle = {
    importKey: async () => ({}), exportKey: async () => ({}),
    generateKey: async () => ({ privateKey: {}, publicKey: {} }),
    sign: async () => new Uint8Array([1, 2, 3]).buffer,
  } as unknown as SubtleCrypto;
  const gk = new GatekeeperClient({
    store: memStore(), WS: FakeWS as any, subtle,
    onPrompt: () => {}, onDone: () => {}, onStatus: (s) => statuses.push(s),
  });
  await gk.connect();
  const ws = last();
  ws.open();
  ws.recv({ t: "gk.challenge", challenge: "c" });
  await flush();
  ws.recv({ t: "gk.hello.ok", pending: [] });
  await flush();
  return { gk, ws, statuses };
}

const pings = (ws: FakeWS) => ws.frames().filter((f) => f.t === "gk.ping").length;

describe("Gatekeeper connection", () => {
  it("an idle connection pings every few minutes, not every 15 s", async () => {
    const { gk, ws } = await connectedGatekeeper();
    await vi.advanceTimersByTimeAsync(GK_PING_MS - 1);
    expect(pings(ws)).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(pings(ws)).toBe(1);
    ws.recv({ t: "gk.pong" });
    await vi.advanceTimersByTimeAsync(GK_PING_MS * 3);
    expect(pings(ws)).toBe(2); // the second got no pong: the socket was dropped
    gk.disconnect();
  });

  it("nudge() pings with the bridge's check-in, once every few minutes at most", async () => {
    const { gk, ws } = await connectedGatekeeper();
    gk.nudge();
    expect(pings(ws)).toBe(0); // hello.ok just now counts as a check
    await vi.advanceTimersByTimeAsync(GK_NUDGE_GAP_MS);
    gk.nudge();
    gk.nudge();
    expect(pings(ws)).toBe(1);
    ws.recv({ t: "gk.pong" });
    // The fallback timer moved with that ping: no extra ping at the old time.
    await vi.advanceTimersByTimeAsync(GK_PING_MS - GK_NUDGE_GAP_MS + 1_000);
    expect(pings(ws)).toBe(1);
    gk.disconnect();
  });

  it("a ping with no answer drops the socket and reconnects", async () => {
    const { gk, ws } = await connectedGatekeeper();
    await vi.advanceTimersByTimeAsync(GK_PING_MS);
    expect(ws.readyState).toBe(1);
    await vi.advanceTimersByTimeAsync(GK_PONG_WAIT_MS);
    expect(ws.readyState).toBe(3);
    expect(gk.getStatus()).toBe("offline");
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeWS.opened).toHaveLength(2);
    gk.disconnect();
  });

  it("an address that isn't Gatekeeper (no challenge) says so and is retried rarely", async () => {
    const statuses: string[] = [];
    const gk = new GatekeeperClient({
      store: memStore(), WS: FakeWS as any, onPrompt: () => {}, onDone: () => {}, onStatus: (s) => statuses.push(s),
    });
    await gk.connect();
    last().open();
    await vi.advanceTimersByTimeAsync(GK_CHALLENGE_WAIT_MS);
    expect(last().readyState).toBe(3);
    expect(gk.getStatus()).toMatch(/^error: no Gatekeeper answered/);
    await vi.advanceTimersByTimeAsync(GK_RETRY_MAX_MS - 1);
    expect(FakeWS.opened).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeWS.opened).toHaveLength(2);
    gk.disconnect();
  });

  it("a Gatekeeper that stays down is retried every few minutes at most", async () => {
    const gk = new GatekeeperClient({ store: memStore(), WS: FakeWS as any, onPrompt: () => {}, onDone: () => {} });
    await gk.connect();
    for (let i = 0; i < 30; i++) {
      last().close();
      await vi.advanceTimersByTimeAsync(GK_RETRY_MAX_MS);
    }
    const before = FakeWS.opened.length;
    last().close();
    await vi.advanceTimersByTimeAsync(GK_RETRY_MAX_MS - 1);
    expect(FakeWS.opened).toHaveLength(before);
    gk.wake(); // back to the app: try now
    expect(FakeWS.opened).toHaveLength(before + 1);
    gk.disconnect();
  });

  it("wake() on a connected, quiet socket checks it with one ping", async () => {
    const { gk, ws } = await connectedGatekeeper();
    gk.wake();
    expect(pings(ws)).toBe(0);
    await vi.advanceTimersByTimeAsync(31_000);
    gk.wake();
    expect(pings(ws)).toBe(1);
    gk.disconnect();
  });

  it("disconnect() leaves no timers behind", async () => {
    const { gk } = await connectedGatekeeper();
    gk.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });
});
