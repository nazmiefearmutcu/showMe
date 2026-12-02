/**
 * A studio list response without its array (an older sidecar, an error body, a stub
 * that answers every route the same way) is a failed read. It used to come back as
 * `undefined`, and the schedule notice watcher that runs on every launch then crashed
 * the whole shell with "Cannot read properties of undefined (reading 'filter')".
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./sidecar", () => ({ sidecarFetch: vi.fn(async () => ({ ok: true })) }));

import { sidecarFetch } from "./sidecar";
import { listStudioAgents, listStudioScheduleRuns, listStudioSchedules } from "./agent-studio";

const mockFetch = sidecarFetch as unknown as ReturnType<typeof vi.fn>;

describe("studio list responses", () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it("rejects a response that carries no list instead of returning undefined", async () => {
    mockFetch.mockResolvedValue({ ok: true });
    await expect(listStudioSchedules()).rejects.toThrow("no schedules list");
    await expect(listStudioAgents()).rejects.toThrow("no agents list");
    await expect(listStudioScheduleRuns("s1")).rejects.toThrow("no runs list");
  });

  it("rejects a non-array list and a null body", async () => {
    mockFetch.mockResolvedValueOnce({ schedules: { id: "x" } });
    await expect(listStudioSchedules()).rejects.toThrow("no schedules list");
    mockFetch.mockResolvedValueOnce(null);
    await expect(listStudioSchedules()).rejects.toThrow("no schedules list");
  });

  it("returns the rows of a well-formed response", async () => {
    mockFetch.mockResolvedValueOnce({ schedules: [] });
    await expect(listStudioSchedules()).resolves.toEqual([]);
    mockFetch.mockResolvedValueOnce({ agents: [{ id: "a1" }] });
    await expect(listStudioAgents()).resolves.toEqual([{ id: "a1" }]);
  });
});
