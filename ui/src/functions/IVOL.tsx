/**
 * IVOL — Implied Vol Surface (Options-family redesign, lane L2 · 2026-09-12).
 *
 * Wire contract (probed live — raw: options-redesign/raw/ivol-payload.json):
 *   surface[] / rows[] cells → { expiry, strike, moneyness, option_type,
 *                                vol (decimal), vol_pct (percent),
 *                                bid, ask, mid, last, volume, open_interest }
 *     ⚠ the cells carry `vol` / `vol_pct` — NEVER `iv`.
 *   calls_grid[] / puts_grid[] → { expiry, strike, iv (decimal), volume }
 *     (reference-template mirror of the same surface; used only when the
 *      surface/rows arrays come back empty).
 *   series[]  → { t: expiry, v: atm_iv (decimal) }   (ATM term structure)
 *   summary   → { contracts, expiries, calls, puts, source_mode,
 *                 atm_iv_front, atm_iv_back, skew, term_slope }
 *   analytics → { axes, grids, skew, implied_dividend, methods } built by
 *               services/vol_surface.py from the same chain (OTM-side IV,
 *               Black-Scholes greeks, liquidity, 25-delta skew, parity dividend)
 *   envelope  → status ("ok" | "reference" | "provider_unavailable"),
 *               data_state (spot source), reason, sources, elapsed_ms
 *
 * Surfaces: one SurfaceView (3D, Heat, Lines, Table) draws every surface type:
 * IV, Delta, Gamma, Vega, Theta, Skew (delta buckets by tenor), Liquidity
 * (volume, open interest or spread to mid) and Implied dividend (put-call parity).
 * Controls narrow the expiry range, the strike window, and the x axis. The last
 * surface type and view are remembered per browser.
 *
 * Honesty: the mode pill is driven by `source_mode` (only `live_*` is live) and
 * the reference notice spells out the spot anchor from `data_state` plus the
 * provider reason. Missing cells are gaps (null) in every view; nothing is
 * coerced to zero, and each panel names its source and snapshot time.
 */
import { useCallback, useEffect, useMemo, useState, type CSSProperties } from "react";
import {
  DataGrid,
  type DataGridColumn,
  DeltaChip,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  PaneState,
  Pill,
  StatCard,
  StatusDivider,
  StatusSection,
  Tabs,
} from "@/design-system";
import {
  buildGridCsv,
  downloadGridCsv,
  gridCsvFilename,
  type GridCsvColumn,
} from "@/design-system/grid-csv";
import { useFunction } from "@/lib/useFunction";
import { SymbolBar } from "@/shell/SymbolBar";
import { useVisibilityTick } from "@/lib/useVisibilityTick";
import { usePersistentOption, usePersistentString } from "@/functions/function-control-state";
import { useManifest } from "@/manifest/registry";
import { Segmented } from "@/viz";
import { FunctionControlGroup, LoadStatePill } from "./function-controls";
import type { FunctionPaneProps } from "./registry-types";
import { basketNotice, parseBasket } from "./surface/basket";
import {
  dteRequestParams,
  ivMethodsFromSeed,
  IV_METHOD_DEFAULT,
  IV_METHOD_IDS,
  IV_METHOD_LABELS,
  IV_METHOD_NOTES,
  type IvMethod,
  ivMethodRequestParams,
  sourceCaption,
} from "./surface/control-source";
import { PersistentSurfaceView } from "./surface/PersistentSurfaceView";
import { inspectorGridFromSurfaceData, lineageFromEnvelope } from "./surface/SurfaceInspector";
import { CsvImportedSurface } from "./surface/CsvImportedSurface";
import { SabrFitPanel } from "./surface/SabrFitPanel";
import { SurfaceMetricsStrip } from "./surface/SurfaceMetricsStrip";
import {
  localVolCoverageNote,
  sabrLocalVolCoverageNote,
  sparseGridWarning,
} from "./surface/surface-capabilities";
import { SparseGridBadge } from "./surface/SparseGridBadge";
import {
  buildSurface,
  DTE_ALL,
  DTE_ALL_LABEL,
  dteBandsFromBounds,
  dteRangeIds,
  dteRangeLabel,
  LIQUIDITY_LABELS,
  LIQUIDITY_METRICS,
  numericDefault,
  parseSurfaceAnalytics,
  SURFACE_KIND_LABELS,
  SURFACE_KINDS,
  windowOptionsFromSeed,
  X_AXIS_LABELS,
  type ChainCell,
  type DteRange,
  type LiquidityMetric,
  type SurfaceKind,
  type WindowPct,
  type XAxis,
} from "./surface/surface-grid";

