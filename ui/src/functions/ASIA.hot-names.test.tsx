/**
 * ASIA hot ranking — names that came from the Tencent fallback are said so, and
 * names no feed could resolve are counted, never shown as an invented value.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockReturn: { current: unknown } = { current: null };

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => mockReturn.current,
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    BarChart: () => null,
    TimeSeriesChart: () => null,
    Treemap: () => null,
  };
});

import { ASIAPane } from "./ASIA";

function setHot(rows: Array<Record<string, unknown>>) {
  mockReturn.current = {
    state: "ok",
    data: {
      code: "ASIA",
      instrument: null,
      metadata: {},
      fetched_at: "2026-11-29T06:00:00+00:00",
      sources: [],
      warnings: [],
      elapsed_ms: 1,
      status: "ok",
      data: {
        status: "ok",
        view: "hot",
        as_of: "2026-11-29T06:00:00+00:00",
        source: "Eastmoney public endpoints (keyless); names may come from Tencent quotes",
        rows,
        warnings: [],
        next_actions: [],
      },
    },
    error: undefined,
    refetch: vi.fn(),
  };
}

beforeEach(() => {
  window.localStorage.clear();
  window.localStorage.setItem("asia.view", "hot");
});

afterEach(() => {
  cleanup();
  mockReturn.current = null;
});

describe("ASIA hot ranking names", () => {
  it("says how many names came from the Tencent fallback", () => {
    setHot([
      { rank: 1, symbol: "000158.SZ", name: "Changshan", name_source: "tencent" },
      { rank: 2, symbol: "600519.SS", name: "Moutai", name_source: "eastmoney" },
    ]);
    render(<ASIAPane code="ASIA" />);
    expect(screen.getByText(/1 of 2 names come from the Tencent quote feed/)).toBeTruthy();
    expect(screen.queryByText(/could not be resolved/)).toBeNull();
  });

  it("counts names no feed could resolve and shows a dash for them", () => {
    setHot([
      { rank: 1, symbol: "000158.SZ", name: null, name_source: null },
      { rank: 2, symbol: "600519.SS", name: "Moutai", name_source: "eastmoney" },
    ]);
    render(<ASIAPane code="ASIA" />);
    expect(
      screen.getByText(/1 of 2 names could not be resolved by either quote feed/),
    ).toBeTruthy();
    expect(screen.queryByText(/Tencent quote feed/)).toBeNull();
  });

  it("shows no name notice when every name came from the primary feed", () => {
    setHot([{ rank: 1, symbol: "600519.SS", name: "Moutai", name_source: "eastmoney" }]);
    render(<ASIAPane code="ASIA" />);
    expect(screen.queryByText(/Tencent quote feed/)).toBeNull();
    expect(screen.queryByText(/could not be resolved/)).toBeNull();
  });
});
