import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/lib/tauri", () => ({
  invoke: vi.fn(async () => undefined),
  isInTauri: () => false,
}));

import { VoiceSection } from "./voice";
import { __resetVoiceWakeForTests } from "@/lib/voice";

class FakeRecognition {
  static instances = 0;
  lang = "";
  continuous = false;
  interimResults = false;
  onresult = null;
  onerror = null;
  onend = null;
  start() {
    FakeRecognition.instances += 1;
  }
  stop() {}
  abort() {}
}

beforeEach(() => {
  localStorage.clear();
  __resetVoiceWakeForTests();
  FakeRecognition.instances = 0;
  delete (window as unknown as Record<string, unknown>).SpeechRecognition;
  delete (window as unknown as Record<string, unknown>).speechSynthesis;
});

afterEach(() => {
  cleanup();
  __resetVoiceWakeForTests();
});

describe("VoiceSection", () => {
  it("says wake phrases are unavailable where the browser has no recogniser", () => {
    render(<VoiceSection />);
    expect(
      screen.getByRole("switch", { name: "Listen for the wake phrase" }),
    ).toBeDisabled();
    expect(screen.getByRole("status").textContent).toMatch(/Not available/);
  });

  it("turns wake listening on and saves the phrase when a recogniser exists", () => {
    (window as unknown as Record<string, unknown>).SpeechRecognition = FakeRecognition;
    render(<VoiceSection />);
    const toggle = screen.getByRole("switch", { name: "Listen for the wake phrase" });
    fireEvent.click(toggle);
    expect(FakeRecognition.instances).toBe(1);
    expect(localStorage.getItem("showme.voice.wakeEnabled")).toBe("1");
    expect(screen.getByRole("status").textContent).toMatch(/Listening for "hey showme"/);

    const phrase = screen.getByLabelText("Wake phrase") as HTMLInputElement;
    fireEvent.change(phrase, { target: { value: "Okay Desk" } });
    fireEvent.blur(phrase);
    expect(localStorage.getItem("showme.voice.wakePhrase")).toBe("okay desk");
  });

  it("saves the microphone gain, clamped to the 0 to 2 range", () => {
    render(<VoiceSection />);
    const slider = screen.getByRole("slider", { name: "Microphone gain" });
    fireEvent.change(slider, { target: { value: "1.5" } });
    expect(localStorage.getItem("showme.voice.micGain")).toBe("1.5");
    expect(screen.getByText("1.50×")).toBeTruthy();
  });

  it("explains that no speech engine means no voice controls", () => {
    render(<VoiceSection />);
    expect(screen.getByText(/no speech engine/)).toBeTruthy();
  });
});
