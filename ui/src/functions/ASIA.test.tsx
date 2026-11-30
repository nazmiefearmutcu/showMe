/**
 * ASIA pane — honest states, controls that stay reachable, no manual refresh.
 * useFunction and the chart kit are mocked so the suite never touches the sidecar or canvas.
 */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockReturn: { current: unknown } = { current: null };
const mockArgs: { current: Record<string, unknown> | null } = { current: null };

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: Record<string, unknown>) => {
    mockArgs.current = args;
    return mockReturn.current;
  },
}));

const barProps: { current: Array<Record<string, unknown>> } = { current: [] };
const treemapProps: { current: Array<Record<string, unknown>> } = { current: [] };

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    BarChart: (props: Record<string, unknown>) => {
      barProps.current.push(props);
      return null;
    },
    TimeSeriesChart: () => null,
    Treemap: (props: Record<string, unknown>) => {
      treemapProps.current.push(props);
      return null;
    },
  };
});

import { ASIAPane } from "./ASIA";

function setState(state: string, data?: Record<string, unknown>, error?: Error) {
  mockReturn.current = {
    state,
    data: data
      ? {
          code: "ASIA",
          instrument: null,
          metadata: {},
          fetched_at: "2026-11-29T06:00:00+00:00",
          sources: [],
          warnings: [],
          elapsed_ms: 12,
          status: data.status,
          data,
        }
      : undefined,
    error,
    refetch: vi.fn(),
  };
}

function okPayload(extra: Record<string, unknown> = {}) {
  return {
    status: "ok",
    view: "board",
    as_of: "2026-11-29T06:00:00+00:00",
    source: "Eastmoney public endpoints (keyless)",
    rows: [
      {
        symbol: "600519.SS",
        code: "600519",
        name: "Moutai",
        last: 1469.99,
        change_pct: null,
        turnover: 5.8e9,
        volume: 3.9e6,
        high: 1480,
        low: 1450,
      },
      {
        symbol: "000001.SZ",
        code: "000001",
        name: "Bank",
        last: 10.5,
        change_pct: -0.4,
        turnover: 1.1e9,
        volume: 2e6,
        high: 10.8,
        low: 10.2,
      },
    ],
    summary: { market: "CN", sort: "turnover", count: 2, scope: "top 50 by turnover" },
    warnings: [],
    next_actions: [],
    ...extra,
  };
}

beforeEach(() => {
  window.localStorage.clear();
  mockArgs.current = null;
});

afterEach(() => {
  cleanup();
  mockReturn.current = null;
});

