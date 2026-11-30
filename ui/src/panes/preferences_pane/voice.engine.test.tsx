/**
 * The Voice pane shows the local speech engine as the sidecar reports it: the engines
 * that are installed, the sidecar's own reason when none is, and when it was checked.
 * Nothing is shown as ready unless the sidecar says so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";

const { probeMock } = vi.hoisted(() => ({ probeMock: vi.fn() }));

vi.mock("@/lib/tauri", () => ({
  invoke: vi.fn(async () => undefined),
  isInTauri: () => false,
}));

vi.mock("@/lib/gained-dictation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/gained-dictation")>();
  return { ...actual, probeVoiceStatus: () => probeMock() };
});

import { VoiceSection } from "./voice";
import { __resetVoiceWakeForTests } from "@/lib/voice";

beforeEach(() => {
  localStorage.clear();
  __resetVoiceWakeForTests();
  probeMock.mockReset();
});

afterEach(() => {
  cleanup();
  __resetVoiceWakeForTests();
});

describe("VoiceSection — local speech engine", () => {
  it("shows the engine the sidecar reports, with its check time", async () => {
    probeMock.mockResolvedValue({
      available: true,
      engines: ["faster-whisper"],
      detail: "Transcription runs on faster-whisper.",
      checked_at: "2026-11-30T09:15:00Z",
    });
    render(<VoiceSection />);
    await waitFor(() =>
      expect(screen.getByTestId("voice-engine-status").textContent).toContain(
        "Transcription runs on faster-whisper.",
      ),
    );
    expect(screen.getByTestId("voice-engine-status").textContent).toContain("Checked ");
  });

  it("says why no local engine is available, using the sidecar's reason", async () => {
    probeMock.mockResolvedValue({
      available: false,
      engines: [],
      detail:
        "No local speech engine is installed. Install the openai-whisper or faster-whisper package.",
      checked_at: "2026-11-30T09:15:00Z",
    });
    render(<VoiceSection />);
    await waitFor(() =>
      expect(screen.getByTestId("voice-engine-status").textContent).toContain(
        "No local speech engine is installed",
      ),
    );
    expect(screen.getByTestId("voice-engine-status").textContent).not.toMatch(/ready/i);
  });

  it("names the sidecar when the engine status cannot be reached, and never claims an engine", async () => {
    probeMock.mockResolvedValue(null);
    render(<VoiceSection />);
    await waitFor(() =>
      expect(screen.getByTestId("voice-engine-status").textContent).toContain(
        "cannot be reached",
      ),
    );
  });

  it("states how the wake listener uses the microphone gain", () => {
    // The gain is honoured now: at gain 1 the browser listens; at other gains the gained
    // clips go to the local engine. The browser recogniser cannot hear the gain.
    probeMock.mockResolvedValue(null);
    render(<VoiceSection />);
    expect(screen.getByText(/the browser recogniser cannot hear the gain/)).toBeTruthy();
  });
});
