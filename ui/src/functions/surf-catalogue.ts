/**
 * SURF — pure helpers for the Surface Catalogue pane.
 *
 * The catalogue itself comes from the backend (SURF with surface=catalogue), so
 * the list of surfaces, their tiers and views have one source of truth. This
 * module holds the static shape of those payloads, the category grouping, the
 * honest tier labels, and the mapping from a backend surface grid to the viz
 * kit's SurfaceData. Nothing here invents numbers: a null cell stays null.
 */
import type { SurfaceData, SurfaceViewId } from "@/viz";

export const SURF_CATEGORIES = [
  "Volatility",
  "Rates",
  "Credit",
  "Commodities",
  "FX",
  "Risk",
  "Custom",
] as const;
export type SurfCategory = (typeof SURF_CATEGORIES)[number];

export type SurfTier = "live" | "computed" | "reference" | "user" | "unavailable";

export interface SurfCatalogueEntry {
  id: string;
  title: string;
  category: string;
  description: string;
  views: string[];
  tier: SurfTier | string;
  source: string | null;
  function: string | null;
  needs: string | null;
}

/** Surfaces the SURF function computes itself (their `function` is SURF). */
export const SURF_COMPUTED_IDS = [
  "policy_path",
  "oas",
  "realised_vol",
  "realised_vol_roots",
  "forward_curve",
  "crack_crush",
  "fx_forward_points",
  "basket_var",
  "rolling_beta",
  "rolling_drawdown",
  "pca",
  "stress_pnl",
  "custom_csv",
  "ois_basis",
  "country_yields",
  "xccy_basis",
] as const;

/**
 * Licensed-feed surfaces (NO FEED tier) that a user's own CSV can still draw. The live
 * feed is never invented; the pane offers the import, badged USER CSV.
 */
export const SURF_CSV_ONLY_IDS = [
  "vol_cube_equity",
  "cds_curve",
  "swaption_vol",
  "capfloor_vol",
  "credit_transition",
  "recovery_rates",
] as const;

export const SURF_ROOTS = ["CL", "NG", "GC", "ZC", "ZS", "RB", "HO"] as const;
export const SURF_SPREADS = ["crack321", "crush"] as const;
export const SURF_METHODS = ["historical", "parametric"] as const;
/** FX pairs the implied cross-currency basis supports (matches the backend FX_PAIRS). */
export const XCCY_PAIR_OPTIONS = ["EURUSD", "GBPUSD", "AUDUSD", "USDJPY", "USDCAD", "USDCHF"] as const;

export const SURF_TIER_LABEL: Record<SurfTier, string> = {
  live: "LIVE",
  computed: "COMPUTED",
  reference: "REFERENCE",
  user: "USER CSV",
  unavailable: "NO FEED",
};

export const SURF_VIEW_LABEL: Record<SurfaceViewId, string> = {
  "3d": "3D",
  heat: "Heat",
  lines: "Lines",
  table: "Table",
};

const VIEW_ORDER: readonly SurfaceViewId[] = ["3d", "heat", "lines", "table"];

/** Views a surface supports, in the viz kit's order, limited to known ids. */
export function supportedViews(entry: Pick<SurfCatalogueEntry, "views">): SurfaceViewId[] {
  const known = new Set<string>(entry.views ?? []);
  return VIEW_ORDER.filter((v) => known.has(v));
}

/**
 * Coerce a requested view to one the surface supports (the Fincept rule):
 * keep the request when supported, otherwise the first supported view, or
 * null when the surface has no surface view at all.
 */
export function resolveView(
  requested: SurfaceViewId | null | undefined,
  views: readonly SurfaceViewId[],
): SurfaceViewId | null {
  if (requested && views.includes(requested)) return requested;
  if (views.includes("heat")) return "heat";
  return views[0] ?? null;
}

/** Group catalogue entries under the fixed category order; unknown categories go last. */
export function groupSurfaces(
  entries: readonly SurfCatalogueEntry[],
): Array<{ category: string; surfaces: SurfCatalogueEntry[] }> {
  const known = SURF_CATEGORIES as readonly string[];
  const groups = known.map((category) => ({
    category,
    surfaces: entries.filter((e) => e.category === category),
  }));
  const extra = [...new Set(entries.map((e) => e.category))].filter(
    (c) => !known.includes(c),
  );
  for (const category of extra) {
    groups.push({ category, surfaces: entries.filter((e) => e.category === category) });
  }
  return groups;
}

