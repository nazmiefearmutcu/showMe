import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { QuoteView } from "@/lib/market-data";
import { useChartSeries, useLiveQuotes } from "@/lib/market-data";
import { useFunction } from "@/lib/useFunction";
import { ask } from "@/lib/ask";
import { fetchHealth } from "@/lib/sidecar";
import { renderHomeWidget } from "./WidgetBodies";
import { PULSE_BREADTH_BASKET } from "./QuoteTiles";
import { CLOCK_ZONE_DEFAULT, widgetStorageKey } from "./widget-storage";

vi.mock("@/lib/market-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/market-data")>()),
  useLiveQuotes: vi.fn(),
  useChartSeries: vi.fn(),
}));
vi.mock("@/lib/useFunction", () => ({ useFunction: vi.fn() }));
vi.mock("@/lib/ask", () => ({ ask: vi.fn() }));
vi.mock("@/lib/sidecar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sidecar")>()),
  fetchHealth: vi.fn(),
}));
vi.mock("@/functions/MICRO-tape", async () => {
  const React = await import("react");
  return {
    MicroTapePanel: (props: { symbol?: string }) =>
      React.createElement("div", { "data-testid": "tape-stub" }, props.symbol),
  };
});
vi.mock("@/functions/OMON-charts", async (importOriginal) => {
  const React = await import("react");
  return {
    ...(await importOriginal<typeof import("@/functions/OMON-charts")>()),
    OiProfileChart: (props: { rows: readonly unknown[] }) =>
      React.createElement("div", { "data-testid": "oi-stub" }, String(props.rows.length)),
  };
});
vi.mock("@/viz", async (importOriginal) => {
  const React = await import("react");
  return {
    ...(await importOriginal<typeof import("@/viz")>()),
    TimeSeriesChart: (props: { series: { points: unknown[] }[] }) =>
      React.createElement(
        "div",
        { "data-testid": "ts-stub" },
        String(props.series[0]?.points.length ?? 0),
      ),
  };
});

function quote(
  symbol: string,
  changePct: number | null,
  price: number | null = 100,
): QuoteView {
  return {
    symbol,
    snapshot: null,
    lastTick: null,
    price,
    changePct,
    source: "test-feed",
    sourceKind: "snapshot",
    fetchedAt: Date.UTC(2026, 10, 28, 15, 0, 0),
    freshnessMs: 1000,
    stale: false,
    loading: false,
    error: null,
    transportState: "live",
    lastTickAt: null,
    refetch: () => undefined,
  } as QuoteView;
}

function mockQuotes(map: Record<string, QuoteView>) {
  vi.mocked(useLiveQuotes).mockImplementation(((symbols: string[]) =>
    Object.fromEntries(symbols.filter((s) => map[s]).map((s) => [s, map[s]]))) as never);
}

function mockFunction(result: Record<string, unknown>) {
  vi.mocked(useFunction).mockReturnValue({ refetch: vi.fn(), ...result } as never);
}

describe("renderHomeWidget", () => {
  it("returns nothing for kinds without a finished tile (placeholder stays honest)", () => {
    for (const kind of ["watchlist", "brief", "market-mood", "exposure"]) {
      expect(renderHomeWidget(kind)).toBeUndefined();
    }
  });

  it("returns a body for every finished kind", () => {
    expect(renderHomeWidget("ticker-strip")).not.toBeUndefined();
    expect(renderHomeWidget("status-clock")).not.toBeUndefined();
  });
});

