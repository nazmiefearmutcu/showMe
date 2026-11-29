import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PREDICTION_ROWS,
  PredictionStripTile,
  formatChange24h,
  formatYesPct,
  yesRows,
  type PolyPayload,
} from "./PredictionTiles";

const useFunctionMock = vi.fn();

vi.mock("@/lib/useFunction", () => ({
  useFunction: (...args: unknown[]) => useFunctionMock(...args),
}));
vi.mock("../home-refresh", () => ({
  useHomeRefreshEpoch: () => 0,
}));

function okResult(payload: PolyPayload) {
  return {
    state: "ok",
    refetch: () => undefined,
    data: { data: payload, sources: [], metadata: {} },
  };
}

beforeEach(() => {
  useFunctionMock.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("yesRows", () => {
  it("keeps YES rows only, drops null prices, and never invents a zero", () => {
    const rows = yesRows({
      rows: [
        {
          market_id: "a",
          question: "Alpha?",
          outcome: "Yes",
          price: 0.61,
          change_24h: 0.03,
        },
        {
          market_id: "a",
          question: "Alpha?",
          outcome: "No",
          price: 0.39,
          change_24h: null,
        },
        { market_id: "b", question: "Beta?", outcome: "YES", price: null },
        { market_id: "c", question: "Gamma?", outcome: "Yes", price: 0.2 },
      ],
    });
    expect(rows.map((r) => r.marketId)).toEqual(["a", "c"]);
    expect(rows[0].yesPrice).toBe(0.61);
    expect(rows[1].change24h).toBeNull();
  });

  it("caps the number of rows", () => {
    const many = Array.from({ length: 10 }, (_, i) => ({
      market_id: `m${i}`,
      question: `Q${i}`,
      outcome: "Yes",
      price: 0.5,
    }));
    expect(yesRows({ rows: many })).toHaveLength(PREDICTION_ROWS);
  });

  it("only keeps http and https market links", () => {
    const [row] = yesRows({
      rows: [
        {
          market_id: "a",
          question: "A",
          outcome: "Yes",
          price: 0.4,
          url: "javascript:alert(1)",
        },
      ],
    });
    expect(row.url).toBeNull();
  });
});

describe("formatters", () => {
  it("formats probabilities as percentages", () => {
    expect(formatYesPct(0.614)).toBe("61.4%");
  });

  it("shows a dash for an unpublished 24h change and signed points otherwise", () => {
    expect(formatChange24h(null)).toBe("—");
    expect(formatChange24h(0.03)).toBe("+3.0 pt");
    expect(formatChange24h(-0.025)).toBe("−2.5 pt");
  });
});

describe("PredictionStripTile", () => {
  it("shows both venues with their own source and marks missing 24h as a dash", () => {
    useFunctionMock.mockImplementation(({ params }: { params: { exchange: string } }) => {
      if (params.exchange === "polymarket") {
        return okResult({
          as_of: "2026-11-29T10:00:00Z",
          rows: [
            {
              market_id: "fed",
              question: "Fed cut?",
              outcome: "Yes",
              price: 0.61,
              change_24h: 0.02,
            },
          ],
        });
      }
      return okResult({
        as_of: "2026-11-29T10:00:00Z",
        rows: [
          {
            market_id: "KX-1",
            question: "Kalshi Q?",
            outcome: "Yes",
            price: 0.42,
            change_24h: null,
          },
        ],
      });
    });
    render(<PredictionStripTile />);
    const poly = screen.getByRole("table", { name: "Polymarket YES prices" });
    expect(within(poly).getByText("61.0%")).toBeInTheDocument();
    expect(within(poly).getByText("+2.0 pt")).toBeInTheDocument();
    const kalshi = screen.getByRole("table", { name: "Kalshi YES prices" });
    expect(within(kalshi).getByText("42.0%")).toBeInTheDocument();
    expect(within(kalshi).getByText("—")).toBeInTheDocument();
    expect(screen.getByText(/Polymarket Gamma \(keyless\)/)).toBeInTheDocument();
    expect(screen.getByText(/Kalshi public markets \(keyless\)/)).toBeInTheDocument();
  });

  it("states the outage instead of showing odds", () => {
    useFunctionMock.mockReturnValue(
      okResult({ status: "provider_unavailable", reason: "timeout", rows: [] }),
    );
    render(<PredictionStripTile />);
    expect(screen.getAllByText(/data unavailable/).length).toBe(2);
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("requests each venue with a stable open-status query", () => {
    useFunctionMock.mockReturnValue({ state: "loading", refetch: () => undefined });
    render(<PredictionStripTile />);
    const exchanges = useFunctionMock.mock.calls.map(
      (c) => (c[0] as { params: { exchange: string; status: string } }).params,
    );
    expect(exchanges).toEqual([
      expect.objectContaining({ exchange: "polymarket", status: "open" }),
      expect.objectContaining({ exchange: "kalshi", status: "open" }),
    ]);
  });
});
