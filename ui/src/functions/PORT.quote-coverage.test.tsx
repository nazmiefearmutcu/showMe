import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { QuoteCoverageNote, quoteCoverageFrom } from "./PORT.quote-coverage";

const namedPayload = {
  data: {
    named_portfolio: { id: "p1", name: "Reasons", base_ccy: "USD" },
    cash_note: "Named portfolios do not track cash; cash totals are not shown.",
    quote_coverage: {
      holdings: 3,
      priced: 1,
      unpriced: 2,
      source: "yfinance daily quotes",
      as_of: "2026-11-30T00:00:00+00:00",
    },
    positions: [
      { symbol: "AAPL", market_value: 300, quote_reason: null },
      {
        symbol: "US10Y",
        market_value: null,
        quote_reason: "the provider returned no usable price for US10Y (bond)",
      },
      {
        symbol: "NOQ",
        market_value: null,
        quote_reason: "the provider could not quote NOQ (ValueError)",
      },
    ],
  },
};

describe("quoteCoverageFrom", () => {
  it("returns nothing for the default broker book", () => {
    expect(quoteCoverageFrom({ data: { positions: [] } })).toEqual({
      coverage: null,
      unpriced: [],
      cashNote: null,
    });
  });

  it("lists only unpriced holdings with their reasons", () => {
    const info = quoteCoverageFrom(namedPayload);
    expect(info.coverage).toEqual({
      holdings: 3,
      priced: 1,
      unpriced: 2,
      source: "yfinance daily quotes",
      as_of: "2026-11-30T00:00:00+00:00",
    });
    expect(info.unpriced.map((u) => u.symbol)).toEqual(["US10Y", "NOQ"]);
    expect(info.unpriced[0].reason).toContain("bond");
  });

  it("derives the unpriced count when the backend omits it", () => {
    const info = quoteCoverageFrom({
      data: {
        named_portfolio: {},
        quote_coverage: { holdings: 4, priced: 1 },
        positions: [],
      },
    });
    expect(info.coverage?.unpriced).toBe(3);
    expect(info.coverage?.source).toBeNull();
  });

  it("tolerates a null payload", () => {
    expect(quoteCoverageFrom(null).coverage).toBeNull();
  });
});

describe("QuoteCoverageNote", () => {
  it("renders nothing for the default book", () => {
    const { container } = render(<QuoteCoverageNote data={{ data: { positions: [] } }} />);
    expect(container.firstChild).toBeNull();
  });

  it("states coverage, source, as-of and each unpriced reason", () => {
    render(<QuoteCoverageNote data={namedPayload} />);
    expect(screen.getByText(/Priced 1 of 3 holdings/)).toBeTruthy();
    expect(screen.getByText(/yfinance daily quotes/)).toBeTruthy();
    expect(screen.getAllByText(/US10Y/).length).toBeGreaterThan(0);
    expect(screen.getByText(/the provider could not quote NOQ/)).toBeTruthy();
    expect(screen.getByText(/Named portfolios do not track cash/)).toBeTruthy();
  });
});
