/**
 * MarketHeatmap (MAP / SECT) terminal-grade tests.
 *
 * The market-heatmap pane serves BOTH the MAP (world country-ETF) and SECT
 * (S&P sector-ETF) function codes. The grid is visually a treemap, but the
 * World proxies use equal areas, stocks/coins use genuine cap when available,
 * and source period labels remain distinct. These tests pin the honesty + a11y contract:
 *
 *  H1 — a sizing note identifies the selected size metric.
 *  H2 — when the delivered period (`change_pct_period`) differs from the
 *       requested WINDOW, a role=status notice discloses it + surfaces
 *       `data.warnings`, and the change column is labelled with the DELIVERED
 *       period (1D), not the requested one (MTD).
 *  H3 — a model/fallback payload renders a prominent role=status badge above
 *       the grid; an all-live payload does NOT.
 *  A1 — heatmap tiles are real <button>s with an aria-label (name/etf/signed
 *       %/period) that drill into a country's equities on click.
 *  A3 — loading → aria-busy region; error → role=status.
 *
 * `useFunction` + the router/workspace side-effects are mocked so each test
 * drives the pane into a branch without the real sidecar transport.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";

// Each test installs its own useFunction return via this mutable holder.
const mockReturn: { current: unknown } = { current: null };
const mockArgs: { current: Record<string, unknown> | null } = { current: null };
const mockTick = { current: 0 };
vi.mock("./useMarketMapLive", () => ({ useMarketMapLive: (rows: unknown[]) => ({ rows, feed: { enabled: false } }) }));
vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: Record<string, unknown>) => {
    mockArgs.current = args;
    return mockReturn.current;
  },
}));
vi.mock("@/lib/useVisibilityTick", () => ({
  useVisibilityTick: () => mockTick.current,
}));
const historyChartRow = { current: null as { id: string; symbol: string } | null };
vi.mock("./MarketMapHistory", () => ({ MarketMapHistory: ({ row, onClose }: { row: { id: string; symbol: string }; onClose: () => void }) => {
  historyChartRow.current = row;
  return <div role="dialog" aria-label={`${row.symbol} price chart`}><button onClick={onClose}>Close price chart</button></div>;
} }));

// Router navigate + workspace focus are observable side-effects.
const navigateSpy = vi.fn();
vi.mock("@/lib/router", () => ({ navigate: (...a: unknown[]) => navigateSpy(...a) }));
const setFocusedTargetSpy = vi.fn();
vi.mock("@/lib/workspace", () => ({
  useWorkspace: (sel: (s: unknown) => unknown) =>
    sel({ setFocusedTarget: setFocusedTargetSpy }),
}));

import { MarketHeatmapPane } from "./MarketHeatmap";

/* ── fixtures ──────────────────────────────────────────────────────── */

function sectorRow(over: Record<string, unknown> = {}) {
  return {
    sector: "Technology",
    etf: "XLK",
    last: 210.5,
    change_pct: 1.23,
    change_pct_period: "1D",
    period: "MTD",
    quote_type: "live",
    ...over,
  };
}

function countryRow(over: Record<string, unknown> = {}) {
  return {
    country: "US",
    etf: "EUSA",
    last: 530.25,
    change_pct: 0.84,
    period: "1D",
    quote_type: "live",
    ...over,
  };
}

function mockOk(
  payload: Record<string, unknown>,
  envelope: Record<string, unknown> = {},
) {
  mockReturn.current = {
    state: "ok",
    data: {
      data: { status: "ok", ...payload },
      metadata: {},
      sources: ["yfinance"],
      warnings: [],
      fetched_at: "2026-06-08T10:11:28.250007+00:00",
      elapsed_ms: 120,
      ...envelope,
    },
    error: undefined,
    refetch: vi.fn(),
  };
}

afterEach(() => {
  cleanup();
  mockReturn.current = null;
  mockArgs.current = null;
  mockTick.current = 0;
  navigateSpy.mockReset();
  setFocusedTargetSpy.mockReset();
  historyChartRow.current = null;
});

