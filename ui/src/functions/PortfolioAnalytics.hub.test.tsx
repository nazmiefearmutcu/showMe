/**
 * Analytics hub (PortfolioAnalyticsHubPane): the six-tab row switches sections over
 * the PNAV payload, the Optimization tab only fetches PORT_OPT while it is open, and
 * every empty or failed state explains itself instead of showing numbers.
 *
 * Lives in its own file so the shared PortfolioAnalytics test mocks stay untouched.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

// Each useFunction call is routed by code, so PNAV and PORT_OPT can answer differently.
const byCode: Record<string, unknown> = {};
const calls: Array<{ code?: string; params?: Record<string, unknown>; enabled?: boolean }> =
  [];
vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: {
    code?: string;
    params?: Record<string, unknown>;
    enabled?: boolean;
  }) => {
    calls.push(args);
    return (
      byCode[args.code ?? ""] ?? {
        state: "idle",
        data: undefined,
        error: null,
        refetch: () => {},
      }
    );
  },
}));
vi.mock("@/lib/router", () => ({ navigate: vi.fn() }));
vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    TimeSeriesChart: (props: { testId?: string; series: Array<{ id: string }> }) => (
      <div data-testid={props.testId ?? "ts-chart"}>
        {props.series.map((s) => s.id).join(",")}
      </div>
    ),
  };
});

import { PortfolioAnalyticsHubPane } from "./PortfolioAnalytics";

function ok(code: string, payload: Record<string, unknown>, warnings: string[] = []) {
  byCode[code] = {
    state: "ok",
    data: {
      code,
      instrument: null,
      data: payload,
      metadata: {},
      fetched_at: "2026-11-29T00:00:00Z",
      sources: ["local_tax_lot_ledger", "yfinance"],
      warnings,
      elapsed_ms: 120,
    },
    error: undefined,
    refetch: vi.fn(),
  };
}

afterEach(() => {
  cleanup();
  for (const key of Object.keys(byCode)) delete byCode[key];
  calls.length = 0;
  try {
    localStorage.clear();
  } catch {
    /* localStorage may be absent */
  }
});

const POINTS = [
  { d: "2026-01-02", nav: 1000, twr: 100, bench: 100, cost: 1000, dd: 0 },
  { d: "2026-01-05", nav: 980, twr: 98, bench: 99, cost: 1000, dd: -0.02 },
  { d: "2026-01-06", nav: 1100, twr: 110, bench: 104, cost: 1000, dd: 0 },
];

const PNAV_OK = {
  status: "ok",
  as_of: "2026-01-06",
  benchmark: "SPY",
  ledger: { trades: 2, buys: 2, sells: 0, symbols: ["AAA", "BBB"], accounts: ["main"] },
  series: { points: POINTS, basis: "NAV at market value" },
  kpis: {
    nav_last: 1100,
    cost_basis_last: 1000,
    unrealized_vs_cost: 100,
    twr_total: 0.1,
    cagr: 0.2,
    vol_annual: 0.15,
    sharpe: 1.2,
    max_drawdown: -0.02,
    current_drawdown: 0,
  },
  drawdowns: {
    current: 0,
    max: -0.02,
    periods: [
      {
        peak: "2026-01-02",
        trough: "2026-01-05",
        recovery: "2026-01-06",
        depth: -0.02,
        days_to_trough: 3,
        days_to_recover: 1,
        length_days: 4,
        open: false,
      },
    ],
  },
  periods: [
    {
      label: "1Y",
      start: null,
      end: null,
      portfolio: 0.1,
      benchmark: 0.04,
      excess: 0.06,
      note: null,
    },
  ],
  relative: { beta: 0.9, tracking_error: 0.05 },
  rolling: {
    windows: [63],
    points: [{ d: "2026-01-06", vol_63: 0.15, sharpe_63: 1.1, beta_63: 0.9 }],
  },
};

const PORT_OPT_OK = {
  status: "ok",
  covariance_model: "ledoit_wolf",
  summary: { as_of: "2026-01-06", lookback_calendar_days: 756 },
  hrp: { weights: { AAA: 0.6, BBB: 0.4 }, return: 0.11, vol: 0.14, sharpe: 0.5 },
  min_tracking_error: {
    weights: { AAA: 0.5, BBB: 0.5 },
    return: 0.1,
    vol: 0.13,
    sharpe: 0.45,
    tracking_error: 0.03,
  },
};

function clickTab(label: string) {
  fireEvent.click(screen.getByRole("tab", { name: label }));
}

