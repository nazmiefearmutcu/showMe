import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscribeResult, VoiceStatus, RecorderLike } from "./gained-dictation";
import type { MicGainChain } from "./mic-gain";
import { writeMicGainPref } from "./mic-gain";
import { LOCAL_CLIP_MS, startLocalWakeListener, type LocalWakeDeps } from "./wake-local";
import {
  __resetVoiceWakeForTests,
  getWakeState,
  setWakeListening,
  wakePhraseHeard,
} from "./voice";

const PHRASE = "hey showme";

const engineOk: VoiceStatus = {
  available: true,
  engines: ["faster-whisper"],
  detail: "Transcription runs on faster-whisper.",
  checked_at: "2026-11-30T09:00:00.000Z",
};

function result(partial: Partial<TranscribeResult>): TranscribeResult {
  return {
    state: "no_speech",
    text: null,
    model: "faster-whisper",
    error: null,
    as_of: "2026-11-30T09:00:01.000Z",
    ...partial,
  };
}

/** A recorder that, when stopped, emits one data chunk and then onstop, like MediaRecorder. */
class FakeRecorder implements RecorderLike {
  static all: FakeRecorder[] = [];
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  timeslice: number | undefined;
  stopCalls = 0;
  constructor(
    readonly stream: MediaStream,
    readonly mime: string,
  ) {
    FakeRecorder.all.push(this);
  }
  start(timeslice?: number): void {
    this.timeslice = timeslice;
  }
  stop(): void {
    this.stopCalls += 1;
    if (this.stopCalls > 1) return;
    this.ondataavailable?.({ data: new Blob(["clip"], { type: this.mime }) });
    this.onstop?.();
  }
}

interface FakeChain extends MicGainChain {
  disposed: number;
}

