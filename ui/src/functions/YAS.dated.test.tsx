/**
 * YAS pane — dated analytics: settlement and maturity dates, day-count
 * convention, a typed yield, the clean/dirty/accrued/next-coupon ribbon and the
 * price-yield chart. Only complete, valid dates and a single price-or-yield are
 * ever sent to the sidecar.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const seen = vi.hoisted(() => ({
  params: [] as Array<Record<string, unknown>>,
  data: undefined as unknown,
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params: Record<string, unknown> }) => {
    seen.params.push(args.params);
    return { state: "ok", data: seen.data, error: null, refetch: vi.fn() };
  },
}));

import { YASPane } from "./YAS";

function last(): Record<string, unknown> {
  return seen.params[seen.params.length - 1];
}

const curve = [
  { shock_bps: -100, ytm_pct: 5.5, price: 96.1 },
  { shock_bps: 0, ytm_pct: 4.5, price: 99.5 },
  { shock_bps: 100, ytm_pct: 5.5, price: 92.9 },
];

const priceYield = Array.from({ length: 25 }, (_, i) => ({
  shift_bps: (i - 12) * 25,
  ytm_pct: 3.5 + i * 0.125,
  clean_price: 110 - i * 1.2,
  dirty_price: 110.4 - i * 1.2,
}));

function setDatedPayload() {
  seen.data = {
    data: {
      status: "ok",
      rows: [
        { metric: "yield_to_maturity", value: 0.045 },
        { metric: "macaulay_duration", value: 3.9 },
        { metric: "modified_duration", value: 3.8 },
        { metric: "convexity", value: 18.2 },
      ],
      curve,
      price_yield_curve: priceYield,
      summary: {
        bond: "US10Y",
        price: 99.5,
        clean_price: 99.5,
        dirty_price: 100.2,
        accrued_interest: 0.7,
        accrued_days: 121,
        days_to_next_coupon: 82,
        next_coupon_date: "2026-06-15",
        last_coupon_date: "2025-12-15",
        day_count: "act/act",
        settlement_date: "2026-04-15",
        maturity_date: "2030-06-15",
        price_mode: "price_to_yield",
        ytm: 0.045,
        ytm_pct: 4.5,
        coupon_pct: 5,
        maturity_years: 4.2,
        frequency: 2,
        benchmark_pct: 4.1,
        benchmark_label: "UST10Y · FRED DGS10",
        spread_vs_benchmark: 0.004,
        spread_bps: 40,
      },
    },
    sources: ["yield_spread_model"],
    elapsed_ms: 5,
  };
}

beforeEach(() => {
  localStorage.clear();
  seen.params.length = 0;
  seen.data = undefined;
});
afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("YAS pane — dated inputs", () => {
  it("sends the settlement, maturity date and day count once both dates are valid", () => {
    render(<YASPane code="YAS" symbol="US10Y" />);
    fireEvent.change(screen.getByLabelText("Settlement date"), {
      target: { value: "2026-04-15" },
    });
    fireEvent.change(screen.getByLabelText("Maturity date"), {
      target: { value: "2030-06-15" },
    });
    expect(last().settlement).toBe("2026-04-15");
    expect(last().maturity_date).toBe("2030-06-15");
    expect(last().day_count).toBe("act/act");
  });

  it("never sends a half-typed date", () => {
    render(<YASPane code="YAS" symbol="US10Y" />);
    fireEvent.change(screen.getByLabelText("Maturity date"), {
      target: { value: "2030-06-1" },
    });
    expect(last().maturity_date).toBeUndefined();
    expect(last().day_count).toBeUndefined();
  });

  it("switches the day-count convention and persists it", () => {
    render(<YASPane code="YAS" symbol="US10Y" />);
    fireEvent.change(screen.getByLabelText("Maturity date"), {
      target: { value: "2030-06-15" },
    });
    fireEvent.click(screen.getByText("30/360"));
    expect(last().day_count).toBe("30/360");
    expect(localStorage.getItem("showme.yas.daycount")).toBe("30/360");
  });

  it("sends a typed yield as a decimal when no price is typed, and drops it once a price is typed", () => {
    render(<YASPane code="YAS" symbol="US10Y" />);
    fireEvent.change(screen.getByLabelText("YTM percent"), { target: { value: "5.25" } });
    expect(last().ytm).toBeCloseTo(0.0525, 9);
    expect(last().assume_decimal).toBe(true);
    fireEvent.change(screen.getByLabelText("Price (per 100 face)"), {
      target: { value: "99" },
    });
    expect(last().ytm).toBeUndefined();
    expect(last().price).toBe(99);
  });
});

describe("YAS pane — dated results", () => {
  it("shows the clean price, dirty price, accrued interest and next coupon date", () => {
    setDatedPayload();
    render(<YASPane code="YAS" symbol="US10Y" />);
    expect(screen.getByLabelText("YAS price ribbon")).toBeInTheDocument();
    // 99.500 is also the par row of the shock ladder, so the ribbon value is one of two.
    expect(screen.getAllByText("99.500").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("100.200")).toBeInTheDocument();
    expect(screen.getByText("0.7000")).toBeInTheDocument();
    expect(screen.getByText("2026-06-15")).toBeInTheDocument();
    expect(screen.getByText("in 82 days")).toBeInTheDocument();
  });

  it("renders the price-vs-yield chart from the viz kit", () => {
    setDatedPayload();
    const { container } = render(<YASPane code="YAS" symbol="US10Y" />);
    expect(container.querySelector('[data-testid="yas-price-yield-chart"]')).not.toBeNull();
  });

  it("says a next coupon needs a maturity date when the bond is undated", () => {
    seen.data = {
      data: {
        status: "ok",
        rows: [],
        curve,
        summary: {
          bond: "US10Y",
          clean_price: 99.5,
          dirty_price: 99.5,
          accrued_interest: 0,
        },
      },
      sources: ["yield_spread_model"],
    };
    render(<YASPane code="YAS" symbol="US10Y" />);
    expect(screen.getByText("needs a maturity date")).toBeInTheDocument();
    expect(screen.getByText("per 100 face · no dates given")).toBeInTheDocument();
  });
});
