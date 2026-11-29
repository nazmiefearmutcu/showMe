import { fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotPerformanceDetail, LeaderboardEntry } from "@/lib/performance-store";
import { usePerformanceStore } from "@/lib/performance-store";
import { sidecarFetch } from "@/lib/sidecar";
import {
  BotCompareChart,
  BotEquityChart,
  useBotDetails,
  type BotDetailLoad,
} from "./PERF-equity";
import { PERFPane } from "./PERF";

const chartCalls = vi.hoisted(() => [] as Record<string, unknown>[]);

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    TimeSeriesChart: (props: Record<string, unknown>) => {
      chartCalls.push(props);
      return <div data-testid="ts-chart" />;
    },
  };
});

vi.mock("@/lib/sidecar", () => ({ sidecarFetch: vi.fn() }));
vi.mock("@/lib/useBotEcosystemPolling", () => ({
  useBotEcosystemPolling: () => undefined,
}));

const T0 = Date.parse("2026-05-01T00:00:00Z");
const iso = (day: number) => new Date(T0 + day * 86_400_000).toISOString();

function detail(
  id: string,
  symbol: string,
  curve: { day: number; equity: number }[],
): BotPerformanceDetail {
  return {
    bot_id: id,
    symbol,
    strategy_id: "s",
    metrics: {
      total_pnl: 0,
      win_rate: 0,
      trade_count: curve.length,
      avg_pnl: 0,
      max_drawdown: 0,
    },
    trades: curve.map((c) => ({
      entry_time: iso(c.day),
      exit_time: iso(c.day),
      entry_price: 1,
      exit_price: 1,
      qty: 1,
      pnl: 0,
      pnl_pct: 0,
    })),
    equity_curve: [
      { t: "start", equity: 10000 },
      ...curve.map((c) => ({ t: iso(c.day), equity: c.equity })),
    ],
    starting_equity: 10000,
    equity_source: null,
    generated_at: "2026-05-22T12:00:00Z",
  };
}

function entry(
  over: Partial<LeaderboardEntry> & { bot_id: string; symbol: string },
): LeaderboardEntry {
  return {
    strategy_id: "s",
    mode: "shadow",
    enabled: true,
    total_pnl: 0,
    win_rate: 0,
    trade_count: 5,
    avg_pnl: 0,
    max_drawdown: 0,
    ...over,
  };
}

beforeEach(() => {
  chartCalls.length = 0;
  vi.mocked(sidecarFetch).mockReset();
});

afterEach(() => {
  usePerformanceStore.setState({
    leaderboard: [],
    selected: null,
    error: null,
    generatedAt: null,
  });
});

function lastChartProps(): Record<string, unknown> {
  const last = chartCalls[chartCalls.length - 1];
  if (!last) throw new Error("TimeSeriesChart was not rendered");
  return last;
}

describe("BotEquityChart", () => {
  it("draws the simulated equity with a drawdown lower pane, an export name and the source", () => {
    const d = detail("a", "BTC/USDT", [
      { day: 1, equity: 10100 },
      { day: 2, equity: 9900 },
    ]);
    render(<BotEquityChart detail={d} mode="paper" startingEquity={10000} />);
    const props = lastChartProps();
    const series = props.series as {
      id: string;
      label: string;
      points: { t: number; v: number | null }[];
    }[];
    expect(series).toHaveLength(1);
    expect(series[0].label).toBe("BTC/USDT · paper equity");
    expect(series[0].points.map((p) => p.v)).toEqual([10000, 10100, 9900]);
    const lower = props.lowerPane as { series: { points: { v: number | null }[] }[] };
    expect(lower.series[0].points[2].v).toBeCloseTo((9900 / 10100 - 1) * 100);
    expect(props.exportName).toBe("perf-equity-BTC/USDT");
    expect(props.source).toBe("Local bot closed trades, net PnL");
    expect(props.asOf).toBe("2026-05-22T12:00:00Z");
    expect(String(props.note)).toMatch(/Not the real account balance/);
    expect(screen.getByTestId("perf-equity-chart").getAttribute("aria-label")).toMatch(
      /Simulated equity curve/,
    );
  });

  it("shows an honest empty state instead of a line when fewer than 2 points exist", () => {
    const d = detail("a", "BTC/USDT", []);
    render(<BotEquityChart detail={d} mode="live" startingEquity={10000} />);
    expect(screen.getByTestId("perf-equity-empty")).toBeInTheDocument();
    expect(chartCalls).toHaveLength(0);
  });
});

