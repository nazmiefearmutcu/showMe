/**
 * Display currency: the currency money amounts are shown in.
 *
 * Amounts in showMe are USD unless a pane says otherwise. When the user picks
 * another display currency, amounts are converted with the ECB euro reference
 * rates served by GET /api/fx/rates (free, keyless, published once per working
 * day). Honesty rules:
 *   - rates older than FX_STALE_DAYS, or not loaded at all, mean the amount is
 *     shown in its source currency (USD) with the reason in the General pane;
 *   - a currency the ECB did not publish falls back to USD the same way;
 *   - nothing is invented: a missing rate is never zero.
 */
import { useSyncExternalStore } from "react";
import { sidecarFetch } from "./sidecar";

export const DISPLAY_CURRENCY_KEY = "showme.display.currency";
export const SOURCE_CURRENCY = "USD";
export const FX_STALE_DAYS = 4;
export const DISPLAY_CURRENCIES = [
  "USD",
  "EUR",
  "GBP",
  "JPY",
  "CHF",
  "CAD",
  "AUD",
  "CNY",
  "TRY",
] as const;

export interface FxRateEntry {
  rate: number;
  as_of: string;
}

/** Shape of GET /api/fx/rates. Rates are units of the currency per 1 EUR. */
export interface FxRatesResponse {
  source: string;
  base: string;
  state: "ok" | "partial" | "unavailable";
  error: string | null;
  as_of: string | null;
  fetched_at: string;
  rates: Record<string, FxRateEntry>;
  missing: string[];
}

export type FxStatus =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; table: FxRatesResponse }
  | { kind: "unavailable"; reason: string };

let status: FxStatus = { kind: "idle" };
const listeners = new Set<() => void>();
/** Bumped on every change to the saved currency or the rate table. */
let revision = 0;

function notify(): void {
  revision += 1;
  for (const cb of listeners) cb();
}

function emit(next: FxStatus): void {
  status = next;
  notify();
}

/**
 * Subscribes to changes of the display currency or the rates. Panes re-render
 * through {@link useDisplayCurrencyRevision}, so an open pane shows the new
 * currency straight away rather than on its next data load.
 */
export function subscribeDisplayCurrency(cb: () => void): () => void {
  return subscribeFxStatus(cb);
}

export function getDisplayCurrencyRevision(): number {
  return revision;
}

/** Re-renders the caller whenever the display currency or rates change. */
export function useDisplayCurrencyRevision(): number {
  return useSyncExternalStore(
    subscribeDisplayCurrency,
    getDisplayCurrencyRevision,
    getDisplayCurrencyRevision,
  );
}

/**
 * The display currency as a value, for memo dependencies. A memo that builds
 * money strings must list this in its deps, or it keeps the old currency until
 * its data changes. Re-renders the caller when the currency changes.
 */
export function useDisplayCurrency(): string {
  useDisplayCurrencyRevision();
  return readDisplayCurrency();
}

export function getFxStatus(): FxStatus {
  return status;
}

