/**
 * RetrainPanel — the BTFW pane's drift and rolling-retrain section.
 *
 * Three calm tabs over one walk-forward run:
 *   Drift     the incremental model's rolling prequential hit rate, with each
 *             ADWIN drift event marked on its bar date.
 *   Windows   out-of-sample Sharpe per walk-forward window for this run.
 *   Schedules rolling re-fit schedules: create, list, run now, run due, and the
 *             Sharpe history of a selected schedule across its stored runs. The
 *             schedule list is read with the pane (not only on this tab) so the
 *             due-run timer keeps working whichever tab is open.
 *
 * Every panel states its source and as-of. A value that was not measured is a dash
 * with its reason, never a zero.
 */
import { useState, type ReactNode } from "react";
import {
  BarChart,
  TimeSeriesChart,
  type BarSeries,
  type TsMarker,
  type TsSeries,
} from "@/viz";
import { Empty, Tabs } from "@/design-system";
import { EM_DASH, fmtRatio } from "./report-model";
import { RetrainSchedules, type WindowRow } from "./RetrainSchedules";

export interface DriftEvent {
  date: string;
  index: number;
  error_rate_before: number | null;
  error_rate_after: number | null;
  window_after: number;
}

export interface DriftData {
  status?: string;
  reason?: string;
  measured?: boolean;
  drift_count?: number;
  drift_events?: DriftEvent[];
  rolling_hit_rate?: { date: string; value: number }[];
  rolling_window?: number;
  prequential_hit_rate?: number | null;
  momentum_baseline_hit_rate?: number | null;
  last_drift_date?: string | null;
  as_of?: string | null;
  n_scored?: number;
  caption?: string;
}

export interface RetrainPanelProps {
  symbol: string;
  strategy: string;
  windowLength: string;
  walkSteps: number;
  trainPct: number;
  walkMode: string;
  commissionBps: number;
  drift: DriftData | null | undefined;
  windows: WindowRow[];
  /** Source and as-of of the walk-forward run (for the Windows tab). */
  source: string;
  asOf: string | null;
}

type Tab = "drift" | "windows" | "schedules";

const TAB_ITEMS: { id: Tab; label: string }[] = [
  { id: "drift", label: "Drift" },
  { id: "windows", label: "Window Sharpe" },
  { id: "schedules", label: "Schedules" },
];
const TAB_IDS = TAB_ITEMS.map((t) => t.id);

const DRIFT_SOURCE =
  "OHLCV closes; incremental RLS model; ADWIN delta 0.002 on the direction-miss stream";

const WINDOW_LABELS: Record<number, string> = {
  30: "30d",
  90: "90d",
  180: "180d",
  365: "1Y",
  730: "2Y",
  1095: "3Y",
};

/** Reads the BTFW run payload into the panel props (every field defaults safely). */
export function retrainPropsFromBtfw(p: Record<string, unknown>): RetrainPanelProps {
  const num = (v: unknown, d: number): number =>
    typeof v === "number" && Number.isFinite(v) ? v : d;
  const str = (v: unknown, d: string): string =>
    typeof v === "string" && v !== "" ? v : d;
  const prov = (p.provenance ?? {}) as Record<string, unknown>;
  const costs = (prov.costs ?? {}) as Record<string, unknown>;
  return {
    symbol: str(p.symbol, ""),
    strategy: str(p.strategy, "sma_crossover"),
    windowLength: WINDOW_LABELS[num(p.window_days, 1095)] ?? "3Y",
    walkSteps: num(p.walk_steps, 5),
    trainPct: num(p.train_pct, 0.7),
    walkMode: str(p.walk_mode, "anchored"),
    commissionBps: num(costs.fee_bps, 5),
    drift: (p.drift ?? null) as DriftData | null,
    windows: (Array.isArray(p.oos_windows) ? p.oos_windows : []) as WindowRow[],
    source: str(prov.source, "OHLCV provider"),
    asOf: typeof prov.as_of === "string" ? prov.as_of : null,
  };
}

function dayMs(day: string): number {
  return Date.parse(`${day}T00:00:00Z`);
}

export function RetrainPanel(props: RetrainPanelProps) {
  const [tab, setTab] = useState<Tab>("drift");
  return (
    <section aria-label="Drift and rolling retrain" className="u-grid-gap-8 u-pt-8">
      <Tabs
        items={TAB_ITEMS}
        active={tab}
        onChange={(id) => {
          if ((TAB_IDS as string[]).includes(id)) setTab(id as Tab);
        }}
        ariaLabel="Drift and retrain views"
      />
      {tab === "drift" ? <DriftTab drift={props.drift} /> : null}
      {tab === "windows" ? (
        <WindowsTab windows={props.windows} source={props.source} asOf={props.asOf} />
      ) : null}
      {/* Kept mounted so the pane's schedule check keeps running on any tab. */}
      <div hidden={tab !== "schedules"}>
        <RetrainSchedules
          defaults={{
            symbol: props.symbol,
            strategy: props.strategy,
            windowLength: props.windowLength,
            walkSteps: props.walkSteps,
            trainPct: props.trainPct,
            walkMode: props.walkMode,
            commissionBps: props.commissionBps,
          }}
        />
      </div>
    </section>
  );
}

