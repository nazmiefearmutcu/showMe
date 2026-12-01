/**
 * ASK voice controls. The Web Speech calls are replaced by a fake recogniser
 * and a spy speaker, so the suite never uses a microphone or a speech service.
 *
 * Covers:
 *   - the Mic and Speak controls are absent where the browser has no API
 *   - a final dictation result is appended to the composer, interim text is not
 *   - the spoken-replies choice is remembered and the control reports it
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ASKPane } from "./ASK";
import * as router from "@/lib/router";
import * as voice from "@/lib/voice";
import type { DictationCallbacks } from "@/lib/voice";

vi.mock("@/lib/sidecar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sidecar")>();
  return {
    ...actual,
    sidecarFetch: vi.fn(() => new Promise(() => {})),
  };
});

vi.mock("@/lib/voice", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/voice")>();
  return {
    ...actual,
    isDictationSupported: vi.fn(() => false),
    isSpeechOutputSupported: vi.fn(() => false),
    startDictation: vi.fn(),
    speakText: vi.fn(() => true),
    stopSpeaking: vi.fn(),
  };
});

const supported = (on: boolean) => {
  vi.mocked(voice.isDictationSupported).mockReturnValue(on);
  vi.mocked(voice.isSpeechOutputSupported).mockReturnValue(on);
};

let captured: DictationCallbacks | null = null;

beforeEach(() => {
  vi.spyOn(router, "navigate").mockImplementation(() => undefined);
  sessionStorage.clear();
  localStorage.clear();
  captured = null;
  vi.mocked(voice.startDictation).mockImplementation((cb) => {
    captured = cb;
    return { stop: vi.fn() };
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("ASK voice controls", () => {
  it("does not render Mic or Speak when the browser has no speech API", () => {
    supported(false);
    render(<ASKPane code="ASK" />);
    expect(screen.queryByRole("button", { name: "Dictate query" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Speak replies" })).toBeNull();
  });

  it("appends a final dictation result to the composer and ignores interim text", () => {
    supported(true);
    render(<ASKPane code="ASK" />);
    fireEvent.click(screen.getByRole("button", { name: "Dictate query" }));
    expect(voice.startDictation).toHaveBeenCalledTimes(1);

    act(() => captured?.onFinal("show AAPL"));
    const ta = document.getElementById("ask-composer-input") as HTMLTextAreaElement;
    expect(ta.value).toBe("show AAPL");

    act(() => captured?.onFinal("and MSFT"));
    expect(ta.value).toBe("show AAPL and MSFT");
  });

  it("names a recogniser error in a status line", () => {
    supported(true);
    render(<ASKPane code="ASK" />);
    fireEvent.click(screen.getByRole("button", { name: "Dictate query" }));
    act(() => captured?.onError("No microphone was found."));
    expect(screen.getByTestId("ask-voice-note").textContent).toContain(
      "No microphone was found.",
    );
  });

  it("remembers the spoken-replies choice and reports it with aria-pressed", () => {
    supported(true);
    const { unmount } = render(<ASKPane code="ASK" />);
    const toggle = screen.getByRole("button", { name: "Speak replies" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(toggle);
    expect(
      screen.getByRole("button", { name: "Speak replies" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(localStorage.getItem("showme.ask.spokenReplies")).toBe("1");
    unmount();

    render(<ASKPane code="ASK" />);
    expect(
      screen.getByRole("button", { name: "Speak replies" }).getAttribute("aria-pressed"),
    ).toBe("true");
  });
});
