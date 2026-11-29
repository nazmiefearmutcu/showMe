/**
 * OVME pane — model, mode and kind controls (Black-76, Bachelier, American,
 * implied volatility, Garman-Kohlhagen FX). Tests pin what the pane sends to
 * the sidecar and what it shows for each state, with no fabricated numbers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const seen = vi.hoisted(() => ({
  params: [] as Array<Record<string, unknown>>,
  state: "ok" as "ok" | "loading" | "error",
  data: undefined as unknown,
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params: Record<string, unknown> }) => {
    seen.params.push(args.params);
    return { state: seen.state, data: seen.data, error: null, refetch: vi.fn() };
  },
}));

import { OVMEPane } from "./OVME";

function last(): Record<string, unknown> {
  return seen.params[seen.params.length - 1];
}

function setPayload(payload: Record<string, unknown>) {
  seen.data = { data: payload, sources: ["black_scholes_formula"], elapsed_ms: 3 };
}

/** The four option inputs are entered so the request carries them. */
function enterOptionInputs() {
  localStorage.setItem("showme.ovme.spot", "100");
  localStorage.setItem("showme.ovme.spot.set", "1");
  localStorage.setItem("showme.ovme.strike", "100");
  localStorage.setItem("showme.ovme.strike.set", "1");
  localStorage.setItem("showme.ovme.years", "0.25");
  localStorage.setItem("showme.ovme.years.set", "1");
  localStorage.setItem("showme.ovme.vol", "30");
  localStorage.setItem("showme.ovme.vol.set", "1");
}

const okCurve = Array.from({ length: 51 }, (_, i) => ({
  spot: 75 + i,
  price: Math.max(75 + i - 100, 0) + 4.5,
  intrinsic: Math.max(75 + i - 100, 0),
  time_value: 4.5,
  delta: 0.5,
}));

beforeEach(() => {
  localStorage.clear();
  seen.params.length = 0;
  seen.state = "ok";
  // The input strip is part of the OK surface, so an OK payload is the default;
  // tests that need another state call setPayload.
  seen.data = {
    data: { status: "ok", curve: okCurve, vol_curve: [] },
    sources: ["black_scholes_formula"],
    elapsed_ms: 3,
  };
});
afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("OVME pane — model and mode", () => {
  it("sends the chosen model and the price mode by default", () => {
    enterOptionInputs();
    render(<OVMEPane code="OVME" symbol="SPY" />);
    expect(last().model).toBe("bsm");
    expect(last().mode).toBe("price");
    expect(last().vol).toBeCloseTo(0.3, 10);
  });

  it("switching to the American model sends it and shows the steps input", () => {
    enterOptionInputs();
    render(<OVMEPane code="OVME" symbol="SPY" />);
    fireEvent.click(screen.getByText("AMER"));
    expect(localStorage.getItem("showme.ovme.model")).toBe("american");
    expect(last().model).toBe("american");
    expect(last().steps).toBe(200);
    fireEvent.change(screen.getByLabelText("Binomial tree steps"), {
      target: { value: "300" },
    });
    expect(last().steps).toBe(300);
  });

  it("Black-76 asks for the forward price and not the spot", () => {
    enterOptionInputs();
    render(<OVMEPane code="OVME" symbol="SPY" />);
    fireEvent.click(screen.getByText("B76"));
    expect(screen.queryByLabelText("Underlying spot price")).toBeNull();
    expect(last().spot).toBeNull();
    fireEvent.change(screen.getByLabelText("Forward price"), {
      target: { value: "101.5" },
    });
    expect(last().model).toBe("black76");
    expect(last().forward).toBe(101.5);
    expect(last().spot).toBeNull();
  });

  it("Bachelier takes an absolute normal volatility, not a percent", () => {
    enterOptionInputs();
    render(<OVMEPane code="OVME" symbol="SPY" />);
    fireEvent.click(screen.getByText("BACH"));
    fireEvent.change(screen.getByLabelText("Normal volatility in price units"), {
      target: { value: "8" },
    });
    expect(last().model).toBe("bachelier");
    expect(last().vol).toBe(8);
  });
});

