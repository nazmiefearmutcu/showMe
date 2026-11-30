/**
 * Microphone gain: a saved input gain (0 to 2, where 1 is unchanged) applied
 * through the Web Audio API, with a level reading for the input meter.
 *
 * Chain: MediaStream -> MediaStreamSource -> GainNode -> AnalyserNode, plus
 * GainNode -> MediaStreamAudioDestinationNode. The destination exposes the
 * gained signal as a MediaStream that is recorded for transcription. Nothing is
 * routed to the speakers, so there is no feedback. The browser speech
 * recogniser opens the microphone itself and cannot take this stream; when the
 * gain is not 1 the dictation path records the gained stream and transcribes
 * the clip with the local speech engine (see gained-dictation.ts).
 */

export const MIC_GAIN_KEY = "showme.voice.micGain";
export const MIC_GAIN_MIN = 0;
export const MIC_GAIN_MAX = 2;
export const MIC_GAIN_DEFAULT = 1;

/** Finite values clamped to [0, 2]. Anything else reads as the default 1. */
export function clampMicGain(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return MIC_GAIN_DEFAULT;
  return Math.min(MIC_GAIN_MAX, Math.max(MIC_GAIN_MIN, n));
}

export function readMicGainPref(): number {
  try {
    if (typeof localStorage === "undefined") return MIC_GAIN_DEFAULT;
    const raw = localStorage.getItem(MIC_GAIN_KEY);
    return raw === null ? MIC_GAIN_DEFAULT : clampMicGain(raw);
  } catch {
    return MIC_GAIN_DEFAULT;
  }
}

export function writeMicGainPref(value: number): number {
  const clean = clampMicGain(value);
  try {
    if (typeof localStorage !== "undefined")
      localStorage.setItem(MIC_GAIN_KEY, String(clean));
  } catch {
    // Blocked storage: the gain still applies for this session.
  }
  return clean;
}

/** The parts of the Web Audio API this module uses. Tests supply fakes. */
export interface GainNodeLike {
  gain: { value: number };
  connect(node: unknown): unknown;
}

export interface AnalyserLike {
  fftSize: number;
  getFloatTimeDomainData(buffer: Float32Array): void;
  connect?: (node: unknown) => unknown;
}

export interface AudioContextLike {
  createMediaStreamSource(stream: MediaStream): { connect(node: unknown): unknown };
  createGain(): GainNodeLike;
  createAnalyser(): AnalyserLike;
  /** Optional: absent in contexts that cannot record (the chain then has no stream). */
  createMediaStreamDestination?: () => { stream: MediaStream };
  close(): Promise<void> | void;
}

export interface MicGainDeps {
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  createAudioContext?: () => AudioContextLike;
}

export interface MicGainChain {
  /** The gain currently applied, always inside [0, 2]. */
  readonly gain: number;
  /** The gained signal as a stream to record, or null when the context cannot record. */
  readonly stream: MediaStream | null;
  setGain: (value: number) => number;
  /** RMS level of the gained signal, 0 to 1. Zero when silent. */
  level: () => number;
  dispose: () => void;
}

function defaultGetUserMedia(): MicGainDeps["getUserMedia"] {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia)
    return undefined;
  return (c) => navigator.mediaDevices.getUserMedia(c);
}

function defaultAudioContext(): (() => AudioContextLike) | undefined {
  const w =
    typeof window === "undefined"
      ? undefined
      : (window as unknown as Record<string, unknown>);
  const Ctor = (w?.AudioContext ?? w?.webkitAudioContext) as
    (new () => AudioContextLike) | undefined;
  if (typeof Ctor !== "function") return undefined;
  return () => new Ctor();
}

/**
 * Opens the microphone and builds the gain chain. Returns null when the
 * browser cannot provide a microphone or an audio context; the caller then
 * shows that state instead of a meter.
 */
export async function openMicGain(
  initialGain: number = readMicGainPref(),
  deps: MicGainDeps = {},
): Promise<MicGainChain | null> {
  const getUserMedia = deps.getUserMedia ?? defaultGetUserMedia();
  const createAudioContext = deps.createAudioContext ?? defaultAudioContext();
  if (!getUserMedia || !createAudioContext) return null;

  let stream: MediaStream;
  try {
    stream = await getUserMedia({ audio: true });
  } catch {
    return null;
  }
  let ctx: AudioContextLike;
  try {
    ctx = createAudioContext();
  } catch {
    stream.getTracks().forEach((t) => t.stop());
    return null;
  }

  const source = ctx.createMediaStreamSource(stream);
  const gainNode = ctx.createGain();
  let current = clampMicGain(initialGain);
  gainNode.gain.value = current;
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  const buffer = new Float32Array(analyser.fftSize);
  source.connect(gainNode);
  gainNode.connect(analyser);
  let recordStream: MediaStream | null = null;
  if (typeof ctx.createMediaStreamDestination === "function") {
    const destination = ctx.createMediaStreamDestination();
    gainNode.connect(destination);
    recordStream = destination.stream;
  }

  let disposed = false;
  return {
    get gain() {
      return current;
    },
    get stream() {
      return disposed ? null : recordStream;
    },
    setGain(value: number) {
      current = clampMicGain(value);
      if (!disposed) gainNode.gain.value = current;
      return current;
    },
    level() {
      if (disposed) return 0;
      analyser.getFloatTimeDomainData(buffer);
      let sum = 0;
      for (let i = 0; i < buffer.length; i += 1) sum += buffer[i] * buffer[i];
      const rms = Math.sqrt(sum / buffer.length);
      return Math.min(1, Math.max(0, rms));
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stream.getTracks().forEach((t) => t.stop());
      try {
        void ctx.close();
      } catch {
        // Already closed.
      }
    },
  };
}