describe("widget tiles", () => {
  beforeEach(() => {
    window.localStorage.clear();
    mockQuotes({});
    vi.mocked(useChartSeries).mockReturnValue({ state: "idle", bars: [] } as never);
    mockFunction({ state: "idle", data: undefined, error: undefined });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  it("ticker strip shows live changes and a gap for a symbol with no quote", () => {
    mockQuotes({ SPY: quote("SPY", 1.2, 500) });
    render(<>{renderHomeWidget("ticker-strip")}</>);
    const spy = screen.getByTestId("ticker-SPY");
    expect(within(spy).getByText("+1.20%")).toBeInTheDocument();
    expect(screen.getByTestId("ticker-BTC-USD")).toHaveTextContent("—");
  });

  it("ticker strip adds a valid symbol, persists it and refuses an invalid one", () => {
    render(<>{renderHomeWidget("ticker-strip")}</>);
    const input = screen.getByPlaceholderText("Add symbol");
    fireEvent.change(input, { target: { value: "bad symbol" } });
    fireEvent.click(screen.getByRole("button", { name: "Add to Ticker symbols" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Enter a ticker");

    fireEvent.change(input, { target: { value: "nvda" } });
    fireEvent.click(screen.getByRole("button", { name: "Add to Ticker symbols" }));
    expect(screen.getByTestId("ticker-NVDA")).toBeInTheDocument();
    const stored = window.localStorage.getItem(widgetStorageKey("ticker-symbols"));
    expect(stored).toContain("NVDA");
  });

  it("movers rank a labelled universe and list unpriced symbols separately", () => {
    mockQuotes({
      AAPL: quote("AAPL", 2),
      MSFT: quote("MSFT", -1),
    });
    render(<>{renderHomeWidget("movers")}</>);
    expect(screen.getByTestId("movers-gainers")).toHaveTextContent("AAPL");
    expect(screen.getByTestId("movers-losers")).toHaveTextContent("MSFT");
    expect(screen.getByTestId("movers-unpriced")).toHaveTextContent("NVDA");
    expect(
      screen.getByText(/Universe: your list, 5 symbols, 2 priced/),
    ).toBeInTheDocument();
  });

  it("market pulse breadth counts only priced symbols", () => {
    mockQuotes({ AAPL: quote("AAPL", 2), MSFT: quote("MSFT", -1) });
    render(<>{renderHomeWidget("market-pulse")}</>);
    expect(screen.getByTestId("pulse-advancers")).toHaveTextContent("1");
    expect(screen.getByTestId("pulse-decliners")).toHaveTextContent("1");
  });

  it("market pulse breadth reports strong moves and drops offline placeholder quotes", () => {
    mockQuotes({
      AAPL: quote("AAPL", 1.2),
      MSFT: quote("MSFT", -0.5),
      NVDA: quote("NVDA", 0.1),
      AMZN: { ...quote("AMZN", 9), source: "showme_quote_template" } as QuoteView,
    });
    render(<>{renderHomeWidget("market-pulse")}</>);
    expect(screen.getByTestId("pulse-coverage")).toHaveTextContent("3 of 50 quoted");
    expect(screen.getByTestId("pulse-advancers")).toHaveTextContent("2");
    expect(screen.getByTestId("pulse-strong")).toHaveTextContent("1 up, 1 down");
  });

  it("market pulse breadth defaults to a fixed 50-name large-cap basket with coverage", () => {
    expect(PULSE_BREADTH_BASKET).toHaveLength(50);
    expect(new Set(PULSE_BREADTH_BASKET).size).toBe(50);
    mockQuotes({ AAPL: quote("AAPL", 2), MSFT: quote("MSFT", -1) });
    render(<>{renderHomeWidget("market-pulse")}</>);
    expect(screen.getByTestId("pulse-coverage")).toHaveTextContent("2 of 50 quoted");
    expect(screen.getByTestId("pulse-share")).toBeInTheDocument();
    expect(screen.getByTestId("pulse-editor")).toBeInTheDocument();
  });

  it("market pulse breadth keeps a stored basket longer than the 20-symbol cap", () => {
    const stored = Array.from({ length: 25 }, (_, i) => `SYM${String(i).padStart(2, "0")}`);
    window.localStorage.setItem(widgetStorageKey("pulse-basket"), JSON.stringify(stored));
    mockQuotes({});
    render(<>{renderHomeWidget("market-pulse")}</>);
    expect(screen.getByTestId("pulse-coverage")).toHaveTextContent("0 of 25 quoted");
    expect(screen.getByText("No breadth yet")).toBeInTheDocument();
  });

  it("market pulse hours board shows LSE, TSE, SSE and NSE from the exchange calendar", () => {
    mockFunction({
      state: "ok",
      data: {
        data: {
          status: "ok",
          exchanges: [
            { mic: "XLON", is_open_now: true, next_close_utc: "2026-11-30T16:30:00Z" },
            { mic: "XTKS", is_open_now: false, next_open_utc: "2026-11-30T00:00:00Z" },
            { mic: "XSHG", is_open_now: false, next_open_utc: "2026-11-30T01:30:00Z" },
          ],
        },
      },
    });
    render(<>{renderHomeWidget("market-pulse")}</>);
    fireEvent.click(screen.getByRole("tab", { name: "Hours" }));
    expect(screen.getByTestId("pulse-session-XLON")).toHaveAttribute("data-state", "open");
    expect(screen.getByTestId("pulse-session-XLON")).toHaveTextContent("Open");
    expect(screen.getByTestId("pulse-session-XLON")).toHaveTextContent("closes");
    expect(screen.getByTestId("pulse-session-XTKS")).toHaveAttribute("data-state", "closed");
    expect(screen.getByTestId("pulse-session-XSHG")).toHaveAttribute("data-state", "closed");
    // NSE was not returned by the calendar: an honest gap, not a guess.
    expect(screen.getByTestId("pulse-session-XNSE")).toHaveAttribute(
      "data-state",
      "not-calendared",
    );
    expect(screen.getByTestId("pulse-session-XNSE")).toHaveTextContent(
      "Not in exchange calendar",
    );
  });

  it("market pulse hours board says the calendar is unavailable when TRDH fails", () => {
    mockFunction({ state: "error", error: new Error("awareness down") });
    render(<>{renderHomeWidget("market-pulse")}</>);
    fireEvent.click(screen.getByRole("tab", { name: "Hours" }));
    expect(screen.getByTestId("pulse-session-XLON")).toHaveAttribute(
      "data-state",
      "unavailable",
    );
    expect(screen.getByTestId("pulse-session-XLON")).not.toHaveTextContent("Open");
  });

  it("market pulse hours board shows loading before the calendar answers", () => {
    mockFunction({ state: "loading" });
    render(<>{renderHomeWidget("market-pulse")}</>);
    fireEvent.click(screen.getByRole("tab", { name: "Hours" }));
    expect(screen.getByTestId("pulse-session-XTKS")).toHaveAttribute("data-state", "loading");
  });

  it("market pulse leaders shows ranked rows, coverage and the universe caption", () => {
    const row = (symbol: string, cap: number, price: number | null, change: number | null) => ({
      symbol,
      name: `${symbol} Inc`,
      exchange: "NYSE",
      price,
      change_pct: change,
      market_cap: cap,
      currency: "USD",
      as_of: "2026-11-28T20:00:00+00:00",
    });
    mockFunction({
      state: "ok",
      data: {
        data: {
          status: "ok",
          universe_size: 503,
          quoted: 480,
          capped: 470,
          as_of: "2026-11-28T20:00:00+00:00",
          boards: {
            sp500: {
              label: "S&P 500 top 20",
              venue: null,
              eligible: 470,
              rows: [row("MSFT", 3e12, 410.5, 0.8), row("AAPL", 2.9e12, null, -0.2)],
            },
            nyse: { label: "NYSE-listed S&P 500 top 20", venue: "NYSE", eligible: 0, rows: [] },
            nasdaq: { label: "Nasdaq-listed S&P 500 top 10", venue: "NASDAQ", eligible: 0, rows: [] },
          },
        },
      },
    });
    render(<>{renderHomeWidget("market-pulse")}</>);
    fireEvent.click(screen.getByRole("tab", { name: "Leaders" }));
    expect(screen.getByTestId("pulse-leader-MSFT")).toHaveTextContent("410.50");
    expect(screen.getByTestId("pulse-leader-MSFT")).toHaveTextContent("+0.80%");
    // A missing price is a gap, never a zero.
    expect(screen.getByTestId("pulse-leader-AAPL")).toHaveTextContent("—");
    expect(screen.getByTestId("pulse-leaders-caption")).toHaveTextContent(
      "S&P 500 top 20: 2 shown of 470 ranked. 480 of 503 S&P 500 names priced.",
    );
  });

  it("market pulse leaders names the outage reason instead of showing rows", () => {
    mockFunction({
      state: "ok",
      data: {
        data: {
          status: "provider_unavailable",
          reason: "quote batch returned no rows",
          boards: {},
        },
      },
    });
    render(<>{renderHomeWidget("market-pulse")}</>);
    fireEvent.click(screen.getByRole("tab", { name: "Leaders" }));
    expect(screen.getByText("Leader boards unavailable")).toBeInTheDocument();
    expect(screen.getByText("quote batch returned no rows")).toBeInTheDocument();
    expect(screen.queryByTestId("pulse-leaders-table")).toBeNull();
  });

  it("market pulse leaders says nothing is ranked when a board has no eligible name", () => {
    mockFunction({
      state: "ok",
      data: {
        data: {
          status: "ok",
          universe_size: 503,
          quoted: 0,
          boards: {
            sp500: { label: "S&P 500 top 20", venue: null, eligible: 0, rows: [] },
          },
        },
      },
    });
    render(<>{renderHomeWidget("market-pulse")}</>);
    fireEvent.click(screen.getByRole("tab", { name: "Leaders" }));
    expect(screen.getByText("Nothing ranked yet")).toBeInTheDocument();
  });

  it("market pulse leaders shows loading before the batch answers", () => {
    mockFunction({ state: "loading" });
    render(<>{renderHomeWidget("market-pulse")}</>);
    fireEvent.click(screen.getByRole("tab", { name: "Leaders" }));
    expect(screen.getByTestId("pulse-leaders-loading")).toBeInTheDocument();
  });

  it("basket performance shows equal-weight day and YTD, with a gap where history is missing", () => {
    const year = new Date().getUTCFullYear();
    mockQuotes({
      AAPL: quote("AAPL", 1),
      MSFT: quote("MSFT", 1),
      NVDA: quote("NVDA", 1),
      AMZN: quote("AMZN", 1),
      GOOGL: quote("GOOGL", 1),
    });
    vi.mocked(useChartSeries).mockImplementation(((symbol: string) =>
      symbol === "GOOGL"
        ? { state: "ready", bars: [{ time: Date.UTC(year, 1, 1) / 1000, close: 120 }] }
        : {
            state: "ready",
            bars: [
              { time: Date.UTC(year - 1, 11, 31) / 1000, close: 100 },
              { time: Date.UTC(year, 1, 1) / 1000, close: 120 },
            ],
          }) as never);
    render(<>{renderHomeWidget("basket-performance")}</>);
    expect(screen.getByTestId("basket-day")).toHaveTextContent("+1.00%");
    expect(screen.getByTestId("basket-ytd")).toHaveTextContent("+20.00%");
    expect(screen.getByText(/YTD reported for 4 of 5/)).toBeInTheDocument();
  });

  it("options snapshot shows the OMON stats and the provider as-of", () => {
    mockFunction({
      state: "ok",
      data: {
        data: {
          underlier: "SPY",
          expiry: "2026-12-18",
          spot: 500,
          atm_strike: 500,
          pcr: { pcr_oi: 0.9 },
          max_pain: { max_pain_strike: 495 },
          summary: { atm_iv: 0.18 },
        },
        sources: ["yfinance"],
        metadata: { as_of: "2026-11-28T20:00:00Z" },
      },
    });
    render(<>{renderHomeWidget("options-snapshot")}</>);
    expect(screen.getByTestId("options-pcr")).toHaveTextContent("0.90");
    expect(screen.getByTestId("options-max-pain")).toHaveTextContent("495");
    expect(screen.getByTestId("options-atm-iv")).toHaveTextContent("18.0%");
    expect(screen.getByText(/As of 2026-11-28T20:00:00Z/)).toBeInTheDocument();
  });

  it("options snapshot shows gaps and the reason when the chain is not usable", () => {
    mockFunction({
      state: "ok",
      data: { data: { status: "provider_unavailable", reason: "no chain" } },
    });
    render(<>{renderHomeWidget("options-snapshot")}</>);
    expect(screen.getByText("Chain provider_unavailable")).toBeInTheDocument();
    expect(screen.getByText("no chain")).toBeInTheDocument();
  });

  it("max pain and OI profile plots the strikes around ATM", () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({ strike: 400 + i * 5 }));
    mockFunction({
      state: "ok",
      data: {
        data: { atm_strike: 500, spot: 500, rows, max_pain: { max_pain_strike: 495 } },
      },
    });
    render(<>{renderHomeWidget("max-pain-oi")}</>);
    expect(screen.getByTestId("oi-stub")).toHaveTextContent("25");
  });

  it("macro series charts the ECST rows with gaps kept", () => {
    mockFunction({
      state: "ok",
      data: {
        data: {
          series_name: "CPI",
          rows: [
            { date: "2026-01-01", value: 300 },
            { date: "2026-02-01", value: null },
          ],
        },
        sources: ["FRED"],
        metadata: { as_of: "2026-02-10" },
      },
    });
    render(<>{renderHomeWidget("macro-series")}</>);
    expect(screen.getByTestId("ts-stub")).toHaveTextContent("2");
  });

  it("status clock shows UTC and the sidecar health lamp", async () => {
    vi.mocked(fetchHealth).mockResolvedValue({ ok: true });
    render(<>{renderHomeWidget("status-clock")}</>);
    expect(screen.getByTestId("clock-primary")).toHaveTextContent(
      /UTC\d{2}:\d{2}:\d{2}|\d{2}:\d{2}:\d{2}/,
    );
    expect(screen.getByRole("button", { name: "Show local time" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("Sidecar reachable")).toBeInTheDocument());
  });

  it("status clock reports the sidecar as not reachable when health fails", async () => {
    vi.mocked(fetchHealth).mockRejectedValue(new Error("down"));
    render(<>{renderHomeWidget("status-clock")}</>);
    await waitFor(() =>
      expect(screen.getByText("Sidecar not reachable")).toBeInTheDocument(),
    );
    expect(screen.getByTestId("clock-latency")).toHaveTextContent("—");
  });

  it("status clock shows the sidecar process memory when the sidecar reports it", async () => {
    vi.mocked(fetchHealth).mockResolvedValue({
      ok: true,
      memory_mb: 412.4,
      memory_kind: "working_set",
      memory_reason: null,
    });
    render(<>{renderHomeWidget("status-clock")}</>);
    const memory = await screen.findByTestId("clock-memory");
    await waitFor(() => expect(memory).toHaveTextContent("412 MB"));
    expect(memory).toHaveTextContent("Sidecar memory");
    expect(memory).not.toHaveTextContent("peak");
  });

  it("status clock labels a peak figure as peak and formats gigabytes", async () => {
    vi.mocked(fetchHealth).mockResolvedValue({
      ok: true,
      memory_mb: 1536,
      memory_kind: "peak_rss",
      memory_reason: null,
    });
    render(<>{renderHomeWidget("status-clock")}</>);
    const memory = await screen.findByTestId("clock-memory");
    await waitFor(() => expect(memory).toHaveTextContent("1.50 GB"));
    expect(memory).toHaveTextContent("Sidecar memory (peak)");
  });

  it("status clock shows a dash and the reason when no memory figure exists", async () => {
    vi.mocked(fetchHealth).mockResolvedValue({
      ok: true,
      memory_mb: null,
      memory_kind: null,
      memory_reason: "unavailable: OSError",
    });
    render(<>{renderHomeWidget("status-clock")}</>);
    const memory = await screen.findByTestId("clock-memory");
    await waitFor(() =>
      expect(memory).toHaveAttribute("title", "unavailable: OSError"),
    );
    expect(memory).toHaveTextContent("—");
    expect(memory).not.toHaveTextContent("0 MB");
  });

  it("status clock shows a dash for memory when the sidecar is down", async () => {
    vi.mocked(fetchHealth).mockRejectedValue(new Error("down"));
    render(<>{renderHomeWidget("status-clock")}</>);
    const memory = await screen.findByTestId("clock-memory");
    await waitFor(() => expect(memory).toHaveAttribute("title", "sidecar not reachable"));
    expect(memory).toHaveTextContent("—");
  });

  it("quick ask sends one question and shows the whole answer", async () => {
    vi.mocked(ask).mockResolvedValue({
      query: "q",
      narrative: "The answer is 42.",
      warnings: [],
    } as never);
    render(<>{renderHomeWidget("ai-quick-ask")}</>);
    fireEvent.change(screen.getByPlaceholderText("Ask one question"), {
      target: { value: "what is it" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(await screen.findByTestId("quick-ask-answer")).toHaveTextContent(
      "The answer is 42.",
    );
    expect(ask).toHaveBeenCalledWith("what is it", expect.any(AbortSignal));
  });

  it("quick ask shows the failure instead of an invented answer", async () => {
    vi.mocked(ask).mockRejectedValue(new Error("assistant offline"));
    render(<>{renderHomeWidget("ai-quick-ask")}</>);
    fireEvent.change(screen.getByPlaceholderText("Ask one question"), {
      target: { value: "x" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("assistant offline");
  });

  it("crypto top list ranks MAP crypto rows by market cap and marks coverage", () => {
    mockFunction({
      state: "ok",
      data: {
        data: {
          rows: [
            {
              symbol: "ETH",
              name: "Ethereum",
              last: 3000,
              change_pct: -1.5,
              market_cap: 3.6e11,
            },
            {
              symbol: "BTC",
              name: "Bitcoin",
              last: 90000,
              change_pct: 2.25,
              market_cap: 1.8e12,
            },
            { symbol: "NEW", name: "New", last: null, change_pct: null, market_cap: null },
          ],
        },
        sources: ["coingecko"],
        metadata: { as_of: "2026-11-28T12:00:00Z" },
      },
    });
    render(<>{renderHomeWidget("crypto-top")}</>);
    const table = screen.getByTestId("crypto-top-rows");
    const symbols = within(table)
      .getAllByText(/^(BTC|ETH|NEW)$/)
      .map((n) => n.textContent);
    expect(symbols).toEqual(["BTC", "ETH", "NEW"]);
    expect(within(table).getByText("+2.25%")).toBeInTheDocument();
    expect(screen.getByText(/Top 100 provider coins/)).toBeInTheDocument();
  });

  it("crypto top list says it is in provider order when no market caps are supplied", () => {
    mockFunction({
      state: "ok",
      data: {
        data: {
          rows: [
            {
              symbol: "BTC",
              name: "Bitcoin",
              last: 90000,
              change_pct: 1,
              market_cap: null,
            },
            {
              symbol: "ETH",
              name: "Ethereum",
              last: 3000,
              change_pct: 2,
              market_cap: null,
            },
          ],
        },
        sources: ["binance"],
        metadata: { as_of: "2026-11-28T12:00:00Z" },
      },
    });
    render(<>{renderHomeWidget("crypto-top")}</>);
    expect(screen.getByText(/Provider order: no market caps supplied/)).toBeInTheDocument();
    expect(screen.queryByText(/Top 100 provider coins/)).toBeNull();
  });

  it("quick ask stays clickable while a question is in flight and aborts the old one", async () => {
    let firstSignal: AbortSignal | undefined;
    vi.mocked(ask)
      .mockImplementationOnce((_q: string, signal?: AbortSignal) => {
        firstSignal = signal;
        return new Promise(() => undefined);
      })
      .mockResolvedValueOnce({
        query: "second",
        narrative: "Second answer.",
        warnings: [],
      } as never);
    render(<>{renderHomeWidget("ai-quick-ask")}</>);
    const input = screen.getByPlaceholderText("Ask one question");
    const button = screen.getByRole("button", { name: "Ask" });
    fireEvent.change(input, { target: { value: "first" } });
    fireEvent.click(button);
    expect(screen.getByRole("button", { name: "Ask" })).not.toBeDisabled();
    fireEvent.change(input, { target: { value: "second" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(firstSignal?.aborted).toBe(true);
    expect(await screen.findByTestId("quick-ask-answer")).toHaveTextContent(
      "Second answer.",
    );
  });

  it("status clock toggles between UTC and local and remembers the choice", () => {
    render(<>{renderHomeWidget("status-clock")}</>);
    fireEvent.click(screen.getByTestId("clock-zone-toggle"));
    expect(screen.getByRole("button", { name: "Show UTC" })).toBeInTheDocument();
    expect(window.localStorage.getItem(widgetStorageKey("clock-zone"))).toBe('"local"');
  });

  it("status clock starts on the shared clock-zone default, the same zone the status bar starts on", () => {
    render(<>{renderHomeWidget("status-clock")}</>);
    expect(CLOCK_ZONE_DEFAULT).toBe("utc");
    expect(screen.getByRole("button", { name: "Show local time" })).toBeInTheDocument();
  });

  it("macro tile shows the latest observation and its change", () => {
    mockFunction({
      state: "ok",
      data: {
        data: {
          rows: [
            { date: "2026-01-01", value: 300 },
            { date: "2026-02-01", value: 310 },
          ],
        },
      },
    });
    render(<>{renderHomeWidget("macro-series")}</>);
    expect(screen.getByTestId("macro-latest-value")).toHaveTextContent("310");
    expect(screen.getByTestId("macro-change")).toHaveTextContent("+10");
  });

  it("options snapshot shows max pain distance from spot", () => {
    mockFunction({
      state: "ok",
      data: { data: { spot: 500, max_pain: { max_pain_strike: 495 }, summary: {} } },
    });
    render(<>{renderHomeWidget("options-snapshot")}</>);
    expect(screen.getByTestId("options-max-pain-distance")).toHaveTextContent("-1.00%");
  });

  it("crypto trade tape uses the MICRO feed for BTCUSDT", () => {
    render(<>{renderHomeWidget("crypto-trade-tape")}</>);
    expect(screen.getByTestId("tape-stub")).toHaveTextContent("BTCUSDT");
  });
});
