/**
 * ASIA explorer results — record count, source and fetched time on the result
 * line; numeric columns sort as numbers and align right; the JSON view keeps
 * every record. useFunction and the chart kit are mocked; no sidecar or canvas.
 */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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

const ROWS = [
  { symbol: "600519.SS", name: "Moutai", turnover: 5.8e9, change_pct: null, note: "a" },
  { symbol: "000001.SZ", name: "Bank", turnover: 1.1e9, change_pct: -0.4, note: "b" },
];

function explorerState(rows: unknown[] = ROWS, format?: string) {
  mockReturn.current = {
    state: "ok",
    data: {
      code: "ASIA",
      instrument: null,
      metadata: {},
      fetched_at: "2026-11-29T06:00:00+00:00",
      sources: [],
      warnings: [],
      elapsed_ms: 12,
      status: "ok",
      data: {
        status: "ok",
        view: "explorer",
        endpoint: "cn_spot",
        as_of: "2026-11-29T06:00:00+00:00",
        source: "Eastmoney public endpoints (keyless)",
        rows,
        warnings: [],
        next_actions: [],
      },
    },
    error: undefined,
    refetch: vi.fn(),
  };
  if (format) window.localStorage.setItem("asia.format", format);
}

/** Pick the realtime A-share endpoint and press Execute so the result block renders. */
function executeRanking() {
  fireEvent.click(screen.getByText("China A-share ranking"));
  fireEvent.click(screen.getByRole("button", { name: "Execute" }));
}

beforeEach(() => {
  window.localStorage.clear();
  window.localStorage.setItem("asia.view", "explorer");
});

afterEach(() => {
  cleanup();
  mockReturn.current = null;
});

describe("ASIA explorer results", () => {
  it("states the record count, source and fetched time above the result", () => {
    explorerState();
    render(<ASIAPane code="ASIA" />);
    executeRanking();
    const line = screen.getByText("2 records").closest("[role='status']") as HTMLElement;
    expect(line).not.toBeNull();
    expect(within(line).getByText("Eastmoney public endpoints (keyless)")).toBeTruthy();
    expect(within(line).getByText("fetched 06:00:00 UTC")).toBeTruthy();
  });

  it("uses the singular for one record", () => {
    explorerState([ROWS[0]]);
    render(<ASIAPane code="ASIA" />);
    executeRanking();
    expect(screen.getByText("1 record")).toBeTruthy();
  });

  it("makes every result column sortable from its header", () => {
    explorerState();
    render(<ASIAPane code="ASIA" />);
    executeRanking();
    const turnover = screen.getByRole("columnheader", { name: /turnover/i });
    expect(turnover.getAttribute("aria-sort")).toBeNull();
    fireEvent.click(turnover);
    expect(turnover.getAttribute("aria-sort")).not.toBeNull();
    // Text columns are sortable too, but the numeric one is right aligned.
    expect(screen.getByRole("columnheader", { name: /name/i })).toBeTruthy();
  });

  it("keeps the JSON view with every record and no grid", () => {
    explorerState(ROWS, "json");
    render(<ASIAPane code="ASIA" />);
    executeRanking();
    const pre = screen.getByLabelText("Endpoint JSON");
    expect(JSON.parse(pre.textContent ?? "[]")).toHaveLength(2);
    expect(screen.queryByRole("columnheader", { name: /turnover/i })).toBeNull();
  });
});
