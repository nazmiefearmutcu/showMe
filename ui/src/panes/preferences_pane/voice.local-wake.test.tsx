import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VoiceSection } from "./voice";
import { writeMicGainPref } from "@/lib/mic-gain";
import { __resetVoiceWakeForTests, setWakeListening } from "@/lib/voice";

vi.mock("@/lib/gained-dictation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/gained-dictation")>();
  return { ...actual, probeVoiceStatus: vi.fn(async () => null) };
});

type Win = Record<string, unknown>;
const w = (): Win => window as unknown as Win;

class FakeMediaRecorder {
  static isTypeSupported(): boolean {
    return true;
  }
}

const engine = {
  available: true,
  engines: ["faster-whisper"],
  detail: "Transcription runs on faster-whisper.",
  checked_at: "2026-11-30T09:00:00.000Z",
};

afterEach(() => {
  __resetVoiceWakeForTests();
  delete w().MediaRecorder;
  delete w().SpeechRecognition;
  localStorage.clear();
});

describe("VoiceSection wake listening through the local engine", () => {
  it("enables the wake switch without a browser recogniser when the webview can record", () => {
    w().MediaRecorder = FakeMediaRecorder;
    render(<VoiceSection />);
    expect(screen.getByLabelText(/Listen for the wake phrase/)).not.toBeDisabled();
  });

  it("disables the wake switch when neither a recogniser nor a recorder exists", () => {
    render(<VoiceSection />);
    expect(screen.getByLabelText(/Listen for the wake phrase/)).toBeDisabled();
    expect(screen.getByText(/cannot record the microphone/)).toBeTruthy();
  });

  it("shows the local listening state when gained clips are transcribed locally", async () => {
    w().MediaRecorder = FakeMediaRecorder;
    writeMicGainPref(1.5);
    render(<VoiceSection />);
    await act(async () => {
      setWakeListening(true, {
        probe: async () => engine,
        mimeType: () => "audio/webm",
        recorderFactory: () => ({
          ondataavailable: null,
          onstop: null,
          start: () => undefined,
          stop: () => undefined,
        }),
        openMic: async () => ({
          gain: 1.5,
          stream: {} as MediaStream,
          setGain: (v: number) => v,
          level: () => 0,
          dispose: () => undefined,
        }),
      });
    });
    await waitFor(() =>
      expect(
        screen.getByText(/through the local speech engine while showMe is open/),
      ).toBeTruthy(),
    );
    expect(screen.getByText(/Transcribing 3-second clips/)).toBeTruthy();
  });

  it("offers the listener choice at gain 1 and saves the local engine when picked", () => {
    w().MediaRecorder = FakeMediaRecorder;
    w().SpeechRecognition = class {};
    render(<VoiceSection />);
    const local = screen.getByRole("radio", { name: /Local speech engine/ });
    const browser = screen.getByRole("radio", { name: /Browser recogniser/ });
    expect((browser as HTMLInputElement).checked).toBe(true);
    expect(local).not.toBeDisabled();
    fireEvent.click(local);
    expect(localStorage.getItem("showme.voice.wakeEngine")).toBe("local");
    expect((local as HTMLInputElement).checked).toBe(true);
  });

  it("disables the local listener choice when the webview cannot record the microphone", () => {
    w().SpeechRecognition = class {};
    render(<VoiceSection />);
    expect(screen.getByRole("radio", { name: /Local speech engine/ })).toBeDisabled();
    expect(screen.getByRole("radio", { name: /Browser recogniser/ })).not.toBeDisabled();
  });
});
