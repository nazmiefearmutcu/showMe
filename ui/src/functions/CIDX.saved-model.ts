/**
 * Saved custom indexes: the local API client and the pure helpers that turn a
 * saved definition into CIDX inputs and a tracking row.
 *
 * A saved definition is only the recipe (symbols, method, schedule, benchmark,
 * cap, user fundamentals). Its value is always recomputed by CIDX from the
 * yfinance closes, so the tracked level is never a stored number.
 */
import { sidecarFetch } from "@/lib/sidecar";
import type { CidxMethod, CidxRebalance, CidxReport } from "./CIDX-model";

export interface SavedIndex {
  id: string;
  name: string;
  symbols: string[];
  method: CidxMethod;
  rebalance: CidxRebalance;
  benchmark: string;
  cap: number;
  fundamentals: Record<string, number> | null;
  created: number;
  updated: number;
}

/** The CIDX form as the pane holds it, before it is saved. */
export interface CidxFormState {
  symbols: string;
  method: CidxMethod;
  rebalance: CidxRebalance;
  benchmark: string;
  cap: string;
  fundamentals: string;
}

const BASE = "/api/portfolio/cidx-definitions";

export async function listSavedIndexes(): Promise<SavedIndex[]> {
  const res = await sidecarFetch<{ definitions?: SavedIndex[] }>(BASE);
  return Array.isArray(res?.definitions) ? res.definitions : [];
}

export async function saveIndex(name: string, form: CidxFormState): Promise<SavedIndex> {
  const res = await sidecarFetch<{ definition: SavedIndex }>(BASE, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(formBody(name, form)),
  });
  return res.definition;
}

export async function deleteSavedIndex(id: string): Promise<void> {
  await sidecarFetch<{ deleted: boolean }>(`${BASE}/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

/** Request body for save: the form values, with the fundamentals text only for that method. */
export function formBody(name: string, form: CidxFormState): Record<string, unknown> {
  return {
    name: name.trim(),
    symbols: form.symbols,
    method: form.method,
    rebalance: form.rebalance,
    benchmark: form.benchmark,
    cap: Number(form.cap),
    fundamentals: form.method === "fundamental" ? form.fundamentals : null,
  };
}

/** The params CIDX takes for a saved definition (same keys the pane sends). */
export function paramsForSaved(def: SavedIndex): Record<string, unknown> {
  return {
    symbols: def.symbols.join(","),
    method: def.method,
    rebalance: def.rebalance,
    benchmark: def.benchmark,
    years: 3,
    cap: def.cap,
    fundamentals:
      def.method === "fundamental" && def.fundamentals
        ? JSON.stringify(def.fundamentals)
        : "",
  };
}

/** Form values for loading a saved definition back into the pane. */
export function formForSaved(def: SavedIndex): CidxFormState {
  return {
    symbols: def.symbols.join(", "),
    method: def.method,
    rebalance: def.rebalance,
    benchmark: def.benchmark,
    cap: String(def.cap),
    fundamentals: def.fundamentals ? JSON.stringify(def.fundamentals) : "",
  };
}

/** One tracking row: the index against its benchmark, or the honest reason it is missing. */
export interface TrackingRow {
  status: "ok" | "pending" | "unavailable";
  reason: string | null;
  lastLevel: number | null;
  indexReturn: number | null;
  benchmarkReturn: number | null;
  /** Index total return minus benchmark total return, as a fraction. Null when either side is missing. */
  excessReturn: number | null;
  asOf: string | null;
}

export function pendingTracking(): TrackingRow {
  return {
    status: "pending",
    reason: null,
    lastLevel: null,
    indexReturn: null,
    benchmarkReturn: null,
    excessReturn: null,
    asOf: null,
  };
}

function finiteOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Build a tracking row from a CIDX report. Missing values stay null, never zero. */
export function trackingFromReport(
  report: CidxReport | undefined,
  reason?: string | null,
): TrackingRow {
  if (!report) {
    return {
      ...pendingTracking(),
      status: "unavailable",
      reason: reason ?? "CIDX returned no data.",
    };
  }
  if (report.status !== "ok") {
    return {
      status: "unavailable",
      reason: report.reason ?? `CIDX status: ${report.status}.`,
      lastLevel: null,
      indexReturn: null,
      benchmarkReturn: null,
      excessReturn: null,
      asOf: report.as_of ?? null,
    };
  }
  const last = report.level.length > 0 ? report.level[report.level.length - 1] : null;
  const indexReturn = finiteOrNull(report.metrics?.total_return);
  const benchmarkReturn = finiteOrNull(report.metrics?.benchmark_total_return);
  return {
    status: "ok",
    reason: null,
    lastLevel: last ? finiteOrNull(last.value) : null,
    indexReturn,
    benchmarkReturn,
    // Prefer the backend's excess on the overlapping dates; fall back to the difference of totals.
    excessReturn:
      finiteOrNull(report.metrics?.excess_total_return) ??
      (indexReturn !== null && benchmarkReturn !== null
        ? indexReturn - benchmarkReturn
        : null),
    asOf: report.as_of ?? null,
  };
}

/** Latest as-of date across tracking rows (ISO strings compare lexically). */
export function latestAsOf(rows: Iterable<TrackingRow>): string | null {
  let best: string | null = null;
  for (const row of rows) {
    if (row.asOf && (best === null || row.asOf > best)) best = row.asOf;
  }
  return best;
}
