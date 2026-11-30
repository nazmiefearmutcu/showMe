/**
 * EVALRPT - evaluation report pane.
 *
 * One bundle for one factor over a universe: a cover page (data source, date range, costs,
 * sample size), then tabs for rank IC, factor quantiles, risk (drawdown, VaR, CVaR) and the
 * holdout IC check. Every metric shows its method and n. Sections without enough data are
 * listed under "Skipped sections" with the reason. The bundle exports as HTML or CSV.
 *
 * Payload keys consumed (data.data): status, as_of, source, reason, cover, sections,
 * skipped, missing_symbols. A null value is a gap, never zero.
 */
import { useMemo, useState, type ReactNode } from "react";
import {
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  StatCard,
  StatusDivider,
  StatusSection,
  Tabs,
} from "@/design-system";
import { BarChart, TimeSeriesChart, type TsSeries } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { useDebouncedValue } from "@/lib/useDebouncedValue";
import { FunctionControlGroup, LoadStatePill } from "./function-controls";
import type { FunctionPaneProps } from "./registry-types";
import { downloadEvalCsv, downloadEvalHtml } from "./EVALRPT-export";
import {
  DEFAULT_EVALRPT_FORM,
  buildEvalrptParams,
  computedSections,
  evalStatusText,
  fmtCosts,
  fmtCount,
  fmtInterval95,
  fmtMetricValue,
  fmtRange,
  fmtSampleSize,
  sectionMetricRows,
  isEvalComputed,
  skippedSections,
  type EvalPayload,
  type EvalrptForm,
  type EvalSection,
} from "./EVALRPT-model";

const INPUT_STYLE = { minWidth: 0, width: "100%" } as const;
const GRID_STYLE = {
  display: "grid",
  gap: 8,
  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
} as const;
const TABLE_STYLE = {
  width: "100%",
  borderCollapse: "collapse",
  fontVariantNumeric: "tabular-nums",
} as const;
const CELL_RIGHT = {
  textAlign: "right",
  padding: "4px 8px",
  borderBottom: "1px solid var(--border-subtle)",
  verticalAlign: "top",
} as const;
const CELL_LEFT = {
  textAlign: "left",
  padding: "4px 8px",
  borderBottom: "1px solid var(--border-subtle)",
  verticalAlign: "top",
} as const;
const BUTTON_STYLE = {
  background: "none",
  border: "1px solid var(--border-strong)",
  borderRadius: 4,
  padding: "4px 10px",
  color: "var(--text-primary)",
  cursor: "pointer",
  fontSize: 12,
} as const;

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 4,
        fontSize: 12,
        color: "var(--text-mute)",
      }}
    >
      <span>{label}</span>
      {children}
    </label>
  );
}

function FormGrid({
  form,
  setForm,
}: {
  form: EvalrptForm;
  setForm: (f: EvalrptForm) => void;
}) {
  const patch = (p: Partial<EvalrptForm>) => setForm({ ...form, ...p });
  const num = (
    label: string,
    value: number,
    onChange: (v: number) => void,
    min: number,
    max: number,
    step: number | "any",
  ) => (
    <Field label={label}>
      <input
        type="number"
        aria-label={label}
        style={INPUT_STYLE}
        value={Number.isFinite(value) ? value : ""}
        min={min}
        max={max}
        step={step}
        onChange={(e) => {
          const v = Number(e.target.value);
          if (Number.isFinite(v)) onChange(v);
        }}
      />
    </Field>
  );
  return (
    <div style={GRID_STYLE}>
      <Field label="Universe">
        <input
          type="text"
          aria-label="Universe"
          style={INPUT_STYLE}
          placeholder="AAPL, MSFT, NVDA, GOOG"
          value={form.universe}
          onChange={(e) => patch({ universe: e.target.value })}
        />
      </Field>
      <Field label="Factor expression">
        <input
          type="text"
          aria-label="Factor expression"
          style={INPUT_STYLE}
          value={form.expression}
          onChange={(e) => patch({ expression: e.target.value })}
        />
      </Field>
      {num(
        "Forward horizon (bars)",
        form.forwardBars,
        (v) => patch({ forwardBars: v }),
        1,
        60,
        1,
      )}
      {num("Quantile buckets", form.quantiles, (v) => patch({ quantiles: v }), 2, 10, 1)}
      {num(
        "Cost (bps per unit traded)",
        form.costBps,
        (v) => patch({ costBps: v }),
        0,
        500,
        "any",
      )}
      {num(
        "Holdout fraction",
        form.oosFraction,
        (v) => patch({ oosFraction: v }),
        0.1,
        0.5,
        0.05,
      )}
      {num("Lookback (days)", form.days, (v) => patch({ days: v }), 30, 7300, 1)}
    </div>
  );
}

