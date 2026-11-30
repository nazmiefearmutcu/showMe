import { describe, expect, it } from "vitest";
import {
  batchCounts,
  batchRowFromFailure,
  batchRowFromPayload,
  batchSummaryLine,
  batchSymbols,
  pendingBatchRows,
  runBacktestBatch,
} from "./BTFW-batch-model";

const okPayload = {
  status: "ok",
  symbol: "SPY",
  summary: { oos_total_return: 0.12, oos_sharpe: 1.1, oos_max_drawdown: -0.08 },
  // The shape the BTFW handler really returns: the ledger holds the trade events.
  metrics: { trade_count: 6 },
  trade_ledger: { rows: [], total: 14, truncated: false, cap: 200 },
};

describe("batchSymbols", () => {
  it("trims, upper-cases and drops blanks and duplicates, keeping the first order", () => {
    expect(batchSymbols([" spy ", "QQQ", "", "spy", "tlt"])).toEqual(["SPY", "QQQ", "TLT"]);
  });
});

describe("batchRowFromPayload", () => {
  it("maps a measured run to a row with the out-of-sample figures", () => {
    expect(batchRowFromPayload("SPY", okPayload)).toEqual({
      symbol: "SPY",
      status: "ok",
      totalReturn: 0.12,
      sharpe: 1.1,
      maxDrawdown: -0.08,
      trades: 14,
      reason: null,
    });
  });

  it("keeps a missing figure as null, never zero", () => {
    const row = batchRowFromPayload("SPY", {
      status: "ok",
      summary: { oos_total_return: null, oos_sharpe: "-", oos_max_drawdown: 0.05 },
      metrics: {},
    });
    expect(row.status).toBe("ok");
    expect(row.totalReturn).toBeNull();
    expect(row.sharpe).toBeNull();
    expect(row.maxDrawdown).toBe(0.05);
    expect(row.trades).toBeNull();
  });

  it("reports an ok run with no measured figure as a gap with its reason", () => {
    const row = batchRowFromPayload("XYZ", {
      status: "ok",
      summary: { oos_total_return: null, oos_sharpe: null, oos_max_drawdown: null },
    });
    expect(row.status).toBe("no_metrics");
    expect(row.totalReturn).toBeNull();
    expect(row.reason).toMatch(/without measured/);
  });

  it("maps a named failure status to an error row with the backend reason", () => {
    const row = batchRowFromPayload("SPY", {
      status: "provider_unavailable",
      reason: "yfinance returned no bars",
      summary: {},
    });
    expect(row.status).toBe("error");
    expect(row.reason).toBe("yfinance returned no bars");
    expect(row.totalReturn).toBeNull();
  });

  it("falls back to the status name when the failure carries no reason", () => {
    const row = batchRowFromPayload("SPY", { status: "run_timed_out" });
    expect(row.status).toBe("error");
    expect(row.reason).toContain("run_timed_out");
  });

  it("treats a non-object answer as an error row, not a measured one", () => {
    const row = batchRowFromPayload("SPY", "not json");
    expect(row.status).toBe("error");
    expect(row.sharpe).toBeNull();
  });
});

describe("batchRowFromFailure", () => {
  it("turns a thrown request into an error row carrying its message", () => {
    expect(batchRowFromFailure("SPY", "timed out")).toMatchObject({
      status: "error",
      reason: "timed out",
    });
    expect(batchRowFromFailure("SPY", "  ").reason).toBe("The backtest request failed.");
  });
});

