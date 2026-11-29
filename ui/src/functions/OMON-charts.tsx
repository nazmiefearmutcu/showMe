/**
 * OMON chart panels built only on the showMe viz kit (@/viz).
 *
 *  - OiProfileChart : call / put open interest per strike as a mirror chart
 *                     (calls to the left, puts to the right), ATM and max-pain
 *                     markers, click a strike to pin it in the chain.
 *  - MaxPainChart   : writer payout per strike, the minimum highlighted.
 *  - IntradayOiChart: call / put OI (and LTP on the right axis) for one strike
 *                     over the stored snapshots of the session.
 *
 * Gaps stay gaps: a null OI is drawn as a gap, and the panel says how many
 * strikes did not report it. Every panel carries its source and as-of.
 */
import { useMemo } from "react";
import { BarChart, TimeSeriesChart, type BarSeries, type TsSeries } from "@/viz";
import type { ChainRow } from "./OMON-math";
import {
  clockLabel,
  countIntradayGaps,
  lastSnapshotTs,
  type IntradayPoint,
} from "./OMON-math";

export interface MaxPainCurvePoint {
  strike: number;
  pain: number | null;
}

export interface MaxPainSummary {
  max_pain_strike: number | null;
  min_pain?: number | null;
  curve: MaxPainCurvePoint[];
  coverage?: number | null;
  method?: string;
  caveat?: string | null;
}

export interface OiHistorySummary {
  day: string;
  expiry: string;
  strike: number | null;
  strike_source: string;
  interval_s: number;
  accumulating_since: string | null;
  points: IntradayPoint[];
  strikes: number[];
}

const STRIKE_FMT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

export function fmtStrike(v: number | null | undefined): string {
  return v == null || !Number.isFinite(v) ? "—" : STRIKE_FMT.format(v);
}

