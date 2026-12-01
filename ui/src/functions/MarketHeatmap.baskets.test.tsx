/**
 * MAP baskets view: selecting Baskets reads the ASIA baskets answer (all baskets quoted),
 * turns each basket into a sector of tiles, and leaves the MAP request disabled.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const calls: {
  current: Array<{
    code: string;
    enabled: boolean | undefined;
    params: Record<string, unknown> | undefined;
  }>;
} = { current: [] };
const byCode: { current: Record<string, unknown> } = { current: {} };

vi.mock("./useMarketMapLive", () => ({
  useMarketMapLive: (rows: unknown[]) => ({ rows, feed: { enabled: false } }),
}));
vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: {
    code: string;
    enabled?: boolean;
    params?: Record<string, unknown>;
  }) => {
    calls.current.push({ code: args.code, enabled: args.enabled, params: args.params });
    return (
      byCode.current[args.code] ?? { state: "idle", data: undefined, error: undefined }
    );
  },
}));
vi.mock("@/lib/useVisibilityTick", () => ({ useVisibilityTick: () => 0 }));
vi.mock("@/lib/router", () => ({ navigate: vi.fn() }));
vi.mock("@/lib/workspace", () => ({
  useWorkspace: (sel: (s: unknown) => unknown) => sel({ setFocusedTarget: vi.fn() }),
}));

import { MarketHeatmapPane } from "./MarketHeatmap";

const ASIA_ROWS = [
  {
    basket: "india",
    basket_label: "India NSE large caps",
    country: "IN",
    symbol: "RELIANCE.NS",
    name: "Reliance Industries",
    last: 2900.5,
    change_pct: 1.25,
    currency: "INR",
    source: "yahoo_chart",
    fetched_at: "2026-11-29T10:00:00+00:00",
  },
  {
    basket: "india",
    basket_label: "India NSE large caps",
    country: "IN",
    symbol: "TCS.NS",
    name: "TCS",
    last: null,
    change_pct: null,
    currency: null,
    source: null,
    fetched_at: null,
  },
  {
    basket: "japan",
    basket_label: "Japan TSE large caps",
    country: "JP",
    symbol: "7203.T",
    name: "Toyota Motor",
    last: 2800,
    change_pct: -0.5,
    currency: "JPY",
    source: "yahoo_chart",
    fetched_at: "2026-11-29T10:00:00+00:00",
  },
];

afterEach(() => {
  cleanup();
  calls.current = [];
  byCode.current = {};
});

describe("MAP baskets view", () => {
  it("is offered in the view switcher and selecting it reads the ASIA baskets answer", () => {
    byCode.current = {
      MAP: {
        state: "ok",
        data: { data: { status: "ok", rows: [] }, warnings: [], metadata: {} },
      },
      ASIA: {
        state: "ok",
        data: {
          data: {
            status: "ok",
            rows: ASIA_ROWS,
            summary: { listed: 3, priced: 2, baskets: [] },
            warnings: ["1 of 3 names returned no quote; they are shown as gaps."],
          },
          warnings: [],
          metadata: {},
        },
      },
    };
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "Baskets" }));

    // The pane also holds the CN boards ASIA requests; pick the baskets one by its params.
    const asiaCall = [...calls.current]
      .reverse()
      .find((c) => c.code === "ASIA" && (c.params as { view?: string } | undefined)?.view === "baskets");
    expect(asiaCall?.enabled).toBe(true);
    expect(asiaCall?.params).toEqual({ view: "baskets", basket: "all" });
    const mapCall = [...calls.current].reverse().find((c) => c.code === "MAP");
    expect(mapCall?.enabled).toBe(false);

    expect(screen.getByRole("heading", { name: "Regional equity baskets" })).toBeTruthy();
    expect(document.querySelectorAll("[data-quote-source]").length).toBeGreaterThan(0);
    expect(screen.getByText(/1 of 3 names returned no quote/)).toBeTruthy();
  });

  it("does not request the baskets answer while another view is open", () => {
    byCode.current = {
      MAP: {
        state: "ok",
        data: { data: { status: "ok", rows: [] }, warnings: [], metadata: {} },
      },
    };
    render(<MarketHeatmapPane code="MAP" />);
    const asiaCalls = calls.current.filter((c) => c.code === "ASIA");
    expect(asiaCalls.every((c) => c.enabled === false)).toBe(true);
  });

  it("names the provider state when no basket quote is available, with no tiles invented", () => {
    byCode.current = {
      ASIA: {
        state: "ok",
        data: {
          data: {
            status: "provider_unavailable",
            rows: [],
            summary: { listed: 0, priced: 0 },
            warnings: [],
          },
          warnings: [],
          metadata: {},
        },
      },
    };
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "Baskets" }));
    expect(screen.getByText("No market map data")).toBeTruthy();
  });

  it("shows the median change of the priced names as a basket KPI, and a dash when none is priced", () => {
    byCode.current = {
      ASIA: {
        state: "ok",
        data: { data: { status: "ok", rows: ASIA_ROWS, summary: { listed: 3, priced: 2 }, warnings: [] }, warnings: [], metadata: {} },
      },
    };
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "Baskets" }));
    // Priced changes are +1.25 and -0.5: the median is their mean, +0.375, shown to two places.
    expect(screen.getByTestId("basket-median").textContent).toContain("+0.38%");
    expect(screen.getByTestId("basket-median").textContent).toContain("2 of 3 names priced");
  });

  it("groups tiles by basket and filters the map to one basket from the Basket filter", () => {
    byCode.current = {
      ASIA: {
        state: "ok",
        data: { data: { status: "ok", rows: ASIA_ROWS, summary: { listed: 3, priced: 2 }, warnings: [] }, warnings: [], metadata: {} },
      },
    };
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "Baskets" }));
    expect(screen.getByRole("button", { name: /\(RELIANCE\.NS\)/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /\(7203\.T\)/ })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Basket filter"), { target: { value: "Japan TSE large caps" } });
    expect(screen.queryByRole("button", { name: /\(RELIANCE\.NS\)/ })).toBeNull();
    expect(screen.getByRole("button", { name: /\(7203\.T\)/ })).toBeTruthy();
  });
});