describe("ASIA pane", () => {
  it("opens on the Board tab and asks the function for the board view", () => {
    setState("ok", okPayload());
    render(<ASIAPane code="ASIA" />);
    expect(mockArgs.current?.code).toBe("ASIA");
    expect(mockArgs.current?.params).toMatchObject({
      view: "board",
      market: "CN",
      sort: "turnover",
    });
    expect(screen.getByRole("tablist", { name: "Asia panels" })).toBeTruthy();
  });

  it("shows a skeleton while the first answer is pending", () => {
    setState("loading");
    render(<ASIAPane code="ASIA" />);
    expect(screen.queryByRole("table", { name: "Top listings" })).toBeNull();
    expect(screen.queryByText("Upstream unavailable.")).toBeNull();
    expect(screen.getByRole("tablist", { name: "Asia panels" })).toBeTruthy();
  });

  it("names an upstream outage and keeps the tabs usable", () => {
    setState(
      "ok",
      okPayload({
        status: "provider_unavailable",
        rows: [],
        warnings: ["push2.eastmoney.com is unreachable (ConnectError)"],
        summary: {},
      }),
    );
    render(<ASIAPane code="ASIA" />);
    expect(screen.getByText("Upstream unavailable.")).toBeTruthy();
    expect(screen.getByText(/push2\.eastmoney\.com is unreachable/)).toBeTruthy();
    expect(
      screen.getByRole("tab", { name: "Flows" }) ?? screen.getByText("Flows"),
    ).toBeTruthy();
  });

  it("renders a missing change as a dash, never as zero", () => {
    setState("ok", okPayload());
    render(<ASIAPane code="ASIA" />);
    const grid = screen.getByRole("table", { name: "Top listings" });
    const moutai = within(grid).getByText("Moutai").closest("tr");
    expect(moutai).not.toBeNull();
    const cells = within(moutai as HTMLElement).getAllByRole("cell");
    const texts = cells.map((c) => c.textContent ?? "");
    expect(texts).toContain("—");
    expect(texts.some((t) => t === "0.00%" || t === "+0.00%")).toBe(false);
  });

  it("switches to the flows view and asks for Stock Connect rows by default", () => {
    setState("ok", okPayload({ view: "flows", rows: [], summary: { count: 0 } }));
    render(<ASIAPane code="ASIA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Flows" }));
    expect(mockArgs.current?.params).toMatchObject({
      view: "flows",
      flow: "hsgt",
      days: 20,
    });
  });

  it("keeps the symbol input visible when a fund-flow symbol is refused", () => {
    setState(
      "ok",
      okPayload({
        view: "flows",
        status: "input_error",
        rows: [],
        warnings: ["Enter an A-share code such as 600519."],
      }),
    );
    window.localStorage.setItem("asia.view", "flows");
    window.localStorage.setItem("asia.flow", "fund_flow");
    render(<ASIAPane code="ASIA" />);
    expect(screen.getByText("Check the input.")).toBeTruthy();
    expect(screen.getByLabelText("A-share code")).toBeTruthy();
  });

  it("passes the symbol to the company view and lists holders and financials", () => {
    setState(
      "ok",
      okPayload({
        view: "company",
        symbol: "600519.SS",
        rows: [{ report_date: "2026-09-30", eps: 51.53 }],
        blocks: {
          holders: {
            status: "ok",
            rows: [{ rank: 1, holder: "Parent", shares: 681282935, free_float_pct: 54.49 }],
          },
          financials: { status: "ok", rows: [{ report_date: "2026-09-30", eps: 51.53 }] },
        },
      }),
    );
    window.localStorage.setItem("asia.view", "company");
    render(<ASIAPane code="ASIA" />);
    expect(mockArgs.current?.params).toMatchObject({ view: "company", symbol: "600519" });
    expect(screen.getByRole("table", { name: "Top holders" })).toBeTruthy();
    expect(screen.getByRole("table", { name: "Financial summary" })).toBeTruthy();
  });

  it("shows the holder block outage without hiding the financials", () => {
    setState(
      "ok",
      okPayload({
        view: "company",
        blocks: {
          holders: { status: "provider_unavailable", rows: [], message: "holders blocked" },
          financials: { status: "ok", rows: [{ report_date: "2026-09-30", eps: 51.53 }] },
        },
      }),
    );
    window.localStorage.setItem("asia.view", "company");
    render(<ASIAPane code="ASIA" />);
    expect(screen.getByText("holders blocked")).toBeTruthy();
    expect(screen.getByRole("table", { name: "Financial summary" })).toBeTruthy();
  });

  it("lists the endpoint catalogue on the explorer without requesting an endpoint", () => {
    setState(
      "ok",
      okPayload({
        view: "explorer",
        catalog_only: true,
        rows: [
          {
            id: "hsgt_daily",
            category: "Margin and HSGT",
            title: "Stock Connect daily",
            description: "x",
            params: ["days"],
          },
        ],
      }),
    );
    window.localStorage.setItem("asia.view", "explorer");
    render(<ASIAPane code="ASIA" />);
    expect(mockArgs.current?.params).toEqual({ view: "explorer" });
    expect(mockArgs.current?.autoRefreshMs).toBe(false);
    expect(screen.getByRole("table", { name: "Endpoint catalogue" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Execute" }).hasAttribute("disabled")).toBe(
      true,
    );
  });

  it("shows a basket breadth ribbon computed from the names that priced", () => {
    setState(
      "ok",
      okPayload({
        view: "baskets",
        basket: "india",
        rows: [
          { symbol: "RELIANCE.NS", name: "Reliance", last: 2900, change_pct: 1.2 },
          {
            symbol: "TCS.NS",
            name: "TCS",
            last: null,
            change_pct: null,
            error: "no live quote",
          },
        ],
        summary: {},
      }),
    );
    window.localStorage.setItem("asia.view", "baskets");
    render(<ASIAPane code="ASIA" />);
    const ribbon = screen.getByLabelText("Basket breadth");
    expect(within(ribbon).getByText(/1 of 2 priced/)).toBeTruthy();
    expect(within(ribbon).getByText("1 up")).toBeTruthy();
    expect(screen.getByText("no live quote")).toBeTruthy();
  });

  it("labels basket change values as percent on the chart axis", () => {
    setState("ok", okPayload({ view: "baskets", basket: "india", rows: [], summary: {} }));
    window.localStorage.setItem("asia.view", "baskets");
    barProps.current = [];
    render(<ASIAPane code="ASIA" />);
    const chart = barProps.current.find((p) => p.exportName === "asia-basket-india");
    expect(chart).toBeDefined();
    expect(chart?.valueFormat).toEqual({ suffix: "%", decimals: 2 });
  });

  it("opens the listing grid in the order of the chosen Top by key", () => {
    setState("ok", okPayload());
    render(<ASIAPane code="ASIA" />);
    const sortGroup = screen.getByLabelText("Top by");
    fireEvent.click(within(sortGroup).getByRole("button", { name: "change" }));
    const grid = screen.getByRole("table", { name: "Top listings" });
    const changeHeader = within(grid).getByRole("columnheader", { name: /Chg %/ });
    expect(changeHeader.getAttribute("aria-sort")).toBe("descending");
    const turnoverHeader = within(grid).getByRole("columnheader", { name: /Turnover/ });
    expect(turnoverHeader.getAttribute("aria-sort")).toBeNull();
  });

  it("has no manual refresh control on any view", () => {
    setState("ok", okPayload());
    render(<ASIAPane code="ASIA" />);
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
    expect(screen.queryByText(/^refresh$/i)).toBeNull();
  });

  it("offers eight explorer categories as a segmented control and filters the catalogue by the chosen one", () => {
    window.localStorage.clear();
    setState("ok", okPayload({ view: "explorer", catalog_only: true, rows: [] }));
    window.localStorage.setItem("asia.view", "explorer");
    render(<ASIAPane code="ASIA" />);
    const group = screen.getByLabelText("Category");
    expect(within(group).getAllByRole("button")).toHaveLength(8);
    // Realtime is the default tab, so the Historical candles are not listed yet.
    expect(screen.queryByText("Daily candles")).toBeNull();
    fireEvent.click(within(group).getByRole("button", { name: "Historical" }));
    expect(screen.getByText("Daily candles")).toBeTruthy();
    expect(screen.queryByText("Stock Connect daily")).toBeNull();
  });

  it("sends the region filter with an executed endpoint and re-requests when the region changes", () => {
    window.localStorage.clear();
    setState("ok", okPayload({ view: "explorer", catalog_only: true, rows: [] }));
    window.localStorage.setItem("asia.view", "explorer");
    render(<ASIAPane code="ASIA" />);
    fireEvent.click(
      within(screen.getByLabelText("Category")).getByRole("button", { name: "Historical" }),
    );
    fireEvent.click(screen.getByText("Daily candles"));
    fireEvent.click(screen.getByRole("button", { name: "Execute" }));
    expect(mockArgs.current?.params).toMatchObject({
      view: "explorer",
      endpoint: "kline_daily",
      region: "ALL",
    });
    const region = screen.getByLabelText("Region");
    expect(within(region).getAllByRole("button")).toHaveLength(5);
    fireEvent.click(within(region).getByRole("button", { name: "CN B" }));
    expect(mockArgs.current?.params).toMatchObject({ endpoint: "kline_daily", region: "CN B" });
  });

  it("names a region filter that could not be applied instead of hiding it", () => {
    window.localStorage.clear();
    setState(
      "ok",
      okPayload({
        view: "explorer",
        endpoint: "top_holders",
        endpoint_title: "Top free-float holders",
        warnings: [
          "This endpoint has no per-stock symbols, so the HK region filter is not applied.",
        ],
        rows: [{ holder: "Example Fund", rank: 1 }],
      }),
    );
    window.localStorage.setItem("asia.view", "explorer");
    window.localStorage.setItem("asia.endpoint", "top_holders");
    window.localStorage.setItem("asia.region", "HK");
    render(<ASIAPane code="ASIA" />);
    expect(screen.getByText(/region filter is not applied/)).toBeTruthy();
  });

  it("says how many hot-ranking names the quote lookup could not resolve", () => {
    window.localStorage.setItem("asia.view", "hot");
    setState(
      "ok",
      okPayload({
        view: "hot",
        summary: { market: "CN", count: 2, scope: "popularity ranking" },
        rows: [
          { rank: 1, symbol: "000158.SZ", code: "000158", exchange: "SZ", name: "Changshan" },
          { rank: 2, symbol: "600410.SS", code: "600410", exchange: "SS", name: null },
        ],
      }),
    );
    render(<ASIAPane code="ASIA" />);
    expect(screen.getByText(/1 of 2 names could not be resolved/)).toBeTruthy();
  });

  it("sizes board tiles by the member count, asks for totals, and drills a tile into its stocks", () => {
    setState(
      "ok",
      okPayload({
        view: "boards",
        board_kind: "industry",
        rows: [
          { board_code: "BK0475", name: "Banks", change_pct: 1.25, up_count: 30, down_count: 10, constituents: 42 },
          { board_code: "BK0477", name: "Liquor", change_pct: -0.8, up_count: 4, down_count: 16, constituents: null },
        ],
        summary: { sized: 1, unsized: 1 },
      }),
    );
    window.localStorage.setItem("asia.view", "boards");
    treemapProps.current = [];
    render(<ASIAPane code="ASIA" />);
    expect(mockArgs.current?.params).toMatchObject({ view: "boards", with_totals: true });
    const tiles = treemapProps.current.at(-1)?.nodes as Array<{ id: string; value: number }>;
    expect(tiles.map((t) => [t.id, t.value])).toEqual([["BK0475", 42]]);
    expect(screen.getByRole("table", { name: "Board ranking" })).toBeTruthy();
    act(() => {
      (treemapProps.current.at(-1)?.onSelect as (id: string) => void)("BK0475");
    });
    expect(mockArgs.current?.params).toMatchObject({ view: "boards", board: "BK0475" });
  });

  it("says that no tile is drawn when no board has a member count yet", () => {
    setState(
      "ok",
      okPayload({
        view: "boards",
        rows: [{ board_code: "BK0477", name: "Liquor", change_pct: -0.8, up_count: 4, down_count: 16, constituents: null }],
        summary: { sized: 0, unsized: 1 },
      }),
    );
    window.localStorage.setItem("asia.view", "boards");
    render(<ASIAPane code="ASIA" />);
    expect(screen.getByText(/No board has a member count yet/)).toBeTruthy();
  });
});

