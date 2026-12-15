import { describe, it, expect, vi } from "vitest";
import { createCapture, PCM_CHUNK_BYTES } from "../src/audio/capture";
import { audioStart, audioStop } from "../src/protocol";

function fakeBridge() {
  return {
    audioControl: vi.fn(async (_on: boolean) => {}),
  } as any;
}

function fakeClient() {
  return {
    send: vi.fn(),
    sendBinary: vi.fn(),
  } as any;
}

describe("createCapture", () => {
  it("start sends audioStart then enables mic", async () => {
    const bridge = fakeBridge();
    const client = fakeClient();
    const capture = createCapture(bridge, client);

    await capture.start();

    expect(client.send).toHaveBeenCalledWith(audioStart());
    expect(bridge.audioControl).toHaveBeenCalledWith(true);
    // audioStart must be called before audioControl
    const sendOrder = client.send.mock.invocationCallOrder[0];
    const controlOrder = bridge.audioControl.mock.invocationCallOrder[0];
    expect(sendOrder).toBeLessThan(controlOrder);
  });

  it("stop disables mic then sends audioStop", async () => {
    const bridge = fakeBridge();
    const client = fakeClient();
    const capture = createCapture(bridge, client);

    await capture.start();
    client.send.mockClear();
    bridge.audioControl.mockClear();

    await capture.stop();

    expect(bridge.audioControl).toHaveBeenCalledWith(false);
    expect(client.send).toHaveBeenCalledWith(audioStop());
    // audioControl(false) must be called before audioStop send
    const controlOrder = bridge.audioControl.mock.invocationCallOrder[0];
    const sendOrder = client.send.mock.invocationCallOrder[0];
    expect(controlOrder).toBeLessThan(sendOrder);
  });

  it("handleEvent buffers PCM and stop sends it before audio.stop", async () => {
    const bridge = fakeBridge();
    const client = fakeClient();
    const capture = createCapture(bridge, client);

    await capture.start();

    capture.handleEvent({ audioEvent: { audioPcm: new Uint8Array([1, 2, 3, 4]) } });
    capture.handleEvent({ audioEvent: { audioPcm: new Uint8Array([5, 6]) } });
    expect(client.sendBinary).not.toHaveBeenCalled();

    client.send.mockClear();
    await capture.stop();
    expect(client.sendBinary).toHaveBeenCalledTimes(1);
    expect(Array.from(client.sendBinary.mock.calls[0][0])).toEqual([1, 2, 3, 4, 5, 6]);
    expect(client.sendBinary.mock.invocationCallOrder[0]).toBeLessThan(client.send.mock.invocationCallOrder[0]);
    expect(client.send).toHaveBeenCalledWith(audioStop());
  });

  it("many small frames go out as full chunks, byte for byte", async () => {
    const bridge = fakeBridge();
    const client = fakeClient();
    const capture = createCapture(bridge, client);
    await capture.start();

    // 100 frames of 320 bytes (10 ms each) = 32000 bytes = 4 full chunks.
    const sent: number[] = [];
    for (let i = 0; i < 100; i++) {
      const frame = new Uint8Array(320).map((_, j) => (i * 320 + j) & 0xff);
      sent.push(...frame);
      capture.handleEvent({ audioEvent: { audioPcm: frame } });
    }
    expect(client.sendBinary).toHaveBeenCalledTimes(32000 / PCM_CHUNK_BYTES);
    await capture.stop();
    expect(client.sendBinary).toHaveBeenCalledTimes(32000 / PCM_CHUNK_BYTES);
    const got = client.sendBinary.mock.calls.flatMap((c: any[]) => Array.from(c[0] as Uint8Array));
    expect(got).toEqual(sent);
  });

  it("a new recording does not carry over audio from the last one", async () => {
    const bridge = fakeBridge();
    const client = fakeClient();
    const capture = createCapture(bridge, client);
    await capture.start();
    capture.handleEvent({ audioEvent: { audioPcm: new Uint8Array([9, 9]) } });
    await capture.stop();
    client.sendBinary.mockClear();
    await capture.start();
    capture.handleEvent({ audioEvent: { audioPcm: new Uint8Array([7]) } });
    await capture.stop();
    expect(client.sendBinary).toHaveBeenCalledTimes(1);
    expect(Array.from(client.sendBinary.mock.calls[0][0])).toEqual([7]);
  });

  it("handleEvent ignores events when not recording", () => {
    const bridge = fakeBridge();
    const client = fakeClient();
    const capture = createCapture(bridge, client);

    const pcm = new Uint8Array([1, 2, 3]);
    capture.handleEvent({ audioEvent: { audioPcm: pcm } });

    expect(client.sendBinary).not.toHaveBeenCalled();
    expect(client.send).not.toHaveBeenCalled();
  });

  it("handleEvent ignores empty PCM buffers", async () => {
    const bridge = fakeBridge();
    const client = fakeClient();
    const capture = createCapture(bridge, client);

    await capture.start();
    capture.handleEvent({ audioEvent: { audioPcm: new Uint8Array(0) } });

    expect(client.sendBinary).not.toHaveBeenCalled();
  });

  it("start is idempotent (does not enable mic twice)", async () => {
    const bridge = fakeBridge();
    const client = fakeClient();
    const capture = createCapture(bridge, client);

    await capture.start();
    await capture.start();

    expect(bridge.audioControl).toHaveBeenCalledTimes(1);
    expect(client.send).toHaveBeenCalledTimes(1);
  });

  it("stop is idempotent (does not disable mic twice)", async () => {
    const bridge = fakeBridge();
    const client = fakeClient();
    const capture = createCapture(bridge, client);

    await capture.start();
    bridge.audioControl.mockClear();
    client.send.mockClear();

    await capture.stop();
    await capture.stop();

    expect(bridge.audioControl).toHaveBeenCalledTimes(1);
    expect(client.send).toHaveBeenCalledTimes(1);
  });

  it("recording flag reflects current state", async () => {
    const bridge = fakeBridge();
    const client = fakeClient();
    const capture = createCapture(bridge, client);

    expect(capture.recording).toBe(false);
    await capture.start();
    expect(capture.recording).toBe(true);
    await capture.stop();
    expect(capture.recording).toBe(false);
  });
});
