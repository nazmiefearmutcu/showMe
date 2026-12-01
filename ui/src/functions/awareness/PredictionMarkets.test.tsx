import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PredictionMarketsPanel,
  historySeries,
  PMHL_REFRESH_MS,
  type PmhlMarket,
} from "./PredictionMarkets";

const useFunctionMock = vi.fn();

vi.mock("@/lib/useFunction", () => ({
  useFunction: (...args: unknown[]) => useFunctionMock(...args),
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    TimeSeriesChart: (props: { series: { points: unknown[] }[] }) => (
      <div data-testid="pmkt-history">points:{props.series[0].points.length}</div>
    ),
  };
});

function market(extra: Partial<PmhlMarket> = {}): PmhlMarket {
  return {
    source: "polymarket",
    market_id: "m1",
    question: "Will the Fed cut rates in March?",
    url: "https://polymarket.com/event/fed-cut",
    yes_probability: 0.62,
    volume: 120000,
    liquidity: 5000,
    end_date: "2099-01-01T00:00:00Z",
    currency: "USD (real money)",
    matched_terms: ["fed", "rates"],
    headline_index: 0,
    history: {
      points: [
        { t: "2026-11-28T10:00:00+00:00", p: 0.5 },
        { t: "2026-11-28T11:00:00+00:00", p: 0.62 },
      ],
      fetched_at: "2026-11-29T09:00:00+00:00",
      source_label: "Polymarket price history (CLOB)",
      reason: null,
    },
    ...extra,
  };
}

function ready(data: unknown, state = "ok") {
  useFunctionMock.mockReturnValue({
    state,
    data: {
      code: "PMHL",
      data,
      metadata: {},
      sources: [],
      warnings: [],
      fetched_at: "",
      elapsed_ms: null,
    },
    refetch: () => undefined,
  });
}

beforeEach(() => {
  useFunctionMock.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("PredictionMarketsPanel", () => {
  it("does not call the function and says so when no headline is on screen", () => {
    useFunctionMock.mockReturnValue({ state: "idle", refetch: () => undefined });
    render(<PredictionMarketsPanel headlines={[]} />);
    expect(screen.getByText(/none are shown yet/)).toBeInTheDocument();
    expect(useFunctionMock).toHaveBeenCalledWith(
      expect.objectContaining({ code: "PMHL", enabled: false }),
    );
  });

  it("sends the headlines and refreshes on its own cadence, with no manual control", () => {
    ready({
      status: "empty",
      markets: [],
      sources: [],
      label: "x",
      as_of: "2026-11-29T09:00:00+00:00",
    });
    render(<PredictionMarketsPanel headlines={["Fed signals cut"]} />);
    expect(useFunctionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "PMHL",
        params: { headlines: ["Fed signals cut"] },
        enabled: true,
        autoRefreshMs: PMHL_REFRESH_MS,
      }),
    );
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
  });

  it("labels odds as market-implied and names each source with its money type", () => {
    ready({
      status: "ok",
      label: "Market-implied odds, not a forecast of record.",
      as_of: "2026-11-29T09:00:00+00:00",
      markets: [
        market(),
        market({
          source: "manifold",
          market_id: "m2",
          question: "Fed hikes again?",
          yes_probability: 0.1,
          currency: "M$ (play money)",
          history: undefined,
        }),
      ],
      sources: [
        { id: "polymarket", status: "ok", count: 40, reason: null },
        { id: "manifold", status: "error", count: null, reason: "timeout" },
      ],
    });
    render(<PredictionMarketsPanel headlines={["Fed signals rate cut in March"]} />);
    expect(screen.getByText(/market-implied odds, not a forecast/)).toBeInTheDocument();
    expect(screen.getByText("Polymarket · real money")).toBeInTheDocument();
    expect(screen.getByText("Manifold · play money")).toBeInTheDocument();
    expect(screen.getByText("Yes 62.0%")).toBeInTheDocument();
    expect(screen.getByText(/Manifold unavailable \(timeout\)/)).toBeInTheDocument();
    expect(screen.getByText(/Polymarket 40 open/)).toBeInTheDocument();
  });

  it("plots the selected market's history, and states why a market has none", () => {
    ready({
      status: "ok",
      label: "x",
      as_of: "2026-11-29T09:00:00+00:00",
      markets: [
        market(),
        market({
          market_id: "m3",
          question: "Fed no history?",
          history: {
            points: [],
            fetched_at: null,
            reason: "no history returned for this market yet",
          },
        }),
      ],
      sources: [{ id: "polymarket", status: "ok", count: 2, reason: null }],
    });
    render(<PredictionMarketsPanel headlines={["Fed rate cut"]} />);
    expect(screen.getByTestId("pmkt-history")).toHaveTextContent("points:2");
    fireEvent.click(screen.getByRole("button", { name: /Fed no history/ }));
    expect(screen.queryByTestId("pmkt-history")).toBeNull();
    expect(screen.getByText(/no history returned for this market yet/)).toBeInTheDocument();
  });

  it("says when neither source answered, with the reason", () => {
    ready({
      status: "provider_unavailable",
      reason:
        "Neither Polymarket nor Manifold answered: polymarket: down; manifold: also down",
      markets: [],
      sources: [],
      label: "x",
      as_of: "2026-11-29T09:00:00+00:00",
    });
    render(<PredictionMarketsPanel headlines={["Fed"]} />);
    expect(screen.getByRole("note")).toHaveTextContent("Neither market source answered");
    expect(screen.getByRole("note")).toHaveTextContent("polymarket: down");
  });

  it("says when no open market shares two words with the headlines", () => {
    ready({
      status: "empty",
      markets: [],
      sources: [{ id: "polymarket", status: "ok", count: 5, reason: null }],
      label: "x",
      as_of: "",
    });
    render(<PredictionMarketsPanel headlines={["Quiet day"]} />);
    expect(screen.getByText(/shares at least two distinctive words/)).toBeInTheDocument();
  });

  it("names the headline the backend matched each market to, not a list index guess", () => {
    ready({
      status: "ok",
      markets: [market({ headline: "Fed signals rate cut in March", headline_index: 0 })],
      sources: [{ id: "polymarket", status: "ok", count: 1, reason: null }],
      label: "x",
      as_of: "2026-11-29T09:00:00+00:00",
    });
    render(<PredictionMarketsPanel headlines={["Unrelated headline about oil"]} />);
    expect(screen.getByText(/Fed signals rate cut in March/)).toBeInTheDocument();
    expect(screen.queryByText(/Unrelated headline/)).not.toBeInTheDocument();
  });

  it("shows a loading line while the link-up runs", () => {
    useFunctionMock.mockReturnValue({ state: "loading", refetch: () => undefined });
    render(<PredictionMarketsPanel headlines={["Fed"]} />);
    expect(screen.getByText(/Linking prediction markets/)).toBeInTheDocument();
  });
});

describe("historySeries", () => {
  it("keeps the order and turns non-finite values into gaps, never zeros", () => {
    const series = historySeries(
      market({
        history: {
          points: [
            { t: "2026-11-28T10:00:00+00:00", p: 0.4 },
            { t: "2026-11-28T11:00:00+00:00", p: Number.NaN },
          ],
          fetched_at: null,
          reason: null,
        },
      }),
    );
    expect(series.points.map((p) => p.v)).toEqual([0.4, null]);
    expect(series.points[0].t).toBe(Date.parse("2026-11-28T10:00:00+00:00"));
  });
});