function sectionChart(section: EvalSection, payload: EvalPayload): ReactNode {
  if (section.id === "ic" && Array.isArray(section.series)) {
    const points = (section.series as { date?: string; value?: number | null }[]).map(
      (p) => ({
        t: Date.parse(p.date ?? ""),
        v: p.value ?? null,
      }),
    );
    const series: TsSeries[] = [{ id: "ic", label: "Rank IC", points, kind: "line" }];
    return (
      <TimeSeriesChart
        series={series}
        height={180}
        source={payload.source ?? null}
        asOf={payload.as_of ?? null}
        hidePresets
        hideValueModes
        exportName="evalrpt-rank-ic"
      />
    );
  }
  if (section.id === "quantiles" && Array.isArray(section.series)) {
    const rows = section.series as { label: string; value: number | null }[];
    return (
      <BarChart
        categories={rows.map((r) => r.label)}
        series={[
          { id: "q", label: "Mean forward return", values: rows.map((r) => r.value) },
        ]}
        height={200}
        valueFormat={{ multiplier: 100, suffix: "%", decimals: 2 }}
        source={payload.source ?? null}
        asOf={payload.as_of ?? null}
        exportName="evalrpt-quantiles"
      />
    );
  }
  if (section.id === "risk" && Array.isArray(section.series)) {
    const rows = section.series as {
      date?: string;
      equity?: number | null;
      drawdown?: number | null;
    }[];
    const series: TsSeries[] = [
      {
        id: "equity",
        label: "Net equity (start 1.0)",
        points: rows.map((p) => ({ t: Date.parse(p.date ?? ""), v: p.equity ?? null })),
        kind: "line",
      },
      {
        id: "drawdown",
        label: "Drawdown",
        points: rows.map((p) => ({ t: Date.parse(p.date ?? ""), v: p.drawdown ?? null })),
        kind: "area",
        axis: "right",
      },
    ];
    return (
      <TimeSeriesChart
        series={series}
        height={200}
        source={payload.source ?? null}
        asOf={payload.as_of ?? null}
        hidePresets
        hideValueModes
        exportName="evalrpt-risk"
      />
    );
  }
  return null;
}

