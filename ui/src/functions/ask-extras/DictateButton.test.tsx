import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DictateButton } from "./DictateButton";

class FakeRecognizer {
  static last: FakeRecognizer | null = null;
  lang = "";
  continuous = true;
  interimResults = true;
  onresult: ((e: unknown) => void) | null = null;
  onerror: ((e: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  started = 0;
  stopped = 0;
  constructor() {
    FakeRecognizer.last = this;
  }
  start() {
    this.started += 1;
  }
  stop() {
    this.stopped += 1;
  }
  abort() {}
}

afterEach(() => {
  cleanup();
  FakeRecognizer.last = null;
});

describe("DictateButton", () => {
  it("renders nothing where the webview has no recogniser", () => {
    const { container } = render(<DictateButton onText={() => {}} scope={{}} />);
    expect(container.innerHTML).toBe("");
  });

  it("starts listening on press and inserts the final transcript", () => {
    const onText = vi.fn();
    render(<DictateButton onText={onText} scope={{ SpeechRecognition: FakeRecognizer }} />);
    const button = screen.getByRole("button", { name: "Dictate message" });
    fireEvent.click(button);
    const rec = FakeRecognizer.last!;
    expect(rec.started).toBe(1);
    expect(rec.continuous).toBe(false);
    expect(rec.interimResults).toBe(false);
    expect(screen.getByRole("button", { name: "Stop dictation" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    act(() => {
      rec.onresult?.({
        resultIndex: 0,
        results: [{ isFinal: true, 0: { transcript: "show AAPL" }, length: 1 }],
      });
    });
    expect(onText).toHaveBeenCalledWith("show AAPL");
  });

  it("stops when pressed again while listening", () => {
    render(
      <DictateButton onText={() => {}} scope={{ SpeechRecognition: FakeRecognizer }} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dictate message" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop dictation" }));
    expect(FakeRecognizer.last!.stopped).toBe(1);
  });

  it("explains a refused microphone instead of failing silently", () => {
    render(
      <DictateButton onText={() => {}} scope={{ SpeechRecognition: FakeRecognizer }} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dictate message" }));
    act(() => {
      FakeRecognizer.last!.onerror?.({ error: "not-allowed" });
    });
    expect(screen.getByRole("status").textContent).toMatch(/Microphone access was refused/);
    expect(screen.getByRole("button", { name: "Dictate message" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });
});
