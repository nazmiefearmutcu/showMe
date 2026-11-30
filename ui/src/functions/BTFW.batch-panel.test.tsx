/**
 * BTFW batch panel — runs the open settings on every staged symbol only when
 * asked, shows each measured result, keeps failures as named rows, and clears
 * the table when the list or the settings change.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const runFunctionMock = vi.fn();

vi.mock("@/lib/functions", () => ({
  runFunction: (...args: unknown[]) => runFunctionMock(...args),
}));

import { BtfwBatchPanel } from "./BTFW.batch-panel";

const PARAMS = { live: false, strategy_id: "sma_crossover", window_length: "1Y" };

function answer(symbol: string) {
  if (symbol === "BAD") {
    return Promise.resolve({
      data: { status: "provider_unavailable", reason: "no bars for BAD", summary: {} },
    });
  }
  return Promise.resolve({
    data: {
      status: "ok",
      symbol,
      summary: { oos_total_return: 0.1234, oos_sharpe: 1.5, oos_max_drawdown: -0.0821 },
      metrics: { trade_count: 7 },
      trade_ledger: { rows: [], total: 9, truncated: false, cap: 200 },
    },
  });
}

beforeEach(() => {
  runFunctionMock.mockReset();
  runFunctionMock.mockImplementation((_code: string, opts: { symbol: string }) =>
    answer(opts.symbol),
  );
});

afterEach(() => {
  cleanup();
});

describe("BtfwBatchPanel", () => {
  it("runs nothing until the user presses the run button", () => {
    render(<BtfwBatchPanel symbols={["SPY", "QQQ"]} params={PARAMS} onOpen={() => {}} />);
    expect(runFunctionMock).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Run batch on 2" })).toBeTruthy();
  });

  it("runs the same settings for each symbol and shows measured results", async () => {
    render(<BtfwBatchPanel symbols={["SPY", "QQQ"]} params={PARAMS} onOpen={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Run batch on 2" }));

    await waitFor(() => expect(screen.getByText(/2 of 2 measured/)).toBeTruthy());
    const symbols = runFunctionMock.mock.calls
      .map((c) => (c[1] as { symbol: string }).symbol)
      .sort();
    expect(symbols).toEqual(["QQQ", "SPY"]);
    for (const call of runFunctionMock.mock.calls) {
      expect(call[0]).toBe("BTFW");
      expect((call[1] as { params: unknown }).params).toEqual(PARAMS);
    }
    expect(screen.getAllByText("+12.34%").length).toBe(2);
    expect(screen.getAllByText("1.50").length).toBe(2);
    expect(screen.getAllByText("-8.21%").length).toBe(2);
    expect(screen.getByText(/source: BTFW walk-forward backtest/)).toBeTruthy();
  });

  it("names a failed symbol and keeps the others", async () => {
    render(<BtfwBatchPanel symbols={["SPY", "BAD"]} params={PARAMS} onOpen={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Run batch on 2" }));
    await waitFor(() =>
      expect(screen.getByText(/1 of 2 measured · 1 failed/)).toBeTruthy(),
    );
    expect(screen.getByText("no bars for BAD")).toBeTruthy();
    expect(screen.getByText("Failed")).toBeTruthy();
  });

  it("opens a symbol in the single-symbol view from its row", async () => {
    const onOpen = vi.fn();
    render(<BtfwBatchPanel symbols={["SPY"]} params={PARAMS} onOpen={onOpen} />);
    fireEvent.click(screen.getByRole("button", { name: "Run batch on 1" }));
    const open = await screen.findByRole("button", {
      name: "Open SPY in the single-symbol view",
    });
    fireEvent.click(open);
    expect(onOpen).toHaveBeenCalledWith("SPY");
  });

  it("clears the table when the settings change, so old rows never sit beside new settings", async () => {
    const { rerender } = render(
      <BtfwBatchPanel symbols={["SPY"]} params={PARAMS} onOpen={() => {}} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Run batch on 1" }));
    await waitFor(() => expect(screen.getByText(/1 of 1 measured/)).toBeTruthy());

    rerender(
      <BtfwBatchPanel
        symbols={["SPY"]}
        params={{ ...PARAMS, window_length: "3Y" }}
        onOpen={() => {}}
      />,
    );
    expect(screen.queryByText(/measured/)).toBeNull();
    expect(screen.getByRole("button", { name: "Run batch on 1" })).toBeTruthy();
  });

  it("clears the table when the staged list changes", async () => {
    const { rerender } = render(
      <BtfwBatchPanel symbols={["SPY"]} params={PARAMS} onOpen={() => {}} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Run batch on 1" }));
    await waitFor(() => expect(screen.getByText(/1 of 1 measured/)).toBeTruthy());
    rerender(<BtfwBatchPanel symbols={["TLT", "GLD"]} params={PARAMS} onOpen={() => {}} />);
    expect(screen.queryByText(/measured/)).toBeNull();
    expect(screen.getByRole("button", { name: "Run batch on 2" })).toBeTruthy();
  });

  it("shows a gap, not a zero, for a metric the backend did not measure", async () => {
    runFunctionMock.mockImplementation(() =>
      Promise.resolve({
        data: {
          status: "ok",
          summary: { oos_total_return: 0.05, oos_sharpe: null, oos_max_drawdown: null },
          metrics: {},
        },
      }),
    );
    render(<BtfwBatchPanel symbols={["SPY"]} params={PARAMS} onOpen={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Run batch on 1" }));
    await waitFor(() => expect(screen.getByText("+5.00%")).toBeTruthy());
    // Sharpe, drawdown and trades are each a dash.
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(3);
  });

  it("turns a thrown request into a failed row", async () => {
    runFunctionMock.mockImplementation(() => Promise.reject(new Error("timed out")));
    render(<BtfwBatchPanel symbols={["SPY"]} params={PARAMS} onOpen={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Run batch on 1" }));
    await waitFor(() => expect(screen.getByText("timed out")).toBeTruthy());
    expect(screen.getByText("Failed")).toBeTruthy();
  });
});

describe("BtfwBatchPanel review fixes", () => {
  it("shows the trade count from the ledger total, not a key the handler never sends", async () => {
    render(<BtfwBatchPanel symbols={["SPY", "QQQ"]} params={PARAMS} onOpen={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Run batch on 2" }));
    await waitFor(() => expect(screen.getByText(/2 of 2 measured/)).toBeTruthy());
    expect(screen.getAllByText("9").length).toBe(2);
  });

  it("marks a symbol running while its request is out, and clears that mark when Stop is pressed", async () => {
    runFunctionMock.mockReset();
    runFunctionMock.mockImplementation(
      (_code: string, opts: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          opts.signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    render(<BtfwBatchPanel symbols={["SPY"]} params={PARAMS} onOpen={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Run batch on 1" }));
    await waitFor(() => expect(screen.getAllByText("Running").length).toBe(1));
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(screen.queryAllByText("Running").length).toBe(0));
    expect(screen.getAllByText("Waiting").length).toBe(1);
  });
});
