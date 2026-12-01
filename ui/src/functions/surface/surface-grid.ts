/**
 * Surface model builder for the IVOL pane (and any pane that reads an option chain).
 *
 * The backend (services/vol_surface.py) computes every grid from one chain
 * snapshot: IV, Black-Scholes greeks, liquidity, skew buckets and the parity
 * implied dividend. This module only validates that payload, filters it by
 * expiry range and strike window, and shapes it into the SurfaceData grid the
 * viz kit draws. It never fills a gap: a null cell stays null.
 *
 * When an older payload has no analytics block, the IV grid can still be built
 * from the raw chain cells (OTM side per strike), so the IV view keeps working.
 */
import type { SurfaceData, SurfaceZFormat } from "@/viz";

export type SurfaceKind =
  | "iv"
  | "sabr"
  | "local_vol"
  | "sabr_local_vol"
  | "delta"
  | "gamma"
  | "vega"
  | "theta"
  | "skew"
  | "liquidity"
  | "dividend";

export const SURFACE_KINDS: readonly SurfaceKind[] = [
  "iv",
  "sabr",
  "local_vol",
  "sabr_local_vol",
  "delta",
  "gamma",
  "vega",
  "theta",
  "skew",
  "liquidity",
  "dividend",
];

export const SURFACE_KIND_LABELS: Record<SurfaceKind, string> = {
  iv: "IV",
  sabr: "SABR",
  local_vol: "Local vol",
  sabr_local_vol: "SABR local vol",
  delta: "Delta",
  gamma: "Gamma",
  vega: "Vega",
  theta: "Theta",
  skew: "Skew",
  liquidity: "Liquidity",
  dividend: "Div yield",
};

export type LiquidityMetric = "volume" | "open_interest" | "spread_pct";
export const LIQUIDITY_METRICS: readonly LiquidityMetric[] = [
  "volume",
  "open_interest",
  "spread_pct",
];
export const LIQUIDITY_LABELS: Record<LiquidityMetric, string> = {
  volume: "Volume",
  open_interest: "Open interest",
  spread_pct: "Spread % of mid",
};

export type XAxis = "strike" | "moneyness";
export const X_AXIS_LABELS: Record<XAxis, string> = {
  strike: "Strike",
  moneyness: "K / S",
};

/** Expiry range id: "all", or a preset id taken from the seed (its upper bound in days). */
export type DteRange = string;
export const DTE_ALL: DteRange = "all";
export const DTE_ALL_LABEL = "All expiries";

/** One expiry preset: a DTE window in days. */
export interface DteBand {
  label: string;
  min: number;
  max: number;
}

/** Keep the finite, non-negative numbers from a seed option list, sorted and de-duplicated. */
export function numericOptions(options: readonly unknown[] | null | undefined): number[] {
  const out: number[] = [];
  for (const raw of options ?? []) {
    if (typeof raw !== "number" && !(typeof raw === "string" && raw.trim() !== "")) continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0 && !out.includes(n)) out.push(n);
  }
  return out.sort((a, b) => a - b);
}

/**
 * Expiry presets built from the IVOL seed's dte_max options (upper bounds in days). Each
 * preset runs from the previous bound plus one day, so bounds 30, 90, 365 give
 * 1-30, 31-90 and 91-365 days. Keyed by the preset id (its upper bound as text).
 */
export function dteBandsFromBounds(bounds: readonly unknown[] | null | undefined): Record<string, DteBand> {
  const out: Record<string, DteBand> = {};
  let previous = 0;
  for (const max of numericOptions(bounds)) {
    if (max <= 0) continue;
    out[String(max)] = { label: `${previous + 1}-${max} days`, min: previous + 1, max };
    previous = max;
  }
  return out;
}

/** The expiry range ids in display order: All, then each preset. */
export function dteRangeIds(bands: Record<string, DteBand>): DteRange[] {
  return [DTE_ALL, ...Object.keys(bands)];
}

/** Display label for an expiry range id. */
export function dteRangeLabel(range: DteRange, bands: Record<string, DteBand>): string {
  return range === DTE_ALL ? DTE_ALL_LABEL : (bands[range]?.label ?? DTE_ALL_LABEL);
}