function fakeChain(): FakeChain {
  const chain = {
    gain: 1,
    stream: {} as MediaStream,
    disposed: 0,
    setGain(value: number) {
      chain.gain = value;
      return value;
    },
    level: () => 0,
    dispose() {
      chain.disposed += 1;
    },
  };
  return chain;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

function baseDeps(over: Partial<LocalWakeDeps> = {}): Partial<LocalWakeDeps> {
  return {
    probe: async () => engineOk,
    transcribe: async () => result({ state: "no_speech" }),
    recorderFactory: (stream, mime) => new FakeRecorder(stream, mime),
    mimeType: () => "audio/webm",
    openMic: async () => fakeChain(),
    gain: () => 1.5,
    language: () => "en",
    clipMs: LOCAL_CLIP_MS,
    ...over,
  };
}

describe("startLocalWakeListener", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeRecorder.all = [];
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not listen when the only engine is the cloud tier", async () => {
    const onUnavailable = vi.fn();
    startLocalWakeListener({
      matches: () => false,
      onWake: vi.fn(),
      onStatus: vi.fn(),
      onUnavailable,
      deps: baseDeps({
        probe: async () => ({
          ...engineOk,
          engines: ["openai-whisper-api"],
          detail: "OpenAI.",
        }),
      }),
    });
    await settle();
    expect(onUnavailable).toHaveBeenCalledTimes(1);
    expect(onUnavailable.mock.calls[0]![0]).toContain("does not use the OpenAI tier");
    expect(FakeRecorder.all).toHaveLength(0);
  });

  it("reports unavailable with the engine detail when no engine is ready", async () => {
    const onUnavailable = vi.fn();
    startLocalWakeListener({
      matches: () => false,
      onWake: vi.fn(),
      onStatus: vi.fn(),
      onUnavailable,
      deps: baseDeps({
        probe: async () => ({
          available: false,
          engines: [],
          detail: "No local speech engine is ready: fetch openai/whisper-large-v3.",
          checked_at: engineOk.checked_at,
        }),
      }),
    });
    await settle();
    expect(onUnavailable).toHaveBeenCalledWith(
      "No local speech engine is ready: fetch openai/whisper-large-v3.",
    );
    expect(FakeRecorder.all).toHaveLength(0);
  });

  it("says the status could not be read when the sidecar does not answer", async () => {
    const onUnavailable = vi.fn();
    startLocalWakeListener({
      matches: () => false,
      onWake: vi.fn(),
      onStatus: vi.fn(),
      onUnavailable,
      deps: baseDeps({ probe: async () => null }),
    });
    await settle();
    expect(onUnavailable).toHaveBeenCalledWith(
      "The speech engine status could not be read.",
    );
  });

  it("reports blocked when the microphone cannot be opened", async () => {
    const onStatus = vi.fn();
    startLocalWakeListener({
      matches: () => false,
      onWake: vi.fn(),
      onStatus,
      onUnavailable: vi.fn(),
      deps: baseDeps({ openMic: async () => null }),
    });
    await settle();
    expect(onStatus).toHaveBeenLastCalledWith(
      "blocked",
      "The microphone could not be opened for wake listening.",
    );
    expect(FakeRecorder.all).toHaveLength(0);
  });

  it("records gained clips in back-to-back cycles and wakes on the phrase", async () => {
    const onWake = vi.fn();
    const onStatus = vi.fn();
    const transcribe = vi
      .fn()
      .mockResolvedValueOnce(result({ state: "ok", text: "good morning" }))
      .mockResolvedValueOnce(result({ state: "ok", text: "Hey, showme, start" }));
    startLocalWakeListener({
      matches: (t) => wakePhraseHeard(t, PHRASE),
      onWake,
      onStatus,
      onUnavailable: vi.fn(),
      deps: baseDeps({ transcribe }),
    });
    await settle();
    expect(onStatus.mock.calls.map((c) => c[0])).toEqual(["checking", "listening"]);
    expect(FakeRecorder.all).toHaveLength(1);
    expect(FakeRecorder.all[0]!.timeslice).toBe(1000);

    vi.advanceTimersByTime(LOCAL_CLIP_MS);
    await settle();
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(transcribe.mock.calls[0]![0]).toBeInstanceOf(Blob);
    expect(transcribe.mock.calls[0]![1]).toBe("en");
    expect(onWake).not.toHaveBeenCalled();
    // The next clip starts as soon as the previous one stops.
    expect(FakeRecorder.all).toHaveLength(2);

    vi.advanceTimersByTime(LOCAL_CLIP_MS);
    await settle();
    expect(onWake).toHaveBeenCalledTimes(1);
  });

  it("hears a phrase split across two clips", async () => {
    const onWake = vi.fn();
    const transcribe = vi
      .fn()
      .mockResolvedValueOnce(result({ state: "ok", text: "okay hey" }))
      .mockResolvedValueOnce(result({ state: "ok", text: "showme go" }));
    startLocalWakeListener({
      matches: (t) => wakePhraseHeard(t, PHRASE),
      onWake,
      onStatus: vi.fn(),
      onUnavailable: vi.fn(),
      deps: baseDeps({ transcribe }),
    });
    await settle();
    vi.advanceTimersByTime(LOCAL_CLIP_MS);
    await settle();
    vi.advanceTimersByTime(LOCAL_CLIP_MS);
    await settle();
    expect(onWake).toHaveBeenCalledTimes(1);
  });

  it("does not wake on other speech", async () => {
    const onWake = vi.fn();
    startLocalWakeListener({
      matches: (t) => wakePhraseHeard(t, PHRASE),
      onWake,
      onStatus: vi.fn(),
      onUnavailable: vi.fn(),
      deps: baseDeps({
        transcribe: async () => result({ state: "ok", text: "the showme team meets" }),
      }),
    });
    await settle();
    vi.advanceTimersByTime(LOCAL_CLIP_MS * 2);
    await settle();
    expect(onWake).not.toHaveBeenCalled();
  });

  it("reads the saved gain again before each clip", async () => {
    let gainValue = 2;
    const chains: FakeChain[] = [];
    startLocalWakeListener({
      matches: () => false,
      onWake: vi.fn(),
      onStatus: vi.fn(),
      onUnavailable: vi.fn(),
      deps: baseDeps({
        gain: () => gainValue,
        openMic: async () => {
          const c = fakeChain();
          chains.push(c);
          return c;
        },
      }),
    });
    await settle();
    expect(chains[0]!.gain).toBe(2);
    gainValue = 0.5;
    vi.advanceTimersByTime(LOCAL_CLIP_MS);
    await settle();
    expect(chains[0]!.gain).toBe(0.5);
  });

  it("stops after repeated engine failures and says why", async () => {
    const onStatus = vi.fn();
    startLocalWakeListener({
      matches: () => false,
      onWake: vi.fn(),
      onStatus,
      onUnavailable: vi.fn(),
      deps: baseDeps({
        transcribe: async () => result({ state: "error", error: "model load failed" }),
      }),
    });
    await settle();
    for (let i = 0; i < 4; i += 1) {
      vi.advanceTimersByTime(LOCAL_CLIP_MS);
      await settle();
    }
    expect(onStatus).toHaveBeenLastCalledWith(
      "stopped",
      "The local speech engine failed 3 times in a row: model load failed",
    );
    const cycles = FakeRecorder.all.length;
    vi.advanceTimersByTime(LOCAL_CLIP_MS * 3);
    expect(FakeRecorder.all.length).toBe(cycles);
  });

  it("counts clips the engine could not keep up with, and never queues more than two", async () => {
    const onStatus = vi.fn();
    const transcribe = vi.fn(() => new Promise<TranscribeResult>(() => undefined));
    startLocalWakeListener({
      matches: () => false,
      onWake: vi.fn(),
      onStatus,
      onUnavailable: vi.fn(),
      deps: baseDeps({ transcribe }),
    });
    await settle();
    for (let i = 0; i < 4; i += 1) {
      vi.advanceTimersByTime(LOCAL_CLIP_MS);
      await settle();
    }
    // One clip is in flight; the queue holds at most two; the rest are dropped and counted.
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(onStatus).toHaveBeenLastCalledWith(
      "listening",
      "Falling behind: 1 clip(s) skipped while the engine transcribes.",
    );
  });

  it("stop releases the microphone and ends the cycle", async () => {
    const chains: FakeChain[] = [];
    const transcribe = vi.fn(async () => result({ state: "no_speech" }));
    const handle = startLocalWakeListener({
      matches: () => false,
      onWake: vi.fn(),
      onStatus: vi.fn(),
      onUnavailable: vi.fn(),
      deps: baseDeps({
        transcribe,
        openMic: async () => {
          const c = fakeChain();
          chains.push(c);
          return c;
        },
      }),
    });
    await settle();
    handle.stop();
    expect(chains[0]!.disposed).toBe(1);
    expect(FakeRecorder.all[0]!.onstop).toBeNull();
    const cycles = FakeRecorder.all.length;
    vi.advanceTimersByTime(LOCAL_CLIP_MS * 3);
    await settle();
    expect(FakeRecorder.all.length).toBe(cycles);
    expect(transcribe).not.toHaveBeenCalled();
  });

  it("stop during the engine check starts nothing", async () => {
    let release: (v: VoiceStatus) => void = () => undefined;
    const handle = startLocalWakeListener({
      matches: () => false,
      onWake: vi.fn(),
      onStatus: vi.fn(),
      onUnavailable: vi.fn(),
      deps: baseDeps({ probe: () => new Promise<VoiceStatus>((r) => (release = r)) }),
    });
    handle.stop();
    release(engineOk);
    await settle();
    expect(FakeRecorder.all).toHaveLength(0);
  });
});

