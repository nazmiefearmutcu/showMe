/**
 * DCF — Discounted Cash Flow (two-stage FCFE valuation).
 *
 * Fully input-driven model desk: FCFE base ($M), shares ($M), high
 * growth %, terminal growth %, WACC % (all persisted under
 * `showme.dcf.*`) and a years segment drive the backend's two-stage
 * FCFE model. Headline cards put the model's fair value per share next
 * to a user-entered market mark (implied upside); the body shows the
 * discounted-cashflow table and the PV → equity-value bridge.
 *
 * Data honesty: this is a model, not a quote — when the backend reports
 * needs_input (e.g. no provider FCFE) or a model error (wacc ≤ terminal
 * growth) the pane surfaces that state verbatim instead of dressing up
 * the numbers. FCFE and shares are provider-sourced by default: the pane
 * sends them only when the user types an override (manual override is
 * labelled in the header and footer). No placeholder base is ever sent.
 */
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  Skeleton,
  StatCard,
  StatusDivider,
  StatusSection,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { defaultSymbolForFunction } from "@/lib/symbols";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import {
  usePersistentNumber,
  usePersistentOption,
  usePersistentString,
} from "./function-control-state";
import { publishModelOutputs } from "@/sheet/model-outputs";
import {
  SheetLinkRow,
  isLinked,
  linkedOrTyped,
  useSheetCellReading,
} from "./sheet-link-field";
import type { FunctionPaneProps } from "./registry-types";

interface DCFCashflowRow {
  year?: number;
  growth?: number;
  fcfe?: number;
  pv?: number;
  discount_factor?: number;
}

interface DCFReverse {
  status?: string;
  reason?: string | null;
  market_price?: number | null;
  implied_growth_high?: number | null;
  bounds?: number[];
}

interface DCFBridgeRow {
  component?: string;
  value?: number;
}

interface DCFData {
  status?: string;
  error?: string;
  wacc?: number | null;
  discount_rate?: number | null;
  cost_of_equity?: number | null;
  wacc_source?: "input" | "cost_of_equity" | null;
  g_high?: number;
  g_terminal?: number;
  years?: number;
  starting_fcfe?: number;
  pv_explicit?: number;
  terminal_value?: number;
  pv_terminal?: number;
  terminal_value_share?: number | null;
  growth_fade?: boolean;
  reverse_dcf?: DCFReverse | null;
  equity_value?: number;
  fair_value_per_share?: number | null;
  shares_outstanding?: number | null;
  fcfe_source?: string | null;
  shares_source?: string | null;
  reason?: string;
  rows?: DCFCashflowRow[];
  bridge?: DCFBridgeRow[];
  methodology?: string;
}

const YEARS_OPTIONS = [
  { value: 3, label: "3y" },
  { value: 5, label: "5y" },
  { value: 7, label: "7y" },
  { value: 10, label: "10y" },
] as const;
const YEARS_IDS = YEARS_OPTIONS.map((o) => o.value);
const FADE_OPTIONS = [
  { value: "off", label: "Hold" },
  { value: "on", label: "Fade" },
] as const;
const FADE_IDS = FADE_OPTIONS.map((o) => o.value);