function DriftTab({ drift }: { drift: DriftData | null | undefined }) {
  if (!drift) {
    return (
      <Empty
        title="Drift monitor not run"
        body="The drift monitor runs with each walk-forward run."
        icon="∿"
      />
    );
  }
  if (drift.status !== "ok") {
    return (
      <Empty
        title="Drift monitor unavailable"
        body={drift.reason ?? "The incremental model could not run on this history."}
        icon="∿"
      />
    );
  }
  const events = drift.drift_events ?? [];
  const markers: TsMarker[] = events.map((e) => ({
    t: dayMs(e.date),
    label: "drift",
    color: "var(--warn)",
  }));
  const hit: TsSeries[] = [
    {
      id: "hit-rate",
      label: `Rolling hit rate (${drift.rolling_window ?? 63} bars)`,
      points: (drift.rolling_hit_rate ?? []).map((p) => ({ t: dayMs(p.date), v: p.value })),
    },
  ];
  const pct = { multiplier: 100, suffix: "%", decimals: 0 } as const;
  return (
    <div className="u-grid-gap-8">
      <TimeSeriesChart
        testId="btfw-drift-timeline"
        series={hit}
        markers={markers}
        refLines={[{ value: 0.5, label: "coin 50%" }]}
        valueFormat={pct}
        height={240}
        title="Drift timeline"
        source={DRIFT_SOURCE}
        asOf={drift.as_of ?? null}
        hidePresets
        hideValueModes
        exportName="btfw-drift-timeline"
        emptyText="Too few scored bars for a rolling hit rate yet."
      />
      <div
        className="u-grid-gap-8"
        style={{ gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))" }}
      >
        <Stat label="Prequential hit rate" value={pct1(drift.prequential_hit_rate)} />
        <Stat label="Momentum baseline" value={pct1(drift.momentum_baseline_hit_rate)} />
        <Stat
          label="Drift events"
          value={drift.drift_count != null ? String(drift.drift_count) : EM_DASH}
        />
        <Stat label="Last drift" value={drift.last_drift_date ?? EM_DASH} />
      </div>
      {events.length > 0 ? (
        <ol
          className="u-grid-gap-4"
          aria-label="Drift events"
          style={{ margin: 0, paddingLeft: 18 }}
        >
          {events
            .slice(-12)
            .reverse()
            .map((e) => (
              <li
                key={`${e.date}-${e.index}`}
                style={{ fontVariantNumeric: "tabular-nums" }}
              >
                {e.date}: error rate {pct1(e.error_rate_before)} to{" "}
                {pct1(e.error_rate_after)}
              </li>
            ))}
        </ol>
      ) : null}
      <Caption>
        {drift.caption ??
          "Drift events are model-monitoring signals, not trading signals. Hit rates are prequential."}
      </Caption>
    </div>
  );
}

function WindowsTab({
  windows,
  source,
  asOf,
}: {
  windows: WindowRow[];
  source: string;
  asOf: string | null;
}) {
  if (windows.length === 0) {
    return (
      <Empty
        title="No window results"
        body="Each walk-forward window is measured out of sample when the run completes."
        icon="▥"
      />
    );
  }
  const series: BarSeries[] = [
    { id: "sharpe", label: "OOS Sharpe", values: windows.map((w) => w.sharpe) },
  ];
  return (
    <div className="u-grid-gap-8">
      <BarChart
        testId="btfw-window-sharpe"
        categories={windows.map((w) => `W${w.window}`)}
        series={series}
        valueFormat={{ decimals: 2 }}
        showValues="auto"
        height={220}
        title="Out-of-sample Sharpe per window"
        source={source}
        asOf={asOf}
        exportName="btfw-window-sharpe"
        emptyText="No window had enough bars for a Sharpe."
      />
      <div
        className="u-grid-gap-4"
        role="table"
        aria-label="Window results"
        style={{ fontVariantNumeric: "tabular-nums" }}
      >
        {windows.map((w) => (
          <div
            key={w.window}
            role="row"
            style={{ display: "flex", gap: 12, justifyContent: "space-between" }}
          >
            <span role="cell">
              W{w.window} · {w.test_start ?? EM_DASH} to {w.test_end ?? EM_DASH}
            </span>
            <span role="cell" style={{ textAlign: "right" }}>
              Sharpe {w.measured ? fmtRatio(w.sharpe) : EM_DASH} · return{" "}
              {w.measured && w.oos_return != null
                ? `${(w.oos_return * 100).toFixed(1)}%`
                : EM_DASH}
            </span>
          </div>
        ))}
      </div>
      <Caption>
        Each window is measured on its own out-of-sample slice. A null Sharpe means the
        window was too short, not zero.
      </Caption>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat-card" style={{ padding: 8 }}>
      <div style={{ color: "var(--text-mute)", fontSize: "var(--font-size-xs)" }}>
        {label}
      </div>
      <div style={{ fontVariantNumeric: "tabular-nums", fontSize: "var(--font-size-md)" }}>
        {value}
      </div>
    </div>
  );
}

function Caption({ children }: { children: ReactNode }) {
  return (
    <p style={{ color: "var(--text-mute)", fontSize: "var(--font-size-xs)", margin: 0 }}>
      {children}
    </p>
  );
}

function pct1(v: number | null | undefined): string {
  return v == null || !Number.isFinite(v) ? EM_DASH : `${(v * 100).toFixed(1)}%`;
}
