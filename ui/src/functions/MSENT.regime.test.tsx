/**
 * MSENT Awareness regime and positioning. Trimmed from the live MSENT sample.
 *  - the regime score, label and "9 of 9 components"
 *  - an unused component stays muted, with its reason and a "—" score
 *  - a regime that is not ok shows its reason and no numbers
 *  - an unavailable positioning section shows its reason and no table
 *  - the provider strip receives data.dataset_freshness
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

interface Envelope {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown } | null;
  error?: unknown;
}

const byCode: Record<string, Envelope> = {};

vi.mock("@/lib/useFunction", () => ({
  useFunction: (opts: { code: string }) => {
    const env = byCode[opts.code] ?? { state: "idle", data: null };
    return { ...env, refetch: vi.fn() };
  },
}));

vi.mock("@/lib/watchlist", () => ({
  loadWatchlist: async () => [],
  subscribeWatchlist: () => () => undefined,
}));

const strip = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
vi.mock("./awareness/ProviderHealthStrip", () => ({
  ProviderHealthStrip: (props: Record<string, unknown>) => {
    strip.calls.push(props);
    return null;
  },
}));

import { MSENTPane } from "./MSENT";

const NOW = "2026-11-29T01:59:59Z";

const DATASET_FRESHNESS = [
  {
    dataset: "sentiment.market",
    status: "fresh",
    status_reported: "fresh",
    reason: null,
    description: "fear & greed, VIX term structure, put/call, macro risk",
    newest_at: "2026-11-29T00:00:00+00:00",
    age_minutes: 120,
    fresh_within_minutes: 2880,
    providers: [],
  },
];

function marketRegime() {
  return {
    status: "ok",
    reason: null,
    market: {
      score: 20.5,
      label: "fear",
      components_used: 9,
      components_total: 9,
      method: "mean of sign-aligned 1-year percentiles of fresh components",
      components: [
        {
          key: "cnn_fng",
          label: "CNN Fear & Greed",
          indicator: "cnn_fear_greed",
          provider: "sent.cnn_fng",
          direction: 1,
          value: 24.885714,
          as_of: "2026-11-27T23:59:59+00:00",
          percentile_1y: 14.6,
          z_252: -1.1,
          score: 14.6,
          used: true,
          reason: null,
        },
        {
          key: "vix_term",
          label: "VIX / VIX3M (term structure)",
          indicator: "vix",
          provider: "sent.cboe_vix",
          direction: -1,
          value: 0.99958,
          as_of: "2026-11-27T21:15:00+00:00",
          percentile_1y: 92.2,
          z_252: 2.3,
          score: 7.8,
          used: true,
          reason: null,
        },
        {
          key: "pc_oi",
          label: "BTC options put/call OI (Deribit)",
          indicator: "deriv.pc_oi:BTC.deribit",
          provider: "sent.crypto_derivs",
          direction: -1,
          value: 0.811382,
          as_of: "2026-11-29T01:00:00+00:00",
          percentile_1y: null,
          z_252: null,
          score: null,
          used: false,
          reason: "not enough history for a percentile (< 20 observations)",
        },
      ],
    },
    crypto: {
      BTC: { score: 37.5, label: "fear", components_used: 5, components_total: 6, components: [] },
      ETH: { score: 41, label: "neutral", components_used: 5, components_total: 6, components: [] },
    },
    notes: [],
    providers: [],
    generated_at: NOW,
  };
}

function positioning(overrides: Record<string, unknown> = {}) {
  return {
    status: "ok",
    reason: null,
    sections: {
      cot: {
        label: "CFTC commitments of traders",
        available: false,
        reason: "No CFTC rows for this window",
        rows: [],
      },
      put_call: {
        label: "CBOE put/call ratio",
        available: true,
        reason: null,
        rows: [
          {
            id: "equity",
            value: 0.58,
            as_of: "2026-11-27T21:15:00+00:00",
            meta: {},
            provider: "cboe",
          },
        ],
      },
      short_volume: {
        label: "FINRA short volume",
        available: true,
        reason: null,
        rows: [
          {
            symbol: "AAPL",
            ratio: 0.4875,
            mean_20d: 0.5081,
            z: null,
            as_of: "2026-11-27T21:00:00+00:00",
            provider: "sent.finra_shvol",
          },
        ],
      },
      crypto_derivatives: {
        label: "crypto derivatives volatility",
        available: true,
        reason: null,
        rows: [],
      },
    },
    notes: [],
    providers: [],
    generated_at: NOW,
    ...overrides,
  };
}

function okMsent(overrides: Record<string, unknown> = {}) {
  return {
    status: "ok",
    cnn: null,
    crypto: null,
    vix: null,
    social: { stocks: [], crypto: [] },
    regime: marketRegime(),
    positioning: positioning(),
    sources: ["awareness:sentiment"],
    dataset_freshness: DATASET_FRESHNESS,
    meta: { providers: [], feed_health: {}, generated_at: NOW },
    ...overrides,
  };
}

beforeEach(() => {
  for (const key of Object.keys(byCode)) delete byCode[key];
  byCode.MSENT = { state: "ok", data: { data: okMsent() } };
  byCode.SOSC = { state: "idle", data: null };
  strip.calls.length = 0;
});

afterEach(() => {
  cleanup();
});

describe("MSENT Awareness regime", () => {
  it("shows the market score, label and the components used of total", () => {
    render(<MSENTPane code="MSENT" />);
    expect(screen.getByTestId("msent-regime-score").textContent).toBe("20.5 · fear");
    expect(screen.getByTestId("msent-regime-count").textContent).toBe("9 of 9 components");
    expect(screen.getByText(/mean of sign-aligned/)).toBeTruthy();
  });

  it("shows the BTC and ETH sub-scores", () => {
    render(<MSENTPane code="MSENT" />);
    expect(screen.getByTestId("msent-regime-btc").textContent).toContain("37.5 · fear");
    expect(screen.getByTestId("msent-regime-eth").textContent).toContain("41.0 · neutral");
  });

  it("keeps an unused component visible, muted, with its reason and a dash score", () => {
    const { container } = render(<MSENTPane code="MSENT" />);
    const row = container.querySelector('tr[data-used="false"]') as HTMLElement | null;
    expect(row).not.toBeNull();
    expect(row!.className).toContain("aw-regime__row--unused");
    expect(row!.textContent).toContain("not enough history for a percentile");
    const cells = row!.querySelectorAll("td");
    // Columns: Indicator, Value, 1y percentile, z (252d), Score, As of.
    expect(cells[4].textContent).toBe("—");
    expect(cells[2].textContent).toBe("—");
    expect(cells[3].textContent).toBe("—");
  });

  it("maps the direction literally to a higher-value hint", () => {
    const { container } = render(<MSENTPane code="MSENT" />);
    const hints = Array.from(container.querySelectorAll(".aw-regime__dir")).map(
      (n) => n.textContent,
    );
    expect(hints).toContain("higher = greed");
    expect(hints).toContain("higher = fear");
  });

  it("shows the reason instead of any numbers when the regime is not ok", () => {
    byCode.MSENT = {
      state: "ok",
      data: {
        data: okMsent({
          regime: { status: "unavailable", reason: "sentiment.market dataset stale" },
        }),
      },
    };
    render(<MSENTPane code="MSENT" />);
    expect(screen.getByText("sentiment.market dataset stale")).toBeTruthy();
    expect(screen.queryByTestId("msent-regime-score")).toBeNull();
    expect(screen.queryByTestId("msent-regime-count")).toBeNull();
  });
});

describe("MSENT positioning", () => {
  it("shows an unavailable section's reason and draws no table for it", () => {
    render(<MSENTPane code="MSENT" />);
    const reason = screen.getByText("No CFTC rows for this window");
    const block = reason.closest(".aw-pos__section") as HTMLElement;
    expect(block.querySelector("table")).toBeNull();
    expect(block.textContent).toContain("CFTC commitments of traders");
  });

  it("renders an available section as a table from its row keys", () => {
    const { container } = render(<MSENTPane code="MSENT" />);
    const headers = Array.from(container.querySelectorAll(".aw-pos__table thead th")).map(
      (th) => th.textContent,
    );
    expect(headers).toContain("symbol");
    expect(headers).toContain("ratio");
    expect(screen.getByText("AAPL")).toBeTruthy();
    expect(screen.getByText("0.4875")).toBeTruthy();
  });

  it("passes data.dataset_freshness to the provider strip", () => {
    render(<MSENTPane code="MSENT" />);
    const last = strip.calls[strip.calls.length - 1];
    expect(last.datasets).toEqual(DATASET_FRESHNESS);
  });
});
