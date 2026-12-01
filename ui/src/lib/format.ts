/**
 * Shared numeric formatters — single source of truth for the dashboard.
 *
 * All panes should import from here instead of rolling their own
 * `fmtNum` / `fmtCompact` / `fmt$`. Centralisation guarantees that:
 *   - negative currency renders sign-first ("-$1.50B" not "$-1.50B")
 *   - missing values share one sentinel ("—") across every cell
 *   - the percent contract is explicit (fraction vs already-percent)
 *   - sub-cent prices keep their precision instead of collapsing to "$0.00"
 *
 * Background: FUNC-05 quality audit found 13+ ad-hoc formatters across
 * panes with subtly different behaviour. This module replaces them.
 */

import { displayAmount } from "./display-currency";

/** Em-dash sentinel for missing / not-applicable values. */
export const formatMissing = "—";

/** A three-letter ISO 4217 code. Other codes (e.g. "USDT") cannot go to Intl.NumberFormat. */
const ISO_4217 = /^[A-Z]{3}$/;

/**
 * The value as an ISO 4217 code, or undefined. Use it to pass a payload's own currency
 * to formatCurrency: undefined keeps the USD-and-display-currency default.
 */
export function isoCurrency(value: unknown): string | undefined {
  return typeof value === "string" && ISO_4217.test(value) ? value : undefined;
}

/**
 * An amount in its row's own currency. A non-USD ISO code is shown in that code and never
 * converted. USD, or no code, is a USD amount and follows the display currency.
 */
export function formatRowCurrency(
  input: number | null | undefined,
  ccy: string | null | undefined,
  opts: FormatCurrencyOptions = {},
): string {
  const raw = (ccy ?? "").trim();
  if (raw === "") return formatCurrency(input, opts);
  const upper = raw.toUpperCase();
  if (upper === "USD") return formatCurrency(input, opts);
  // A code is used as written when it is a clean ISO code in one case. A mixed-case code such as
  // the pence quote "GBp" is not GBP: it stays as written, so it is shown as a number with that
  // code after it and is never converted or re-labelled as pounds.
  const clean = raw === upper || raw === raw.toLowerCase();
  const code = clean ? upper : raw;
  return formatCurrency(input, { ...opts, currency: code });
}

/**
 * The quote currency of a "BASE/QUOTE" symbol ("BTC/USDT" gives "USDT"), or null when the
 * symbol does not name one. A bot or pair P&L is in its quote currency; a bare ticker such
 * as "AAPL" names no currency, so it returns null and the amount stays unlabelled.
 */
export function quoteCurrencyOf(symbol: string | null | undefined): string | null {
  if (typeof symbol !== "string") return null;
  const parts = symbol.trim().toUpperCase().split("/");
  if (parts.length !== 2) return null;
  const quote = parts[1].trim();
  return /^[A-Z]{2,6}$/.test(quote) ? quote : null;
}

/** Options for {@link formatDeclaredAmount}: the currency formatting options plus a sign flag. */
export interface FormatDeclaredAmountOptions extends Omit<FormatCurrencyOptions, "currency"> {
  /** Prefix a positive amount with "+" (negatives always carry "-"). */
  signed?: boolean;
}

/**
 * An amount in its declared currency; the one entry point for a value whose unit is known.
 *
 * - A non-empty code is the amount's own currency. It is shown in that code and never converted
 *   (a mixed-case code such as "GBp" is kept as written; see {@link formatRowCurrency}).
 * - USD follows the display currency, as every USD amount in the app does.
 * - A null or blank code means the unit is NOT verified. The amount is shown as a plain number
 *   with no symbol and is never converted, so an unknown currency can never look like dollars.
 *
 * Missing or non-finite values render as the {@link formatMissing} sentinel.
 */
export function formatDeclaredAmount(
  input: number | null | undefined,
  ccy: string | null | undefined,
  opts: FormatDeclaredAmountOptions = {},
): string {
  if (!isFiniteNumber(input)) return formatMissing;
  const { signed = false, ...money } = opts;
  const raw = (ccy ?? "").trim();
  const magnitude = Math.abs(input);
  const body =
    raw === ""
      ? formatUnlabelledAmount(magnitude, money)
      : formatRowCurrency(magnitude, raw, money);
  if (input < 0) return `-${body}`;
  if (signed && input > 0) return `+${body}`;
  return body;
}