/* ── A1: interactive, labelled tiles ──────────────────────────────────── */

describe("MarketHeatmap — interactive labelled tiles (A1)", () => {
  it("renders labelled country buttons and drills into the country's equities", () => {
    mockOk({ period: "1D", rows: [countryRow()] });
    render(<MarketHeatmapPane code="MAP" />);
    // Scope to the heatmap grid (the same row also appears in the legend rail).
    const grid = screen.getByRole("region", { name: /Market performance treemap/i });
    const tile = within(grid).getByRole("button", {
      name: /US \(EUSA\) \+0\.84% 1D/,
    });
    expect(tile.tagName).toBe("BUTTON");
    fireEvent.click(tile);
    expect(mockArgs.current?.code).toBe("MAP");
    expect(mockArgs.current?.params).toMatchObject({ view: "equities", market: "US" });
    expect(navigateSpy).not.toHaveBeenCalled();
  });

  it("marks synthetic tiles as model in the aria-label", () => {
    mockOk(
      { status: "model", period: "1D", rows: [countryRow({ quote_type: "model" })] },
      { metadata: { degraded: true } },
    );
    render(<MarketHeatmapPane code="MAP" />);
    const grid = screen.getByRole("region", { name: /Market performance treemap/i });
    expect(
      within(grid).getByRole("button", { name: /US \(EUSA\).*model/i }),
    ).toBeInTheDocument();
  });
});

/* ── H1: sizing honesty note ──────────────────────────────────────────── */

describe("MarketHeatmap — sizing honesty (H1)", () => {
  it("labels country ETF proxies as equal areas instead of inventing national market caps", () => {
    mockOk({ period: "1D", rows: [countryRow()] });
    render(<MarketHeatmapPane code="MAP" />);
    const note = screen.getByTestId("map-sizing-note");
    expect(note).toBeInTheDocument();
    expect(note.textContent).toMatch(/Equal market areas/i);
    expect(note.textContent).toMatch(/ETF proxies/i);
  });
});

/* ── H2: SECT period mismatch ─────────────────────────────────────────── */

