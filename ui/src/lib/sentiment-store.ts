/**
 * Market-mood store for the Welcome dashboard gauge.
 *
 * Reads the CNN Fear & Greed reading through `GET /api/sentiment/market-gauge`
 * (backend route proxying awareness-markets). The store never fabricates a
 * value:
 *  - `ok: true` with a finite score in [0, 100] sets `gauge`;
 *  - `ok: false` (or a malformed body) clears `gauge` and keeps the backend
 *    `reason` in `unavailableReason`, so the gauge shows no number;
 *  - a transport failure keeps the last good `gauge` and sets `error`.
 *
 * Concurrency rule: a fresh `refresh` cancels any in-flight one; the last
 * caller wins.
 */
import { create } from "zustand";
import { sidecarFetch } from "./sidecar";

export const MARKET_GAUGE_PATH = "/api/sentiment/market-gauge";

/** A reading older than this is still shown, but flagged as stale. */
export const MARKET_GAUGE_STALE_MS = 36 * 60 * 60 * 1000;

/** Provider health behind a CNN reading Awareness reports down or degraded (M-6). */
export interface MarketGaugeProviderStatus {
  provider: string | null;
  status: string | null;
  last_error: string | null;
}

export interface MarketGauge {
  score: number;
  rating: string | null;
  as_of: string;
  previous_close: number | null;
  source: string | null;
  /** True when the CNN provider is degraded or down: the value may not be current. */
  stale: boolean;
  providerStatus: MarketGaugeProviderStatus | null;
  /** Crypto Fear & Greed for the footnote; null when Awareness has none. */
  cryptoScore: number | null;
  cryptoRating: string | null;
  /**
   * Awareness regime from the same route: an accepted regime, a non-ok reason, or
   * null/absent when the route has no regime key (optional so older readings still type-check).
   */
  regime?: GaugeRegime | null;
}

/** Crypto sub-score of the regime (BTC or ETH). */
export interface GaugeRegimeCrypto {
  score: number | null;
  label: string | null;
}

/** Awareness regime as the market-gauge route returns it (`regime` key). */
export type GaugeRegime =
  | {
      ok: true;
      score: number;
      label: string | null;
      components_used: number | null;
      components_total: number | null;
      crypto: Partial<Record<"BTC" | "ETH", GaugeRegimeCrypto>>;
      source: string | null;
      generated_at: string | null;
      notes: string[];
    }
  | { ok: false; reason: string | null };

/** Wire shape of the route's `regime` key. */
export interface GaugeRegimeResponse {
  ok?: boolean;
  score?: number | null;
  label?: string | null;
  components_used?: number | null;
  components_total?: number | null;
  crypto?: Partial<Record<"BTC" | "ETH", { score?: number | null; label?: string | null } | null>> | null;
  source?: string | null;
  generated_at?: string | null;
  notes?: unknown;
  reason?: string | null;
}

/** Wire shape of `/api/sentiment/market-gauge` (see showme-payload-contract). */
export interface MarketGaugeResponse {
  regime?: GaugeRegimeResponse | null;
  ok?: boolean;
  score?: number | null;
  rating?: string | null;
  as_of?: string | null;
  previous_close?: number | null;
  source?: string | null;
  reason?: string | null;
  stale?: boolean | null;
  provider_status?: {
    provider?: string | null;
    status?: string | null;
    last_error?: string | null;
  } | null;
  crypto_score?: number | null;
  crypto_rating?: string | null;
}

interface SentimentStoreShape {
  /** Last accepted reading. `null` until one arrives or after `ok: false`. */
  gauge: MarketGauge | null;
  /** Backend reason for the current `ok: false` answer (verbatim). */
  unavailableReason: string | null;
  /** The regime key of a refused answer (ok:false gauge), or null when none came. */
  unavailableRegime: GaugeRegime | null;
  loading: boolean;
  /** Transport-level failure text; cleared by the next answered request. */
  error: string | null;
  /** When the last accepted reading arrived on this client. */
  lastUpdated: Date | null;
  /** in-flight controller so a new refresh aborts the previous one */
  _inflight: AbortController | null;

  refresh: () => Promise<void>;
}

function finiteOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function stringOrNull(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v : null;
}

/**
 * Validates the route's `regime` key. Pure, exported for tests. Absent input
 * gives null; `ok: false` keeps the backend reason; an ok regime without a
 * finite 0-100 score is treated as not ok, never as a value.
 */
