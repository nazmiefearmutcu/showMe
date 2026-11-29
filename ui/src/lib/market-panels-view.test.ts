import { describe, expect, it } from "vitest";
import type { QuoteView, TransportState } from "./market-data";
import {
  formatSnapshotAge,
  panelView,
  parseSymbolList,
  summarizeTransport,
} from "./market-panels-view";
import { normalizeBoardSymbol } from "./market-panels";

function quote(symbol: string, over: Partial<QuoteView> = {}): QuoteView {
  return {
    symbol,
    snapshot: null,
    lastTick: null,
    price: null,
    changePct: null,
    source: null,
    sourceKind: "none",
    fetchedAt: null,
    freshnessMs: null,
    stale: false,
    loading: false,
    refreshing: false,
    error: null,
    transportState: "idle",
    lastTickAt: null,
    refetch: () => undefined,
    ...over,
  };
}

const NOW = 1_700_000_000_000;

describe("summarizeTransport", () => {
  it("reports live only when every symbol is live, partly live otherwise", () => {
    expect(summarizeTransport(["live", "live"])).toBe("live");
    expect(summarizeTransport(["live", "offline"])).toBe("partial");
  });

  it("names stale, offline, connecting and empty states without inventing a live one", () => {
    expect(summarizeTransport([])).toBe("empty");
    expect(summarizeTransport(["offline", "error"])).toBe("offline");
    expect(summarizeTransport(["stale", "idle"])).toBe("stale");
    expect(summarizeTransport(["reconnecting"])).toBe("stale");
    expect(summarizeTransport(["connecting", "idle"])).toBe("connecting");
    expect(summarizeTransport(["idle"] as TransportState[])).toBe("idle");
  });

  it("never hides a failed symbol behind idle or connecting neighbours", () => {
    expect(summarizeTransport(["offline", "idle"])).toBe("offline");
    expect(summarizeTransport(["error", "connecting"])).toBe("offline");
    expect(summarizeTransport(["offline", "stale"])).toBe("offline");
  });
});

describe("panelView", () => {
  it("keeps a missing price as null and never as zero", () => {
    const view = panelView(
      { symbols: ["AAPL", "MSFT"] },
      {
        AAPL: quote("AAPL", {
          price: 0,
          changePct: 0,
          source: "yahoo_chart",
          fetchedAt: NOW - 1000,
        }),
      },
      {},
      NOW,
    );
    expect(view.rows[0].price).toBe(0);
    expect(view.rows[1].price).toBeNull();
    expect(view.rows[1].changePct).toBeNull();
    expect(view.pricedCount).toBe(1);
  });

  it("uses the oldest priced snapshot as the panel's last-good age", () => {
    const view = panelView(
      { symbols: ["AAPL", "MSFT", "NVDA"] },
      {
        AAPL: quote("AAPL", { price: 190, fetchedAt: NOW - 5_000, source: "yahoo_chart" }),
        MSFT: quote("MSFT", {
          price: 410,
          fetchedAt: NOW - 120_000,
          source: "yahoo_chart",
        }),
        NVDA: quote("NVDA", { price: null, fetchedAt: NOW - 1_000_000 }),
      },
      { AAPL: "Apple" },
      NOW,
    );
    expect(view.snapshotAgeMs).toBe(120_000);
    expect(view.sources).toEqual(["yahoo_chart"]);
    expect(view.rows[0].name).toBe("Apple");
    expect(view.rows[2].name).toBe("NVDA");
  });

  it("has no snapshot age and no source until a symbol is priced", () => {
    const view = panelView({ symbols: ["AAPL"] }, {}, {}, NOW);
    expect(view.snapshotAgeMs).toBeNull();
    expect(view.sources).toEqual([]);
    expect(view.transport).toBe("idle");
  });

  it("carries each row's transport state", () => {
    const view = panelView(
      { symbols: ["AAPL", "MSFT"] },
      {
        AAPL: quote("AAPL", { transportState: "live", price: 1 }),
        MSFT: quote("MSFT", { transportState: "offline" }),
      },
      {},
      NOW,
    );
    expect(view.rows.map((r) => r.transport)).toEqual(["live", "offline"]);
    expect(view.transport).toBe("partial");
  });
});

describe("formatSnapshotAge", () => {
  it("formats gaps and ages in short words", () => {
    expect(formatSnapshotAge(null)).toBe("no quote yet");
    expect(formatSnapshotAge(1_000)).toBe("just now");
    expect(formatSnapshotAge(42_000)).toBe("42 s");
    expect(formatSnapshotAge(5 * 60_000)).toBe("5 min");
    expect(formatSnapshotAge(3 * 3_600_000)).toBe("3 h");
  });
});

describe("parseSymbolList", () => {
  it("splits on commas and spaces, keeps valid tickers and reports the rejected tokens", () => {
    const parsed = parseSymbolList("aapl, msft  bad!! ^GSPC aapl", normalizeBoardSymbol);
    expect(parsed.symbols).toEqual(["AAPL", "MSFT", "^GSPC"]);
    expect(parsed.rejected).toEqual(["bad!!"]);
  });
});
