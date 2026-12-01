/**
 * POLYD detail panel and leaderboard pane. Network is mocked: useFunction
 * returns a fixture per section, so every state (ok, gap, provider outage)
 * is driven explicitly. Chart components are stubbed to keep jsdom simple;
 * their own behaviour is covered by the viz kit tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  POLYLeaderboardPane,
  POLYMarketDetail,
  POLY_TAB_PARAM,
  TICKET_NOT_CONNECTED,
  dataModeLabel,
  readTabFromUrl,
  sourceWithMode,
  fmtCents,
  fmtSignedUsd,
  historyToPoints,
  isMarketSlug,
  tickDecimals,
  toTapeTrades,
  tradePressure,
} from "./POLY-detail";

const { fixtures, useFunctionSpy } = vi.hoisted(() => ({
  fixtures: { current: {} as Record<string, unknown> },
  useFunctionSpy: vi.fn(),
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown>; enabled?: boolean }) => {
    useFunctionSpy(args);
    const section = String(args.params?.section ?? "overview");
    if (args.enabled === false)
      return { state: "idle", data: undefined, error: undefined, refetch: vi.fn() };
    const payload = fixtures.current[section];
    if (payload instanceof Error)
      return { state: "error", data: undefined, error: payload, refetch: vi.fn() };
    return {
      state: "ok",
      data: payload === undefined ? undefined : { data: payload, sources: ["polymarket"] },
      error: undefined,
      refetch: vi.fn(),
    };
  },
}));

vi.mock("@/viz", async (orig) => {
  const actual = await orig<typeof import("@/viz")>();
  return {
    ...actual,
    TimeSeriesChart: (props: { emptyText?: string; series: { points: unknown[] }[] }) => (
      <div data-testid="stub-ts">points:{props.series[0]?.points.length ?? 0}</div>
    ),
    DepthChart: (props: { bids: unknown[]; asks: unknown[] }) => (
      <div data-testid="stub-depth">levels:{props.bids.length + props.asks.length}</div>
    ),
    TradeTape: (props: { trades: unknown[] }) => (
      <div data-testid="stub-tape">trades:{props.trades.length}</div>
    ),
  };
});

const AS_OF = "2026-11-29T10:00:00Z";

const OVERVIEW = {
  status: "ok",
  data_mode: "delayed_reference",
  as_of: AS_OF,
  market: { question: "Will the Fed cut?", slug: "fed-cut" },
  outcomes: ["Yes", "No"],
  rows: [
    { outcome: "Yes", price: 0.62, implied_prob: 62 },
    { outcome: "No", price: 0.38, implied_prob: 38 },
  ],
  cards: [
    { key: "volume", label: "Volume", value: 120000 },
    { key: "liquidity", label: "Liquidity", value: null },
    { key: "open_interest", label: "Open interest", value: null },
    { key: "end_date", label: "Ends", value: "2099-12-31T00:00:00Z" },
    { key: "last_trade", label: "Last trade", value: 0.63 },
    { key: "best_bid", label: "Best bid", value: null },
    { key: "best_ask", label: "Best ask", value: null },
    { key: "spread", label: "Spread", value: null },
    { key: "change_24h", label: "24h change", value: null },
  ],
  description: "Resolves YES if the Fed cuts.",
};

afterEach(() => {
  cleanup();
  fixtures.current = {};
  useFunctionSpy.mockClear();
  // The active tab lives in the page URL (poly_tab); clear it so tests do not inherit a tab.
  window.history.replaceState(null, "", "/");
});

describe("pure helpers", () => {
  it("scales prices to percent and keeps gaps as null", () => {
    expect(
      historyToPoints([
        { t: 1, v: 0.625 },
        { t: 2, v: null },
        { t: Number.NaN, v: 0.5 },
      ]),
    ).toEqual([
      { t: 1, v: 62.5 },
      { t: 2, v: null },
    ]);
  });

  it("computes size-weighted pressure and returns null without volume", () => {
    const p = tradePressure([
      { t: 1, price: 0.5, size: 30, side: "buy" },
      { t: 2, price: 0.5, size: 10, side: "sell" },
      { t: 3, price: 0.5, size: 0, side: "buy" },
    ]);
    expect(p.buySize).toBe(30);
    expect(p.sellSize).toBe(10);
    expect(p.pressure).toBeCloseTo(0.5);
    expect(tradePressure([{ t: 1, price: 0.5, size: 5, side: null }]).pressure).toBeNull();
  });

  it("drops trades without a timestamp when building the tape", () => {
    const rows = toTapeTrades([
      { t: null, price: 0.5, size: 1, side: "buy" },
      { t: 5, price: 0.4, size: 2, side: "sell", id: "tx" },
    ]);
    expect(rows).toEqual([{ t: 5, price: 0.4, size: 2, side: "sell", id: "tx" }]);
  });

  it("formats gaps as a dash and signed PnL", () => {
    expect(fmtCents(null)).toBe("—");
    expect(fmtCents(0.625)).toBe("62.5¢");
    expect(fmtSignedUsd(null)).toBe("—");
    expect(fmtSignedUsd(1200)).toBe("+$1.20K");
    expect(fmtSignedUsd(-50)).toBe("−$50");
  });
});

describe("POLYMarketDetail", () => {
  it("shows overview stats with dashes for missing fields and a source line", () => {
    fixtures.current = { overview: OVERVIEW };
    render(<POLYMarketDetail slug="fed-cut" question="Will the Fed cut?" />);
    expect(screen.getByRole("region", { name: /market detail/i })).toBeTruthy();
    expect(screen.getByText("62.0%")).toBeTruthy();
    expect(screen.getAllByText("—").length).toBeGreaterThan(3);
    expect(screen.getByText(/Source: Polymarket/)).toBeTruthy();
    expect(screen.getByText("Resolves YES if the Fed cuts.")).toBeTruthy();
  });

  it("explains a provider outage instead of showing numbers", () => {
    fixtures.current = {
      overview: {
        status: "provider_unavailable",
        reason: "Polymarket overview feed unavailable: timeout",
        rows: [],
        cards: [],
      },
    };
    render(<POLYMarketDetail slug="fed-cut" />);
    expect(screen.getByText("Not available")).toBeTruthy();
    expect(screen.getByText(/timeout/)).toBeTruthy();
    expect(screen.queryByText("Volume")).toBeNull();
  });

  it("loads only the active tab's section (book is idle until selected)", () => {
    fixtures.current = { overview: OVERVIEW };
    render(<POLYMarketDetail slug="fed-cut" />);
    const enabledSections = useFunctionSpy.mock.calls
      .map((c) => c[0] as { params: { section: string }; enabled: boolean })
      .filter((c) => c.enabled)
      .map((c) => c.params.section);
    expect(enabledSections).toEqual(["overview"]);
  });

  it("renders the order book through the depth chart when the book tab is opened", () => {
    fixtures.current = {
      overview: OVERVIEW,
      book: {
        status: "ok",
        as_of: AS_OF,
        outcomes: ["Yes", "No"],
        book: {
          bids: [{ price: 0.6, size: 10 }],
          asks: [{ price: 0.64, size: 4 }],
          best_bid: 0.6,
          best_ask: 0.64,
          mid: 0.62,
          spread: 0.04,
          microprice: 0.6143,
          imbalance_top10: 0.4286,
          tick_size: 0.01,
          last_trade_price: 0.62,
          as_of: AS_OF,
        },
      },
    };
    render(<POLYMarketDetail slug="fed-cut" />);
    fireEvent.click(screen.getByRole("tab", { name: "Order book" }));
    // the ladder is the default view; the depth chart is one click away
    expect(screen.queryByTestId("stub-depth")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Depth chart" }));
    expect(screen.getByTestId("stub-depth").textContent).toBe("levels:2");
    expect(screen.getByText("Spread (derived)")).toBeTruthy();
  });

  it("shows an empty book as a gap, not fabricated levels", () => {
    fixtures.current = {
      overview: OVERVIEW,
      book: {
        status: "empty",
        reason: "The order book is empty right now.",
        book: {
          bids: [],
          asks: [],
          mid: null,
          spread: null,
          microprice: null,
          imbalance_top10: null,
          tick_size: null,
          best_bid: null,
          best_ask: null,
          last_trade_price: null,
          as_of: null,
        },
      },
    };
    render(<POLYMarketDetail slug="fed-cut" />);
    fireEvent.click(screen.getByRole("tab", { name: "Order book" }));
    expect(screen.queryByTestId("stub-depth")).toBeNull();
    expect(screen.getByText(/No levels are shown/)).toBeTruthy();
  });

  it("requests the history window and outcome when the interval changes", () => {
    fixtures.current = {
      overview: OVERVIEW,
      history: {
        status: "ok",
        interval: "1w",
        history: [
          { t: 1_700_000_000_000, v: 0.6 },
          { t: 1_700_000_060_000, v: 0.61 },
        ],
        outcomes: ["Yes", "No"],
      },
    };
    render(<POLYMarketDetail slug="fed-cut" />);
    fireEvent.click(screen.getByRole("tab", { name: "Chart" }));
    expect(screen.getByTestId("stub-ts").textContent).toBe("points:2");
    fireEvent.click(screen.getByRole("radio", { name: "1M" }));
    const historyCalls = useFunctionSpy.mock.calls
      .map((c) => c[0] as { params: Record<string, unknown>; enabled: boolean })
      .filter((c) => c.enabled && c.params.section === "history");
    expect(historyCalls.at(-1)?.params.interval).toBe("1m");
  });

  it("shows an honest empty state for trades with no prints", () => {
    fixtures.current = {
      overview: OVERVIEW,
      trades: {
        status: "empty",
        trades: [],
        reason: "No recent trades were returned.",
        as_of: AS_OF,
      },
    };
    render(<POLYMarketDetail slug="fed-cut" />);
    fireEvent.click(screen.getByRole("tab", { name: "Trades" }));
    expect(screen.getByTestId("stub-tape").textContent).toBe("trades:0");
    expect(screen.getByText("—")).toBeTruthy();
  });
});

describe("POLYLeaderboardPane", () => {
  it("renders traders with a dash for missing PnL and passes period changes to the backend", () => {
    fixtures.current = {
      leaderboard: {
        status: "ok",
        as_of: AS_OF,
        leaderboard: [
          {
            rank: 1,
            trader: "whale",
            wallet: "0x1",
            pnl: 2500,
            volume: 90000,
            trades: null,
          },
          { rank: 2, trader: "minnow", wallet: "0x2", pnl: null, volume: 10, trades: 4 },
        ],
      },
    };
    render(<POLYLeaderboardPane />);
    expect(screen.getByText("whale")).toBeTruthy();
    expect(screen.getByText("+$2.50K")).toBeTruthy();
    expect(screen.getByText("minnow")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Month" }));
    const last = useFunctionSpy.mock.calls.at(-1)?.[0] as {
      params: Record<string, unknown>;
    };
    expect(last.params).toMatchObject({
      section: "leaderboard",
      period: "month",
      order: "pnl",
    });
  });

  it("shows the outage reason instead of an empty table", () => {
    fixtures.current = {
      leaderboard: {
        status: "provider_unavailable",
        reason: "Polymarket leaderboard unavailable: 503",
        leaderboard: [],
      },
    };
    render(<POLYLeaderboardPane />);
    expect(screen.getByText("Leaderboard unavailable")).toBeTruthy();
    expect(screen.getByText(/503/)).toBeTruthy();
  });
});

describe("POLYD review fixes", () => {
  it("derives price decimals from the tick size and rejects implausible ticks", () => {
    expect(tickDecimals(0.01)).toBe(2);
    expect(tickDecimals(0.001)).toBe(3);
    expect(tickDecimals(null)).toBeUndefined();
    expect(tickDecimals(0)).toBeUndefined();
    expect(tickDecimals(Number.NaN)).toBeUndefined();
  });

  it("only treats Gamma-style slugs as detail keys", () => {
    expect(isMarketSlug("fed-cut-dec-2026")).toBe(true);
    expect(isMarketSlug("Fed cut?")).toBe(false);
    expect(isMarketSlug("")).toBe(false);
    expect(isMarketSlug(null)).toBe(false);
  });

  it("labels holder concentration as scoped to the listed holders", () => {
    fixtures.current = {
      overview: OVERVIEW,
      holders: {
        status: "ok",
        holders: {
          "0": [
            { trader: "alpha", amount: 300, avg_price: 0.4, outcome_index: 0 },
            { trader: "beta", amount: 100, avg_price: 0.6, outcome_index: 0 },
          ],
        },
        concentration: { "0": { top10_share_pct: 100, hhi: 6250, listed_holders: 2 } },
        as_of: AS_OF,
      },
    };
    render(<POLYMarketDetail slug="fed-cut" />);
    fireEvent.click(screen.getByRole("tab", { name: "Holders" }));
    expect(screen.getByText("of 2 listed holders (derived)")).toBeTruthy();
    expect(screen.getByText("0 to 10,000, listed holders only")).toBeTruthy();
    expect(screen.getByText("Share of listed")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Export CSV" })).toBeTruthy();
  });

  it("prints the HHI as a whole number, not a compact unit", () => {
    fixtures.current = {
      overview: OVERVIEW,
      holders: {
        status: "ok",
        holders: {
          "0": [
            { trader: "alpha", amount: 300, avg_price: 0.4, outcome_index: 0 },
            { trader: "beta", amount: 100, avg_price: 0.6, outcome_index: 0 },
          ],
        },
        concentration: { "0": { top10_share_pct: 100, hhi: 6250, listed_holders: 2 } },
        as_of: AS_OF,
      },
    };
    render(<POLYMarketDetail slug="fed-cut" />);
    fireEvent.click(screen.getByRole("tab", { name: "Holders" }));
    expect(screen.getByText("6,250")).toBeTruthy();
    expect(screen.queryByText("6.25K")).toBeNull();
  });

  it("shows the YES and NO listed size side by side with each share", () => {
    fixtures.current = {
      overview: OVERVIEW,
      holders: {
        status: "ok",
        holders: {
          "0": [{ trader: "alpha", amount: 300, avg_price: 0.4, outcome_index: 0 }],
          "1": [{ trader: "beta", amount: 100, avg_price: 0.6, outcome_index: 1 }],
        },
        concentration: {
          "0": { top10_share_pct: 100, hhi: 10000, listed_holders: 1 },
          "1": { top10_share_pct: 100, hhi: 10000, listed_holders: 1 },
        },
        as_of: AS_OF,
      },
    };
    render(<POLYMarketDetail slug="fed-cut" />);
    fireEvent.click(screen.getByRole("tab", { name: "Holders" }));
    const split = screen.getByTestId("holders-side-split");
    expect(split.textContent).toContain("Yes size");
    expect(split.textContent).toContain("No size");
    expect(split.textContent).toContain("75.0% of listed size");
    expect(split.textContent).toContain("25.0% of listed size");
  });

  it("shows an empty holders state instead of a zero concentration", () => {
    fixtures.current = {
      overview: OVERVIEW,
      holders: { status: "empty", holders: {}, concentration: {}, as_of: AS_OF },
    };
    render(<POLYMarketDetail slug="fed-cut" />);
    fireEvent.click(screen.getByRole("tab", { name: "Holders" }));
    expect(screen.getByText("No holder positions")).toBeTruthy();
    expect(screen.getAllByText("—").length).toBeGreaterThan(1);
  });
});

const BOOK = {
  status: "ok",
  data_mode: "delayed_reference",
  as_of: AS_OF,
  outcomes: ["Yes", "No"],
  outcome_index: 0,
  book: {
    bids: [{ price: 0.6, size: 10 }],
    asks: [{ price: 0.64, size: 20 }],
    best_bid: 0.6,
    best_ask: 0.64,
    mid: 0.62,
    spread: 0.04,
    microprice: null,
    imbalance_top10: null,
    tick_size: 0.01,
    last_trade_price: null,
    as_of: AS_OF,
  },
};

describe("POLY detail: Trade tab and URL state", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/");
  });

  it("reads the tab from the URL and falls back to overview for unknown values", () => {
    expect(readTabFromUrl("?poly_tab=holders")).toBe("holders");
    expect(readTabFromUrl("?poly_tab=trade")).toBe("trade");
    expect(readTabFromUrl("?poly_tab=nope")).toBe("overview");
    expect(readTabFromUrl("")).toBe("overview");
    expect(POLY_TAB_PARAM).toBe("poly_tab");
  });

  it("restores a shared link to the tab named in the URL", () => {
    window.history.replaceState(null, "", `/?${POLY_TAB_PARAM}=holders`);
    fixtures.current = {
      overview: OVERVIEW,
      holders: { status: "empty", holders: {}, concentration: {}, as_of: AS_OF },
    };
    render(<POLYMarketDetail slug="fed-cut" />);
    expect(screen.getByRole("tab", { name: "Holders" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("No holder positions")).toBeTruthy();
  });

  it("writes the active tab to the URL and removes it on overview", () => {
    fixtures.current = { overview: OVERVIEW, trades: { status: "empty", trades: [], as_of: AS_OF } };
    render(<POLYMarketDetail slug="fed-cut" />);
    fireEvent.click(screen.getByRole("tab", { name: "Trades" }));
    expect(new URLSearchParams(window.location.search).get(POLY_TAB_PARAM)).toBe("trades");
    fireEvent.click(screen.getByRole("tab", { name: "Overview" }));
    expect(window.location.search).toBe("");
  });

  it("renders the Trade tab with a disabled Place order and the not-connected note", () => {
    fixtures.current = { overview: OVERVIEW, book: BOOK };
    render(<POLYMarketDetail slug="fed-cut" />);
    fireEvent.click(screen.getByRole("tab", { name: "Trade" }));
    const place = screen.getByRole("button", { name: "Place order" }) as HTMLButtonElement;
    expect(place.disabled).toBe(true);
    expect(screen.getByText(TICKET_NOT_CONNECTED)).toBeTruthy();
  });

  it("prefills the price from the best ask and blocks a price off the tick grid", () => {
    fixtures.current = { overview: OVERVIEW, book: BOOK };
    render(<POLYMarketDetail slug="fed-cut" />);
    fireEvent.click(screen.getByRole("tab", { name: "Trade" }));
    const price = screen.getByLabelText(/Price \(0 to 1\)/) as HTMLInputElement;
    expect(price.value).toBe("0.64");
    fireEvent.change(screen.getByLabelText(/Size \(shares\)/), { target: { value: "10" } });
    const review = screen.getByRole("button", { name: "Review order" }) as HTMLButtonElement;
    expect(review.disabled).toBe(false);
    fireEvent.change(price, { target: { value: "0.625" } });
    expect(screen.getByText(/multiple of the tick size 0.01/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Review order" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows cost and max loss for a BUY and an exact payload in the review dialog", () => {
    fixtures.current = { overview: OVERVIEW, book: BOOK };
    render(<POLYMarketDetail slug="fed-cut" />);
    fireEvent.click(screen.getByRole("tab", { name: "Trade" }));
    fireEvent.change(screen.getByLabelText(/Size \(shares\)/), { target: { value: "10" } });
    // Cost is 0.64 * 10 = 6.4 USD; the stat card shows it in compact USD.
    expect(document.body.textContent ?? "").toMatch(/\$6\.4/);
    fireEvent.click(screen.getByRole("button", { name: "Review order" }));
    const dialog = screen.getByRole("dialog", { name: "Review order" });
    expect(dialog).toBeTruthy();
    const payload = screen.getByLabelText("Exact order payload").textContent ?? "";
    expect(payload).toContain('"side": "BUY"');
    expect(payload).toContain('"submitted": false');
    const submit = screen.getByRole("button", { name: "Submit order" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
  });

  it("names the data mode and source on the Trade tab", () => {
    fixtures.current = { overview: OVERVIEW, book: BOOK };
    render(<POLYMarketDetail slug="fed-cut" />);
    fireEvent.click(screen.getByRole("tab", { name: "Trade" }));
    expect(screen.getByText(/reference data, delayed/)).toBeTruthy();
  });
});

describe("POLY detail source helpers", () => {
  it("labels known data modes and leaves unknown ones unlabelled", () => {
    expect(dataModeLabel("delayed_reference")).toBe("reference data, delayed");
    expect(dataModeLabel("not_configured")).toBe("not configured");
    expect(dataModeLabel("weird")).toBeNull();
    expect(dataModeLabel(undefined)).toBeNull();
  });

  it("appends the mode to a chart source only when it is known", () => {
    expect(sourceWithMode("Polymarket CLOB", "delayed_reference")).toBe(
      "Polymarket CLOB · reference data, delayed",
    );
    expect(sourceWithMode("Polymarket CLOB", undefined)).toBe("Polymarket CLOB");
  });
});

describe("order-book ladder", () => {
  const BOOK_AT = (bidPrice: number, tick: number | null, transport?: "ws" | "rest") => ({
    status: "ok",
    as_of: AS_OF,
    outcomes: ["Yes", "No"],
    transport,
    book: {
      bids: [{ price: bidPrice, size: 10 }, { price: bidPrice - tick! , size: 5 }],
      asks: [{ price: bidPrice + (tick ?? 0.01) * 2, size: 4 }],
      best_bid: bidPrice,
      best_ask: bidPrice + (tick ?? 0.01) * 2,
      mid: bidPrice + (tick ?? 0.01),
      spread: (tick ?? 0.01) * 2,
      microprice: null,
      imbalance_top10: null,
      tick_size: tick,
      last_trade_price: null,
      as_of: AS_OF,
    },
  });

  afterEach(() => {
    cleanup();
  });

  it("renders cumulative ladder rows with tick-size decimals by default", () => {
    fixtures.current = { overview: OVERVIEW, book: BOOK_AT(0.6, 0.01) };
    render(<POLYMarketDetail slug="fed-cut" />);
    fireEvent.click(screen.getByRole("tab", { name: "Order book" }));
    const ladder = screen.getByTestId("poly-ladder");
    const bidRows = ladder.querySelectorAll("tbody.depth-ladder__bids tr");
    expect(bidRows).toHaveLength(2);
    expect(bidRows[0].textContent).toContain("0.60");
    expect(bidRows[1].textContent).toContain("15");
    expect(ladder.querySelectorAll("tbody.depth-ladder__asks tr")).toHaveLength(1);
  });

  it("uses three decimals for a 0.001 tick", () => {
    fixtures.current = { overview: OVERVIEW, book: BOOK_AT(0.5, 0.001) };
    render(<POLYMarketDetail slug="fed-cut" />);
    fireEvent.click(screen.getByRole("tab", { name: "Order book" }));
    const ladder = screen.getByTestId("poly-ladder");
    expect(ladder.querySelector("tbody.depth-ladder__bids tr")?.textContent).toContain("0.500");
  });

  it("shows the empty state with no fabricated rows", () => {
    fixtures.current = {
      overview: OVERVIEW,
      book: { status: "empty", reason: "empty", book: { ...BOOK_AT(0.6, 0.01).book, bids: [], asks: [] } },
    };
    render(<POLYMarketDetail slug="fed-cut" />);
    fireEvent.click(screen.getByRole("tab", { name: "Order book" }));
    expect(screen.getByTestId("poly-ladder").textContent).toContain("No levels are shown");
    expect(screen.queryByRole("button", { name: /Use bid price/ })).toBeNull();
  });

  it("reflects a throttled book refresh when the payload changes", () => {
    fixtures.current = { overview: OVERVIEW, book: BOOK_AT(0.6, 0.01) };
    const { rerender } = render(<POLYMarketDetail slug="fed-cut" />);
    fireEvent.click(screen.getByRole("tab", { name: "Order book" }));
    expect(screen.getByTestId("poly-ladder").textContent).toContain("0.60");

    fixtures.current = { overview: OVERVIEW, book: BOOK_AT(0.63, 0.01) };
    rerender(<POLYMarketDetail slug="fed-cut" />);
    expect(screen.getByTestId("poly-ladder").textContent).toContain("0.63");
    expect(screen.getByTestId("poly-ladder").textContent).not.toContain("0.60");
  });

  it("labels a live socket snapshot differently from a REST snapshot", () => {
    fixtures.current = { overview: OVERVIEW, book: BOOK_AT(0.6, 0.01, "ws") };
    const { unmount } = render(<POLYMarketDetail slug="fed-cut" />);
    fireEvent.click(screen.getByRole("tab", { name: "Order book" }));
    expect(screen.getByTestId("poly-ladder").textContent).toContain("market channel, live");
    unmount();

    fixtures.current = { overview: OVERVIEW, book: BOOK_AT(0.6, 0.01, "rest") };
    render(<POLYMarketDetail slug="fed-cut" />);
    fireEvent.click(screen.getByRole("tab", { name: "Order book" }));
    expect(screen.getByTestId("poly-ladder").textContent).toContain("book snapshot");
  });

  it("hands a picked price to onPickPrice", () => {
    const onPick = vi.fn();
    fixtures.current = { overview: OVERVIEW, book: BOOK_AT(0.6, 0.01) };
    render(<POLYMarketDetail slug="fed-cut" onPickPrice={onPick} />);
    fireEvent.click(screen.getByRole("tab", { name: "Order book" }));
    fireEvent.click(screen.getByRole("button", { name: "Use bid price 0.60" }));
    expect(onPick).toHaveBeenCalledWith(0.6, "bid");
  });
});