describe("MarketHeatmap — SECT period-mismatch honesty (H2)", () => {
  it("discloses the delivered 1D period when the user requested MTD, with role=status, and labels the change column 1D", () => {
    mockReturn.current = {
      state: "ok",
      data: {
        data: {
          status: "ok",
          period: "MTD",
          change_pct_period: "1D",
          rows: [sectorRow()],
        },
        metadata: { live: true, requested_period: "MTD", live_period: "1D" },
        sources: ["yfinance"],
        warnings: [
          "SECT live mode currently delivers intraday 1D changes only; the MTD header reflects the request, not the change values",
        ],
        fetched_at: "2026-06-08T10:11:28.250007+00:00",
        elapsed_ms: 120,
      },
      error: undefined,
      refetch: vi.fn(),
    };
    // SECT defaults its window to MTD via the control before rendering.
    render(<MarketHeatmapPane code="SECT" />);
    // The pane opens in 1D by default; switch the WINDOW to MTD to create the
    // request-vs-delivered mismatch the backend reports.
    fireEvent.click(screen.getByRole("button", { name: "MTD", pressed: false }));

    const notice = screen.getByTestId("map-period-notice");
    expect(notice).toBeInTheDocument();
    expect(notice.getAttribute("role")).toBe("status");
    // Names the delivered + requested periods.
    expect(notice.textContent).toMatch(/1D/);
    expect(notice.textContent).toMatch(/MTD/);
    // Surfaces the backend warning text.
    expect(notice.textContent).toMatch(/intraday 1D changes only/i);

    // The change column header reflects the DELIVERED period (1D), not MTD.
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    expect(
      screen.getByRole("columnheader", { name: /1D change/i }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("columnheader", { name: /MTD change/i }),
    ).toBeNull();
  });

  it("does NOT show the period notice when delivered period matches the request", () => {
    mockOk({
      status: "ok",
      period: "1D",
      change_pct_period: "1D",
      rows: [sectorRow({ period: "1D" })],
    });
    render(<MarketHeatmapPane code="SECT" />);
    expect(screen.queryByTestId("map-period-notice")).toBeNull();
  });
});

/* ── H3: model/fallback badge ─────────────────────────────────────────── */

describe("MarketHeatmap — model/fallback badge (H3)", () => {
  it("renders a prominent role=status model badge for degraded/fallback data", () => {
    mockOk(
      {
        status: "provider_unavailable",
        period: "1D",
        rows: [countryRow({ quote_type: "model" })],
      },
      { metadata: { degraded: true, fallback: true } },
    );
    render(<MarketHeatmapPane code="MAP" />);
    const badge = screen.getByTestId("map-model-badge");
    expect(badge).toBeInTheDocument();
    expect(badge.getAttribute("role")).toBe("status");
    expect(badge.textContent?.toLowerCase()).toMatch(/model/);
    expect(badge.textContent?.toLowerCase()).toMatch(/live/);
  });

  it("renders the model badge when every row is quote_type model (no metadata flag)", () => {
    mockOk({
      status: "model",
      period: "1D",
      rows: [countryRow({ quote_type: "model" })],
    });
    render(<MarketHeatmapPane code="MAP" />);
    expect(screen.getByTestId("map-model-badge")).toBeInTheDocument();
  });

  it("does NOT render the model badge for an all-live payload", () => {
    mockOk({ status: "ok", period: "1D", rows: [countryRow({ quote_type: "live" })] });
    render(<MarketHeatmapPane code="MAP" />);
    expect(screen.queryByTestId("map-model-badge")).toBeNull();
  });

  // P1 regression: a clean `status: "ok"` payload used to leak a spurious
  // StatusNotice warning box whose title was literally "ok" — UI noise that
  // implied a problem when there was none. The status notice must stay silent
  // for a healthy payload.
  it("does NOT render a spurious 'ok' status notice for an all-live payload", () => {
    mockOk({ status: "ok", period: "1D", rows: [countryRow({ quote_type: "live" })] });
    const { container } = render(<MarketHeatmapPane code="MAP" />);
    // The StatusNotice renders its title in a <strong>; a healthy payload must
    // not produce a notice whose title is literally "ok". (A bare /^ok$/ text
    // query is intentionally NOT used: the pane legitimately renders "ok" in
    // unrelated pill/status chips — only the warning-box <strong> title is the
    // regression we're locking out.)
    const okTitle = Array.from(container.querySelectorAll("strong")).find(
      (el) => el.textContent?.trim().toLowerCase() === "ok",
    );
    expect(okTitle).toBeUndefined();
  });
});

/* ── A3: async regions ────────────────────────────────────────────────── */

describe("MarketHeatmap — async a11y regions (A3)", () => {
  it("wraps the loading skeleton in an aria-busy live region", () => {
    mockReturn.current = {
      state: "loading",
      data: undefined,
      error: null,
      refetch: vi.fn(),
    };
    const { container } = render(<MarketHeatmapPane code="MAP" />);
    const busy = container.querySelector('[aria-busy="true"]');
    expect(busy).not.toBeNull();
    expect(busy?.getAttribute("aria-live")).toBe("polite");
  });

  it("announces the error state via role=status", () => {
    mockReturn.current = {
      state: "error",
      data: undefined,
      error: new Error("sidecar exploded"),
      refetch: vi.fn(),
    };
    const { container } = render(<MarketHeatmapPane code="MAP" />);
    const status = container.querySelector('[role="status"]');
    expect(status).not.toBeNull();
    expect(status?.textContent).toMatch(/sidecar exploded/i);
  });
});

/* ── A2: legend movers actionable ─────────────────────────────────────── */

describe("MarketHeatmap — legend movers (A2)", () => {
  it("renders top-mover legend rows as buttons that drill into world markets", () => {
    mockOk({
      period: "1D",
      rows: [
        countryRow({ country: "US", etf: "EUSA", change_pct: 2.1 }),
        countryRow({ country: "JP", etf: "EWJ", change_pct: -1.4 }),
      ],
    });
    render(<MarketHeatmapPane code="MAP" />);
    // The legend rail lives inside an <aside>; pick a mover button there.
    const moverBtn = within(screen.getByRole("complementary")).getAllByRole(
      "button",
    )[0];
    expect(moverBtn.tagName).toBe("BUTTON");
    fireEvent.click(moverBtn);
    expect(mockArgs.current?.params).toMatchObject({ view: "equities", market: "US" });
    expect(navigateSpy).not.toHaveBeenCalled();
  });
});

/* ── F8: missing-change honesty ───────────────────────────────────────── */

describe("MarketHeatmap — missing change honesty (F8)", () => {
  it("renders a null change as an em-dash, not a fabricated 0.00% tile", () => {
    mockOk({
      period: "1D",
      rows: [
        countryRow({ country: "US", etf: "EUSA", change_pct: 0.84 }),
        countryRow({ country: "JP", etf: "EWJ", change_pct: null }),
      ],
    });
    render(<MarketHeatmapPane code="MAP" />);
    const grid = screen.getByRole("region", {
      name: /Market performance treemap/i,
    });
    const failedTile = within(grid).getByRole("button", {
      name: /JP \(EWJ\) — 1D/,
    });
    expect(failedTile.textContent).toContain("—");
    expect(failedTile.textContent).not.toContain("0.00%");
  });

  it("excludes null-change rows from Best/Worst and the mover rail", () => {
    mockOk({
      period: "1D",
      rows: [
        countryRow({ country: "US", etf: "EUSA", change_pct: 0.84 }),
        countryRow({ country: "JP", etf: "EWJ", change_pct: -1.4 }),
        countryRow({ country: "DE", etf: "EWG", change_pct: null }),
      ],
    });
    render(<MarketHeatmapPane code="MAP" />);
    // Best = US (+0.84%) — the failed row must not be crowned as flat 0.00.
    const bestCard = screen.getByText("Best").closest("div");
    expect(bestCard?.textContent).toContain("US");
    expect(bestCard?.textContent).not.toContain("DE");
    // Worst = JP (-1.4%) — the failed row must not suppress the true worst.
    const worstCard = screen.getByText("Worst").closest("div");
    expect(worstCard?.textContent).toContain("JP");
    // The legend rail ranks only finite rows; a null-change row is not a mover.
    const rail = screen.getByRole("complementary");
    expect(within(rail).queryByText("DE")).toBeNull();
  });

  it("labels the main grid for screen readers (MAP vs SECT)", () => {
    mockOk({ period: "1D", rows: [countryRow()] });
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    expect(
      screen.getByRole("table", { name: /country heatmap rows/i }),
    ).toBeInTheDocument();
    cleanup();
    mockOk({ period: "1D", rows: [sectorRow()] });
    render(<MarketHeatmapPane code="SECT" />);
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    expect(
      screen.getByRole("table", { name: /sector heatmap rows/i }),
    ).toBeInTheDocument();
  });

  // HNT-02: breadth = up/(up+down) over REPORTING rows. A null-change row is
  // "not reported" — it must stay out of the denominator, or a mostly-failed
  // quote batch reads as a broad decline.
  it("computes the breadth ratio over rows that reported a change only", () => {
    mockOk({
      period: "1D",
      rows: [
        countryRow({ country: "US", etf: "EUSA", change_pct: 0.84 }),
        countryRow({ country: "JP", etf: "EWJ", change_pct: -1.4 }),
        countryRow({ country: "DE", etf: "EWG", change_pct: null }),
      ],
    });
    const { container } = render(<MarketHeatmapPane code="MAP" />);
    const fill = container.querySelector(".mh-breadth-fill") as HTMLElement;
    expect(fill).toBeTruthy();
    // 1 up / (1 up + 1 down) = 50% — not 1/3 with the failed row counted.
    expect(fill.style.getPropertyValue("--u-pct")).toBe("50%");
    // The ▲/▼ counts still show the raw up/down tallies.
    expect(screen.getByText("▲ 1")).toBeTruthy();
    expect(screen.getByText("▼ 1")).toBeTruthy();
  });
});

/* ── Live adoption: visibility poll + per-cell flash ─────────────────── */

describe("MarketHeatmap — visibility poll (live adoption)", () => {
  it("delegates automatic updates to useFunction and exposes no manual refresh", () => {
    mockOk({ period: "1D", rows: [countryRow()] });
    const refetch = (mockReturn.current as { refetch: ReturnType<typeof vi.fn> })
      .refetch;
    const { rerender } = render(<MarketHeatmapPane code="MAP" />);
    expect(refetch).not.toHaveBeenCalled();

    mockTick.current = 1;
    rerender(<MarketHeatmapPane code="MAP" />);
    expect(refetch).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
    expect(mockArgs.current?.params).toMatchObject({ live: true, live_screen: true });
    expect(screen.queryByRole("combobox", { name: "Data source mode" })).toBeNull();
  });

  it("keeps fetch params stable across ticks (no tick in params)", () => {
    mockOk({ period: "1D", rows: [countryRow()] });
    const { rerender } = render(<MarketHeatmapPane code="MAP" />);
    const before = JSON.stringify(mockArgs.current?.params ?? null);
    expect(before).not.toContain("tick");

    mockTick.current = 2;
    rerender(<MarketHeatmapPane code="MAP" />);
    expect(JSON.stringify(mockArgs.current?.params ?? null)).toBe(before);
  });
});

describe("MarketHeatmap — per-cell flash (live adoption)", () => {
  it("flashes a tile whose change moved between poll payloads", () => {
    vi.useFakeTimers();
    try {
      mockOk({ period: "1D", rows: [countryRow({ change_pct: 0.84 })] });
      const { rerender } = render(<MarketHeatmapPane code="MAP" />);
      const tileNow = () =>
        within(screen.getByRole("region", { name: /Market performance treemap/i }))
          .getByRole("button", { name: /US \(EUSA\)/ });
      expect(tileNow().className).not.toMatch(/flash/);

      mockOk({ period: "1D", rows: [countryRow({ change_pct: 1.75 })] });
      rerender(<MarketHeatmapPane code="MAP" />);
      expect(tileNow().className).toContain("flash-pos");
    } finally {
      vi.useRealTimers();
    }
  });
});

/* ── MAP#3: model rows carry no price or change ───────────────────────── */

describe("MarketHeatmap — model rows without numbers (MAP#3)", () => {
  it("renders a model tile with an em-dash, never a number or a flat 0.00%", () => {
    mockOk({
      status: "model",
      period: "1D",
      rows: [countryRow({ quote_type: "model", last: null, change_pct: null })],
    });
    const { container } = render(<MarketHeatmapPane code="MAP" />);
    const tile = within(screen.getByRole("region", { name: /Market performance treemap/i }))
      .getByRole("button", { name: /US \(EUSA\)/ });
    expect(tile.getAttribute("aria-label")).toMatch(/—/);
    expect(tile.getAttribute("aria-label")).toMatch(/model/);
    expect(tile.getAttribute("aria-label")).not.toMatch(/0\.00/);
    expect(container.textContent ?? "").not.toMatch(/NaN/);
    expect(screen.getByTestId("map-model-badge")).toBeInTheDocument();
  });
});

describe("Unified market map", () => {
  it("opens a CoinGecko-only asset chart by exact provider ID instead of navigating to an unsupported ticker", () => {
    mockOk({ rows: [{ id: "figure-heloc", symbol: "FIGR_HELOC", name: "Figure Heloc", country: "CRYPTO", source: "coingecko", change_pct: -4.2 }] });
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: /^Crypto/ }));
    const tile = within(screen.getByRole("region", { name: /Market performance treemap/i })).getByRole("button", { name: /FIGR_HELOC/ });
    fireEvent.click(tile);
    expect(historyChartRow.current).toMatchObject({ id: "figure-heloc", symbol: "FIGR_HELOC" });
    expect(screen.getByRole("dialog", { name: "FIGR_HELOC price chart" })).toBeTruthy();
    expect(navigateSpy).not.toHaveBeenCalled();
  });

  it("opens normal equity tile selections in the price chart function", () => {
    mockOk({ rows: [{ id: "AAPL", symbol: "AAPL", name: "Apple", country: "US", source: "yfinance", change_pct: 1.2 }] });
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "Equities" }));
    fireEvent.click(within(screen.getByRole("region", { name: /Market performance treemap/i })).getByRole("button", { name: /AAPL/ }));
    expect(setFocusedTargetSpy).toHaveBeenCalledWith("GP", "AAPL");
    expect(navigateSpy).toHaveBeenCalledWith("/symbol/AAPL/GP");
  });
  it("treats Crypto as a country peer and opens its coin universe", () => {
    mockOk({ change_pct_period: "mixed", rows: [countryRow(), { id: "CRYPTO", country: "CRYPTO", symbol: "BTC-USD", name: "Crypto basket", change_pct: 2.1, change_pct_period: "24h", drilldown: "CRYPTO" }] });
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(within(screen.getByRole("region", { name: /performance treemap/i })).getByRole("button", { name: /CRYPTO.*24h/i }));
    expect(mockArgs.current?.params).toMatchObject({ view: "crypto", market: "CRYPTO" });
    expect(screen.getByRole("button", { name: /Crypto/, pressed: true })).toBeTruthy();
  });

  it("routes the legacy SECT preset through the canonical MAP API", () => {
    mockOk({ rows: [sectorRow()] });
    render(<MarketHeatmapPane code="SECT" />);
    expect(mockArgs.current?.code).toBe("MAP");
    expect(mockArgs.current?.params).toMatchObject({ view: "sectors", period: "1D" });
  });

  it("switches between MAP and SECT correctly when the workspace reuses the same pane", () => {
    mockOk({ rows: [countryRow()] });
    const { rerender } = render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: /^Crypto/ }));
    rerender(<MarketHeatmapPane code="SECT" />);
    expect(mockArgs.current?.params).toMatchObject({ view: "sectors" });
    rerender(<MarketHeatmapPane code="MAP" />);
    expect(mockArgs.current?.params).toMatchObject({ view: "world" });
  });

  it("sizes known caps without inventing an area for missing caps, retaining missing names in the table", () => {
    mockOk({ rows: [
      { id: "A", symbol: "AAA", name: "Alpha", sector: "Technology", country: "US", market_cap: 100, market_cap_currency: "USD", change_pct: 1 },
      { id: "B", symbol: "BBB", name: "Beta", sector: "Technology", country: "US", market_cap: null, change_pct: null },
    ] });
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "Equities" }));
    expect(screen.getByRole("combobox", { name: "Tile size" })).toHaveValue("market_cap");
    expect(screen.getByTestId("market-treemap").querySelectorAll(".mm-tile")).toHaveLength(1);
    expect(screen.getByTestId("map-sizing-note").textContent).toContain("1 missing-weight");
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    expect(screen.getByRole("button", { name: "BBB" })).toBeTruthy();
  });

  it("falls back to clearly labeled equal areas for incompatible cap currencies", () => {
    mockOk({ rows: [
      { symbol: "A", market_cap: 100, market_cap_currency: "USD" },
      { symbol: "B", market_cap: 300, market_cap_currency: "TRY" },
    ] });
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "Equities" }));
    expect(screen.getByRole("combobox", { name: "Tile size" })).toHaveValue("equal");
    expect(screen.queryByRole("option", { name: "Market cap" })).toBeNull();
  });

  it("retains tiles on refresh and shows an empty search result with a way back", () => {
    mockOk({ rows: [countryRow()] });
    (mockReturn.current as { state: string }).state = "refreshing";
    render(<MarketHeatmapPane code="MAP" />);
    expect(screen.getByTestId("market-treemap")).toBeTruthy();
    expect(screen.getByText("Updating", { exact: true })).toBeTruthy();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "nomatch" } });
    expect(screen.getByText("No matching instruments")).toBeTruthy();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
    expect(screen.getByTestId("market-treemap")).toBeTruthy();
  });
});