/** Surface grid as the backend returns it (z[y][x], labels, numeric axes). */
export interface SurfGrid {
  x: number[];
  y: number[];
  x_labels: string[];
  y_labels: string[];
  z: (number | null)[][];
}

export interface SurfGridLabels {
  xLabel: string;
  yLabel: string;
  zLabel: string;
  unit?: string;
}

/** Count finite cells; gaps are the null entries and are never counted as values. */
export function gridCounts(grid: SurfGrid | null | undefined): {
  finite: number;
  total: number;
} {
  if (!grid) return { finite: 0, total: 0 };
  let finite = 0;
  let total = 0;
  for (const row of grid.z) {
    for (const v of row) {
      total += 1;
      if (typeof v === "number" && Number.isFinite(v)) finite += 1;
    }
  }
  return { finite, total };
}

/**
 * Build the viz kit's SurfaceData from a backend grid. Returns null when the
 * grid has no finite cell, so the caller shows an honest empty state instead of
 * a blank chart. Axis labels come from the backend; numeric axes are positions.
 */
export function toSurfaceData(
  grid: SurfGrid | null | undefined,
  labels: SurfGridLabels,
): SurfaceData | null {
  if (!grid || gridCounts(grid).finite === 0) return null;
  const z = grid.z.map((row) =>
    row.map((v) => (typeof v === "number" && Number.isFinite(v) ? v : null)),
  );
  return {
    x: grid.x.length === grid.x_labels.length ? grid.x : grid.x_labels.map((_, i) => i),
    y: grid.y.length === grid.y_labels.length ? grid.y : grid.y_labels.map((_, i) => i),
    z,
    xLabel: labels.xLabel,
    yLabel: labels.yLabel,
    zLabel: labels.zLabel,
    xTickLabels: grid.x_labels,
    yTickLabels: grid.y_labels,
    zFormat: labels.unit
      ? { suffix: labels.unit.startsWith("%") ? "%" : undefined, decimals: 2 }
      : { decimals: 2 },
  };
}

/**
 * Scenario P&L bars, worst first. A scenario with no priced position is a gap: it is
 * listed last with a null value, never drawn as zero.
 */
export function sortedPnlBars(totals: Record<string, number | null | undefined>): {
  categories: string[];
  values: (number | null)[];
} {
  const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  const rows = Object.entries(totals);
  const priced = rows
    .filter((r): r is [string, number] => finite(r[1]))
    .sort((a, b) => a[1] - b[1]);
  const gaps: Array<[string, null]> = rows
    .filter(([, v]) => !finite(v))
    .map(([k]) => [k, null]);
  const all: Array<[string, number | null]> = [...priced, ...gaps];
  return {
    categories: all.map(([k]) => k),
    values: all.map(([, v]) => v),
  };
}

