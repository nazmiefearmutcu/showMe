import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_WAKE_PHRASE,
  WAKE_EVENT,
  __resetVoiceWakeForTests,
  getWakeState,
  initVoiceWake,
  listSpeechVoiceNames,
  normalizeWakePhrase,
  readTtsVoicePref,
  readWakeEnabledPref,
  readWakeEnginePref,
  readWakePhrase,
  setWakeListening,
  speakText,
  startWakeListener,
  wakePhraseHeard,
  writeTtsVoicePref,
  writeWakeEnginePref,
  writeWakePhrase,
  type RecognitionLike,
  type RecognitionResultEvent,
  type WakeEngine,
} from "./voice";

type Win = Record<string, unknown>;
const w = (): Win => window as unknown as Win;

class FakeWakeRecognition implements RecognitionLike {
  static instances: FakeWakeRecognition[] = [];
  static failStart = false;
  lang = "";
  continuous = false;
  interimResults = true;
  onresult: ((event: RecognitionResultEvent) => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  started = 0;
  aborted = 0;
  constructor() {
    FakeWakeRecognition.instances.push(this);
  }
  start(): void {
    if (FakeWakeRecognition.failStart) throw new Error("already started");
    this.started += 1;
  }
  stop(): void {
    this.onend?.();
  }
  abort(): void {
    this.aborted += 1;
  }
}

function finalResult(transcript: string) {
  return { resultIndex: 0, results: [{ isFinal: true, 0: { transcript }, length: 1 }] };
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeWakeRecognition.instances = [];
  FakeWakeRecognition.failStart = false;
  localStorage.clear();
  delete w().SpeechRecognition;
  delete w().webkitSpeechRecognition;
  __resetVoiceWakeForTests();
});

afterEach(() => {
  __resetVoiceWakeForTests();
  vi.useRealTimers();
  delete w().SpeechRecognition;
  delete w().webkitSpeechRecognition;
});

describe("wake phrase matching", () => {
  it("normalises case, punctuation and spacing", () => {
    expect(normalizeWakePhrase("  Hey,   SHOW-me! ")).toBe("hey show me");
  });

  it("matches the phrase as whole words inside a longer utterance", () => {
    expect(wakePhraseHeard("Hey showMe, open AAPL please", "hey showme")).toBe(true);
    expect(wakePhraseHeard("hey show me", "hey showme")).toBe(false);
  });

  it("does not match a phrase that is only a fragment of a word", () => {
    expect(wakePhraseHeard("they showmen", "hey showme")).toBe(false);
    expect(wakePhraseHeard("hey showmeister", "hey showme")).toBe(false);
  });

  it("never matches an empty phrase or an empty transcript", () => {
    expect(wakePhraseHeard("anything", "   ")).toBe(false);
    expect(wakePhraseHeard("   ", "hey showme")).toBe(false);
  });
});

describe("saved wake settings", () => {
  it("is off by default and the phrase defaults to hey showme", () => {
    expect(readWakeEnabledPref()).toBe(false);
    expect(readWakePhrase()).toBe(DEFAULT_WAKE_PHRASE);
  });

  it("saves a cleaned phrase and falls back to the default when empty", () => {
    expect(writeWakePhrase("Okay, Desk!")).toBe("okay desk");
    expect(readWakePhrase()).toBe("okay desk");
    expect(writeWakePhrase("   ")).toBe(DEFAULT_WAKE_PHRASE);
  });
});

