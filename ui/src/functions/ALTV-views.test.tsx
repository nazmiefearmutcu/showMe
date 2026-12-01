/**
 * ALTV result views: honesty rules for the income, contract and market analysers.
 *
 * Pins: a null renders as an em dash (never 0), each missing input is named, an unset
 * max supply is labelled rather than shown as zero, and a live panel names its source.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import {
  AnnuityView,
  BasisView,
  CoveredCallView,
  DigitalView,
  PreferredView,
  TipsView,
} from "./ALTV-views";

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    BarChart: () => null,
    TimeSeriesChart: () => null,
  };
});

afterEach(() => {
  cleanup();
});

describe("AnnuityView", () => {
  it("names unsupplied charges and draws their drag as a dash, not zero", () => {
    render(
      <AnnuityView
        source="your inputs (modelled)"
        asOf="2026-11-29T00:00:00+00:00"
        result={{
          annual_payout: 7200,
          payout_pct_of_premium: 0.072,
          irr: 0.031,
          breakeven_age: 78.5,
          fee_drag_pct: null,
          account_at_annuitisation: 121665.29,
          net_annual_rate: 0.04,
          real_first_payout: null,
          inflation_erosion_pct: null,
          missing_inputs: ["rider_charge_pct", "admin_fee_annual"],
          fee_items: [
            {
              name: "rider_charge_pct",
              annual_pct: null,
              drag_value: null,
              status: "not supplied",
            },
          ],
          rule: "rule text",
        }}
      />,
    );
    expect(screen.getByRole("status").textContent).toContain(
      "rider_charge_pct, admin_fee_annual",
    );
    expect(screen.getByText("$7,200")).toBeTruthy();
    expect(screen.getAllByText("—").length).toBeGreaterThan(0);
    expect(screen.getByText("not supplied")).toBeTruthy();
  });
});

describe("TipsView", () => {
  it("shows the FRED source, the as-of date and named gaps", () => {
    render(
      <TipsView
        source="FRED fredgraph.csv (keyless, live)"
        asOf="2026-11-29T00:00:00+00:00"
        result={{
          selected: {
            real_yield_pct: 0.0196,
            nominal_yield_pct: null,
            breakeven_inflation_pct: null,
            as_of: "2026-11-25",
          },
          rows: [
            {
              tenor_years: 10,
              real_yield_pct: 0.0196,
              nominal_yield_pct: null,
              breakeven_inflation_pct: null,
            },
          ],
          cpi_yoy: { value: 0.0246, as_of: "2026-11-01" },
          ibond: null,
          scenarios: [],
          missing_live: ["DGS10"],
          rule: "rule",
        }}
      />,
    );
    expect(screen.getAllByText("1.96%").length).toBeGreaterThan(0);
    expect(screen.getByRole("status").textContent).toContain("DGS10");
    expect(screen.getByText("enter the fixed rate and inflation")).toBeTruthy();
  });

  it("states what the I-bond needs when only one input is entered", () => {
    render(
      <TipsView
        source="FRED fredgraph.csv (keyless, live)"
        asOf={null}
        result={{
          selected: {},
          rows: [],
          cpi_yoy: {},
          ibond: {
            composite_pct: null,
            fixed_rate_pct: 0.009,
            semiannual_inflation_pct: null,
            missing: ["ibond_semiannual_inflation"],
          },
          scenarios: [],
          missing_live: [],
        }}
      />,
    );
    expect(screen.getByText("enter ibond_semiannual_inflation")).toBeTruthy();
  });
});

describe("CoveredCallView", () => {
  it("names the missing premium and the live note instead of drawing zeros", () => {
    render(
      <CoveredCallView
        source="listed option chain (live) or your inputs"
        asOf={null}
        result={{
          premium: null,
          missing_inputs: ["premium"],
          live_note: "no listed call at strike 102.5 for 2026-12-18",
        }}
      />,
    );
    expect(screen.getByRole("status").textContent).toContain(
      "no listed call at strike 102.5",
    );
    expect(screen.queryByText("$0.00")).toBeNull();
  });

  it("labels a live premium and shows the yield to two decimals", () => {
    render(
      <CoveredCallView
        source="listed option chain (live) or your inputs"
        asOf="2026-11-29T12:00:00+00:00"
        result={{
          premium: 2,
          premium_source: "live",
          as_of: "2026-11-29T12:00:00+00:00",
          premium_yield_pct: 0.02,
          annualised_yield_pct: 0.2433,
          breakeven: 98,
          called_away_return_pct: 0.07,
          called_away_annualised_pct: 0.8517,
          days_to_expiry: 30,
          scenarios: [],
          rule: "rule",
        }}
      />,
    );
    expect(screen.getByText("2.00%")).toBeTruthy();
    expect(screen.getByText("$98.00")).toBeTruthy();
    expect(screen.getByText(/premium from the listed call mid/)).toBeTruthy();
  });
});

describe("DigitalView", () => {
  it("labels an unset max supply instead of showing zero", () => {
    render(
      <DigitalView
        source="CoinGecko (keyless, live)"
        asOf="2026-11-29T00:00:00+00:00"
        result={{
          price_usd: 90000,
          market_cap_usd: 1.8e12,
          circulating_supply: 20000000,
          max_supply: null,
          max_supply_status: "unset",
          supply_change_1y_pct: 0.05,
          volume_to_market_cap_pct: 0.025,
        }}
      />,
    );
    expect(screen.getByText("unset")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("Max supply is unset");
    expect(screen.queryByText("0")).toBeNull();
  });
});

describe("BasisView", () => {
  it("draws an absent contract as not quoted and never interpolates it", () => {
    render(
      <BasisView
        source="Yahoo Finance (keyless, live)"
        asOf={null}
        result={{
          spot: { price: 72.4, symbol: "CL=F", as_of: "2026-11-27" },
          spot_to_front_basis_pct: -0.0055,
          contracts: [
            {
              contract_month: "2026-12",
              symbol: "CLZ26.NYM",
              price: 72,
              as_of: "2026-11-27",
            },
            { contract_month: "2027-01", symbol: "CLF27.NYM", price: null, as_of: null },
          ],
          spreads: [
            {
              from: "2026-12",
              to: "2027-01",
              basis_pct: null,
              annualised_pct: null,
              structure: null,
              status: "not available",
            },
          ],
          rule: "rule",
        }}
      />,
    );
    expect(screen.getByText("not quoted")).toBeTruthy();
    expect(screen.getByText("not available")).toBeTruthy();
    expect(screen.getByText("no adjacent pair priced")).toBeTruthy();
  });
});

describe("PreferredView", () => {
  it("names the inputs needed for dividend safety rather than rating it", () => {
    render(
      <PreferredView
        result={{
          current_yield_pct: 0.0625,
          yield_to_call_pct: null,
          call_flag: null,
          dividend_coverage_x: null,
          dividend_safety: null,
          missing_inputs: ["earnings_available_m", "preferred_dividends_m"],
          rule: "rule",
        }}
      />,
    );
    expect(screen.getByText("6.25%")).toBeTruthy();
    expect(screen.getByText("enter earnings and preferred dividends")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("earnings_available_m");
  });
});

describe("review fixes: units, provenance and as-of", () => {
  it("reads the covered-call expiry in days, not years", () => {
    render(
      <CoveredCallView
        source="listed option chain (live) or your inputs"
        asOf={null}
        result={{
          premium: 2,
          premium_source: "modeled",
          premium_yield_pct: 0.02,
          annualised_yield_pct: 0.2433,
          breakeven: 98,
          called_away_return_pct: 0.07,
          called_away_annualised_pct: 0.85,
          days_to_expiry: 30,
          missing_inputs: [],
          scenarios: [],
        }}
      />,
    );
    expect(screen.getByText("simple, over 30 days")).toBeTruthy();
    expect(screen.queryByText(/years/)).toBeNull();
  });

  it("names the preferred panel's source as the user's inputs", () => {
    render(
      <PreferredView
        result={{
          current_yield_pct: 0.0625,
          yield_to_call_pct: null,
          dividend_coverage_x: null,
          missing_inputs: ["earnings_available_m", "preferred_dividends_m"],
        }}
      />,
    );
    expect(screen.getByText(/Source: your inputs \(modelled\)/)).toBeTruthy();
  });

  it("shows the provider timestamp for the digital asset price, not the request time", () => {
    render(
      <DigitalView
        source="CoinGecko (keyless, live)"
        asOf="2026-11-29T12:00:00+00:00"
        result={{
          price_usd: 60000,
          market_cap_usd: 1.2e12,
          volume_24h_usd: 4e10,
          circulating_supply: 19.9e6,
          max_supply: 21e6,
          max_supply_status: "set",
          supply_remaining_to_max_pct: 0.05,
          as_of: "2026-11-29T11:45:00.000Z",
        }}
      />,
    );
    expect(
      screen.getByText("CoinGecko (keyless, live), as of 2026-11-29T11:45:00.000Z"),
    ).toBeTruthy();
  });
});
