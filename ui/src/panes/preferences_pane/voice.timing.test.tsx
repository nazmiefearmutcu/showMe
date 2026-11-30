/**
 * The Voice pane shows the last local transcription as the sidecar measured it. No timing
 * is shown until a clip reached the engine, and a failed or unavailable call is never timed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, act } from "@testing-library/react";

const { probeMock, sidecarMock } = vi.hoisted(() => ({
  probeMock: vi.fn(),
  sidecarMock: vi.fn(),
}));

vi.mock("@/lib/tauri", () => ({
  invoke: vi.fn(async () => undefined),
  isInTauri: () => false,
}));

vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: (...args: unknown[]) => sidecarMock(...args),
}));

vi.mock("@/lib/gained-dictation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/gained-dictation")>();
  return { ...actual, probeVoiceStatus: () => probeMock() };
});

import { VoiceSection } from "./voice";
import {
  __resetTranscribeTimingForTests,
  getLastTranscribeTiming,
  transcribeClip,
  type TranscribeResult,
} from "@/lib/gained-dictation";
import { __resetVoiceWakeForTests } from "@/lib/voice";

function result(overrides: Partial<TranscribeResult>): TranscribeResult {
  return {
    state: "ok",
    text: "hello",
    model: "base",
    error: null,
    as_of: "2026-11-30T09:20:00Z",
    elapsed_ms: 1840,
    clip_bytes: 32768,
    ...overrides,
  };
}

const identity = async (clip: Blob) => clip;

beforeEach(() => {
  localStorage.clear();
  __resetVoiceWakeForTests();
  __resetTranscribeTimingForTests();
  probeMock.mockReset();
  sidecarMock.mockReset();
  probeMock.mockResolvedValue({
    available: true,
    engines: ["faster-whisper"],
    detail: "Transcription runs on faster-whisper.",
    checked_at: "2026-11-30T09:15:00Z",
  });
});

afterEach(() => {
  cleanup();
  __resetVoiceWakeForTests();
  __resetTranscribeTimingForTests();
});

describe("VoiceSection — measured local transcription", () => {
  it("shows no timing before any clip was transcribed", async () => {
    render(<VoiceSection />);
    await waitFor(() => expect(probeMock).toHaveBeenCalled());
    expect(screen.queryByTestId("voice-transcribe-timing")).toBeNull();
  });

  it("shows the sidecar's measured time, model and clip size after a timed call", async () => {
    sidecarMock.mockResolvedValue(result({}));
    await transcribeClip(new Blob(["clip"]), "en", identity);
    expect(getLastTranscribeTiming()?.elapsedMs).toBe(1840);

    render(<VoiceSection />);
    const line = await screen.findByTestId("voice-transcribe-timing");
    expect(line.textContent).toContain("1840 ms");
    expect(line.textContent).toContain("with model base");
    expect(line.textContent).toContain("32 KB clip");
  });

  it("never records a timing for an unavailable engine or a call without elapsed_ms", async () => {
    sidecarMock.mockResolvedValueOnce(
      result({ state: "unavailable", model: null, elapsed_ms: 3 }),
    );
    await transcribeClip(new Blob(["clip"]), "en", identity);
    sidecarMock.mockResolvedValueOnce(result({ elapsed_ms: undefined }));
    await transcribeClip(new Blob(["clip"]), "en", identity);
    expect(getLastTranscribeTiming()).toBeNull();

    render(<VoiceSection />);
    await waitFor(() => expect(probeMock).toHaveBeenCalled());
    expect(screen.queryByTestId("voice-transcribe-timing")).toBeNull();
  });

  it("updates the shown timing when a later clip is measured", async () => {
    sidecarMock.mockResolvedValueOnce(result({ elapsed_ms: 900 }));
    await transcribeClip(new Blob(["a"]), "en", identity);
    render(<VoiceSection />);
    await screen.findByTestId("voice-transcribe-timing");
    sidecarMock.mockResolvedValueOnce(result({ elapsed_ms: 2500, clip_bytes: null }));
    await act(async () => {
      await transcribeClip(new Blob(["b"]), "en", identity);
    });
    await waitFor(() =>
      expect(screen.getByTestId("voice-transcribe-timing").textContent).toContain(
        "2500 ms",
      ),
    );
  });
});
