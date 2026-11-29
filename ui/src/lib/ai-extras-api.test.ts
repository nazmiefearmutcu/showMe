import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./sidecar", () => ({ sidecarFetch: vi.fn(async () => ({ ok: true })) }));

import { sidecarFetch } from "./sidecar";
import { guardText, optimizePrompt } from "./ai-extras-api";

const mockFetch = sidecarFetch as unknown as ReturnType<typeof vi.fn>;

describe("ai-extras-api", () => {
  beforeEach(() => {
    mockFetch.mockClear();
  });

  it("posts text and kind to the guard route as JSON", async () => {
    await guardText("hello", "query");
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/ai/guard",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ text: "hello", kind: "query" }),
      }),
    );
  });

  it("posts the draft and mode to the optimiser route and forwards the signal", async () => {
    const controller = new AbortController();
    await optimizePrompt("compare AAPL", "deep", controller.signal);
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/ai/optimize-prompt",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ draft: "compare AAPL", mode: "deep" }),
        signal: controller.signal,
      }),
    );
  });
});