export function subscribeFxStatus(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** The saved display currency. Storage errors and unknown codes read as USD. */
export function readDisplayCurrency(): string {
  try {
    const raw =
      typeof localStorage === "undefined"
        ? null
        : localStorage.getItem(DISPLAY_CURRENCY_KEY);
    return raw && (DISPLAY_CURRENCIES as readonly string[]).includes(raw)
      ? raw
      : SOURCE_CURRENCY;
  } catch {
    return SOURCE_CURRENCY;
  }
}

export function writeDisplayCurrency(code: string): string {
  const next = (DISPLAY_CURRENCIES as readonly string[]).includes(code)
    ? code
    : SOURCE_CURRENCY;
  try {
    if (typeof localStorage !== "undefined")
      localStorage.setItem(DISPLAY_CURRENCY_KEY, next);
  } catch {
    // Blocked storage: the choice still applies for this session.
  }
  notify();
  return next;
}

/** Whole days between an ISO calendar date (YYYY-MM-DD) and `now`, or null. */
export function ageInDays(
  asOf: string | null | undefined,
  now: Date = new Date(),
): number | null {
  if (!asOf || !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return null;
  const [y, m, d] = asOf.split("-").map(Number) as [number, number, number];
  const fixing = Date.UTC(y, m - 1, d);
  if (Number.isNaN(fixing)) return null;
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.floor((today - fixing) / 86_400_000);
}

/** True when the table is usable for conversion at `now`. */
export function isFxFresh(table: FxRatesResponse, now: Date = new Date()): boolean {
  if (table.state === "unavailable") return false;
  const age = ageInDays(table.as_of, now);
  return age !== null && age >= 0 && age <= FX_STALE_DAYS;
}

/**
 * Converts a USD amount into `to`. Returns the value and the currency it is in.
 * Falls back to USD (value unchanged) whenever the rate is not usable, and says
 * so through `fallback`.
 */
export function convertFromUsd(
  amountUsd: number,
  to: string,
  table: FxRatesResponse | null,
  now: Date = new Date(),
): { value: number; currency: string; fallback: boolean } {
  if (to === SOURCE_CURRENCY)
    return { value: amountUsd, currency: SOURCE_CURRENCY, fallback: false };
  const usdFallback = { value: amountUsd, currency: SOURCE_CURRENCY, fallback: true };
  if (!table || !isFxFresh(table, now)) return usdFallback;
  const perEur = (code: string): number | null => {
    if (code === "EUR") return 1;
    const entry = table.rates[code];
    return entry && Number.isFinite(entry.rate) && entry.rate > 0 ? entry.rate : null;
  };
  const targetPerEur = perEur(to);
  const usdPerEur = perEur(SOURCE_CURRENCY);
  if (targetPerEur === null || usdPerEur === null) return usdFallback;
  // amount USD -> EUR (divide by USD per EUR) -> target (multiply by target per EUR)
  return { value: (amountUsd / usdPerEur) * targetPerEur, currency: to, fallback: false };
}

/** Converts for display using the saved currency and the loaded rates. */
export function displayAmount(amountUsd: number): {
  value: number;
  currency: string;
  fallback: boolean;
} {
  const to = readDisplayCurrency();
  if (to === SOURCE_CURRENCY)
    return { value: amountUsd, currency: SOURCE_CURRENCY, fallback: false };
  const table = status.kind === "ready" ? status.table : null;
  return convertFromUsd(amountUsd, to, table);
}

/** Human status line for the General pane. Never claims a rate it does not have. */
export function describeFxStatus(
  st: FxStatus,
  display: string,
  now: Date = new Date(),
): string {
  if (display === SOURCE_CURRENCY) return "Amounts are shown in USD, the source currency.";
  if (st.kind === "idle" || st.kind === "loading")
    return `Loading ECB rates for ${display}…`;
  if (st.kind === "unavailable")
    return `ECB rates unavailable (${st.reason}). Showing USD.`;
  const table = st.table;
  const age = ageInDays(table.as_of, now);
  if (table.state === "unavailable")
    return `ECB rates unavailable (${table.error ?? "no rates"}). Showing USD.`;
  if (!isFxFresh(table, now)) {
    return `ECB rates are from ${table.as_of ?? "an unknown date"}, older than ${FX_STALE_DAYS} days. Showing USD.`;
  }
  if (!table.rates[display] && display !== "EUR") {
    return `The ECB does not publish ${display}. Showing USD.`;
  }
  return `ECB reference rates as of ${table.as_of}${age === 0 ? " (today)" : ""}.`;
}

/** Loads the ECB rates from the sidecar. Errors become an honest unavailable state. */
export async function loadFxRates(): Promise<FxStatus> {
  emit({ kind: "loading" });
  try {
    const table = await sidecarFetch<FxRatesResponse>(
      `/api/fx/rates?currencies=${DISPLAY_CURRENCIES.join(",")}`,
    );
    emit(
      table && table.state !== "unavailable"
        ? { kind: "ready", table }
        : { kind: "unavailable", reason: table?.error ?? "the ECB returned no rates" },
    );
  } catch (err) {
    emit({
      kind: "unavailable",
      reason:
        err instanceof Error && err.message ? err.message : "the sidecar is not reachable",
    });
  }
  return status;
}

/** Rates are reloaded every 30 minutes; the backend caches them for six hours. */
const AUTO_REFRESH_MS = 30 * 60 * 1000;
let autoTimer: ReturnType<typeof setInterval> | null = null;

/** Starts the rate load and the periodic reload, once per app session. */
export function startFxAutoRefresh(): void {
  if (autoTimer) return;
  void loadFxRates();
  autoTimer = setInterval(() => {
    void loadFxRates();
  }, AUTO_REFRESH_MS);
}

/** Test seam: resets the module state. */
export function __resetFxForTests(): void {
  status = { kind: "idle" };
  listeners.clear();
  revision = 0;
}