/** Strike-window choices as the seed declares them (percent of spot each side; 0 = every strike). */
export type WindowPct = number;
export function windowOptionsFromSeed(options: readonly unknown[] | null | undefined): WindowPct[] {
  return numericOptions(options);
}

/** A seed default number, or the fallback when the seed declares none. */
export function numericDefault(raw: unknown, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
}

export const SKEW_BUCKETS = ["10P", "25P", "ATM", "25C", "10C"] as const;
export type SkewBucket = (typeof SKEW_BUCKETS)[number];

export const GRID_KEYS = [
  "iv",
  "sabr_iv",
  "local_vol",
  "sabr_local_vol",
  "delta",
  "gamma",
  "vega",
  "theta",
  "liquidity_volume",
  "liquidity_open_interest",
  "liquidity_spread_pct",
] as const;
export type GridKey = (typeof GRID_KEYS)[number];

export interface AnalyticsExpiry {
  expiry: string;
  dte: number;
  t: number;
}

export interface SkewRow {
  expiry: string;
  dte: number;
  buckets: Record<SkewBucket, number | null>;
  risk_reversal_25d: number | null;
  butterfly_25d: number | null;
  put_points: number;
  call_points: number;
}

export interface DividendRow {
  expiry: string;
  dte: number;
  q: number | null;
  q_stdev: number | null;
  strikes_used: number;
}

export interface SabrFit {
  expiry: string;
  dte: number;
  status: string;
  n_points: number;
  alpha: number | null;
  /** Fitted beta in [0, 1]; null when no fit ran. */
  beta: number | null;
  /** True when beta was fitted; false when it was held at a given value. */
  beta_fitted: boolean;
  /** True when the fitted beta sits at 0 or 1 (within tolerance): the smile does not pin it. */
  beta_at_bound: boolean | null;
  rho: number | null;
  nu: number | null;
  rmse: number | null;
  max_abs_error: number | null;
  residuals: { strike: number; residual: number }[];
  /** "good" when the RMSE is within max_rmse, "poor" above it; null when no fit ran. */
  quality: "good" | "poor" | null;
  /** Strikes in the moneyness band before the liquidity filter. */
  n_observed: number;
  /** Open-interest floor applied to the fit; null when no open interest was supplied. */
  min_open_interest: number | null;
  /** RMSE threshold in vol units (0.02 = 2 vol points). */
  max_rmse: number | null;
  /** Strikes left out of the fit for liquidity, with the reason. */
  excluded_low_oi: SabrExcludedStrike[];
}

export interface SabrExcludedStrike {
  strike: number;
  open_interest: number | null;
  reason: string;
}

export interface SurfaceAnalytics {
  status: string;
  spot: number;
  risk_free: number | null;
  dividend_yield_input: number | null;
  strikes: number[];
  expiries: AnalyticsExpiry[];
  grids: Partial<Record<GridKey, (number | null)[][]>>;
  skew: SkewRow[];
  implied_dividend: DividendRow[];
  methods: Record<string, string>;
  sabr: SabrFit[];
}

/** One chain cell as the pane already normalises it (strike, side and decimal vol). */
export interface ChainCell {
  expiry: string;
  strike?: number;
  side?: "CALL" | "PUT";
  vol: number;
}

export interface GridModel {
  strikes: number[];
  expiries: { expiry: string; dte: number | null }[];
  z: (number | null)[][];
}

const finiteOrNull = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

/** Days from `nowMs` to a YYYY-MM-DD expiry, or null when the label is not a date. */
export function dteFromExpiry(expiry: string, nowMs: number): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiry);
  if (!m) return null;
  const expMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (!Number.isFinite(expMs)) return null;
  const today = new Date(nowMs);
  const todayMs = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return Math.round((expMs - todayMs) / 86_400_000);
}

/**
 * Validate the analytics block defensively. Grids whose shape does not match the
 * expiry and strike axes are dropped (a grid that cannot be placed is a gap).
 */
