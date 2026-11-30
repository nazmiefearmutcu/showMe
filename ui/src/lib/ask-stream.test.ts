/**
 * ASK streaming client: SSE framing, the pure reducer, the streamed request
 * (with an injected fetch, so the network is never touched) and the mapping of
 * the final envelope onto the answer card.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("./sidecar", () => ({
  waitForSidecarReady: vi.fn(async () => "http://127.0.0.1:9"),
  loadSidecarAuthToken: vi.fn(async () => "test-token"),
}));

import {
  EMPTY_ASK_STREAM_STATE,
  envelopeToResponse,
  formatElapsedMs,
  parseSseBuffer,
  reduceAskStream,
  runningElapsedMs,
  SLOW_CALL_THRESHOLD_MS,
  slowRunningCalls,
  stampRunningStart,
  storedTurnToResponse,
  streamAsk,
  type AskStreamEnvelope,
} from "./ask-stream";

const frame = (event: string, data: unknown) => ({ event, data });

function sseBody(chunks: string[]): Response {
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

const DONE: AskStreamEnvelope = {
  query: "q",
  answer: "Final answer from the evidence.",
  method: "llm_tools",
  model_used: "claude-haiku-4-5",
  provider: "anthropic",
  cost_usd: 0.004,
  elapsed_ms: 210,
  warnings: [],
  trace: {
    calls: [
      {
        n: 1,
        code: "QUOT",
        origin: "root",
        status: "ok",
        rows: 3,
        elapsed_ms: 12,
        as_of: "2026-11-29",
        sources: ["yahoo"],
      },
    ],
    plan: {
      intent: "lookup",
      action: "quote",
      rationale: "user asked for a quote",
      args: {},
      agents: ["search"],
    },
    phases: [{ name: "plan", elapsed_ms: 4 }],
  },
};

describe("parseSseBuffer", () => {
  it("parses complete frames and keeps the trailing partial block", () => {
    const { frames, rest } = parseSseBuffer(
      'event: delta\ndata: {"text":"Hel"}\n\nevent: delta\ndata: {"text":"lo"}\n\nevent: del',
    );
    expect(frames).toEqual([
      frame("delta", { text: "Hel" }),
      frame("delta", { text: "lo" }),
    ]);
    expect(rest).toBe("event: del");
  });

  it("skips malformed JSON and comment lines instead of rendering them", () => {
    const { frames } = parseSseBuffer(
      ": keep-alive\n\nevent: delta\ndata: {not json\n\nevent: reset\ndata: {}\n\n",
    );
    expect(frames).toEqual([frame("reset", {})]);
  });

  it("accepts CRLF line endings", () => {
    const { frames } = parseSseBuffer('event: delta\r\ndata: {"text":"x"}\r\n\r\n');
    expect(frames).toEqual([frame("delta", { text: "x" })]);
  });
});

describe("reduceAskStream", () => {
  it("accumulates deltas and resets on a reset frame", () => {
    let s = reduceAskStream(EMPTY_ASK_STREAM_STATE, frame("delta", { text: "A" }));
    s = reduceAskStream(s, frame("delta", { text: "B" }));
    expect(s.text).toBe("AB");
    s = reduceAskStream(s, frame("reset", {}));
    expect(s.text).toBe("");
  });

  it("records phases and per-call trace events in order", () => {
    let s = reduceAskStream(
      EMPTY_ASK_STREAM_STATE,
      frame("phase", { name: "plan", status: "start" }),
    );
    s = reduceAskStream(s, frame("function", { code: "DES", status: "ok", rows: 1 }));
    s = reduceAskStream(
      s,
      frame("function", { code: "QUOT", status: "error", rows: null }),
    );
    expect(s.phase).toBe("plan");
    expect(s.calls.map((c) => c.code)).toEqual(["DES", "QUOT"]);
    expect(s.calls[1].rows).toBeNull();
  });

  it("the done envelope replaces provisional text", () => {
    let s = reduceAskStream(
      EMPTY_ASK_STREAM_STATE,
      frame("delta", { text: "provisional" }),
    );
    s = reduceAskStream(s, frame("done", DONE));
    expect(s.text).toBe(DONE.answer);
    expect(s.done?.model_used).toBe("claude-haiku-4-5");
  });

  it("records an error frame and ignores unknown event names", () => {
    let s = reduceAskStream(EMPTY_ASK_STREAM_STATE, frame("ping", {}));
    expect(s).toEqual(EMPTY_ASK_STREAM_STATE);
    s = reduceAskStream(s, frame("error", { code: "ask_failed", message: "planner down" }));
    expect(s.error).toBe("planner down");
  });
});

describe("streamAsk", () => {
  it("posts with the auth token and resolves with the done envelope across split chunks", async () => {
    const fetchImpl = vi.fn(async () =>
      sseBody([
        'event: phase\ndata: {"name":"plan","status":"start"}\n\nevent: del',
        'ta\ndata: {"text":"Hi"}\n\n',
        `event: done\ndata: ${JSON.stringify(DONE)}\n\n`,
      ]),
    );
    const seen: string[] = [];
    const env = await streamAsk({
      query: "quote apple",
      mode: "deep",
      sessionId: "sess-1",
      history: [{ role: "user", content: "earlier" }],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      onFrame: (f) => seen.push(f.event),
    });
    expect(env.answer).toBe(DONE.answer);
    expect(seen).toEqual(["phase", "delta", "done"]);

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:9/api/ask/stream");
    expect((init.headers as Headers).get("X-ShowMe-Token")).toBe("test-token");
    const body = JSON.parse(String(init.body));
    expect(body).toEqual({
      query: "quote apple",
      mode: "deep",
      session_id: "sess-1",
      history: [{ role: "user", content: "earlier" }],
    });
  });

  it("sends the compliance preset only when the caller sets it", async () => {
    const make = () =>
      vi.fn(async () => sseBody([`event: done
data: ${JSON.stringify(DONE)}

`]));
    const off = make();
    await streamAsk({ query: "q", fetchImpl: off as unknown as typeof fetch, compliance: false });
    expect(JSON.parse(String((off.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toMatchObject({
      compliance: false,
    });
    const unset = make();
    await streamAsk({ query: "q", fetchImpl: unset as unknown as typeof fetch });
    expect(
      JSON.parse(String((unset.mock.calls[0] as unknown as [string, RequestInit])[1].body)),
    ).not.toHaveProperty("compliance");
  });

  it("rejects with the error frame message", async () => {
    const fetchImpl = vi.fn(async () =>
      sseBody(['event: error\ndata: {"code":"ask_failed","message":"no planner"}\n\n']),
    );
    await expect(
      streamAsk({ query: "x", fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow("no planner");
  });

  it("rejects when the stream ends before a done frame", async () => {
    const fetchImpl = vi.fn(async () =>
      sseBody(['event: delta\ndata: {"text":"partial"}\n\n']),
    );
    await expect(
      streamAsk({ query: "x", fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow(/ended before the answer/);
  });

  it("reports an HTTP failure without a fake answer", async () => {
    const fetchImpl = vi.fn(async () => new Response("nope", { status: 404 }));
    await expect(
      streamAsk({ query: "x", fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow("HTTP 404");
  });
});

describe("envelopeToResponse and storedTurnToResponse", () => {
  it("maps the envelope onto the answer card fields, keeping gaps as gaps", () => {
    const r = envelopeToResponse(DONE, "quote apple");
    expect(r.narrative).toBe(DONE.answer);
    expect(r.plan_method).toBe("llm");
    expect(r.was_llm_called).toBe(true);
    expect(r.plan.intent).toBe("lookup");
    expect(r.search.evidence?.[0]).toMatchObject({ code: "QUOT", rows: 3, elapsed_ms: 12 });
    expect(r.search.evidence?.[0].sources).toEqual(["yahoo"]);
  });

  it("reports a missing rows count as undefined and a missing elapsed as null, never zero", () => {
    const r = envelopeToResponse(
      {
        ...DONE,
        trace: { calls: [{ code: "NEWS", status: "error", rows: null, elapsed_ms: null }] },
      },
      "q",
    );
    expect(r.search.evidence?.[0].rows).toBeUndefined();
    expect(r.search.evidence?.[0].elapsed_ms).toBeNull();
  });

  it("marks a deterministic answer as not LLM-written", () => {
    const r = envelopeToResponse(
      { ...DONE, method: "lite", model_used: null, provider: null, cost_usd: 0 },
      "q",
    );
    expect(r.plan_method).toBe("deterministic");
    expect(r.was_llm_called).toBe(false);
    expect(r.cost_usd).toBe(0);
  });

  it("keeps the answer writer's model and provider when usage describes a rule-built plan", () => {
    const r = envelopeToResponse(
      {
        ...DONE,
        method: "llm",
        model_used: "claude-haiku-4-5",
        provider: "anthropic",
        usage: {
          input_tokens: 120,
          output_tokens: 40,
          answer_cost_usd: 0.0002,
          plan: {
            method: "deterministic",
            model: null,
            provider: null,
            input_tokens: 0,
            output_tokens: 0,
            cost_usd: 0,
          },
        },
      },
      "q",
    );
    // The plan card reads the planner's own provenance from usage ...
    expect(r.plan_method).toBe("deterministic");
    expect(r.usage?.plan.method).toBe("deterministic");
    // ... while the answer-level fields still describe the writer.
    expect(r.model_used).toBe("claude-haiku-4-5");
    expect(r.provider).toBe("anthropic");
    expect(r.was_llm_called).toBe(true);
  });

  it("rebuilds a stored answer and uses summed phase time as elapsed", () => {
    const r = storedTurnToResponse(
      {
        id: 2,
        role: "assistant",
        content: "Stored text",
        trace: {
          calls: [{ code: "DES", status: "ok", rows: 1 }],
          phases: [
            { name: "plan", elapsed_ms: 5 },
            { name: "fetch", elapsed_ms: 7 },
          ],
        },
        meta: { method: "lite", cost_usd: 0 },
        created_at: "2026-11-29T10:00:00Z",
      },
      "what is apple",
    );
    expect(r.query).toBe("what is apple");
    expect(r.narrative).toBe("Stored text");
    expect(r.elapsed_ms).toBe(12);
    expect(r.search.evidence?.[0].code).toBe("DES");
  });
});

describe("formatElapsedMs", () => {
  it("shows a reported zero as 0ms, not as a 1ms floor", () => {
    expect(formatElapsedMs(0)).toBe("0ms");
  });

  it("rounds measured values and marks sub-millisecond ones", () => {
    expect(formatElapsedMs(0.4)).toBe("<1ms");
    expect(formatElapsedMs(12.6)).toBe("13ms");
  });

  it("shows a dash for a missing or invalid value, never a number", () => {
    expect(formatElapsedMs(null)).toBe("—");
    expect(formatElapsedMs(undefined)).toBe("—");
    expect(formatElapsedMs(Number.NaN)).toBe("—");
    expect(formatElapsedMs(-3)).toBe("—");
  });
});

describe("injected memory in answers", () => {
  it("keeps the memory entries the backend reports, from the envelope or the trace", () => {
    const row = { id: "m1", type: "fact", text: "holds 40 ACME", score: 2 };
    const fromEnvelope = envelopeToResponse({ ...DONE, injected_memory: [row] }, "q");
    expect(fromEnvelope.injected_memory).toEqual([row]);
    const fromTrace = envelopeToResponse({ ...DONE, trace: { injected_memory: [row] } }, "q");
    expect(fromTrace.injected_memory).toEqual([row]);
  });

  it("reports no memory when the backend sent none, and drops rows without text", () => {
    const r = envelopeToResponse(
      { ...DONE, injected_memory: [{ id: "x", type: "note", text: "" }, { id: "m2", type: "note", text: "kept" }] },
      "q",
    );
    expect(r.injected_memory).toEqual([{ id: "m2", type: "note", text: "kept" }]);
    expect(envelopeToResponse(DONE, "q").injected_memory).toEqual([]);
  });
});

describe("live call activity", () => {
  it("adds a running start row and replaces it in place when its completion arrives", () => {
    let s = reduceAskStream(
      EMPTY_ASK_STREAM_STATE,
      frame("function", {
        n: 2,
        code: "DES",
        status: "running",
        params: { symbol: "AAPL" },
        started_at: "2026-11-29T10:00:00+00:00",
        rows: null,
        elapsed_ms: null,
      }),
    );
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0].status).toBe("running");
    s = reduceAskStream(
      s,
      frame("function", { n: 2, code: "DES", status: "ok", rows: 4, elapsed_ms: 812.4, sources: ["fixture"] }),
    );
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]).toMatchObject({ n: 2, status: "ok", rows: 4, elapsed_ms: 812.4 });
  });

  it("keeps calls with different n values as separate rows", () => {
    let s = reduceAskStream(EMPTY_ASK_STREAM_STATE, frame("function", { n: 1, code: "A", status: "ok" }));
    s = reduceAskStream(s, frame("function", { n: 2, code: "B", status: "running" }));
    expect(s.calls.map((c) => c.code)).toEqual(["A", "B"]);
  });

  it("measures a running call on the client clock and returns null without a valid stamp", () => {
    const started = "2026-11-29T10:00:00.000Z";
    const t0 = Date.parse(started);
    expect(runningElapsedMs({ code: "X", status: "running", started_at: started }, t0 + 7500)).toBe(7500);
    expect(runningElapsedMs({ code: "X", status: "running", started_at: "nope" }, t0)).toBeNull();
    expect(runningElapsedMs({ code: "X", status: "running" }, t0)).toBeNull();
    expect(runningElapsedMs({ code: "X", status: "ok", started_at: started }, t0)).toBeNull();
  });

  it("flags only running calls at or past the slow threshold", () => {
    const t0 = Date.parse("2026-11-29T10:00:00.000Z");
    const calls = [
      { code: "FAST", status: "running", started_at: new Date(t0 - 1000).toISOString() },
      { code: "SLOW", status: "running", started_at: new Date(t0 - SLOW_CALL_THRESHOLD_MS).toISOString() },
      { code: "DONE", status: "ok", started_at: new Date(t0 - 60000).toISOString() },
    ];
    expect(slowRunningCalls(calls, t0).map((c) => c.code)).toEqual(["SLOW"]);
    expect(SLOW_CALL_THRESHOLD_MS).toBe(5000);
  });

  it("settles start rows that never got a completion when their phase finishes", () => {
    // A fan-out leg that timed out emits a start and no completion: it must not stay "running".
    let s = reduceAskStream(EMPTY_ASK_STREAM_STATE, frame("function", { n: 1, code: "PORTFOLIO", status: "running" }));
    s = reduceAskStream(s, frame("function", { n: 2, code: "NEWS", status: "running" }));
    s = reduceAskStream(s, frame("function", { n: 1, code: "PORTFOLIO", status: "ok", rows: 3 }));
    s = reduceAskStream(s, frame("phase", { name: "fanout", status: "done" }));
    expect(s.calls.map((c) => [c.code, c.status])).toEqual([["PORTFOLIO", "ok"]]);
  });

  it("keeps running rows while a phase is still starting", () => {
    let s = reduceAskStream(EMPTY_ASK_STREAM_STATE, frame("function", { n: 1, code: "DES", status: "running" }));
    s = reduceAskStream(s, frame("phase", { name: "tools", status: "start" }));
    expect(s.calls.map((c) => c.status)).toEqual(["running"]);
  });

  it("clears leftover running rows when the answer or an error arrives", () => {
    const running = frame("function", { n: 1, code: "DES", status: "running" });
    const done = reduceAskStream(EMPTY_ASK_STREAM_STATE, running);
    expect(reduceAskStream(done, frame("done", { query: "q", answer: "a" })).calls).toEqual([]);
    expect(reduceAskStream(done, frame("error", { message: "boom" })).calls).toEqual([]);
  });

  it("re-stamps a running start with the client arrival time and leaves other frames alone", () => {
    const arrived = "2026-11-29T10:00:09.000Z";
    const start = frame("function", { n: 1, code: "DES", status: "running", started_at: "2001-01-01T00:00:00Z" });
    const stamped = stampRunningStart(start, arrived);
    expect(stamped.data).toMatchObject({ started_at: arrived, code: "DES" });
    const complete = frame("function", { n: 1, code: "DES", status: "ok" });
    expect(stampRunningStart(complete, arrived)).toBe(complete);
    expect(stampRunningStart(frame("delta", { text: "x" }), arrived).event).toBe("delta");
  });
});