export function DCFPane({ code, symbol }: FunctionPaneProps) {
  // FCFE and shares are optional manual overrides ($M). Empty = provider.
  // Keys are *_override: the pre-fix pane wrote placeholder defaults (10000 /
  // 15000) to showme.dcf.fcfe / showme.dcf.shares, which must never be read
  // back as user overrides.
  const [fcfeM, setFcfeM] = usePersistentString("showme.dcf.fcfe_override", "");
  const [sharesM, setSharesM] = usePersistentString("showme.dcf.shares_override", "");
  const fcfeOverride = parseOverrideM(fcfeM);
  const sharesOverride = parseOverrideM(sharesM);
  // Defaults mirror the manifest (dcf_seed.py): stage-1 growth 8%, terminal 2.5%, 10y.
  // Growth and horizon keys were renamed (DCF#4): the pre-fix pane wrote 10 and 5
  // to showme.dcf.growth / showme.dcf.years on mount, and those placeholders must
  // not be read back as user choices.
  const [growthPct, setGrowthPct] = usePersistentNumber("showme.dcf.growth_high_pct", 8);
  const [termPct, setTermPct] = usePersistentNumber("showme.dcf.gterm", 2.5);
  // Review of DCF#1: WACC is optional. Empty = the backend's WACC model
  // (labelled wacc_source); the old always-sent 8% default made that path
  // unreachable. A new key so a persisted legacy "8" is not resurrected.
  const [waccM, setWaccM] = usePersistentString("showme.dcf.wacc_override_pct", "");
  const waccOverridePct = parseOverrideM(waccM);
  const [markPct, setMarkPct] = usePersistentNumber("showme.dcf.price", 0);
  // Sheet cell links (ui/src/sheet/cell-links.ts): a bound input reads its SHEET cell in the field's
  // own unit (percent fields take 8 for 8%). Only the link text is kept per viewer, never the value.
  const [growthLink, setGrowthLink] = usePersistentString("showme.dcf.link.growth_high_pct", "");
  const [termLink, setTermLink] = usePersistentString("showme.dcf.link.gterm", "");
  const [waccLink, setWaccLink] = usePersistentString("showme.dcf.link.wacc_override_pct", "");
  const [markLink, setMarkLink] = usePersistentString("showme.dcf.link.price", "");
  const growthReading = useSheetCellReading(growthLink);
  const termReading = useSheetCellReading(termLink);
  const waccReading = useSheetCellReading(waccLink);
  const markReading = useSheetCellReading(markLink);
  const growthEff = linkedOrTyped(growthPct, growthReading) ?? growthPct;
  const termEff = linkedOrTyped(termPct, termReading) ?? termPct;
  const waccOverrideEff = linkedOrTyped(waccOverridePct, waccReading);
  const markEff = linkedOrTyped(markPct, markReading) ?? markPct;
  const [years, setYears] = usePersistentOption<number>(
    "showme.dcf.projection_years",
    YEARS_IDS,
    10,
  );
  // Growth fade is off by default, so the two-stage result is unchanged unless chosen.
  const [fade, setFade] = usePersistentOption<string>(
    "showme.dcf.growth_fade",
    FADE_IDS,
    "off",
  );
  const effectiveSymbol =
    symbol || defaultSymbolForFunction(code, ["EQUITY", "ETF"]);
  const { state, data, error, refetch } = useFunction<DCFData>({
    code,
    symbol: effectiveSymbol,
    params: {
      ...(fcfeOverride != null ? { fcfe: fcfeOverride * 1e6 } : {}),
      ...(sharesOverride != null ? { shares_outstanding: sharesOverride * 1e6 } : {}),
      growth_high: round6(growthEff / 100),
      growth_terminal: round6(termEff / 100),
      ...(waccOverrideEff != null ? { wacc: round6(waccOverrideEff / 100) } : {}),
      // The MARK price is the reverse-DCF target as well as the upside reference, so the
      // solver and the upside card read the same number (sent only when the user set one).
      ...(markEff > 0 ? { market_price: markEff } : {}),
      years,
      growth_fade: fade === "on",
    },
    enabled: !!effectiveSymbol,
  });

  const payload = data?.data;
  const cashflows = useMemo(() => payload?.rows ?? [], [payload]);
  const bridge = useMemo(() => payload?.bridge ?? [], [payload]);
  const status = payload?.status ?? "—";
  const modelError = payload?.error ?? null;
  const needsInput = status === "needs_input";
  const manualOverride =
    payload?.fcfe_source === "user_override" || payload?.shares_source === "user_override";

  const fairValue = payload?.fair_value_per_share ?? null;

  // Headline outputs for SHEET's MODEL("DCF", name). Only an "ok" result is published; anything
  // else clears the last published values so a sheet never reads an old model run.
  useEffect(() => {
    publishModelOutputs(
      "DCF",
      payload?.status === "ok"
        ? {
            fair_value_per_share: payload.fair_value_per_share,
            equity_value: payload.equity_value,
            wacc: payload.wacc,
            terminal_value_share: payload.terminal_value_share,
          }
        : null,
      data?.asOf ?? null,
    );
  }, [payload, data?.asOf]);
  const mark = markEff > 0 ? markEff : null;
  const upsidePct =
    fairValue != null && mark != null && mark > 0
      ? (fairValue / mark - 1) * 100
      : null;
  const reverse = payload?.reverse_dcf ?? null;
  const reverseValue =
    reverse?.status === "ok" ? fmtPct(reverse.implied_growth_high) : "—";
  const reverseCaption = (() => {
    if (reverse?.status === "ok") {
      return reverse.market_price != null
        ? `STAGE-1 GROWTH AT MARK ${reverse.market_price.toFixed(2)}`
        : "STAGE-1 GROWTH";
    }
    if (reverse?.status === "outside_bounds") return "PRICE OUTSIDE -20% TO 60% GROWTH";
    if (reverse?.status === "no_price") return "NO MARKET PRICE FROM PROVIDER";
    return (reverse?.reason ?? "NOT SOLVED").toUpperCase();
  })();

  const CF_COLS: DataGridColumn<DCFCashflowRow>[] = useMemo(
    () => [
      {
        key: "year",
        header: "Year",
        numeric: true,
        width: 84,
        render: (r) => (
          <span style={monoStrongStyle}>{r.year ?? "—"}</span>
        ),
      },
      {
        key: "growth",
        header: "Growth",
        numeric: true,
        width: 104,
        render: (r) => <span style={monoMutedStyle}>{fmtPct(r.growth)}</span>,
      },
      {
        key: "fcfe",
        header: "FCFE",
        numeric: true,
        width: 124,
        render: (r) => (
          <span style={monoPrimaryStyle}>{fmtMoney(r.fcfe)}</span>
        ),
      },
      {
        key: "pv",
        header: "PV @ discount rate",
        numeric: true,
        width: 124,
        render: (r) => (
          <span style={monoPrimaryStyle}>{fmtMoney(r.pv)}</span>
        ),
      },
      {
        key: "discount_factor",
        header: "DF",
        numeric: true,
        width: 104,
        render: (r) => (
          <span style={monoMutedStyle}>{fmtFixed(r.discount_factor, 4)}</span>
        ),
      },
    ],
    [],
  );

  const BRIDGE_COLS: DataGridColumn<DCFBridgeRow>[] = useMemo(
    () => [
      {
        key: "component",
        header: "Component",
        width: 190,
        render: (r) => <span style={monoStrongStyle}>{r.component ?? "—"}</span>,
      },
      {
        key: "value",
        header: "Value",
        numeric: true,
        width: 150,
        render: (r) => <span style={monoPrimaryStyle}>{fmtMoney(r.value)}</span>,
      },
    ],
    [],
  );

  const body = !effectiveSymbol ? (
    <Empty title="Pick a symbol" body="DCF needs an equity ticker to value." icon="⌖" />
  ) : state === "loading" || state === "idle" ? (
    <div className="u-grid-gap-8">
      <Skeleton height={56} />
      <Skeleton height={20} />
      <Skeleton height={20} />
      <Skeleton height={20} width="80%" />
    </div>
  ) : state === "error" ? (
    <Empty
      title="Function error"
      body={error?.message ?? "—"}
      icon="!"
      action={
        <button onClick={refetch} className="btn">
          Retry
        </button>
      }
    />
  ) : cashflows.length === 0 && !needsInput ? (
    <Empty
      title={modelError ? "Model error" : "No model output"}
      body={
        modelError ??
        "The DCF engine returned no cashflow rows — check the inputs."
      }
      icon={modelError ? "!" : "∅"}
      action={
        <button onClick={refetch} className="btn">
          Retry
        </button>
      }
    />
  ) : (
    <div className="u-grid-gap-14">
      <section style={inputsRowStyle} aria-label="DCF model inputs">
        <OverrideField
          label="FCFE $M"
          ariaLabel="FCFE base in millions"
          value={fcfeM}
          onCommit={setFcfeM}
          step={500}
          placeholder="provider"
        />
        <OverrideField
          label="SHARES M"
          ariaLabel="Shares outstanding in millions"
          value={sharesM}
          onCommit={setSharesM}
          step={100}
          placeholder="provider"
        />
        <NumField
          label="GROWTH %"
          ariaLabel="High growth percent"
          value={growthEff}
          onCommit={setGrowthPct}
          step={0.5}
          min={-50}
          disabled={isLinked(growthReading)}
        />
        <NumField
          label="TERM G %"
          ariaLabel="Terminal growth percent"
          value={termEff}
          onCommit={setTermPct}
          step={0.25}
          min={0}
          disabled={isLinked(termReading)}
        />
        <OverrideField
          label="WACC %"
          ariaLabel="WACC percent"
          value={waccReading.status === "linked" ? String(waccReading.value) : waccM}
          onCommit={setWaccM}
          step={0.25}
          placeholder="model"
          disabled={isLinked(waccReading)}
        />
        <NumField
          label="MARK $"
          ariaLabel="Market price per share for comparison"
          value={markEff}
          onCommit={setMarkPct}
          step={1}
          min={0}
          disabled={isLinked(markReading)}
        />
      </section>
      <details style={linkDetailsStyle}>
        <summary style={linkSummaryStyle}>Link inputs to SHEET cells</summary>
        <div style={linkListStyle} role="group" aria-label="Sheet cell links for DCF inputs">
          <SheetLinkRow
            field="GROWTH %"
            linkRef={growthLink}
            onLinkRef={setGrowthLink}
            reading={growthReading}
            fallbackText={`${growthPct}%`}
          />
          <SheetLinkRow
            field="TERM G %"
            linkRef={termLink}
            onLinkRef={setTermLink}
            reading={termReading}
            fallbackText={`${termPct}%`}
          />
          <SheetLinkRow
            field="WACC %"
            linkRef={waccLink}
            onLinkRef={setWaccLink}
            reading={waccReading}
            fallbackText={waccM.trim() === "" ? "model WACC" : `${waccM}%`}
          />
          <SheetLinkRow
            field="MARK $"
            linkRef={markLink}
            onLinkRef={setMarkLink}
            reading={markReading}
            fallbackText={`$${markPct}`}
          />
        </div>
      </details>
      {modelError ? (
        <div role="note" style={errorNoticeStyle}>
          <strong>Model error.</strong> {modelError} — adjust WACC or terminal
          growth; no valuation is shown.
        </div>
      ) : null}
      {needsInput && !modelError ? (
        <div role="note" style={noticeStyle}>
          <strong>Needs input.</strong> The backend marked this run
          needs_input (typically missing provider FCFE) — override FCFE or
          shares for a tradable model.{payload?.reason ? ` ${payload.reason}` : ""}
        </div>
      ) : null}
      {manualOverride ? (
        <div role="note" style={noticeStyle}>
          <strong>Manual override.</strong> At least one input is your
          override, not provider data (FCFE: {payload?.fcfe_source ?? "—"}, shares: {payload?.shares_source ?? "—"}).
        </div>
      ) : null}
      <section style={kpiGridStyle} aria-label="DCF headline">
        <StatCard
          label="Fair value / share"
          value={fmtFixed(fairValue, 2)}
          caption={`EQUITY ${fmtMoney(payload?.equity_value)} · ${payload?.years ?? years}Y`}
          tone="neutral"
        />
        <StatCard
          label="Implied upside"
          value={
            upsidePct != null ? `${upsidePct >= 0 ? "+" : ""}${upsidePct.toFixed(1)}%` : "—"
          }
          caption={mark != null ? `VS MARK $${mark.toFixed(2)}` : "SET MARK $ TO COMPARE"}
          tone={upsidePct != null ? (upsidePct >= 0 ? "positive" : "negative") : "neutral"}
        />
        <StatCard
          label="PV explicit"
          value={fmtMoney(payload?.pv_explicit)}
          caption={`START FCFE ${fmtMoney(payload?.starting_fcfe)}`}
          tone="neutral"
        />
        <StatCard
          label="PV terminal"
          value={fmtMoney(payload?.pv_terminal)}
          caption={`G_HIGH ${fmtPct(payload?.g_high)} · G_TERM ${fmtPct(payload?.g_terminal)}`}
          tone="neutral"
        />
        <StatCard
          label="Terminal share"
          value={fmtPct(payload?.terminal_value_share)}
          caption="PV TERMINAL / (PV EXPLICIT + PV TERMINAL)"
          tone="neutral"
        />
        <StatCard
          label="Market-implied growth"
          value={reverseValue}
          caption={reverseCaption}
          tone="neutral"
        />
      </section>
      {cashflows.length === 0 ? (
        <Empty
          title="No valuation without FCFE"
          body={payload?.reason ?? "Enter FCFE as an override to run the model."}
          icon="∅"
        />
      ) : null}
      {cashflows.length > 0 ? (
      <div>
        <div style={gridTitleStyle}>discounted FCFE forecast</div>
        <DataGrid
          columns={CF_COLS}
          rows={cashflows}
          rowKey={(r, i) => `${r.year ?? "y"}-${i}`}
          density="compact"
          ariaLabel="DCF cashflow table"
          // Lane B4: the forecast is a sequence — pin year-ascending.
          defaultSortKey="year"
          defaultSortDir="ascending"
          keyboardNavigable
        />
      </div>
      ) : null}
      {bridge.length > 0 ? (
      <div>
        <div style={gridTitleStyle}>value bridge</div>
        <DataGrid
          columns={BRIDGE_COLS}
          rows={bridge}
          rowKey={(r, i) => `${r.component ?? "c"}-${i}`}
          density="compact"
          ariaLabel="DCF value bridge"
          // Lane B4: value-descending surfaces the dominant value driver
          // (usually Equity value) above the component detail.
          defaultSortKey="value"
          defaultSortDir="descending"
          keyboardNavigable
        />
      </div>
      ) : null}
    </div>
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title={`DCF — ${effectiveSymbol ?? ""}`}
          subtitle={`${fade === "on" ? "FCFE, growth fading to terminal" : "two-stage FCFE"} · ${payload?.years ?? years}y @ discount rate ${payload?.discount_rate != null ? fmtPct(payload.discount_rate) : "—"}${payload?.wacc_source === "cost_of_equity" ? " (cost of equity)" : payload?.wacc_source === "input" ? " (input)" : ""}${manualOverride ? " · manual override" : ""}`}
          trailing={
            <FunctionControlGroup>
              <Pill tone="muted" variant="soft" withDot={false}>
                model
              </Pill>
              <SegmentedControl
                label="YEARS"
                value={years}
                options={YEARS_OPTIONS}
                onChange={setYears}
              />
              <SegmentedControl
                label="GROWTH"
                value={fade}
                options={FADE_OPTIONS}
                onChange={setFade}
              />
              <LoadStatePill state={state} status={status} />

            </FunctionControlGroup>
          }
        />
        <PaneBody>{body}</PaneBody>
        <PaneFooter>
          <StatusSection
            label="sources"
            value={data?.sources?.join(", ") || "—"}
          />
          <StatusDivider />
          <StatusSection label="status" value={status} />
          <StatusDivider />
          <StatusSection label="shares" value={fmtCompact(payload?.shares_outstanding)} />
          <StatusDivider />
          <StatusSection
            label="elapsed"
            value={`${data?.elapsed_ms?.toFixed(0) ?? "—"} ms`}
          />
          <StatusDivider />
          <StatusSection
            label="fcfe"
            value={fcfeOverride != null ? `override ${fcfeM}M` : payload?.fcfe_source === "yfinance" ? "provider (yfinance)" : "provider"}
            tone="accent"
          />
        </PaneFooter>
      </Pane>
    </div>
  );
}

