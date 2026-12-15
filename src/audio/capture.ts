import type { EvenAppBridge } from "@evenrealities/even_hub_sdk";
import type { BridgeClient } from "../net/ws-client";
import { audioStart, audioStop } from "../protocol";

/**
 * Mic audio goes to the bridge in chunks of about this many bytes (8000 ≈ 250 ms of
 * 16 kHz mono 16-bit PCM). The phone hands the app many small frames a second; sending each
 * one as its own frame cost a packet apiece (and Tailscale's encryption of each). The bridge
 * only transcribes after audio.stop, so batching adds no delay: what is left goes out on stop.
 */
export const PCM_CHUNK_BYTES = 8000;

export interface AudioCapture {
  /** true when the mic is on */
  readonly recording: boolean;
  /** Start capture: send audio.start frame then audioControl(true) */
  start(): Promise<void>;
  /** Stop capture: audioControl(false), send what is buffered, then the audio.stop frame */
  stop(): Promise<void>;
  /** Call on every onEvenHubEvent — buffers PCM if recording, sending it in chunks */
  handleEvent(event: any): void;
}

export function createCapture(bridge: EvenAppBridge, client: BridgeClient): AudioCapture {
  let recording = false;
  let buf = new Uint8Array(PCM_CHUNK_BYTES);
  let used = 0;

  const flush = (): void => {
    if (used === 0) return;
    client.sendBinary(buf.slice(0, used));
    used = 0;
  };

  const add = (pcm: Uint8Array): void => {
    let off = 0;
    while (off < pcm.length) {
      const n = Math.min(pcm.length - off, PCM_CHUNK_BYTES - used);
      buf.set(pcm.subarray(off, off + n), used);
      used += n;
      off += n;
      if (used === PCM_CHUNK_BYTES) flush();
    }
  };

  return {
    get recording() { return recording; },
    async start() {
      if (recording) return;
      recording = true;
      used = 0;
      client.send(audioStart());
      await bridge.audioControl(true);
    },
    async stop() {
      if (!recording) return;
      recording = false;
      await bridge.audioControl(false);
      flush();
      client.send(audioStop());
    },
    handleEvent(event: any) {
      if (!recording) return;
      const pcm = event?.audioEvent?.audioPcm;
      if (pcm instanceof Uint8Array && pcm.length > 0) add(pcm);
    },
  };
}
