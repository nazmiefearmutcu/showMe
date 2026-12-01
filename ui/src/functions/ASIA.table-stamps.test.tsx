/**
 * ASIA — each table states its own source and fetch time (holders, financials
 * and the hot ranking), not only the footer.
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

const STAMP = "Eastmoney public endpoints (keyless) · as of 06:00:00 UTC";

function setPayload(data: Record<string, unknown>) {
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
        as_of: "2026-11-29T06:00:00+00:00",
        source: "Eastmoney public endpoints (keyless)",
        rows: [],
        warnings: [],
        next_actions: [],
        ...data,
      },
    },
    error: undefined,
    refetch: vi.fn(),
  };
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  mockReturn.current = null;
});

describe("ASIA table stamps", () => {
  it("states source and as-of above the holders and the financials tables", () => {
    window.localStorage.setItem("asia.view", "company");
    setPayload({
      view: "company",
      symbol: "600519.SS",
      blocks: {
        holders: {
          status: "ok",
          rows: [{ rank: 1, holder: "Holder A", shares: 1e9 }],
          message: null,
        },
        financials: {
          status: "ok",
          rows: [{ report_date: "2026-09-30", revenue: 1e10 }],
          message: null,
        },
      },
    });
    render(<ASIAPane code="ASIA" />);
    expect(screen.getAllByText(STAMP)).toHaveLength(2);
  });

  it("states source and as-of above the hot ranking", () => {
    window.localStorage.setItem("asia.view", "hot");
    setPayload({
      view: "hot",
      rows: [{ rank: 1, symbol: "600519.SS", name: "Moutai" }],
    });
    render(<ASIAPane code="ASIA" />);
    expect(screen.getByText(STAMP)).toBeTruthy();
  });
});
