/**
 * PERF equity charts — built on the shared viz kit (TimeSeriesChart).
 *
 * BotEquityChart  — one bot's simulated relative equity with a drawdown lower
 *                   pane, a start reference line and CSV/PNG export.
 * BotCompareChart — several bots rebased to 100 at the first bar they all
 *                   share. The legend chips carry each series' final return
 *                   and max drawdown, and the window is stated.
 *
 * Every curve is a SIMULATED relative curve built from net PnL. It is not the
 * account balance, and the series label says which mode the data reports.
 */
import { useEffect, useMemo, useState } from "react";
import { TimeSeriesChart, VizEmpty, type TsSeries } from "@/viz";
import { sidecarFetch } from "@/lib/sidecar";
import type { BotPerformanceDetail } from "@/lib/performance-store";
import {
  formatDeclaredAmount,
  formatMissing,
  formatPercent,
  quoteCurrencyOf,
} from "@/lib/format";
import {
  compareSeriesLabel,
  detailToPoints,
  drawdownPct,
  finiteCount,
  maxDrawdownPct,
  compareDisplayNames,
  rebaseCompare,
  type BotSeriesMode,
} from "./perf-equity-math";

/** Load state for one bot's detail, used by the compare view. */
export interface BotDetailLoad {
  status: "loading" | "ok" | "error";
  detail?: BotPerformanceDetail;
  error?: string;
}

/**
 * Fetch `/api/bots/{id}/performance` for each id. Refetches whenever the id
 * list or the leaderboard freshness stamp changes, and aborts stale requests.
 */
export function useBotDetails(
  ids: readonly string[],
  freshness: string | null,
): Record<string, BotDetailLoad> {
  const key = ids.join("|");
  const [state, setState] = useState<Record<string, BotDetailLoad>>({});

  useEffect(() => {
    const idList = key === "" ? [] : key.split("|");
    const ctl = new AbortController();
    setState((prev) => {
      // A detail already on screen stays up while it refreshes: the leaderboard
      // freshness stamp changes on every poll, and a reset would blank the chart.
      const next: Record<string, BotDetailLoad> = {};
      for (const id of idList) {
        next[id] = prev[id]?.status === "ok" ? prev[id] : { status: "loading" };
      }
      return next;
    });
    for (const id of idList) {
      sidecarFetch<BotPerformanceDetail>(
        `/api/bots/${encodeURIComponent(id)}/performance`,
        {
          signal: ctl.signal,
        },
      )
        .then((detail) => {
          if (ctl.signal.aborted) return;
          setState((prev) => ({ ...prev, [id]: { status: "ok", detail } }));
        })
        .catch((e: unknown) => {
          if (ctl.signal.aborted) return;
          const message = e instanceof Error ? e.message : String(e);
          setState((prev) => ({ ...prev, [id]: { status: "error", error: message } }));
        });
    }
    return () => ctl.abort();
  }, [key, freshness]);

  return state;
}

