import { describe, expect, it } from "vitest";
import { appendDictation, finalTranscript, speechRecognitionCtor } from "./ask-dictation";

class FakeRecognizer {
  start() {}
  stop() {}
  abort() {}
}

describe("speechRecognitionCtor", () => {
  it("returns the standard constructor when present", () => {
    expect(speechRecognitionCtor({ SpeechRecognition: FakeRecognizer })).toBe(
      FakeRecognizer,
    );
  });

  it("falls back to the webkit prefix used by WebView engines", () => {
    expect(speechRecognitionCtor({ webkitSpeechRecognition: FakeRecognizer })).toBe(
      FakeRecognizer,
    );
  });

  it("returns null when the webview has no recogniser (honest unavailable)", () => {
    expect(speechRecognitionCtor({})).toBeNull();
    expect(speechRecognitionCtor({ SpeechRecognition: "not a function" })).toBeNull();
    expect(speechRecognitionCtor(undefined)).toBeNull();
  });
});

describe("finalTranscript", () => {
  it("joins only final results from resultIndex onward", () => {
    const event = {
      resultIndex: 1,
      results: [
        { isFinal: true, 0: { transcript: "ignored" }, length: 1 },
        { isFinal: true, 0: { transcript: " show AAPL " }, length: 1 },
        { isFinal: false, 0: { transcript: "interim" }, length: 1 },
        { isFinal: true, 0: { transcript: "over 1y" }, length: 1 },
      ],
    };
    expect(finalTranscript(event)).toBe("show AAPL over 1y");
  });

  it("returns an empty string when nothing final was heard", () => {
    expect(finalTranscript({ resultIndex: 0, results: [] })).toBe("");
  });
});

describe("appendDictation", () => {
  it("inserts into an empty draft without a leading space", () => {
    expect(appendDictation("", " compare MSFT ")).toBe("compare MSFT");
  });

  it("appends with one separating space and keeps the draft", () => {
    expect(appendDictation("compare AAPL   ", "over 1y")).toBe("compare AAPL over 1y");
  });

  it("ignores blank speech", () => {
    expect(appendDictation("draft", "   ")).toBe("draft");
  });
});
