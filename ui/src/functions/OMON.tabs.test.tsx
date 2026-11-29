/**
 * OMON views: tabs, KPI honesty states (PCR, max pain, IV rank), in-cell OI
 * bars and ITM shading, the screener's URL-query filters, and the empty
 * states of the max-pain and build-up views.
 *
 * useFunction and the visibility tick are mocked, so no network is used.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { OMONPane } from "./OMON";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?:
    | {
        data?: unknown;
        warnings?: string[];
        metadata?: Record<string, unknown>;
        sources?: string[];
      }
    | undefined;
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };

function setMockFn(next: MockFnState) {
  mockFn.state = next.state;
  mockFn.data = next.data;
  mockFn.error = next.error ?? null;
}

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockFn.state,
    data: mockFn.data,
    error: mockFn.error,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/lib/useVisibilityTick", () => ({
  useVisibilityTick: () => 0,
}));

function row(strike: number, over: Record<string, number | null> = {}) {
  return {
    strike,
    moneyness: strike / 100,
    call_bid: 3,
    call_ask: 3.2,
    call_oi: 1000,
    call_volume: 300,
    call_iv: 0.3,
    call_delta: 0.5,
    put_bid: 2.8,
    put_ask: 3,
    put_oi: 800,
    put_volume: 200,
    put_iv: 0.32,
    put_delta: -0.5,
    ...over,
  };
}

function payload(overrides: Record<string, unknown> = {}) {
  return {
    data: {
      data: {
        status: "ok",
        underlier: "AAPL",
        expiry: "2026-07-17",
        expiries: ["2026-07-17"],
        spot: 100.25,
        rows: [
          row(95),
          row(100, { call_oi: 4000, put_oi: 2000 }),
          row(105),
          row(110, { call_oi: null }),
        ],
        series: [],
        summary: {
          underlier: "AAPL",
          expiry: "2026-07-17",
          spot: 100.25,
          atm_iv: 0.31,
          total_call_oi: 7000,
          total_put_oi: 3600,
          strike_count: 4,
        },
        pcr: { pcr_oi: 0.51, pcr_volume: 0.8 },
        max_pain: {
          max_pain_strike: 100,
          min_pain: 1234,
          curve: [
            { strike: 95, pain: 5000 },
            { strike: 100, pain: 1234 },
            { strike: 105, pain: 4000 },
          ],
          coverage: 0.75,
          method: "Writer intrinsic payout.",
          caveat: "Open interest is complete for 75% of strikes.",
        },
        iv_rank: {
          status: "building_history",
          rank: null,
          percentile: null,
          history_days: 4,
          required_days: 30,
          collecting_since: "2026-11-24",
          reason: "4 of 30 prior trading days stored",
        },
        buildup: {
          status: "collecting_since",
          baseline_date: null,
          collecting_since: "2026-11-24",
          live: true,
          rows: [],
          counts: {},
        },
        oi_history: {
          day: "2026-11-27",
          expiry: "2026-07-17",
          strike: 100,
          strike_source: "atm",
          interval_s: 300,
          accumulating_since: null,
          points: [],
          strikes: [95, 100, 105, 110],
        },
        ...overrides,
      },
      warnings: [] as string[],
      metadata: { data_mode: "live_yfinance", as_of: "2026-11-27" },
      sources: ["yfinance"],
      elapsed_ms: 12,
    },
  };
}

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  setMockFn({ state: "idle", data: undefined });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => null as unknown as CanvasRenderingContext2D,
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("OMON views", () => {
  it("offers five views with the chain selected by default", () => {
    setMockFn({ state: "ok", ...payload() });
    render(<OMONPane code="OMON" symbol="AAPL" />);
    const tabs = screen.getAllByRole("tab").map((t) => t.textContent);
    expect(tabs).toEqual(["Chain", "OI profile", "Max pain", "Screener", "Build-up"]);
    expect(screen.getByRole("tab", { name: "Chain" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByLabelText("OMON call chain")).toBeInTheDocument();
  });

  it("shows PCR and max pain, and the IV rank as building history until 30 days exist", () => {
    setMockFn({ state: "ok", ...payload() });
    render(<OMONPane code="OMON" symbol="AAPL" />);
    expect(screen.getByText("0.510")).toBeInTheDocument();
    expect(screen.getByText("volume PCR 0.800")).toBeInTheDocument();
    expect(screen.getByText("building")).toBeInTheDocument();
    expect(
      screen.getByText(/collecting since 2026-11-24 · 4\/30 days/),
    ).toBeInTheDocument();
  });

  it("shows an IV rank value with its percentile once the history is ready", () => {
    setMockFn({
      state: "ok",
      ...payload({
        iv_rank: {
          status: "ok",
          rank: 62.4,
          percentile: 70,
          history_days: 45,
          required_days: 30,
          collecting_since: "2026-10-01",
        },
      }),
    });
    render(<OMONPane code="OMON" symbol="AAPL" />);
    expect(screen.getByText("62")).toBeInTheDocument();
    expect(screen.getByText(/percentile 70 · 45d history/)).toBeInTheDocument();
  });

  it("draws in-cell OI bars and shades in-the-money calls below spot", () => {
    setMockFn({ state: "ok", ...payload() });
    render(<OMONPane code="OMON" symbol="AAPL" />);
    expect(screen.getAllByTestId("omon-oi-bar").length).toBeGreaterThan(0);
    // Spot 100.25, CALLS view: strikes 95 and 100 are in the money (calls below
    // spot); 105 and 110 are not. Six side columns per ITM row = 12 shaded cells.
    const tinted = document.querySelectorAll('[data-itm="true"]');
    expect(tinted.length).toBe(12);
  });

  it("switches to the screener and filters the chain by minimum OI", () => {
    setMockFn({ state: "ok", ...payload() });
    render(<OMONPane code="OMON" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("tab", { name: "Screener" }));
    expect(screen.getByText("4 of 4 strikes match")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Minimum open interest"), {
      target: { value: "1500" },
    });
    expect(screen.getByText(/1 of 4 strikes match/)).toBeInTheDocument();
  });

  it("keeps screener filters in the page URL query and out of browser storage", () => {
    setMockFn({ state: "ok", ...payload() });
    render(<OMONPane code="OMON" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("tab", { name: "Screener" }));
    fireEvent.change(screen.getByLabelText("Minimum open interest"), {
      target: { value: "1500" },
    });
    expect(window.location.search).toContain("minOi=1500");
    const stored = Object.keys(localStorage).join(",");
    expect(stored).not.toMatch(/minOi|screen/i);
  });

  it("shows the max-pain curve, and an honest empty state when max pain is not computed", () => {
    setMockFn({ state: "ok", ...payload() });
    const first = render(<OMONPane code="OMON" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("tab", { name: "Max pain" }));
    expect(screen.getByTestId("omon-max-pain")).toBeInTheDocument();
    first.unmount();

    setMockFn({
      state: "ok",
      ...payload({
        max_pain: {
          max_pain_strike: null,
          curve: [],
          caveat: "Max pain not computed: no open interest reported on any strike.",
        },
      }),
    });
    render(<OMONPane code="OMON" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("tab", { name: "Max pain" }));
    expect(screen.getByTestId("omon-max-pain-empty")).toHaveTextContent(
      "Max pain not computed",
    );
  });

  it("says the build-up is collecting until a previous snapshot exists", () => {
    setMockFn({ state: "ok", ...payload() });
    render(<OMONPane code="OMON" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("tab", { name: "Build-up" }));
    expect(screen.getByTestId("omon-buildup-empty")).toHaveTextContent(
      "Collecting since 2026-11-24",
    );
  });

  it("renders build-up states once a baseline is stored", () => {
    setMockFn({
      state: "ok",
      ...payload({
        buildup: {
          status: "ok",
          baseline_date: "2026-11-26",
          collecting_since: null,
          live: true,
          counts: {
            long_buildup: 1,
            short_buildup: 0,
            short_covering: 0,
            long_unwinding: 0,
            flat: 0,
          },
          rows: [
            {
              strike: 100,
              side: "call",
              ltp: 2.1,
              ltp_prev: 1.5,
              ltp_change_pct: 40,
              oi: 4000,
              oi_prev: 3000,
              oi_change: 1000,
              oi_change_pct: 33.3,
              state: "long_buildup",
            },
          ],
        },
      }),
    });
    render(<OMONPane code="OMON" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("tab", { name: "Build-up" }));
    expect(screen.getByText("Long build-up:")).toBeInTheDocument();
    expect(screen.getByText(/Baseline: close of 2026-11-26/)).toBeInTheDocument();
  });

  it("offers the OI profile with its window control and an intraday empty state", () => {
    setMockFn({ state: "ok", ...payload() });
    render(<OMONPane code="OMON" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("tab", { name: "OI profile" }));
    expect(screen.getByText("WINDOW")).toBeInTheDocument();
    expect(screen.getByTestId("omon-oi-profile")).toBeInTheDocument();
    expect(screen.getByTestId("omon-intraday")).toHaveTextContent(
      "accumulating from the first live poll today",
    );
  });
});