describe("BotCompareChart", () => {
  const bots = [
    { bot_id: "a", symbol: "BTC/USDT", mode: "paper" as const },
    { bot_id: "b", symbol: "ETH/USDT", mode: "live" as const },
  ];

  it("overlays rebased series labelled with mode, final return and max drawdown", () => {
    const loads: Record<string, BotDetailLoad> = {
      a: {
        status: "ok",
        detail: detail("a", "BTC/USDT", [
          { day: 0, equity: 10000 },
          { day: 2, equity: 11000 },
        ]),
      },
      b: {
        status: "ok",
        detail: detail("b", "ETH/USDT", [
          { day: 1, equity: 10000 },
          { day: 3, equity: 9000 },
        ]),
      },
    };
    render(
      <BotCompareChart
        bots={bots}
        loads={loads}
        generatedAt="2026-05-22T12:00:00Z"
        onClear={() => undefined}
      />,
    );
    const props = lastChartProps();
    const series = props.series as {
      id: string;
      label: string;
      points: { t: number; v: number | null }[];
    }[];
    expect(series.map((s) => s.id)).toEqual(["a", "b"]);
    expect(series[0].label).toMatch(/^BTC\/USDT · paper · \+10\.0% · max DD 0\.0%$/);
    expect(series[1].label).toMatch(/^ETH\/USDT · live · -10\.0% · max DD -10\.0%$/);
    // Common start = day 1 (the later first bar). Both rebased to 100 there.
    expect(series[0].points[0]).toEqual({ t: T0 + 86_400_000, v: 100 });
    expect(series[1].points[0]).toEqual({ t: T0 + 86_400_000, v: 100 });
    expect(String(props.note)).toMatch(
      /Window: 2026-05-02 00:00 UTC to 2026-05-04 00:00 UTC/,
    );
    expect(props.exportName).toBe("perf-compare");
    expect(screen.getByTestId("perf-compare")).toBeInTheDocument();
  });

  it("names the failed bots and keeps the others drawn", () => {
    const loads: Record<string, BotDetailLoad> = {
      a: {
        status: "ok",
        detail: detail("a", "BTC/USDT", [
          { day: 0, equity: 10000 },
          { day: 1, equity: 10100 },
        ]),
      },
      b: { status: "error", error: "bot store unreachable" },
    };
    render(
      <BotCompareChart
        bots={bots}
        loads={loads}
        generatedAt={null}
        onClear={() => undefined}
      />,
    );
    expect(screen.getByTestId("perf-compare-failed").textContent).toMatch(
      /ETH\/USDT \(bot store unreachable\)/,
    );
    expect(chartCalls.length).toBeGreaterThan(0);
    expect((lastChartProps().series as unknown[]).length).toBe(1);
  });

  it("shows a loading note and no chart while details are in flight", () => {
    const loads: Record<string, BotDetailLoad> = {
      a: { status: "loading" },
      b: { status: "loading" },
    };
    render(
      <BotCompareChart
        bots={bots}
        loads={loads}
        generatedAt={null}
        onClear={() => undefined}
      />,
    );
    expect(screen.getByTestId("perf-compare-loading").getAttribute("aria-busy")).toBe(
      "true",
    );
    expect(chartCalls).toHaveLength(0);
  });

  it("lists series that cannot be drawn, with the reason", () => {
    const loads: Record<string, BotDetailLoad> = {
      a: {
        status: "ok",
        detail: detail("a", "BTC/USDT", [
          { day: 0, equity: 10000 },
          { day: 1, equity: 10100 },
        ]),
      },
      b: { status: "ok", detail: detail("b", "ETH/USDT", []) },
    };
    render(
      <BotCompareChart
        bots={bots}
        loads={loads}
        generatedAt={null}
        onClear={() => undefined}
      />,
    );
    expect(screen.getByTestId("perf-compare-excluded").textContent).toMatch(
      /ETH\/USDT \(fewer than 2 data points\)/,
    );
  });

  it("calls onClear from the Clear button", () => {
    let cleared = 0;
    render(
      <BotCompareChart
        bots={bots}
        loads={{}}
        generatedAt={null}
        onClear={() => {
          cleared += 1;
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /clear compare/i }));
    expect(cleared).toBe(1);
  });
});

