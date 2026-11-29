/**
 * OSA strategy ribbon: every model figure is shown as a model output with its
 * method, a missing value is an em-dash with its reason (never a zero), and an
 * unbounded extreme reads as Unlimited.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { OsaRibbon } from "./OSA-ribbon";
import type { OsaAnalytics } from "./OSA-model";

afterEach(() => cleanup());

const full: OsaAnalytics = {
  as_of: "2026-11-29T10:00:00.000Z",
  source: "black_scholes_formula",
  breakevens: [102.5],
  max_gain: { value: 7.5, state: "bounded" },
  max_loss: { value: -2.5, state: "bounded" },
  net_premium: 2.5,
  greeks: { delta: 0.25, gamma: 0.0125, theta: -0.0123, vega: 0.0456 },
  pop: { value: 0.4612, sigma: 0.25, reason: null },
  margin: {
    value: 2.5,
    method: "defined-risk: maximum loss on the visible grid",
    reason: null,
  },
  contract_multiplier: 100,
};

describe("OsaRibbon", () => {
  it("shows net premium, extremes, POP, Greeks and the margin method", () => {
    render(<OsaRibbon analytics={full} netDebit={2.5} />);
    const ribbon = screen.getByRole("region", { name: "Strategy ribbon" });
    expect(within(ribbon).getByText("+2.50")).toBeInTheDocument();
    expect(within(ribbon).getByText("+7.50")).toBeInTheDocument();
    expect(within(ribbon).getByText("-2.50")).toBeInTheDocument();
    expect(within(ribbon).getByText("46.1%")).toBeInTheDocument();
    expect(within(ribbon).getByText(/sigma 25\.0%/)).toBeInTheDocument();
    expect(within(ribbon).getByText("+0.250")).toBeInTheDocument();
    expect(within(ribbon).getByText(/defined-risk/)).toBeInTheDocument();
    expect(within(ribbon).getByText(/x100 per contract/)).toBeInTheDocument();
  });

  it("states the source and the as-of time and says it is a model output", () => {
    render(<OsaRibbon analytics={full} netDebit={2.5} />);
    expect(screen.getByText(/black_scholes_formula/)).toBeInTheDocument();
    expect(screen.getByText(/as of 2026-11-29 10:00 UTC/)).toBeInTheDocument();
    expect(screen.getByText(/model output, not a market quote/)).toBeInTheDocument();
  });

  it("shows Unlimited for an unbounded max gain instead of the grid edge value", () => {
    render(
      <OsaRibbon
        analytics={{ ...full, max_gain: { value: 40, state: "unbounded" } }}
        netDebit={2.5}
      />,
    );
    const ribbon = screen.getByRole("region", { name: "Strategy ribbon" });
    expect(within(ribbon).getByText("Unlimited")).toBeInTheDocument();
    expect(within(ribbon).getByText(/rises past the grid high/)).toBeInTheDocument();
  });

  it("renders a missing POP as an em-dash with the backend reason, not zero", () => {
    render(
      <OsaRibbon
        analytics={{
          ...full,
          pop: { value: null, sigma: null, reason: "no finite leg vol" },
        }}
        netDebit={2.5}
      />,
    );
    expect(screen.queryByText("0.0%")).toBeNull();
    expect(screen.getByText("no finite leg vol")).toBeInTheDocument();
  });

  it("renders a missing Greek as an em-dash, never a zero", () => {
    render(
      <OsaRibbon
        analytics={{
          ...full,
          greeks: { delta: null, gamma: null, theta: null, vega: null },
        }}
        netDebit={2.5}
      />,
    );
    const dashes = screen.getAllByText("—");
    expect(dashes.length).toBeGreaterThanOrEqual(4);
  });

  it("explains a margin with no estimate instead of showing a number", () => {
    render(
      <OsaRibbon
        analytics={{
          ...full,
          margin: {
            value: null,
            method: null,
            reason: "a short option is not covered (naked); broker margin rules apply",
          },
        }}
        netDebit={-2}
      />,
    );
    expect(screen.getByText(/broker margin rules apply/)).toBeInTheDocument();
  });

  it("falls back to the entered net debit when the analytics block is absent", () => {
    render(<OsaRibbon analytics={undefined} netDebit={-1.25} />);
    const ribbon = screen.getByRole("region", { name: "Strategy ribbon" });
    expect(within(ribbon).getByText("-1.25")).toBeInTheDocument();
    expect(within(ribbon).getByText("credit received")).toBeInTheDocument();
  });
});
