import { beforeEach, describe, expect, it, vi } from "vitest";

const sidecarFetch = vi.fn();
vi.mock("./sidecar", () => ({
  sidecarFetch: (...args: unknown[]) => sidecarFetch(...args),
}));

import {
  RECORDER_MIME_CANDIDATES,
  pickRecorderMime,
  probeVoiceStatus,
  recognitionLanguage,
  transcribeClip,
} from "./gained-dictation";

beforeEach(() => {
  sidecarFetch.mockReset();
});

describe("pickRecorderMime", () => {
  it("returns the first supported format in preference order", () => {
    expect(pickRecorderMime((t) => t === "audio/webm")).toBe("audio/webm");
    expect(pickRecorderMime(() => true)).toBe(RECORDER_MIME_CANDIDATES[0]);
  });

  it("returns null when no format is supported, never a guess", () => {
    expect(pickRecorderMime(() => false)).toBeNull();
  });
});

describe("recognitionLanguage", () => {
  it("passes a valid BCP 47 tag and drops anything else", () => {
    expect(recognitionLanguage("en-US")).toBe("en-US");
    expect(recognitionLanguage("tr")).toBe("tr");
    expect(recognitionLanguage("../etc")).toBe("");
    expect(recognitionLanguage(undefined)).toBe("");
  });
});

describe("probeVoiceStatus", () => {
  it("returns the sidecar status", async () => {
    const status = { available: false, engines: [], detail: "none", checked_at: "x" };
    sidecarFetch.mockResolvedValueOnce(status);
    await expect(probeVoiceStatus()).resolves.toEqual(status);
    expect(sidecarFetch).toHaveBeenCalledWith("/api/voice/status");
  });

  it("returns null when the sidecar is unreachable, so the caller shows no engine", async () => {
    sidecarFetch.mockRejectedValueOnce(new Error("down"));
    await expect(probeVoiceStatus()).resolves.toBeNull();
  });
});

describe("transcribeClip", () => {
  it("posts the clip with its base type and the language", async () => {
    sidecarFetch.mockResolvedValueOnce({
      state: "ok",
      text: "hi",
      model: "m",
      error: null,
      as_of: "x",
    });
    const blob = new Blob(["abc"], { type: "audio/webm;codecs=opus" });
    const res = await transcribeClip(blob, "en-US");
    expect(res.text).toBe("hi");
    const [path, init] = sidecarFetch.mock.calls[0] as [string, RequestInit];
    expect(path).toBe("/api/voice/transcribe?language=en-US");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("audio/webm");
    expect(init.body).toBe(blob);
  });

  it("omits the language when none is valid", async () => {
    sidecarFetch.mockResolvedValueOnce({
      state: "ok",
      text: "hi",
      model: null,
      error: null,
      as_of: "x",
    });
    await transcribeClip(new Blob(["a"], { type: "audio/wav" }), "bad tag!");
    expect((sidecarFetch.mock.calls[0] as [string])[0]).toBe("/api/voice/transcribe");
  });

  it("turns a failed request into an error state, never text", async () => {
    sidecarFetch.mockRejectedValueOnce(new Error("413 too large"));
    const res = await transcribeClip(new Blob(["a"], { type: "audio/webm" }), "");
    expect(res.state).toBe("error");
    expect(res.text).toBeNull();
    expect(res.error).toBe("413 too large");
  });
});
