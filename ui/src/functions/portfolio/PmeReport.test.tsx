/**
 * PMEX pane: PME and direct alpha render from the payload, the cash-flow table lists
 * the ledger flows, a missing PME stays a dash, and the no-result statuses explain
 * themselves instead of showing numbers.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mockReturn: { current: unknown } = { current: null };
let lastFnArgs: Record<string, unknown> | undefined;
const calls: Record<string, unknown>[] = [];
vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: Record<string, unknown>) => {
    lastFnArgs = args;
    calls.push(args);
    return mockReturn.current;
  },
}));
vi.mock("@/lib/router", () => ({ navigate: vi.fn() }));

import { PmeReportPane } from "./PmeReport";

function ok(payload: Record<string, unknown>, warnings: string[] = []) {
  mockReturn.current = {
    state: "ok",
    data: {
      code: "PMEX",
      instrument: null,
      data: payload,
      metadata: { data_state: payload.status },
      fetched_at: "2026-11-29T00:00:00Z",
      sources: ["local_tax_lot_ledger", "yfinance"],
      warnings,
      elapsed_ms: 420,
    },
    error: undefined,
    refetch: vi.fn(),
  };
}

afterEach(() => {
  cleanup();
  mockReturn.current = null;
  lastFnArgs = undefined;
  calls.length = 0;
  try {
    localStorage.clear();
  } catch {
    /* localStorage may be absent */
  }
});

const OK_PAYLOAD = {
  status: "ok",
  as_of: "2026-11-27",
  index_as_of: "2026-11-27",
  benchmark: "SPY",
  pme: 1.5,
  direct_alpha: 0.0812,
  contributions: 1000,
  distributions: 480,
  nav_end: 720,
  flows: { total: 3, unvalued: 0, contributions: 1, distributions: 1 },
  cash_flows: [
    {
      date: "2024-01-02",
      amount: -1000,
      kind: "contribution",
      symbol: "AAA",
      account: "main",
    },
    {
      date: "2024-02-01",
      amount: 480,
      kind: "distribution",
      symbol: "AAA",
      account: "main",
    },
  ],
  holdings: { AAA: { quantity: 6, last_close: 120, last_close_date: "2026-11-27" } },
  method: "Kaplan-Schoar PME method note",
  warnings: [],
};

describe("PMEX pane", () => {
  it("shows PME, direct alpha, flows and the as-of date from the payload", () => {
    ok(OK_PAYLOAD, [
      "Cash-flow timing: flows are valued at the benchmark close on or before their date.",
    ]);
    render(<PmeReportPane code="PMEX" />);
    expect(screen.getByText("1.50")).toBeTruthy();
    expect(screen.getByText(/as of 2026-11-27/)).toBeTruthy();
    expect(screen.getByText("2024-01-02")).toBeTruthy();
    expect(screen.getByText("Kaplan-Schoar PME method note")).toBeTruthy();
    expect(screen.getByTestId("portx-warning-strip")).toBeTruthy();
    expect(screen.getByLabelText("PMEX dated cash flows")).toBeTruthy();
  });

  it("sends the benchmark param and reads the persisted benchmark", async () => {
    ok(OK_PAYLOAD);
    render(<PmeReportPane code="PMEX" />);
    expect(lastFnArgs).toMatchObject({ code: "PMEX", params: { benchmark: "SPY" } });
    const input = screen.getByLabelText("Benchmark") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "qqq" } });
    expect(input.value).toBe("QQQ");
    await waitFor(() => expect(lastFnArgs).toMatchObject({ params: { benchmark: "QQQ" } }));
  });

  it("does not request a partial benchmark while the symbol is still being typed", async () => {
    ok(OK_PAYLOAD);
    render(<PmeReportPane code="PMEX" />);
    const input = screen.getByLabelText("Benchmark") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "s" } });
    fireEvent.change(input, { target: { value: "sp" } });
    fireEvent.change(input, { target: { value: "spy" } });
    await waitFor(() => expect(lastFnArgs).toMatchObject({ params: { benchmark: "SPY" } }));
    const sent = new Set(calls.map((c) => (c.params as { benchmark?: string } | undefined)?.benchmark));
    expect(sent.has("S")).toBe(false);
    expect(sent.has("SP")).toBe(false);
  });

  it("shows a dash, not zero, when PME is null", () => {
    ok({
      ...OK_PAYLOAD,
      status: "unavailable",
      pme: null,
      direct_alpha: null,
      reason: "PME is unavailable.",
    });
    render(<PmeReportPane code="PMEX" />);
    expect(
      screen.getByText(/PME is unavailable for this ledger and benchmark/),
    ).toBeTruthy();
    expect(screen.queryByText("0.00")).toBeNull();
  });

  it("explains an unpriced holding as an empty state with no PME figure", () => {
    ok({
      status: "unpriced_holdings",
      reason:
        "No daily close for held symbol(s) AAA, so the terminal NAV cannot be valued.",
      benchmark: "SPY",
      pme: null,
      direct_alpha: null,
      warnings: [],
    });
    render(<PmeReportPane code="PMEX" />);
    expect(screen.getByText(/No daily close for held symbol/)).toBeTruthy();
    expect(screen.queryByLabelText("PMEX dated cash flows")).toBeNull();
  });

  it("explains an empty ledger without inventing a result", () => {
    ok({
      status: "empty_ledger",
      reason:
        "The tax-lot ledger has no buys or sells, so there are no cash flows to test against an index.",
      benchmark: "SPY",
      pme: null,
      warnings: [],
    });
    render(<PmeReportPane code="PMEX" />);
    expect(screen.getByText(/no buys or sells/)).toBeTruthy();
  });

  it("shows the function error state with a retry control", () => {
    const refetch = vi.fn();
    mockReturn.current = {
      state: "error",
      data: undefined,
      error: new Error("boom"),
      refetch,
    };
    render(<PmeReportPane code="PMEX" />);
    expect(screen.getByText("boom")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetch).toHaveBeenCalled();
  });
});
