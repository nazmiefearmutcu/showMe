/**
 * Voice: dictation and spoken replies in ASK. Three settings and one check:
 *   - wake phrase: an opt-in listener that starts one dictation when the phrase
 *     is heard (off by default; nothing listens until it is turned on);
 *   - microphone gain: a saved 0 to 2 gain, with a live level check;
 *   - text-to-speech voice: a voice the browser lists, or its default.
 * Speech runs in the webview's own recogniser and speech engine. Where the
 * browser offers neither, the section says so instead of showing a control
 * that does nothing.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Card, CardBody, CardHeader } from "@/design-system";
import {
  defaultRecorderFactory,
  getLastTranscribeTiming,
  probeVoiceStatus,
  subscribeTranscribeTiming,
  type TranscribeTiming,
  type VoiceStatus,
} from "@/lib/gained-dictation";
import {
  DEFAULT_WAKE_PHRASE,
  getWakeState,
  isDictationSupported,
  isSpeechOutputSupported,
  listSpeechVoiceNames,
  readTtsVoicePref,
  readWakePhrase,
  setWakeListening,
  speakText,
  subscribeWakeState,
  writeTtsVoicePref,
  writeWakePhrase,
  MAX_WAKE_PHRASE,
  readWakeEnabledPref,
  readWakeEnginePref,
  writeWakeEnginePref,
  type WakeEngine,
} from "@/lib/voice";
import {
  MIC_GAIN_MAX,
  MIC_GAIN_MIN,
  openMicGain,
  readMicGainPref,
  writeMicGainPref,
  type MicGainChain,
} from "@/lib/mic-gain";

const METER_MS = 100;

/**
 * The local speech engine line. The sidecar reports which engines this install can use
 * and the reason when none can; the pane shows that text as it is, with its check time.
 */
function engineLine(engine: VoiceStatus | null, checked: boolean): string {
  if (!checked) return "Checking the local speech engine…";
  if (engine === null) {
    return "The local speech engine cannot be reached (the sidecar is not running). Dictation uses the browser recogniser.";
  }
  const when = new Date(engine.checked_at);
  const stamp = Number.isNaN(when.getTime()) ? "" : ` Checked ${when.toLocaleTimeString()}.`;
  return `${engine.detail}${stamp}`;
}

/** The last measured local transcription. Shown only when a clip was actually timed. */
function timingLine(timing: TranscribeTiming): string {
  const when = new Date(timing.measuredAt);
  const stamp = Number.isNaN(when.getTime()) ? "" : ` Measured ${when.toLocaleTimeString()}.`;
  const model = timing.model ? ` with model ${timing.model}` : "";
  const clip = timing.clipBytes != null ? `, ${(timing.clipBytes / 1024).toFixed(0)} KB clip` : "";
  return `Last local transcription took ${Math.round(timing.elapsedMs)} ms${model}${clip}.${stamp}`;
}

function wakeMessage(status: string, detail: string | null, phrase: string): string {
  switch (status) {
    case "checking":
      return detail ?? "Checking the local speech engine…";
    case "listening":
      return `Listening for "${phrase}" while showMe is open.${detail ? ` ${detail}` : ""}`;
    case "local":
      return `Listening for "${phrase}" through the local speech engine while showMe is open.${
        detail ? ` ${detail}` : ""
      }`;
    case "unsupported":
      return detail ?? "Wake phrases are not available in this browser.";
    case "blocked":
      return detail ?? "Microphone access was refused.";
    case "stopped":
      return detail ?? "Wake listening stopped.";
    default:
      return "Off. Nothing is listened to until you turn this on.";
  }
}

