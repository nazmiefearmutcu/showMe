import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DictateButton } from "./DictateButton";
import { WAKE_EVENT } from "@/lib/voice";
import type { AudioContextLike, MicGainDeps } from "@/lib/mic-gain";
import type {
  GainedDeps,
  RecorderLike,
  TranscribeResult,
  VoiceStatus,
} from "@/lib/gained-dictation";

class FakeRecognizer {
  static instances: FakeRecognizer[] = [];
  lang = "";
  continuous = true;
  interimResults = true;
  onresult: ((e: unknown) => void) | null = null;
  onerror: ((e: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  started = 0;
  constructor() {
    FakeRecognizer.instances.push(this);
  }
  start() {
    this.started += 1;
  }
  stop() {}
  abort() {}
}

class FakeRecorder {
  static instances: FakeRecorder[] = [];
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  timeslice: number | undefined;
  stopped = 0;
  constructor(
    readonly stream: MediaStream,
    readonly mime: string,
  ) {
    FakeRecorder.instances.push(this);
  }
  start(timeslice?: number) {
    this.timeslice = timeslice;
  }
  stop() {
    this.stopped += 1;
    this.ondataavailable?.({ data: new Blob(["clip"], { type: this.mime }) });
    this.onstop?.();
  }
}

function micDeps(samples: number[]) {
  const gainNode = { gain: { value: 1 }, connect: vi.fn() };
  const close = vi.fn(async () => undefined);
  const track = { stop: vi.fn() };
  const ctx: AudioContextLike = {
    createMediaStreamSource: () => ({ connect: vi.fn() }),
    createGain: () => gainNode,
    createAnalyser: () => ({
      fftSize: 0,
      getFloatTimeDomainData(buffer: Float32Array) {
        for (let i = 0; i < buffer.length; i += 1)
          buffer[i] = samples[i % samples.length] ?? 0;
      },
    }),
    createMediaStreamDestination: () => ({
      stream: { getTracks: () => [] } as unknown as MediaStream,
    }),
    close,
  };
  const deps: MicGainDeps = {
    getUserMedia: vi.fn(
      async () => ({ getTracks: () => [track] }) as unknown as MediaStream,
    ),
    createAudioContext: () => ctx,
  };
  return { deps, gainNode, close, track };
}

function okResult(text: string): TranscribeResult {
  return { state: "ok", text, model: "whisper:base", error: null, as_of: "2026-11-30T00:00:00Z" };
}

function gainedFor(opts: {
  status?: VoiceStatus | null;
  probe?: () => Promise<VoiceStatus | null>;
  result?: TranscribeResult;
}) {
  const status: VoiceStatus = opts.status ?? {
    available: true,
    engines: ["openai-whisper"],
    detail: "Transcription runs on openai-whisper.",
    checked_at: "2026-11-30T00:00:00Z",
  };
  const transcribe = vi.fn(async () => opts.result ?? okResult("buy two lots"));
  const deps: GainedDeps = {
    probe: opts.probe ?? vi.fn(async () => status),
    transcribe,
    recorderFactory: (stream, mime) =>
      new FakeRecorder(stream, mime) as unknown as RecorderLike,
    mimeType: () => "audio/webm;codecs=opus",
  };
  return { deps, transcribe };
}

beforeEach(() => {
  FakeRecognizer.instances = [];
  FakeRecorder.instances = [];
  localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe("DictateButton microphone gain, recording path", () => {
  it("records the gained stream at the chosen gain and shows the level", async () => {
    const mic = micDeps([0.4]);
    const gained = gainedFor({});
    render(
      <DictateButton
        onText={() => {}}
        scope={{ SpeechRecognition: FakeRecognizer }}
        micDeps={mic.deps}
        micGain={0.5}
        gainedDeps={gained.deps}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dictate message" }));
    await waitFor(() => expect(mic.gainNode.gain.value).toBe(0.5));
    expect(mic.deps.getUserMedia).toHaveBeenCalledWith({ audio: true });
    await waitFor(() => expect(FakeRecorder.instances).toHaveLength(1));
    expect(FakeRecorder.instances[0]!.mime).toBe("audio/webm;codecs=opus");
    expect(FakeRecorder.instances[0]!.timeslice).toBe(1000);
    expect(FakeRecognizer.instances).toHaveLength(0);
    await waitFor(() =>
      expect(screen.getByRole("meter", { name: "Microphone input level" })).toBeTruthy(),
    );
  });

  it("transcribes the clip on stop and inserts the text", async () => {
    const mic = micDeps([0.4]);
    const gained = gainedFor({});
    const onText = vi.fn();
    render(
      <DictateButton
        onText={onText}
        scope={{ SpeechRecognition: FakeRecognizer }}
        micDeps={mic.deps}
        micGain={2}
        gainedDeps={gained.deps}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dictate message" }));
    await waitFor(() => expect(FakeRecorder.instances).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Stop dictation" }));
    await waitFor(() => expect(onText).toHaveBeenCalledWith("buy two lots"));
    expect(gained.transcribe).toHaveBeenCalledTimes(1);
    const [blob, language] = gained.transcribe.mock.calls[0] as unknown as [Blob, string];
    expect(blob.type).toBe("audio/webm;codecs=opus");
    expect(typeof language).toBe("string");
    await waitFor(() => expect(mic.close).toHaveBeenCalledTimes(1));
    expect(mic.track.stop).toHaveBeenCalled();
  });

  it("shows the server's reason when transcription is unavailable, and inserts nothing", async () => {
    const mic = micDeps([0.4]);
    const onText = vi.fn();
    const gained = gainedFor({
      result: {
        state: "unavailable",
        text: null,
        model: null,
        error: "No local speech engine is installed.",
        as_of: "x",
      },
    });
    render(
      <DictateButton
        onText={onText}
        scope={{ SpeechRecognition: FakeRecognizer }}
        micDeps={mic.deps}
        micGain={0.5}
        gainedDeps={gained.deps}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dictate message" }));
    await waitFor(() => expect(FakeRecorder.instances).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Stop dictation" }));
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain("No local speech engine"),
    );
    expect(onText).not.toHaveBeenCalled();
  });

  it("says when a clip held no speech", async () => {
    const mic = micDeps([0.4]);
    const gained = gainedFor({
      result: { state: "no_speech", text: null, model: "whisper:base", error: null, as_of: "x" },
    });
    render(
      <DictateButton
        onText={() => {}}
        scope={{ SpeechRecognition: FakeRecognizer }}
        micDeps={mic.deps}
        micGain={1.5}
        gainedDeps={gained.deps}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dictate message" }));
    await waitFor(() => expect(FakeRecorder.instances).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Stop dictation" }));
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe("No speech was heard."),
    );
  });

  it("falls back to the browser recogniser and says the gain was not applied when no engine is installed", async () => {
    const mic = micDeps([0.4]);
    const gained = gainedFor({
      status: {
        available: false,
        engines: [],
        detail: "No local speech engine is installed.",
        checked_at: "x",
      },
    });
    render(
      <DictateButton
        onText={() => {}}
        scope={{ SpeechRecognition: FakeRecognizer }}
        micDeps={mic.deps}
        micGain={0.5}
        gainedDeps={gained.deps}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dictate message" }));
    await waitFor(() => expect(FakeRecognizer.instances).toHaveLength(1));
    expect(FakeRecognizer.instances[0]!.started).toBe(1);
    expect(mic.deps.getUserMedia).not.toHaveBeenCalled();
    expect(FakeRecorder.instances).toHaveLength(0);
    expect(screen.getByRole("status").textContent).toContain("Gain is not applied");
  });

  it("does not blame a missing engine when the sidecar status cannot be read", async () => {
    const mic = micDeps([0.4]);
    const gained = gainedFor({ probe: async () => null });
    render(
      <DictateButton
        onText={() => {}}
        scope={{ SpeechRecognition: FakeRecognizer }}
        micDeps={mic.deps}
        micGain={0.5}
        gainedDeps={gained.deps}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dictate message" }));
    await waitFor(() => expect(FakeRecognizer.instances).toHaveLength(1));
    const note = screen.getByRole("status").textContent ?? "";
    expect(note).toContain("Gain is not applied");
    expect(note).toContain("could not be read");
    expect(note).not.toContain("No local speech engine");
  });

  it("cancels a press that stops while the engine probe is still pending", async () => {
    const mic = micDeps([0.4]);
    let resolveProbe: (v: VoiceStatus | null) => void = () => {};
    const gained = gainedFor({
      probe: () =>
        new Promise<VoiceStatus | null>((resolve) => {
          resolveProbe = resolve;
        }),
    });
    render(
      <DictateButton
        onText={() => {}}
        scope={{ SpeechRecognition: FakeRecognizer }}
        micDeps={mic.deps}
        micGain={0.5}
        gainedDeps={gained.deps}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dictate message" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop dictation" }));
    await act(async () => {
      resolveProbe({ available: true, engines: [], detail: "", checked_at: "x" });
    });
    expect(mic.deps.getUserMedia).not.toHaveBeenCalled();
    expect(FakeRecorder.instances).toHaveLength(0);
    expect(FakeRecognizer.instances).toHaveLength(0);
  });

  it("does not open the microphone chain when the gain is the default 1", () => {
    const mic = micDeps([0.4]);
    const gained = gainedFor({});
    render(
      <DictateButton
        onText={() => {}}
        scope={{ SpeechRecognition: FakeRecognizer }}
        micDeps={mic.deps}
        micGain={1}
        gainedDeps={gained.deps}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dictate message" }));
    expect(mic.deps.getUserMedia).not.toHaveBeenCalled();
    expect(gained.transcribe).not.toHaveBeenCalled();
    expect(FakeRecognizer.instances).toHaveLength(1);
  });
});

describe("DictateButton wake phrase", () => {
  it("starts one dictation when the wake event fires, and never twice", () => {
    render(
      <DictateButton
        onText={() => {}}
        scope={{ SpeechRecognition: FakeRecognizer }}
        micGain={1}
      />,
    );
    act(() => {
      window.dispatchEvent(
        new CustomEvent(WAKE_EVENT, { detail: { phrase: "hey showme" } }),
      );
    });
    expect(FakeRecognizer.instances).toHaveLength(1);
    expect(FakeRecognizer.instances[0]!.started).toBe(1);
    expect(screen.getByRole("button", { name: "Stop dictation" })).toBeTruthy();
    act(() => {
      window.dispatchEvent(
        new CustomEvent(WAKE_EVENT, { detail: { phrase: "hey showme" } }),
      );
    });
    expect(FakeRecognizer.instances).toHaveLength(1);
  });

  it("ignores the wake event while disabled", () => {
    render(
      <DictateButton
        onText={() => {}}
        disabled
        scope={{ SpeechRecognition: FakeRecognizer }}
        micGain={1}
      />,
    );
    act(() => {
      window.dispatchEvent(
        new CustomEvent(WAKE_EVENT, { detail: { phrase: "hey showme" } }),
      );
    });
    expect(FakeRecognizer.instances).toHaveLength(0);
  });
});
