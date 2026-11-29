import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { QuoteView } from "@/lib/market-data";
import { useChartSeries, useLiveQuotes } from "@/lib/market-data";
import { requestHomeRefresh } from "../home-refresh";
import { useFunction } from "@/lib/useFunction";
import { askStream } from "@/lib/ask";
import { fetchHealth } from "@/lib/sidecar";
import { renderHomeWidget } from "./WidgetBodies";
import { widgetStorageKey } from "./widget-storage";
import { openFunctionTarget } from "@/lib/palette-actions";
import { DEFAULT_TICKERS } from "./QuoteTiles";

vi.mock("@/lib/palette-actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/palette-actions")>()),
  openFunctionTarget: vi.fn(),
}));

vi.mock("@/lib/market-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/market-data")>()),
  useLiveQuotes: vi.fn(),
  useChartSeries: vi.fn(),
}));
vi.mock("@/lib/useFunction", () => ({ useFunction: vi.fn() }));
vi.mock("@/lib/ask", () => ({ askStream: vi.fn() }));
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
    expect(renderHomeWidget("notes-recent")).not.toBeUndefined();
    expect(renderHomeWidget("recent-files")).not.toBeUndefined();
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

  it("basket rows re-fetch their YTD bars on a global refresh", () => {
    mockQuotes({
      AAPL: quote("AAPL", 1),
      MSFT: quote("MSFT", 1),
      NVDA: quote("NVDA", 1),
      AMZN: quote("AMZN", 1),
      GOOGL: quote("GOOGL", 1),
    });
    const refetch = vi.fn();
    vi.mocked(useChartSeries).mockReturnValue({
      state: "ready",
      bars: [],
      refetch,
    } as never);
    render(<>{renderHomeWidget("basket-performance")}</>);
    expect(refetch).not.toHaveBeenCalled();
    act(() => {
      requestHomeRefresh();
    });
    expect(refetch.mock.calls.length).toBeGreaterThanOrEqual(5);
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

  it("quick ask streams the answer and shows the model it came from", async () => {
    vi.mocked(askStream).mockImplementation(async (_q, _signal, onChunk) => {
      onChunk({ type: "delta", text: "The answer " });
      onChunk({ type: "delta", text: "is 42." });
      return {
        query: "what is it",
        answer: "The answer is 42.",
        model_used: "claude-haiku-4-5",
        warnings: [],
      } as never;
    });
    render(<>{renderHomeWidget("ai-quick-ask")}</>);
    fireEvent.change(screen.getByPlaceholderText("Ask one question"), {
      target: { value: "what is it" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(await screen.findByTestId("quick-ask-answer")).toHaveTextContent(
      "The answer is 42.",
    );
    expect(screen.getByTestId("quick-ask-model")).toHaveTextContent(
      "Model: claude-haiku-4-5",
    );
    expect(askStream).toHaveBeenCalledWith("what is it", expect.any(AbortSignal), expect.any(Function));
  });

  it("quick ask as-of is the time the answer was generated, not when the tab received it", async () => {
    vi.mocked(askStream).mockResolvedValueOnce({
      query: "when",
      answer: "Generated earlier.",
      model_used: "claude-haiku-4-5",
      warnings: [],
      generated_at: "2026-11-29T10:15:07+00:00",
    } as never);
    render(<>{renderHomeWidget("ai-quick-ask")}</>);
    fireEvent.change(screen.getByPlaceholderText("Ask one question"), {
      target: { value: "when" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(await screen.findByTestId("quick-ask-answer")).toHaveTextContent("Generated earlier.");
    expect(screen.getByText(/10:15:07 UTC/)).toBeInTheDocument();
  });

  it("quick ask shows partial text while the answer is still streaming", async () => {
    let emit!: (chunk: { type: "delta"; text: string } | { type: "reset" }) => void;
    let finish!: (value: unknown) => void;
    vi.mocked(askStream).mockImplementationOnce((_q, _signal, onChunk) => {
      emit = onChunk;
      return new Promise((resolve) => {
        finish = resolve as never;
      });
    });
    render(<>{renderHomeWidget("ai-quick-ask")}</>);
    fireEvent.change(screen.getByPlaceholderText("Ask one question"), {
      target: { value: "stream me" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    act(() => emit({ type: "delta", text: "Partial " }));
    act(() => emit({ type: "delta", text: "text" }));
    expect(screen.getByTestId("quick-ask-answer")).toHaveTextContent("Partial text");
    expect(screen.getByText("Streaming")).toBeInTheDocument();
    act(() => emit({ type: "reset" }));
    expect(screen.queryByTestId("quick-ask-answer")).toBeNull();
    expect(screen.getByText("Waiting for the assistant")).toBeInTheDocument();
    await act(async () => {
      finish({
        query: "stream me",
        answer: "Final answer.",
        model_used: null,
        method_label: "deterministic",
        warnings: [],
      });
    });
    expect(screen.getByTestId("quick-ask-answer")).toHaveTextContent("Final answer.");
    expect(screen.queryByText("Streaming")).toBeNull();
    expect(screen.getByTestId("quick-ask-model")).toHaveTextContent(
      "No model: deterministic",
    );
  });

  it("quick ask shows the failure instead of an invented answer", async () => {
    vi.mocked(askStream).mockRejectedValue(new Error("assistant offline"));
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
    vi.mocked(askStream)
      .mockImplementationOnce((_q: string, signal?: AbortSignal) => {
        firstSignal = signal;
        return new Promise(() => undefined);
      })
      .mockResolvedValueOnce({
        query: "second",
        answer: "Second answer.",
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

/** Installs a matchMedia stub; `reduce` decides the reduced-motion answer. */
function stubReducedMotion(reduce: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: reduce && query.includes("prefers-reduced-motion"),
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

describe("ticker strip marquee, DES hand-off and palette focus", () => {
  beforeEach(() => {
    window.localStorage.clear();
    mockQuotes({
      SPY: quote("SPY", 0.5, 500),
      QQQ: quote("QQQ", -0.25, 420),
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    window.localStorage.clear();
    delete (window as { matchMedia?: unknown }).matchMedia;
  });

  it("double-click on a ticker item opens that symbol in DES", () => {
    render(<>{renderHomeWidget("ticker-strip")}</>);
    fireEvent.doubleClick(screen.getByTestId("ticker-SPY"));
    expect(openFunctionTarget).toHaveBeenCalledWith("DES", "SPY");
  });

  it("Enter on a focused ticker item also opens DES", () => {
    render(<>{renderHomeWidget("ticker-strip")}</>);
    const item = screen.getByTestId("ticker-QQQ");
    expect(item).toHaveAttribute("tabindex", "0");
    fireEvent.keyDown(item, { key: "Enter" });
    expect(openFunctionTarget).toHaveBeenCalledWith("DES", "QQQ");
  });

  it("scrolls a hidden copy of the list when motion is allowed", () => {
    stubReducedMotion(false);
    const { container } = render(<>{renderHomeWidget("ticker-strip")}</>);
    expect(screen.getByTestId("ticker-viewport")).toHaveAttribute("data-motion", "marquee");
    const copy = container.querySelector('ul[aria-hidden="true"]');
    expect(copy).not.toBeNull();
    expect(copy?.querySelectorAll("li")).toHaveLength(DEFAULT_TICKERS.length);
    // The copy is not an interactive duplicate: no test id, not focusable.
    expect(copy?.querySelector("[data-testid]")).toBeNull();
    expect(copy?.querySelector("li")).toHaveAttribute("tabindex", "-1");
  });

  it("under reduced motion shows the static list with no animated copy", () => {
    stubReducedMotion(true);
    const { container } = render(<>{renderHomeWidget("ticker-strip")}</>);
    expect(screen.getByTestId("ticker-viewport")).toHaveAttribute("data-motion", "static");
    expect(container.querySelector('ul[aria-hidden="true"]')).toBeNull();
    expect(screen.getByRole("list", { name: "Live quotes" })).toBeInTheDocument();
    expect(screen.getByTestId("ticker-SPY")).toBeInTheDocument();
  });

  it("a pending palette request focuses the ticker symbol input on mount", async () => {
    const { requestTickerEditorFocus } = await import("@/lib/ticker-focus");
    requestTickerEditorFocus();
    render(<>{renderHomeWidget("ticker-strip")}</>);
    expect(document.activeElement).toBe(document.getElementById("ticker-editor-input"));
  });
});
