/**
 * OVDV — FX Option Volatility Surface.
 *
 * One screen, one job: the surf. The tenor×delta vol matrix is the primary
 * visual and is drawn by the shared SurfaceView (3D, Heat, Lines, Table), which
 * remembers the last view. The ATM term structure reads the backend's REAL
 * `series[].atm_vol_pct`; the 25Δ RR / BF cards read the real card fields.
 *
 *  Header : pair segmented control + basket + CSV + load-state pill.
 *  Strip  : DTE window, strike window and IV method, generated from the OVDV
 *           seed manifest (label, help, options, bounds and seed default).
 *  KPI    : ATM (1M anchor), 25Δ RR, 25Δ BF, term slope — 4 cards, no
 *           duplicate trend sparks (the term panel is the one term view).
 *  Primary: SurfaceView over tenor × delta. A quote that is not in the
 *           payload is a gap, never zero. The source is stated on the card.
 *  Term   : one compact Sparkline panel fed by `series[].atm_vol_pct`.
 *  Notice : ONE panel max — the reference-model context and provider
 *           warnings share it (no stacked amber boxes).
 *  Footer : provenance once (provider · mode · vol src · cells · elapsed).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  PaneState,
  Sparkline,
  StatCard,
  StatusDivider,
  StatusSection,
} from "@/design-system";
import {
  buildGridCsv,
  downloadGridCsv,
  gridCsvFilename,
  type GridCsvColumn,
} from "@/design-system/grid-csv";
import { useFunction } from "@/lib/useFunction";
import { useVisibilityTick } from "@/lib/useVisibilityTick";
import { useManifest } from "@/manifest/registry";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentNumber, usePersistentOption, usePersistentString } from "./function-control-state";
import { basketNotice, parseBasket } from "./surface/basket";
import {
  dteCaption,
  isIsoDay,
  ivCaption,
  ovdvAppliedPeriodCaption,
  type OvdvAppliedHistory,
  ovdvLookbackFromSeed,
  ovdvLookbackLabel,
  ovdvOptionLabel,
  ovdvPeriodCaption,
  ovdvPeriodRequestParams,
  ovdvStripFromManifest,
  parseDteField,
  parseOptionalNumber,
  quoteCaption,
  strikeCaption,
  type OvdvControlValues,
  type OvdvPeriodValues,
  type OvdvStripControl,
} from "./surface/ovdv-controls";
import type { FunctionPaneProps } from "./registry-types";
import { PersistentSurfaceView } from "./surface/PersistentSurfaceView";
import { SurfaceMetricsStrip } from "./surface/SurfaceMetricsStrip";
import { inspectorGridFromSurfaceData, lineageFromEnvelope } from "./surface/SurfaceInspector";
import { CsvImportedSurface } from "./surface/CsvImportedSurface";
import { ovdvSurfaceData } from "./surface/ovdv-surface";

interface SurfaceRow {
  tenor?: string;
  delta?: string;
  vol?: number;
  vol_decimal?: number;
  tenor_years?: number;
  source_mode?: string;
}

interface TermPoint {
  tenor?: string;
  tenor_years?: number;
  /** Backend ATM-term field name (percent). Real realized-vol anchor. */
  atm_vol_pct?: number;
  /** Legacy alias kept for older payloads. */
  vol?: number;
}

interface OVDVCard {
  key?: string;
  label?: string;
  value?: number | string | null;
}

interface OVDVPayload {
  pair?: string;
  as_of?: string;
  status?: string;
  reason?: string;
  surface?: SurfaceRow[];
  rows?: SurfaceRow[];
  series?: TermPoint[];
  cards?: OVDVCard[] | Record<string, unknown>;
  vol_source?: string;
  /** "user_quotes" only when the caller supplied both 25Δ RR and BF. */
  smile_source?: string;
  data_mode?: string;
  source_mode?: string;
  tenors?: string[];
  delta_buckets?: string[];
  methodology?: string;
  warnings?: string[];
  atm_vol_pct?: number | null;
  /** The 1M anchor; null when no 1M tenor is in the window (never a neighbour's value). */
  atm_1m_vol_pct?: number | null;
  risk_reversal_25d_pct?: number;
  butterfly_25d_pct?: number;
  /** The realized-vol history window the backend applied (see ovdv_history_request). */
  history?: OvdvAppliedHistory;
}

const PAIRS = [
  { id: "EURUSD", label: "EUR/USD" },
  { id: "USDJPY", label: "USD/JPY" },
  { id: "GBPUSD", label: "GBP/USD" },
  { id: "AUDUSD", label: "AUD/USD" },
  { id: "USDCHF", label: "USD/CHF" },
] as const;
type PairId = (typeof PAIRS)[number]["id"];
const PAIR_IDS = PAIRS.map((p) => p.id);