export function parseSurfaceAnalytics(raw: unknown): SurfaceAnalytics | null {
  if (!raw || typeof raw !== "object") return null;
  const a = raw as Record<string, unknown>;
  const axes = a.axes as Record<string, unknown> | undefined;
  const strikes = Array.isArray(axes?.strikes)
    ? (axes!.strikes as unknown[]).map(finiteOrNull).filter((v): v is number => v !== null)
    : [];
  const expiries: AnalyticsExpiry[] = Array.isArray(axes?.expiries)
    ? (axes!.expiries as unknown[]).flatMap((e) => {
        const r = e as Record<string, unknown>;
        const dte = finiteOrNull(r?.dte);
        if (typeof r?.expiry !== "string" || dte === null) return [];
        return [{ expiry: r.expiry, dte, t: finiteOrNull(r.t) ?? dte / 365 }];
      })
    : [];
  const grids: Partial<Record<GridKey, (number | null)[][]>> = {};
  const rawGrids = (a.grids ?? {}) as Record<string, unknown>;
  for (const key of GRID_KEYS) {
    const g = rawGrids[key];
    if (!Array.isArray(g) || g.length !== expiries.length) continue;
    const ok = g.every((line) => Array.isArray(line) && line.length === strikes.length);
    if (!ok) continue;
    grids[key] = (g as unknown[][]).map((line) => line.map(finiteOrNull));
  }
  const skew = Array.isArray(a.skew)
    ? (a.skew as Record<string, unknown>[]).flatMap((r) => {
        const dte = finiteOrNull(r?.dte);
        if (typeof r?.expiry !== "string" || dte === null) return [];
        const b = (r.buckets ?? {}) as Record<string, unknown>;
        const buckets = Object.fromEntries(
          SKEW_BUCKETS.map((k) => [k, finiteOrNull(b[k])]),
        ) as Record<SkewBucket, number | null>;
        return [
          {
            expiry: r.expiry,
            dte,
            buckets,
            risk_reversal_25d: finiteOrNull(r.risk_reversal_25d),
            butterfly_25d: finiteOrNull(r.butterfly_25d),
            put_points: finiteOrNull(r.put_points) ?? 0,
            call_points: finiteOrNull(r.call_points) ?? 0,
          },
        ];
      })
    : [];
  const implied_dividend = Array.isArray(a.implied_dividend)
    ? (a.implied_dividend as Record<string, unknown>[]).flatMap((r) => {
        const dte = finiteOrNull(r?.dte);
        if (typeof r?.expiry !== "string" || dte === null) return [];
        return [
          {
            expiry: r.expiry,
            dte,
            q: finiteOrNull(r.q),
            q_stdev: finiteOrNull(r.q_stdev),
            strikes_used: finiteOrNull(r.strikes_used) ?? 0,
          },
        ];
      })
    : [];
  return {
    status: typeof a.status === "string" ? a.status : "unknown",
    spot: finiteOrNull(a.spot) ?? 0,
    risk_free: finiteOrNull(a.risk_free),
    dividend_yield_input: finiteOrNull(a.dividend_yield_input),
    strikes,
    expiries,
    grids,
    skew,
    implied_dividend,
    methods: (a.methods ?? {}) as Record<string, string>,
    sabr: parseSabr(a.sabr),
  };
}

function parseSabr(raw: unknown): SabrFit[] {
  if (!Array.isArray(raw)) return [];
  return (raw as Record<string, unknown>[]).flatMap((r) => {
    const dte = finiteOrNull(r?.dte);
    if (typeof r?.expiry !== "string" || dte === null) return [];
    const residuals = Array.isArray(r.residuals)
      ? (r.residuals as Record<string, unknown>[]).flatMap((x) => {
          const strike = finiteOrNull(x?.strike);
          const residual = finiteOrNull(x?.residual);
          return strike === null || residual === null ? [] : [{ strike, residual }];
        })
      : [];
    return [
      {
        expiry: r.expiry,
        dte,
        status: typeof r.status === "string" ? r.status : "unknown",
        n_points: finiteOrNull(r.n_points) ?? 0,
        alpha: finiteOrNull(r.alpha),
        beta: finiteOrNull(r.beta),
        beta_fitted: r.beta_fitted !== false,
        beta_at_bound: typeof r.beta_at_bound === "boolean" ? r.beta_at_bound : null,
        rho: finiteOrNull(r.rho),
        nu: finiteOrNull(r.nu),
        rmse: finiteOrNull(r.rmse),
        max_abs_error: finiteOrNull(r.max_abs_error),
        residuals,
        quality: r.quality === "good" || r.quality === "poor" ? r.quality : null,
        n_observed: finiteOrNull(r.n_observed) ?? finiteOrNull(r.n_points) ?? 0,
        min_open_interest: finiteOrNull(r.min_open_interest),
        max_rmse: finiteOrNull(r.max_rmse),
        excluded_low_oi: parseExcluded(r.excluded_low_oi),
      },
    ];
  });
}

