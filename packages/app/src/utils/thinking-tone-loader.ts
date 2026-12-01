import { Buffer } from "buffer";
import type { AudioPlaybackSource } from "@/audio/audio-engine-types";

export const THINKING_TONE_PCM_MIME_TYPE = "audio/pcm;rate=16000;bits=16";
export const THINKING_TONE_DURATION_MS = 2980.0;
export const THINKING_TONE_PCM_BYTE_LENGTH = 95360;

let cachedPcmPromise: Promise<Uint8Array> | null = null;

export function loadThinkingTonePcm(): Promise<Uint8Array> {
  if (!cachedPcmPromise) {
    cachedPcmPromise = import("./thinking-tone.native-pcm")
      .then((mod) => Uint8Array.from(Buffer.from(mod.THINKING_TONE_NATIVE_PCM_BASE64, "base64")))
      .catch((error: unknown) => {
        cachedPcmPromise = null;
        throw error;
      });
  }
  return cachedPcmPromise;
}

export function createThinkingTonePlaybackSource(): AudioPlaybackSource {
  return {
    type: THINKING_TONE_PCM_MIME_TYPE,
    size: THINKING_TONE_PCM_BYTE_LENGTH,
    async arrayBuffer(): Promise<ArrayBuffer> {
      const pcm = await loadThinkingTonePcm();
      const copy = new Uint8Array(pcm.byteLength);
      copy.set(pcm);
      return copy.buffer;
    },
  };
}
