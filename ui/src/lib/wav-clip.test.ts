import { describe, expect, it } from "vitest";
import {
  WAV_SAMPLE_RATE,
  clipToWav,
  downmixToMono,
  encodeWav16,
  resampleLinear,
  toWhisperSamples,
} from "./wav-clip";

function readAscii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.slice(start, start + length));
}

describe("downmixToMono", () => {
  it("averages channels and keeps a mono track as it is", () => {
    const left = new Float32Array([1, 0.5]);
    const right = new Float32Array([0, 0.5]);
    expect(Array.from(downmixToMono([left, right]))).toEqual([0.5, 0.5]);
    expect(downmixToMono([left])).toBe(left);
    expect(downmixToMono([])).toHaveLength(0);
  });
});

describe("resampleLinear", () => {
  it("returns the input unchanged when the rate already matches", () => {
    const x = new Float32Array([0.1, 0.2]);
    expect(resampleLinear(x, 16000, 16000)).toBe(x);
  });

  it("doubles the length when going from 8 kHz to 16 kHz and keeps the endpoints", () => {
    const x = new Float32Array([0, 1, 0, -1]);
    const y = resampleLinear(x, 8000, 16000);
    expect(y).toHaveLength(8);
    expect(y[0]).toBeCloseTo(0);
    expect(y[y.length - 1]).toBeCloseTo(-1);
  });

  it("rejects a non-positive rate", () => {
    expect(() => resampleLinear(new Float32Array([1]), 0, 16000)).toThrow();
  });
});

describe("encodeWav16", () => {
  it("writes a 44-byte RIFF header for 16-bit mono PCM at the given rate", () => {
    const bytes = encodeWav16(new Float32Array([0, 1, -1]), 16000);
    expect(bytes).toHaveLength(44 + 6);
    expect(readAscii(bytes, 0, 4)).toBe("RIFF");
    expect(readAscii(bytes, 8, 4)).toBe("WAVE");
    expect(readAscii(bytes, 36, 4)).toBe("data");
    const view = new DataView(bytes.buffer);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(6);
    expect(view.getInt16(44, true)).toBe(0);
    expect(view.getInt16(46, true)).toBe(32767);
    expect(view.getInt16(48, true)).toBe(-32768);
  });

  it("clamps samples outside [-1, 1]", () => {
    const bytes = encodeWav16(new Float32Array([3, -3]), 16000);
    const view = new DataView(bytes.buffer);
    expect(view.getInt16(44, true)).toBe(32767);
    expect(view.getInt16(46, true)).toBe(-32768);
  });
});

describe("toWhisperSamples", () => {
  it("resamples a stereo 48 kHz clip to mono 16 kHz", () => {
    const frames = 48000;
    const ch = new Float32Array(frames).fill(0.25);
    const out = toWhisperSamples({ channels: [ch, ch], sampleRate: 48000 });
    expect(out).toHaveLength(WAV_SAMPLE_RATE);
    expect(out[100]).toBeCloseTo(0.25);
  });
});

describe("clipToWav", () => {
  it("returns a WAV clip unchanged without decoding it", async () => {
    const wav = new Blob(["RIFF"], { type: "audio/wav" });
    const out = await clipToWav(wav, async () => {
      throw new Error("must not decode");
    });
    expect(out).toBe(wav);
  });

  it("decodes a recorded clip and returns 16 kHz WAV", async () => {
    const webm = new Blob(["webm"], { type: "audio/webm;codecs=opus" });
    const out = await clipToWav(webm, async () => ({
      channels: [new Float32Array(4800).fill(0.5)],
      sampleRate: 48000,
    }));
    expect(out.type).toBe("audio/wav");
    const bytes = new Uint8Array(await out.arrayBuffer());
    expect(readAscii(bytes, 0, 4)).toBe("RIFF");
    expect(new DataView(bytes.buffer).getUint32(24, true)).toBe(16000);
  });

  it("reports a clip with no samples instead of sending it", async () => {
    await expect(
      clipToWav(new Blob(["x"], { type: "audio/webm" }), async () => ({
        channels: [new Float32Array(0)],
        sampleRate: 48000,
      })),
    ).rejects.toThrow("no audio samples");
  });
});