export function VoiceSection() {
  const wake = useSyncExternalStore(subscribeWakeState, getWakeState, getWakeState);
  const [wakeOn, setWakeOn] = useState<boolean>(() => readWakeEnabledPref());
  const [phrase, setPhrase] = useState<string>(() => readWakePhrase());
  const [phraseDraft, setPhraseDraft] = useState<string>(() => readWakePhrase());
  const [gain, setGain] = useState<number>(() => readMicGainPref());
  const [wakeEngine, setWakeEngine] = useState<WakeEngine>(() => readWakeEnginePref());
  const [checking, setChecking] = useState(false);
  const [level, setLevel] = useState(0);
  const [checkNote, setCheckNote] = useState<string | null>(null);
  const [voice, setVoice] = useState<string>(() => readTtsVoicePref());
  const [voices] = useState<string[]>(() => listSpeechVoiceNames());
  const chainRef = useRef<MicGainChain | null>(null);
  const meterRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const checkTokenRef = useRef(0);

  const dictation = isDictationSupported();
  const speech = isSpeechOutputSupported();
  // Wake listening needs the browser recogniser or a recorder for the local engine.
  const [recordable] = useState<boolean>(() => defaultRecorderFactory() !== null);
  const wakeCapable = dictation || recordable;
  const [engine, setEngine] = useState<VoiceStatus | null>(null);
  const [engineChecked, setEngineChecked] = useState(false);
  const timing = useSyncExternalStore(
    subscribeTranscribeTiming,
    getLastTranscribeTiming,
    getLastTranscribeTiming,
  );

  useEffect(() => {
    let live = true;
    void probeVoiceStatus().then((status) => {
      if (!live) return;
      setEngine(status);
      setEngineChecked(true);
    });
    return () => {
      live = false;
    };
  }, []);

  const releaseCheck = () => {
    checkTokenRef.current += 1;
    if (meterRef.current) clearInterval(meterRef.current);
    meterRef.current = null;
    chainRef.current?.dispose();
    chainRef.current = null;
    setChecking(false);
    setLevel(0);
  };

  useEffect(() => releaseCheck, []);

  const toggleWake = (on: boolean) => {
    setWakeOn(on);
    setWakeListening(on);
  };

  const commitPhrase = () => {
    const saved = writeWakePhrase(phraseDraft);
    setPhrase(saved);
    setPhraseDraft(saved);
    if (wakeOn) setWakeListening(true);
  };

  const changeGain = (raw: number) => {
    setGain(writeMicGainPref(raw));
  };

  const changeWakeEngine = (next: WakeEngine) => {
    setWakeEngine(writeWakeEnginePref(next));
    if (wakeOn) setWakeListening(true);
  };

  const startCheck = async () => {
    releaseCheck();
    const token = checkTokenRef.current;
    setCheckNote(null);
    setChecking(true);
    const chain = await openMicGain(gain);
    if (token !== checkTokenRef.current) {
      chain?.dispose();
      return;
    }
    if (!chain) {
      setChecking(false);
      setCheckNote("No microphone is available here, or access was refused.");
      return;
    }
    chainRef.current = chain;
    meterRef.current = setInterval(() => setLevel(chain.level()), METER_MS);
  };

  const stopCheck = () => releaseCheck();

  const percent = Math.round(level * 100);

  return (
    <div className="prefs-voice" data-testid="prefs-voice">
      <Card>
        <CardHeader>Dictation</CardHeader>
        <CardBody>
          <p style={{ fontSize: 13, margin: 0 }}>
            {dictation
              ? "Dictate messages into ASK with the Dictate button. Speech is turned into text by this browser's recogniser; a dictated message is inserted into the draft and never sent."
              : "This browser has no speech recogniser, so dictation is not available here."}
          </p>
          <p
            role="status"
            data-testid="voice-engine-status"
            style={{ fontSize: 12, color: "var(--text-mute)", margin: "8px 0 0" }}
          >
            {engineLine(engine, engineChecked)}
          </p>
          {timing ? (
            <p
              data-testid="voice-transcribe-timing"
              style={{ fontSize: 12, color: "var(--text-mute)", margin: "4px 0 0" }}
            >
              {timingLine(timing)}
            </p>
          ) : null}
        </CardBody>
      </Card>

      <Card>
        <CardHeader>Wake phrase</CardHeader>
        <CardBody>
          <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <input
              type="checkbox"
              role="switch"
              aria-checked={wakeOn}
              checked={wakeOn}
              disabled={!wakeCapable}
              onChange={(e) => toggleWake(e.target.checked)}
            />
            <span>Listen for the wake phrase</span>
          </label>
          <div
            style={{
              display: "flex",
              gap: 8,
              alignItems: "end",
              marginTop: 10,
              flexWrap: "wrap",
            }}
          >
            <label style={{ display: "grid", gap: 4 }}>
              <span style={{ fontSize: 12, color: "var(--text-mute)" }}>Phrase</span>
              <input
                type="text"
                aria-label="Wake phrase"
                value={phraseDraft}
                maxLength={MAX_WAKE_PHRASE}
                placeholder={DEFAULT_WAKE_PHRASE}
                onChange={(e) => setPhraseDraft(e.target.value)}
                onBlur={commitPhrase}
                onKeyDown={(e) => {
                  if (e.key === "Enter") commitPhrase();
                }}
                style={{ font: "inherit", padding: "4px 6px", minWidth: 220 }}
              />
            </label>
          </div>
          <p
            role="status"
            style={{ fontSize: 12, color: "var(--text-mute)", margin: "8px 0 0" }}
          >
            {wakeCapable
              ? wakeMessage(wake.status, wake.detail, phrase)
              : "Not available: this browser has no speech recogniser and cannot record the microphone."}
          </p>
          <fieldset
            data-testid="voice-wake-engine"
            disabled={!wakeCapable}
            style={{ border: 0, padding: 0, margin: "10px 0 0", display: "grid", gap: 4 }}
          >
            <legend style={{ fontSize: 12, color: "var(--text-mute)", padding: 0 }}>
              Listener at microphone gain 1
            </legend>
            <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input
                type="radio"
                name="wake-engine"
                value="browser"
                checked={wakeEngine === "browser"}
                disabled={!dictation}
                onChange={() => changeWakeEngine("browser")}
              />
              <span>Browser recogniser</span>
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input
                type="radio"
                name="wake-engine"
                value="local"
                checked={wakeEngine === "local"}
                disabled={!recordable}
                onChange={() => changeWakeEngine("local")}
              />
              <span>Local speech engine (short clips, no browser recogniser needed)</span>
            </label>
          </fieldset>
          <p style={{ fontSize: 11, color: "var(--text-mute)", margin: "4px 0 0" }}>
            When the phrase is heard, showMe starts one dictation in ASK. It never sends a
            message on its own. At microphone gain 1 the browser recogniser listens, unless the
            local speech engine is chosen above. At any other gain the gained microphone is
            recorded in short clips and transcribed by the local speech engine; the browser
            recogniser cannot hear the gain. Without a ready engine, the browser recogniser is
            used and the status says so.
          </p>
        </CardBody>
      </Card>

      <Card>
        <CardHeader>Microphone gain</CardHeader>
        <CardBody>
          <label style={{ display: "grid", gap: 6, maxWidth: 360 }}>
            <span style={{ fontSize: 12, color: "var(--text-mute)" }}>
              Input gain:{" "}
              <span style={{ fontVariantNumeric: "tabular-nums" }}>{gain.toFixed(2)}×</span>
            </span>
            <input
              type="range"
              aria-label="Microphone gain"
              min={MIC_GAIN_MIN}
              max={MIC_GAIN_MAX}
              step={0.05}
              value={gain}
              onChange={(e) => changeGain(Number(e.target.value))}
            />
          </label>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              marginTop: 10,
              flexWrap: "wrap",
            }}
          >
            {checking ? (
              <button type="button" className="btn btn--ghost" onClick={stopCheck}>
                Stop microphone check
              </button>
            ) : (
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => void startCheck()}
              >
                Check microphone level
              </button>
            )}
            {checking ? (
              <span
                role="meter"
                aria-label="Microphone input level"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                style={{
                  display: "inline-block",
                  width: 160,
                  height: 8,
                  borderRadius: 4,
                  background: "var(--surface-2)",
                  overflow: "hidden",
                }}
              >
                <span
                  style={{
                    display: "block",
                    height: "100%",
                    width: `${percent}%`,
                    background: "var(--positive)",
                  }}
                />
              </span>
            ) : null}
          </div>
          {checkNote ? (
            <p
              role="status"
              style={{ fontSize: 12, color: "var(--text-mute)", margin: "8px 0 0" }}
            >
              {checkNote}
            </p>
          ) : null}
          <p style={{ fontSize: 11, color: "var(--text-mute)", margin: "6px 0 0" }}>
            The gain shapes this meter and the recording that dictation transcribes with
            the local speech engine. With no local engine installed, dictation uses the
            browser recogniser, which reads the microphone directly, and the gain is not
            applied to it.
          </p>
        </CardBody>
      </Card>

      <Card>
        <CardHeader>Spoken replies voice</CardHeader>
        <CardBody>
          {speech ? (
            <>
              <label style={{ display: "grid", gap: 6, maxWidth: 360 }}>
                <span style={{ fontSize: 12, color: "var(--text-mute)" }}>Voice</span>
                <select
                  aria-label="Spoken replies voice"
                  value={voice}
                  onChange={(e) => {
                    setVoice(e.target.value);
                    writeTtsVoicePref(e.target.value);
                  }}
                  style={{ font: "inherit", padding: "4px 6px" }}
                >
                  <option value="">System default</option>
                  {voice && !voices.includes(voice) ? (
                    <option value={voice}>{voice}</option>
                  ) : null}
                  {voices.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              {voices.length === 0 ? (
                <p style={{ fontSize: 12, color: "var(--text-mute)", margin: "6px 0 0" }}>
                  This browser lists no voices, so the default is used.
                </p>
              ) : null}
              <button
                type="button"
                className="btn btn--ghost"
                style={{ marginTop: 10 }}
                onClick={() => speakText("This is the showMe voice check.")}
              >
                Play a sample
              </button>
            </>
          ) : (
            <p style={{ fontSize: 13, margin: 0 }}>
              This browser has no speech engine, so spoken replies are not available here.
            </p>
          )}
        </CardBody>
      </Card>
    </div>
  );
}
