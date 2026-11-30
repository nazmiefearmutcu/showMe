import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DictateButton } from "./DictateButton";
import { WAKE_EVENT } from "@/lib/voice";
import type { AudioContextLike, MicGainDeps } from "@/lib/mic-gain";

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

beforeEach(() => {
  FakeRecognizer.instances = [];
  localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe("DictateButton microphone gain", () => {
  it("opens the gain chain at the chosen gain while listening, and shows the level", async () => {
    const mic = micDeps([0.4]);
    render(
      <DictateButton
        onText={() => {}}
        scope={{ SpeechRecognition: FakeRecognizer }}
        micDeps={mic.deps}
        micGain={0.5}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dictate message" }));
    await waitFor(() => expect(mic.gainNode.gain.value).toBe(0.5));
    expect(mic.deps.getUserMedia).toHaveBeenCalledWith({ audio: true });
    await waitFor(() =>
      expect(screen.getByRole("meter", { name: "Microphone input level" })).toBeTruthy(),
    );
  });

  it("does not open the microphone chain when the gain is the default 1", () => {
    const mic = micDeps([0.4]);
    render(
      <DictateButton
        onText={() => {}}
        scope={{ SpeechRecognition: FakeRecognizer }}
        micDeps={mic.deps}
        micGain={1}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dictate message" }));
    expect(mic.deps.getUserMedia).not.toHaveBeenCalled();
  });

  it("releases the gain chain when dictation ends", async () => {
    const mic = micDeps([0.4]);
    render(
      <DictateButton
        onText={() => {}}
        scope={{ SpeechRecognition: FakeRecognizer }}
        micDeps={mic.deps}
        micGain={2}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dictate message" }));
    await waitFor(() => expect(mic.gainNode.gain.value).toBe(2));
    act(() => {
      FakeRecognizer.instances[0]!.onend?.();
    });
    await waitFor(() => expect(mic.close).toHaveBeenCalledTimes(1));
    expect(mic.track.stop).toHaveBeenCalled();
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
