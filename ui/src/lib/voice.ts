/**
 * Voice for ASK: dictation into the composer and spoken replies.
 *
 * Both use the browser's own Web Speech API (SpeechRecognition and
 * speechSynthesis). No package is added. Where the API is missing, every
 * function reports "unsupported" and the ASK controls are not rendered.
 *
 * Honesty: the recogniser is the browser's. In some browsers it sends audio to
 * the browser vendor's speech service, so dictation is opt-in: the microphone
 * starts only when the user presses the button, and stops on its own at the end
 * of an utterance. Nothing is recorded or stored by showMe.
 */
import { MIC_GAIN_DEFAULT, readMicGainPref } from "./mic-gain";
import { startLocalWakeListener, type LocalWakeDeps } from "./wake-local";

/** Minimal shape of the recogniser we use. The DOM typings do not include it. */
export interface RecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: RecognitionResultEvent) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

export interface RecognitionResultEvent {
  resultIndex: number;
  results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
}

type RecognitionCtor = new () => RecognitionLike;

export interface DictationCallbacks {
  /** Called with each final transcript. Interim text is ignored on purpose. */
  onFinal: (text: string) => void;
  /** Called with a short human message when the recogniser fails. */
  onError: (message: string) => void;
  /** Called once when recognition ends, for any reason. */
  onEnd: () => void;
}

export interface DictationHandle {
  stop: () => void;
}

const SPOKEN_KEY = "showme.ask.spokenReplies";

function win(): Record<string, unknown> | null {
  return typeof window === "undefined"
    ? null
    : (window as unknown as Record<string, unknown>);
}

/** The recogniser constructor, or null when this browser has none. */
export function getRecognitionCtor(): RecognitionCtor | null {
  const w = win();
  if (!w) return null;
  const ctor = (w.SpeechRecognition ?? w.webkitSpeechRecognition) as
    RecognitionCtor | undefined;
  return typeof ctor === "function" ? ctor : null;
}

export function isDictationSupported(): boolean {
  return getRecognitionCtor() !== null;
}

export function isSpeechOutputSupported(): boolean {
  const w = win();
  return (
    w !== null &&
    "speechSynthesis" in w &&
    typeof w.SpeechSynthesisUtterance === "function" &&
    w.speechSynthesis !== undefined
  );
}

/** A short, honest message for a recogniser error code. */
export function dictationErrorMessage(code: string): string {
  switch (code) {
    case "not-allowed":
    case "service-not-allowed":
      return "Microphone access was refused. Allow it in the system settings to dictate.";
    case "no-speech":
      return "No speech was heard. Press the microphone to try again.";
    case "audio-capture":
      return "No microphone was found.";
    case "network":
      return "The browser speech service could not be reached.";
    case "aborted":
      return "Dictation stopped.";
    default:
      return `Dictation failed (${code}).`;
  }
}

/**
 * Starts one dictation session. Returns null when unsupported. A start that
 * throws reports through onError and returns a handle that does nothing.
 */
export function startDictation(
  callbacks: DictationCallbacks,
  lang = "en-US",
): DictationHandle | null {
  const Ctor = getRecognitionCtor();
  if (!Ctor) return null;
  let rec: RecognitionLike;
  try {
    rec = new Ctor();
  } catch {
    callbacks.onError("Dictation is not available in this browser.");
    callbacks.onEnd();
    return { stop: () => undefined };
  }
  rec.lang = lang;
  rec.continuous = false;
  rec.interimResults = false;
  rec.onresult = (event) => {
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const result = event.results[i];
      if (!result || !result.isFinal) continue;
      const text = result[0]?.transcript?.trim() ?? "";
      if (text) callbacks.onFinal(text);
    }
  };
  rec.onerror = (event) => callbacks.onError(dictationErrorMessage(event.error));
  rec.onend = () => callbacks.onEnd();
  try {
    rec.start();
  } catch (err) {
    callbacks.onError(err instanceof Error ? err.message : "Dictation could not start.");
    callbacks.onEnd();
    return { stop: () => undefined };
  }
  return {
    stop: () => {
      try {
        rec.stop();
      } catch {
        // Already stopped: nothing to do.
      }
    },
  };
}