/** UTC timestamp as "YYYY-MM-DD HH:MM UTC" (deterministic, no locale). */
export function formatUtcStamp(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

const fmtPct = (n: number | null, signed: boolean): string =>
  n == null ? formatMissing : formatPercent(n, { signed, digits: 1 });

const SIM_NOTE =
  "Simulated relative curve from net PnL, seeded at the starting equity. Not the real account balance.";

export interface BotEquityChartProps {
  detail: BotPerformanceDetail;
  mode: BotSeriesMode;
  startingEquity: number;
}

/** One bot's simulated equity with its drawdown beneath it. */
export function BotEquityChart({ detail, mode, startingEquity }: BotEquityChartProps) {
  const points = useMemo(() => detailToPoints(detail), [detail]);
  const dd = useMemo(() => drawdownPct(points), [points]);
  if (finiteCount(points) < 2) {
    return (
      <div data-testid="perf-equity-empty">
        <VizEmpty>
          Not enough trade data: at least 2 closed trades are needed for the equity curve
          (simulated start {formatDeclaredAmount(startingEquity, quoteCurrencyOf(detail.symbol))}).
        </VizEmpty>
      </div>
    );
  }
  const worstDd = maxDrawdownPct(points);
  const label = `${detail.symbol} · ${mode} equity`;
  const series: TsSeries[] = [{ id: "equity", label, points, kind: "step" }];
  const summary = `Simulated equity curve, ${label}. Max drawdown ${fmtPct(worstDd, false)}. ${SIM_NOTE}`;
  return (
    <div data-testid="perf-equity-chart" role="group" aria-label={summary}>
      <TimeSeriesChart
        series={series}
        title="Equity (simulated)"
        height={240}
        refLines={[
          {
            value: startingEquity,
            label: `start ${formatDeclaredAmount(startingEquity, quoteCurrencyOf(detail.symbol))}`,
          },
        ]}
        lowerPane={{
          title: "Drawdown",
          height: 100,
          series: [{ id: "dd", label: "Drawdown", points: dd, kind: "area" }],
          valueFormat: { suffix: "%", decimals: 1 },
        }}
        source="Local bot closed trades, net PnL"
        asOf={detail.generated_at ?? null}
        note={SIM_NOTE}
        exportName={`perf-equity-${detail.symbol}`}
        emptyText="Not enough trade data for the equity curve."
      />
    </div>
  );
}

export interface BotCompareMeta {
  bot_id: string;
  symbol: string;
  mode: BotSeriesMode;
}

export interface BotCompareChartProps {
  bots: readonly BotCompareMeta[];
  loads: Record<string, BotDetailLoad>;
  generatedAt: string | null;
  onClear: () => void;
}

/** Several bots on one chart, rebased to 100 at the first shared bar. */
export function BotCompareChart({
  bots,
  loads,
  generatedAt,
  onClear,
}: BotCompareChartProps) {
  const pending = bots.filter(
    (b) => loads[b.bot_id]?.status === "loading" || !loads[b.bot_id],
  );
  const failed = bots.filter((b) => loads[b.bot_id]?.status === "error");
  const meta = useMemo(() => new Map(bots.map((b) => [b.bot_id, b])), [bots]);
  const names = useMemo(() => compareDisplayNames(bots), [bots]);

  const result = useMemo(() => {
    const inputs = bots.flatMap((b) => {
      const load = loads[b.bot_id];
      if (load?.status !== "ok" || !load.detail) return [];
      return [
        {
          id: b.bot_id,
          label: names.get(b.bot_id) ?? b.symbol,
          points: detailToPoints(load.detail),
        },
      ];
    });
    return rebaseCompare(inputs);
  }, [bots, loads, names]);

  const series: TsSeries[] = result.series.map((s) => {
    const m = meta.get(s.id);
    return {
      id: s.id,
      label: compareSeriesLabel(
        names.get(s.id) ?? m?.symbol ?? s.id,
        m?.mode ?? "simulated",
        s.finalReturnPct,
        s.maxDrawdownPct,
        fmtPct,
      ),
      points: s.points,
      kind: "step",
    };
  });

  const win = result.window;
  const windowText = win
    ? `${formatUtcStamp(win.from)} to ${formatUtcStamp(win.to)}`
    : null;
  const note = windowText
    ? `Window: ${windowText}. Rebased to 100 at the first bar all selected bots share; earlier history is not drawn. ${SIM_NOTE}`
    : SIM_NOTE;
  const summary = `Compare of ${series.length} simulated equity curves rebased to 100.`;

  return (
    <div data-testid="perf-compare" className="perf-compare">
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <h4 style={{ margin: 0 }}>Compare ({bots.length})</h4>
        <button type="button" onClick={onClear} style={{ marginLeft: "auto" }}>
          Clear compare
        </button>
      </div>
      {pending.length > 0 && (
        <div
          data-testid="perf-compare-loading"
          aria-busy="true"
          className="u-text-secondary"
          style={{ fontSize: "var(--font-size-sm)" }}
        >
          Loading {pending.map((b) => b.symbol).join(", ")}…
        </div>
      )}
      {failed.length > 0 && (
        <div
          data-testid="perf-compare-failed"
          role="status"
          className="u-text-negative"
          style={{ fontSize: "var(--font-size-sm)" }}
        >
          Unavailable:{" "}
          {failed
            .map((b) => `${b.symbol} (${loads[b.bot_id]?.error ?? "request failed"})`)
            .join("; ")}
        </div>
      )}
      {result.excluded.length > 0 && (
        <div
          data-testid="perf-compare-excluded"
          className="u-text-secondary"
          style={{ fontSize: "var(--font-size-sm)" }}
        >
          Not drawn: {result.excluded.map((x) => `${x.label} (${x.reason})`).join("; ")}
        </div>
      )}
      {series.length === 0 ? (
        <VizEmpty>
          {pending.length > 0
            ? "Waiting for the selected bots' equity curves."
            : "Select bots with at least 2 closed trades to compare their equity."}
        </VizEmpty>
      ) : (
        <div
          data-testid="perf-compare-chart"
          role="group"
          aria-label={`${summary} ${note}`}
        >
          <TimeSeriesChart
            series={series}
            title="Compare: rebased to 100"
            height={260}
            normalize="none"
            source="Local bot closed trades, net PnL"
            asOf={generatedAt}
            note={note}
            exportName="perf-compare"
            emptyText="No overlapping equity history to compare."
          />
          <table
            aria-label="Compare summary"
            className="terminal-grid-numeric"
            style={{ width: "100%", fontSize: "var(--font-size-sm)", marginTop: 8 }}
          >
            <thead>
              <tr className="u-text-secondary">
                <th scope="col" align="left">
                  Bot
                </th>
                <th scope="col" align="left">
                  Mode
                </th>
                <th scope="col" align="right">
                  Final return
                </th>
                <th scope="col" align="right">
                  Max drawdown
                </th>
              </tr>
            </thead>
            <tbody>
              {result.series.map((s) => {
                const m = meta.get(s.id);
                return (
                  <tr key={s.id}>
                    <td>{names.get(s.id) ?? m?.symbol ?? s.id}</td>
                    <td>{m?.mode ?? "simulated"}</td>
                    <td style={{ textAlign: "right" }}>{fmtPct(s.finalReturnPct, true)}</td>
                    <td style={{ textAlign: "right" }}>
                      {fmtPct(s.maxDrawdownPct, false)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
