import { describe, expect, it } from "vitest";
import { ledgerCsv, reportJson } from "./report-export";
import { normalizeReport } from "./report-model";

const REPORT = normalizeReport({
  status: "ok",
  symbol: "AAPL",
  interval: "1d",
  source: "yahoo",
  as_of: "2026-06-01T00:00:00+00:00",
  bars: 260,
  metrics: { observations: 200, sample_sufficient: true, sharpe: null, total_return: 0.1 },
  trades: [
    {
      entry_time: "2025-01-02",
      exit_time: "2025-01-09",
      side: "long",
      qty: 2,
      entry_price: 100,
      exit_price: 110,
      gross_pnl: 20,
      commission_paid: 1.6,
      funding_paid: 0,
      net_pnl: 18.4,
      exit_reason: "rule",
      bar_index_entry: 3,
      bar_index_exit: 9,
    },
    {
      entry_time: "2025-02-01",
      exit_time: "2025-02-03",
      side: "long",
      qty: 1,
      entry_price: 50,
      exit_price: 45,
      gross_pnl: -5,
      commission_paid: 0.4,
      funding_paid: 0,
      net_pnl: -5.4,
      exit_reason: "sl_hit",
      bar_index_entry: 30,
      bar_index_exit: 32,
    },
  ],
  trade_ledger: { total: 2, truncated: false, cap: 5000 },
  provenance: {
    source: "OHLCV provider",
    interval: "1d",
    bars: 260,
    costs: { fee_bps: 8, allow_short: true },
  },
});

describe("ledgerCsv", () => {
  it("writes provenance lines, the header and one row per trade", () => {
    const csv = ledgerCsv(REPORT);
    const lines = csv.trim().split("\n");
    expect(lines[0]).toBe("# source: yahoo");
    expect(lines[1]).toBe("# as_of: 2026-06-01T00:00:00+00:00");
    expect(lines[2]).toMatch(/^# note: AAPL · 1d · 260 bars · fee 8 bps per side/);
    expect(lines[3]).toMatch(/^# exported: /);
    expect(lines[4]).toBe(
      "Entry time,Exit time,Side,Quantity,Entry price,Exit price,Gross P&L,Fee,Funding,Net P&L,Exit reason,Entry bar,Exit bar",
    );
    expect(lines).toHaveLength(4 + 1 + 2);
    expect(lines[5]).toContain("18.4");
    expect(lines[6]).toContain("sl_hit");
  });

  it("states the cap when the ledger is truncated, and never drops the total silently", () => {
    const truncated = normalizeReport({
      ...REPORT,
      trades: [],
      trade_ledger: { total: 6000, truncated: true, cap: 5000 },
    });
    const trimmed = {
      ...truncated,
      trades: REPORT.trades,
      tradesTruncated: true,
      tradesTotal: 6000,
    };
    expect(ledgerCsv(trimmed)).toContain("ledger capped at the first 2 of 6000 trades");
  });

  it("writes an empty cell for a missing number, not zero", () => {
    const csv = ledgerCsv({ ...REPORT, trades: [{ entry_time: "x", net_pnl: null }] });
    const cells = csv.trim().split("\n")[5].split(",");
    expect(cells).toHaveLength(13);
    expect(cells[0]).toBe("x");
    expect(cells.slice(1).every((c) => c === "")).toBe(true);
  });
});

describe("reportJson", () => {
  it("carries provenance, metrics and gaps as null", () => {
    const parsed = JSON.parse(reportJson(REPORT));
    expect(parsed.provenance.source).toBe("yahoo");
    expect(parsed.provenance.as_of).toBe("2026-06-01T00:00:00+00:00");
    expect(parsed.metrics.sharpe).toBeNull();
    expect(parsed.trades_total).toBe(2);
    expect(parsed.trades_truncated).toBe(false);
  });
});
