import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
const response = { current: {} as Record<string, unknown> };
const request = { current: {} as Record<string, unknown> };
const chart = { current: {} as { series?: { points: { time: number; y: number }[] }; fitAll?: boolean; boundHistory?: boolean } };
vi.mock("@/lib/useFunction", () => ({ useFunction: (args: Record<string, unknown>) => { request.current = args; return response.current; } }));
vi.mock("@/panes/function_stub/charts", () => ({ SeriesChart: (props: typeof chart.current) => { chart.current = props; return <div role="img" aria-label="History chart" />; } }));
import { MarketMapHistory } from "./MarketMapHistory";
import { normalizeMapRows } from "./market-map-model";
const row = normalizeMapRows([{ id: "figure-heloc", symbol: "FIGR_HELOC", name: "Figure Heloc", country: "CRYPTO", source: "coingecko" }])[0];
function history(overrides: Record<string, unknown> = {}) {
  response.current = { state: "ok", refetch: vi.fn(), data: { data: { status: "ok", coin_id: "figure-heloc", days: 30, points: [{ time: 1794564000, value: 1.04 }, { time: 1794571200, value: 1.02 }], ...overrides } } };
}
afterEach(cleanup);

describe("CoinGecko market-map chart", () => {
  it("preserves figure-heloc exact identity and requests actual price history", () => {
    history(); render(<MarketMapHistory row={row} onClose={vi.fn()} />);
    expect(request.current).toMatchObject({ code: "MAP", params: { view: "history", coin_id: "figure-heloc", days: 30 } });
    expect(screen.getByRole("dialog", { name: "FIGR_HELOC price chart" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "History chart" })).toBeTruthy();
    expect(chart.current.series?.points).toMatchObject([{ time: 1794564000, y: 1.04 }, { time: 1794571200, y: 1.02 }]);
    expect(chart.current).toMatchObject({ fitAll: true, boundHistory: true });
    expect(screen.getByRole("link", { name: "View source" })).toHaveAttribute("href", "https://www.coingecko.com/en/coins/figure-heloc");
    fireEvent.click(screen.getByRole("button", { name: "7D" }));
    expect(request.current.params).toMatchObject({ coin_id: "figure-heloc", days: 7 });
    fireEvent.click(screen.getByRole("button", { name: "5Y" }));
    expect(request.current.params).toMatchObject({ coin_id: "figure-heloc", days: 1825 });
    fireEvent.click(screen.getByRole("button", { name: "Max" }));
    expect(request.current.params).toMatchObject({ coin_id: "figure-heloc", days: "max" });
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
  });
  it("refuses another asset's history under the selected symbol", () => {
    history({ coin_id: "figure", points: [{ time: 1794564000, value: 500 }, { time: 1794571200, value: 600 }] });
    render(<MarketMapHistory row={row} onClose={vi.fn()} />);
    expect(screen.queryByRole("img", { name: "History chart" })).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("did not match the selected asset");
  });
  it("shows honest missing-history feedback without manual refresh and supports Escape", () => {
    history({ status: "provider_unavailable", points: [], reason: "CoinGecko price history could not be retrieved." });
    const close = vi.fn(); render(<MarketMapHistory row={row} onClose={close} />);
    expect(screen.getByRole("status")).toHaveTextContent("could not be retrieved");
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
  });
  it("deduplicates observations and drops invalid samples without fabricating bars", () => {
    history({ points: [{ time: 3, value: 1.03 }, { time: 2, value: -1 }, { time: 1, value: 1.01 }, { time: 3, value: 1.04 }, { time: NaN, value: 10 }] });
    render(<MarketMapHistory row={row} onClose={vi.fn()} />);
    expect(chart.current.series?.points).toMatchObject([{ time: 1, y: 1.01 }, { time: 3, y: 1.04 }]);
  });
  it("keeps the mounted chart visible during automatic updates", () => {
    history();
    const { rerender } = render(<MarketMapHistory row={row} onClose={vi.fn()} />);
    response.current = { ...response.current, state: "loading" };
    rerender(<MarketMapHistory row={row} onClose={vi.fn()} />);
    expect(screen.getByRole("img", { name: "History chart" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
  });
  it("labels delivered source and actual limited coverage", () => {
    history({ source: "yahoo_chart", source_url: "https://finance.yahoo.com/quote/BTC-USD/history/", coverage_note: "Daily USD closes and latest reported quote." });
    render(<MarketMapHistory row={row} onClose={vi.fn()} />);
    expect(screen.getByText(/Source: Yahoo Finance/)).toBeTruthy();
    expect(screen.getByText("Daily USD closes and latest reported quote.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "View source" })).toHaveAttribute("href", "https://finance.yahoo.com/quote/BTC-USD/history/");
  });
});
