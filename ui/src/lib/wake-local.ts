/**
 * Wake listening through the local speech engine. Used when the browser
 * recogniser cannot hear the gained microphone (Preferences gain is not 1), or
 * when the webview has no recogniser at all.
 *
 * The microphone is recorded in short back-to-back clips (gained through
 * mic-gain.ts). Each clip is sent to the sidecar's local engine
 * (POST /api/voice/transcribe, see gained-dictation.ts) and the transcript is
 * checked for the wake phrase. Honesty rules:
 *  - a cloud-only setup (the OpenAI tier) never starts this listener, because it
 *    would send the microphone to a cloud service every few seconds;
 *  - when no local engine is ready, the caller is told why and decides the
 *    fallback; nothing is listened to silently;
 *  - clips are transcribed one at a time. Clips that arrive while the engine is
 *    busy wait in a short queue; the oldest is dropped (and counted in the status)
 *    when the queue is full, so the listener never falls silently behind.
 */
import {
  defaultRecorderFactory,
  pickRecorderMime,
  probeVoiceStatus,
  recognitionLanguage,
  transcribeClip,
  type RecorderFactory,
  type RecorderLike,
  type TranscribeResult,
  type VoiceStatus,
} from "./gained-dictation";
import { openMicGain, readMicGainPref, type MicGainChain } from "./mic-gain";

export const LOCAL_CLIP_MS = 3000;
const MAX_PENDING_CLIPS = 2;
const MAX_ENGINE_FAILURES = 3;
const TAIL_WORDS = 6;
const RECORDER_TIMESLICE_MS = 1000;
/** The sidecar engine that sends clips to a cloud service; never used for wake listening. */
const CLOUD_ENGINE = "openai-whisper-api";

export type LocalWakeStatus = "checking" | "listening" | "stopped" | "blocked";

export interface LocalWakeDeps {
  probe: () => Promise<VoiceStatus | null>;
  transcribe: (blob: Blob, language: string) => Promise<TranscribeResult>;
  recorderFactory: RecorderFactory | null;
  mimeType: () => string | null;
  openMic: (gain: number) => Promise<MicGainChain | null>;
  /** The saved gain, read again before each clip so a change applies without a restart. */
  gain: () => number;
  language: () => string;
  clipMs: number;
}

export interface LocalWakeOptions {
  /** True when the transcript contains the wake phrase. */
  matches: (transcript: string) => boolean;
  onWake: () => void;
  onStatus: (status: LocalWakeStatus, detail?: string) => void;
  /** The local engine is not ready (or this browser cannot record). Nothing is listening. */
  onUnavailable: (detail: string) => void;
  deps?: Partial<LocalWakeDeps>;
}

export interface LocalWakeHandle {
  stop: () => void;
}

export function defaultLocalWakeDeps(): LocalWakeDeps {
  return {
    probe: probeVoiceStatus,
    // Wake clips never go to the OpenAI tier: the listener says the microphone stays local.
    transcribe: (blob, language) =>
      transcribeClip(blob, language, undefined, { localOnly: true }),
    recorderFactory: defaultRecorderFactory(),
    mimeType: () => pickRecorderMime(),
    openMic: (gain) => openMicGain(gain),
    gain: readMicGainPref,
    language: () =>
      recognitionLanguage(
        typeof navigator !== "undefined" ? navigator.language : undefined,
      ),
    clipMs: LOCAL_CLIP_MS,
  };
}

/** The last few words of a transcript, carried into the next clip so a phrase split across two clips is still heard. */
function tailOf(text: string): string {
  return text.trim().split(/\s+/).slice(-TAIL_WORDS).join(" ");
}

/** Describes why the local engine cannot serve wake listening. */
function unavailableDetail(status: VoiceStatus | null): string {
  if (!status) return "The speech engine status could not be read.";
  const localReady = status.engines.some((e) => e !== CLOUD_ENGINE);
  if (!status.available || !localReady) {
    const cloudNote = status.engines.includes(CLOUD_ENGINE)
      ? " Wake listening does not use the OpenAI tier, because it would send the microphone to a cloud service."
      : "";
    return `${status.detail}${cloudNote}`;
  }
  return status.detail;
}

