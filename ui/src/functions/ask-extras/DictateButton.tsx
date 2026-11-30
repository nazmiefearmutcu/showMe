/**
 * Push-to-talk dictation for the ASK composer. Press once to listen, press
 * again to stop; the recogniser also stops on its own after a pause. Recognised
 * text goes to the caller, which inserts it into the draft for review. Nothing
 * is sent. The control is not rendered where the webview has no recogniser.
 *
 * Microphone gain: when the saved gain is not 1, dictation also opens the gain
 * chain (mic-gain.ts) and shows its level while listening. The recogniser reads
 * the microphone itself, so the gain shapes the meter, not the recognition.
 *
 * Wake phrase: when the wake listener hears its phrase (voice.ts), the button
 * starts one dictation, the same as a press. It never sends anything.
 */
import { useEffect, useRef, useState } from "react";
import {
  finalTranscript,
  speechRecognitionCtor,
  type SpeechRecognitionLike,
} from "@/lib/ask-dictation";
import { openMicGain, readMicGainPref, type MicGainChain, type MicGainDeps } from "@/lib/mic-gain";
import { WAKE_EVENT } from "@/lib/voice";

export interface DictateButtonProps {
  onText: (spoken: string) => void;
  disabled?: boolean;
  /** Test seam: a scope that carries SpeechRecognition. Defaults to window. */
  scope?: Record<string, unknown>;
  /** Test seam for the microphone and audio context used by the gain chain. */
  micDeps?: MicGainDeps;
  /** Test seam: the saved microphone gain (defaults to the Preferences value). */
  micGain?: number;
}

const METER_INTERVAL_MS = 100;

export function DictateButton({
  onText,
  disabled = false,
  scope,
  micDeps,
  micGain,
}: DictateButtonProps) {
  const [supported] = useState(() => speechRecognitionCtor(scope) !== null);
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [level, setLevel] = useState(0);
  const recognizerRef = useRef<SpeechRecognitionLike | null>(null);
  const chainRef = useRef<MicGainChain | null>(null);
  const meterRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const sessionRef = useRef(0);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  const stopMeter = () => {
    if (meterRef.current) clearInterval(meterRef.current);
    meterRef.current = null;
    setLevel(0);
  };

  const releaseChain = () => {
    stopMeter();
    chainRef.current?.dispose();
    chainRef.current = null;
  };

  useEffect(() => {
    return () => {
      sessionRef.current += 1;
      recognizerRef.current?.abort();
      recognizerRef.current = null;
      releaseChain();
    };
    // Cleanup runs once, on unmount only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const start = () => {
    const Ctor = speechRecognitionCtor(scope);
    if (!Ctor) return;
    const session = (sessionRef.current += 1);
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
      if (sessionRef.current !== session) return;
      recognizerRef.current = null;
      releaseChain();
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
      return;
    }

    const gain = micGain ?? readMicGainPref();
    if (gain !== 1) {
      void openMicGain(gain, micDeps).then((chain) => {
        if (!chain) return;
        if (sessionRef.current !== session || !recognizerRef.current) {
          chain.dispose();
          return;
        }
        chainRef.current = chain;
        meterRef.current = setInterval(() => {
          setLevel(chainRef.current?.level() ?? 0);
        }, METER_INTERVAL_MS);
      });
    }
  };

  const startRef = useRef(start);
  startRef.current = start;
  const listeningRef = useRef(listening);
  listeningRef.current = listening;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  // A heard wake phrase starts one dictation, unless one is already running.
  useEffect(() => {
    const onWake = () => {
      if (listeningRef.current || disabledRef.current) return;
      startRef.current();
    };
    window.addEventListener(WAKE_EVENT, onWake);
    return () => window.removeEventListener(WAKE_EVENT, onWake);
  }, []);

  if (!supported) return null;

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
      {listening && chainRef.current ? (
        <span
          role="meter"
          aria-label="Microphone input level"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(level * 100)}
          data-testid="ask-dictate-level"
          style={{
            display: "inline-block",
            width: 48,
            height: 6,
            borderRadius: 3,
            background: "var(--surface-2)",
            overflow: "hidden",
          }}
        >
          <span
            style={{
              display: "block",
              height: "100%",
              width: `${Math.round(level * 100)}%`,
              background: "var(--positive)",
            }}
          />
        </span>
      ) : null}
      {error ? (
        <span role="status" style={{ fontSize: 11, color: "var(--text-mute)" }}>
          {error}
        </span>
      ) : null}
    </span>
  );
}