function parseExcluded(raw: unknown): SabrExcludedStrike[] {
  if (!Array.isArray(raw)) return [];
  return (raw as Record<string, unknown>[]).flatMap((x) => {
    const strike = finiteOrNull(x?.strike);
    if (strike === null) return [];
    return [
      {
        strike,
        open_interest: finiteOrNull(x.open_interest),
        reason: typeof x.reason === "string" ? x.reason : "excluded",
      },
    ];
  });
}

/** The IV grid built from raw chain cells: the OTM side per (expiry, strike). */
export function ivGridFromCells(
  cells: ChainCell[],
  spot: number | null,
  nowMs: number,
): GridModel | null {
  const otm = new Map<string, { expiry: string; strike: number; vol: number }>();
  for (const c of cells) {
    if (typeof c.strike !== "number" || !Number.isFinite(c.strike) || c.strike <= 0)
      continue;
    if (!Number.isFinite(c.vol) || c.vol <= 0) continue;
    if (spot != null && spot > 0) {
      const wanted = c.strike >= spot ? "CALL" : "PUT";
      if (c.side !== wanted) continue;
    } else if (!c.side) {
      continue;
    }
    otm.set(`${c.expiry}|${c.strike}`, { expiry: c.expiry, strike: c.strike, vol: c.vol });
  }
  if (otm.size === 0) return null;
  const strikeSet = new Set<number>();
  const expiryOrder: string[] = [];
  for (const v of otm.values()) {
    strikeSet.add(v.strike);
    if (!expiryOrder.includes(v.expiry)) expiryOrder.push(v.expiry);
  }
  const strikes = [...strikeSet].sort((a, b) => a - b);
  const expiries = expiryOrder
    .map((expiry) => ({ expiry, dte: dteFromExpiry(expiry, nowMs) }))
    .sort((a, b) => (a.dte ?? Infinity) - (b.dte ?? Infinity));
  const z = expiries.map((e) =>
    strikes.map((k) => otm.get(`${e.expiry}|${k}`)?.vol ?? null),
  );
  return { strikes, expiries, z };
}

export function gridFromAnalytics(a: SurfaceAnalytics, key: GridKey): GridModel | null {
  const z = a.grids[key];
  if (!z) return null;
  return {
    strikes: a.strikes,
    expiries: a.expiries.map((e) => ({ expiry: e.expiry, dte: e.dte })),
    z,
  };
}

/** Keep expiries in the DTE range and strikes inside the window. Empty axes are returned as-is. */
export function filterGrid(
  model: GridModel,
  opts: { dte: DteRange; windowPct: number; spot: number | null; bands?: Record<string, DteBand> },
): GridModel {
  const keepExpiry = model.expiries.map((e) =>
    e.dte == null ? opts.dte === DTE_ALL : inDteRange(e.dte, opts.dte, opts.bands),
  );
  const keepStrike = model.strikes.map((k) => {
    if (!(opts.windowPct > 0) || opts.spot == null || !(opts.spot > 0)) return true;
    return Math.abs(k / opts.spot - 1) <= opts.windowPct / 100 + 1e-9;
  });
  const strikes = model.strikes.filter((_, i) => keepStrike[i]);
  const expiries = model.expiries.filter((_, i) => keepExpiry[i]);
  const z = model.z
    .filter((_, i) => keepExpiry[i])
    .map((line) => line.filter((_, j) => keepStrike[j]));
  return { strikes, expiries, z };
}

const Z_FORMAT: Record<
  GridKey | "skew" | "dividend",
  { label: string; fmt: SurfaceZFormat }
