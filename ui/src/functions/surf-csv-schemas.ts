/**
 * Per-surface CSV column schemas (surface-csv-import).
 *
 * Every surface that draws an x/y/z grid can be fed from the user's own CSV. Each entry
 * names the columns that surface reads, in the axis order the surface draws (x across,
 * y down, z in the cell). The backend keeps the same column sets in
 * `backend/showme/engine/functions/misc/_surf_math.py` (SURFACE_SCHEMAS) and validates
 * the file against them; a test here pins the id list so the two cannot drift apart.
 *
 * Honesty: an imported surface is always badged USER CSV by the pane. Nothing here
 * generates values; a cell the file does not cover stays a gap.
 */

export interface CsvSchemaColumns {
  x: string;
  y: string;
  z: string;
}

export interface CsvSchemaDef {
  /** Short title for the import panel. */
  title: string;
  columns: CsvSchemaColumns;
}

export const SURF_CSV_SCHEMAS = {
  ivol: {
    title: "Implied vol surface",
    columns: { x: "strike", y: "dte", z: "iv" },
  },
  ovdv: {
    title: "Option vol delta surface",
    columns: { x: "delta", y: "dte", z: "skew" },
  },
  matrix: {
    title: "Matrix",
    columns: { x: "col_key", y: "row_key", z: "value" },
  },
  oas: {
    title: "OAS by rating",
    columns: { x: "date", y: "rating", z: "oas" },
  },
  forward_curve: {
    title: "Forward curve",
    columns: { x: "contract", y: "date", z: "settlement" },
  },
  crack_crush: {
    title: "Crack and crush spreads",
    columns: { x: "date", y: "series", z: "spread" },
  },
  realised_vol: {
    title: "Realised vol",
    columns: { x: "date", y: "window", z: "realised_vol" },
  },
  realised_vol_roots: {
    title: "Realised vol by root",
    columns: { x: "window", y: "root", z: "realised_vol" },
  },
  policy_path: {
    title: "Policy path",
    columns: { x: "date", y: "contract", z: "implied_rate" },
  },
  fx_forward_points: {
    title: "FX forward points",
    columns: { x: "tenor", y: "pair", z: "points" },
  },
  basket_var: {
    title: "Basket VaR",
    columns: { x: "horizon", y: "confidence", z: "var" },
  },
  rolling_beta: {
    title: "Rolling beta",
    columns: { x: "end_date", y: "window", z: "beta" },
  },
  rolling_drawdown: {
    title: "Rolling drawdown",
    columns: { x: "end_date", y: "window", z: "drawdown" },
  },
  pca: {
    title: "Basket PCA loadings",
    columns: { x: "component", y: "asset", z: "loading" },
  },
  stress_pnl: {
    title: "Stress P&L",
    columns: { x: "position", y: "scenario", z: "pnl" },
  },
  ois_basis: {
    title: "OIS basis proxy",
    columns: { x: "date", y: "tenor", z: "basis_bp" },
  },
  country_yields: {
    title: "Sovereign yields",
    columns: { x: "month", y: "country", z: "yield" },
  },
  xccy_basis: {
    title: "Cross-currency basis",
    columns: { x: "as_of", y: "tenor", z: "basis_bp" },
  },
  gc3d: {
    title: "Yield curve (GC3D)",
    columns: { x: "tenor", y: "date", z: "yield" },
  },
  crvf: {
    title: "Yield curve (CRVF)",
    columns: { x: "maturity", y: "date", z: "yield" },
  },
  // Licensed-feed surfaces: no live feed, but a user's own file in these columns draws.
  vol_cube_equity: {
    title: "Equity vol term structure",
    columns: { x: "expiry", y: "strike", z: "iv" },
  },
  cds_curve: {
    title: "CDS spread curve",
    columns: { x: "tenor", y: "issuer", z: "spread_bp" },
  },
  swaption_vol: {
    title: "Swaption volatility",
    columns: { x: "tenor", y: "expiry", z: "vol_bp" },
  },
  capfloor_vol: {
    title: "Cap and floor volatility",
    columns: { x: "strike", y: "maturity", z: "vol" },
  },
  credit_transition: {
    title: "Rating transition matrix",
    columns: { x: "to_rating", y: "from_rating", z: "probability" },
  },
  recovery_rates: {
    title: "Recovery rate by seniority",
    columns: { x: "year", y: "seniority", z: "recovery_rate" },
  },
} as const satisfies Record<string, CsvSchemaDef>;

export type CsvSchemaId = keyof typeof SURF_CSV_SCHEMAS;

export const SURF_CSV_SCHEMA_IDS = Object.keys(SURF_CSV_SCHEMAS) as CsvSchemaId[];

export function isCsvSchemaId(id: string): id is CsvSchemaId {
  return Object.prototype.hasOwnProperty.call(SURF_CSV_SCHEMAS, id);
}

/** One line naming the columns a surface's CSV needs, with the axis each one drives. */
export function csvSchemaHint(id: CsvSchemaId): string {
  const { x, y, z } = SURF_CSV_SCHEMAS[id].columns;
  return `Columns: ${x} (x), ${y} (y), ${z} (z). Header aliases, comma, semicolon or tab delimiters accepted.`;
}
