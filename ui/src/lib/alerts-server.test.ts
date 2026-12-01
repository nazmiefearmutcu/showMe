/**
 * Pane rule -> sidecar ALRT request: the condition text, the minutes-to-seconds
 * cooldown conversion, and the honest outcomes (armed / client_only / error).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./functions", () => ({
  runFunction: vi.fn(),
}));

import { runFunction } from "./functions";
import {
  alertServerCondition,
  fetchServerAlerts,
  formatServerThreshold,
  syncAlertToServer,
} from "./alerts-server";
import type { AlertRow } from "./alerts";

const mockedRun = vi.mocked(runFunction);

function row(extra: Partial<AlertRow> = {}): AlertRow {
  return {
    id: "a-1",
    symbol: "aapl",
    field: "price",
    direction: "above",
    threshold: 200,
    created_at: "2026-11-30T10:00:00.000Z",
    fired_count: 0,
    active: true,
    cooldown_minutes: 15,
    ...extra,
  };
}

beforeEach(() => {
  mockedRun.mockReset();
});

describe("alertServerCondition", () => {
  it("writes above and below rules in the server grammar", () => {
    expect(alertServerCondition(row())).toBe("AAPL.price > 200");
    expect(
      alertServerCondition(
        row({ direction: "below", field: "change_pct", threshold: -2.5 }),
      ),
    ).toBe("AAPL.change_pct < -2.5");
  });

  it("maps cross directions to the server's stateful crossing operators", () => {
    expect(alertServerCondition(row({ direction: "cross_up", threshold: 200 }))).toBe(
      "AAPL.price cross_above 200",
    );
    expect(alertServerCondition(row({ direction: "cross_down", threshold: 150.5 }))).toBe(
      "AAPL.price cross_below 150.5",
    );
  });

  it("returns null when the threshold cannot be written as a condition", () => {
    expect(alertServerCondition(row({ direction: "cross_up", threshold: Number.NaN }))).toBeNull();
  });
});

describe("formatServerThreshold", () => {
  it("keeps plain decimal text the server regex accepts", () => {
    expect(formatServerThreshold(200)).toBe("200");
    expect(formatServerThreshold(0.5)).toBe("0.5");
    expect(formatServerThreshold(1e-7)).toBe("0.0000001");
    expect(formatServerThreshold(Number.NaN)).toBe("");
  });
});

describe("syncAlertToServer", () => {
  it("sends the cooldown converted from minutes to seconds", async () => {
    mockedRun.mockResolvedValue({
      data: { id: "srv-9", evaluator_status: "running", armed: true },
      status: "ok",
    } as never);
    const out = await syncAlertToServer(row({ cooldown_minutes: 15, note: "watch" }));
    expect(out).toEqual({ status: "armed", serverId: "srv-9", evaluatorStatus: "running" });
    const call = mockedRun.mock.calls[0];
    expect(call[0]).toBe("ALRT");
    expect(call[1]?.params).toEqual({
      action: "add",
      condition: "AAPL.price > 200",
      cooldown: 900,
      note: "watch",
    });
  });

  it("uses the 5 minute default when the row has no cooldown setting", async () => {
    mockedRun.mockResolvedValue({ data: { id: "srv-1" }, status: "ok" } as never);
    await syncAlertToServer(row({ cooldown_minutes: undefined }));
    expect(mockedRun.mock.calls[0][1]?.params).toMatchObject({ cooldown: 300 });
  });

  it("does not resend a rule that already has a server id", async () => {
    const out = await syncAlertToServer(row({ server_id: "srv-1" }));
    expect(out.status).toBe("armed");
    expect(mockedRun).not.toHaveBeenCalled();
  });

  it("writes a crossing rule to the server with the cross operator", async () => {
    mockedRun.mockResolvedValueOnce({
      data: { id: "s-9", condition: "AAPL.price cross_above 200", evaluator_status: "running" },
    } as never);
    const out = await syncAlertToServer(row({ direction: "cross_up", threshold: 200 }));
    expect(out.status).toBe("armed");
    expect(mockedRun).toHaveBeenCalledTimes(1);
    const [, payload] = mockedRun.mock.calls[0] as unknown as [string, { params: Record<string, unknown> }];
    expect(payload.params.condition).toBe("AAPL.price cross_above 200");
  });

  it("reports a rule with an unwritable threshold as client-only without calling the server", async () => {
    const out = await syncAlertToServer(row({ direction: "cross_up", threshold: Number.NaN }));
    expect(out.status).toBe("client_only");
    expect(mockedRun).not.toHaveBeenCalled();
  });

  it("surfaces a refused rule with the server reason", async () => {
    mockedRun.mockResolvedValue({
      data: { status: "input_error", reason: "ALRT symbol 'A B' is not a valid symbol." },
      status: "input_error",
    } as never);
    const out = await syncAlertToServer(row());
    expect(out).toEqual({
      status: "error",
      reason: "ALRT symbol 'A B' is not a valid symbol.",
    });
  });

  it("reports a transport failure as an error, never as armed", async () => {
    mockedRun.mockRejectedValue(new Error("sidecar offline"));
    const out = await syncAlertToServer(row());
    expect(out).toEqual({ status: "error", reason: "sidecar offline" });
  });
});

describe("fetchServerAlerts", () => {
  it("reads evaluator state and last server fire per rule", async () => {
    mockedRun.mockResolvedValue({
      data: {
        evaluator_status: "not_running",
        evaluator_note: "off",
        alerts: [
          {
            id: "s1",
            condition: "AAPL.price > 200",
            enabled: true,
            cooldown_seconds: 900,
            last_fired: "2026-11-30T09:00:00+00:00",
          },
          { id: 7 },
        ],
      },
      status: "ok",
    } as never);
    const out = await fetchServerAlerts();
    expect(out.evaluatorStatus).toBe("not_running");
    expect(out.evaluatorNote).toBe("off");
    expect(out.rows).toEqual([
      {
        id: "s1",
        condition: "AAPL.price > 200",
        enabled: true,
        cooldown_seconds: 900,
        last_fired: "2026-11-30T09:00:00+00:00",
      },
    ]);
  });

  it("reports an unknown evaluator state rather than guessing", async () => {
    mockedRun.mockResolvedValue({ data: {}, status: "ok" } as never);
    const out = await fetchServerAlerts();
    expect(out.evaluatorStatus).toBe("unknown");
    expect(out.rows).toEqual([]);
  });
});