describe("setWakeListening route choice", () => {
  class FakeBrowserRecognition {
    static instances: FakeBrowserRecognition[] = [];
    lang = "";
    continuous = false;
    interimResults = false;
    onresult: unknown = null;
    onerror: unknown = null;
    onend: unknown = null;
    start(): void {
      FakeBrowserRecognition.instances.push(this);
    }
    stop(): void {
      /* test fake */
    }
    abort(): void {
      /* test fake */
    }
  }

  beforeEach(() => {
    vi.useFakeTimers();
    FakeRecorder.all = [];
    FakeBrowserRecognition.instances = [];
  });

  afterEach(() => {
    vi.useRealTimers();
    __resetVoiceWakeForTests();
    delete (window as unknown as Record<string, unknown>).SpeechRecognition;
    localStorage.clear();
  });

  it("uses the local engine when the gain is not 1 and no browser recogniser exists", async () => {
    writeMicGainPref(1.5);
    setWakeListening(true, baseDeps());
    expect(getWakeState().status).toBe("checking");
    await settle();
    expect(getWakeState().status).toBe("local");
    expect(getWakeState().detail).toContain("Transcribing 3-second clips");
    expect(FakeRecorder.all).toHaveLength(1);
  });

  it("falls back to the browser recogniser with a note when the engine is not ready", async () => {
    (window as unknown as Record<string, unknown>).SpeechRecognition =
      FakeBrowserRecognition;
    writeMicGainPref(1.5);
    setWakeListening(
      true,
      baseDeps({
        probe: async () => ({
          available: false,
          engines: [],
          detail: "No local speech engine is ready.",
          checked_at: engineOk.checked_at,
        }),
      }),
    );
    await settle();
    expect(FakeBrowserRecognition.instances).toHaveLength(1);
    expect(getWakeState().status).toBe("listening");
    expect(getWakeState().detail).toContain("Gain is not applied");
    expect(getWakeState().detail).toContain("No local speech engine is ready.");
  });

  it("keeps the browser recogniser at gain 1, without probing the engine", () => {
    (window as unknown as Record<string, unknown>).SpeechRecognition =
      FakeBrowserRecognition;
    const probe = vi.fn(async () => engineOk);
    setWakeListening(true, baseDeps({ probe }));
    expect(getWakeState().status).toBe("listening");
    expect(getWakeState().detail).toBeNull();
    expect(probe).not.toHaveBeenCalled();
    expect(FakeBrowserRecognition.instances).toHaveLength(1);
  });

  it("turning wake off while the engine is being checked starts nothing", async () => {
    writeMicGainPref(1.5);
    setWakeListening(true, baseDeps());
    setWakeListening(false);
    await settle();
    expect(getWakeState().status).toBe("off");
    expect(FakeRecorder.all).toHaveLength(0);
  });
});
