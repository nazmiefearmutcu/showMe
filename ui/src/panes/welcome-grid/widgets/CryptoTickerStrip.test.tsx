import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";

vi.mock("@/lib/sidecar", () => ({
  loadSidecarAuthToken: vi.fn(async () => null),
  sidecarWsUrl: vi.fn(() => "ws://127.0.0.1:9999"),
}));

import { renderHomeWidget } from "./WidgetBodies";
import { buyShareLabel } from "./FeedTiles";

class FakeSocket {
  static instances: FakeSocket[] = [];
  url: string;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }
  close() {
    this.onclose?.();
  }
  emit(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

const realWebSocket = globalThis.WebSocket;
const latest = () => FakeSocket.instances[FakeSocket.instances.length - 1];

async function settle() {
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  FakeSocket.instances = [];
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeSocket;
});

afterEach(() => {
  cleanup();
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = realWebSocket;
  vi.useRealTimers();
});

describe("CryptoTickerStrip tile", () => {
  it("is registered as crypto-ticker and renders a body", () => {
    expect(renderHomeWidget("crypto-ticker")).not.toBeUndefined();
  });

  it("shows one stream pill per exchange and a gap for a pair without a tick", async () => {
    render(<>{renderHomeWidget("crypto-ticker")}</>);
    await settle();
    expect(FakeSocket.instances).toHaveLength(1);
    expect(latest().url).toContain("/ws/crypto-ticker?pairs=");
    expect(screen.getByTestId("crypto-pill-binance")).toHaveAttribute(
      "data-state",
      "connecting",
    );

    act(() => latest().onopen?.());
    expect(screen.getByTestId("crypto-pill-kraken")).toHaveAttribute(
      "data-state",
      "connecting",
    );

    // Only Binance BTCUSDT has a tick; the other rows must show a gap, not zero.
    act(() =>
      latest().emit({
        type: "ticks",
        ticks: [
          {
            venue: "binance",
            symbol: "BTCUSDT",
            last: 60000,
            change_pct_24h: 2.5,
            buy_flow: 3,
            sell_flow: 1,
            state: "live",
            ts_ms: Date.UTC(2026, 10, 28, 12, 0, 0),
          },
        ],
        venues: { binance: "live", kraken: "polled", hyperliquid: "reconnecting" },
      }),
    );

    expect(screen.getByTestId("crypto-pill-binance")).toHaveAttribute("data-state", "live");
    expect(screen.getByTestId("crypto-pill-kraken")).toHaveTextContent("Kraken: polled");
    expect(screen.getByTestId("crypto-pill-hyperliquid")).toHaveTextContent(
      "HyperLiquid: reconnecting",
    );

    const row = screen.getByTestId("crypto-row-binance:BTCUSDT");
    expect(row).toHaveTextContent("Binance BTCUSDT");
    expect(within(row).getByText("75% buy")).toBeInTheDocument();
    const kraken = screen.getByTestId("crypto-row-kraken:BTC/USD");
    expect(kraken.textContent).toContain("—");
    expect(kraken.textContent).not.toContain("0.00%");
    expect(
      screen.getByText(/Binance, Kraken and HyperLiquid public WebSockets/),
    ).toBeInTheDocument();
  });

  it("names the socket state when the stream drops", async () => {
    render(<>{renderHomeWidget("crypto-ticker")}</>);
    await settle();
    act(() => latest().onopen?.());
    act(() => latest().onclose?.());
    expect(screen.getByTestId("crypto-pill-binance")).toHaveAttribute(
      "data-state",
      "reconnecting",
    );
    expect(screen.getByTestId("crypto-pill-hyperliquid")).toHaveTextContent("reconnecting");
  });

  it("labels a held price stale once its venue stops refreshing", async () => {
    render(<>{renderHomeWidget("crypto-ticker")}</>);
    await settle();
    act(() => latest().onopen?.());
    const tick = (venue: string, symbol: string) => ({
      venue,
      symbol,
      last: 100,
      change_pct_24h: 1,
      buy_flow: null,
      sell_flow: null,
      state: "live",
      ts_ms: Date.UTC(2026, 10, 28, 12, 0, 0),
    });
    act(() =>
      latest().emit({
        type: "ticks",
        ticks: [tick("binance", "BTCUSDT"), tick("kraken", "BTC/USD")],
        venues: { binance: "live", kraken: "live" },
      }),
    );
    expect(screen.getByTestId("crypto-row-binance:BTCUSDT")).not.toHaveAttribute("data-stale");

    act(() => latest().emit({ type: "ticks", ticks: [], venues: { kraken: "degraded" } }));
    const kraken = screen.getByTestId("crypto-row-kraken:BTC/USD");
    expect(kraken).toHaveAttribute("data-stale", "true");
    expect(within(kraken).getByText("stale")).toBeInTheDocument();
    // The venue that is still live keeps its price unlabelled.
    expect(screen.getByTestId("crypto-row-binance:BTCUSDT")).not.toHaveAttribute("data-stale");
  });

  it("hides the buy share of a held price from a venue that stopped refreshing", async () => {
    render(<>{renderHomeWidget("crypto-ticker")}</>);
    await settle();
    act(() => latest().onopen?.());
    const flowTick = {
      venue: "binance",
      symbol: "BTCUSDT",
      last: 100,
      change_pct_24h: 1,
      buy_flow: 3,
      sell_flow: 1,
      state: "live",
      ts_ms: Date.UTC(2026, 10, 28, 12, 0, 0),
    };
    act(() =>
      latest().emit({ type: "ticks", ticks: [flowTick], venues: { binance: "live" } }),
    );
    const row = screen.getByTestId("crypto-row-binance:BTCUSDT");
    expect(within(row).getByText("75% buy")).toBeInTheDocument();
    act(() => latest().emit({ type: "ticks", ticks: [], venues: { binance: "reconnecting" } }));
    expect(screen.getByTestId("crypto-row-binance:BTCUSDT")).toHaveAttribute("data-stale", "true");
    expect(screen.queryByText("75% buy")).toBeNull();
  });

  it("does not label a row stale when no price is held yet", async () => {
    render(<>{renderHomeWidget("crypto-ticker")}</>);
    await settle();
    act(() => latest().onopen?.());
    act(() => latest().emit({ type: "ticks", ticks: [], venues: { kraken: "degraded" } }));
    expect(screen.getByTestId("crypto-row-kraken:BTC/USD")).not.toHaveAttribute("data-stale");
  });
});

describe("buyShareLabel", () => {
  it("is null when flow is not measured or has no volume", () => {
    expect(buyShareLabel(undefined)).toBeNull();
    expect(
      buyShareLabel({
        venue: "kraken",
        symbol: "BTC/USD",
        last: 1,
        changePct24h: null,
        buyFlow: null,
        sellFlow: null,
        state: "live",
        tsMs: null,
      }),
    ).toBeNull();
    expect(
      buyShareLabel({
        venue: "binance",
        symbol: "BTCUSDT",
        last: 1,
        changePct24h: null,
        buyFlow: 0,
        sellFlow: 0,
        state: "live",
        tsMs: null,
      }),
    ).toBeNull();
  });
});