/* ── input field ───────────────────────────────────────────────────── */

function NumField({
  label,
  ariaLabel,
  value,
  onCommit,
  step,
  min,
  disabled = false,
}: {
  label: string;
  ariaLabel: string;
  value: number;
  onCommit: (next: number) => void;
  step: number;
  min: number;
  /** True while the input is bound to a SHEET cell, which supplies the value. */
  disabled?: boolean;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => {
    setDraft(String(value));
  }, [value]);
  return (
    <label style={fieldRowStyle}>
      <span style={fieldLabelStyle}>{label}</span>
      <input
        type="number"
        aria-label={ariaLabel}
        value={draft}
        step={step}
        min={min}
        disabled={disabled}
        onChange={(e) => {
          setDraft(e.target.value);
          const n = Number(e.target.value);
          if (e.target.value.trim() !== "" && Number.isFinite(n) && n >= min) {
            onCommit(n);
          }
        }}
        onBlur={() => setDraft(String(value))}
        style={numInputStyle}
      />
    </label>
  );
}

function OverrideField({
  label,
  ariaLabel,
  value,
  onCommit,
  step,
  placeholder,
  disabled = false,
}: {
  label: string;
  ariaLabel: string;
  value: string;
  onCommit: (next: string) => void;
  step: number;
  placeholder: string;
  disabled?: boolean;
}) {
  return (
    <label style={fieldRowStyle}>
      <span style={fieldLabelStyle}>{label}</span>
      <input
        type="number"
        aria-label={ariaLabel}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        step={step}
        onChange={(e) => onCommit(e.target.value)}
        style={numInputStyle}
      />
    </label>
  );
}

