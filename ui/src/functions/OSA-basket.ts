/**
 * Option basket planning for OSA strategies.
 *
 * Turns the legs of a multi-leg strategy into an ordered basket of option
 * contracts, all or nothing:
 *   - every leg must resolve to a contract (underlying, expiry, strike, CALL or
 *     PUT); a partial basket is never produced, and a refusal names each
 *     failing leg by its position;
 *   - sell legs go first, so the short side is placed before the long hedge;
 *   - the backend (PAPR basket, option_listing.py) then checks each contract
 *     against the listed option chain before any preview or send, and refuses
 *     the whole basket naming any leg that is not listed or cannot be verified;
 *   - symbols use the OCC layout (root padded to six, YYMMDD, C or P, strike
 *     times 1000 in eight digits).
 *
 * Pure functions only: no network, no storage. Placement itself is the caller's
 * job and must go through the paper basket path.
 */
import type { TemplateSide } from "./OSA-model";

export interface BasketLegInput {
  /** Underlying ticker, e.g. "AAPL". Null when not chosen. */
  underlying: string | null;
  /** Expiry as YYYY-MM-DD. Null when not chosen. */
  expiry: string | null;
  strike: number | null;
  type: TemplateSide | null;
  /** Signed quantity: positive buys, negative sells. */
  qty: number;
  /**
   * Exchange freeze quantity for the contract, in contracts. Null when no
   * connected source publishes it, in which case the leg is not checked.
   */
  freezeQuantity?: number | null;
  /**
   * Time to expiry in years that the leg's premium was priced with (OSA EXP Y).
   * The backend marks the contract from its expiry date, so the two must agree.
   */
  expiryYears?: number | null;
}

export interface PlannedBasketLeg {
  /** Position of the leg in the strategy as the user entered it. */
  index: number;
  side: "buy" | "sell";
  quantity: number;
  symbol: string;
}

export interface BasketLegFailure {
  index: number;
  reason: string;
}

export type BasketPlan =
  { ok: true; legs: PlannedBasketLeg[] } | { ok: false; failures: BasketLegFailure[] };

/** Shares per option contract. Premiums are quoted per share. */
export const OPTION_MULTIPLIER = 100;

/** One order of a paper basket, in the shape the PAPR basket action takes. */
export interface PaperBasketLeg {
  index: number;
  broker: string;
  symbol: string;
  side: "buy" | "sell";
  quantity: number;
  order_type: "market";
  /** Per-contract price from the OSA model (premium x 100). Labelled model-priced. */
  model_price: number;
  /** Model inputs that let the backend re-mark the position from the OSA model. */
  model_iv?: number;
  model_rate?: number;
  model_div_yield?: number;
}

/**
 * Model inputs the backend keeps so an option position can be marked to the OSA
 * model later. `vols[i]` is the decimal IV of leg i, or null when not entered.
 */
export interface PaperBasketModel {
  vols: readonly (number | null | undefined)[];
  /** Risk-free rate as a decimal (0.045 = 4.5%). */
  rate: number;
  /** Dividend yield as a decimal. */
  divYield: number;
}

export type PaperBasketPlan =
  { ok: true; legs: PaperBasketLeg[] } | { ok: false; failures: BasketLegFailure[] };

const ROOT_RE = /^[A-Z]{1,6}$/;
// Listed US options expire after the 16:00 New York close; 21:00 UTC is the fixed
// stand-in used by the backend (paper_ops._EXPIRY_UTC). Keep the two in step.
const EXPIRY_UTC_MS = 21 * 3600 * 1000;
const MS_PER_YEAR = 365 * 86400 * 1000;
/** Two days, so a year fraction typed to two decimals still agrees. */
const EXPIRY_TOLERANCE_YEARS = 2 / 365;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Parses a YYYY-MM-DD expiry into its parts, or null when it is not a real date. */
function parseExpiry(
  expiry: string,
): { yy: string; mm: string; dd: string; ms: number } | null {
  const m = DATE_RE.exec(expiry);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const ms = Date.UTC(y, mo - 1, d);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== mo - 1 ||
    check.getUTCDate() !== d
  ) {
    return null;
  }
  return { yy: m[1].slice(2), mm: m[2], dd: m[3], ms };
}

/**
 * OCC option symbol, or null when any part is invalid. The strike must be a
 * positive multiple of 0.001 that fits in eight digits after the x1000 scaling.
 */
export function occSymbol(
  underlying: string | null,
  expiry: string | null,
  type: TemplateSide | null,
  strike: number | null,
): string | null {
  const root = (underlying ?? "").trim().toUpperCase();
  if (!ROOT_RE.test(root)) return null;
  if (!expiry) return null;
  const parts = parseExpiry(expiry);
  if (!parts) return null;
  if (type !== "CALL" && type !== "PUT") return null;
  if (strike == null || !Number.isFinite(strike) || strike <= 0) return null;
  const scaled = Math.round(strike * 1000);
  if (Math.abs(scaled - strike * 1000) > 1e-6) return null;
  if (scaled > 99_999_999) return null;
  const strikePart = String(scaled).padStart(8, "0");
  return `${root.padEnd(6, " ")}${parts.yy}${parts.mm}${parts.dd}${type === "CALL" ? "C" : "P"}${strikePart}`;
}