const EXPIRY_STORAGE_KEY = "showme.ivol-expiry";
const KIND_STORAGE_KEY = "showme.ivol.surface-kind";
const LIQUIDITY_STORAGE_KEY = "showme.ivol.liquidity-metric";
const AXIS_STORAGE_KEY = "showme.ivol.x-axis";
const DTE_STORAGE_KEY = "showme.ivol.dte-range";
const WINDOW_STORAGE_KEY = "showme.ivol.strike-window";
// Only used before the IVOL seed manifest is registered; the seed default is the live value.
const IVOL_WINDOW_FALLBACK_PCT = 30;
const VIEW_STORAGE_KEY = "showme.ivol.surface-view";
const IV_METHOD_STORAGE_KEY = "showme.ivol.iv-method";
const REFRESH_MS = 60_000;
const X_AXES: readonly XAxis[] = ["strike", "moneyness"];

/* ── wire types ─────────────────────────────────────────────────────── */

interface RawCell {
  expiry?: string;
  strike?: number;
  moneyness?: number;
  option_type?: string;
  type?: string;
  /** decimal IV — the REAL surface field */
  vol?: number;
  /** percent IV — the REAL surface field */
  vol_pct?: number;
  /** decimal IV — calls_grid / puts_grid only */
  iv?: number;
}

interface SeriesPoint {
  t?: string;
  v?: number;
}

interface IvolSummary {
  contracts?: number;
  expiries?: number;
  calls?: number;
  puts?: number;
  source_mode?: string;
  atm_iv_front?: number | null;
  atm_iv_back?: number | null;
  skew?: number | null;
  term_slope?: number | null;
}

interface IvolPayload {
  symbol?: string;
  spot?: number;
  status?: string;
  reason?: string;
  data_state?: string;
  source_mode?: string;
  surface?: RawCell[];
  rows?: RawCell[];
  calls_grid?: RawCell[];
  puts_grid?: RawCell[];
  series?: SeriesPoint[];
  summary?: IvolSummary;
  analytics?: unknown;
  methodology?: string;
  warnings?: string[];
  as_of?: string | null;
  as_of_basis?: string;
  iv_convention?: string;
  iv_method?: {
    requested?: string;
    applied?: boolean;
    solvers_used?: string[];
    note?: string;
  };
  dte_window?: { min?: number | null; max?: number | null };
}

/* ── normalization ──────────────────────────────────────────────────── */

type OptionSide = "CALL" | "PUT";

interface VolCell {
  expiry: string;
  strike?: number;
  moneyness?: number;
  side?: OptionSide;
  vol: number; // decimal
}

function sideOf(raw: string | undefined): OptionSide | undefined {
  const s = (raw ?? "").toUpperCase();
  if (s === "CALL" || s === "C") return "CALL";
  if (s === "PUT" || s === "P") return "PUT";
  return undefined;
}

/** surface / rows cells: the real field is `vol` (fallback `vol_pct`). Never `iv`. */
function surfaceVol(c: RawCell): number | undefined {
  if (typeof c.vol === "number" && Number.isFinite(c.vol)) return c.vol;
  if (typeof c.vol_pct === "number" && Number.isFinite(c.vol_pct)) {
    return c.vol_pct / 100;
  }
  return undefined;
}

/** calls_grid / puts_grid cells: the real field there is `iv`. */
function gridVol(c: RawCell): number | undefined {
  if (typeof c.iv === "number" && Number.isFinite(c.iv)) return c.iv;
  return surfaceVol(c);
}

function collectCells(
  list: RawCell[] | undefined,
  forcedSide: OptionSide | undefined,
  read: (c: RawCell) => number | undefined,
  spot: number | undefined,
): VolCell[] {
  const out: VolCell[] = [];
  for (const c of list ?? []) {
    const expiry = String(c.expiry ?? "").trim();
    if (!expiry) continue;
    const vol = read(c);
    if (vol == null || vol < 0) continue;
    let moneyness =
      typeof c.moneyness === "number" && Number.isFinite(c.moneyness)
        ? c.moneyness
        : undefined;
    if (moneyness == null && typeof c.strike === "number" && spot != null && spot > 0) {
      moneyness = c.strike / spot;
    }
    out.push({
      expiry,
      strike:
        typeof c.strike === "number" && Number.isFinite(c.strike)
          ? c.strike
          : undefined,
      moneyness,
      side: forcedSide ?? sideOf(c.option_type ?? c.type),
      vol,
    });
  }
  return out;
}

/**
 * Normalise the surface from the real wire fields. Preference order:
 * `surface` → `rows` (identical array on both backend paths) → the template's
 * `calls_grid`/`puts_grid` mirrors (which carry `iv`).
 */
