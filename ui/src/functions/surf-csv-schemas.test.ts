import { describe, expect, it } from "vitest";
import {
  csvSchemaHint,
  isCsvSchemaId,
  SURF_CSV_SCHEMA_IDS,
  SURF_CSV_SCHEMAS,
} from "./surf-csv-schemas";

// The same ids the backend SURFACE_SCHEMAS names (backend/showme/engine/functions/misc/_surf_math.py).
// A change on one side must be made on the other; the pytest pins its side of this list.
const BACKEND_SCHEMA_IDS = [
  "ivol",
  "ovdv",
  "matrix",
  "oas",
  "forward_curve",
  "crack_crush",
  "realised_vol",
  "realised_vol_roots",
  "policy_path",
  "fx_forward_points",
  "basket_var",
  "rolling_beta",
  "rolling_drawdown",
  "pca",
  "stress_pnl",
  "ois_basis",
  "country_yields",
  "xccy_basis",
  "gc3d",
  "crvf",
  "vol_cube_equity",
  "cds_curve",
  "swaption_vol",
  "capfloor_vol",
  "credit_transition",
  "recovery_rates",
];

describe("SURF_CSV_SCHEMAS", () => {
  it("covers exactly the schema ids the backend validates", () => {
    expect([...SURF_CSV_SCHEMA_IDS].sort()).toEqual([...BACKEND_SCHEMA_IDS].sort());
  });

  it("names x, y and z columns for every schema, all distinct", () => {
    for (const id of SURF_CSV_SCHEMA_IDS) {
      const { x, y, z } = SURF_CSV_SCHEMAS[id].columns;
      expect(new Set([x, y, z]).size, id).toBe(3);
    }
  });

  it("keeps the canonical ivol, ovdv and matrix column names", () => {
    expect(SURF_CSV_SCHEMAS.ivol.columns).toEqual({ x: "strike", y: "dte", z: "iv" });
    expect(SURF_CSV_SCHEMAS.ovdv.columns).toEqual({ x: "delta", y: "dte", z: "skew" });
    expect(SURF_CSV_SCHEMAS.matrix.columns).toEqual({
      x: "col_key",
      y: "row_key",
      z: "value",
    });
  });

  it("states the columns and the axis each drives in the import hint", () => {
    expect(csvSchemaHint("policy_path")).toBe(
      "Columns: date (x), contract (y), implied_rate (z). Header aliases, comma, semicolon or tab delimiters accepted.",
    );
  });

  it("gives the licensed-feed surfaces their own columns", () => {
    expect(SURF_CSV_SCHEMAS.cds_curve.columns).toEqual({ x: "tenor", y: "issuer", z: "spread_bp" });
    expect(SURF_CSV_SCHEMAS.recovery_rates.columns).toEqual({
      x: "year",
      y: "seniority",
      z: "recovery_rate",
    });
  });

  it("recognises only known schema ids", () => {
    expect(isCsvSchemaId("oas")).toBe(true);
    expect(isCsvSchemaId("custom_csv")).toBe(false);
    expect(isCsvSchemaId("toString")).toBe(false);
  });
});