/** Why a leg cannot be resolved, or null when it resolves. Exposed for the UI. */
export function legResolutionProblem(
  leg: BasketLegInput,
  today: Date = new Date(),
): string | null {
  if (!Number.isFinite(leg.qty) || leg.qty === 0 || !Number.isInteger(leg.qty)) {
    return "quantity must be a non-zero whole number of contracts";
  }
  if (!leg.underlying || !ROOT_RE.test(leg.underlying.trim().toUpperCase())) {
    return "underlying is missing or not a ticker";
  }
  if (!leg.expiry) return "expiry is not set";
  const parts = parseExpiry(leg.expiry);
  if (!parts) return "expiry is not a valid YYYY-MM-DD date";
  const todayUtc = Date.UTC(
    today.getUTCFullYear(),
    today.getUTCMonth(),
    today.getUTCDate(),
  );
  if (parts.ms < todayUtc) return "expiry is already past";
  if (leg.type !== "CALL" && leg.type !== "PUT") return "option type is not CALL or PUT";
  if (leg.strike == null || !Number.isFinite(leg.strike) || leg.strike <= 0) {
    return "strike is missing or not positive";
  }
  if (occSymbol(leg.underlying, leg.expiry, leg.type, leg.strike) == null) {
    return "strike cannot be expressed as a contract (use up to three decimals)";
  }
  if (leg.freezeQuantity != null && Number.isFinite(leg.freezeQuantity)) {
    if (Math.abs(leg.qty) > leg.freezeQuantity) {
      return `quantity ${Math.abs(leg.qty)} exceeds the freeze quantity ${leg.freezeQuantity}; split the order`;
    }
  }
  return null;
}

/**
 * Plans the basket. Refuses the whole basket if any leg fails, naming every
 * failing leg. On success the legs are ordered sells first, then buys, keeping
 * their original order inside each side.
 */
export function planOptionBasket(
  legs: readonly BasketLegInput[],
  today: Date = new Date(),
): BasketPlan {
  if (legs.length === 0) {
    return { ok: false, failures: [{ index: -1, reason: "the strategy has no legs" }] };
  }
  const failures: BasketLegFailure[] = [];
  const resolved: PlannedBasketLeg[] = [];
  legs.forEach((leg, index) => {
    const problem = legResolutionProblem(leg, today);
    if (problem) {
      failures.push({ index, reason: problem });
      return;
    }
    const symbol = occSymbol(leg.underlying, leg.expiry, leg.type, leg.strike);
    if (symbol == null) {
      failures.push({ index, reason: "contract symbol could not be built" });
      return;
    }
    resolved.push({
      index,
      side: leg.qty < 0 ? "sell" : "buy",
      quantity: Math.abs(leg.qty),
      symbol,
    });
  });
  if (failures.length > 0) return { ok: false, failures };
  const sells = resolved.filter((l) => l.side === "sell");
  const buys = resolved.filter((l) => l.side === "buy");
  return { ok: true, legs: [...sells, ...buys] };
}

/**
 * Plans a paper basket: the all-or-nothing contract plan, then one market order
 * per leg priced from the OSA model premium (per share x 100). A leg with no
 * usable premium refuses the whole basket and is named by its position, so a
 * partial basket is never sent. `premiums[i]` is the premium of leg i, or null.
 */
export function planPaperBasket(
  legs: readonly BasketLegInput[],
  premiums: readonly (number | null | undefined)[],
  paperBroker: string,
  today: Date = new Date(),
  model?: PaperBasketModel,
): PaperBasketPlan {
  const plan = planOptionBasket(legs, today);
  if (!plan.ok) return plan;
  const failures: BasketLegFailure[] = [];
  const out: PaperBasketLeg[] = [];
  for (const planned of plan.legs) {
    const premium = premiums[planned.index];
    if (premium == null || !Number.isFinite(premium) || premium <= 0) {
      failures.push({ index: planned.index, reason: "no model premium for this leg yet" });
      continue;
    }
    const leg: PaperBasketLeg = {
      index: planned.index,
      broker: paperBroker,
      symbol: planned.symbol,
      side: planned.side,
      quantity: planned.quantity,
      order_type: "market",
      model_price: Math.round(premium * OPTION_MULTIPLIER * 10000) / 10000,
    };
    const vol = model?.vols[planned.index];
    if (model && vol != null && Number.isFinite(vol) && vol > 0) {
      // Inputs travel only with a usable vol; a leg without one stays unmarked later.
      leg.model_iv = vol;
      leg.model_rate = model.rate;
      leg.model_div_yield = model.divYield;
    }
    out.push(leg);
  }
  if (failures.length === 0) {
    // The premium was priced with EXP Y, but the backend marks the contract from the
    // expiry date. A mismatch would show a false P&L jump right after sending.
    for (const planned of plan.legs) {
      const input = legs[planned.index];
      const years = input.expiryYears;
      if (years == null || !Number.isFinite(years) || years <= 0 || !input.expiry) continue;
      const parts = parseExpiry(input.expiry);
      if (!parts) continue;
      const derived = (parts.ms + EXPIRY_UTC_MS - today.getTime()) / MS_PER_YEAR;
      if (Math.abs(derived - years) > EXPIRY_TOLERANCE_YEARS) {
        failures.push({
          index: planned.index,
          reason: `EXP Y ${years.toFixed(3)} disagrees with the expiry date (${Math.max(derived, 0).toFixed(3)} years to expiry); make them match`,
        });
      }
    }
  }
  if (failures.length > 0) {
    // Named in the order the user entered the legs, not the planner's sell-first order.
    failures.sort((a, b) => a.index - b.index);
    return { ok: false, failures };
  }
  return { ok: true, legs: out };
}
