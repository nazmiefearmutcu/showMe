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
    const utterance = new w.SpeechSynthesisUtterance(clean);
    utterance.rate = 1;
    w.speechSynthesis.speak(utterance as unknown as SpeechSynthesisUtterance);
    return true;
  } catch {
    return false;
  }
}

interface SpeechSynthesisLike {
  cancel(): void;
  speak(u: SpeechSynthesisUtterance): void;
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