/* ── helpers ───────────────────────────────────────────────────────── */

/** Empty or non-numeric override means "use the provider" (null). */
function parseOverrideM(raw: string): number | null {
  if (raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}


function round6(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

function fmtMoney(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  const a = Math.abs(v);
  if (a >= 1e12) return `$${(v / 1e12).toFixed(2)}T`;
  if (a >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  return `$${v.toFixed(0)}`;
}

function fmtFixed(v: number | null | undefined, digits: number): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return v.toFixed(digits);
}

function fmtPct(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return `${(v * 100).toFixed(2)}%`;
}

function fmtCompact(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  const a = Math.abs(v);
  if (a >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${(v / 1e6).toFixed(0)}M`;
  if (a >= 1e3) return `${(v / 1e3).toFixed(0)}K`;
  return String(v);
}

/* ── styles ────────────────────────────────────────────────────────── */

const inputsRowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 12,
  alignItems: "flex-end",
};

const linkDetailsStyle: CSSProperties = {
  fontSize: "var(--font-size-xs, 12px)",
  color: "var(--text-mute)",
};

const linkSummaryStyle: CSSProperties = {
  cursor: "pointer",
  color: "var(--text-mute)",
  padding: "2px 0",
};

const linkListStyle: CSSProperties = {
  display: "grid",
  gap: 8,
  padding: "8px 0 2px",
};

const fieldRowStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 3,
};

const fieldLabelStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-xs)",
  color: "var(--text-mute)",
  letterSpacing: "0.06em",
};

const numInputStyle: CSSProperties = {
  width: 84,
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  fontSize: "var(--font-size-sm)",
  padding: "2px 4px",
  border: "1px solid var(--border-row)",
  borderRadius: 3,
  background: "var(--surface-1)",
  color: "var(--text-primary)",
};

const kpiGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
  gap: 10,
};

const gridTitleStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
  letterSpacing: "0.05em",
  marginBottom: 6,
};

const noticeStyle: CSSProperties = {
  border: "1px solid var(--warn, var(--text-mute))",
  borderRadius: 6,
  padding: "8px 10px",
  fontSize: "var(--font-size-md)",
  color: "var(--text-primary)",
};

const errorNoticeStyle: CSSProperties = {
  border: "1px solid var(--negative, var(--text-mute))",
  borderRadius: 6,
  padding: "8px 10px",
  fontSize: "var(--font-size-md)",
  color: "var(--text-primary)",
};

const monoStrongStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-primary)",
  fontWeight: 600,
};

const monoPrimaryStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-primary)",
};

const monoMutedStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-mute)",
};
