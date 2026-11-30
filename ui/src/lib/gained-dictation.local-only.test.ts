import { beforeEach, describe, expect, it, vi } from "vitest";

const sidecarFetch = vi.fn();
vi.mock("./sidecar", () => ({
  sidecarFetch: (...args: unknown[]) => sidecarFetch(...args),
}));
vi.mock("./wav-clip", () => ({
  clipToWav: async (clip: Blob) => clip,
}));

import { transcribeClip } from "./gained-dictation";
import { defaultLocalWakeDeps } from "./wake-local";

const okResult = {
  state: "ok",
  text: "hi",
  model: "whisper:base",
  error: null,
  as_of: "2026-11-30T10:00:00.000Z",
};

beforeEach(() => {
  sidecarFetch.mockReset();
  sidecarFetch.mockResolvedValue(okResult);
});

describe("transcribeClip local-only option", () => {
  it("asks the server to keep the clip on this machine", async () => {
    await transcribeClip(new Blob(["a"], { type: "audio/webm" }), "", undefined, {
      localOnly: true,
    });
    expect(sidecarFetch.mock.calls[0]![0]).toBe("/api/voice/transcribe?local_only=1");
  });

  it("sends the language and the local-only flag together", async () => {
    await transcribeClip(new Blob(["a"], { type: "audio/webm" }), "en-US", undefined, {
      localOnly: true,
    });
    expect(sidecarFetch.mock.calls[0]![0]).toBe(
      "/api/voice/transcribe?language=en-US&local_only=1",
    );
  });

  it("does not ask for local-only by default, so the disclosed cloud tier stays available", async () => {
    await transcribeClip(new Blob(["a"], { type: "audio/webm" }), "en-US");
    expect(sidecarFetch.mock.calls[0]![0]).toBe("/api/voice/transcribe?language=en-US");
  });
});

describe("wake listener transcription", () => {
  it("the default wake transcriber never requests the cloud tier", async () => {
    const deps = defaultLocalWakeDeps();
    await deps.transcribe(new Blob(["a"], { type: "audio/webm" }), "en");
    expect(sidecarFetch.mock.calls[0]![0]).toBe(
      "/api/voice/transcribe?language=en&local_only=1",
    );
  });
});
