/**
 * Dictation clips as 16 kHz mono 16-bit WAV.
 *
 * The browser records WebM/Opus, but the local Whisper tier reads WAV without ffmpeg,
 * so each clip is decoded by the webview and re-encoded here. Pure functions do the
 * arithmetic (downmix, linear resample, WAV header); the only platform call is
 * AudioContext.decodeAudioData, which is injectable for tests. A clip that cannot be
 * decoded throws, and the caller reports that; no audio is sent in another format.
 */

export const WAV_SAMPLE_RATE = 16_000;

export interface DecodedClip {
  /** One Float32Array per channel. */
  channels: Float32Array[];
  sampleRate: number;
}

export type ClipDecoder = (blob: Blob) => Promise<DecodedClip>;

/** Average the channels into one mono track. */
export function downmixToMono(channels: Float32Array[]): Float32Array {
  const first = channels[0];
  if (!first) return new Float32Array(0);
  if (channels.length === 1) return first;
  const out = new Float32Array(first.length);
  for (const ch of channels) {
    const n = Math.min(out.length, ch.length);
    for (let i = 0; i < n; i += 1) out[i] = (out[i] ?? 0) + (ch[i] ?? 0);
  }
  for (let i = 0; i < out.length; i += 1) out[i] = (out[i] ?? 0) / channels.length;
  return out;
}

/** Linear-interpolation resample. Returns the input unchanged when the rate matches. */
export function resampleLinear(
  samples: Float32Array,
  from: number,
  to: number,
): Float32Array {
  if (from === to || samples.length === 0) return samples;
  if (!(from > 0) || !(to > 0)) throw new Error("sample rates must be positive");
  const outLen = Math.max(1, Math.round((samples.length * to) / from));
  const out = new Float32Array(outLen);
  const ratio = (samples.length - 1) / Math.max(1, outLen - 1);
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio;
    const lo = Math.floor(pos);
    const hi = Math.min(samples.length - 1, lo + 1);
    const frac = pos - lo;
    out[i] = (samples[lo] ?? 0) * (1 - frac) + (samples[hi] ?? 0) * frac;
  }
  return out;
}

/** A 16-bit PCM mono WAV file for the given samples (clamped to [-1, 1]). */
export function encodeWav16(samples: Float32Array, sampleRate: number): Uint8Array {
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const writeText = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeText(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeText(8, "WAVE");
  writeText(12, "fmt ");
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeText(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(44 + i * 2, s < 0 ? Math.round(s * 32768) : Math.round(s * 32767), true);
  }
  return new Uint8Array(buffer);
}

/** Mono 16 kHz samples for a decoded clip. */
export function toWhisperSamples(clip: DecodedClip): Float32Array {
  return resampleLinear(downmixToMono(clip.channels), clip.sampleRate, WAV_SAMPLE_RATE);
}

/** The default decoder: the webview's own AudioContext. Throws when it is missing. */
export const decodeWithAudioContext: ClipDecoder = async (blob) => {
  type Ctor = new () => {
    decodeAudioData(data: ArrayBuffer): Promise<{
      numberOfChannels: number;
      sampleRate: number;
      getChannelData(ch: number): Float32Array;
      length: number;
    }>;
    close?: () => Promise<void>;
  };
  const g = globalThis as { AudioContext?: Ctor; webkitAudioContext?: Ctor };
  const Ctx = g.AudioContext ?? g.webkitAudioContext;
  if (!Ctx) throw new Error("this webview cannot decode audio");
  const ctx = new Ctx();
  try {
    const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
    const channels: Float32Array[] = [];
    for (let c = 0; c < decoded.numberOfChannels; c += 1) {
      channels.push(decoded.getChannelData(c));
    }
    return { channels, sampleRate: decoded.sampleRate };
  } finally {
    await ctx.close?.().catch(() => undefined);
  }
};

/**
 * Re-encodes a recorded clip as WAV for upload. A clip already typed as WAV is
 * returned unchanged. Decoder failures propagate to the caller.
 */
export async function clipToWav(
  blob: Blob,
  decode: ClipDecoder = decodeWithAudioContext,
): Promise<Blob> {
  if (blob.type.split(";")[0]?.trim().toLowerCase() === "audio/wav") return blob;
  const clip = await decode(blob);
  if (clip.channels.every((ch) => ch.length === 0)) {
    throw new Error("the recording contains no audio samples");
  }
  const bytes = encodeWav16(toWhisperSamples(clip), WAV_SAMPLE_RATE);
  return new Blob([bytes.buffer as ArrayBuffer], { type: "audio/wav" });
}