describe("PortfolioAnalyticsHubPane tab row", () => {
  it("shows six tabs and opens on Overview with the NAV tile and the TWR chart", () => {
    ok("PNAV", PNAV_OK);
    render(<PortfolioAnalyticsHubPane code="PORT_HUB" />);
    for (const label of [
      "Overview",
      "Benchmark",
      "Optimization",
      "Rebased",
      "Drawdowns",
      "Rolling",
    ]) {
      expect(screen.getByRole("tab", { name: label })).toBeTruthy();
    }
    expect(
      screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected"),
    ).toBe("true");
    expect(screen.getByTestId("hub-overview-chart").textContent).toContain("twr");
    expect(screen.getByText("TWR since first trade")).toBeTruthy();
  });

  it("switches to Rebased, Drawdowns and Rolling and shows each section's own content", () => {
    ok("PNAV", PNAV_OK);
    render(<PortfolioAnalyticsHubPane code="PORT_HUB" />);

    clickTab("Rebased");
    expect(screen.getByTestId("hub-rebased-chart")).toBeTruthy();
    expect(screen.queryByTestId("hub-overview-chart")).toBeNull();

    clickTab("Drawdowns");
    expect(screen.getByLabelText("Worst drawdown periods")).toBeTruthy();
    expect(screen.getByTestId("hub-drawdown-chart")).toBeTruthy();

    clickTab("Rolling");
    expect(screen.getByTestId("hub-rolling-vol")).toBeTruthy();
    expect(screen.getByTestId("hub-rolling-sharpe")).toBeTruthy();
  });

  it("shows the benchmark period table and relative risk metrics", () => {
    ok("PNAV", PNAV_OK);
    render(<PortfolioAnalyticsHubPane code="PORT_HUB" />);
    clickTab("Benchmark");
    expect(screen.getByLabelText("Portfolio against benchmark by period")).toBeTruthy();
    expect(screen.getByText("Tracking error (annual)")).toBeTruthy();
  });

  it("shows alpha and tracking error as percent and drops non-metric payload keys", () => {
    ok("PNAV", {
      ...PNAV_OK,
      relative: { alpha_annual: 0.031, beta: 0.9, tracking_error: 0.05, n_aligned: 250, insufficient: false },
    });
    render(<PortfolioAnalyticsHubPane code="PORT_HUB" />);
    clickTab("Benchmark");
    expect(screen.getByLabelText("Relative risk metrics against the benchmark")).toBeTruthy();
    expect(screen.getByText("3.10%")).toBeTruthy();
    expect(screen.getByText("5.00%")).toBeTruthy();
    expect(screen.getByText("0.900")).toBeTruthy();
    expect(screen.getByText("250")).toBeTruthy();
    expect(screen.queryByText("insufficient")).toBeNull();
    expect(screen.queryByText("n aligned")).toBeNull();
  });

  it("shows the relative-risk empty note, not dashes, when the payload has too few aligned days", () => {
    ok("PNAV", { ...PNAV_OK, relative: { insufficient: true, n_aligned: 3 } });
    render(<PortfolioAnalyticsHubPane code="PORT_HUB" />);
    clickTab("Benchmark");
    expect(screen.getByText("Relative metrics need more priced days.")).toBeTruthy();
  });

  it("remembers the chosen tab for the next visit", () => {
    ok("PNAV", PNAV_OK);
    const first = render(<PortfolioAnalyticsHubPane code="PORT_HUB" />);
    clickTab("Drawdowns");
    first.unmount();
    render(<PortfolioAnalyticsHubPane code="PORT_HUB" />);
    expect(
      screen.getByRole("tab", { name: "Drawdowns" }).getAttribute("aria-selected"),
    ).toBe("true");
  });
});