/** Speaks text with the browser voice, replacing anything already queued. False when unsupported. */
export function speakText(text: string): boolean {
  if (!isSpeechOutputSupported()) return false;
  const clean = text.trim();
  if (!clean) return false;
  const w = win() as unknown as {
    speechSynthesis: SpeechSynthesisLike;
    SpeechSynthesisUtterance: new (t: string) => { rate: number };
  };
  try {
    w.speechSynthesis.cancel();
    const utterance = new w.SpeechSynthesisUtterance(clean) as { rate: number; voice?: unknown };
    utterance.rate = 1;
    const chosen = readTtsVoicePref();
    if (chosen) {
      const match = (w.speechSynthesis.getVoices?.() ?? []).find((v) => v.name === chosen);
      if (match) utterance.voice = match;
    }
    w.speechSynthesis.speak(utterance as unknown as SpeechSynthesisUtterance);
    return true;
  } catch {
    return false;
  }
}

interface SpeechSynthesisLike {
  cancel(): void;
  speak(u: SpeechSynthesisUtterance): void;
  getVoices?: () => Array<{ name: string }>;
}

export function stopSpeaking(): void {
  if (!isSpeechOutputSupported()) return;
  try {
    (win() as unknown as { speechSynthesis: SpeechSynthesisLike }).speechSynthesis.cancel();
  } catch {
    // Nothing to stop.
  }
}

/**
 * Reduces a Markdown answer to plain sentences for the speech engine, so it
 * does not read out asterisks, link syntax or code fences.
 */
export function plainTextForSpeech(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/[*_~>|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The saved spoken-replies preference. Storage errors read as off. */
export function readSpokenRepliesPref(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(SPOKEN_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeSpokenRepliesPref(on: boolean): void {
  try {
    if (typeof localStorage !== "undefined")
      localStorage.setItem(SPOKEN_KEY, on ? "1" : "0");
  } catch {
    // Private mode or blocked storage: the toggle still works for this view.
  }
}

// ---------------------------------------------------------------------------
// Voice settings: TTS voice, wake phrase, and the wake listener.
// ---------------------------------------------------------------------------

export const WAKE_ENABLED_KEY = "showme.voice.wakeEnabled";
export const WAKE_PHRASE_KEY = "showme.voice.wakePhrase";
export const TTS_VOICE_KEY = "showme.voice.ttsVoice";
export const WAKE_ENGINE_KEY = "showme.voice.wakeEngine";
/**
 * Which listener hears the wake phrase at microphone gain 1. "browser" (the default)
 * uses the webview recogniser; "local" uses the local speech engine in short clips,
 * for webviews whose recogniser is missing or unreliable. Other gains always use the
 * local engine (the recogniser cannot hear the gain).
 */
export type WakeEngine = "browser" | "local";
/** Window event fired when the wake phrase is heard. Composer listeners start dictation. */
export const WAKE_EVENT = "showme:voice-wake";
export const DEFAULT_WAKE_PHRASE = "hey showme";
export const MAX_WAKE_PHRASE = 40;

/** Consecutive recogniser restarts without a useful session before listening stops. */
const MAX_FAST_RESTARTS = 5;
/** A session that ran at least this long counts as healthy, not as a failure. */
const HEALTHY_SESSION_MS = 5_000;
const RESTART_DELAY_MS = 400;

/**
 * off: not listening. checking: probing the local engine before starting.
 * listening: the browser recogniser is open. local: short gained clips are being
 * transcribed by the local speech engine. unsupported / blocked / stopped: with a reason.
 */
export type WakeStatus =
  | "off"
  | "checking"
  | "listening"
  | "local"
  | "unsupported"
  | "blocked"
  | "stopped";

/** Lower-cases, drops punctuation and collapses spaces so phrases compare fairly. */
export function normalizeWakePhrase(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_WAKE_PHRASE)
    .trim();
}

/** True when the spoken text contains the phrase as whole words. */
export function wakePhraseHeard(transcript: string, phrase: string): boolean {
  const target = normalizeWakePhrase(phrase);
  if (!target) return false;
  const heard = normalizeWakePhrase(transcript);
  if (!heard) return false;
  return ` ${heard} `.includes(` ${target} `);
}

export function readWakePhrase(): string {
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(WAKE_PHRASE_KEY);
    const clean = raw ? normalizeWakePhrase(raw) : "";
    return clean || DEFAULT_WAKE_PHRASE;
  } catch {
    return DEFAULT_WAKE_PHRASE;
  }
}

export function writeWakePhrase(raw: string): string {
  const clean = normalizeWakePhrase(raw) || DEFAULT_WAKE_PHRASE;
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(WAKE_PHRASE_KEY, clean);
  } catch {
    // Blocked storage: the phrase still applies until reload.
  }
  return clean;
}

/** Wake listening is opt-in. Storage errors read as off. */
export function readWakeEnabledPref(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(WAKE_ENABLED_KEY) === "1";
  } catch {
    return false;
  }
}

