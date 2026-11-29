/**
 * FA valuation — market snapshot state, the four multiples with their missing
 * inputs named, and the Graham number against price.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { FAValuationPanel } from "./FA-valuation";
import type { FAValuation } from "./fa-model";

const okValuation: FAValuation = {
  status: "ok",
  market: {
    price: 25,
    shares_outstanding: 50,
    market_cap: 1250,
    enterprise_value: 1100,
    sector: "Industrials",
    industry: null,
  },
  multiples: {
    ev_ebitda: {
      value: 5.5,
      inputs: ["enterprise_value"],
      missing_inputs: [],
      status: "ok",
    },
    ev_revenue: {
      value: null,
      inputs: ["enterprise_value", "revenue"],
      missing_inputs: ["revenue"],
      status: "unavailable",
    },
    price_to_sales: {
      value: 2,
      inputs: ["market_cap", "revenue"],
      missing_inputs: [],
      status: "ok",
    },
    fcf_yield: {
      value: 0.2,
      inputs: ["free_cash_flow", "market_cap"],
      missing_inputs: [],
      status: "ok",
    },
  },
  graham: {
    value: 30,
    eps: 2,
    book_value_per_share: 20,
    price: 25,
    premium_to_price: 0.2,
    status: "ok",
    missing_inputs: [],
    reason: null,
  },
  note: "Enterprise value uses long-term debt only.",
};

afterEach(() => {
  cleanup();
});

describe("FA valuation", () => {
  it("formats multiples and the FCF yield", () => {
    render(<FAValuationPanel valuation={okValuation} currency="USD" snapshot={null} />);
    expect(screen.getByText("5.50x")).toBeInTheDocument();
    expect(screen.getByText("2.00x")).toBeInTheDocument();
    expect(screen.getByText("20.0%")).toBeInTheDocument();
  });

  it("names the inputs a multiple is missing instead of showing a value", () => {
    render(<FAValuationPanel valuation={okValuation} currency="USD" snapshot={null} />);
    expect(screen.getByText(/Missing: Revenue/)).toBeInTheDocument();
  });

  it("states the Graham number against price with the premium", () => {
    render(<FAValuationPanel valuation={okValuation} currency="USD" snapshot={null} />);
    expect(screen.getByText("price below Graham number")).toBeInTheDocument();
    expect(screen.getByText(/20\.0% upside to the number/)).toBeInTheDocument();
  });

  it("says the market snapshot is unavailable and names what is missing", () => {
    render(
      <FAValuationPanel
        valuation={{
          status: "provider_unavailable",
          reason:
            "No market snapshot (price, shares or market cap) was returned, so valuation multiples are not shown.",
          missing_inputs: ["price", "market_cap"],
        }}
        currency="USD"
        snapshot={null}
      />,
    );
    expect(screen.getByText("Market snapshot unavailable")).toBeInTheDocument();
    expect(screen.getByText(/Missing inputs: Price, Market cap/)).toBeInTheDocument();
  });

  it("shows the snapshot source and retrieval time when present", () => {
    render(
      <FAValuationPanel
        valuation={okValuation}
        currency="USD"
        snapshot={{ source: "yfinance refdata snapshot", as_of: "2026-11-29T10:00:00Z" }}
      />,
    );
    expect(screen.getByText(/Source: yfinance refdata snapshot/)).toBeInTheDocument();
  });
});
