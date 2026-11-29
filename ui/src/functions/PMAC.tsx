/**
 * PMAC — portfolio macro factor sensitivity.
 *
 * One row per FRED factor: coefficient, t-statistic, R-squared and the number of
 * overlapping months. A factor that could not be regressed shows a dash and the
 * reason. Historical association only: no forecast and no scenario impact.
 */
import { useMemo } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Skeleton,
  StatusDivider,
  StatusSection,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { formatMissing } from "@/lib/format";
import type { FunctionPaneProps } from "./registry-types";

export interface MacroFactorRow {
  id: string;
  label: string;
  series_id: string;
  unit: string;
  coef: number | null;
  t_stat: number | null;
  r_squared: number | null;
  n: number;
  sample_warning: string | null;
  from: string | null;
  to: string | null;
  reason: string | null;
}

interface PmacPayload {
  status?: string;
  reason?: string | null;
  as_of?: string;
  months?: number;
  sleeve_coverage_pct?: number | null;
  sleeve_source?: string;
  factors?: MacroFactorRow[];
  disclaimer?: string;
  methodology?: string;
}

function num(v: number | null | undefined, digits: number): string {
  return v == null || !Number.isFinite(v) ? formatMissing : v.toFixed(digits);
}

/** Note column text: the reason a factor is missing, else the sample-size warning, else the window. */
export function factorNote(row: MacroFactorRow): string {
  if (row.reason) return row.reason;
  if (row.sample_warning) return row.sample_warning;
  if (row.from && row.to) return `${row.from} to ${row.to}`;
  return formatMissing;
}

export function PMACPane({ code }: FunctionPaneProps) {
  const { state, data, error, refetch } = useFunction<PmacPayload>({ code });
  const payload: PmacPayload = data?.data ?? {};
  const factors = useMemo(() => payload.factors ?? [], [payload.factors]);
  const asOf = payload.as_of ?? "—";

  const columns: DataGridColumn<MacroFactorRow>[] = useMemo(
    () => [
      { key: "label", header: "Factor", width: 190, render: (r) => r.label },
      {
        key: "series",
        header: "FRED",
        width: 128,
        render: (r) => <span className="terminal-grid-numeric">{r.series_id}</span>,
      },
      {
        key: "coef",
        header: "Coefficient",
        numeric: true,
        width: 118,
        render: (r) => <span className="terminal-grid-numeric">{num(r.coef, 4)}</span>,
      },
      {
        key: "t",
        header: "t-stat",
        numeric: true,
        width: 90,
        render: (r) => <span className="terminal-grid-numeric">{num(r.t_stat, 2)}</span>,
      },
      {
        key: "r2",
        header: "R²",
        numeric: true,
        width: 80,
        render: (r) => <span className="terminal-grid-numeric">{num(r.r_squared, 3)}</span>,
      },
      {
        key: "n",
        header: "Months",
        numeric: true,
        width: 86,
        render: (r) => (
          <span className="terminal-grid-numeric">
            {r.n > 0 ? String(r.n) : formatMissing}
          </span>
        ),
      },
      {
        key: "note",
        header: "Note",
        width: 300,
        render: (r) => <span className="u-text-mute">{factorNote(r)}</span>,
      },
    ],
    [],
  );

  const body =
    state === "loading" || state === "idle" ? (
      <Skeleton />
    ) : state === "error" ? (
      <Empty
        title="Macro sensitivity failed"
        body={error?.message ?? "—"}
        icon="!"
        action={
          <button type="button" className="btn" onClick={refetch}>
            Retry
          </button>
        }
      />
    ) : payload.status === "empty" ? (
      <Empty
        title="No positions to regress"
        body={payload.reason ?? "The local book is empty."}
        icon="∅"
      />
    ) : (
      <>
        {payload.status === "insufficient" && payload.reason ? (
          <p className="u-text-mute" role="status">
            {payload.reason}
          </p>
        ) : null}
        <DataGrid
          columns={columns}
          rows={factors}
          rowKey={(r) => r.id}
          density="compact"
          ariaLabel="Macro factor sensitivity"
        />
        {payload.methodology ? <p className="u-text-mute">{payload.methodology}</p> : null}
        {payload.disclaimer ? <p className="u-text-mute">{payload.disclaimer}</p> : null}
      </>
    );

  return (
    <Pane>
      <PaneHeader
        code={code}
        title="Macro factor sensitivity"
        subtitle={`Monthly return vs. FRED factor changes · ${payload.months ?? 0} months`}
      />
      <PaneBody>{body}</PaneBody>
      <PaneFooter>
        <StatusSection label="source" value={payload.sleeve_source ?? "yfinance, FRED"} />
        <StatusDivider />
        <StatusSection
          label="coverage"
          value={
            payload.sleeve_coverage_pct == null
              ? formatMissing
              : `${payload.sleeve_coverage_pct.toFixed(0)}%`
          }
        />
        <StatusDivider />
        <StatusSection label="as of" value={asOf} />
      </PaneFooter>
    </Pane>
  );
}