function MetricsTable({ section }: { section: EvalSection }) {
  return (
    <table style={TABLE_STYLE} aria-label={`${section.title} metrics`}>
      <thead>
        <tr>
          <th style={CELL_LEFT}>Metric</th>
          <th style={CELL_RIGHT}>Value</th>
          <th style={CELL_RIGHT}>n</th>
          <th style={CELL_RIGHT}>95% interval</th>
          <th style={CELL_LEFT}>Method</th>
        </tr>
      </thead>
      <tbody>
        {sectionMetricRows(section).map((m) => (
          <tr key={m.name}>
            <td style={CELL_LEFT}>{m.label}</td>
            <td style={CELL_RIGHT}>{fmtMetricValue(m)}</td>
            <td style={CELL_RIGHT}>{fmtCount(m.n)}</td>
            <td style={CELL_RIGHT}>{fmtInterval95(m.ci95)}</td>
            <td style={{ ...CELL_LEFT, fontSize: 12, color: "var(--text-mute)" }}>
              {m.method}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function SectionView({ section, payload }: { section: EvalSection; payload: EvalPayload }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {section.measure ? (
        <p style={{ fontSize: 12, color: "var(--text-mute)", margin: 0 }}>
          Measure: {section.measure}
        </p>
      ) : null}
      {section.split_date ? (
        <p style={{ fontSize: 12, color: "var(--text-mute)", margin: 0 }}>
          Holdout starts on {section.split_date}.
        </p>
      ) : null}
      {section.note ? (
        <p style={{ fontSize: 12, color: "var(--text-mute)", margin: 0 }}>{section.note}</p>
      ) : null}
      {sectionChart(section, payload)}
      <MetricsTable section={section} />
    </div>
  );
}

function SkippedList({ payload }: { payload: EvalPayload }) {
  const skipped = skippedSections(payload);
  if (skipped.length === 0) return null;
  return (
    <section aria-label="Skipped sections" style={{ fontSize: 12 }}>
      <h3 style={{ fontSize: 13, margin: "8px 0 4px", color: "var(--text-primary)" }}>
        Skipped sections
      </h3>
      <ul style={{ margin: 0, paddingLeft: 18, color: "var(--text-mute)" }}>
        {skipped.map((s) => (
          <li key={s.id}>
            <strong style={{ color: "var(--text-primary)", fontWeight: 600 }}>
              {s.title}:
            </strong>{" "}
            {s.reason}
          </li>
        ))}
      </ul>
    </section>
  );
}

function CoverCards({ payload }: { payload: EvalPayload }) {
  const cover = payload.cover ?? null;
  return (
    <div style={GRID_STYLE}>
      <StatCard label="Data source" value={cover?.data_source ?? payload.source ?? "—"} />
      <StatCard
        label="Date range"
        value={
          cover?.date_range?.start && cover?.date_range?.end
            ? `${cover.date_range.start} to ${cover.date_range.end}`
            : "—"
        }
        caption={cover ? `${fmtCount(cover.date_range.bars)} bars` : undefined}
      />
      <StatCard label="Costs" value={fmtCosts(cover)} />
      <StatCard
        label="Sample size"
        value={fmtSampleSize(cover)}
        caption={cover ? fmtRange(cover) : undefined}
      />
    </div>
  );
}

export function EVALRPTPane({ symbol }: FunctionPaneProps) {
  const [form, setForm] = useState<EvalrptForm>({
    ...DEFAULT_EVALRPT_FORM,
    universe: symbol ? symbol.toUpperCase() : "",
  });
  const [chosen, setChosen] = useState<string | null>(null);
  // Typing in the universe or a parameter box only moves the request once the value settles,
  // so each keystroke does not start a provider fetch for the whole universe.
  const settledForm = useDebouncedValue(form, 400);
  const params = useMemo(() => buildEvalrptParams(settledForm), [settledForm]);
  const { state, data } = useFunction<EvalPayload>({
    code: "EVALRPT",
    params,
    enabled: true,
  });
  const payload = data?.data as EvalPayload | undefined;
  const sections = computedSections(payload);
  const active = sections.find((s) => s.id === chosen) ?? sections[0] ?? null;
  const exportable = sections.length > 0;

  let body: ReactNode;
  if (!payload) {
    body =
      state === "error" ? (
        <Empty
          title="Could not run the report"
          body="The request failed, so no values are shown. The status above names the state."
        />
      ) : (
        <Empty title="Loading" body="Building the evaluation report." />
      );
  } else if (!isEvalComputed(payload.status) && sections.length === 0) {
    body = (
      <>
        <CoverCards payload={payload} />
        <Empty
          title={evalStatusText(payload.status)}
          body={payload.reason ?? "No section could be computed. No values are shown."}
        />
        <SkippedList payload={payload} />
      </>
    );
  } else {
    body = (
      <>
        <CoverCards payload={payload} />
        {sections.length > 0 ? (
          <Tabs
            variant="segmented"
            ariaLabel="Report sections"
            items={sections.map((s) => ({ id: s.id, label: s.title }))}
            active={active?.id ?? ""}
            onChange={(id) => setChosen(id)}
          />
        ) : null}
        {active ? <SectionView section={active} payload={payload} /> : null}
        <SkippedList payload={payload} />
      </>
    );
  }

  return (
    <Pane>
      <PaneHeader
        code="EVALRPT"
        title="Evaluation report"
        subtitle="Rank IC, quantiles, drawdown and VaR, holdout IC"
        trailing={
          <FunctionControlGroup>
            <LoadStatePill state={state} status={payload?.status} />
          </FunctionControlGroup>
        }
      />
      <PaneBody>
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <FormGrid form={form} setForm={setForm} />
          {body}
        </div>
      </PaneBody>
      <PaneFooter>
        <StatusSection label="source" value={payload?.source ?? "—"} />
        <StatusDivider />
        <StatusSection label="as of" value={payload?.as_of ?? "—"} />
        <StatusDivider />
        <Pill tone="muted" variant="soft" withDot={false}>
          {evalStatusText(payload?.status)}
        </Pill>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          style={BUTTON_STYLE}
          disabled={!exportable || !payload}
          onClick={() => {
            if (payload) downloadEvalHtml(payload, "evalrpt");
          }}
        >
          Download HTML
        </button>
        <button
          type="button"
          style={{ ...BUTTON_STYLE, marginLeft: 6 }}
          disabled={!exportable || !payload}
          onClick={() => {
            if (payload) downloadEvalCsv(payload, "evalrpt-metrics");
          }}
        >
          Download CSV
        </button>
      </PaneFooter>
    </Pane>
  );
}
