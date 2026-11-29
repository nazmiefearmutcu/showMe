import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { coveredCall } from "./OSA-covered-call-math";
import { CoveredCallPanel } from "./OSA-covered-call";

describe("coveredCall arithmetic", () => {
  const base = { stock: 100, strike: 105, premium: 2, days: 30 };

  it("computes premium yield, annualised yield, breakeven and called-away return", () => {
    const out = coveredCall(base);
    expect(out.reason).toBeNull();
    const r = out.result!;
    expect(r.premiumYieldPct).toBeCloseTo(2, 10);
    expect(r.annualisedYieldPct).toBeCloseTo(2 * (365 / 30), 10);
    expect(r.breakeven).toBeCloseTo(98, 10);
    // Called away at 105: 5 of stock gain plus 2 premium on a 100 stock.
    expect(r.calledAwayReturnPct).toBeCloseTo(7, 10);
    expect(r.annualisedCalledAwayReturnPct).toBeCloseTo(7 * (365 / 30), 10);
    expect(r.maxPnlPerShare).toBeCloseTo(7, 10);
    expect(r.downsideCushionPct).toBeCloseTo(2, 10);
  });

  it("caps the payoff above the strike and matches the stock below breakeven", () => {
    const r = coveredCall(base).result!;
    const at = (move: number) => r.payoff.find((row) => Math.abs(row.move - move) < 1e-9)!;
    // Flat stock: only the premium is kept.
    expect(at(0).pnlPerShare).toBeCloseTo(2, 10);
    // Stock up 20% to 120: capped at strike 105 plus premium, i.e. 7 per share.
    expect(at(0.2).pnlPerShare).toBeCloseTo(7, 10);
    // Stock down 10% to 90: stock loss of 10 offset by 2 premium.
    expect(at(-0.1).pnlPerShare).toBeCloseTo(-8, 10);
  });

  it("returns a stated reason and no figures when an input is missing or invalid", () => {
    expect(coveredCall({ ...base, stock: null })).toEqual({
      result: null,
      reason: "Enter the stock price paid (above zero).",
    });
    expect(coveredCall({ ...base, strike: 0 }).result).toBeNull();
    expect(coveredCall({ ...base, premium: -1 }).result).toBeNull();
    expect(coveredCall({ ...base, days: Number.NaN }).result).toBeNull();
  });

  it("accepts zero premium as a real value, not a gap", () => {
    const r = coveredCall({ ...base, premium: 0 }).result!;
    expect(r.premiumYieldPct).toBe(0);
    expect(r.breakeven).toBe(100);
  });
});

describe("CoveredCallPanel", () => {
  it("prefills the stock price from the chain spot and shows the gap until strike and premium are entered", () => {
    render(<CoveredCallPanel spot={512.5} sourceNote="test source" />);
    const stock = screen.getByLabelText("Stock price paid") as HTMLInputElement;
    expect(stock.value).toBe("512.50");
    expect(screen.getByTestId("osa-covered-call-gap").textContent).toContain(
      "Enter the call strike",
    );
    expect(screen.getByText("test source")).toBeTruthy();
  });

  it("shows the stats once the inputs are complete", () => {
    render(<CoveredCallPanel spot={null} sourceNote="src" />);
    fireEvent.change(screen.getByLabelText("Stock price paid"), {
      target: { value: "100" },
    });
    fireEvent.change(screen.getByLabelText("Call strike"), { target: { value: "105" } });
    fireEvent.change(screen.getByLabelText("Premium per share"), {
      target: { value: "2" },
    });
    expect(screen.getByTestId("osa-covered-call-stats").textContent).toContain("2.00%");
    expect(screen.getByTestId("osa-covered-call-stats").textContent).toContain("98.00");
    expect(screen.getByText("-20%")).toBeTruthy();
  });
});

describe("CoveredCallPanel spot timing", () => {
  it("fills the stock price when the chain spot arrives after mount", () => {
    const { rerender } = render(<CoveredCallPanel spot={null} sourceNote="src" />);
    expect((screen.getByLabelText("Stock price paid") as HTMLInputElement).value).toBe("");
    rerender(<CoveredCallPanel spot={512.5} sourceNote="src" />);
    expect((screen.getByLabelText("Stock price paid") as HTMLInputElement).value).toBe("512.50");
  });

  it("keeps a stock price the user typed when the spot later changes", () => {
    const { rerender } = render(<CoveredCallPanel spot={100} sourceNote="src" />);
    fireEvent.change(screen.getByLabelText("Stock price paid"), { target: { value: "90" } });
    rerender(<CoveredCallPanel spot={120} sourceNote="src" />);
    expect((screen.getByLabelText("Stock price paid") as HTMLInputElement).value).toBe("90");
  });
});