/** Starts the local wake listener. Status is reported through the callbacks; start never throws. */
export function startLocalWakeListener(opts: LocalWakeOptions): LocalWakeHandle {
  const deps: LocalWakeDeps = { ...defaultLocalWakeDeps(), ...opts.deps };
  let stopped = false;
  let chain: MicGainChain | null = null;
  let recorder: RecorderLike | null = null;
  let clipTimer: ReturnType<typeof setTimeout> | null = null;
  let mime: string | null = null;
  const pending: Blob[] = [];
  let busy = false;
  let failures = 0;
  let skipped = 0;
  let tail = "";

  const teardown = (): void => {
    if (clipTimer) clearTimeout(clipTimer);
    clipTimer = null;
    const active = recorder;
    recorder = null;
    if (active) {
      active.onstop = null;
      try {
        active.stop();
      } catch {
        // Already stopped.
      }
    }
    chain?.dispose();
    chain = null;
    pending.length = 0;
  };

  const fail = (detail: string): void => {
    stopped = true;
    teardown();
    opts.onStatus("stopped", detail);
  };

  const drain = async (): Promise<void> => {
    if (busy || stopped) return;
    const blob = pending.shift();
    if (!blob) return;
    busy = true;
    const result = await deps.transcribe(blob, deps.language());
    busy = false;
    if (stopped) return;
    if (result.state === "unavailable" || result.state === "error") {
      failures += 1;
      if (failures >= MAX_ENGINE_FAILURES) {
        fail(
          `The local speech engine failed ${MAX_ENGINE_FAILURES} times in a row: ${
            result.error ?? "no detail was given"
          }`,
        );
        return;
      }
    } else {
      failures = 0;
    }
    if (result.state === "ok" && result.text) {
      const joined = `${tail} ${result.text}`.trim();
      if (opts.matches(joined)) {
        tail = "";
        opts.onWake();
      } else {
        tail = tailOf(result.text);
      }
    } else if (result.state === "no_speech") {
      tail = "";
    }
    void drain();
  };

  const enqueue = (blob: Blob): void => {
    if (stopped) return;
    pending.push(blob);
    while (pending.length > MAX_PENDING_CLIPS) {
      pending.shift();
      skipped += 1;
      opts.onStatus(
        "listening",
        `Falling behind: ${skipped} clip(s) skipped while the engine transcribes.`,
      );
    }
    void drain();
  };

  const cycle = (): void => {
    if (stopped || !chain || !chain.stream || !mime || !deps.recorderFactory) return;
    chain.setGain(deps.gain());
    const chunks: Blob[] = [];
    const clipMime = mime;
    let rec: RecorderLike;
    try {
      rec = deps.recorderFactory(chain.stream, clipMime);
    } catch {
      fail("Recording could not start in this window.");
      return;
    }
    rec.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data);
    };
    rec.onstop = () => {
      if (recorder === rec) recorder = null;
      if (chunks.length > 0) enqueue(new Blob(chunks, { type: clipMime }));
      cycle();
    };
    recorder = rec;
    try {
      rec.start(RECORDER_TIMESLICE_MS);
    } catch {
      fail("Recording could not start in this window.");
      return;
    }
    clipTimer = setTimeout(() => {
      clipTimer = null;
      try {
        rec.stop();
      } catch {
        fail("Recording stopped unexpectedly.");
      }
    }, deps.clipMs);
  };

  const start = async (): Promise<void> => {
    opts.onStatus("checking", "Checking the local speech engine…");
    const status = await deps.probe();
    if (stopped) return;
    const localReady = (status?.engines ?? []).some((e) => e !== CLOUD_ENGINE);
    if (!status || !status.available || !localReady) {
      stopped = true;
      opts.onUnavailable(unavailableDetail(status));
      return;
    }
    mime = deps.mimeType();
    if (!mime || !deps.recorderFactory) {
      stopped = true;
      opts.onUnavailable("This browser cannot record the microphone for the local engine.");
      return;
    }
    const opened = await deps.openMic(deps.gain());
    if (stopped) {
      opened?.dispose();
      return;
    }
    if (!opened || !opened.stream) {
      opened?.dispose();
      stopped = true;
      opts.onStatus("blocked", "The microphone could not be opened for wake listening.");
      return;
    }
    chain = opened;
    const seconds = Math.round(deps.clipMs / 100) / 10;
    opts.onStatus(
      "listening",
      `Transcribing ${seconds}-second clips with the local speech engine. Clips are not sent to a cloud service.`,
    );
    cycle();
  };

  void start();

  return {
    stop: () => {
      stopped = true;
      teardown();
    },
  };
}
