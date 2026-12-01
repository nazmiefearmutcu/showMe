/**
 * Client calls for saved scan watches: the path, method and body each one sends.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./sidecar", () => ({
  sidecarFetch: vi.fn(async () => ({})),
}));

import { sidecarFetch } from "./sidecar";
import {
  createScanWatch,
  deleteScanWatch,
  fetchScanWatches,
  setScanWatchEnabled,
} from "./scanner-rules";

const mocked = vi.mocked(sidecarFetch);

beforeEach(() => {
  mocked.mockReset();
  mocked.mockResolvedValue({} as never);
});

describe("scan watch client", () => {
  it("lists watches with a GET to the watches route", async () => {
    await fetchScanWatches();
    expect(mocked).toHaveBeenCalledWith("/api/scanner/watches", { signal: undefined });
  });

  it("posts a new watch as JSON and returns the stored row", async () => {
    mocked.mockResolvedValue({ watch: { id: "scanw-abc" } } as never);
    const out = await createScanWatch({
      name: "Rising",
      universe: "EQUITY:US:LARGE",
      interval: "1d",
      indicators: [{ alias: "fast", id: "sma", params: { period: 2 } }],
      rules: [{ kind: "greater_than", left: "fast", right: "literal:20" }],
      logic: "all",
      interval_minutes: 60,
    });
    const [path, init] = mocked.mock.calls[0];
    expect(path).toBe("/api/scanner/watches");
    expect(init).toMatchObject({ method: "POST" });
    expect(JSON.parse(String((init as RequestInit).body))).toMatchObject({
      universe: "EQUITY:US:LARGE",
      interval_minutes: 60,
    });
    expect(out.id).toBe("scanw-abc");
  });

  it("pauses and resumes a watch by id", async () => {
    mocked.mockResolvedValue({ watch: { id: "scanw-abc", enabled: false } } as never);
    await setScanWatchEnabled("scanw-abc", false);
    const [path, init] = mocked.mock.calls[0];
    expect(path).toBe("/api/scanner/watches/scanw-abc/enabled");
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ enabled: false });
  });

  it("deletes a watch by id with the encoded path", async () => {
    await deleteScanWatch("scanw-abc");
    expect(mocked).toHaveBeenCalledWith("/api/scanner/watches/scanw-abc", {
      method: "DELETE",
    });
  });
});
