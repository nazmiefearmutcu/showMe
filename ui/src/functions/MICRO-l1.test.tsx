/**
 * MICRO L1 (equity top-of-book) and the depth footer.
 *
 * Pins the honesty rules: an L1 quote never renders a ladder or invented
 * sizes, imbalance is a gap when sizes are missing, and the spread band is
 * clamped to its 0-20 bps scale.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import {
  MicroDepthFooter,
  MicroL1Card,
  imbalanceShares,
  spreadBandFraction,
} from "./MICRO-l1";
import { MICROPane } from "./MICRO";

describe("imbalanceShares", () => {
  it("returns shares and signed imbalance from bid and ask size", () => {
    const r = imbalanceShares(3, 1);
    expect(r).not.toBeNull();
    expect(r!.bidShare).toBeCloseTo(0.75);
    expect(r!.askShare).toBeCloseTo(0.25);
    expect(r!.imbalance).toBeCloseTo(0.5);
  });

  it("is a gap (null) when a side is missing or the book is empty, never zero", () => {
    expect(imbalanceShares(null, 2)).toBeNull();
    expect(imbalanceShares(undefined, undefined)).toBeNull();
    expect(imbalanceShares(0, 0)).toBeNull();
    expect(imbalanceShares(Number.NaN, 1)).toBeNull();
  });
});

describe("spreadBandFraction", () => {
  it("scales 0..20 bps onto 0..1 and clamps above the scale", () => {
    expect(spreadBandFraction(10)).toBeCloseTo(0.5);
    expect(spreadBandFraction(50)).toBe(1);
    expect(spreadBandFraction(0)).toBe(0);
  });

  it("returns null for unknown or negative spreads", () => {
    expect(spreadBandFraction(null)).toBeNull();
    expect(spreadBandFraction(-1)).toBeNull();
  });
});

describe("MicroL1Card", () => {
  afterEach(() => cleanup());

  it("labels the state L1 quote only, states the broker requirement, and shows source and as-of", () => {
    render(
      <MicroL1Card
        symbol="AAPL"
        bestBid={189.95}
        bestAsk={190.05}
        mid={190}
        spread={0.1}
        spreadBps={5.26}
        asOf="2026-11-29T10:00:00+00:00"
        source="yfinance"
      />,
    );
    expect(screen.getByText("L1 · quote only")).toBeTruthy();
    expect(screen.getByText(/Level 2 depth needs a broker feed/)).toBeTruthy();
    expect(
      screen.getByText(/Source: yfinance · as of 2026-11-29T10:00:00\+00:00/),
    ).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("never presents the retrieval time as the quote time", () => {
    render(
      <MicroL1Card
        symbol="AAPL"
        bestBid={189.95}
        bestAsk={190.05}
        mid={190}
        spread={0.1}
        spreadBps={5.26}
        asOf={null}
        retrievedAt="2026-11-29T10:00:00+00:00"
        source="stooq"
      />,
    );
    expect(screen.getByText(/as of — \(provider gave no quote time\)/)).toBeTruthy();
    expect(screen.getByText(/retrieved 2026-11-29T10:00:00\+00:00/)).toBeTruthy();
  });

  it("renders a dash for a missing value instead of zero", () => {
    render(
      <MicroL1Card
        symbol="AAPL"
        bestBid={null}
        bestAsk={null}
        mid={null}
        spread={null}
        spreadBps={null}
        asOf={null}
        source={null}
      />,
    );
    expect(screen.getAllByText("—").length).toBeGreaterThan(0);
    expect(screen.queryByText("0.00")).toBeNull();
  });
});

describe("MicroDepthFooter", () => {
  afterEach(() => cleanup());

  it("shows the spread band meter and the signed imbalance with bid and ask shares", () => {
    render(
      <MicroDepthFooter
        spreadBps={1.5}
        bestBid={60000}
        bestAsk={60001}
        bidQty={3}
        askQty={1}
      />,
    );
    const meter = screen.getByRole("meter", { name: /Spread on a 0 to 20 bps scale/ });
    expect(meter.getAttribute("aria-valuenow")).toBe("1.5");
    expect(screen.getByText("+0.500")).toBeTruthy();
    expect(screen.getByText(/bid 75.0% · ask 25.0%/)).toBeTruthy();
  });

  it("shows a dash for imbalance when the sizes are unknown", () => {
    render(
      <MicroDepthFooter
        spreadBps={null}
        bestBid={null}
        bestAsk={null}
        bidQty={null}
        askQty={null}
      />,
    );
    expect(screen.getByText("bid — · ask —")).toBeTruthy();
  });
});

const fn = {
  state: "ok" as "idle" | "loading" | "ok" | "error",
  data: undefined as unknown,
  error: null as Error | null,
};

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: fn.state,
    data: fn.data,
    error: fn.error,
    refetch: vi.fn(),
  }),
}));
vi.mock("@/lib/useVisibilityTick", () => ({ useVisibilityTick: () => 0 }));

describe("MICRO equity L1 wiring", () => {
  beforeEach(() => {
    localStorage.clear();
    fn.state = "ok";
    fn.error = null;
    fn.data = {
      data: {
        status: "ok",
        data_mode: "l1_quote_only",
        level_mode: "L1",
        as_of: "2026-11-29T10:00:00+00:00",
        symbol: "AAPL",
        best_bid: 189.95,
        best_ask: 190.05,
        mid: 190,
        spread: 0.1,
        spread_bps: 5.26,
        bids: [{ price: 189.95, size: null }],
        asks: [{ price: 190.05, size: null }],
        rows: [],
        depth_table: [],
        quote_source: "yfinance",
        methodology: "Top-of-book quote only.",
      },
      sources: ["yfinance"],
      warnings: [],
    };
  });
  afterEach(() => cleanup());

  it("renders the L1 card with the L1 pill and no ladder for an equity quote", () => {
    render(<MICROPane code="MICRO" symbol="AAPL" />);
    expect(screen.getByTestId("micro-l1-card")).toBeTruthy();
    expect(screen.getByText("L1 quote")).toBeTruthy();
    expect(screen.queryByText("Empty book")).toBeNull();
  });

  it("never shows the Binance imbalance panel for an equity quote, even on the Imbalance view", () => {
    render(<MICROPane code="MICRO" symbol="AAPL" />);
    const group = screen.getByRole("radiogroup", { name: "MICRO view" });
    fireEvent.click(within(group).getByRole("radio", { name: "Imbalance" }));
    expect(screen.getByTestId("micro-l1-card")).toBeTruthy();
    expect(screen.queryByTestId("micro-imbalance")).toBeNull();
    expect(screen.queryByText(/Binance spot L2/)).toBeNull();
  });
});