describe("ASIA index baskets (market03)", () => {
  it("offers the Dow 30 and Nasdaq-100 baskets beside the regional ones", () => {
    setState("ok", okPayload({ view: "baskets", basket: "djia", rows: [], summary: {} }));
    window.localStorage.setItem("asia.view", "baskets");
    render(<ASIAPane code="ASIA" />);
    expect(screen.getByText("Dow 30 (ICX roster)")).toBeTruthy();
    expect(screen.getByText("Nasdaq-100 (subset)")).toBeTruthy();
  });

  it("states that a partial index basket is a curated subset", () => {
    setState(
      "ok",
      okPayload({
        view: "baskets",
        basket: "ndx",
        rows: [{ symbol: "AAPL", name: "Apple", last: 190, change_pct: 1 }],
        summary: { partial: true, listed: 29, official_count: 100 },
      }),
    );
    window.localStorage.setItem("asia.view", "baskets");
    render(<ASIAPane code="ASIA" />);
    expect(screen.getByRole("note").textContent).toContain("Curated subset: 29 of 100");
  });

  it("states no subset note for a full basket", () => {
    setState(
      "ok",
      okPayload({
        view: "baskets",
        basket: "djia",
        rows: [{ symbol: "AAPL", name: "Apple", last: 190, change_pct: 1 }],
        summary: { partial: false, listed: 30, official_count: 30 },
      }),
    );
    window.localStorage.setItem("asia.view", "baskets");
    render(<ASIAPane code="ASIA" />);
    expect(screen.queryByRole("note")).toBeNull();
  });
});