/** Per-surface axis and value labels for the viz kit (keyed by surface id). */
export const SURF_AXES: Record<string, SurfGridLabels> = {
  oas: { xLabel: "Date", yLabel: "Rating", zLabel: "OAS", unit: "bp" },
  forward_curve: {
    xLabel: "Contract month",
    yLabel: "Settlement date",
    zLabel: "Settlement",
    unit: "$",
  },
  crack_crush: { xLabel: "Date", yLabel: "Series", zLabel: "Spread", unit: "$" },
  realised_vol: { xLabel: "Date", yLabel: "Window", zLabel: "Realised vol", unit: "%" },
  realised_vol_roots: { xLabel: "Window", yLabel: "Root", zLabel: "Realised vol", unit: "%" },
  policy_path: { xLabel: "Date", yLabel: "Contract", zLabel: "Implied rate", unit: "%" },
  fx_forward_points: {
    xLabel: "Date",
    yLabel: "Pair",
    zLabel: "3M forward points",
    unit: "pips",
  },
  fx_forward_points_tenor: {
    xLabel: "Tenor",
    yLabel: "Pair",
    zLabel: "CIP forward points",
    unit: "pips",
  },
  basket_var: { xLabel: "Horizon (days)", yLabel: "Confidence", zLabel: "VaR", unit: "%" },
  rolling_beta: { xLabel: "End date", yLabel: "Window", zLabel: "Beta", unit: "β" },
  rolling_drawdown: {
    xLabel: "End date",
    yLabel: "Window",
    zLabel: "Worst drawdown",
    unit: "%",
  },
  pca: { xLabel: "Component", yLabel: "Asset", zLabel: "Loading" },
  stress_pnl: { xLabel: "Position", yLabel: "Scenario", zLabel: "P&L", unit: "$" },
  custom_csv: { xLabel: "x", yLabel: "y", zLabel: "z" },
  vol_cube_equity: { xLabel: "Expiry", yLabel: "Strike", zLabel: "Implied vol" },
  cds_curve: { xLabel: "Tenor", yLabel: "Issuer", zLabel: "CDS spread" },
  swaption_vol: { xLabel: "Swap tenor", yLabel: "Option expiry", zLabel: "Normal vol" },
  capfloor_vol: { xLabel: "Strike", yLabel: "Maturity", zLabel: "Vol" },
  credit_transition: { xLabel: "To rating", yLabel: "From rating", zLabel: "Probability" },
  recovery_rates: { xLabel: "Study year", yLabel: "Seniority", zLabel: "Recovery rate" },
  ois_basis: { xLabel: "Date", yLabel: "Tenor", zLabel: "Bill minus SOFR", unit: "bp" },
  country_yields: { xLabel: "Month", yLabel: "Country", zLabel: "10Y yield", unit: "%" },
  xccy_basis: { xLabel: "As of", yLabel: "Tenor", zLabel: "Implied basis", unit: "bp" },
};

/** Parameters the backend needs for one surface; only the controls that surface reads. */
export function surfaceParams(
  surface: string,
  controls: {
    root: string;
    spread: string;
    method: string;
    symbols: string;
    positions: string;
    csvText: string;
    pair?: string;
    forward?: string;
    fxGrid?: string;
  },
): Record<string, unknown> {
  switch (surface) {
    case "fx_forward_points":
      return { surface, grid: controls.fxGrid ?? "tenor" };
    case "xccy_basis":
      return { surface, pair: controls.pair ?? "EURUSD", forward: controls.forward ?? "" };
    case "forward_curve":
    case "realised_vol":
      return { surface, root: controls.root };
    case "crack_crush":
      return { surface, spread: controls.spread };
    case "basket_var":
      return { surface, method: controls.method, symbols: controls.symbols };
    case "rolling_beta":
    case "rolling_drawdown":
    case "pca":
      return { surface, symbols: controls.symbols };
    case "stress_pnl":
      return { surface, positions: controls.positions };
    case "custom_csv":
      return { surface, csv_text: controls.csvText };
    default:
      return { surface };
  }
}

/** FX forward-points grid choices: the pair x tenor view (default) or the pair x date 3M history. */
export const FX_GRID_IDS = ["tenor", "date"] as const;
export type FxGrid = (typeof FX_GRID_IDS)[number];

/**
 * One line per leg naming the keyless FRED series behind each tenor, for the card.
 * A tenor with no series for that leg reads "none", which is also why its cells are gaps.
 */
export function fxRateSourceLines(
  legRates: Record<string, Record<string, { series: string | null }>> | undefined,
): string[] {
  if (!legRates) return [];
  return Object.entries(legRates).map(([ccy, tenors]) => {
    const parts = Object.entries(tenors).map(([tenor, v]) => `${tenor} ${v.series ?? "none"}`);
    return `${ccy}: ${parts.join(", ")}`;
  });
}

/** Serialise a payload for the Raw JSON tab (stable, indented, no NaN). */
export function rawJson(payload: unknown): string {
  return JSON.stringify(
    payload ?? null,
    (_k, v) => (typeof v === "number" && !Number.isFinite(v) ? null : v),
    2,
  );
}

/** Trigger a plain-text download of the raw payload (no network). */
export function downloadText(
  filename: string,
  text: string,
  mime = "application/json",
): void {
  if (
    typeof document === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  )
    return;
  const blob = new Blob([text], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

/** Largest CSV the pane will read in the browser (2 MB). */
export const SURF_CSV_MAX_BYTES = 2 * 1024 * 1024;