> = {
  iv: { label: "IV", fmt: { multiplier: 100, suffix: "%", decimals: 1 } },
  sabr_iv: { label: "SABR fitted IV", fmt: { multiplier: 100, suffix: "%", decimals: 1 } },
  local_vol: { label: "Local vol (Dupire)", fmt: { multiplier: 100, suffix: "%", decimals: 1 } },
  sabr_local_vol: {
    label: "SABR local vol (Dupire on SABR, approx.)",
    fmt: { multiplier: 100, suffix: "%", decimals: 1 },
  },
  delta: { label: "Delta", fmt: { decimals: 3 } },
  gamma: { label: "Gamma", fmt: { decimals: 4 } },
  vega: { label: "Vega (per vol point)", fmt: { decimals: 3 } },
  theta: { label: "Theta (per day)", fmt: { decimals: 3 } },
  liquidity_volume: { label: "Volume", fmt: { decimals: 0 } },
  liquidity_open_interest: { label: "Open interest", fmt: { decimals: 0 } },
  liquidity_spread_pct: { label: "Spread % of mid", fmt: { suffix: "%", decimals: 1 } },
  skew: { label: "IV", fmt: { multiplier: 100, suffix: "%", decimals: 1 } },
  dividend: {
    label: "Implied dividend yield",
    fmt: { multiplier: 100, suffix: "%", decimals: 2 },
  },
};

export function gridKeyFor(kind: SurfaceKind, liquidity: LiquidityMetric): GridKey | null {
  switch (kind) {
    case "sabr":
      return "sabr_iv";
    case "local_vol":
      return "local_vol";
    case "sabr_local_vol":
      return "sabr_local_vol";
    case "iv":
    case "delta":
    case "gamma":
    case "vega":
    case "theta":
      return kind;
    case "liquidity":
      return liquidity === "volume"
        ? "liquidity_volume"
        : liquidity === "open_interest"
          ? "liquidity_open_interest"
          : "liquidity_spread_pct";
    default:
      return null;
  }
}

export interface SurfaceBuildInput {
  kind: SurfaceKind;
  analytics: SurfaceAnalytics | null;
  cells: ChainCell[];
  spot: number | null;
  liquidity: LiquidityMetric;
  xAxis: XAxis;
  dte: DteRange;
  /** Expiry presets from the seed (see dteBandsFromBounds). "all" needs none. */
  bands?: Record<string, DteBand>;
  windowPct: number;
  nowMs: number;
}

export interface SurfaceBuild {
  data: SurfaceData | null;
  /** Why no grid is drawn, stated in words (null when a grid is drawn). */
  reason: string | null;
  strikes: number;
  expiries: number;
  /** Backend method note for the chosen surface, when one exists. */
  method: string | null;
}

const NONE: Pick<SurfaceBuild, "strikes" | "expiries" | "method"> = {
  strikes: 0,
  expiries: 0,
  method: null,
};

function labelOf(e: { expiry: string; dte: number | null }): string {
  return e.dte == null ? e.expiry : `${e.expiry} (${e.dte}d)`;
}