describe("startWakeListener", () => {
  it("reports unsupported without a recogniser, and does not start", () => {
    const onStatus = vi.fn();
    const handle = startWakeListener({
      phrase: "hey showme",
      onWake: vi.fn(),
      onStatus,
      ctor: null,
    });
    expect(handle).toBeNull();
    expect(onStatus).toHaveBeenCalledWith("unsupported", expect.any(String));
  });

  it("runs a continuous recogniser and fires onWake for the phrase only", () => {
    const onWake = vi.fn();
    startWakeListener({
      phrase: "hey showme",
      onWake,
      ctor: FakeWakeRecognition,
    });
    const rec = FakeWakeRecognition.instances[0]!;
    expect(rec.continuous).toBe(true);
    expect(rec.interimResults).toBe(false);
    expect(rec.started).toBe(1);

    rec.onresult?.(finalResult("what is the weather"));
    expect(onWake).not.toHaveBeenCalled();
    rec.onresult?.(finalResult("Hey showMe"));
    expect(onWake).toHaveBeenCalledWith("hey showme");
  });

  it("restarts the recogniser after the browser ends the session", () => {
    startWakeListener({ phrase: "hey showme", onWake: vi.fn(), ctor: FakeWakeRecognition });
    FakeWakeRecognition.instances[0]!.onend?.();
    expect(FakeWakeRecognition.instances).toHaveLength(1);
    vi.advanceTimersByTime(500);
    expect(FakeWakeRecognition.instances).toHaveLength(2);
    expect(FakeWakeRecognition.instances[1]!.started).toBe(1);
  });

  it("gives up with an honest status after repeated fast failures", () => {
    const onStatus = vi.fn();
    startWakeListener({
      phrase: "hey showme",
      onWake: vi.fn(),
      onStatus,
      ctor: FakeWakeRecognition,
    });
    for (let i = 0; i < 6; i += 1) {
      const current =
        FakeWakeRecognition.instances[FakeWakeRecognition.instances.length - 1]!;
      current.onend?.();
      vi.advanceTimersByTime(500);
    }
    const last = FakeWakeRecognition.instances[FakeWakeRecognition.instances.length - 1]!;
    last.onend?.();
    vi.advanceTimersByTime(500);
    expect(onStatus).toHaveBeenLastCalledWith(
      "stopped",
      expect.stringMatching(/keeps ending/),
    );
    const count = FakeWakeRecognition.instances.length;
    vi.advanceTimersByTime(5000);
    expect(FakeWakeRecognition.instances.length).toBe(count);
  });

  it("stops for good when microphone access is refused", () => {
    const onStatus = vi.fn();
    startWakeListener({
      phrase: "hey showme",
      onWake: vi.fn(),
      onStatus,
      ctor: FakeWakeRecognition,
    });
    const rec = FakeWakeRecognition.instances[0]!;
    rec.onerror?.({ error: "not-allowed" });
    rec.onend?.();
    vi.advanceTimersByTime(2000);
    expect(FakeWakeRecognition.instances).toHaveLength(1);
    expect(onStatus).toHaveBeenCalledWith(
      "blocked",
      expect.stringMatching(/Microphone access/),
    );
  });

  it("stop() aborts the session and ends without a restart", () => {
    const handle = startWakeListener({
      phrase: "hey showme",
      onWake: vi.fn(),
      ctor: FakeWakeRecognition,
    })!;
    handle.stop();
    expect(FakeWakeRecognition.instances[0]!.aborted).toBe(1);
    FakeWakeRecognition.instances[0]!.onend?.();
    vi.advanceTimersByTime(2000);
    expect(FakeWakeRecognition.instances).toHaveLength(1);
  });
});

describe("module wake state", () => {
  it("reports unsupported when the browser has no recogniser and no local engine is ready", async () => {
    // No recogniser: the local engine is the only listener. The probe answers "no engine",
    // so the state says so. (Before the probe settles the state is "checking".)
    setWakeListening(true, { probe: async () => null });
    expect(getWakeState().status).toBe("checking");
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(getWakeState().status).toBe("unsupported");
    expect(getWakeState().detail).toContain("local speech engine");
    expect(readWakeEnabledPref()).toBe(true);
  });

  it("dispatches the wake event with the phrase when it is heard", () => {
    w().SpeechRecognition = FakeWakeRecognition;
    const heard = vi.fn();
    window.addEventListener(WAKE_EVENT, heard);
    setWakeListening(true);
    expect(getWakeState().status).toBe("listening");
    FakeWakeRecognition.instances[0]!.onresult?.(finalResult("hey showme start"));
    expect(heard).toHaveBeenCalledTimes(1);
    expect((heard.mock.calls[0]![0] as CustomEvent).detail).toEqual({
      phrase: "hey showme",
    });
    window.removeEventListener(WAKE_EVENT, heard);
  });

  it("resumes at start-up only when the user turned it on", () => {
    w().SpeechRecognition = FakeWakeRecognition;
    initVoiceWake();
    expect(FakeWakeRecognition.instances).toHaveLength(0);
    localStorage.setItem("showme.voice.wakeEnabled", "1");
    initVoiceWake();
    expect(FakeWakeRecognition.instances).toHaveLength(1);
  });

  it("turning it off stops the listener and saves the choice", () => {
    w().SpeechRecognition = FakeWakeRecognition;
    setWakeListening(true);
    setWakeListening(false);
    expect(getWakeState().status).toBe("off");
    expect(readWakeEnabledPref()).toBe(false);
    expect(FakeWakeRecognition.instances[0]!.aborted).toBe(1);
  });
});

