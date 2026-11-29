/**
 * POLY-ticket — pure maths and validation for the prediction-market order ticket.
 *
 * Preview only. Nothing here signs, sends or stores an order. Prices are
 * probabilities in (0, 1) per share; a share pays 1 if its outcome resolves.
 *
 * Conventions (per share, size in shares):
 *   BUY  at p: cost = p * size. Max loss = cost (the outcome fails and the
 *              shares expire at 0). Max gain = (1 - p) * size.
 *   SELL at p: proceeds = p * size. Max loss = (1 - p) * size (the outcome
 *              resolves and the seller owes 1 per share). Max gain = p * size.
 *   Expected value uses a probability you supply (default: the displayed mid).
 *   BUY EV  = size * (fairProb - p); SELL EV = size * (p - fairProb).
 *
 * Gaps stay null. A missing tick size, minimum size or mid is reported as
 * unknown; it is never replaced by a default that looks like provider data.
 */

export type TicketSide = "BUY" | "SELL";
export type TicketOrderType = "GTC" | "FOK" | "FAK";

export const TICKET_SIDES: readonly TicketSide[] = ["BUY", "SELL"];
export const TICKET_ORDER_TYPES: readonly TicketOrderType[] = ["GTC", "FOK", "FAK"];

/** Tolerance when testing a price against the tick grid (float noise in decimal prices). */
const TICK_EPSILON = 1e-9;

export interface TicketCheck {
  ok: boolean;
  /** Reason the check failed; null when it passed. */
  message: string | null;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/**
 * Price must be strictly between 0 and 1 and sit on the tick grid. A missing
 * tick size blocks validation rather than assuming one.
 */
export function validatePrice(
  price: number | null | undefined,
  tick: number | null | undefined,
): TicketCheck {
  if (!isFiniteNumber(price))
    return { ok: false, message: "Enter a price between 0 and 1." };
  if (price <= 0 || price >= 1)
    return { ok: false, message: "Price must be strictly between 0 and 1." };
  if (!isFiniteNumber(tick) || tick <= 0) {
    return {
      ok: false,
      message:
        "Tick size is not available for this market, so the price cannot be validated.",
    };
  }
  const steps = price / tick;
  if (Math.abs(steps - Math.round(steps)) > TICK_EPSILON * Math.max(1, Math.abs(steps))) {
    return { ok: false, message: `Price must be a multiple of the tick size ${tick}.` };
  }
  return { ok: true, message: null };
}

/**
 * Size must be a positive number of shares. When the market publishes a
 * minimum (orderMinSize), the size must reach it; when it does not, the
 * minimum is unknown and only positivity is checked.
 */
export function validateSize(
  size: number | null | undefined,
  minSize: number | null | undefined,
): TicketCheck {
  if (!isFiniteNumber(size) || size <= 0)
    return { ok: false, message: "Enter a size in shares greater than 0." };
  if (isFiniteNumber(minSize) && size < minSize) {
    return {
      ok: false,
      message: `Minimum order size for this market is ${minSize} shares.`,
    };
  }
  return { ok: true, message: null };
}

/** Notional: cost for a BUY (what you pay) or proceeds for a SELL (what you receive). Null on bad input. */
export function orderNotional(price: number | null, size: number | null): number | null {
  if (!isFiniteNumber(price) || !isFiniteNumber(size) || size <= 0) return null;
  return price * size;
}

/** Worst case for the trader, in USD. BUY: the cost. SELL: (1 - p) per share owed on resolution. */
export function maxLoss(
  side: TicketSide,
  price: number | null,
  size: number | null,
): number | null {
  if (!isFiniteNumber(price) || !isFiniteNumber(size) || size <= 0) return null;
  return side === "BUY" ? price * size : (1 - price) * size;
}

/** Best case for the trader, in USD. BUY: (1 - p) per share. SELL: the proceeds p per share. */
export function maxGain(
  side: TicketSide,
  price: number | null,
  size: number | null,
): number | null {
  if (!isFiniteNumber(price) || !isFiniteNumber(size) || size <= 0) return null;
  return side === "BUY" ? (1 - price) * size : price * size;
}

/**
 * Expected value in USD at a supplied probability. Null when no probability is
 * known (for example the book has no mid), so the UI shows a gap.
 */
export function expectedValue(
  side: TicketSide,
  price: number | null,
  size: number | null,
  fairProb: number | null | undefined,
): number | null {
  if (!isFiniteNumber(price) || !isFiniteNumber(size) || size <= 0) return null;
  if (!isFiniteNumber(fairProb) || fairProb < 0 || fairProb > 1) return null;
  return side === "BUY" ? size * (fairProb - price) : size * (price - fairProb);
}

/**
 * Nearest price on the tick grid, rounded to the tick's decimals. Used when a
 * price is picked from the book (a mid can fall between ticks). Caller checks tick > 0.
 */
export function snapToTick(price: number, tick: number): number {
  // ceil, not round: a tick of 0.005 needs 3 decimals to print on the grid (0.625), not 2.
  const decimals = Math.min(6, Math.max(0, Math.ceil(-Math.log10(tick) - 1e-9)));
  return Number((Math.round(price / tick) * tick).toFixed(decimals));
}

/** Price the ticket would fill at immediately: the best ask for BUY, the best bid for SELL. */
export function immediatePrice(
  side: TicketSide,
  book: { best_bid: number | null; best_ask: number | null },
): number | null {
  const v = side === "BUY" ? book.best_ask : book.best_bid;
  return isFiniteNumber(v) ? v : null;
}

/** Payload shown in the review dialog. It is the exact body a future signed order would carry. */
export interface TicketPayload {
  venue: "polymarket";
  market_slug: string;
  condition_id: string | null;
  outcome: string;
  token_id: string | null;
  side: TicketSide;
  price: number;
  size: number;
  order_type: TicketOrderType;
  tick_size: number | null;
  notional_usd: number;
  submitted: false;
}

export function buildTicketPayload(input: {
  slug: string;
  conditionId: string | null;
  outcome: string;
  tokenId: string | null;
  side: TicketSide;
  price: number;
  size: number;
  orderType: TicketOrderType;
  tick: number | null;
}): TicketPayload {
  return {
    venue: "polymarket",
    market_slug: input.slug,
    condition_id: input.conditionId,
    outcome: input.outcome,
    token_id: input.tokenId,
    side: input.side,
    price: input.price,
    size: input.size,
    order_type: input.orderType,
    tick_size: input.tick,
    notional_usd: input.price * input.size,
    submitted: false,
  };
}

/** Parse a user-typed number. Empty or non-numeric input is null, never zero. */
export function parseTicketNumber(text: string): number | null {
  const t = text.trim().replace(",", ".");
  if (t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}