// Canonical delta order across the smile (puts -> ATM -> calls).
const DELTA_ORDER = ["10P", "25P", "ATM", "25C", "10C"];
/** A one-tenor or one-delta grid is a curve: 3D and heat stay listed but disabled, with the reason. */
const CURVE_GRID_REASONS: Partial<Record<"3d" | "heat", string>> = {
  "3d": "Needs at least 2 tenors and 2 deltas; this grid is a single curve.",
  heat: "Heat needs at least 2 tenors and 2 deltas; this grid is a single curve.",
};
const REFRESH_MS = 60_000;

export function OVDVPane({ code }: FunctionPaneProps) {
  const [pair, setPair] = usePersistentOption<PairId>(
    "showme.ovdv-pair",
    PAIR_IDS,
    "EURUSD",
  );
  // Bundle D / PERF-04. Visibility-aware poll. The tick drives a refetch via
  // the effect below and is deliberately NOT part of the fetch params: a
  // changing param key would re-key useFunction and flash the skeleton.
  const tick = useVisibilityTick(REFRESH_MS);
  // A basket is typed for this visit only. OVDV draws one pair at a time, so a
  // multi-pair basket is named as not supported rather than averaged.
  const [basketDraft, setBasketDraft] = useState("");

  // Control strip: generated from the OVDV seed manifest. Until the manifest
  // loads there is no strip, so no control value is invented or sent.
  const manifest = useManifest(code);
  const strip = useMemo(() => ovdvStripFromManifest(manifest), [manifest]);
  const stripBy = useMemo(() => {
    const map: Partial<Record<string, OvdvStripControl>> = {};
    for (const c of strip) map[c.name] = c;
    return map;
  }, [strip]);
  const seedStrike =
    typeof stripBy.strike_window_pct?.seedDefault === "number"
      ? stripBy.strike_window_pct.seedDefault
      : null;
  const seedIv =
    typeof stripBy.iv_method?.seedDefault === "string" ? stripBy.iv_method.seedDefault : null;
  const [dteMin, setDteMin] = useState("");
  const [dteMax, setDteMax] = useState("");
  // Optional 25Δ quotes: typed by the user, never seeded. Blank means not quoted.
  const [rrText, setRrText] = useState("");
  const [bfText, setBfText] = useState("");
  const [storedStrike, setStrike] = usePersistentNumber("showme.ovdv.strike-window", 0);
  const [storedIv, setIvMethod] = usePersistentString("showme.ovdv.iv-method", "realized_stdev");
  // Period: the realized-vol history window. The lookback presets and seed default come
  // from the seed; the start and end dates are typed per visit and never seeded.
  const lookbackSpec = useMemo(() => ovdvLookbackFromSeed(manifest), [manifest]);
  const [storedLookback, setStoredLookback] = usePersistentString(
    "showme.ovdv.lookback",
    lookbackSpec.seedDefault ?? "",
  );
  const [periodStart, setPeriodStart] = useState("");
  const [periodEnd, setPeriodEnd] = useState("");
  // A stored preset the seed no longer offers falls back to the seed default.
  const lookbackValue =
    lookbackSpec.options.length === 0 || lookbackSpec.options.includes(storedLookback)
      ? storedLookback
      : (lookbackSpec.seedDefault ?? storedLookback);
  const periodValues: OvdvPeriodValues = {
    lookback: lookbackValue,
    start: periodStart,
    end: periodEnd,
  };
  const ivOptions = stripBy.iv_method?.options ?? [];
  // A stored method the seed no longer offers falls back to the seed default.
  const ivValue =
    ivOptions.length === 0 || ivOptions.includes(storedIv) ? storedIv : (seedIv ?? storedIv);
  const controlValues: OvdvControlValues = {
    dteMin,
    dteMax,
    strikeWindowPct: storedStrike,
    ivMethod: ivValue,
  };
  // Only a value that differs from the seed (or a bound the user typed) is sent.
  // Written as a literal plus per-control writes so the pane-params extractor
  // can read every key. useFunction keys its fetch on a stable stringify.
  const requestParams: Record<string, string | number> = { pair };
  const dteMinValue = parseDteField(controlValues.dteMin);
  const dteMaxValue = parseDteField(controlValues.dteMax);
  if (dteMinValue != null) requestParams.dte_min = dteMinValue;
  if (dteMaxValue != null) requestParams.dte_max = dteMaxValue;
  if (seedStrike != null && controlValues.strikeWindowPct !== seedStrike) {
    requestParams.strike_window_pct = controlValues.strikeWindowPct;
  }
  if (seedIv != null && controlValues.ivMethod !== seedIv) {
    requestParams.iv_method = controlValues.ivMethod;
  }
  // The Period row: a lookback the seed default does not cover, or a typed start/end date.
  const periodParams = ovdvPeriodRequestParams(periodValues, lookbackSpec.seedDefault);
  if (periodParams.lookback !== undefined) requestParams.lookback = periodParams.lookback;
  if (periodParams.start_date !== undefined) requestParams.start_date = periodParams.start_date;
  if (periodParams.end_date !== undefined) requestParams.end_date = periodParams.end_date;
  const rrValue = parseOptionalNumber(rrText);
  const bfValue = parseOptionalNumber(bfText);
  if (rrValue != null) requestParams.risk_reversal_25d = rrValue;
  if (bfValue != null) requestParams.butterfly_25d = bfValue;

  const { state, data, error, refetch } = useFunction<unknown>({
    code,
    params: requestParams,
  });
  useEffect(() => {
    if (tick === 0) return;
    refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tick is the trigger
  }, [tick]);

  const payload = useMemo<OVDVPayload>(
    () =>
      data?.data && typeof data.data === "object" && !Array.isArray(data.data)
        ? (data.data as OVDVPayload)
        : {},
    [data?.data],
  );

  const surface = useMemo<SurfaceRow[]>(() => {
    const raw = Array.isArray(payload.surface)
      ? payload.surface
      : Array.isArray(payload.rows)
        ? payload.rows
        : [];
    return raw.filter((r) => r && typeof r.tenor === "string");
  }, [payload.surface, payload.rows]);

  const series = useMemo<TermPoint[]>(
    () => (Array.isArray(payload.series) ? payload.series : []),
    [payload.series],
  );

  // Distinct tenor rows in chronological order; distinct delta columns.
  const tenors = useMemo<string[]>(() => {
    const seen: string[] = [];
    const fromPayload = Array.isArray(payload.tenors) ? payload.tenors : [];
    for (const t of fromPayload) if (t && !seen.includes(t)) seen.push(t);
    for (const r of surface) {
      if (r.tenor && !seen.includes(r.tenor)) seen.push(r.tenor);
    }
    return seen;
  }, [payload.tenors, surface]);

  const deltas = useMemo<string[]>(() => {
    const present = new Set<string>();
    for (const r of surface) if (r.delta) present.add(r.delta);
    const ordered = DELTA_ORDER.filter((d) => present.has(d));
    // Any non-standard buckets get appended after the canonical ones.
    for (const d of present) if (!ordered.includes(d)) ordered.push(d);
    return ordered.length ? ordered : DELTA_ORDER;
  }, [surface]);

  // Fast lookup: tenor -> delta -> vol(%).
  const cellMap = useMemo(() => {
    const m = new Map<string, Map<string, number>>();
    for (const r of surface) {
      if (!r.tenor || !r.delta || typeof r.vol !== "number") continue;
      if (!m.has(r.tenor)) m.set(r.tenor, new Map());
      m.get(r.tenor)!.set(r.delta, r.vol);
    }
    return m;
  }, [surface]);

  const volStats = useMemo(() => {
    const vals = surface
      .map((r) => r.vol)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    if (!vals.length) return { min: 0, max: 0 };
    return { min: Math.min(...vals), max: Math.max(...vals) };
  }, [surface]);

  // Cards may arrive as an array [{key,label,value}] or as a dict {key: value}.
  const cardLookup = useMemo<Record<string, number | undefined>>(() => {
    const out: Record<string, number | undefined> = {};
    const c = payload.cards;
    if (Array.isArray(c)) {
      for (const card of c) {
        if (card && typeof card.key === "string") {
          out[card.key] = toNum(card.value);
        }
      }
    } else if (c && typeof c === "object") {
      for (const [k, v] of Object.entries(c)) out[k] = toNum(v);
    }
    return out;
  }, [payload.cards]);

  const cardVal = (key: string, topLevel?: number | null): number | undefined =>
    cardLookup[key] ?? toNum(topLevel);

  const dataMode = payload.data_mode ?? payload.source_mode ?? "modeled";
  const volSource = payload.vol_source ?? "user_inputs";
  const isLive = volSource === "live_realized_vol";
  // The 25Δ RR / BF are shown only when the backend reports user-quoted
  // wings. A missing or "not_quoted" smile is an honest absence, not 0.
  const smileQuoted = payload.smile_source === "user_quotes";

  // FIX R1-H/R2-#1: the failure disposition comes from the ENVELOPE status
  // (`data.status`, falling back to the payload status) — never from the
  // local fetch state. A provider outage must not render a green "ok" pill
  // or drop the provider reason.
  const callStatus = data?.status ?? payload.status;
  const statusOverride =
    callStatus && callStatus !== "ok" ? callStatus : undefined;
  const providerReason = payload.reason ?? data?.reason ?? null;

  const warningsList = useMemo<string[]>(() => {
    const fromPayload = Array.isArray(payload.warnings) ? payload.warnings : [];
    const fromEnvelope = Array.isArray(data?.warnings) ? data.warnings : [];
    return [...fromPayload, ...fromEnvelope.map((w) => String(w))];
  }, [payload.warnings, data?.warnings]);

  // With no vol source the backend reports provider_unavailable and emits no
  // sources; the footer must not name a reference model that was never used.
  const sources =
    data?.sources?.join(", ") ||
    (isLive ? "yfinance" : statusOverride ? "none" : "user_inputs");

  // ATM term-structure points (chronological) for the term panel.
  // Preferred source: the REAL `series[].atm_vol_pct` (verified live 2026-09-12:
  // {tenor, atm_vol_pct}); the grid's ATM column is only a fallback when the
  // series is absent (same real values, just pivoted).
  const term = useMemo<{ tenor: string; vol: number }[]>(() => {
    const fromSeries = series
      .map((p) => ({
        tenor: p.tenor ?? "—",
        vol: typeof p.vol === "number" ? p.vol : p.atm_vol_pct,
      }))
      .filter(
        (p): p is { tenor: string; vol: number } =>
          typeof p.vol === "number" && Number.isFinite(p.vol),
      );
    if (fromSeries.length) return fromSeries;
    return tenors
      .map((t) => ({ tenor: t, vol: cellMap.get(t)?.get("ATM") }))
      .filter(
        (p): p is { tenor: string; vol: number } =>
          typeof p.vol === "number" && Number.isFinite(p.vol),
      );
  }, [series, tenors, cellMap]);

  const atmVals = term.map((p) => p.vol);
  const frontAtm = atmVals[0];
  const backAtm = atmVals[atmVals.length - 1];
  const termSlope =
    frontAtm != null && backAtm != null ? backAtm - frontAtm : null;
  const slopeTone: "neutral" | "positive" | "negative" =
    termSlope == null ? "neutral" : termSlope >= 0 ? "positive" : "negative";

  const rr = smileQuoted
    ? cardVal("risk_reversal_25d_pct", payload.risk_reversal_25d_pct)
    : undefined;
  const bf = smileQuoted
    ? cardVal("butterfly_25d_pct", payload.butterfly_25d_pct)
    : undefined;
  // The 1M anchor. The backend reports it as null when no 1M tenor is in the window, so a
  // neighbouring tenor is never shown under the "1M" label. Older payloads without the key
  // keep the previous card lookup.
  const atmQuote =
    "atm_1m_vol_pct" in payload
      ? toNum(payload.atm_1m_vol_pct)
      : (cardVal("atm_vol_pct", payload.atm_vol_pct) ?? frontAtm);

  /* ── surface model (shared SurfaceView) ───────────────────────────── */

  const surfaceData = useMemo(
    () =>
      ovdvSurfaceData({
        rows: surface,
        tenors,
        deltas,
        basis: payload.vol_source === "live_realized_vol" ? "realized, % vol" : "user-quoted, % vol",
      }),
    [surface, tenors, deltas, payload.vol_source],
  );

  // FIX R2-#2: the term sparkline must fill its panel. The kit Sparkline
  // takes a pixel width, so we measure the panel (ResizeObserver) instead of
  // hard-coding 280px (~18% of the card on a desktop viewport).
  const [termRef, termWidth] = useMeasuredWidth<HTMLDivElement>(280);
  const csvColumns = useMemo<GridCsvColumn<SurfaceRow>[]>(
    () => [
      { key: "tenor", header: "Tenor", value: (r) => r.tenor ?? "" },
      { key: "tenor_years", header: "TenorYears", value: (r) => r.tenor_years ?? "" },
      { key: "delta", header: "Delta", value: (r) => r.delta ?? "" },
      { key: "vol", header: "VolPct", value: (r) => r.vol ?? "" },
    ],
    [],
  );
  const exportCsv = () => {
    const csv = buildGridCsv(csvColumns, surface);
    downloadGridCsv(gridCsvFilename(`ovdv-${payload.pair ?? pair}`), csv);
  };

  // The provenance notice is always shown for a live surface too: a green
  // "live" state must not hide that the ATM values are realized vol and that
  // the smile is not quoted.
  const showNotice =
    (state === "ok" || state === "refreshing") && surface.length > 0;
  const surfaceHeadLabel = isLive
    ? "Realized-vol anchor · tenor × delta (%, not option-implied)"
    : volSource === "user_inputs"
      ? "User-quoted vol · tenor × delta (%)"
      : "Reference vol model · tenor × delta (%)";

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title={`FX vol surface — ${payload.pair ?? pair}`}
          subtitle={`${payload.pair ?? pair} · poll ${REFRESH_MS / 1000}s`}
          trailing={
            <FunctionControlGroup>
              <SegmentedControl
                label="PAIR"
                value={pair}
                options={PAIRS.map((p) => ({ value: p.id, label: p.label }))}
                onChange={(next) => setPair(next as PairId)}
                title="Currency pair"
              />
              <label style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
                <span className="u-text-mute">Basket</span>
                <input
                  aria-label="Basket symbols"
                  type="text"
                  placeholder="e.g. EURUSD, GBPUSD"
                  value={basketDraft}
                  onChange={(e) => setBasketDraft(e.target.value)}
                  style={{
                    width: 150,
                    fontFamily: "var(--font-mono)",
                    fontSize: "var(--font-size-2xs)",
                    fontVariantNumeric: "tabular-nums",
                    color: "var(--text-display)",
                    background: "var(--surface-2)",
                    border: "1px solid var(--border-card)",
                    borderRadius: "var(--radius-sm)",
                    padding: "4px 6px",
                  }}
                />
              </label>
              <button
                type="button"
                className="btn btn--ghost"
                onClick={exportCsv}
                disabled={surface.length === 0}
                title="Download CSV"
                aria-label={`Download ${surface.length} surface cells as CSV`}
              >
                CSV
              </button>
              <LoadStatePill
                state={state}
                status={statusOverride ?? payload.data_mode}
              />

            </FunctionControlGroup>
          }
        />
        <PaneBody>
          {strip.length > 0 ? (
            <>
            <OvdvPeriodRow
              options={lookbackSpec.options}
              values={periodValues}
              seedLookback={lookbackSpec.seedDefault}
              appliedCaption={payload.history ? ovdvAppliedPeriodCaption(payload.history) : null}
              onLookback={setStoredLookback}
              onStart={setPeriodStart}
              onEnd={setPeriodEnd}
            />
            <OvdvControlStrip
              controls={strip}
              dteMin={dteMin}
              dteMax={dteMax}
              onDteMin={setDteMin}
              onDteMax={setDteMax}
              strike={storedStrike}
              seedStrike={seedStrike}
              onStrike={setStrike}
              iv={ivValue}
              seedIv={seedIv}
              onIv={setIvMethod}
              rr={rrText}
              bf={bfText}
              onRr={setRrText}
              onBf={setBfText}
            />
            </>
          ) : (
            <p className="u-text-mute" style={tinyNote} data-testid="ovdv-strip-pending">
              Controls appear once the OVDV seed manifest loads.
            </p>
          )}
          <PaneState
            state={state}
            error={error}
            empty={surface.length === 0}
            emptyTitle={
              statusOverride === "provider_unavailable"
                ? "Vol surface provider unavailable"
                : statusOverride === "input_error"
                  ? "Check the OVDV controls"
                  : statusOverride === "no_tenors_in_range"
                    ? "No tenor inside the DTE window"
                    : "No vol surface"
            }
            emptyBody={
              providerReason ? (
                <span style={reasonClampStyle} title={providerReason}>
                  {providerReason}
                </span>
              ) : (
                `No OVDV vol surface for ${payload.pair ?? pair}.`
              )
            }
            onRetry={refetch}
            className="u-grid-gap-14"
          >
            {showNotice && (
              <div
                role="status"
                aria-label="Data quality notice"
                data-testid="ovdv-notice"
                style={noticeStyle}
              >
                {!isLive && (
                  <div>
                    <strong className="u-text-warn">
                      {volSource === "user_inputs"
                        ? "User-quoted vol"
                        : "Reference vol model"}
                    </strong>{" "}
                    <span className="u-text-secondary">
                      ATM curve labelled <code>{dataMode}</code> — no live OTC FX
                      vol vendor configured. Reference, not vendor-quoted OTC vols.
                    </span>
                  </div>
                )}
                {isLive && (
                  <div>
                    <strong className="u-text-warn">Realized vol, not implied</strong>{" "}
                    <span className="u-text-secondary">
                      ATM values are trailing realized vol from yfinance; no OTC
                      option quotes are configured, so these are not implied vols.
                    </span>
                  </div>
                )}
                {!smileQuoted && (
                  <div>
                    <strong className="u-text-warn">25Δ RR / BF not quoted</strong>{" "}
                    <span className="u-text-secondary">
                      No market option-quote source; the smile wings are not shown.
                    </span>
                  </div>
                )}
                {warningsList.slice(0, 3).map((w, i) => (
                  <div key={i} className="u-text-secondary">
                    {w}
                  </div>
                ))}
              </div>
            )}

            <section style={kpiGrid} aria-label="OVDV KPI ribbon">
              <StatCard
                label="ATM vol (1M)"
                value={fmtPct(atmQuote)}
                caption={atmQuote == null ? "no 1M tenor in window" : "realized-vol anchor"}
                tone="neutral"
              />
              <StatCard
                label="25Δ risk reversal"
                value={rr == null ? "—" : fmtPctSigned(rr)}
                caption={
                  rr == null ? "not quoted · no market source" : "call − put · 25Δ · user quote"
                }
                tone={rr == null ? "neutral" : rr >= 0 ? "positive" : "negative"}
              />
              <StatCard
                label="25Δ butterfly"
                value={bf == null ? "—" : fmtPct(bf)}
                caption={
                  bf == null ? "not quoted · no market source" : "wing convexity · 25Δ · user quote"
                }
                tone="neutral"
              />
              <StatCard
                label="Term slope"
                value={
                  termSlope == null
                    ? "—"
                    : `${termSlope >= 0 ? "+" : ""}${termSlope.toFixed(2)} pp`
                }
                // R2-#5/F5: the tenor range is stated once, on the term
                // panel head — the KPI caption names the slope basis instead.
                caption="back − front"
                tone={slopeTone}
              />
            </section>

            {basketNotice(parseBasket(basketDraft), payload.pair ?? pair, "OVDV") ? (
              <div
                data-testid="ovdv-basket-unsupported"
                role="status"
                style={{
                  border: "1px solid color-mix(in srgb, var(--warn) 40%, transparent)",
                  background: "var(--warn-soft)",
                  borderRadius: "var(--radius-sm)",
                  padding: "9px 10px",
                  fontSize: "var(--font-size-md)",
                }}
              >
                <strong className="u-text-warn">Basket not supported for this surface</strong>{" "}
                <span className="u-text-secondary">
                  {basketNotice(parseBasket(basketDraft), payload.pair ?? pair, "OVDV")}
                </span>
              </div>
            ) : null}
            <section aria-label="FX vol surface grid" style={surfaceSection}>
              <div style={sectionHead}>
                <span style={sectionLabel}>{surfaceHeadLabel}</span>
                <span style={sectionLabel}>
                  {fmtPct(volStats.min)} – {fmtPct(volStats.max)}
                </span>
              </div>
              {surfaceData ? (
                <PersistentSurfaceView
                  storageKey="showme.ovdv.surface-view"
                  data={surfaceData}
                  unsupported={tenors.length > 1 && deltas.length > 1 ? undefined : CURVE_GRID_REASONS}
                  title="Tenor × delta vol"
                  subtitle={`${tenors.length} tenors · ${deltas.length} deltas · ${payload.pair ?? pair}`}
                  height={260}
                  source={sources}
                  asOf={payload.as_of ?? null}
                  note="A quote missing from the payload is a gap (—), never zero."
                  exportName={`ovdv-${payload.pair ?? pair}`}
                  testId="ovdv-surface"
                  inspector={{
                    payload,
                    grid: inspectorGridFromSurfaceData(surfaceData),
                    exportName: `ovdv-${payload.pair ?? pair}`,
                    testId: "ovdv",
                    lineage: lineageFromEnvelope({
                      sources: data?.sources,
                      sourceLabel: sources,
                      asOf: payload.as_of ?? null,
                      ok: !statusOverride,
                      reason: providerReason,
                      elapsedMs: data?.elapsed_ms ?? null,
                      grid: inspectorGridFromSurfaceData(surfaceData),
                    }),
                    summary: [
                      { label: "Pair", value: payload.pair ?? pair },
                      { label: "Source", value: sources },
                      { label: "As of", value: payload.as_of ?? "—" },
                      { label: "Tenors", value: tenors.length },
                      { label: "Deltas", value: deltas.length },
                    ],
                  }}
                />
              ) : (
                <span style={emptyCellStyle}>—</span>
              )}
              {surfaceData ? <SurfaceMetricsStrip z={surfaceData.z} unit="%" /> : null}
            </section>

            <CsvImportedSurface
              schema="ovdv"
              axes={{ xLabel: "Delta", yLabel: "Tenor (days)", zLabel: "Skew", unit: "vol pts" }}
              title="Imported option vol delta surface"
              testId="ovdv-csv"
            />

            <section aria-label="ATM term structure" style={termSection}>
              <div style={sectionHead}>
                <span style={sectionLabel}>
                  ATM term structure · realized vol
                </span>
                <span style={sectionLabel}>
                  {term.length ? `${term[0].tenor} → ${term[term.length - 1].tenor}` : "—"}
                </span>
              </div>
              {term.length > 0 ? (
                <div
                  ref={termRef}
                  style={measureWrap}
                  data-testid="ovdv-term-measure"
                >
                  <Sparkline
                    values={atmVals}
                    width={termWidth}
                    height={48}
                    tone={slopeTone}
                    ariaLabel={`ATM vol by tenor: ${term
                      .map((p) => `${p.tenor} ${p.vol.toFixed(2)}`)
                      .join(", ")}`}
                  />
                </div>
              ) : (
                <span style={emptyCellStyle}>—</span>
              )}
            </section>
          </PaneState>
        </PaneBody>
        <PaneFooter>
          <StatusSection label="provider" value={sources} />
          <StatusDivider />
          <StatusSection
            label="mode"
            // FIX R1-H/R2-#1: on a failure envelope the footer mode reads the
            // call status (provider_unavailable) instead of claiming a mode
            // the data never reached.
            value={statusOverride ?? dataMode}
            tone={isLive && !statusOverride ? "positive" : "warn"}
          />
          <StatusDivider />
          <StatusSection label="vol src" value={volSource} />
          <StatusDivider />
          <StatusSection label="cells" value={surface.length} />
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

interface OvdvControlStripProps {
  controls: OvdvStripControl[];
  rr: string;
  bf: string;
  onRr: (value: string) => void;
  onBf: (value: string) => void;
  dteMin: string;
  dteMax: string;
  onDteMin: (value: string) => void;
  onDteMax: (value: string) => void;
  strike: number;
  seedStrike: number | null;
  onStrike: (value: number) => void;
  iv: string;
  seedIv: string | null;
  onIv: (value: string) => void;
}

interface OvdvPeriodRowProps {
  options: string[];
  values: OvdvPeriodValues;
  seedLookback: string | null;
  /** The window the last response applied (backend payload); null until a response arrives. */
  appliedCaption: string | null;
  onLookback: (value: string) => void;
  onStart: (value: string) => void;
  onEnd: (value: string) => void;
}

/**
 * The Period row: lookback presets from the seed plus an optional start and end date.
 * A date range overrides the lookback (the caption says so). Clearing returns to the lookback.
 * The caption states the applied window from the response; before one arrives it describes the request.
 */
function OvdvPeriodRow({
  options,
  values,
  seedLookback,
  appliedCaption,
  onLookback,
  onStart,
  onEnd,
}: OvdvPeriodRowProps) {
  const datesSet = values.start !== "" || values.end !== "";
  return (
    <div role="group" aria-label="Period" data-testid="ovdv-period-row" style={stripWrap}>
      <div style={stripRow}>
        <div style={fieldStyle}>
          <span style={sectionLabel}>Period</span>
          <span className="u-text-mute" style={captionStyle} data-testid="ovdv-period-caption">
            {appliedCaption ?? ovdvPeriodCaption(values, seedLookback)}
          </span>
          {options.length > 0 ? (
            <SegmentedControl<string>
              label=""
              title="Lookback"
              value={values.lookback}
              options={options.map((o) => ({ value: o, label: ovdvLookbackLabel(o) }))}
              onChange={onLookback}
            />
          ) : null}
        </div>
        <label style={fieldStyle}>
          <span style={sectionLabel}>Start date</span>
          <input
            type="date"
            aria-label="Start date"
            value={values.start}
            max={isIsoDay(values.end) ? values.end : undefined}
            onChange={(e) => onStart(e.target.value)}
            style={inputStyle}
          />
        </label>
        <label style={fieldStyle}>
          <span style={sectionLabel}>End date</span>
          <input
            type="date"
            aria-label="End date"
            value={values.end}
            min={isIsoDay(values.start) ? values.start : undefined}
            onChange={(e) => onEnd(e.target.value)}
            style={inputStyle}
          />
        </label>
        {datesSet ? (
          <button
            type="button"
            onClick={() => {
              onStart("");
              onEnd("");
            }}
            style={clearDatesStyle}
          >
            Clear dates
          </button>
        ) : null}
      </div>
    </div>
  );
}

const clearDatesStyle: CSSProperties = {
  alignSelf: "flex-end",
  background: "none",
  border: "none",
  color: "var(--accent)",
  cursor: "pointer",
  font: "inherit",
  padding: "4px 0",
};

/**
 * The OVDV control strip. Every label, help text, option list, bound and seed
 * default comes from the seed manifest; the caption on each control states
 * whether its value is the seed default or the user's choice.
 */
function OvdvControlStrip({
  controls,
  rr,
  bf,
  onRr,
  onBf,
  dteMin,
  dteMax,
  onDteMin,
  onDteMax,
  strike,
  seedStrike,
  onStrike,
  iv,
  seedIv,
  onIv,
}: OvdvControlStripProps) {
  const ivControl = controls.find((c) => c.name === "iv_method");
  return (
    <div style={stripWrap}>
      <div role="group" aria-label="Surface controls" data-testid="ovdv-control-strip" style={stripRow}>
        {controls.map((c) => {
          if (c.name === "dte_min" || c.name === "dte_max") {
            const isMin = c.name === "dte_min";
            const value = isMin ? dteMin : dteMax;
            return (
              <label key={c.name} style={fieldStyle}>
                <span style={sectionLabel}>{c.label}</span>
                <span className="u-text-mute" style={captionStyle}>
                  {dteCaption(value, isMin ? "min" : "max")}
                </span>
                <input
                  type="number"
                  aria-label={c.label}
                  title={c.description}
                  min={c.min ?? undefined}
                  max={c.max ?? undefined}
                  step={c.step ?? undefined}
                  placeholder="none"
                  value={value}
                  onChange={(e) => (isMin ? onDteMin : onDteMax)(e.target.value)}
                  style={inputStyle}
                />
              </label>
            );
          }
          if (c.name === "strike_window_pct") {
            const min = c.min ?? 0;
            const max = c.max ?? 100;
            return (
              <label key={c.name} style={fieldStyle}>
                <span style={sectionLabel}>{c.label}</span>
                <span className="u-text-mute" style={captionStyle}>
                  {seedStrike == null
                    ? `${strike}% (you)`
                    : strikeCaption(strike, seedStrike)}
                </span>
                <input
                  type="number"
                  aria-label={c.label}
                  title={c.description}
                  min={min}
                  max={max}
                  step={c.step ?? undefined}
                  value={strike}
                  onChange={(e) => {
                    // A cleared field is not 0: keep the last value until a number is typed.
                    if (e.target.value.trim() === "") return;
                    const n = Number(e.target.value);
                    if (Number.isFinite(n)) onStrike(Math.min(max, Math.max(min, n)));
                  }}
                  style={inputStyle}
                />
              </label>
            );
          }
          if (c.name === "risk_reversal_25d" || c.name === "butterfly_25d") {
            const isRr = c.name === "risk_reversal_25d";
            const value = isRr ? rr : bf;
            return (
              <label key={c.name} style={fieldStyle}>
                <span style={sectionLabel}>{c.label}</span>
                <span className="u-text-mute" style={captionStyle}>
                  {quoteCaption(value)}
                </span>
                <input
                  type="number"
                  aria-label={c.label}
                  title={c.description}
                  min={c.min ?? undefined}
                  max={c.max ?? undefined}
                  step={c.step ?? undefined}
                  placeholder="not quoted"
                  value={value}
                  onChange={(e) => (isRr ? onRr : onBf)(e.target.value)}
                  style={inputStyle}
                />
              </label>
            );
          }
          return (
            <label key={c.name} style={fieldStyle}>
              <span style={sectionLabel}>{c.label}</span>
              <span className="u-text-mute" style={captionStyle}>
                {seedIv == null ? `${ovdvOptionLabel("iv_method", iv)} (you)` : ivCaption(iv, seedIv)}
              </span>
              <select
                aria-label={c.label}
                title={c.description}
                value={iv}
                onChange={(e) => onIv(e.target.value)}
                style={inputStyle}
              >
                {c.options.map((o) => (
                  <option key={o} value={o}>
                    {ovdvOptionLabel("iv_method", o)}
                  </option>
                ))}
              </select>
            </label>
          );
        })}
      </div>
      {ivControl ? (
        <p className="u-text-mute" style={tinyNote} data-testid="ovdv-iv-method-note">
          {ivControl.description}
        </p>
      ) : null}
    </div>
  );
}

function toNum(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/**
 * Measure a container's rendered width so a pixel-width kit chart fills it
 * (FIX R2-#2). Falls back to the previous fixed width when layout is
 * unavailable (jsdom / hidden pane) and re-measures on resize; no deps.
 */
function useMeasuredWidth<T extends HTMLElement>(
  fallback: number,
): [(node: T | null) => void, number] {
  const [width, setWidth] = useState(fallback);
  const roRef = useRef<ResizeObserver | null>(null);
  // Callback ref: the measured node is conditionally rendered (only when the
  // series exists), so a mount-time effect would measure nothing and never
  // retry. Attach the observer the moment the node attaches.
  const setRef = useCallback((node: T | null) => {
    roRef.current?.disconnect();
    roRef.current = null;
    if (!node) return;
    const measure = () => {
      const next = Math.round(node.getBoundingClientRect().width);
      if (next > 0) setWidth(next);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(node);
    roRef.current = ro;
  }, []);
  // No teardown effect: under StrictMode's double-mount React does not
  // re-invoke callback refs, so an effect cleanup would disconnect the
  // observer permanently (R3-N1). `setRef(null)` disconnects on unmount.
  return [setRef, width];
}

function fmtPct(v: number | undefined | null): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return `${v.toFixed(2)}%`;
}

function fmtPctSigned(v: number | undefined | null): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return `${v >= 0 ? "+" : ""}${v.toFixed(3)}%`;
}

/* ── styles (design tokens only) ───────────────────────────────────── */

const kpiGrid: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
  gap: 10,
};