describe("spoken reply voice choice", () => {
  it("saves and clears the chosen voice name", () => {
    writeTtsVoicePref("Samantha");
    expect(readTtsVoicePref()).toBe("Samantha");
    writeTtsVoicePref("");
    expect(readTtsVoicePref()).toBe("");
  });

  it("lists installed voice names without duplicates, or none when unavailable", () => {
    expect(listSpeechVoiceNames()).toEqual([]);
    w().speechSynthesis = {
      cancel: vi.fn(),
      speak: vi.fn(),
      getVoices: () => [{ name: "Alex" }, { name: "Alex" }, { name: "Yelda" }],
    };
    expect(listSpeechVoiceNames()).toEqual(["Alex", "Yelda"]);
    delete w().speechSynthesis;
  });

  it("speaks with the chosen voice when the browser lists it", () => {
    const voice = { name: "Yelda" };
    const speak = vi.fn();
    w().speechSynthesis = { cancel: vi.fn(), speak, getVoices: () => [voice] };
    class Utter {
      text: string;
      rate = 0;
      voice: unknown = undefined;
      constructor(t: string) {
        this.text = t;
      }
    }
    w().SpeechSynthesisUtterance = Utter;
    writeTtsVoicePref("Yelda");
    expect(speakText("merhaba")).toBe(true);
    const utter = speak.mock.calls[0]![0] as unknown as Utter;
    expect(utter.voice).toBe(voice);
    delete w().speechSynthesis;
    delete w().SpeechSynthesisUtterance;
  });
});

describe("wake listener choice at gain 1", () => {
  it("defaults to the browser recogniser and reads unknown values as browser", () => {
    expect(readWakeEnginePref()).toBe("browser");
    localStorage.setItem("showme.voice.wakeEngine", "cloud");
    expect(readWakeEnginePref()).toBe("browser");
  });

  it("saves the local choice and normalises anything else to browser", () => {
    expect(writeWakeEnginePref("local")).toBe("local");
    expect(readWakeEnginePref()).toBe("local");
    expect(writeWakeEnginePref("nonsense" as WakeEngine)).toBe("browser");
    expect(readWakeEnginePref()).toBe("browser");
  });

  it("keeps the browser recogniser listening at gain 1 when browser is chosen", () => {
    w().SpeechRecognition = FakeWakeRecognition;
    setWakeListening(true);
    expect(FakeWakeRecognition.instances).toHaveLength(1);
    expect(getWakeState().status).toBe("listening");
  });

  it("routes gain 1 to the local engine when local is chosen, and falls back to the browser when the engine is not ready", async () => {
    w().SpeechRecognition = FakeWakeRecognition;
    writeWakeEnginePref("local");
    setWakeListening(true, { probe: async () => null });
    // The browser recogniser must not open while the local engine is being checked.
    expect(FakeWakeRecognition.instances).toHaveLength(0);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(FakeWakeRecognition.instances).toHaveLength(1);
    expect(getWakeState().status).toBe("listening");
    expect(getWakeState().detail).toContain("The local speech engine is not ready");
    expect(getWakeState().detail).not.toContain("Gain is not applied");
  });
});