export function parseGaugeRegime(raw: GaugeRegimeResponse | null | undefined): GaugeRegime | null {
  if (!raw || typeof raw !== "object") return null;
  if (raw.ok !== true) {
    return { ok: false, reason: stringOrNull(raw.reason) };
  }
  const score = raw.score;
  if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 100) {
    // No invented cause: the backend's own reason when it sent one, otherwise null.
    return { ok: false, reason: stringOrNull(raw.reason) };
  }
  const crypto: Partial<Record<"BTC" | "ETH", GaugeRegimeCrypto>> = {};
  for (const key of ["BTC", "ETH"] as const) {
    const c = raw.crypto?.[key];
    if (c && typeof c === "object") {
      crypto[key] = { score: finiteOrNull(c.score), label: stringOrNull(c.label) };
    }
  }
  return {
    ok: true,
    score,
    label: stringOrNull(raw.label),
    components_used: finiteOrNull(raw.components_used),
    components_total: finiteOrNull(raw.components_total),
    crypto,
    source: stringOrNull(raw.source),
    generated_at: stringOrNull(raw.generated_at),
    notes: Array.isArray(raw.notes)
      ? raw.notes.filter((n): n is string => typeof n === "string" && n.trim() !== "")
      : [],
  };
}

/**
 * Validates a route answer. Pure, exported for tests. A refused answer keeps
 * the route's `regime` key when it carries one, so the regime's own reason can
 * still be shown next to the missing gauge.
 */
export function parseMarketGauge(
  raw: MarketGaugeResponse | null | undefined,
): { gauge: MarketGauge } | { reason: string; regime: GaugeRegime | null } {
  const regime = raw && typeof raw === "object" ? parseGaugeRegime(raw.regime) : null;
  if (!raw || typeof raw !== "object") {
    return { reason: "Market gauge unavailable", regime };
  }
  if (raw.ok !== true) {
    const reason = typeof raw.reason === "string" && raw.reason.trim() ? raw.reason : null;
    return { reason: reason ?? "Market gauge unavailable", regime };
  }
  const score = raw.score;
  const asOf = raw.as_of;
  if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 100) {
    return { reason: "Market gauge payload had no valid score", regime };
  }
  if (typeof asOf !== "string" || Number.isNaN(Date.parse(asOf))) {
    return { reason: "Market gauge payload had no valid timestamp", regime };
  }
  const prev = raw.previous_close;
  const ps = raw.provider_status;
  const cryptoScore = raw.crypto_score;
  return {
    gauge: {
      score,
      rating: typeof raw.rating === "string" && raw.rating ? raw.rating : null,
      as_of: asOf,
      previous_close: typeof prev === "number" && Number.isFinite(prev) ? prev : null,
      source: typeof raw.source === "string" && raw.source ? raw.source : null,
      stale: raw.stale === true,
      providerStatus:
        ps && typeof ps === "object"
          ? {
              provider: typeof ps.provider === "string" ? ps.provider : null,
              status: typeof ps.status === "string" ? ps.status : null,
              last_error: typeof ps.last_error === "string" ? ps.last_error : null,
            }
          : null,
      cryptoScore:
        typeof cryptoScore === "number" && Number.isFinite(cryptoScore)
          ? cryptoScore
          : null,
      cryptoRating:
        typeof raw.crypto_rating === "string" && raw.crypto_rating
          ? raw.crypto_rating
          : null,
      regime: parseGaugeRegime(raw.regime),
    },
  };
}

/** True when the reading is older than {@link MARKET_GAUGE_STALE_MS}. */
export function isGaugeStale(asOf: string, nowMs: number = Date.now()): boolean {
  const t = Date.parse(asOf);
  if (Number.isNaN(t)) return true;
  return nowMs - t > MARKET_GAUGE_STALE_MS;
}

export const useSentimentStore = create<SentimentStoreShape>((set, get) => ({
  gauge: null,
  unavailableReason: null,
  unavailableRegime: null,
  loading: false,
  error: null,
  lastUpdated: null,
  _inflight: null,

  refresh: async () => {
    const prev = get()._inflight;
    if (prev) prev.abort();
    const controller = new AbortController();
    set({ loading: true, _inflight: controller });

    try {
      const raw = await sidecarFetch<MarketGaugeResponse>(MARKET_GAUGE_PATH, {
        signal: controller.signal,
      });
      // A newer refresh started while we waited: drop this answer.
      if (controller.signal.aborted) return;

      const parsed = parseMarketGauge(raw);
      if ("gauge" in parsed) {
        set({
          gauge: parsed.gauge,
          unavailableReason: null,
          unavailableRegime: null,
          error: null,
          loading: false,
          lastUpdated: new Date(),
          _inflight: null,
        });
      } else {
        set({
          gauge: null,
          unavailableReason: parsed.reason,
          unavailableRegime: parsed.regime,
          error: null,
          loading: false,
          _inflight: null,
        });
      }
    } catch (e) {
      // AbortError = a newer refresh raced us; not a user-visible error.
      if (controller.signal.aborted || (e as Error)?.name === "AbortError") {
        if (get()._inflight === controller) set({ _inflight: null });
        return;
      }
      set({
        loading: false,
        error: e instanceof Error ? e.message : String(e),
        _inflight: null,
      });
    }
  },
}));