describe("PortfolioAnalyticsHubPane optimization tab", () => {
  it("does not fetch PORT_OPT until the Optimization tab opens", () => {
    ok("PNAV", PNAV_OK);
    render(<PortfolioAnalyticsHubPane code="PORT_HUB" />);
    const optCalls = calls.filter((c) => c.code === "PORT_OPT");
    expect(optCalls.every((c) => c.enabled === false)).toBe(true);
    clickTab("Optimization");
    const latest = calls.filter((c) => c.code === "PORT_OPT").at(-1);
    expect(latest?.enabled).toBe(true);
    expect(latest?.params).toMatchObject({
      symbols: ["AAA", "BBB"],
      mode: "methods",
      risk_model: "ledoit_wolf",
      benchmark: "SPY",
    });
  });

  it("lists the method summary with ex-ante return, vol, Sharpe and tracking error", () => {
    ok("PNAV", PNAV_OK);
    ok("PORT_OPT", PORT_OPT_OK);
    render(<PortfolioAnalyticsHubPane code="PORT_HUB" />);
    clickTab("Optimization");
    expect(screen.getByLabelText("Optimiser methods on ledger holdings")).toBeTruthy();
    expect(screen.getByText("HRP")).toBeTruthy();
    expect(screen.getByText("Min tracking error")).toBeTruthy();
    expect(screen.getByText(/ex-ante, annualised/)).toBeTruthy();
    expect(screen.getByText(/lookback 756 calendar days/)).toBeTruthy();
  });

  it("explains that the optimiser needs two ledger symbols instead of running it", () => {
    ok("PNAV", { ...PNAV_OK, ledger: { ...PNAV_OK.ledger, symbols: ["AAA"] } });
    render(<PortfolioAnalyticsHubPane code="PORT_HUB" />);
    clickTab("Optimization");
    expect(screen.getByText("Needs two or more ledger symbols")).toBeTruthy();
    expect(
      calls.filter((c) => c.code === "PORT_OPT").every((c) => c.enabled === false),
    ).toBe(true);
  });
});

describe("PortfolioAnalyticsHubPane empty and error states", () => {
  it("explains an empty ledger and shows no tab content", () => {
    ok("PNAV", {
      status: "empty_ledger",
      reason:
        "The tax-lot ledger has no buys or sells. Record lots with LOTS to build a NAV.",
      benchmark: "SPY",
      as_of: "2026-01-06",
    });
    render(<PortfolioAnalyticsHubPane code="PORT_HUB" />);
    expect(screen.getByText("No ledger positions")).toBeTruthy();
    expect(screen.getByText(/Record lots with LOTS/)).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "Overview" })).toBeNull();
  });

  it("names insufficient history without drawing an empty chart", () => {
    ok("PNAV", {
      status: "insufficient_history",
      reason: "Only 3 priced day(s); at least 20 are needed for risk statistics.",
      benchmark: "SPY",
      as_of: "2026-01-06",
    });
    render(<PortfolioAnalyticsHubPane code="PORT_HUB" />);
    expect(screen.getByText("Not enough priced history")).toBeTruthy();
    expect(screen.getByText(/Only 3 priced day/)).toBeTruthy();
  });

  it("offers a retry when the ledger request fails", () => {
    const refetch = vi.fn();
    byCode.PNAV = {
      state: "error",
      data: undefined,
      error: new Error("network down"),
      refetch,
    };
    render(<PortfolioAnalyticsHubPane code="PORT_HUB" />);
    expect(screen.getByText("network down")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetch).toHaveBeenCalled();
  });

  it("reports an optimiser with no method output as an empty state", () => {
    ok("PNAV", PNAV_OK);
    ok("PORT_OPT", { status: "input_error", reason: "universe too small" });
    render(<PortfolioAnalyticsHubPane code="PORT_HUB" />);
    clickTab("Optimization");
    expect(screen.getByText("No optimiser output")).toBeTruthy();
    expect(screen.getByText("universe too small")).toBeTruthy();
  });
});

describe("PortfolioAnalyticsHubPane stat tone", () => {
  it("leaves the TWR and drawdown tiles neutral when the figure is missing", () => {
    ok("PNAV", {
      ...PNAV_OK,
      kpis: { ...PNAV_OK.kpis, twr_total: null, max_drawdown: null },
    });
    render(<PortfolioAnalyticsHubPane code="PORT_HUB" />);
    const twr = screen.getByText("TWR since first trade").closest(".stat-card");
    const dd = screen.getByText("Max drawdown").closest(".stat-card");
    expect(twr?.className).toContain("stat-card--neutral");
    expect(dd?.className).toContain("stat-card--neutral");
  });

  it("colours a negative TWR as negative and a positive one as positive", () => {
    ok("PNAV", { ...PNAV_OK, kpis: { ...PNAV_OK.kpis, twr_total: -0.05 } });
    const { unmount } = render(<PortfolioAnalyticsHubPane code="PORT_HUB" />);
    expect(
      screen.getByText("TWR since first trade").closest(".stat-card")?.className,
    ).toContain("stat-card--negative");
    unmount();
    ok("PNAV", PNAV_OK);
    render(<PortfolioAnalyticsHubPane code="PORT_HUB" />);
    expect(
      screen.getByText("TWR since first trade").closest(".stat-card")?.className,
    ).toContain("stat-card--positive");
  });
});
