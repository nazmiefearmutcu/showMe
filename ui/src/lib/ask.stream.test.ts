/**
 * askStream: the quick-ask tile's streaming entry point. Uses a stubbed global
 * fetch with canned SSE frames, so the network is never touched.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./sidecar", () => ({
  waitForSidecarReady: vi.fn(async () => "http://127.0.0.1:9"),
  loadSidecarAuthToken: vi.fn(async () => "test-token"),
  sidecarFetch: vi.fn(),
}));

import { askStream, type AskChunk } from "./ask";

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(encoder.encode(chunks[i++]));
      else controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("askStream", () => {
  it("forwards deltas and resets in order and resolves with the final envelope", async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse([
        'event: phase\ndata: {"name":"plan","status":"start"}\n\n',
        'event: delta\ndata: {"text":"Hel"}\n\n',
        "event: reset\ndata: {}\n\n",
        'event: delta\ndata: {"text":"Hello"}\n\n',
        'event: done\ndata: {"query":"q","answer":"Hello there.","model_used":"claude-haiku-4-5","method":"llm","warnings":[]}\n\n',
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);
    const chunks: AskChunk[] = [];

    const env = await askStream("q", undefined, (chunk) => chunks.push(chunk));

    expect(chunks).toEqual([
      { type: "delta", text: "Hel" },
      { type: "reset" },
      { type: "delta", text: "Hello" },
    ]);
    expect(env.answer).toBe("Hello there.");
    expect(env.model_used).toBe("claude-haiku-4-5");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:9/api/ask/stream");
    expect(JSON.parse(String(init.body))).toEqual({ query: "q", mode: "deep" });
  });

  it("rejects with the reason when the stream reports an error frame", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        sseResponse([
          'event: error\ndata: {"code":"ask_failed","message":"assistant offline"}\n\n',
        ]),
      ),
    );
    await expect(askStream("q", undefined, () => undefined, "lite")).rejects.toThrow(
      "assistant offline",
    );
  });

  it("rejects with an AbortError when the signal is already aborted", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
        return sseResponse([]);
      }),
    );
    const controller = new AbortController();
    controller.abort();
    await expect(askStream("q", controller.signal, () => undefined)).rejects.toMatchObject({
      name: "AbortError",
    });
  });
});