function writeWakeEnabledPref(on: boolean): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(WAKE_ENABLED_KEY, on ? "1" : "0");
  } catch {
    // Blocked storage: the toggle still works for this view.
  }
}

/** The wake listener at gain 1. Storage errors and unknown values read as "browser". */
export function readWakeEnginePref(): WakeEngine {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(WAKE_ENGINE_KEY) === "local"
      ? "local"
      : "browser";
  } catch {
    return "browser";
  }
}

/** Saves the wake listener choice and returns the value that was saved. */
export function writeWakeEnginePref(engine: WakeEngine): WakeEngine {
  const saved: WakeEngine = engine === "local" ? "local" : "browser";
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(WAKE_ENGINE_KEY, saved);
  } catch {
    // Blocked storage: the choice applies to this view only.
  }
  return saved;
}

export interface WakeListenerOptions {
  phrase: string;
  onWake: (phrase: string) => void;
  onStatus?: (status: WakeStatus, detail?: string) => void;
  lang?: string;
  /** Test seam; defaults to the browser recogniser (null when unsupported). */
  ctor?: RecognitionCtor | null;
}

export interface WakeHandle {
  stop: () => void;
}

/**
 * Keeps a continuous recogniser open and calls onWake when the phrase is
 * heard. The browser ends continuous sessions on its own (after silence), so
 * the listener restarts itself. Repeated fast failures stop it with an honest
 * status instead of looping forever.
 */
export function startWakeListener(opts: WakeListenerOptions): WakeHandle | null {
  const Ctor = opts.ctor === undefined ? getRecognitionCtor() : opts.ctor;
  if (!Ctor) {
    opts.onStatus?.("unsupported", "Wake phrases need the browser speech recogniser.");
    return null;
  }
  const phrase = normalizeWakePhrase(opts.phrase) || DEFAULT_WAKE_PHRASE;
  let stopped = false;
  let failures = 0;
  let startedAt = 0;
  let rec: RecognitionLike | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const launch = (): void => {
    if (stopped) return;
    let r: RecognitionLike;
    try {
      r = new Ctor();
    } catch {
      stopped = true;
      opts.onStatus?.("unsupported", "The browser speech recogniser could not be created.");
      return;
    }
    r.lang = opts.lang ?? "en-US";
    r.continuous = true;
    r.interimResults = false;
    r.onresult = (event) => {
      failures = 0;
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        if (!result || !result.isFinal) continue;
        const text = result[0]?.transcript ?? "";
        if (wakePhraseHeard(text, phrase)) {
          opts.onWake(phrase);
          return;
        }
      }
    };
    r.onerror = (event) => {
      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        stopped = true;
        opts.onStatus?.("blocked", dictationErrorMessage(event.error));
      }
    };
    r.onend = () => {
      rec = null;
      if (stopped) return;
      if (Date.now() - startedAt >= HEALTHY_SESSION_MS) failures = 0;
      failures += 1;
      if (failures > MAX_FAST_RESTARTS) {
        stopped = true;
        opts.onStatus?.(
          "stopped",
          "The browser keeps ending the listener. Turn wake phrases off and on to try again.",
        );
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        launch();
      }, RESTART_DELAY_MS);
    };
    rec = r;
    startedAt = Date.now();
    try {
      r.start();
      opts.onStatus?.("listening");
    } catch {
      rec = null;
      stopped = true;
      opts.onStatus?.("stopped", "The microphone listener could not start.");
    }
  };

  launch();
  return {
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      try {
        rec?.abort();
      } catch {
        // Already stopped.
      }
      rec = null;
      opts.onStatus?.("off");
    },
  };
}

interface WakeState {
  status: WakeStatus;
  detail: string | null;
}

let wakeState: WakeState = { status: "off", detail: null };
let wakeHandle: WakeHandle | null = null;
/** Bumped on every on/off change, so a late engine probe cannot start a listener the user turned off. */
let wakeToken = 0;
const wakeListeners = new Set<() => void>();

export function getWakeState(): WakeState {
  return wakeState;
}

export function subscribeWakeState(cb: () => void): () => void {
  wakeListeners.add(cb);
  return () => {
    wakeListeners.delete(cb);
  };
}