describe("OVME pane — implied volatility mode", () => {
  it("sends the market price, not a volatility, in implied-vol mode", () => {
    enterOptionInputs();
    render(<OVMEPane code="OVME" symbol="SPY" />);
    fireEvent.click(screen.getByText("IV"));
    expect(last().mode).toBe("implied_vol");
    expect(last().vol).toBeNull();
    fireEvent.change(screen.getByLabelText("Market price"), { target: { value: "4.5" } });
    expect(last().market_price).toBe(4.5);
  });

  it("shows the solved volatility, the method and the iteration count", () => {
    localStorage.setItem("showme.ovme.mode", "iv");
    enterOptionInputs();
    setPayload({
      status: "ok",
      price: 4.5,
      delta: 0.5,
      gamma: 0.02,
      theta: -0.03,
      vega: 0.1,
      rho: 0.05,
      vol: 0.2711,
      vol_source: "implied_from_market_price",
      mode: "implied_vol",
      implied_vol: {
        vol: 0.2711,
        converged: true,
        iterations: 4,
        method: "newton",
        lower_bound: 0.1,
        upper_bound: 100,
        market_price: 4.5,
      },
      curve: okCurve,
      vol_curve: [],
    });
    render(<OVMEPane code="OVME" symbol="SPY" />);
    expect(screen.getByLabelText("Implied volatility")).toBeInTheDocument();
    expect(screen.getByText("27.11%")).toBeInTheDocument();
    expect(screen.getByText("newton")).toBeInTheDocument();
    expect(screen.getByText("Iterations")).toBeInTheDocument();
  });

  it("reports a price outside the no-arbitrage bounds with no price or Greeks", () => {
    localStorage.setItem("showme.ovme.mode", "iv");
    enterOptionInputs();
    setPayload({
      status: "no_solution",
      reason: "market price is above the no-arbitrage upper bound; no volatility fits",
      price: null,
      delta: null,
      gamma: null,
      theta: null,
      vega: null,
      rho: null,
      vol: null,
      mode: "implied_vol",
      implied_vol: {
        vol: null,
        converged: false,
        reason: "market price is above the no-arbitrage upper bound; no volatility fits",
        lower_bound: 0,
        upper_bound: 100,
        market_price: 200,
      },
      curve: [],
      vol_curve: [],
    });
    render(<OVMEPane code="OVME" symbol="SPY" />);
    // The panel pill and the footer's iv status both say "no solution".
    expect(screen.getAllByText("no solution").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/no-arbitrage upper bound/).length).toBeGreaterThanOrEqual(
      1,
    );
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(4);
  });
});

describe("OVME pane — model outputs", () => {
  it("shows the early-exercise boundary and the tree convergence for the American model", () => {
    localStorage.setItem("showme.ovme.model", "american");
    enterOptionInputs();
    setPayload({
      status: "ok",
      price: 6.09,
      curve: okCurve,
      vol_curve: [],
      model: "american",
      underlying_label: "spot",
      model_outputs: {
        boundary: [
          { time_to_expiry: 0.1, spot: 92.1 },
          { time_to_expiry: 0.25, spot: 88.5 },
        ],
        tree_steps: 200,
        european_closed_form: 5.5735,
        european_tree: 5.5741,
        tree_convergence_error: 0.0006,
        early_exercise_premium: 0.5159,
      },
    });
    render(<OVMEPane code="OVME" symbol="SPY" />);
    expect(screen.getByLabelText("American tree")).toBeInTheDocument();
    expect(screen.getByText("0.5159")).toBeInTheDocument();
    expect(screen.getByLabelText("Early-exercise boundary")).toBeInTheDocument();
  });

  it("shows the FX premium per foreign unit, as a percent of notional and as a domestic total", () => {
    localStorage.setItem("showme.ovme.kind", "fx");
    enterOptionInputs();
    setPayload({
      status: "ok",
      price: 0.0321,
      curve: okCurve,
      vol_curve: [],
      model_outputs: {
        fx: {
          quote: "domestic currency per 1 unit of foreign currency",
          premium_per_foreign_unit: 0.0321,
          premium_pct_notional: 2.9182,
          foreign_notional: 1000000,
          premium_domestic_total: 32100,
        },
      },
    });
    render(<OVMEPane code="OVME" symbol="SPY" />);
    expect(screen.getByLabelText("FX premium")).toBeInTheDocument();
    expect(screen.getByText("0.032100")).toBeInTheDocument();
    expect(screen.getByText("2.918%")).toBeInTheDocument();
  });

  it("sends the FX rates and the foreign notional when the FX kind is chosen", () => {
    enterOptionInputs();
    render(<OVMEPane code="OVME" symbol="SPY" />);
    fireEvent.click(screen.getByText("FX"));
    fireEvent.change(screen.getByLabelText("Foreign notional"), {
      target: { value: "1000000" },
    });
    expect(last().kind).toBe("fx");
    expect(last().notional).toBe(1000000);
    expect(last().div_yield).toBeNull();
    expect(last().r_foreign).toBeCloseTo(0, 10);
  });

  it("draws the volatility curve from the backend grid through the viz kit", () => {
    enterOptionInputs();
    setPayload({
      status: "ok",
      price: 4.2,
      curve: okCurve,
      vol_curve: Array.from({ length: 20 }, (_, i) => ({
        vol_pct: 5 * (i + 1),
        vol: (i + 1) * 0.05,
        price: i + 1,
      })),
    });
    const { container } = render(<OVMEPane code="OVME" symbol="SPY" />);
    expect(container.querySelector('[data-testid="ovme-vol-chart"]')).not.toBeNull();
  });
});