describe("runBacktestBatch", () => {
  it("returns one row per symbol in the staged order, whatever order they finish in", async () => {
    const rows = await runBacktestBatch(["SPY", "QQQ", "TLT"], async (sym) => {
      await new Promise((r) => setTimeout(r, sym === "SPY" ? 20 : 1));
      return { ...okPayload, symbol: sym };
    });
    expect(rows.map((r) => r.symbol)).toEqual(["SPY", "QQQ", "TLT"]);
    expect(rows.every((r) => r.status === "ok")).toBe(true);
  });

  it("keeps going after one symbol throws and marks only that symbol as failed", async () => {
    const rows = await runBacktestBatch(["SPY", "BAD", "TLT"], async (sym) => {
      if (sym === "BAD") throw new Error("network down");
      return okPayload;
    });
    expect(rows.map((r) => r.status)).toEqual(["ok", "error", "ok"]);
    expect(rows[1].reason).toBe("network down");
  });

  it("never runs more symbols at once than the concurrency allows", async () => {
    let inFlight = 0;
    let peak = 0;
    await runBacktestBatch(
      ["A", "B", "C", "D", "E", "F"],
      async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 2));
        inFlight -= 1;
        return okPayload;
      },
      { concurrency: 2 },
    );
    expect(peak).toBe(2);
  });

  it("clamps the concurrency to at least one", async () => {
    let inFlight = 0;
    let peak = 0;
    await runBacktestBatch(
      ["A", "B", "C"],
      async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 1));
        inFlight -= 1;
        return okPayload;
      },
      { concurrency: 0 },
    );
    expect(peak).toBe(1);
  });

  it("stops starting new symbols once aborted", async () => {
    const controller = new AbortController();
    const started: string[] = [];
    const rows = await runBacktestBatch(
      ["A", "B", "C", "D"],
      async (sym) => {
        started.push(sym);
        controller.abort();
        return okPayload;
      },
      { concurrency: 1, signal: controller.signal },
    );
    expect(started).toEqual(["A"]);
    expect(rows.map((r) => r.status)).toEqual(["ok", "pending", "pending", "pending"]);
  });

  it("reports each row as it finishes", async () => {
    const seen: string[] = [];
    await runBacktestBatch(["SPY", "QQQ"], async () => okPayload, {
      onRow: (row) => seen.push(row.symbol),
    });
    expect(seen.sort()).toEqual(["QQQ", "SPY"]);
  });
});

describe("batch summary", () => {
  it("counts and describes a finished batch", () => {
    const rows = [
      batchRowFromPayload("SPY", okPayload),
      batchRowFromPayload("XYZ", { status: "ok", summary: {} }),
      batchRowFromFailure("BAD", "boom"),
      ...pendingBatchRows(["TLT"]),
    ];
    expect(batchCounts(rows)).toEqual({
      total: 4,
      ok: 1,
      noMetrics: 1,
      errors: 1,
      pending: 1,
    });
    expect(batchSummaryLine(rows)).toBe(
      "1 of 4 measured · 1 without metrics · 1 failed · 1 waiting",
    );
  });

  it("omits the parts that are zero", () => {
    expect(batchSummaryLine([batchRowFromPayload("SPY", okPayload)])).toBe(
      "1 of 1 measured",
    );
  });
});

describe("batch review fixes", () => {
  it("reads the trade count from the ledger total, the key the handler really sends", () => {
    expect(
      batchRowFromPayload("SPY", {
        status: "ok",
        summary: { oos_sharpe: 1 },
        trade_ledger: { total: 31 },
      }).trades,
    ).toBe(31);
  });

  it("falls back to metrics.trade_count when no ledger is present", () => {
    expect(
      batchRowFromPayload("SPY", {
        status: "ok",
        summary: { oos_sharpe: 1 },
        metrics: { trade_count: 4 },
      }).trades,
    ).toBe(4);
  });

  it("names the placeholder disclaimer as the reason when no run was made", () => {
    const row = batchRowFromPayload("SPY", {
      status: "placeholder",
      disclaimer: "PLACEHOLDER - no backtest was run.",
    });
    expect(row.status).toBe("error");
    expect(row.reason).toBe("PLACEHOLDER - no backtest was run.");
  });

  it("reports each symbol's start before its run, in staging order", async () => {
    const started: string[] = [];
    await runBacktestBatch(
      ["SPY", "QQQ"],
      async () => ({ status: "ok", summary: { oos_sharpe: 1 } }),
      {
        concurrency: 1,
        onStart: (s) => started.push(s),
      },
    );
    expect(started).toEqual(["SPY", "QQQ"]);
  });
});
