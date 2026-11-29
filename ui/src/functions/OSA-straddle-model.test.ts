import { describe, expect, it } from "vitest";
import {
  fmtMoney,
  fmtPct,
  fmtTime,
  pnlSeries,
  statusMessage,
  summaryItems,
  tradeRows,
  type StraddlePayload,
} from "./OSA-straddle-model";

const BASE: StraddlePayload = {
  status: "ok",
  model: "model",
  pnl: [],
  trades: [],
  summary: null,
};

describe("straddle formatting", () => {
  it("renders missing numbers as a dash, never as zero", () => {
    expect(fmtMoney(null)).toBe("—");
    expect(fmtMoney(Number.NaN)).toBe("—");
    expect(fmtPct(undefined)).toBe("—");
    expect(fmtTime("not a time")).toBe("—");
    expect(fmtMoney(0)).toBe("0.00");
  });

  it("formats percentages and UTC timestamps", () => {
    expect(fmtPct(0.0125)).toBe("1.25%");
    expect(fmtTime("2026-11-27T14:05:00+00:00")).toBe("2026-11-27 14:05 UTC");
  });
});

describe("straddle P&L series", () => {
  it("builds cumulative and open series on time, dropping points without a valid time", () => {
    const series = pnlSeries([
      { ts: "2026-11-27T14:05:00+00:00", cum_pnl: 1, open_pnl: 0.5 },
      { ts: "bad", cum_pnl: 9, open_pnl: 9 },
      { ts: "2026-11-27T14:00:00+00:00", cum_pnl: null, open_pnl: 0 },
    ]);
    expect(series.map((s) => s.id)).toEqual(["cum_pnl", "open_pnl"]);
    const cum = series[0]!;
    expect(cum.points).toHaveLength(2);
    expect(cum.points[0]?.v).toBeNull();
    expect(cum.points[1]?.v).toBe(1);
    expect(cum.points[0]!.t).toBeLessThan(cum.points[1]!.t);
  });

  it("returns no series when nothing has a valid time", () => {
    expect(pnlSeries([{ ts: "x", cum_pnl: 1, open_pnl: 1 }])).toEqual([]);
  });
});

describe("straddle summary and trades", () => {
  it("lists the summary with costs and slippage per leg", () => {
    const items = summaryItems({
      ...BASE,
      iv: 0.25,
      atm_strike: 100,
      days_to_expiry: 30,
      bars_used: 10,
      skipped_bars: 2,
      summary: {
        total_pnl: 1.5,
        total_costs: 0.2,
        slippage_pct_per_leg: 0.001,
        trades: 2,
        recentres: 1,
        max_drawdown: 0.5,
      },
    });
    const map = Object.fromEntries(items.map((i) => [i.label, i.value]));
    expect(map["Total P&L (model)"]).toBe("1.50");
    expect(map["Total costs"]).toBe("0.20");
    expect(map["Slippage per leg"]).toBe("0.10%");
    expect(map["ATM implied vol"]).toBe("25.00%");
    expect(map["Bars skipped (gaps)"]).toBe("2");
  });

  it("shows dashes in the summary when the summary is absent", () => {
    const items = summaryItems(BASE);
    expect(items.find((i) => i.label === "Total P&L (model)")?.value).toBe("—");
  });

  it("names re-centring and expiry in the trade log", () => {
    const rows = tradeRows([
      {
        open_ts: "2026-11-27T14:00:00+00:00",
        close_ts: "2026-11-27T14:05:00+00:00",
        strike: 100,
        premium_received: 5,
        close_value: 4,
        costs: 0.1,
        pnl: 0.9,
        reason: "recentre",
      },
      {
        open_ts: "2026-11-27T14:05:00+00:00",
        close_ts: "2026-11-27T15:00:00+00:00",
        strike: 101,
        premium_received: 4,
        close_value: 3,
        costs: 0,
        pnl: 1,
        reason: "end_of_bars",
      },
    ]);
    expect(rows.map((r) => r.reason)).toEqual(["Re-centred", "End of bars"]);
    expect(rows[0]?.pnl).toBe("0.90");
  });
});

describe("straddle status message", () => {
  it("is null for ok and names the missing inputs for needs_input", () => {
    expect(statusMessage({ ...BASE, status: "ok" })).toBeNull();
    const msg = statusMessage({
      ...BASE,
      status: "needs_input",
      reason: "No bars",
      missing: ["bars"],
    });
    expect(msg).toEqual({
      tone: "needs_input",
      title: "Needs input",
      body: "No bars",
      missing: ["bars"],
    });
  });

  it("reports provider and input problems as errors", () => {
    expect(
      statusMessage({ ...BASE, status: "provider_unavailable", reason: "down" })?.tone,
    ).toBe("error");
    const bad = statusMessage({
      ...BASE,
      status: "input_error",
      errors: [{ param: "threshold", message: "too big" }],
    });
    expect(bad?.body).toBe("too big");
    expect(statusMessage({ ...BASE, status: "weird" })?.title).toBe("Status weird");
  });
});