function fmtDistancePct(strike: number | null, spot: number | null): string | null {
  if (strike == null || spot == null || spot <= 0) return null;
  const pct = ((strike - spot) / spot) * 100;
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}% from spot`;
}

/* ── OI profile (mirror) ──────────────────────────────────────────────── */

export interface OiProfileChartProps {
  rows: readonly ChainRow[];
  spot: number | null;
  atmStrike: number | null;
  maxPainStrike: number | null;
  onPickStrike: (strike: number) => void;
  source: string;
  asOf: string | null;
}

export function OiProfileChart({
  rows,
  spot,
  atmStrike,
  maxPainStrike,
  onPickStrike,
  source,
  asOf,
}: OiProfileChartProps) {
  const model = useMemo(() => {
    const ordered = rows.filter((r) => r.strike != null && Number.isFinite(r.strike));
    const categories = ordered.map((r) => fmtStrike(r.strike));
    const series: BarSeries[] = [
      {
        id: "call_oi",
        label: "Call OI",
        values: ordered.map((r) => r.call_oi ?? null),
        color: "var(--positive)",
      },
      {
        id: "put_oi",
        label: "Put OI",
        values: ordered.map((r) => r.put_oi ?? null),
        color: "var(--negative)",
      },
    ];
    const missingCall = ordered.filter((r) => r.call_oi == null).length;
    const missingPut = ordered.filter((r) => r.put_oi == null).length;
    const markers = [
      ...(atmStrike != null ? [{ at: fmtStrike(atmStrike), label: "ATM" }] : []),
      ...(maxPainStrike != null
        ? [{ at: fmtStrike(maxPainStrike), label: "max pain" }]
        : []),
    ];
    return {
      categories,
      series,
      markers,
      highlight: atmStrike != null ? fmtStrike(atmStrike) : undefined,
      strikes: ordered.map((r) => r.strike as number),
      missingCall,
      missingPut,
    };
  }, [rows, atmStrike, maxPainStrike]);

  const noteParts = [
    fmtDistancePct(atmStrike, spot)
      ? `ATM ${fmtStrike(atmStrike)} (${fmtDistancePct(atmStrike, spot)})`
      : null,
    model.missingCall || model.missingPut
      ? `OI not supplied: ${model.missingCall} call / ${model.missingPut} put strikes (drawn as gaps)`
      : null,
    "Click a bar to pin that strike in the chain",
  ].filter(Boolean);

  return (
    <BarChart
      title="Open interest by strike"
      subtitle="Calls left, puts right"
      categories={model.categories}
      series={model.series}
      mode="mirror"
      orientation="horizontal"
      markers={model.markers}
      highlight={model.highlight}
      showValues="never"
      height={Math.max(260, model.categories.length * 14 + 40)}
      source={source}
      asOf={asOf}
      note={noteParts.join(" · ")}
      exportName={`omon-oi-profile-${asOf ?? "snapshot"}`}
      emptyText="No strikes with open interest to chart."
      testId="omon-oi-profile"
      onSelectCategory={(i) => {
        const k = model.strikes[i];
        if (k != null) onPickStrike(k);
      }}
    />
  );
}

/* ── max pain ─────────────────────────────────────────────────────────── */

export interface MaxPainChartProps {
  maxPain: MaxPainSummary;
  spot: number | null;
  source: string;
  asOf: string | null;
}

export function MaxPainChart({ maxPain, spot, source, asOf }: MaxPainChartProps) {
  const model = useMemo(() => {
    const curve = maxPain.curve ?? [];
    const categories = curve.map((p) => fmtStrike(p.strike));
    const series: BarSeries[] = [
      {
        id: "pain",
        label: "Writer payout",
        values: curve.map((p) => p.pain ?? null),
        color: "var(--accent)",
      },
    ];
    const at =
      maxPain.max_pain_strike != null ? fmtStrike(maxPain.max_pain_strike) : undefined;
    return { categories, series, at };
  }, [maxPain]);

  if (maxPain.max_pain_strike == null) {
    return (
      <div
        role="status"
        data-testid="omon-max-pain-empty"
        style={{ color: "var(--text-mute)" }}
      >
        Max pain not computed.{" "}
        {maxPain.caveat ?? "Open interest is not available for this chain."}
      </div>
    );
  }

  const distance = fmtDistancePct(maxPain.max_pain_strike, spot);
  const noteParts = [
    `Max pain ${fmtStrike(maxPain.max_pain_strike)}${distance ? ` (${distance})` : ""}`,
    maxPain.method ?? null,
    maxPain.caveat ?? null,
  ].filter(Boolean);

  return (
    <BarChart
      title="Max pain profile"
      subtitle="Total writer payout at each expiry price; the minimum is max pain"
      categories={model.categories}
      series={model.series}
      highlight={model.at}
      markers={model.at ? [{ at: model.at, label: "max pain" }] : []}
      showValues="never"
      valueFormat={{ decimals: 0 }}
      height={260}
      source={source}
      asOf={asOf}
      note={noteParts.join(" · ")}
      exportName={`omon-max-pain-${asOf ?? "snapshot"}`}
      emptyText="No payout curve to chart."
      testId="omon-max-pain"
    />
  );
}

/* ── intraday OI ──────────────────────────────────────────────────────── */

export interface IntradayOiChartProps {
  oiHistory: OiHistorySummary;
  source: string;
}

export function IntradayOiChart({ oiHistory, source }: IntradayOiChartProps) {
  const series = useMemo<TsSeries[]>(() => {
    const pts = oiHistory.points;
    const toPts = (pick: (p: IntradayPoint) => number | null) =>
      pts
        .map((p) => ({ t: Date.parse(p.ts), v: pick(p) }))
        .filter((p) => Number.isFinite(p.t));
    return [
      {
        id: "call_oi",
        label: "Call OI",
        points: toPts((p) => p.call_oi),
        color: "var(--positive)",
      },
      {
        id: "put_oi",
        label: "Put OI",
        points: toPts((p) => p.put_oi),
        color: "var(--negative)",
      },
      {
        id: "call_last",
        label: "Call LTP",
        points: toPts((p) => p.call_last),
        color: "var(--positive)",
        dashed: true,
        axis: "right",
      },
      {
        id: "put_last",
        label: "Put LTP",
        points: toPts((p) => p.put_last),
        color: "var(--negative)",
        dashed: true,
        axis: "right",
      },
    ];
  }, [oiHistory.points]);

  const hasAny = oiHistory.points.length > 0;
  const gaps = countIntradayGaps(oiHistory.points, oiHistory.interval_s);
  const since = oiHistory.accumulating_since
    ? `accumulating since ${clockLabel(oiHistory.accumulating_since)}`
    : "accumulating from the first live poll today";

  return (
    <div style={{ display: "grid", gap: 6 }} data-testid="omon-intraday">
      <div style={{ fontSize: "var(--font-size-2xs)", color: "var(--text-mute)" }}>
        Strike {fmtStrike(oiHistory.strike)} ·{" "}
        {oiHistory.strike_source === "param" ? "chosen strike" : "ATM"} · {since} ·{" "}
        {oiHistory.points.length} snapshot(s)
        {gaps > 0 ? ` · ${gaps} gap(s) where polls were missed` : ""}
      </div>
      <TimeSeriesChart
        series={series}
        height={240}
        source={source}
        asOf={lastSnapshotTs(oiHistory.points)}
        emptyText={
          hasAny
            ? undefined
            : "No intraday snapshots yet. They are stored while OMON runs on a live chain."
        }
        note="Gaps are missed polls, never interpolated."
        exportName={`omon-intraday-${oiHistory.expiry}-${fmtStrike(oiHistory.strike)}`}
        testId="omon-intraday-chart"
      />
    </div>
  );
}