describe("useBotDetails", () => {
  it("fetches one performance detail per bot and records failures per bot", async () => {
    vi.mocked(sidecarFetch).mockImplementation(async (path: string) => {
      if (path === "/api/bots/a/performance") return detail("a", "BTC/USDT", []);
      throw new Error("boom");
    });
    const { result } = renderHook(() => useBotDetails(["a", "b"], null));
    await waitFor(() => expect(result.current.a?.status).toBe("ok"));
    await waitFor(() => expect(result.current.b?.status).toBe("error"));
    expect(result.current.b.error).toBe("boom");
    expect(sidecarFetch).toHaveBeenCalledWith(
      "/api/bots/a/performance",
      expect.any(Object),
    );
  });

  it("fetches nothing for an empty id list", () => {
    const { result } = renderHook(() => useBotDetails([], null));
    expect(result.current).toEqual({});
    expect(sidecarFetch).not.toHaveBeenCalled();
  });
});

describe("PERF compare selection", () => {
  it("opens the compare view when two bots are ticked, and caps the selection at 8", async () => {
    const rows = Array.from({ length: 9 }, (_, i) =>
      entry({
        bot_id: `b${i}`,
        symbol: `SYM${i}`,
        mode: i % 2 === 0 ? "shadow" : "live",
        total_pnl: 9 - i,
      }),
    );
    usePerformanceStore.setState({ leaderboard: rows, selected: null });
    vi.mocked(sidecarFetch).mockImplementation(async (path: string) => {
      const id = path.split("/")[3];
      return detail(id, `SYM${id.slice(1)}`, [
        { day: 0, equity: 10000 },
        { day: 1, equity: 10100 },
      ]);
    });
    render(<PERFPane />);

    fireEvent.click(screen.getByLabelText("Compare SYM0 (paper)"));
    expect(screen.queryByTestId("perf-compare")).toBeNull();
    fireEvent.click(screen.getByLabelText("Compare SYM1 (live)"));
    await waitFor(() => expect(screen.getByTestId("perf-compare")).toBeInTheDocument());

    for (let i = 2; i < 8; i += 1) {
      fireEvent.click(
        screen.getByLabelText(`Compare SYM${i} (${i % 2 === 0 ? "paper" : "live"})`),
      );
    }
    const ninth = screen.getByLabelText("Compare SYM8 (paper)") as HTMLInputElement;
    expect(ninth.disabled).toBe(true);
  });
});

describe("compare refresh and navigation (review fixes)", () => {
  it("keeps a loaded detail on screen while a freshness refresh is in flight", async () => {
    vi.mocked(sidecarFetch)
      .mockResolvedValueOnce(detail("a", "BTC/USDT", []))
      .mockReturnValueOnce(new Promise(() => undefined));
    const { result, rerender } = renderHook(
      ({ stamp }: { stamp: string }) => useBotDetails(["a"], stamp),
      { initialProps: { stamp: "t1" } },
    );
    await waitFor(() => expect(result.current.a?.status).toBe("ok"));
    rerender({ stamp: "t2" });
    expect(result.current.a?.status).toBe("ok");
    expect(sidecarFetch).toHaveBeenCalledTimes(2);
  });

  it("opening a bot from the leaderboard leaves the compare view for its detail", async () => {
    const original = usePerformanceStore.getState().loadBot;
    const rows = [
      entry({ bot_id: "a", symbol: "SYM0", total_pnl: 2 }),
      entry({ bot_id: "b", symbol: "SYM1", total_pnl: 1 }),
    ];
    usePerformanceStore.setState({
      leaderboard: rows,
      selected: detail("a", "SYM0", [{ day: 0, equity: 10000 }]),
      loadBot: async (id: string) => {
        usePerformanceStore.setState({
          selected: detail(id, id === "a" ? "SYM0" : "SYM1", [{ day: 0, equity: 10000 }]),
        });
      },
    } as never);
    vi.mocked(sidecarFetch).mockImplementation(async (path: string) => {
      const id = path.split("/")[3];
      return detail(id, id === "a" ? "SYM0" : "SYM1", [
        { day: 0, equity: 10000 },
        { day: 1, equity: 10100 },
      ]);
    });
    try {
      render(<PERFPane />);
      fireEvent.click(screen.getByLabelText("Compare SYM0 (paper)"));
      fireEvent.click(screen.getByLabelText("Compare SYM1 (paper)"));
      await waitFor(() => expect(screen.getByTestId("perf-compare")).toBeInTheDocument());

      const rowSym0 = screen.getByTestId("perf-row-symbol-a").closest("tr");
      expect(rowSym0).not.toBeNull();
      fireEvent.keyDown(rowSym0!, { key: "Enter" });

      await waitFor(() => expect(screen.queryByTestId("perf-compare")).toBeNull());
      expect(screen.getByRole("heading", { level: 4, name: "SYM0" })).toBeInTheDocument();
    } finally {
      usePerformanceStore.setState({ loadBot: original } as never);
    }
  });
});