function normalizeSurface(payload: IvolPayload, spot: number | undefined): VolCell[] {
  const surface = Array.isArray(payload.surface) ? payload.surface : [];
  const rows = Array.isArray(payload.rows) ? payload.rows : [];
  const primary = collectCells(
    surface.length ? surface : rows,
    undefined,
    surfaceVol,
    spot,
  );
  if (primary.length) return primary;
  return [
    ...collectCells(payload.calls_grid, "CALL", gridVol, spot),
    ...collectCells(payload.puts_grid, "PUT", gridVol, spot),
  ];
}

/* ── presentation helpers ───────────────────────────────────────────── */

/** decimal → "32.00%" */
const pct = (decimal: number | null | undefined, digits = 2): string =>
  typeof decimal === "number" && Number.isFinite(decimal)
    ? `${(decimal * 100).toFixed(digits)}%`
    : "—";

/** decimal → "+32.00%" (signed) */
const signedPct = (decimal: number | null | undefined, digits = 2): string =>
  typeof decimal === "number" && Number.isFinite(decimal)
    ? `${decimal > 0 ? "+" : ""}${(decimal * 100).toFixed(digits)}%`
    : "—";

const numFmt = (v: number | undefined | null, digits = 0): string =>
  typeof v === "number" && Number.isFinite(v)
    ? v.toLocaleString("en-US", {
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
      })
    : "—";

/* ── smile model ────────────────────────────────────────────────────── */

interface SmileRow {
  strike: number;
  call?: number;
  put?: number;
  spread?: number;
}

const SURFACE_OPTIONS = SURFACE_KINDS.map((id) => ({ id, label: SURFACE_KIND_LABELS[id] }));
const LIQUIDITY_OPTIONS = LIQUIDITY_METRICS.map((id) => ({ id, label: LIQUIDITY_LABELS[id] }));
const AXIS_OPTIONS = X_AXES.map((id) => ({ id, label: X_AXIS_LABELS[id] }));