/** A number with no currency symbol, using the same digit rules as {@link formatCurrency}. */
function formatUnlabelledAmount(
  n: number,
  opts: Omit<FormatCurrencyOptions, "currency">,
): string {
  const { compact = false, fractionDigits } = opts;
  return new Intl.NumberFormat("en-US", {
    notation: compact ? "compact" : "standard",
    maximumFractionDigits: fractionDigits ?? (compact ? 2 : 0),
    minimumFractionDigits: fractionDigits != null && !compact ? fractionDigits : 0,
  }).format(n);
}

const isFiniteNumber = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n);

export interface FormatCurrencyOptions {
  /** Use compact notation ("1.2M", "1.2B") instead of full digits. */
  compact?: boolean;
  /** Override max fractional digits. Defaults to 2 when compact, else 0. */
  fractionDigits?: number;
  /** ISO currency code, defaults to "USD". */
  currency?: string;
}

/**
 * Format a value as currency with the sign before the symbol.
 *
 * Negative values render as `-$1.50B` (NOT `$-1.50B`). NaN / Infinity /
 * null / undefined render as the {@link formatMissing} em-dash.
 */
export function formatCurrency(
  input: number | null | undefined,
  opts: FormatCurrencyOptions = {},
): string {
  if (!isFiniteNumber(input)) return formatMissing;
  const { compact = false, fractionDigits } = opts;
  // Amounts are USD unless a currency is passed. Without one, the user's
  // display currency applies, and an unusable rate falls back to USD.
  const shown =
    opts.currency === undefined
      ? displayAmount(input)
      : { value: input, currency: opts.currency };
  const n = shown.value;
  const currency = shown.currency;
  const digits = fractionDigits ?? (compact ? 2 : 0);
  // An explicitly-passed fractionDigits on the non-compact path is also the
  // MINIMUM, so 2dp shows trailing zeros ("$302.50", not "$302.5"). When
  // fractionDigits is omitted we keep the legacy min-0 behaviour. Compact
  // notation is left untouched so "$1.2B" never grows unwanted min digits.
  const minDigits = fractionDigits != null && !compact ? fractionDigits : 0;
  const notation = compact ? "compact" : "standard";
  if (!ISO_4217.test(currency)) {
    // Not an ISO 4217 code (for example the stablecoin "USDT"): Intl would throw, so
    // show the number with the code written after it. The amount is never converted.
    const body = new Intl.NumberFormat("en-US", {
      notation,
      maximumFractionDigits: digits,
      minimumFractionDigits: minDigits,
    }).format(Math.abs(n));
    return `${n < 0 ? "-" : ""}${body} ${currency}`;
  }
  const fmt = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    notation,
    maximumFractionDigits: digits,
    minimumFractionDigits: minDigits,
  });
  // Intl emits "$-1.50B" by default; we want "-$1.50B".
  if (n < 0) return `-${fmt.format(Math.abs(n))}`;
  return fmt.format(n);
}

export interface FormatCompactOptions {
  /**
   * Force a fixed number of fractional digits (both min and max). Use this
   * for grid columns that must not jitter as magnitudes change — e.g. a
   * volume column rendering "3.50M" / "1.20B" with stable width. When
   * omitted, trailing zeros are trimmed ("3.5M").
   */
  fixedDigits?: number;
}

/**
 * Format a number using compact notation with up to 2 decimals.
 * Used for volumes, counts, and other non-currency magnitudes.
 */
export function formatCompactNumber(
  n: number | null | undefined,
  opts: FormatCompactOptions = {},
): string {
  if (!isFiniteNumber(n)) return formatMissing;
  const { fixedDigits } = opts;
  return new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: fixedDigits ?? 2,
    ...(fixedDigits != null ? { minimumFractionDigits: fixedDigits } : {}),
  }).format(n);
}

export type FormatSignedCurrencyOptions = FormatCurrencyOptions;

/**
 * Currency with an explicit leading "+" / "-" sign. Wraps
 * {@link formatCurrency} so leader/laggard and 1D-notional cells share one
 * rounding + sentinel contract. Zero renders without a sign.
 */
