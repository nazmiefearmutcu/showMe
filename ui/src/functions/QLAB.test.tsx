/**
 * QLAB pane: honest states and tool switching. useFunction is mocked, so no
 * sidecar or network is involved.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QLABPane } from "./QLAB";

let mockPayload: Record<string, unknown> | undefined;
let lastArgs: Record<string, unknown> = {};

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: Record<string, unknown>) => {
    lastArgs = args;
    return {
      state: "ok",
      data: mockPayload === undefined ? undefined : { data: mockPayload },
      error: undefined,
      refetch: () => undefined,
    };
  },
}));

afterEach(() => {
  cleanup();
  mockPayload = undefined;
  lastArgs = {};
});

describe("QLABPane", () => {
  it("shows the named provider state and no numbers when nothing was computed", () => {
    mockPayload = {
      mode: "labels",
      status: "provider_unavailable",
      reason: "OHLCV provider unavailable; nothing was computed.",
      labels: null,
    };
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    expect(
      screen.getAllByText(/Provider unavailable: nothing computed/i).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText("Purge (bars)")).toBeNull();
  });

  it("switches tools and sends the matching mode to the backend", () => {
    mockPayload = undefined;
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    expect(lastArgs.code).toBe("QLAB");
    expect((lastArgs.params as Record<string, unknown>).mode).toBe("labels");
    fireEvent.click(screen.getByRole("radio", { name: "Quotes" }));
    expect((lastArgs.params as Record<string, unknown>).mode).toBe("avs");
  });

  it("renders the quote model with an assumption note and null-safe values", () => {
    mockPayload = {
      mode: "avs",
      status: "ok",
      source: "user_inputs",
      as_of: "2026-11-29T00:00:00+00:00",
      quotes: {
        bid: 99.5,
        ask: 100.5,
        reservation_price: 100,
        spread_bps: 100,
        mid: 100,
        k: 1.5,
      },
    };
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("radio", { name: "Quotes" }));
    expect(screen.getByText(/arrival intensity k is an assumption/i)).toBeTruthy();
    expect(screen.getByText("99.5000")).toBeTruthy();
  });

  it("renders a book walk that exceeds displayed depth as its named state", () => {
    mockPayload = {
      mode: "book",
      status: "ok",
      source: "binance L2 depth (keyless)",
      walk: {
        status: "exceeds_displayed_depth",
        avg_fill: 101.5,
        slippage_bps: 49.5,
        filled: 5,
        unfilled: 95,
        levels_used: 2,
        best_price: 101,
      },
    };
    render(<QLABPane code="QLAB" symbol="BTCUSDT" />);
    fireEvent.click(screen.getByRole("radio", { name: "Book walk" }));
    expect(screen.getByText("49.5 bps")).toBeTruthy();
  });

  it("renders each trend model as its own table with the slope and p-value", () => {
    mockPayload = {
      mode: "cfa",
      status: "ok",
      analysis: "trend",
      source: "yfinance",
      as_of: "2026-11-29T00:00:00+00:00",
      result: {
        linear: { model: "linear", slope: 0.00123, t_stat: 3.2, p_value: 0.0021, n: 120, dof: 118 },
        quadratic: { model: "quadratic", quadratic_coef: -0.00001, p_value: 0.4 },
      },
    };
    render(<QLABPane code="QLAB" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("radio", { name: "Statistics" }));
    expect(screen.getByRole("table", { name: "linear trend" })).toBeTruthy();
    expect(screen.getByText("0.001230")).toBeTruthy();
    expect(screen.getByText("0.0021")).toBeTruthy();
    expect(screen.getByText("118")).toBeTruthy();
    expect(screen.getByRole("table", { name: "quadratic trend" })).toBeTruthy();
  });

  it("shows the partial fill when the book walk exceeds displayed depth", () => {
    mockPayload = {
      mode: "book",
      status: "exceeds_displayed_depth",
      source: "binance L2 depth (keyless)",
      walk: {
        status: "exceeds_displayed_depth",
        avg_fill: 100.5,
        slippage_bps: 49.5,
        filled: 2,
        unfilled: 3,
        levels_used: 1,
        best_price: 101,
      },
    };
    render(<QLABPane code="QLAB" symbol="BTCUSDT" />);
    fireEvent.click(screen.getByRole("radio", { name: "Book walk" }));
    expect(screen.getByText("49.5 bps")).toBeTruthy();
    expect(screen.getAllByText(/Size exceeds displayed depth/i).length).toBeGreaterThan(0);
  });
});