export function IVOLPane({ code, symbol }: FunctionPaneProps) {
  // Visibility-aware 60s poll (refetch trigger only — never a fetch param).
  const tick = useVisibilityTick(REFRESH_MS);

  // The strip is generated from the IVOL seed manifest: the expiry presets (dte_max
  // options), the strike windows (strike_window_pct options) and the seed default window.
  const manifest = useManifest(code);
  const dteSpec = manifest?.inputs.find((i) => i.name === "dte_max");
  const dteBands = useMemo(() => dteBandsFromBounds(dteSpec?.options), [dteSpec]);
  const dteIds = useMemo(() => dteRangeIds(dteBands), [dteBands]);
  const dteOptions = useMemo(
    () => dteIds.map((id) => ({ id, label: dteRangeLabel(id, dteBands) })),
    [dteIds, dteBands],
  );
  // The stored preset is kept as written and checked against the seed's presets at render:
  // the manifest loads after mount, so a stored preset must not be reset before it arrives.
  const [storedDte, setStoredDte] = usePersistentString(DTE_STORAGE_KEY, DTE_ALL);
  const dteRange: DteRange = dteIds.includes(storedDte) ? storedDte : DTE_ALL;
  const setDteRange = setStoredDte;
  const windowSpec = manifest?.inputs.find((i) => i.name === "strike_window_pct");
  const seedWindow = numericDefault(manifest?.defaults?.strike_window_pct, IVOL_WINDOW_FALLBACK_PCT);
  const windowOptions = useMemo(() => windowOptionsFromSeed(windowSpec?.options), [windowSpec]);
  const windowChoices = windowOptions.length > 0 ? windowOptions : [seedWindow];
  // The IV method choices in the strip come from the IVOL seed manifest's
  // iv_method options. Until it loads, the local list stands in (same values).
  const seedIvMethods = useMemo(
    () => ivMethodsFromSeed(manifest?.inputs.find((i) => i.name === "iv_method")?.options?.map(String)),
    [manifest],
  );
  const [storedWindow, setStoredWindow] = usePersistentString(WINDOW_STORAGE_KEY, String(seedWindow));
  const storedWindowNum = Number(storedWindow);
  const windowPct: WindowPct =
    storedWindow.trim() !== "" && windowChoices.includes(storedWindowNum) ? storedWindowNum : seedWindow;
  const setWindowPct = (next: WindowPct) => setStoredWindow(String(next));
  const [ivMethod, setIvMethod] = usePersistentOption<IvMethod>(
    IV_METHOD_STORAGE_KEY,
    IV_METHOD_IDS,
    IV_METHOD_DEFAULT,
  );
  // A basket is typed, not persisted: it is a per-visit comparison, never a saved control.
  const [basketDraft, setBasketDraft] = useState("");

  // Only non-default controls are sent; the seed defaults are the backend defaults.
  const requestParams = useMemo(
    () => ({
      underlying: symbol,
      strike_window_pct: windowPct,
      ...ivMethodRequestParams(ivMethod),
      ...dteRequestParams(dteRange, dteBands),
    }),
    [symbol, ivMethod, dteRange, dteBands, windowPct],
  );
  const { state, data, error, refetch } = useFunction<unknown>({
    code,
    symbol,
    params: requestParams,
  });

  useEffect(() => {
    if (tick === 0) return;
    refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tick is the trigger
  }, [tick]);

  const [kind, setKind] = usePersistentOption<SurfaceKind>(KIND_STORAGE_KEY, SURFACE_KINDS, "iv");
  const [liquidity, setLiquidity] = usePersistentOption<LiquidityMetric>(
    LIQUIDITY_STORAGE_KEY,
    LIQUIDITY_METRICS,
    "volume",
  );
  const [xAxis, setXAxis] = usePersistentOption<XAxis>(AXIS_STORAGE_KEY, X_AXES, "strike");
  const payload = useMemo<IvolPayload>(
    () =>
      data?.data && typeof data.data === "object" && !Array.isArray(data.data)
        ? (data.data as IvolPayload)
        : {},
    [data?.data],
  );

  const spot = typeof payload.spot === "number" ? payload.spot : undefined;
  const summary = payload.summary ?? {};
  const series = useMemo<SeriesPoint[]>(
    () => (Array.isArray(payload.series) ? payload.series : []),
    [payload.series],
  );

  // The REAL surface cells: `vol` on surface/rows, `iv` only for the grid mirrors.
  const surfaceCells = useMemo<VolCell[]>(
    () => normalizeSurface(payload, spot),
    [payload, spot],
  );

  const analytics = useMemo(() => parseSurfaceAnalytics(payload.analytics), [payload.analytics]);

  // Unique expiries in wire order — dedupe is structural (Map keys), which
  // kills the old duplicate-tab React keys (30 duplicate "30d" entries).
  const expiries = useMemo<string[]>(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const c of surfaceCells) {
      if (!seen.has(c.expiry)) {
        seen.add(c.expiry);
        out.push(c.expiry);
      }
    }
    return out;
  }, [surfaceCells]);

  // Persisted expiry selection, validated against the loaded set.
  const [activeExpiry, setActiveExpiry] = useState<string>(() => {
    if (typeof localStorage === "undefined") return "";
    try {
      const raw = localStorage.getItem(EXPIRY_STORAGE_KEY);
      return raw && raw !== "—" ? raw : "";
    } catch {
      return "";
    }
  });
  useEffect(() => {
    if (expiries.length && !expiries.includes(activeExpiry)) {
      setActiveExpiry(expiries[0]);
    }
  }, [expiries, activeExpiry]);

  const selectExpiry = useCallback((next: string) => {
    setActiveExpiry(next);
    if (typeof localStorage !== "undefined" && next && next !== "—") {
      try {
        localStorage.setItem(EXPIRY_STORAGE_KEY, next);
      } catch {
        // Storage can be blocked; the selection still works for this session.
      }
    }
  }, []);

  const effectiveExpiry = expiries.includes(activeExpiry)
    ? activeExpiry
    : (expiries[0] ?? "");

  // Smile: real CALL/PUT IV by strike for the active expiry.
  const smileRows = useMemo<SmileRow[]>(() => {
    if (!effectiveExpiry) return [];
    const byStrike = new Map<number, SmileRow>();
    for (const c of surfaceCells) {
      if (c.expiry !== effectiveExpiry) continue;
      if (typeof c.strike !== "number" || !Number.isFinite(c.strike)) continue;
      if (!c.side) continue; // cannot attribute a side → not a smile point
      const row = byStrike.get(c.strike) ?? { strike: c.strike };
      if (c.side === "CALL") {
        if (row.call == null) row.call = c.vol;
      } else if (row.put == null) {
        row.put = c.vol;
      }
      byStrike.set(c.strike, row);
    }
    return [...byStrike.values()]
      .sort((a, b) => a.strike - b.strike)
      .map((r) => ({
        ...r,
        spread: r.call != null && r.put != null ? r.put - r.call : undefined,
      }));
  }, [surfaceCells, effectiveExpiry]);

  const nowMs = Date.now();
  const built = useMemo(
    () =>
      buildSurface({
        kind,
        analytics,
        cells: surfaceCells as ChainCell[],
        spot: spot ?? null,
        liquidity,
        xAxis,
        dte: dteRange,
        bands: dteBands,
        windowPct,
        nowMs,
      }),
    // nowMs is read once per payload change: the DTE buckets do not need sub-day updates.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [kind, analytics, surfaceCells, spot, liquidity, xAxis, dteRange, dteBands, windowPct, payload],
  );
  // The provider IV grid under a local-vol surface, built with the same filters.
  const ivSource = useMemo(
    () =>
      kind === "local_vol"
        ? buildSurface({
            kind: "iv",
            analytics,
            cells: surfaceCells as ChainCell[],
            spot: spot ?? null,
            liquidity,
            xAxis,
            dte: dteRange,
            bands: dteBands,
            windowPct,
            nowMs,
          })
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [kind, analytics, surfaceCells, spot, liquidity, xAxis, dteRange, dteBands, windowPct, payload],
  );

  const frontLabel = String(series[0]?.t ?? expiries[0] ?? "front");
  const backLabel = String(
    series[series.length - 1]?.t ?? expiries[expiries.length - 1] ?? "back",
  );

  // ---- honesty layer -----------------------------------------------------
  const sourceMode = payload.source_mode ?? summary.source_mode ?? "reference";
  const isLive = sourceMode.startsWith("live_");
  const isSynthetic = sourceMode.startsWith("synthetic");
  const modeLabel = isLive ? "live" : isSynthetic ? "synthetic" : "reference";
  const spotState = payload.data_state;
  const anchorLabel =
    spotState === "live_quote"
      ? "the live spot"
      : spotState === "synthetic_anchor"
        ? "a synthetic spot anchor"
        : spotState === "user_override"
          ? "the user spot override"
          : spotState === "live_chain"
            ? "the option-chain underlying price"
            : "the resolved spot";
  const envelopeStatus = data?.status ?? payload.status;
  const providerReason = payload.reason ?? data?.reason;
  const sources =
    data?.sources?.join(", ") || sourceMode || "showMe option-chain reference";
  const isGridKind = kind !== "skew" && kind !== "dividend";
  const localVolNote =
    kind === "local_vol" && built.data
      ? localVolCoverageNote(built.data.z)
      : kind === "sabr_local_vol" && built.data
        ? sabrLocalVolCoverageNote(built.data.z)
        : null;
  // The sparse warning describes the provider's quoted IV grid that Dupire was derived from.
  // Dupire itself leaves edge expiries and strikes null by construction, so counting its own
  // gaps would flag a dense chain.
  const sparseWarning =
    kind === "local_vol" && built.data && ivSource?.data
      ? sparseGridWarning(ivSource.data.z)
      : null;

  // ---- table columns -----------------------------------------------------
  const smileCols = useMemo<DataGridColumn<SmileRow>[]>(
    () => [
      {
        key: "strike",
        header: "Strike",
        numeric: true,
        width: 90,
        sortable: true,
        sortValue: (r) => r.strike,
        render: (r) => <span style={primaryNum}>{numFmt(r.strike, 2)}</span>,
      },
      {
        key: "call",
        header: "Call IV",
        numeric: true,
        width: 90,
        sortable: true,
        sortValue: (r) => r.call ?? null,
        render: (r) => <span style={mutedNum}>{pct(r.call)}</span>,
      },
      {
        key: "put",
        header: "Put IV",
        numeric: true,
        width: 90,
        sortable: true,
        sortValue: (r) => r.put ?? null,
        render: (r) => <span style={mutedNum}>{pct(r.put)}</span>,
      },
      {
        key: "spread",
        header: "Put − Call",
        numeric: true,
        width: 110,
        sortable: true,
        sortValue: (r) => r.spread ?? null,
        render: (r) =>
          r.spread != null ? (
            <DeltaChip value={r.spread * 100} format="raw" fractionDigits={2} />
          ) : (
            "—"
          ),
      },
    ],
    [],
  );

  const csvCols = useMemo<GridCsvColumn<SmileRow>[]>(
    () => [
      { key: "strike", header: "Strike", value: (r) => r.strike },
      { key: "call", header: "Call IV", value: (r) => r.call ?? "" },
      { key: "put", header: "Put IV", value: (r) => r.put ?? "" },
      { key: "spread", header: "Put-Call", value: (r) => r.spread ?? "" },
    ],
    [],
  );

  const exportCsv = useCallback(() => {
    const csv = buildGridCsv(csvCols, smileRows);
    downloadGridCsv(
      gridCsvFilename(
        `ivol-smile-${payload.symbol ?? symbol ?? "surface"}-${effectiveExpiry || "all"}`,
      ),
      csv,
    );
  }, [csvCols, smileRows, payload.symbol, symbol, effectiveExpiry]);

  const hasSurface = surfaceCells.length > 0 || (analytics?.grids.iv?.length ?? 0) > 0;
  const surfaceCaption = `${SURFACE_KIND_LABELS[kind]}${kind === "liquidity" ? ` · ${LIQUIDITY_LABELS[liquidity]}` : ""}`;

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title={`Implied vol surface — ${payload.symbol ?? symbol ?? "—"}`}
          subtitle={`${payload.symbol ?? symbol ?? "—"} · spot ${spot != null ? numFmt(spot, 2) : "—"} · ${expiries.length} exp · poll ${REFRESH_MS / 1000}s`}
          trailing={
            <FunctionControlGroup>
              <Pill
                tone={isLive ? "positive" : "warn"}
                variant="soft"
                aria-label={`surface mode ${modeLabel}`}
              >
                {modeLabel}
              </Pill>
              <LoadStatePill state={state} status={envelopeStatus} />
              <button
                type="button"
                className="btn"
                onClick={exportCsv}
                disabled={smileRows.length === 0}
                title="Download smile CSV"
                aria-label={`Download ${smileRows.length} smile rows as CSV`}
              >
                CSV
              </button>

            </FunctionControlGroup>
          }
        />
        <SymbolBar code={code} symbol={symbol} />
        <PaneBody>
          <PaneState
            state={state}
            error={error}
            empty={!hasSurface}
            emptyTitle="No implied-vol surface"
            emptyBody={
              providerReason ??
              `No implied-vol points for ${payload.symbol ?? symbol ?? "this underlying"}.`
            }
            onRetry={refetch}
            loadingRows={3}
          >
            <div className="u-grid-gap-14">
              {/* Single honesty notice — mode is stated once in the pill above. */}
              {!isLive ? (
                <div
                  data-testid="ivol-reference-notice"
                  role="status"
                  style={noticeStyle}
                >
                  <strong className="u-text-warn">
                    {isSynthetic ? "Synthetic surface" : "Reference surface"}
                  </strong>
                  <span className="u-text-secondary">
                    {`Deterministic skew template anchored on ${anchorLabel} — not a live OPRA/CBOE chain.`}
                    {providerReason ? ` Provider: ${providerReason}.` : ""}
                  </span>
                </div>
              ) : null}

              {/* KPI ribbon — 4 real summary numbers, one caption each. */}
              <section style={kpiGridStyle} aria-label="IVOL KPI ribbon">
                <StatCard
                  label="ATM IV (front)"
                  value={pct(summary.atm_iv_front)}
                  caption={`${frontLabel} expiry · call/put avg at nearest strike`}
                />
                <StatCard
                  label="ATM IV (back)"
                  value={pct(summary.atm_iv_back)}
                  caption={`${backLabel} expiry`}
                />
                <StatCard
                  label="Skew (90-110)"
                  value={pct(summary.skew)}
                  caption={`${frontLabel} expiry · put 90% − call 110%`}
                />
                <StatCard
                  label="Term slope"
                  value={signedPct(summary.term_slope)}
                  caption="back − front"
                />
              </section>

              {/* Snapshot basis: the provider's snapshot time and IV convention, stated, not implied. */}
              {payload.as_of !== undefined ? (
                <p data-testid="ivol-snapshot" className="u-text-mute" style={tinyMeta}>
                  {payload.as_of
                    ? `Snapshot as of ${payload.as_of} (newest option trade in the chain). `
                    : "Snapshot time not supplied by the provider. "}
                  {payload.iv_convention ?? ""}
                </p>
              ) : null}
              {(payload.warnings ?? []).map((warning) => (
                <p key={warning} role="status" className="u-text-warn" style={tinyMeta}>
                  {warning}
                </p>
              ))}

              {/* Surface: one type switch, a control strip, then the shared SurfaceView. */}
              <section aria-label="Volatility surface">
                <div style={sectionHeadStyle}>
                  <span style={sectionLabel}>{`Surface · ${surfaceCaption}`}</span>
                  <Segmented<SurfaceKind>
                    options={SURFACE_OPTIONS}
                    value={kind}
                    onChange={setKind}
                    ariaLabel="Surface type"
                  />
                </div>
                <div style={controlStripStyle} role="group" aria-label="Surface controls">
                  <label style={controlLabelStyle}>
                    <span style={sectionLabel}>Expiries</span>
                    <span style={sourceStyle}>
                      {sourceCaption({
                        current: dteRangeLabel(dteRange, dteBands),
                        defaultLabel: DTE_ALL_LABEL,
                        isDefault: dteRange === DTE_ALL,
                      })}
                    </span>
                    <Segmented<DteRange>
                      options={dteOptions}
                      value={dteRange}
                      onChange={setDteRange}
                      ariaLabel="Expiry range"
                    />
                  </label>
                  {isGridKind ? (
                    <>
                      <label style={controlLabelStyle}>
                        <span style={sectionLabel}>Strikes</span>
                        <span style={sourceStyle}>
                          {sourceCaption({
                            current: windowPct === 0 ? "All strikes" : `± ${windowPct}% of spot`,
                            defaultLabel: `± ${seedWindow}% of spot`,
                            isDefault: windowPct === seedWindow,
                          })}
                        </span>
                        <select
                          aria-label="Strike window"
                          value={windowPct}
                          onChange={(e) => setWindowPct(Number(e.target.value) as WindowPct)}
                          style={selectStyle}
                        >
                          {windowChoices.map((w) => (
                            <option key={w} value={w}>
                              {w === 0 ? "All strikes" : `± ${w}% of spot`}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label style={controlLabelStyle}>
                        <span style={sectionLabel}>X axis</span>
                        <Segmented<XAxis>
                          options={AXIS_OPTIONS}
                          value={xAxis}
                          onChange={setXAxis}
                          ariaLabel="X axis"
                        />
                      </label>
                    </>
                  ) : null}
                  <label style={controlLabelStyle}>
                    <span style={sectionLabel}>IV method</span>
                    <span style={sourceStyle}>
                      {sourceCaption({
                        current: IV_METHOD_LABELS[ivMethod],
                        defaultLabel: IV_METHOD_LABELS[IV_METHOD_DEFAULT],
                        isDefault: ivMethod === IV_METHOD_DEFAULT,
                      })}
                    </span>
                    <select
                      aria-label="IV method"
                      value={ivMethod}
                      onChange={(e) => setIvMethod(e.target.value as IvMethod)}
                      style={selectStyle}
                    >
                      {seedIvMethods.map((m) => (
                        <option key={m} value={m}>
                          {IV_METHOD_LABELS[m]}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label style={controlLabelStyle}>
                    <span style={sectionLabel}>Basket</span>
                    <span style={sourceStyle}>
                      {basketDraft.trim() ? "typed by you; not used by this surface" : "none; no basket is sent"}
                    </span>
                    <input
                      aria-label="Basket symbols"
                      type="text"
                      placeholder="e.g. SPY, QQQ"
                      value={basketDraft}
                      onChange={(e) => setBasketDraft(e.target.value)}
                      style={{ ...selectStyle, width: 150 }}
                    />
                  </label>
                  {kind === "liquidity" ? (
                    <label style={controlLabelStyle}>
                      <span style={sectionLabel}>Metric</span>
                      <Segmented<LiquidityMetric>
                        options={LIQUIDITY_OPTIONS}
                        value={liquidity}
                        onChange={setLiquidity}
                        ariaLabel="Liquidity metric"
                      />
                    </label>
                  ) : null}
                </div>

                {basketNotice(parseBasket(basketDraft), payload.symbol ?? symbol ?? "", "IVOL") ? (
                  <div data-testid="ivol-basket-unsupported" role="status" style={noticeStyle}>
                    <strong className="u-text-warn">Basket not supported for this surface</strong>
                    <span className="u-text-secondary">
                      {basketNotice(parseBasket(basketDraft), payload.symbol ?? symbol ?? "", "IVOL")}
                    </span>
                  </div>
                ) : null}
                <p data-testid="ivol-history-limit" className="u-text-mute" style={tinyMeta}>
                  Historical start and end dates and lookback presets are not offered for this chain surface:
                  they need licensed historical option chains. The GC3D pane takes a custom date range from FRED.
                </p>
                <p data-testid="ivol-iv-method-note" className="u-text-mute" style={tinyMeta}>
                  {payload.iv_method?.note ?? IV_METHOD_NOTES[ivMethod]}
                  {` Solver: ${IV_METHOD_LABELS[ivMethod]}.`}
                </p>
                {built.data ? (
                  <PersistentSurfaceView
                    storageKey={VIEW_STORAGE_KEY}
                    data={built.data}
                    title={`${surfaceCaption} by ${kind === "skew" || kind === "dividend" ? "tenor" : "strike and expiry"}`}
                    subtitle={`${built.expiries} exp · ${built.strikes} ${kind === "skew" ? "delta buckets" : kind === "dividend" ? "reading" : "strikes"}`}
                    height={300}
                    source={sources}
                    asOf={payload.as_of ?? null}
                    note={
                      <span>
                        {[localVolNote, built.method ?? "Gaps (—) are cells the provider did not quote; they are never zero."]
                          .filter(Boolean)
                          .join(" ")}
                      </span>
                    }
                    exportName={`ivol-${kind}-${payload.symbol ?? symbol ?? "surface"}`}
                    testId="ivol-surface"
                    viewWarning={
                      sparseWarning ? <SparseGridBadge text={sparseWarning} testId="ivol-sparse-badge" /> : null
                    }
                    inspector={{
                      payload,
                      grid: inspectorGridFromSurfaceData(built.data),
                      exportName: `ivol-${kind}-${payload.symbol ?? symbol ?? "surface"}`,
                      testId: "ivol",
                      lineage: lineageFromEnvelope({
                        sources: data?.sources,
                        sourceLabel: sources,
                        asOf: payload.as_of ?? null,
                        ok: envelopeStatus === "ok",
                        reason: providerReason ?? null,
                        elapsedMs: data?.elapsed_ms ?? null,
                        grid: inspectorGridFromSurfaceData(built.data),
                      }),
                      summary: [
                        { label: "Surface", value: surfaceCaption },
                        { label: "Source", value: sources },
                        { label: "As of", value: payload.as_of ?? "—" },
                        { label: "Method", value: built.method ?? "—" },
                      ],
                    }}
                  />
                ) : (
                  <div data-testid="ivol-surface-gap" role="status" style={noticeStyle}>
                    <strong className="u-text-warn">Not drawn</strong>
                    <span className="u-text-secondary">{built.reason}</span>
                  </div>
                )}
                {built.data && isGridKind ? (
                  <SurfaceMetricsStrip
                    z={built.data.z}
                    unit={built.data.zFormat?.suffix?.trim() ?? ""}
                    multiplier={built.data.zFormat?.multiplier ?? 1}
                  />
                ) : null}
              </section>

              <CsvImportedSurface
                schema="ivol"
                axes={{ xLabel: "Strike", yLabel: "DTE", zLabel: "IV", unit: "%" }}
                title="Imported implied vol surface"
                testId="ivol-csv"
              />

              {kind === "sabr" ? (
                <section aria-label="SABR calibration">
                  <SabrFitPanel fits={analytics?.sabr ?? []} asOf={payload.as_of ?? null} />
                </section>
              ) : null}

              {/* Secondary table: real per-side smile for the active expiry. */}
              {smileRows.length > 0 ? (
                <section aria-label="IV smile — call vs put by strike">
                  <div style={sectionHeadStyle}>
                    <span style={sectionLabel}>
                      Smile · call vs put by strike
                    </span>
                    {expiries.length > 1 ? (
                      <Tabs
                        variant="segmented"
                        ariaLabel="Surface expiry"
                        items={expiries.map((e) => ({ id: e, label: e }))}
                        active={effectiveExpiry}
                        onChange={selectExpiry}
                      />
                    ) : null}
                  </div>
                  <DataGrid
                    columns={smileCols}
                    rows={smileRows}
                    rowKey={(r) => String(r.strike)}
                    density="compact"
                    ariaLabel={`IV smile — ${effectiveExpiry} call vs put by strike`}
                    defaultSortKey="strike"
                    defaultSortDir="ascending"
                    keyboardNavigable
                  />
                  <div className="u-text-mute" style={noteTextStyle}>
                    {`${smileRows.length} strike${smileRows.length === 1 ? "" : "s"} · ${effectiveExpiry || "—"}`}
                  </div>
                </section>
              ) : null}
            </div>
          </PaneState>
        </PaneBody>
        <PaneFooter>
          <StatusSection label="provider" value={sources} />
          <StatusDivider />
          <StatusSection
            label="status"
            value={envelopeStatus ?? "—"}
            tone={isLive ? "positive" : "warn"}
          />
          <StatusDivider />
          <StatusSection label="cells" value={surfaceCells.length} />
          <StatusDivider />
          <StatusSection
            label="elapsed"
            value={`${data?.elapsed_ms?.toFixed(0) ?? "—"} ms`}
          />
        </PaneFooter>
      </Pane>
    </div>
  );
}

/* ── styles (existing tokens/classes only — no new global CSS) ──────── */

const kpiGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
  gap: 10,
};

const noticeStyle: CSSProperties = {
  border: "1px solid color-mix(in srgb, var(--warn) 40%, transparent)",
  background: "var(--warn-soft)",
  borderRadius: "var(--radius-sm)",
  padding: "9px 10px",
  display: "grid",
  gap: 4,
  fontSize: "var(--font-size-md)",
};

const sectionHeadStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 10,
  marginBottom: 6,
  flexWrap: "wrap",
};

const controlStripStyle: CSSProperties = {
  display: "flex",
  alignItems: "flex-end",
  gap: 14,
  flexWrap: "wrap",
  marginBottom: 8,
};

const controlLabelStyle: CSSProperties = {
  display: "grid",
  gap: 4,
};

const sourceStyle: CSSProperties = {
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
  fontVariantNumeric: "tabular-nums",
};

const selectStyle: CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontSize: "var(--font-size-2xs)",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-display)",
  background: "var(--surface-2)",
  border: "1px solid var(--border-card)",
  borderRadius: "var(--radius-sm)",
  padding: "4px 6px",
};

const sectionLabel: CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontSize: "var(--font-size-2xs)",
  letterSpacing: "var(--tracking-label)",
  color: "var(--text-mute)",
};

const tinyMeta: CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontVariantNumeric: "tabular-nums",
  fontSize: "var(--font-size-2xs)",
};

const noteTextStyle: CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontSize: "var(--font-size-2xs)",
  marginTop: 4,
};

const primaryNum: CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-display)",
};

const mutedNum: CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-secondary)",
};

export default IVOLPane;
