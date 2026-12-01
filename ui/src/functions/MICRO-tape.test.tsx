/**
 * MICRO Time & Sales panel tests.
 *
 * The transport (useFunction) and the visibility tick are mocked so each spec
 * drives one state. Pins: the trades-mode request shape and 2 s cadence, the
 * rolling buffer across polls, pause freezing the display, CSV export with
 * provenance, and the honest explicit / provider-down states.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MicroTapePanel, TAPE_POLL_MS } from "./MICRO-tape";

const downloadCsvMock = vi.fn<(...args: unknown[]) => boolean>(() => true);
vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return { ...actual, downloadCsv: (...args: unknown[]) => downloadCsvMock(...args) };
});

interface FnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown; sources?: string[]; warnings?: string[] };
  error?: Error | null;
  refetch: ReturnType<typeof vi.fn>;
}

const fn: FnState = { state: "idle", data: undefined, error: null, refetch: vi.fn() };
let lastArgs: Record<string, unknown> | undefined;
const tick = { current: 0 };

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: Record<string, unknown>) => {
    lastArgs = args;
    return { state: fn.state, data: fn.data, error: fn.error, refetch: fn.refetch };
  },
}));

vi.mock("@/lib/useVisibilityTick", () => ({
  useVisibilityTick: () => tick.current,
}));

const NOW = Date.parse("2026-11-29T12:00:00.000Z");

function trade(id: number, secondsAgo: number, side: "buy" | "sell", size = 1) {
  return {
    id: String(id),
    t: NOW - secondsAgo * 1000,
    price: 60_000 + id,
    size,
    side,
  };
}

function payload(trades: unknown[], extra: Record<string, unknown> = {}) {
  return {
    data: {
      status: "ok",
      data_mode: "live_exchange",
      symbol: "BTCUSDT",
      as_of: new Date(NOW).toISOString(),
      mode: "trades",
      trades,
      ...extra,
    },
    sources: ["binance"],
    warnings: [],
  };
}

function setFn(next: Partial<FnState>) {
  fn.state = next.state ?? "ok";
  fn.data = next.data;
  fn.error = next.error ?? null;
  fn.refetch = next.refetch ?? vi.fn();
}

beforeEach(() => {
  tick.current = 0;
  lastArgs = undefined;
  downloadCsvMock.mockClear();
  setFn({ state: "idle", data: undefined });
});

afterEach(() => {
  cleanup();
});

describe("MicroTapePanel — request contract", () => {
  it("asks the MICRO handler for trades only, with no auto refresh", () => {
    setFn({ state: "ok", data: payload([trade(1, 5, "buy")]) });
    render(<MicroTapePanel code="MICRO" symbol="BTCUSDT" />);
    expect(lastArgs?.params).toEqual({ mode: "trades", trade_limit: 500 });
    expect(lastArgs?.autoRefreshMs).toBe(false);
    expect(TAPE_POLL_MS).toBeGreaterThanOrEqual(1_000);
  });

  it("refetches on each visibility tick but not on mount", () => {
    const refetch = vi.fn();
    setFn({ state: "ok", data: payload([trade(1, 5, "buy")]), refetch });
    const { rerender } = render(<MicroTapePanel code="MICRO" symbol="BTCUSDT" />);
    expect(refetch).not.toHaveBeenCalled();
    tick.current = 1;
    rerender(<MicroTapePanel code="MICRO" symbol="BTCUSDT" />);
    expect(refetch).toHaveBeenCalledTimes(1);
  });
});

describe("MicroTapePanel — rendering", () => {
  it("renders prints from the payload with a source and as-of", () => {
    setFn({
      state: "ok",
      data: payload([trade(1, 30, "buy", 2), trade(2, 10, "sell", 1)]),
    });
    render(<MicroTapePanel code="MICRO" symbol="BTCUSDT" />);
    expect(screen.getByRole("region", { name: "Time and sales" })).toBeInTheDocument();
    expect(screen.getByText(/buffer 2\/500/)).toBeInTheDocument();
    expect(screen.getAllByText(/Binance spot aggTrades/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/As of 2026-11-29T12:00:00/).length).toBeGreaterThan(0);
  });

  it("shows buy and sell 1m flow from the real prints", () => {
    setFn({
      state: "ok",
      data: payload([trade(1, 30, "buy", 3), trade(2, 10, "sell", 1)]),
    });
    render(<MicroTapePanel code="MICRO" symbol="BTCUSDT" />);
    const flow = screen.getByRole("region", { name: "Buy and sell flow" });
    expect(within(flow).getByText("Buy 1m")).toBeInTheDocument();
    // Buy 1m and Buy 5m both read 75% of classified; both windows are partial at 30s.
    expect(within(flow).getAllByText("75% of classified · partial 30s")).toHaveLength(2);
  });

  it("keeps the buffer across polls and dedupes repeated prints", () => {
    setFn({ state: "ok", data: payload([trade(1, 30, "buy")]) });
    const { rerender } = render(<MicroTapePanel code="MICRO" symbol="BTCUSDT" />);
    setFn({
      state: "ok",
      data: payload([trade(1, 30, "buy"), trade(2, 5, "sell")]),
    });
    rerender(<MicroTapePanel code="MICRO" symbol="BTCUSDT" />);
    expect(screen.getByText(/buffer 2\/500/)).toBeInTheDocument();
  });

  it("pause freezes the displayed prints while polling continues", () => {
    setFn({ state: "ok", data: payload([trade(1, 30, "buy")]) });
    const { rerender } = render(<MicroTapePanel code="MICRO" symbol="BTCUSDT" />);
    const pause = screen.getByRole("button", { name: "Pause" });
    fireEvent.click(pause);
    expect(screen.getByRole("button", { name: "Resume" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByText(/Paused, display frozen/)).toBeInTheDocument();

    setFn({ state: "ok", data: payload([trade(1, 30, "buy"), trade(2, 5, "buy")]) });
    rerender(<MicroTapePanel code="MICRO" symbol="BTCUSDT" />);
    // Buffer grows underneath; the shown flow still counts only the frozen print.
    expect(screen.getByText(/buffer 2\/500/)).toBeInTheDocument();
    const flow = screen.getByRole("region", { name: "Buy and sell flow" });
    expect(within(flow).getByText("1 prints in 1m")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(screen.getByRole("button", { name: "Pause" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });

  it("exports the shown prints as CSV with provenance", () => {
    setFn({ state: "ok", data: payload([trade(7, 10, "sell", 2)]) });
    render(<MicroTapePanel code="MICRO" symbol="BTCUSDT" />);
    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    expect(downloadCsvMock).toHaveBeenCalledTimes(1);
    const [name, header, rows, provenance] = downloadCsvMock.mock.calls[0] as unknown as [
      string,
      string[],
      unknown[][],
      { source: string; asOf: string },
    ];
    expect(name).toBe("micro-tape-BTCUSDT");
    expect(header).toEqual(["agg_id", "time_utc", "price", "size", "taker_side"]);
    expect(rows[0][0]).toBe("7");
    expect(rows[0][4]).toBe("sell");
    expect(provenance.source).toMatch(/Binance/);
    expect(provenance.asOf).toBe(new Date(NOW).toISOString());
  });
});

describe("MicroTapePanel — honest states", () => {
  it("names the missing feed for equity symbols and never shows prints", () => {
    setFn({
      state: "ok",
      data: {
        data: {
          status: "empty",
          data_mode: "explicit_unavailable",
          symbol: "AAPL",
          reason: "Binance aggTrades is crypto only.",
          trades: [],
        },
      },
    });
    render(<MicroTapePanel code="MICRO" symbol="AAPL" />);
    expect(screen.getByText("Time and sales unavailable")).toBeInTheDocument();
    expect(screen.getByText("Binance aggTrades is crypto only.")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Time and sales" })).toBeNull();
  });

  it("shows a provider-down state when nothing was buffered", () => {
    setFn({
      state: "ok",
      data: payload([], {
        data_mode: "provider_unavailable",
        reason: "binance aggTrades status 503",
      }),
    });
    render(<MicroTapePanel code="MICRO" symbol="BTCUSDT" />);
    expect(screen.getByText("Trade feed unavailable")).toBeInTheDocument();
    expect(screen.getByText("binance aggTrades status 503")).toBeInTheDocument();
  });

  it("keeps the last prints and labels the feed down when it drops mid-session", () => {
    setFn({ state: "ok", data: payload([trade(1, 30, "buy")]) });
    const { rerender } = render(<MicroTapePanel code="MICRO" symbol="BTCUSDT" />);
    setFn({
      state: "ok",
      data: payload([], {
        data_mode: "provider_unavailable",
        reason: "binance aggTrades request failed: timeout",
      }),
    });
    rerender(<MicroTapePanel code="MICRO" symbol="BTCUSDT" />);
    expect(screen.getByRole("status")).toHaveTextContent(
      "binance aggTrades request failed: timeout Showing the last prints received.",
    );
    expect(screen.getByText(/buffer 1\/500/)).toBeInTheDocument();
  });

  it("shows a skeleton while the first load is in flight", () => {
    setFn({ state: "loading", data: undefined });
    const { container } = render(<MicroTapePanel code="MICRO" symbol="BTCUSDT" />);
    expect(container.querySelector("[data-testid='micro-tape']")).toBeNull();
    expect(screen.queryByText("Time and sales unavailable")).toBeNull();
  });

  it("surfaces a function error", () => {
    setFn({ state: "error", data: undefined, error: new Error("network down") });
    render(<MicroTapePanel code="MICRO" symbol="BTCUSDT" />);
    expect(screen.getByText("Trade tape error")).toBeInTheDocument();
    expect(screen.getByText("network down")).toBeInTheDocument();
  });
});

describe("MicroTapePanel — window anchor", () => {
  it("windows flow from the newest print when it arrived after as_of", () => {
    setFn({
      state: "ok",
      data: payload([trade(1, -2, "buy", 1), trade(2, 30, "sell", 1)]),
    });
    render(<MicroTapePanel code="MICRO" symbol="BTCUSDT" />);
    const flow = screen.getByRole("region", { name: "Buy and sell flow" });
    // The print 2 s after as_of is inside the 1m and 5m windows, so both read 50%.
    expect(within(flow).getAllByText("50% of classified · partial 32s")).toHaveLength(2);
  });
});

describe("MicroTapePanel — source label and minimum size", () => {
  it("labels every tape row with its source and filters rows by minimum size", () => {
    setFn({
      state: "ok",
      data: payload([trade(1, 30, "buy", 1), trade(2, 10, "sell", 20)]),
    });
    render(<MicroTapePanel code="MICRO" symbol="BTCUSDT" />);
    const tape = screen.getByRole("region", { name: "Time and sales" });
    const table = tape.querySelector("table");
    expect(table?.getAttribute("data-total-rows")).toBe("2");
    const sources = Array.from(tape.querySelectorAll(".tape__source")).map((el) => el.textContent);
    expect(sources).toEqual(["Binance", "Binance"]);

    fireEvent.change(screen.getByLabelText("Minimum trade size"), { target: { value: "10" } });
    expect(tape.querySelector("table")?.getAttribute("data-total-rows")).toBe("1");
    // The flow cards are computed from the prints, not from the display filter.
    const flow = screen.getByRole("region", { name: "Buy and sell flow" });
    expect(within(flow).getByText("Buy 1m")).toBeInTheDocument();
  });
});