function setWakeState(status: WakeStatus, detail: string | null = null): void {
  wakeState = { status, detail };
  for (const cb of wakeListeners) cb();
}

function dispatchWake(heard: string): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(WAKE_EVENT, { detail: { phrase: heard } }));
  }
}

/**
 * The browser recogniser route. `note` explains why the browser route is used
 * instead of the local engine (the gain is then not applied); it is shown only
 * while listening.
 */
function startBrowserWake(phrase: string, note: string | null): void {
  wakeHandle = startWakeListener({
    phrase,
    onWake: dispatchWake,
    onStatus: (status, detail) =>
      setWakeState(status, detail ?? (status === "listening" ? note : null)),
  });
}

/**
 * The local engine route: gained clips transcribed by the sidecar. When the
 * engine is not ready, the browser recogniser is used if the browser has one
 * (with a note that the gain is not applied); otherwise wake is unsupported.
 */
function startLocalWake(
  token: number,
  phrase: string,
  browserAvailable: boolean,
  deps: Partial<LocalWakeDeps> | undefined,
): void {
  wakeHandle = startLocalWakeListener({
    matches: (text) => wakePhraseHeard(text, phrase),
    onWake: () => dispatchWake(phrase),
    onStatus: (status, detail) => {
      if (token !== wakeToken) return;
      setWakeState(status === "listening" ? "local" : status, detail ?? null);
    },
    onUnavailable: (detail) => {
      if (token !== wakeToken) return;
      wakeHandle = null;
      if (browserAvailable) {
        const atUnitGain = readMicGainPref() === MIC_GAIN_DEFAULT;
        startBrowserWake(
          phrase,
          atUnitGain
            ? `The local speech engine is not ready: ${detail} The browser recogniser read the microphone instead.`
            : `Gain is not applied: ${detail} The browser recogniser read the microphone directly.`,
        );
      } else {
        setWakeState(
          "unsupported",
          `Wake phrases need the browser speech recogniser or a local speech engine. ${detail}`,
        );
      }
    },
    deps,
  });
}

/**
 * Turns wake listening on or off and saves the choice. With the microphone gain
 * at 1, a browser recogniser and the "browser" listener choice, the browser listens
 * (as before). With a gain other than 1, no browser recogniser, or the "local"
 * listener choice, the gained clips go to the local speech engine. `localDeps` is a
 * test seam for the engine, microphone and recorder.
 */
export function setWakeListening(on: boolean, localDeps?: Partial<LocalWakeDeps>): void {
  wakeHandle?.stop();
  wakeHandle = null;
  wakeToken += 1;
  const token = wakeToken;
  writeWakeEnabledPref(on);
  if (!on) {
    setWakeState("off");
    return;
  }
  const phrase = readWakePhrase();
  const browserAvailable = isDictationSupported();
  const browserListens =
    browserAvailable &&
    readMicGainPref() === MIC_GAIN_DEFAULT &&
    readWakeEnginePref() === "browser";
  if (browserListens) {
    startBrowserWake(phrase, null);
    return;
  }
  startLocalWake(token, phrase, browserAvailable, localDeps);
}

/** Called once at start-up: resumes wake listening if the user turned it on. */
export function initVoiceWake(): void {
  if (readWakeEnabledPref()) setWakeListening(true);
}

/** Test seam: forgets the running listener and state. */
export function __resetVoiceWakeForTests(): void {
  wakeToken += 1;
  wakeHandle?.stop();
  wakeHandle = null;
  wakeState = { status: "off", detail: null };
  wakeListeners.clear();
}

// ---- TTS voice choice ----------------------------------------------------

export function readTtsVoicePref(): string {
  try {
    return typeof localStorage === "undefined" ? "" : localStorage.getItem(TTS_VOICE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function writeTtsVoicePref(name: string): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (name) localStorage.setItem(TTS_VOICE_KEY, name);
    else localStorage.removeItem(TTS_VOICE_KEY);
  } catch {
    // Blocked storage: the default voice is used.
  }
}

/** Installed speech voices, by name. Empty when the browser lists none. */
export function listSpeechVoiceNames(): string[] {
  try {
    const syn = (win() as unknown as { speechSynthesis?: SpeechSynthesisLike } | null)
      ?.speechSynthesis;
    if (!syn || typeof syn.getVoices !== "function") return [];
    const names = syn.getVoices().map((v) => v.name).filter((n): n is string => Boolean(n));
    return Array.from(new Set(names));
  } catch {
    return [];
  }
}
