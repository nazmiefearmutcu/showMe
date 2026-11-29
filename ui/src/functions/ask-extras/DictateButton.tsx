/**
 * Push-to-talk dictation for the ASK composer. Press once to listen, press
 * again to stop; the recogniser also stops on its own after a pause. Recognised
 * text goes to the caller, which inserts it into the draft for review. Nothing
 * is sent. The control is not rendered where the webview has no recogniser.
 */
import { useEffect, useRef, useState } from "react";
import {
  finalTranscript,
  speechRecognitionCtor,
  type SpeechRecognitionLike,
} from "@/lib/ask-dictation";

export interface DictateButtonProps {
  onText: (spoken: string) => void;
  disabled?: boolean;
  /** Test seam: a scope that carries SpeechRecognition. Defaults to window. */
  scope?: Record<string, unknown>;
}

export function DictateButton({ onText, disabled = false, scope }: DictateButtonProps) {
  const [supported] = useState(() => speechRecognitionCtor(scope) !== null);
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recognizerRef = useRef<SpeechRecognitionLike | null>(null);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  useEffect(() => {
    return () => {
      recognizerRef.current?.abort();
      recognizerRef.current = null;
    };
  }, []);

  if (!supported) return null;

  const start = () => {
    const Ctor = speechRecognitionCtor(scope);
    if (!Ctor) return;
    const recognizer = new Ctor();
    recognizer.lang =
      typeof navigator !== "undefined" && navigator.language ? navigator.language : "en-US";
    recognizer.continuous = false;
    recognizer.interimResults = false;
    recognizer.onresult = (event) => {
      const spoken = finalTranscript(event);
      if (spoken) onTextRef.current(spoken);
    };
    recognizer.onerror = (event) => {
      setError(
        event.error === "not-allowed" || event.error === "service-not-allowed"
          ? "Microphone access was refused, so nothing was dictated."
          : event.error === "no-speech"
            ? "No speech was heard."
            : `Dictation stopped (${event.error}).`,
      );
      setListening(false);
    };
    recognizer.onend = () => {
      recognizerRef.current = null;
      setListening(false);
    };
    recognizerRef.current = recognizer;
    setError(null);
    try {
      recognizer.start();
      setListening(true);
    } catch {
      recognizerRef.current = null;
      setListening(false);
      setError("Dictation could not start in this window.");
    }
  };

  const toggle = () => {
    if (listening) {
      recognizerRef.current?.stop();
      return;
    }
    start();
  };

  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
      <button
        type="button"
        className="btn btn--ghost"
        onClick={toggle}
        disabled={disabled}
        aria-pressed={listening}
        aria-label={listening ? "Stop dictation" : "Dictate message"}
        title={listening ? "Stop dictation" : "Dictate one message into the composer"}
        data-testid="ask-dictate"
      >
        {listening ? "Listening…" : "Dictate"}
      </button>
      {error ? (
        <span role="status" style={{ fontSize: 11, color: "var(--text-mute)" }}>
          {error}
        </span>
      ) : null}
    </span>
  );
}
