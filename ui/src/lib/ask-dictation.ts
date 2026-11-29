/**
 * Push-to-talk dictation for the ASK composer, built on the webview's Web
 * Speech API (SpeechRecognition / webkitSpeechRecognition) where it exists.
 *
 * No cloud key and no new dependency. Where the webview has no recogniser the
 * caller gets null and must hide the control: dictation is never faked.
 */

export interface SpeechResultLike {
  readonly isFinal?: boolean;
  readonly 0: { readonly transcript: string };
  readonly length: number;
}

export interface SpeechEventLike {
  readonly resultIndex: number;
  readonly results: ArrayLike<SpeechResultLike>;
}

export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: SpeechEventLike) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

export type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

/** The recogniser constructor from a global scope, or null when unsupported. */
export function speechRecognitionCtor(
  scope: Record<string, unknown> | undefined = typeof window === "undefined"
    ? undefined
    : (window as unknown as Record<string, unknown>),
): SpeechRecognitionCtor | null {
  if (!scope) return null;
  const ctor = scope.SpeechRecognition ?? scope.webkitSpeechRecognition;
  return typeof ctor === "function" ? (ctor as SpeechRecognitionCtor) : null;
}

/** Final transcript text from one recognition event (interim results are ignored). */
export function finalTranscript(event: SpeechEventLike): string {
  const parts: string[] = [];
  for (let i = event.resultIndex; i < event.results.length; i += 1) {
    const result = event.results[i];
    if (result && result.isFinal !== false && result[0]) {
      parts.push(result[0].transcript.trim());
    }
  }
  return parts.filter(Boolean).join(" ").trim();
}

/** Appends dictated text to a draft with a single separating space. */
export function appendDictation(draft: string, spoken: string): string {
  const addition = spoken.trim();
  if (!addition) return draft;
  if (!draft.trim()) return addition;
  return `${draft.replace(/\s+$/, "")} ${addition}`;
}