const surfaceSection: CSSProperties = {
  minWidth: 0,
  display: "grid",
  gap: 6,
};

const termSection: CSSProperties = {
  minWidth: 0,
  display: "grid",
  gap: 6,
};

const sectionHead: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
};

const sectionLabel: CSSProperties = {
  color: "var(--text-mute)",
  fontFamily: "var(--font-mono)",
  fontSize: "var(--font-size-2xs)",
  letterSpacing: "0.08em",
  textTransform: "uppercase",
};






const emptyCellStyle: CSSProperties = {
  color: "var(--text-mute)",
  fontFamily: "var(--font-mono)",
  fontSize: "var(--font-size-xs)",
};



const noticeStyle: CSSProperties = {
  border: "1px solid color-mix(in srgb, var(--warn) 40%, transparent)",
  background: "var(--warn-soft)",
  borderRadius: "var(--radius-sm)",
  padding: "9px 10px",
  display: "grid",
  gap: 4,
  fontSize: "var(--font-size-sm)",
};

/** Two-line clamp for long provider diagnostics — full text via `title`. */
const reasonClampStyle: CSSProperties = {
  display: "-webkit-box",
  WebkitLineClamp: 2,
  WebkitBoxOrient: "vertical",
  overflow: "hidden",
  wordBreak: "break-word",
};

const stripWrap: CSSProperties = {
  display: "grid",
  gap: 4,
  minWidth: 0,
};

const stripRow: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 14,
  alignItems: "flex-end",
};

const fieldStyle: CSSProperties = {
  display: "grid",
  gap: 4,
  minWidth: 0,
};

const captionStyle: CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontSize: "var(--font-size-2xs)",
  fontVariantNumeric: "tabular-nums",
};

const inputStyle: CSSProperties = {
  width: 130,
  fontFamily: "var(--font-mono)",
  fontSize: "var(--font-size-2xs)",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-display)",
  background: "var(--surface-2)",
  border: "1px solid var(--border-card)",
  borderRadius: "var(--radius-sm)",
  padding: "4px 6px",
};

const tinyNote: CSSProperties = {
  margin: 0,
  fontSize: "var(--font-size-2xs)",
};

const measureWrap: CSSProperties = {
  width: "100%",
  minWidth: 0,
};
