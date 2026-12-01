/**
 * Push-to-talk dictation for the ASK composer. Press once to listen, press
 * again to stop; the recogniser also stops on its own after a pause. Recognised
 * text goes to the caller, which inserts it into the draft for review. Nothing
 * is sent. The control is not rendered where the webview has neither a
 * recogniser nor a recorder.
 *
 * Microphone gain has two paths:
 *  - gain 1: the browser recogniser reads the microphone (as before).
 *  - gain not 1: the gained stream (mic-gain.ts) is recorded and the clip is
 *    transcribed by the local speech engine (gained-dictation.ts). The level
 *    meter shows the gained signal while recording. When no engine is
 *    installed, the browser recogniser is used instead and a note says the gain
 *    was not applied. Nothing is ever faked.
 *
 * Wake phrase: when the wake listener hears its phrase (voice.ts), the button
 * starts one dictation, the same as a press. It never sends anything.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  finalTranscript,
  speechRecognitionCtor,
  type SpeechRecognitionLike,
} from "@/lib/ask-dictation";
import {
  defaultGainedDeps,
  recognitionLanguage,
  type GainedDeps,
  type RecorderLike,
} from "@/lib/gained-dictation";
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
  /** Test seam: the gained-recording path (status probe, transcription, recorder). */
  gainedDeps?: GainedDeps;
}

const METER_INTERVAL_MS = 100;
const GAIN_NOT_APPLIED =
  "Gain is not applied: no local speech engine is installed, so the browser recogniser read the microphone directly.";
const GAIN_NOT_CHECKED =
  "Gain is not applied: the speech engine status could not be read, so the browser recogniser read the microphone directly.";
const RECORDING_TIMESLICE_MS = 1000;

