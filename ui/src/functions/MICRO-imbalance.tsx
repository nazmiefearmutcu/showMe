/**
 * MICRO — top-of-book imbalance history and time-stamped signal log.
 *
 * Samples come from the live book poll (MICRO's ~5 s cadence) and are kept in
 * memory for this session only, over the last 30 minutes. The signal labels
 * (BID-HEAVY / ASK-HEAVY / NEUTRAL) are a heuristic classification of
 * top-of-book size imbalance at a user-chosen threshold; they are not
 * trading advice and no history is invented before the pane starts sampling.
 */
import { useMemo, type CSSProperties } from "react";
import { Empty, StatCard } from "@/design-system";
import { Segmented, TimeSeriesChart } from "@/viz";
import {
  IMB_THRESHOLDS,
  IMB_WINDOW_LABEL,
  classifyImbalance,
  imbalanceStats,
  signalChanges,
  signalLabel,
  type ImbThresholdId,
  type ImbalanceSample,
  type ImbalanceSignal,
} from "./MICRO-model";

const LOG_ROWS = 50;

export interface MicroImbalanceProps {
  history: readonly ImbalanceSample[];
  threshold: ImbThresholdId;
  onThresholdChange: (id: ImbThresholdId) => void;
  symbol: string;
  asOf: string | null;
  source: string;
}

export function MicroImbalancePanel({
  history,
  threshold,
  onThresholdChange,
  symbol,
  asOf,
  source,
}: MicroImbalanceProps) {
  const thr = Number(threshold);
  const stats = useMemo(() => imbalanceStats(history, thr), [history, thr]);
  const events = useMemo(() => signalChanges(history, thr).reverse(), [history, thr]);
  const currentSignal: ImbalanceSignal | null =
    stats.current == null ? null : classifyImbalance(stats.current, thr);

  const points = useMemo(() => history.map((s) => ({ t: s.t, v: s.v * 100 })), [history]);

  return (
    <div className="u-grid-gap-14" data-testid="micro-imbalance">
      <section style={toolbarStyle} aria-label="Imbalance threshold">
        <Segmented
          ariaLabel="Signal threshold"
          value={threshold}
          onChange={onThresholdChange}
          options={IMB_THRESHOLDS.map((id) => ({
            id,
            label: `±${Number(id).toFixed(2)}`,
            title: `Classify bid-heavy at +${id} and ask-heavy at -${id} top-of-book imbalance`,
          }))}
        />
        <span style={metaStyle}>
          Window {IMB_WINDOW_LABEL} · {stats.count} samples
          {stats.count > 1 ? ` over ${Math.round(stats.spanMs / 60_000)} min` : ""}
        </span>
      </section>

      <section style={kpiGrid} aria-label="Imbalance statistics">
        <StatCard
          label="Current"
          value={stats.current == null ? "—" : formatSigned(stats.current)}
          caption={currentSignal ? signalLabel(currentSignal) : "no sample yet"}
          tone={
            currentSignal === "bid-heavy"
              ? "positive"
              : currentSignal === "ask-heavy"
                ? "negative"
                : "neutral"
          }
        />
        <StatCard
          label="Mean"
          value={stats.mean == null ? "—" : formatSigned(stats.mean)}
          caption={`${IMB_WINDOW_LABEL} average`}
          tone="neutral"
        />
        <StatCard
          label="Bid-heavy time"
          value={
            stats.bidHeavyShare == null ? "—" : `${(stats.bidHeavyShare * 100).toFixed(0)}%`
          }
          caption={`share of samples at +${threshold}`}
          tone="positive"
        />
        <StatCard
          label="Ask-heavy time"
          value={
            stats.askHeavyShare == null ? "—" : `${(stats.askHeavyShare * 100).toFixed(0)}%`
          }
          caption={`share of samples at -${threshold}`}
          tone="negative"
        />
      </section>

      {history.length === 0 ? (
        <Empty
          title="Collecting samples"
          body={`One imbalance sample is recorded per book poll (about every 5 s) while ${symbol} is live. History starts now and holds the ${IMB_WINDOW_LABEL}.`}
          icon="…"
        />
      ) : (
        <TimeSeriesChart
          series={[
            { id: "imbalance", label: "Top-of-book imbalance", points, kind: "line" },
          ]}
          refLines={[
            {
              value: thr * 100,
              label: `bid-heavy +${threshold}`,
              color: "var(--positive)",
            },
            {
              value: -thr * 100,
              label: `ask-heavy -${threshold}`,
              color: "var(--negative)",
            },
          ]}
          title="Top-of-book imbalance"
          subtitle={`${symbol} · ${IMB_WINDOW_LABEL}`}
          height={180}
          valueFormat={{ suffix: "%" }}
          source={source}
          asOf={asOf}
          exportName={`micro-imbalance-${symbol}`}
          testId="micro-imbalance-chart"
        />
      )}

      <section aria-label="Imbalance signal log" style={logWrap}>
        {events.length === 0 ? (
          <p style={metaStyle}>No signal changes in the window yet.</p>
        ) : (
          <table style={table}>
            <caption style={captionStyle}>Signal changes, newest first</caption>
            <thead>
              <tr>
                <th style={th}>Time (UTC)</th>
                <th style={th}>Signal</th>
                <th style={{ ...th, textAlign: "right" }}>Imbalance</th>
              </tr>
            </thead>
            <tbody>
              {events.slice(0, LOG_ROWS).map((e) => (
                <tr key={e.t}>
                  <td style={td}>{new Date(e.t).toISOString().slice(11, 19)}</td>
                  <td style={td}>{signalLabel(e.signal)}</td>
                  <td style={{ ...td, textAlign: "right" }}>{formatSigned(e.v)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <p style={metaStyle}>
        Heuristic: top-of-book size imbalance from the live Binance spot book, classified at
        ±{threshold}. Not a trading signal. Samples live in this session&apos;s memory only
        and reset on reload.
      </p>
    </div>
  );
}

function formatSigned(v: number): string {
  return `${v >= 0 ? "+" : ""}${(v * 100).toFixed(1)}%`;
}

const kpiGrid: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
  gap: 10,
};

const toolbarStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: 10,
};

const metaStyle: CSSProperties = {
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
  fontVariantNumeric: "tabular-nums",
  margin: 0,
};

const logWrap: CSSProperties = {
  maxHeight: 240,
  overflowY: "auto",
};

const table: CSSProperties = {
  width: "100%",
  borderCollapse: "collapse",
  fontSize: "var(--font-size-xs)",
  fontVariantNumeric: "tabular-nums",
};

const captionStyle: CSSProperties = {
  textAlign: "left",
  color: "var(--text-mute)",
  fontSize: "var(--font-size-2xs)",
  padding: "0 0 4px",
};

const th: CSSProperties = {
  textAlign: "left",
  color: "var(--text-mute)",
  fontWeight: 500,
  padding: "4px 6px",
  borderBottom: "1px solid var(--border-subtle)",
};

const td: CSSProperties = {
  padding: "4px 6px",
  borderBottom: "1px solid var(--border-subtle)",
  color: "var(--text-secondary)",
};
