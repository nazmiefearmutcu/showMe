/**
 * MAP "CN boards" view: China industry boards from the ASIA board ranking, sized by
 * the provider's member count, with the board snapshot source and time in the footer.
 * Clicking a board opens its stocks below the map. The MAP handler is not asked for
 * this view. Network and useFunction are mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";

const mapReturn: { current: unknown } = { current: null };
const boardReturn: { current: unknown } = { current: null };
const drillReturn: { current: unknown } = { current: null };
const calls: { current: Record<string, { enabled?: boolean; params?: unknown }[]> } = {
  current: {},
};

vi.mock("./useMarketMapLive", () => ({
  useMarketMapLive: (rows: unknown[]) => ({ rows, feed: { enabled: false } }),
}));
vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { code: string; enabled?: boolean; params?: unknown }) => {
    (calls.current[args.code] ??= []).push({ enabled: args.enabled, params: args.params });
    if (args.code !== "ASIA") return mapReturn.current;
    const board = (args.params as { board?: string } | undefined)?.board;
    if (board) return args.enabled ? drillReturn.current : { state: "idle", data: undefined, error: undefined };
    return boardReturn.current;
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
    { board_code: "BK0475", name: "Banks", change_pct: 1.25, up_count: 30, down_count: 10, constituents: 42 },
    { board_code: "BK0477", name: "Liquor", change_pct: -0.8, up_count: 4, down_count: 16, constituents: 20 },
    { board_code: "BK0999", name: "Quiet", change_pct: null, up_count: null, down_count: null, constituents: null },
  ],
  warnings: [],
};

const DRILL_PAYLOAD = {
  status: "ok",
  view: "boards",
  as_of: "2026-11-29T06:00:00+00:00",
  source: "Eastmoney public endpoints (keyless)",
  board: "BK0475",
  rows: [
    { symbol: "600036.SS", name: "China Merchants Bank", last: 36.1, change_pct: 0.7, turnover: 1.2e9 },
    { symbol: "601166.SS", name: "Industrial Bank", last: 21.5, change_pct: -0.3, turnover: 4.0e8 },
  ],
  warnings: [],
};

function asiaReturn(payload: Record<string, unknown>) {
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

function boardsReturn(payload: Record<string, unknown> = BOARD_PAYLOAD) {
  return asiaReturn(payload);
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
  drillReturn.current = asiaReturn(DRILL_PAYLOAD);
});

afterEach(() => {
  cleanup();
});

function rankingCall() {
  const list = calls.current.ASIA ?? [];
  return [...list].reverse().find((call) => !("board" in ((call.params ?? {}) as object)));
}

function lastCall(code: string) {
  const list = calls.current[code] ?? [];
  return list[list.length - 1];
}

describe("MarketHeatmap - CN boards view", () => {
  it("asks ASIA for the board ranking with member counts and not MAP once the CN boards view is chosen", () => {
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "CN boards" }));
    expect(rankingCall()?.enabled).toBe(true);
    expect(rankingCall()?.params).toMatchObject({
      view: "boards",
      board_kind: "industry",
      with_totals: true,
    });
    expect(lastCall("MAP")?.enabled).toBe(false);
  });

  it("names the board snapshot source and time in the footer", () => {
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "CN boards" }));
    expect(screen.getAllByText("Eastmoney public endpoints (keyless)").length).toBeGreaterThan(0);
    expect(screen.getByText(/Board snapshot .*06:00 UTC/)).toBeTruthy();
  });

  it("lists each board with its member count and shows a dash for a board without a count", () => {
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "CN boards" }));
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    const table = screen.getByRole("table", { name: "Market map rows" });
    expect(within(table).getAllByText("Banks").length).toBeGreaterThan(0);
    expect(within(table).getAllByText("Liquor").length).toBeGreaterThan(0);
    expect(within(table).getAllByText("—").length).toBeGreaterThan(0);
    expect(within(table).queryByText("+0.00%")).toBeNull();
  });

  it("sizes by the member count when the feed supplies counts and offers the equal size", () => {
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "CN boards" }));
    expect(screen.getByRole("option", { name: "Stocks in board" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Equal tiles" })).toBeTruthy();
    expect(screen.getByText(/Tile area = stocks in the board/)).toBeTruthy();
  });

  it("falls back to equal tiles and says so when no board carries a member count", () => {
    boardReturn.current = boardsReturn({
      ...BOARD_PAYLOAD,
      rows: BOARD_PAYLOAD.rows.map((row) => ({ ...row, constituents: null })),
    });
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "CN boards" }));
    expect(screen.queryByRole("option", { name: "Stocks in board" })).toBeNull();
    expect(screen.getByText(/Equal tile areas/)).toBeTruthy();
  });

  it("offers a board type switch that re-asks ASIA for concept boards", () => {
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "CN boards" }));
    fireEvent.change(screen.getByLabelText("Board type"), { target: { value: "concept" } });
    expect(rankingCall()?.params).toMatchObject({ board_kind: "concept" });
  });

  it("opens a board's stocks when its row is picked and lists them with their source", () => {
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "CN boards" }));
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    const table = screen.getByRole("table", { name: "Market map rows" });
    fireEvent.click(within(table).getAllByRole("button", { name: "Banks" })[0]);
    expect(lastCall("ASIA")?.params).toMatchObject({ view: "boards", board: "BK0475" });
    expect(lastCall("ASIA")?.enabled).toBe(true);
    const drill = screen.getByRole("region", { name: "Banks constituents" });
    expect(within(drill).getByRole("table", { name: "Board constituents" })).toBeTruthy();
    expect(within(drill).getByText("China Merchants Bank")).toBeTruthy();
    expect(within(drill).getByText(/Eastmoney public endpoints/)).toBeTruthy();
  });

  it("returns to the full board list from an open board", () => {
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "CN boards" }));
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    const table = screen.getByRole("table", { name: "Market map rows" });
    fireEvent.click(within(table).getAllByRole("button", { name: "Banks" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "All boards" }));
    expect(screen.queryByRole("region", { name: "Banks constituents" })).toBeNull();
  });

  it("opens a board's stocks when its map tile is clicked, not only its table row", () => {
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "CN boards" }));
    fireEvent.click(screen.getByRole("button", { name: /^Banks \(/ }));
    expect(lastCall("ASIA")?.params).toMatchObject({ view: "boards", board: "BK0475" });
    expect(screen.getByRole("region", { name: "Banks constituents" })).toBeTruthy();
  });

  it("says why a board has no stocks when the provider returns none", () => {
    drillReturn.current = asiaReturn({
      status: "provider_unavailable",
      rows: [],
      warnings: ["push2.eastmoney.com is unreachable (ConnectError)"],
      source: null,
      as_of: null,
    });
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "CN boards" }));
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    const table = screen.getByRole("table", { name: "Market map rows" });
    fireEvent.click(within(table).getAllByRole("button", { name: "Banks" })[0]);
    expect(screen.getAllByText(/is unreachable/).length).toBeGreaterThan(0);
  });

  it("names an upstream outage instead of an empty map", () => {
    boardReturn.current = asiaReturn({
      status: "provider_unavailable",
      rows: [],
      warnings: ["push2.eastmoney.com is unreachable (ConnectError)"],
      source: null,
      as_of: null,
    });
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "CN boards" }));
    expect(screen.getAllByText(/is unreachable/).length).toBeGreaterThan(0);
  });

  it("names the best and worst board and the leaders by board name, never a dash or the country code", () => {
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "CN boards" }));
    const best = screen.getByText("Best").parentElement as HTMLElement;
    expect(within(best).getByText("Banks")).toBeTruthy();
    const worst = screen.getByText("Worst").parentElement as HTMLElement;
    expect(within(worst).getByText("Liquor")).toBeTruthy();
    const leaders = screen.getByText("Leaders").parentElement as HTMLElement;
    expect(within(leaders).getByText("Banks")).toBeTruthy();
    expect(within(leaders).queryByText("CN")).toBeNull();
  });

  it("counts boards and their changes in the coverage line rather than instruments or prices", () => {
    render(<MarketHeatmapPane code="MAP" />);
    fireEvent.click(screen.getByRole("button", { name: "CN boards" }));
    expect(screen.getByText(/with a change/)).toBeTruthy();
    expect(screen.queryByText(/prices available/)).toBeNull();
    expect(screen.queryByText(/instruments/)).toBeNull();
  });
});