export function formatSignedCurrency(
  n: number | null | undefined,
  opts: FormatSignedCurrencyOptions = {},
): string {
  if (!isFiniteNumber(n)) return formatMissing;
  if (n === 0) return formatCurrency(0, opts);
  const sign = n > 0 ? "+" : "-";
  return `${sign}${formatCurrency(Math.abs(n), opts)}`;
}

export interface FormatPercentOptions {
  /** Multiply input by 100 first (e.g. for raw 0.42 → "42.00%"). */
  fromFraction?: boolean;
  /** Force a leading "+" / "-" sign (no leading "+" by default). */
  signed?: boolean;
  /** Decimal digits, defaults to 2. */
  digits?: number;
}

/** Format a percentage with explicit fraction-vs-percent contract. */
export function formatPercent(
  n: number | null | undefined,
  opts: FormatPercentOptions = {},
): string {
  if (!isFiniteNumber(n)) return formatMissing;
  const { fromFraction = false, signed = false, digits = 2 } = opts;
  const value = fromFraction ? n * 100 : n;
  const sign = signed && value > 0 ? "+" : "";
  return `${sign}${value.toFixed(digits)}%`;
}

/**
 * Render a number with an explicit `+` / `-` sign and fixed precision.
 * Zero renders as `"0.00"` (no sign). Used by leader/laggard cards
 * where the sign carries meaning.
 */
export function formatSignedDelta(
  n: number | null | undefined,
  digits = 2,
): string {
  if (!isFiniteNumber(n)) return formatMissing;
  if (n === 0) return (0).toFixed(digits);
  const sign = n > 0 ? "+" : "-";
  return `${sign}${Math.abs(n).toFixed(digits)}`;
}

/**
 * Adaptive price formatter — keeps precision on sub-dollar assets
 * (penny stocks, sat-denominated crypto, FX micro-pairs) without
 * collapsing them to "0.00".
 */
export function formatPrice(n: number | null | undefined): string {
  if (!isFiniteNumber(n)) return formatMissing;
  const a = Math.abs(n);
  if (a === 0) return (0).toFixed(2);
  if (a >= 1) return n.toFixed(2);
  if (a >= 0.01) return n.toFixed(4);
  if (a >= 0.0001) return n.toFixed(6);
  // Ultra-small: scientific notation keeps the magnitude readable.
  return n.toExponential(2);
}

export interface FormatNumberOptions {
  /**
   * Force a minimum number of fractional digits, so trailing zeros are kept
   * (e.g. a Sharpe ratio renders "2.10" not "2.1"). Defaults to 0 — the legacy
   * trailing-zeros-trimmed behaviour — so existing callers are unaffected.
   */
  minimumFractionDigits?: number;
}

/** Format a number with locale-en-US thousands separators, no currency. */
export function formatNumber(
  n: number | null | undefined,
  fractionDigits = 0,
  opts: FormatNumberOptions = {},
): string {
  if (!isFiniteNumber(n)) return formatMissing;
  const { minimumFractionDigits = 0 } = opts;
  return new Intl.NumberFormat("en-US", {
    maximumFractionDigits: fractionDigits,
    minimumFractionDigits,
  }).format(n);
}

/**
 * Grouped en-US number with FIXED decimals (minimum = maximum = digits), so
 * grid columns keep a stable width ("1,234.50", "0.98"). Replaces the
 * per-pane `n.toLocaleString("en-US", { minimumFractionDigits: d,
 * maximumFractionDigits: d })` re-implementations.
 */
export function formatNumberFixed(n: number, digits: number): string {
  if (!isFiniteNumber(n)) return formatMissing;
  return new Intl.NumberFormat("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(n);
}

/**
 * Fixed decimals WITHOUT thousands grouping (`toFixed` parity) for contexts
 * whose existing visible output never grouped (FX rates, ratios). Callers
 * keep their own null/finite guards; non-finite input returns the sentinel.
 */
export function formatNumberPlain(n: number, digits: number): string {
  if (!isFiniteNumber(n)) return formatMissing;
  return n.toFixed(digits);
}