export function DictateButton({
  onText,
  disabled = false,
  scope,
  micDeps,
  micGain,
  gainedDeps,
}: DictateButtonProps) {
  const gained = useMemo(() => gainedDeps ?? defaultGainedDeps(), [gainedDeps]);
  const [supported] = useState(
    () => speechRecognitionCtor(scope) !== null || gained.recorderFactory !== null,
  );
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [level, setLevel] = useState(0);
  const listeningRef = useRef(false);
  const recognizerRef = useRef<SpeechRecognitionLike | null>(null);
  const recorderRef = useRef<RecorderLike | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const chainRef = useRef<MicGainChain | null>(null);
  const meterRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const sessionRef = useRef(0);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  const setActive = (on: boolean) => {
    listeningRef.current = on;
    setListening(on);
  };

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
      const recorder = recorderRef.current;
      recorderRef.current = null;
      if (recorder) {
        recorder.onstop = null;
        try {
          recorder.stop();
        } catch {
          // Already stopped.
        }
      }
      releaseChain();
    };
    // Cleanup runs once, on unmount only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const beginRecognizer = (session: number, note: string | null) => {
    const Ctor = speechRecognitionCtor(scope);
    if (!Ctor) {
      setActive(false);
      setError("Dictation could not start in this window.");
      return;
    }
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
      setActive(false);
    };
    recognizer.onend = () => {
      if (sessionRef.current !== session) return;
      recognizerRef.current = null;
      setActive(false);
    };
    recognizerRef.current = recognizer;
    setError(null);
    setNotice(note);
    try {
      recognizer.start();
      setActive(true);
    } catch {
      recognizerRef.current = null;
      setActive(false);
      setError("Dictation could not start in this window.");
    }
  };

  const finishRecording = async (session: number, mime: string) => {
    const chunks = chunksRef.current;
    chunksRef.current = [];
    recorderRef.current = null;
    releaseChain();
    setActive(false);
    if (sessionRef.current !== session) return;
    if (chunks.length === 0) {
      setError("No audio was recorded.");
      return;
    }
    setTranscribing(true);
    const language = recognitionLanguage(
      typeof navigator !== "undefined" ? navigator.language : undefined,
    );
    const result = await gained.transcribe(new Blob(chunks, { type: mime }), language);
    setTranscribing(false);
    if (sessionRef.current !== session) return;
    if (result.state === "ok" && result.text) {
      setError(null);
      onTextRef.current(result.text);
    } else if (result.state === "no_speech") {
      setError("No speech was heard.");
    } else {
      setError(result.error ?? "Transcription did not complete.");
    }
  };

  const beginRecording = async (session: number, gain: number) => {
    const mime = gained.mimeType();
    const factory = gained.recorderFactory;
    if (!mime || !factory) {
      beginRecognizer(session, GAIN_NOT_APPLIED);
      return;
    }
    const chain = await openMicGain(gain, micDeps);
    if (sessionRef.current !== session) {
      chain?.dispose();
      return;
    }
    if (!chain || !chain.stream) {
      chain?.dispose();
      beginRecognizer(session, GAIN_NOT_APPLIED);
      return;
    }
    let recorder: RecorderLike;
    try {
      recorder = factory(chain.stream, mime);
    } catch {
      chain.dispose();
      setActive(false);
      setError("Recording could not start in this window.");
      return;
    }
    chainRef.current = chain;
    chunksRef.current = [];
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunksRef.current.push(event.data);
    };
    recorder.onstop = () => {
      void finishRecording(session, mime);
    };
    recorderRef.current = recorder;
    meterRef.current = setInterval(() => {
      setLevel(chainRef.current?.level() ?? 0);
    }, METER_INTERVAL_MS);
    setError(null);
    setNotice(null);
    try {
      recorder.start(RECORDING_TIMESLICE_MS);
      setActive(true);
    } catch {
      releaseChain();
      recorderRef.current = null;
      setActive(false);
      setError("Recording could not start in this window.");
    }
  };

  const start = () => {
    if (listeningRef.current) return;
    const session = (sessionRef.current += 1);
    const gain = micGain ?? readMicGainPref();
    setActive(true);
    setError(null);
    if (gain === 1 || gained.recorderFactory === null) {
      beginRecognizer(session, null);
      return;
    }
    // The engine probe runs first; a press stopped during the probe cancels it.
    void gained.probe().then((status) => {
      if (sessionRef.current !== session) return;
      if (status?.available) {
        void beginRecording(session, gain);
      } else {
        // A null status means the sidecar could not be asked, which is not the
        // same as "no engine installed": say so.
        beginRecognizer(session, status ? GAIN_NOT_APPLIED : GAIN_NOT_CHECKED);
      }
    });
  };

  const stop = () => {
    if (recorderRef.current) {
      recorderRef.current.stop();
      return;
    }
    if (recognizerRef.current) {
      recognizerRef.current.stop();
      return;
    }
    // Stopped while the engine probe was still pending.
    sessionRef.current += 1;
    setActive(false);
  };

  const startRef = useRef(start);
  startRef.current = start;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const transcribingRef = useRef(transcribing);
  transcribingRef.current = transcribing;

  // A heard wake phrase starts one dictation, unless one is already running.
  useEffect(() => {
    const onWake = () => {
      if (listeningRef.current || disabledRef.current || transcribingRef.current) return;
      startRef.current();
    };
    window.addEventListener(WAKE_EVENT, onWake);
    return () => window.removeEventListener(WAKE_EVENT, onWake);
  }, []);

  if (!supported) return null;

  const toggle = () => {
    if (listening) {
      stop();
      return;
    }
    start();
  };

  const message = error ?? notice;
  const label = listening ? "Listening…" : transcribing ? "Transcribing…" : "Dictate";

  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
      <button
        type="button"
        className="btn btn--ghost"
        onClick={toggle}
        disabled={disabled || transcribing}
        aria-pressed={listening}
        aria-label={listening ? "Stop dictation" : "Dictate message"}
        title={listening ? "Stop dictation" : "Dictate one message into the composer"}
        data-testid="ask-dictate"
      >
        {label}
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
      {message ? (
        <span role="status" style={{ fontSize: 11, color: "var(--text-mute)" }}>
          {message}
        </span>
      ) : null}
    </span>
  );
}
