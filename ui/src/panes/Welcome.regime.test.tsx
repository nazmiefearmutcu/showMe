/**
 * Welcome market mood: the Awareness regime line under the CNN reading.
 *  - an ok regime shows "Awareness regime 20.5 · fear", "9/9 components", BTC/ETH labels and source;
 *  - a regime that is not ok shows its reason in muted text, with no regime figures;
 *  - no regime key renders nothing new.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MarketMoodReading, Welcome } from "./Welcome";
import { useAppStore } from "@/lib/store";
import { useSentimentStore, type MarketGauge } from "@/lib/sentiment-store";

// Welcome's own useFunction calls would reach the sidecar in jsdom; stub them.
vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({ state: "idle", data: null, error: null, refetch: () => {} }),
}));

function gaugeWith(regime: MarketGauge["regime"]): MarketGauge {
  return {
    score: 22.4,
    rating: "Extreme Fear",
    as_of: "2026-11-29T01:50:00Z",
    previous_close: 24.6,
    source: "CNN Fear & Greed via Awareness",
    stale: false,
    providerStatus: null,
    cryptoScore: null,
    cryptoRating: null,
    regime,
  };
}

describe("Welcome market mood: Awareness regime line", () => {
  it("shows the regime score, label, component count, crypto labels and source when ok", () => {
    render(
      <MarketMoodReading
        gauge={gaugeWith({
          ok: true,
          score: 20.5,
          label: "fear",
          components_used: 9,
          components_total: 9,
          crypto: {
            BTC: { score: 37.5, label: "fear" },
            ETH: { score: 41, label: "neutral" },
          },
          source: "Awareness regime",
          generated_at: "2026-11-29T01:59:59Z",
          notes: [],
        })}
        refreshError={null}
      />,
    );
    expect(screen.getByTestId("sentiment-regime-score").textContent).toBe("20.5 · fear");
    expect(screen.getByTestId("sentiment-regime-components").textContent).toBe(
      "9/9 components",
    );
    expect(screen.getByTestId("sentiment-regime-crypto").textContent).toBe(
      "BTC fear · ETH neutral",
    );
    expect(screen.getByTestId("sentiment-regime").textContent).toContain("Awareness regime");
    // The CNN reading stays alongside the regime.
    expect(screen.getByTestId("sentiment-score").textContent).toBe("22");
    expect(screen.queryByTestId("sentiment-regime-reason")).toBeNull();
  });

  it("shows the backend reason in muted text when the regime is not ok", () => {
    render(
      <MarketMoodReading
        gauge={gaugeWith({ ok: false, reason: "dataset sentiment.market is stale" })}
        refreshError={null}
      />,
    );
    const reason = screen.getByTestId("sentiment-regime-reason");
    expect(reason.textContent).toContain("dataset sentiment.market is stale");
    expect(reason.className).toContain("aw-mood__reason");
    expect(screen.queryByTestId("sentiment-regime-score")).toBeNull();
    expect(screen.getByTestId("sentiment-score").textContent).toBe("22");
  });

  it("renders nothing new when the regime key is absent", () => {
    render(<MarketMoodReading gauge={gaugeWith(null)} refreshError={null} />);
    expect(screen.queryByTestId("sentiment-regime")).toBeNull();
    expect(screen.queryByTestId("sentiment-regime-reason")).toBeNull();
    expect(screen.getByTestId("sentiment-score").textContent).toBe("22");
  });
});

describe("Welcome market mood: regime of a refused gauge", () => {
  beforeEach(() => {
    cleanup();
    localStorage.clear();
    // "booting" keeps the auto-refresh effect idle so the store is driven by the test.
    useAppStore.setState({
      sidecarStatus: "booting",
      sidecarPort: null,
      engineRoot: null,
      functionIndex: [],
    });
    useSentimentStore.setState({
      gauge: null,
      unavailableReason: null,
      unavailableRegime: null,
      loading: false,
      error: null,
      lastUpdated: null,
      _inflight: null,
    });
  });

  it("shows the regime's own reason next to the backend reason when the gauge is refused", () => {
    useSentimentStore.setState({
      unavailableReason: "awareness-markets is not running",
      unavailableRegime: { ok: false, reason: "dataset sentiment.market is stale" },
    });
    render(<Welcome />);
    expect(screen.getByTestId("sentiment-reason").textContent).toBe(
      "awareness-markets is not running",
    );
    expect(screen.getByTestId("sentiment-regime-reason").textContent).toContain(
      "dataset sentiment.market is stale",
    );
    expect(screen.queryByTestId("sentiment-score")).toBeNull();
  });

  it("says the regime is unavailable without inventing a cause when it has no reason", () => {
    useSentimentStore.setState({
      unavailableReason: "awareness-markets is not running",
      unavailableRegime: { ok: false, reason: null },
    });
    render(<Welcome />);
    expect(screen.getByTestId("sentiment-regime-reason").textContent).toBe(
      "Awareness regime unavailable",
    );
  });

  it("shows no regime line when a refused gauge carries no regime", () => {
    useSentimentStore.setState({
      unavailableReason: "awareness-markets is not running",
      unavailableRegime: null,
    });
    render(<Welcome />);
    expect(screen.queryByTestId("sentiment-regime-reason")).toBeNull();
    expect(screen.queryByTestId("sentiment-regime")).toBeNull();
  });
});
