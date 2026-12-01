/**
 * Gained-microphone dictation. The browser recogniser opens the microphone
 * itself and never hears the Preferences gain. When the gain is not 1 the
 * dictation records the gained stream (mic-gain.ts) and posts the clip to the
 * sidecar's local speech engine (POST /api/voice/transcribe). The server says
 * honestly when no engine is installed; the caller then falls back to the
 * browser recogniser and says the gain was not applied.
 */
import { sidecarFetch } from "./sidecar";
import { clipToWav } from "./wav-clip";

export interface VoiceStatus {
  available: boolean;
  engines: string[];
  detail: string;
  checked_at: string;
}

export type TranscribeState = "ok" | "no_speech" | "unavailable" | "error";

export interface TranscribeResult {
  state: TranscribeState;
  text: string | null;
  model: string | null;
  error: string | null;
  as_of: string;
  /** Measured by the sidecar for this call (wall-clock ms). Absent on older sidecars. */
  elapsed_ms?: number | null;
  clip_bytes?: number | null;
}

/** The most recent measured local transcription, shown in Preferences. Never estimated. */
export interface TranscribeTiming {
  elapsedMs: number;
  clipBytes: number | null;
  model: string | null;
  measuredAt: string;
}

let lastTiming: TranscribeTiming | null = null;
const timingListeners = new Set<() => void>();

function recordTiming(result: TranscribeResult): void {
  if (typeof result.elapsed_ms !== "number" || !Number.isFinite(result.elapsed_ms)) return;
  // A call that reached the engine is timed; an unavailable or errored call is not a timing.
  if (result.state !== "ok" && result.state !== "no_speech") return;
  lastTiming = {
    elapsedMs: result.elapsed_ms,
    clipBytes: typeof result.clip_bytes === "number" ? result.clip_bytes : null,
    model: result.model,
    measuredAt: result.as_of,
  };
  timingListeners.forEach((cb) => cb());
}

export function getLastTranscribeTiming(): TranscribeTiming | null {
  return lastTiming;
}

export function subscribeTranscribeTiming(cb: () => void): () => void {
  timingListeners.add(cb);
  return () => {
    timingListeners.delete(cb);
  };
}

/** Test-only: clears the recorded timing. */
export function __resetTranscribeTimingForTests(): void {
  lastTiming = null;
  timingListeners.forEach((cb) => cb());
}

export interface RecorderLike {
  ondataavailable: ((event: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  start(timeslice?: number): void;
  stop(): void;
}

export type RecorderFactory = (stream: MediaStream, mimeType: string) => RecorderLike;

/** Recorder formats in order of preference. The server accepts each base type. */
export const RECORDER_MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/mp4",
] as const;

const BCP47_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;

type MediaRecorderGlobal = {
  isTypeSupported?: (type: string) => boolean;
} & (new (stream: MediaStream, options?: { mimeType?: string }) => RecorderLike);

function recorderGlobal(): MediaRecorderGlobal | null {
  const M = (globalThis as { MediaRecorder?: unknown }).MediaRecorder;
  return typeof M === "function" ? (M as MediaRecorderGlobal) : null;
}

/** The first recorder format the webview supports, or null when none is. */
export function pickRecorderMime(
  isSupported: (type: string) => boolean = (type) => {
    const M = recorderGlobal();
    return typeof M?.isTypeSupported === "function" && M.isTypeSupported(type);
  },
): string | null {
  for (const type of RECORDER_MIME_CANDIDATES) {
    if (isSupported(type)) return type;
  }
  return null;
}

/** A recorder factory for the webview, or null when MediaRecorder is missing. */
export function defaultRecorderFactory(): RecorderFactory | null {
  const M = recorderGlobal();
  if (!M) return null;
  return (stream, mimeType) => new M(stream, { mimeType });
}

/** A BCP 47 tag the server accepts, or "" (the server then auto-detects). */
export function recognitionLanguage(locale: string | undefined): string {
  const tag = (locale ?? "").trim();
  return BCP47_RE.test(tag) ? tag : "";
}

export async function probeVoiceStatus(): Promise<VoiceStatus | null> {
  try {
    return await sidecarFetch<VoiceStatus>("/api/voice/status");
  } catch {
    return null;
  }
}

function errorResult(message: string): TranscribeResult {
  return {
    state: "error",
    text: null,
    model: null,
    error: message,
    as_of: new Date().toISOString(),
  };
}

/**
 * Posts one recorded clip as WAV (the local engine reads WAV without ffmpeg). A clip
 * that cannot be converted is reported as an error; it is never sent in another format.
 * Failures become an "error" state, never a guessed text.
 */
export async function transcribeClip(
  blob: Blob,
  language: string,
  convert: (clip: Blob) => Promise<Blob> = clipToWav,
  options: { localOnly?: boolean } = {},
): Promise<TranscribeResult> {
  const params = new URLSearchParams();
  if (language && BCP47_RE.test(language)) params.set("language", language);
  // The server refuses the OpenAI tier for this request: the clip stays on this machine.
  if (options.localOnly) params.set("local_only", "1");
  const qs = params.toString();
  const query = qs ? `?${qs}` : "";
  let wav: Blob;
  try {
    wav = await convert(blob);
  } catch (err) {
    return errorResult(
      `The recording could not be converted for transcription: ${
        err instanceof Error && err.message ? err.message : "unknown error"
      }.`,
    );
  }
  try {
    const result = await sidecarFetch<TranscribeResult>(`/api/voice/transcribe${query}`, {
      method: "POST",
      headers: { "Content-Type": "audio/wav" },
      body: wav,
    });
    recordTiming(result);
    return result;
  } catch (err) {
    return errorResult(
      err instanceof Error && err.message
        ? err.message
        : "The transcription request did not complete.",
    );
  }
}

export interface GainedDeps {
  probe: () => Promise<VoiceStatus | null>;
  transcribe: (blob: Blob, language: string) => Promise<TranscribeResult>;
  recorderFactory: RecorderFactory | null;
  mimeType: () => string | null;
}

export function defaultGainedDeps(): GainedDeps {
  return {
    probe: probeVoiceStatus,
    transcribe: transcribeClip,
    recorderFactory: defaultRecorderFactory(),
    mimeType: () => pickRecorderMime(),
  };
}
