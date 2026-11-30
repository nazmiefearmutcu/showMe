/**
 * Background records for slow ASK calls: a call still running past the threshold,
 * or a finished call whose own elapsed time reached it. Pure functions, no network.
 */
import { describe, expect, it } from "vitest";
import {
  SLOW_CALL_THRESHOLD_MS,
  backgroundCallRecords,
  isSlowCompletedCall,
  type AskTraceCall,
} from "./ask-stream";

const NOW = Date.parse("2026-11-29T10:00:30.000Z");

describe("isSlowCompletedCall", () => {
  it("is true only for a finished call at or over the threshold", () => {
    expect(
      isSlowCompletedCall({ code: "A", status: "ok", elapsed_ms: SLOW_CALL_THRESHOLD_MS }),
    ).toBe(true);
    expect(
      isSlowCompletedCall({
        code: "A",
        status: "ok",
        elapsed_ms: SLOW_CALL_THRESHOLD_MS - 1,
      }),
    ).toBe(false);
    expect(isSlowCompletedCall({ code: "A", status: "ok", elapsed_ms: null })).toBe(false);
    expect(isSlowCompletedCall({ code: "A", status: "ok" })).toBe(false);
  });

  it("is never true for a call that is still running", () => {
    expect(
      isSlowCompletedCall({
        code: "A",
        status: "running",
        elapsed_ms: 9000,
        started_at: null,
      }),
    ).toBe(false);
  });
});

describe("backgroundCallRecords", () => {
  it("records a running call past the threshold and a finished slow call, skipping fast and unknown ones", () => {
    const calls: AskTraceCall[] = [
      { n: 1, code: "SCAN", status: "running", started_at: "2026-11-29T10:00:10.000Z" },
      { n: 2, code: "FAST", status: "running", started_at: "2026-11-29T10:00:29.000Z" },
      { n: 3, code: "DONE", status: "ok", elapsed_ms: 8100 },
      { n: 4, code: "QUICK", status: "ok", elapsed_ms: 12 },
      { n: 5, code: "NOTIME", status: "ok", elapsed_ms: null },
    ];
    expect(backgroundCallRecords(calls, NOW)).toEqual([
      { n: 1, code: "SCAN", state: "running", elapsed_ms: 20000 },
      { n: 3, code: "DONE", state: "completed", elapsed_ms: 8100 },
    ]);
  });

  it("returns nothing for an empty trace and treats an unparseable start as unknown", () => {
    expect(backgroundCallRecords([], NOW)).toEqual([]);
    expect(
      backgroundCallRecords(
        [{ n: 1, code: "X", status: "running", started_at: "not a time" }],
        NOW,
      ),
    ).toEqual([]);
  });
});
