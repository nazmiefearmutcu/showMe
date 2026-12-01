/**
 * Covered-call arithmetic for the OSA pane: long stock, short one call per share.
 *
 * Pure functions. Every figure comes from the caller's own inputs (stock price,
 * strike, premium per share, days to expiry); nothing is fetched or assumed.
 * An input that is missing or invalid yields null, never a zero.
 */

export interface CoveredCallInput {
  /** Stock price paid per share (positive). */
  stock: number | null;
  /** Short call strike (positive). */
  strike: number | null;
  /** Premium received per share (zero or more). */
  premium: number | null;
  /** Calendar days to the call expiry (positive). */
  days: number | null;
}

export interface CoveredCallPayoffRow {
  /** Stock move from the price paid, as a fraction (-0.1 = down 10%). */
  move: number;
  /** Stock price at expiry. */
  price: number;
  /** Per-share P&L of the combined position at that price, including the premium. */
  pnlPerShare: number;
  /** P&L as a percent of the stock price paid. */
  returnPct: number;
}

export interface CoveredCallResult {
  /** Premium as a percent of the stock price. */
  premiumYieldPct: number;
  /** Premium yield scaled to a 365-day year. */
  annualisedYieldPct: number;
  /** Stock price minus premium: the price below which the position loses money. */
  breakeven: number;
  /** Return if the stock finishes at or above the strike and the shares are called away. */
  calledAwayReturnPct: number;
  /** Called-away return scaled to a 365-day year. */
  annualisedCalledAwayReturnPct: number;
  /** Largest per-share gain (strike minus stock plus premium), a cap not a forecast. */
  maxPnlPerShare: number;
  /** Cushion: the stock can fall this percent before the position loses money. */
  downsideCushionPct: number;
  payoff: CoveredCallPayoffRow[];
}

export const PAYOFF_MOVES = [-0.2, -0.1, -0.05, 0, 0.05, 0.1, 0.2] as const;

function finitePositive(v: number | null): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

/**
 * Return the covered-call metrics, or null with the reason when an input is missing
 * or invalid. The payoff rows show the position at fixed moves from the stock price.
 */
export function coveredCall(
  input: CoveredCallInput,
): { result: CoveredCallResult; reason: null } | { result: null; reason: string } {
  if (!finitePositive(input.stock))
    return { result: null, reason: "Enter the stock price paid (above zero)." };
  if (!finitePositive(input.strike))
    return { result: null, reason: "Enter the call strike (above zero)." };
  if (
    typeof input.premium !== "number" ||
    !Number.isFinite(input.premium) ||
    input.premium < 0
  ) {
    return { result: null, reason: "Enter the premium received per share (zero or more)." };
  }
  if (!finitePositive(input.days))
    return { result: null, reason: "Enter the days to expiry (above zero)." };

  const stock = input.stock;
  const strike = input.strike;
  const premium = input.premium;
  const days = input.days;
  const premiumYieldPct = (premium / stock) * 100;
  const calledAwayPnl = strike - stock + premium;
  const calledAwayReturnPct = (calledAwayPnl / stock) * 100;
  const payoff: CoveredCallPayoffRow[] = PAYOFF_MOVES.map((move) => {
    const price = stock * (1 + move);
    // Stock leg P&L, plus premium, minus the short call's intrinsic value at expiry.
    const pnlPerShare = price - stock + premium - Math.max(price - strike, 0);
    return { move, price, pnlPerShare, returnPct: (pnlPerShare / stock) * 100 };
  });
  return {
    reason: null,
    result: {
      premiumYieldPct,
      annualisedYieldPct: premiumYieldPct * (365 / days),
      breakeven: stock - premium,
      calledAwayReturnPct,
      annualisedCalledAwayReturnPct: calledAwayReturnPct * (365 / days),
      maxPnlPerShare: calledAwayPnl,
      downsideCushionPct: premiumYieldPct,
      payoff,
    },
  };
}
