/**
 * CIDX pane pins: named unavailable states (no silent method substitution),
 * constituents and rebalance log, the metrics tab, and symbol input committed on
 * Enter rather than per keystroke.
 *
 * useFunction is mocked to drive each state and to capture the params it is
 * called with; the canvas chart is stubbed to a placeholder.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { CidxReport } from "./CIDX-model";

const mockFn = vi.hoisted(() => ({
  state: "ok" as "idle" | "loading" | "ok" | "error" | "refreshing",
  data: undefined as { data: unknown } | undefined,
  error: null as Error | null,
  calls: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown> }) => {
    mockFn.calls.push(args.params ?? {});
    return {
      state: mockFn.state,
      data: mockFn.data,
      error: mockFn.error,
      refetch: () => {},
    };
  },
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    TimeSeriesChart: (p: { testId?: string; series: { id: string }[] }) => (
      <div
        data-testid={p.testId ?? "ts-chart"}
        data-series={p.series.map((s) => s.id).join(",")}
      />
    ),
  };
});

const savedMock = vi.hoisted(() => ({
  defs: [] as Record<string, unknown>[],
  posts: [] as { path: string; body: Record<string, unknown> }[],
}));

vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: async (path: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      savedMock.posts.push({ path, body });
      const def = {
        id: "def-1",
        name: body.name,
        symbols: String(body.symbols).split(",").map((s) => s.trim()),
        method: body.method,
        rebalance: body.rebalance,
        benchmark: body.benchmark,
        cap: body.cap,
        fundamentals: null,
        created: 1,
        updated: 1,
      };
      savedMock.defs = [def];
      return { definition: def };
    }
    return { definitions: savedMock.defs };
  },
}));

vi.mock("@/lib/functions", () => ({
  runFunction: async () => ({
    data: {
      status: "ok",
      as_of: "2026-11-01",
      level: [{ date: "2023-01-02", value: 100 }, { date: "2023-01-03", value: 110 }],
      benchmark_level: null,
      metrics: { total_return: 0.1, benchmark_total_return: 0.05 },
    },
  }),
}));

import { CIDXPane } from "./CIDX";

function report(overrides: Partial<CidxReport> = {}): CidxReport {
  return {
    status: "ok",
    reason: null,
    as_of: "2026-11-01",
    method: "equal",
    method_label: "Equal weight",
    rebalance: "quarterly",
    benchmark: "SPY",
    symbols: ["AAA", "BBB"],
    level: [
      { date: "2023-01-02", value: 100 },
      { date: "2023-01-03", value: 101 },
    ],
    benchmark_level: [
      { date: "2023-01-02", value: 100 },
      { date: "2023-01-03", value: 100.5 },
    ],
    constituents: [
      {
        symbol: "AAA",
        weight: 0.6,
        price: 12.5,
        shares: 4,
        market_cap: 2e9,
        shares_float: null,
      },
      {
        symbol: "BBB",
        weight: 0.4,
        price: 8,
        shares: 5,
        market_cap: null,
        shares_float: null,
      },
    ],
    rebalances: [
      {
        date: "2023-01-02",
        method: "equal",
        constituents: 2,
        fallback: null,
        reason: null,
      },
    ],
    metrics: {
      total_return: 0.1,
      cagr: 0.05,
      volatility: 0.2,
      max_drawdown: -0.12,
      benchmark_total_return: 0.08,
      excess_cagr: 0.01,
      tracking_error: 0.04,
      beta: 0.9,
      correlation: 0.8,
    },
    gaps: { dropped_dates: [], dropped_count: 0 },
    warnings: [],
    ...overrides,
  };
}

function setFn(state: typeof mockFn.state, data?: CidxReport, error: Error | null = null) {
  mockFn.state = state;
  mockFn.data = data ? { data } : undefined;
  mockFn.error = error;
}

describe("CIDXPane", () => {
  beforeEach(() => {
    mockFn.calls = [];
    window.localStorage.clear();
  });
  afterEach(() => {
    cleanup();
  });

  it("shows the level chart with the index and benchmark series", () => {
    setFn("ok", report());
    render(<CIDXPane code="CIDX" />);
    expect(screen.getByTestId("cidx-level-chart").getAttribute("data-series")).toBe(
      "index,benchmark",
    );
  });

  it("names the unavailable input and does not substitute another method", () => {
    setFn(
      "ok",
      report({
        status: "method_unavailable",
        reason: "market capitalisation missing for BBB",
        level: [],
        benchmark_level: null,
        constituents: [],
      }),
    );
    render(<CIDXPane code="CIDX" />);
    expect(screen.getByText("Method not available for these inputs")).toBeTruthy();
    expect(screen.getByText(/market capitalisation missing for BBB/)).toBeTruthy();
    expect(screen.getByText(/No other method was substituted/)).toBeTruthy();
  });

  it("explains a provider outage with the reason", () => {
    setFn(
      "ok",
      report({
        status: "provider_unavailable",
        reason: "No daily closes returned for ZZZ",
        level: [],
      }),
    );
    render(<CIDXPane code="CIDX" />);
    expect(screen.getByText("Prices unavailable")).toBeTruthy();
    expect(screen.getByText(/ZZZ/)).toBeTruthy();
  });

  it("shows constituents with missing market cap as a dash", () => {
    setFn("ok", report());
    render(<CIDXPane code="CIDX" />);
    fireEvent.click(screen.getByRole("tab", { name: "Constituents" }));
    const grid = screen.getByRole("table", { name: "Index constituents" });
    expect(grid.textContent).toContain("AAA");
    expect(grid.textContent).toContain("60.00%");
    expect(grid.textContent).toContain("—");
  });

  it("shows the metrics tab with labelled statistics", () => {
    setFn("ok", report());
    render(<CIDXPane code="CIDX" />);
    fireEvent.click(screen.getByRole("tab", { name: "Metrics" }));
    expect(screen.getByText("Tracking error")).toBeTruthy();
    expect(screen.getByText("Max drawdown")).toBeTruthy();
  });

  it("commits the symbol draft on Enter, not on each keystroke", () => {
    setFn("ok", report());
    render(<CIDXPane code="CIDX" />);
    const input = screen.getByLabelText("Index symbols") as HTMLInputElement;
    const before = mockFn.calls.length;
    fireEvent.change(input, { target: { value: "xom, cvx" } });
    expect(mockFn.calls.slice(before).every((p) => p.symbols !== "XOM, CVX")).toBe(true);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mockFn.calls[mockFn.calls.length - 1].symbols).toBe("xom, cvx");
  });

  it("sends the selected method and rebalance schedule to the function", () => {
    setFn("ok", report());
    render(<CIDXPane code="CIDX" />);
    fireEvent.change(screen.getByLabelText("Weighting method"), {
      target: { value: "inverse_vol" },
    });
    fireEvent.change(screen.getByLabelText("Rebalance schedule"), {
      target: { value: "annual" },
    });
    const last = mockFn.calls[mockFn.calls.length - 1];
    expect(last.method).toBe("inverse_vol");
    expect(last.rebalance).toBe("annual");
  });

  it("offers the fundamental values field only for the fundamental method", () => {
    setFn("ok", report());
    render(<CIDXPane code="CIDX" />);
    expect(screen.queryByLabelText("Fundamental values")).toBeNull();
    fireEvent.change(screen.getByLabelText("Weighting method"), {
      target: { value: "fundamental" },
    });
    expect(screen.getByLabelText("Fundamental values")).toBeTruthy();
  });

  it("renders a loading state without data", () => {
    setFn("loading");
    render(<CIDXPane code="CIDX" />);
    expect(screen.queryByTestId("cidx-level-chart")).toBeNull();
  });
});

describe("CIDXPane saved indexes", () => {
  beforeEach(() => {
    savedMock.defs = [];
    savedMock.posts = [];
    window.localStorage.clear();
    setFn("ok", report());
  });
  afterEach(() => {
    cleanup();
  });

  it("saves the current form and loads it back into the controls", async () => {
    render(<CIDXPane code="CIDX" />);
    fireEvent.change(screen.getByLabelText("Weighting method"), {
      target: { value: "inverse_vol" },
    });
    fireEvent.click(screen.getByRole("tab", { name: "Saved" }));
    fireEvent.change(screen.getByLabelText("Saved index name"), {
      target: { value: "Vol tilt" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save index" }));
    await waitFor(() => expect(savedMock.posts).toHaveLength(1));
    expect(savedMock.posts[0]?.body).toMatchObject({
      name: "Vol tilt",
      method: "inverse_vol",
      benchmark: "SPY",
    });

    fireEvent.change(screen.getByLabelText("Weighting method"), {
      target: { value: "equal" },
    });
    fireEvent.click(screen.getByRole("tab", { name: "Saved" }));
    await waitFor(() => expect(screen.getByText("Vol tilt")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Load Vol tilt" }));
    expect((screen.getByLabelText("Weighting method") as HTMLSelectElement).value).toBe(
      "inverse_vol",
    );
  });

  it("tracks a saved index against its benchmark with the excess return", async () => {
    savedMock.defs = [
      {
        id: "def-9",
        name: "Core",
        symbols: ["AAPL", "MSFT"],
        method: "equal",
        rebalance: "quarterly",
        benchmark: "SPY",
        cap: 0.1,
        fundamentals: null,
        created: 1,
        updated: 1,
      },
    ];
    render(<CIDXPane code="CIDX" />);
    fireEvent.click(screen.getByRole("tab", { name: "Saved" }));
    await waitFor(() => expect(screen.getByText("Core")).toBeTruthy());
    await waitFor(() => expect(screen.getByText("As of 2026-11-01")).toBeTruthy());
    expect(screen.getByText("+5.00%")).toBeTruthy();
  });

  it("says why a saved index beyond the tracked limit is not computed", async () => {
    savedMock.defs = Array.from({ length: 21 }, (_, i) => ({
      id: `def-${i}`,
      name: `Index ${i}`,
      symbols: ["AAPL", "MSFT"],
      method: "equal",
      rebalance: "quarterly",
      benchmark: "SPY",
      cap: 0.1,
      fundamentals: null,
      created: 1,
      updated: 1,
    }));
    render(<CIDXPane code="CIDX" />);
    fireEvent.click(screen.getByRole("tab", { name: "Saved" }));
    await waitFor(() => expect(screen.getByText("Index 20")).toBeTruthy());
    await waitFor(() => expect(screen.queryByText("Calculating…")).toBeNull());
    expect(screen.getByText(/Not tracked: only the first 20 saved indexes/)).toBeTruthy();
  });
});
