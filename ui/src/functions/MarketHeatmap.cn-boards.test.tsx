/**
 * MAP "CN boards" view: China industry boards from the ASIA board ranking, sized by
 * moving stocks, with the board snapshot source and time in the footer. The MAP
 * handler is not asked for this view. Network and useFunction are mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";

const mapReturn: { current: unknown } = { current: null };
const boardReturn: { current: unknown } = { current: null };
const calls: { current: Record<string, { enabled?: boolean; params?: unknown }> } = {
  current: {},
};

vi.mock("./useMarketMapLive", () => ({
  useMarketMapLive: (rows: unknown[]) => ({ rows, feed: { enabled: false } }),
}));
vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { code: string; enabled?: boolean; params?: unknown }) => {
    calls.current[args.code] = { enabled: args.enabled, params: args.params };
    return args.code === "ASIA" ? boardReturn.current : mapReturn.current;
  },
}));
vi.mock("@/lib/useVisibilityTick", () => ({ useVisibilityTick: () => 0 }));
vi.mock("@/lib/router", () => ({ navigate: vi.fn() }));
vi.mock("@/lib/workspace", () => ({
  useWorkspace: (sel: (s: unknown) => unknown) => sel({ setFocusedTarget: vi.fn() }),
}));

import { MarketHeatmapPane } from "./MarketHeatmap";

const BOARD_PAYLOAD = {
  status: "ok",
  view: "boards",
  as_of: "2026-11-29T06:00:00+00:00",
  source: "Eastmoney public endpoints (keyless)",
  rows: [
    { board_code: "BK0475", name: "Banks", change_pct: 1.25, up_count: 30, down_count: 10 },
    { board_code: "BK0477", name: "Liquor", change_pct: -0.8, up_count: 4, down_count: 16 },
    {
      board_code: "BK0999",
      name: "Quiet",
      change_pct: null,
      up_count: null,
      down_count: null,
    },
  ],
  warnings: [],
};

function boardsReturn(payload: Record<string, unknown> = BOARD_PAYLOAD) {
  return {
    state: "ok",
    data: {
      code: "ASIA",
      data: payload,
      sources: [payload.source],
      warnings: [],
      metadata: {},
      elapsed_ms: 5,
    },
    error: undefined,
    refetch: vi.fn(),
  };
}

beforeEach(() => {
  calls.current = {};
  mapReturn.current = {
    state: "idle",
    data: undefined,
    error: undefined,
    refetch: vi.fn(),
  };
  boardReturn.current = boardsReturn();
});

afterEach(() => {
  cleanup();
});

describe("MarketHeatmap — CN boards view", () => {
  it("asks ASIA for the board ranking and not MAP once the CN boards view is chosen", () => {
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "CN boards" }));
    expect(calls.current.ASIA?.enabled).toBe(true);
    expect(calls.current.ASIA?.params).toMatchObject({
      view: "boards",
      board_kind: "industry",
    });
    expect(calls.current.MAP?.enabled).toBe(false);
  });

  it("names the board snapshot source and time in the footer", () => {
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "CN boards" }));
    expect(
      screen.getAllByText("Eastmoney public endpoints (keyless)").length,
    ).toBeGreaterThan(0);
    expect(screen.getByText(/Board snapshot .*06:00 UTC/)).toBeTruthy();
  });

  it("lists each board as a tile sized by moving stocks and leaves a board without counts unsized", () => {
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "CN boards" }));
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    const table = screen.getByRole("table", { name: "Market map rows" });
    expect(within(table).getAllByText("Banks").length).toBeGreaterThan(0);
    expect(within(table).getAllByText("Liquor").length).toBeGreaterThan(0);
    // The board without a change or count shows a dash rather than a zero.
    expect(within(table).getAllByText("—").length).toBeGreaterThan(0);
    expect(within(table).queryByText("+0.00%")).toBeNull();
  });

  it("offers the moving-stocks size and a board type switch", () => {
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "CN boards" }));
    expect(screen.getByRole("option", { name: "Moving stocks" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Board type"), { target: { value: "concept" } });
    expect(calls.current.ASIA?.params).toMatchObject({ board_kind: "concept" });
  });

  it("names an upstream outage instead of an empty map", () => {
    boardReturn.current = {
      state: "ok",
      data: {
        code: "ASIA",
        data: {
          status: "provider_unavailable",
          rows: [],
          warnings: ["push2.eastmoney.com is unreachable (ConnectError)"],
          source: null,
          as_of: null,
        },
        sources: [],
        warnings: [],
        metadata: {},
      },
      error: undefined,
      refetch: vi.fn(),
    };
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "CN boards" }));
    expect(screen.getAllByText(/is unreachable/).length).toBeGreaterThan(0);
  });
});
