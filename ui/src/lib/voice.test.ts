import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dictationErrorMessage,
  isDictationSupported,
  isSpeechOutputSupported,
  plainTextForSpeech,
  readSpokenRepliesPref,
  speakText,
  startDictation,
  writeSpokenRepliesPref,
  type RecognitionLike,
  type RecognitionResultEvent,
} from "./voice";

type Win = Record<string, unknown>;
const w = (): Win => window as unknown as Win;

class FakeRecognition implements RecognitionLike {
  static last: FakeRecognition | null = null;
  static failStart = false;
  lang = "";
  continuous = true;
  interimResults = true;
  onresult: ((event: RecognitionResultEvent) => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  started = 0;
  stopped = 0;
  constructor() {
    FakeRecognition.last = this;
  }
  start(): void {
    if (FakeRecognition.failStart) throw new Error("already started");
    this.started += 1;
  }
  stop(): void {
    this.stopped += 1;
  }
  abort(): void {
    this.stopped += 1;
  }
}

function result(transcript: string, isFinal: boolean) {
  return { isFinal, 0: { transcript } };
}

beforeEach(() => {
  FakeRecognition.last = null;
  FakeRecognition.failStart = false;
  delete w().SpeechRecognition;
  delete w().webkitSpeechRecognition;
  delete w().speechSynthesis;
  delete w().SpeechSynthesisUtterance;
  localStorage.clear();
});

afterEach(() => {
  delete w().SpeechRecognition;
  delete w().webkitSpeechRecognition;
  delete w().speechSynthesis;
  delete w().SpeechSynthesisUtterance;
});

describe("feature detection", () => {
  it("reports dictation and speech output unsupported when the APIs are absent", () => {
    expect(isDictationSupported()).toBe(false);
    expect(isSpeechOutputSupported()).toBe(false);
    expect(
      startDictation({ onFinal: vi.fn(), onError: vi.fn(), onEnd: vi.fn() }),
    ).toBeNull();
    expect(speakText("hello")).toBe(false);
  });

  it("uses the prefixed constructor when only that one exists", () => {
    w().webkitSpeechRecognition = FakeRecognition;
    expect(isDictationSupported()).toBe(true);
  });
});

describe("startDictation", () => {
  beforeEach(() => {
    w().SpeechRecognition = FakeRecognition;
  });

  it("forwards only final transcripts, trimmed and non-empty", () => {
    const onFinal = vi.fn();
    startDictation({ onFinal, onError: vi.fn(), onEnd: vi.fn() });
    const rec = FakeRecognition.last;
    expect(rec?.started).toBe(1);
    expect(rec?.interimResults).toBe(false);
    expect(rec?.continuous).toBe(false);
    expect(rec?.lang).toBe("en-US");

    rec?.onresult?.({
      resultIndex: 0,
      results: [
        result("  show AAPL ", true),
        result("  interim", false),
        result("   ", true),
      ],
    });
    expect(onFinal).toHaveBeenCalledTimes(1);
    expect(onFinal).toHaveBeenCalledWith("show AAPL");
  });

  it("maps recogniser errors to plain messages", () => {
    const onError = vi.fn();
    startDictation({ onFinal: vi.fn(), onError, onEnd: vi.fn() });
    FakeRecognition.last?.onerror?.({ error: "not-allowed" });
    expect(onError).toHaveBeenLastCalledWith(dictationErrorMessage("not-allowed"));
    expect(dictationErrorMessage("no-speech")).toContain("No speech");
    expect(dictationErrorMessage("weird")).toBe("Dictation failed (weird).");
  });

  it("stop() asks the recogniser to stop and onEnd fires once it ends", () => {
    const onEnd = vi.fn();
    const handle = startDictation({ onFinal: vi.fn(), onError: vi.fn(), onEnd });
    handle?.stop();
    expect(FakeRecognition.last?.stopped).toBe(1);
    FakeRecognition.last?.onend?.();
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("reports a start that throws and ends at once, without leaving the caller listening", () => {
    FakeRecognition.failStart = true;
    const onError = vi.fn();
    const onEnd = vi.fn();
    startDictation({ onFinal: vi.fn(), onError, onEnd });
    expect(onError).toHaveBeenCalledWith("already started");
    expect(onEnd).toHaveBeenCalledTimes(1);
  });
});

describe("speakText", () => {
  it("cancels the queue and speaks the trimmed text", () => {
    const cancel = vi.fn();
    const speak = vi.fn();
    w().speechSynthesis = { cancel, speak };
    class Utt {
      text: string;
      rate = 0;
      constructor(t: string) {
        this.text = t;
      }
    }
    w().SpeechSynthesisUtterance = Utt;

    expect(speakText("  Revenue rose.  ")).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
    const utt = speak.mock.calls[0]?.[0] as unknown as Utt;
    expect(utt.text).toBe("Revenue rose.");
    expect(speakText("   ")).toBe(false);
  });
});

describe("plainTextForSpeech", () => {
  it("drops Markdown syntax but keeps the words", () => {
    const md =
      "## Summary\n\n- **AAPL** rose [4%](https://x.test) on `earnings`.\n\n```\ncode\n```\n1. done";
    const out = plainTextForSpeech(md);
    expect(out).toBe("Summary AAPL rose 4% on earnings. done");
    expect(out).not.toMatch(/[*#`[\]]/);
  });
});

describe("spoken-replies preference", () => {
  it("defaults to off and round-trips", () => {
    expect(readSpokenRepliesPref()).toBe(false);
    writeSpokenRepliesPref(true);
    expect(readSpokenRepliesPref()).toBe(true);
    writeSpokenRepliesPref(false);
    expect(readSpokenRepliesPref()).toBe(false);
  });
});