/** Build the SurfaceData grid for the chosen surface, or the reason it cannot be drawn. */
export function buildSurface(input: SurfaceBuildInput): SurfaceBuild {
  const { kind, analytics, spot, nowMs } = input;
  if (kind === "skew") {
    const rows = (analytics?.skew ?? []).filter((r) => inDteRange(r.dte, input.dte, input.bands));
    if (!analytics)
      return {
        data: null,
        reason: "Skew needs the provider analytics block; none came back.",
        ...NONE,
      };
    if (rows.length === 0) {
      return {
        data: null,
        reason: "No expiry in the selected range has a skew point.",
        ...NONE,
      };
    }
    const data: SurfaceData = {
      x: SKEW_BUCKETS.map((_, i) => i),
      y: rows.map((_, i) => i),
      z: rows.map((r) => SKEW_BUCKETS.map((b) => r.buckets[b])),
      xLabel: "Delta bucket",
      yLabel: "Expiry",
      zLabel: Z_FORMAT.skew.label,
      xTickLabels: [...SKEW_BUCKETS],
      yTickLabels: rows.map((r) => `${r.expiry} (${r.dte}d)`),
      zFormat: Z_FORMAT.skew.fmt,
    };
    const front = rows[0];
    const rr = front.risk_reversal_25d;
    const bf = front.butterfly_25d;
    return {
      data,
      reason: null,
      strikes: SKEW_BUCKETS.length,
      expiries: rows.length,
      method:
        `${analytics.methods.skew ?? ""}` +
        (rr != null || bf != null
          ? ` Front ${front.expiry}: RR ${fmtPct(rr)}, BF ${fmtPct(bf)}.`
          : ""),
    };
  }

  if (kind === "dividend") {
    const rows = (analytics?.implied_dividend ?? []).filter((r) =>
      inDteRange(r.dte, input.dte, input.bands),
    );
    if (!analytics)
      return {
        data: null,
        reason: "Implied dividend needs the provider analytics block; none came back.",
        ...NONE,
      };
    const priced = rows.filter((r) => r.q != null);
    if (priced.length === 0) {
      return {
        data: null,
        reason:
          "No expiry has a call and put priced at the same strike within 10% of spot.",
        ...NONE,
      };
    }
    const data: SurfaceData = {
      x: [0],
      y: rows.map((_, i) => i),
      z: rows.map((r) => [r.q]),
      xLabel: "Parity",
      yLabel: "Expiry",
      zLabel: Z_FORMAT.dividend.label,
      xTickLabels: ["implied q"],
      yTickLabels: rows.map((r) => `${r.expiry} (${r.dte}d, ${r.strikes_used} strikes)`),
      zFormat: Z_FORMAT.dividend.fmt,
    };
    return {
      data,
      reason: null,
      strikes: 1,
      expiries: rows.length,
      method: analytics.methods.implied_dividend ?? null,
    };
  }

  const key = gridKeyFor(kind, input.liquidity);
  if (!key) return { data: null, reason: "Unknown surface.", ...NONE };
  let model: GridModel | null = null;
  if (analytics) model = gridFromAnalytics(analytics, key);
  if (!model && key === "iv") model = ivGridFromCells(input.cells, spot, nowMs);
  if (!model) {
    return {
      data: null,
      reason: analytics
        ? `The provider did not return a ${Z_FORMAT[key].label.toLowerCase()} grid for this chain.`
        : "No option chain came back, so there is nothing to grid.",
      ...NONE,
    };
  }
  const filtered = filterGrid(model, {
    dte: input.dte,
    windowPct: input.windowPct,
    spot,
    bands: input.bands,
  });
  if (filtered.strikes.length === 0 || filtered.expiries.length === 0) {
    return {
      data: null,
      reason: "No cells are left after the expiry and strike filters. Widen the range.",
      ...NONE,
    };
  }
  const moneyness = input.xAxis === "moneyness" && spot != null && spot > 0;
  const data: SurfaceData = {
    x: moneyness ? filtered.strikes.map((k) => k / spot!) : filtered.strikes,
    y: filtered.expiries.map((_, i) => i),
    z: filtered.z,
    xLabel: moneyness ? X_AXIS_LABELS.moneyness : X_AXIS_LABELS.strike,
    yLabel: "Expiry",
    zLabel: Z_FORMAT[key].label,
    yTickLabels: filtered.expiries.map(labelOf),
    zFormat: Z_FORMAT[key].fmt,
  };
  return {
    data,
    reason: null,
    strikes: filtered.strikes.length,
    expiries: filtered.expiries.length,
    method:
      analytics?.methods[key] ??
      (key === "iv" ? "IV of the OTM side per strike (fallback from chain cells)." : null),
  };
}

/**
 * True when an expiry's days-to-expiry sits inside the chosen range. "all" keeps every
 * expiry; an id with no band in the seed-derived table keeps none (nothing is guessed).
 */
function inDteRange(dte: number, range: DteRange, bands: Record<string, DteBand> | undefined): boolean {
  if (range === DTE_ALL) return true;
  const band = bands?.[range];
  return band != null && dte >= band.min && dte <= band.max;
}

function fmtPct(v: number | null): string {
  return v == null ? "n/a" : `${(v * 100).toFixed(2)}%`;
}
