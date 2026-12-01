/**
 * The ALRT list response carries the delivery channels and the last evaluation
 * pass. The pane reads them; a missing field stays absent rather than invented.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./functions", () => ({
  runFunction: vi.fn(),
}));

import { runFunction } from "./functions";
import { fetchServerAlerts } from "./alerts-server";

const mockedRun = vi.mocked(runFunction);

beforeEach(() => {
  mockedRun.mockReset();
});

describe("fetchServerAlerts delivery fields", () => {
  it("passes through configured channels and the last pass time", async () => {
    mockedRun.mockResolvedValue({
      data: {
        evaluator_status: "running",
        alerts: [],
        last_tick_at: "2026-11-30T14:05:00+00:00",
        notification_channels: [
          { id: "history", label: "App history", configured: true, note: "Recorded." },
          {
            id: "email",
            label: "Email",
            configured: false,
            note: "Not configured: set SMTP_HOST.",
          },
          { id: 9, label: "bad row", configured: true },
        ],
      },
      status: "ok",
    } as never);
    const out = await fetchServerAlerts();
    expect(out.lastTickAt).toBe("2026-11-30T14:05:00+00:00");
    expect(out.channels).toEqual([
      { id: "history", label: "App history", configured: true, note: "Recorded." },
      {
        id: "email",
        label: "Email",
        configured: false,
        note: "Not configured: set SMTP_HOST.",
      },
    ]);
  });

  it("leaves channels undefined and the pass time null when the server did not send them", async () => {
    mockedRun.mockResolvedValue({
      data: { evaluator_status: "not_running", alerts: [] },
      status: "ok",
    } as never);
    const out = await fetchServerAlerts();
    expect(out.channels).toBeUndefined();
    expect(out.lastTickAt).toBeNull();
  });
});
