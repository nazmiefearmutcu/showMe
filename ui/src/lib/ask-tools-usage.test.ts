import { beforeEach, describe, expect, it, vi } from "vitest";

const sidecarMock = vi.hoisted(() => vi.fn());
vi.mock("./sidecar", () => ({ sidecarFetch: sidecarMock }));

import { fetchToolUsage } from "./ask";

describe("fetchToolUsage paging", () => {
  beforeEach(() => {
    sidecarMock.mockReset();
    sidecarMock.mockResolvedValue({
      usage: [],
      count: 0,
      returned: 0,
      offset: 0,
      limit: 100,
      next_offset: null,
      cached: true,
      source: "saved ASK conversations only",
      as_of: "2026-11-30T00:00:00+00:00",
    });
  });

  it("asks for the first page with no query when no paging is given", async () => {
    await fetchToolUsage();
    expect(sidecarMock).toHaveBeenCalledWith("/api/ask/tools/usage");
  });

  it("sends limit and offset as query parameters", async () => {
    await fetchToolUsage({ limit: 50, offset: 100 });
    expect(sidecarMock).toHaveBeenCalledWith("/api/ask/tools/usage?limit=50&offset=100");
  });
});
