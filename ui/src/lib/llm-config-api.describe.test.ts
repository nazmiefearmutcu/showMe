import { describe, expect, it } from "vitest";
import { describeKeyTest, type KeyTestResult } from "./llm-config-api";

const base: KeyTestResult = { ok: true, latency_ms: 120, error: null, message: null };

describe("describeKeyTest", () => {
  it("names the outcome, latency, HTTP status and the masked URL", () => {
    expect(
      describeKeyTest({
        ...base,
        http_status: 200,
        redacted_url: "https://api.example.test/x?api_key=***",
      }),
    ).toBe("Verified · 120 ms · HTTP 200 · https://api.example.test/x?api_key=***");
  });

  it("leads a failure with the reason and skips missing numbers", () => {
    expect(
      describeKeyTest({
        ok: false,
        latency_ms: null,
        http_status: null,
        error: "timeout",
        message: "no answer from FRED within 5 s",
      }),
    ).toBe("no answer from FRED within 5 s");
  });

  it("shows a quota failure with its status", () => {
    expect(
      describeKeyTest({
        ok: false,
        latency_ms: 40,
        http_status: 402,
        error: "http_error",
        message: "HTTP 402 payment required",
        redacted_url: null,
      }),
    ).toBe("HTTP 402 payment required · 40 ms");
  });
});
