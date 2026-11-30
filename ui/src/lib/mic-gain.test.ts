import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MIC_GAIN_KEY,
  clampMicGain,
  openMicGain,
  readMicGainPref,
  writeMicGainPref,
  type AudioContextLike,
  type MicGainDeps,
} from "./mic-gain";

class FakeTrack {
  stopped = 0;
  stop() {
    this.stopped += 1;
  }
}

function fakeStream() {
  const tracks = [new FakeTrack()];
  return { tracks, getTracks: () => tracks } as unknown as MediaStream & {
    tracks: FakeTrack[];
  };
}

function fakeContext(samples: number[]) {
  const gainNode = { gain: { value: 1 }, connect: vi.fn() };
  const analyser = {
    fftSize: 0,
    getFloatTimeDomainData(buffer: Float32Array) {
      for (let i = 0; i < buffer.length; i += 1)
        buffer[i] = samples[i % samples.length] ?? 0;
    },
    connect: vi.fn(),
  };
  const source = { connect: vi.fn() };
  const close = vi.fn(async () => undefined);
  const ctx: AudioContextLike = {
    createMediaStreamSource: vi.fn(() => source),
    createGain: vi.fn(() => gainNode),
    createAnalyser: vi.fn(() => analyser),
    close,
  };
  return { ctx, gainNode, analyser, source, close };
}

beforeEach(() => {
  localStorage.clear();
});

describe("clampMicGain", () => {
  it("keeps values inside 0 to 2", () => {
    expect(clampMicGain(-1)).toBe(0);
    expect(clampMicGain(0.5)).toBe(0.5);
    expect(clampMicGain(3)).toBe(2);
  });

  it("reads non-numeric input as the default 1, never as zero", () => {
    expect(clampMicGain(Number.NaN)).toBe(1);
    expect(clampMicGain(Number.POSITIVE_INFINITY)).toBe(1);
    expect(clampMicGain("abc")).toBe(1);
    expect(clampMicGain("1.5")).toBe(1.5);
  });
});

describe("saved mic gain", () => {
  it("defaults to 1 and clamps what is saved", () => {
    expect(readMicGainPref()).toBe(1);
    expect(writeMicGainPref(9)).toBe(2);
    expect(localStorage.getItem(MIC_GAIN_KEY)).toBe("2");
    expect(readMicGainPref()).toBe(2);
  });
});

describe("openMicGain", () => {
  it("returns null when the browser has no microphone or audio context", async () => {
    expect(
      await openMicGain(1, { getUserMedia: undefined, createAudioContext: undefined }),
    ).toBeNull();
  });

  it("returns null and leaves nothing open when access is refused", async () => {
    const deps: MicGainDeps = {
      getUserMedia: vi.fn(async () => {
        throw new Error("NotAllowedError");
      }),
      createAudioContext: () => fakeContext([0.1]).ctx,
    };
    expect(await openMicGain(1, deps)).toBeNull();
  });

  it("applies the clamped gain to the gain node", async () => {
    const stream = fakeStream();
    const fake = fakeContext([0.5]);
    const chain = await openMicGain(7, {
      getUserMedia: async () => stream,
      createAudioContext: () => fake.ctx,
    });
    expect(chain).not.toBeNull();
    expect(chain!.gain).toBe(2);
    expect(fake.gainNode.gain.value).toBe(2);
    expect(chain!.setGain(0.25)).toBe(0.25);
    expect(fake.gainNode.gain.value).toBe(0.25);
    expect(chain!.setGain(-4)).toBe(0);
    expect(fake.gainNode.gain.value).toBe(0);
  });

  it("wires source, gain and analyser without a speaker output", async () => {
    const fake = fakeContext([0.1]);
    await openMicGain(1, {
      getUserMedia: async () => fakeStream(),
      createAudioContext: () => fake.ctx,
    });
    expect(fake.source.connect).toHaveBeenCalledWith(fake.gainNode);
    expect(fake.gainNode.connect).toHaveBeenCalledWith(fake.analyser);
    expect(fake.gainNode.connect).toHaveBeenCalledTimes(1);
  });

  it("reports the RMS level of the gained signal", async () => {
    const fake = fakeContext([0.3, -0.3]);
    const chain = await openMicGain(1, {
      getUserMedia: async () => fakeStream(),
      createAudioContext: () => fake.ctx,
    });
    expect(chain!.level()).toBeCloseTo(0.3, 6);
  });

  it("dispose stops the microphone tracks and closes the context, once", async () => {
    const stream = fakeStream();
    const fake = fakeContext([0.1]);
    const chain = await openMicGain(1, {
      getUserMedia: async () => stream,
      createAudioContext: () => fake.ctx,
    });
    chain!.dispose();
    chain!.dispose();
    expect(stream.tracks[0]!.stopped).toBe(1);
    expect(fake.close).toHaveBeenCalledTimes(1);
    expect(chain!.level()).toBe(0);
  });
});

describe("openMicGain recording stream", () => {
  it("exposes the gained signal as a recordable stream, and clears it on dispose", async () => {
    const { ctx, gainNode } = fakeContext([0.2]);
    const recordStream = { getTracks: () => [] } as unknown as MediaStream;
    const destination = vi.fn(() => ({ stream: recordStream }));
    const withDestination: AudioContextLike = {
      ...ctx,
      createMediaStreamDestination: destination,
    };
    const deps: MicGainDeps = {
      getUserMedia: vi.fn(async () => fakeStream() as unknown as MediaStream),
      createAudioContext: () => withDestination,
    };
    const chain = await openMicGain(1.5, deps);
    expect(chain).not.toBeNull();
    expect(destination).toHaveBeenCalledTimes(1);
    expect(chain!.stream).toBe(recordStream);
    expect(gainNode.gain.value).toBe(1.5);
    chain!.dispose();
    expect(chain!.stream).toBeNull();
  });

  it("has no stream when the context cannot record, so the caller falls back", async () => {
    const { ctx } = fakeContext([0.2]);
    const deps: MicGainDeps = {
      getUserMedia: vi.fn(async () => fakeStream() as unknown as MediaStream),
      createAudioContext: () => ctx,
    };
    const chain = await openMicGain(1, deps);
    expect(chain).not.toBeNull();
    expect(chain!.stream).toBeNull();
    chain!.dispose();
  });
});
