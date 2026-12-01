/**
 * MICRO — Time & Sales panel (recent Binance spot prints).
 *
 * Polls the MICRO handler in `mode=trades` (one keyless aggTrades REST call)
 * every 2 s while the pane is visible (useVisibilityTick pauses it when
 * hidden). Prints are kept in a 500-print rolling buffer, deduped by agg id.
 * Pause freezes the display while polling continues; CSV exports the shown
 * prints with source and as-of. Provider down or equity symbols show an
 * explicit state, never simulated prints.
 */
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { Empty, Skeleton, StatCard } from "@/design-system";
import { TimeSeriesChart, TradeTape, downloadCsv, formatCompact, formatPct } from "@/viz";
import type { TapeTrade } from "@/viz/depth";
import { useFunction } from "@/lib/useFunction";
import { useUtcStamp } from "@/lib/useUtcStamp";
import { useVisibilityTick } from "@/lib/useVisibilityTick";
import type { FunctionPaneProps } from "./registry-types";
import {
  TAPE_MAX_TRADES,
  flowWindow,
  mergeTapeTrades,
  parseTapeTrades,
  printsPerBucket,
} from "./MICRO-model";

/** Polite cadence: at most one request every 2 s, paused while hidden. */
export const TAPE_POLL_MS = 2_000;
const FETCH_LIMIT = 500;
const SOURCE_LABEL = "Binance spot aggTrades (public REST)";
const ROW_SOURCE = "Binance";
const BUCKET_MS = 10_000;
const SPAN_MS = 5 * 60_000;

export interface MicroTapeProps {
  code: FunctionPaneProps["code"];
  symbol?: FunctionPaneProps["symbol"];
}

export function MicroTapePanel({ code, symbol }: MicroTapeProps) {
  const tick = useVisibilityTick(TAPE_POLL_MS);
  const { state, data, error, refetch } = useFunction<unknown>({
    code,
    symbol,
    params: { mode: "trades", trade_limit: FETCH_LIMIT },
    autoRefreshMs: false,
  });
  useEffect(() => {
    if (tick === 0) return; // first load is handled by useFunction itself
    refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tick is the trigger
  }, [tick]);

  const payload = useMemo<Record<string, unknown>>(
    () =>
      data?.data && typeof data.data === "object" && !Array.isArray(data.data)
        ? (data.data as Record<string, unknown>)
        : {},
    [data?.data],
  );
  const incoming = useMemo(() => parseTapeTrades(payload.trades), [payload.trades]);
  const [buffer, setBuffer] = useState<TapeTrade[]>([]);
  const [frozen, setFrozen] = useState<TapeTrade[] | null>(null);

  useEffect(() => {
    if (incoming.length === 0) return;
    setBuffer((prev) => mergeTapeTrades(prev, incoming, TAPE_MAX_TRADES));
  }, [incoming]);

  const paused = frozen !== null;
  const shown = frozen ?? buffer;
  const mode = typeof payload.data_mode === "string" ? payload.data_mode : "";
  const reason = typeof payload.reason === "string" ? payload.reason : null;
  const sym = typeof payload.symbol === "string" ? payload.symbol : (symbol ?? "—");
  const asOf = typeof payload.as_of === "string" ? payload.as_of : null;
  const asOfMs = asOf ? Date.parse(asOf) : Number.NaN;
  // as_of is the request send time, so prints that arrived during the round trip
  // can be newer than it. Window from the newest print so they are not dropped.
  const newestMs = shown.length ? shown[shown.length - 1].t : Number.NaN;
  const baseNowMs = Number.isFinite(asOfMs) ? asOfMs : Date.now();
  const nowMs = Number.isFinite(newestMs) ? Math.max(baseNowMs, newestMs) : baseNowMs;
  const utcStamp = useUtcStamp(tick, "second");
  // Per-row provenance for the shared tape; the stats above use the same prints unfiltered.
  const tapeRows = useMemo(() => shown.map((t) => ({ ...t, source: ROW_SOURCE })), [shown]);

  const w1 = useMemo(() => flowWindow(shown, nowMs, 60_000), [shown, nowMs]);
  const w5 = useMemo(() => flowWindow(shown, nowMs, 300_000), [shown, nowMs]);
  const rate = useMemo(
    () => printsPerBucket(shown, nowMs, BUCKET_MS, SPAN_MS),
    [shown, nowMs],
  );

  const exportCsv = () => {
    downloadCsv(
      `micro-tape-${sym}`,
      ["agg_id", "time_utc", "price", "size", "taker_side"],
      shown.map((t) => [
        t.id ?? "",
        new Date(t.t).toISOString(),
        t.price,
        t.size,
        t.side ?? "",
      ]),
      {
        source: SOURCE_LABEL,
        asOf,
        note: `Rolling buffer of the newest ${TAPE_MAX_TRADES} prints. Not a complete trade history.`,
      },
    );
  };

  if (state === "error") {
    return (
      <Empty title="Trade tape error" body={error?.message ?? "Unknown error"} icon="!" />
    );
  }
  if (mode === "explicit_unavailable") {
    return (
      <Empty
        title="Time and sales unavailable"
        body={
          reason ??
          `${sym} has no free public trade feed in showMe. The tape is Binance spot only and never shows simulated prints.`
        }
        icon="∅"
      />
    );
  }
  if ((state === "loading" || state === "idle") && buffer.length === 0) {
    return <Skeleton height={320} />;
  }

  const feedDown = mode === "provider_unavailable";
  if (feedDown && buffer.length === 0) {
    return (
      <Empty
        title="Trade feed unavailable"
        body={reason ?? "Binance aggTrades did not respond. Retrying every 2 s."}
        icon="!"
      />
    );
  }

  const lastPrint = shown.length ? shown[shown.length - 1] : null;
  const coverage = (w: { complete: boolean; coveredMs: number }) =>
    w.complete ? "full window" : `partial ${Math.round(w.coveredMs / 1000)}s`;

  return (
    <div className="u-grid-gap-14" data-testid="micro-tape">
      <section style={toolbarStyle} aria-label="Time and sales controls">
        <button
          type="button"
          aria-pressed={paused}
          onClick={() => setFrozen(paused ? null : buffer)}
          style={{ ...btnStyle, ...(paused ? btnOnStyle : null) }}
        >
          {paused ? "Resume" : "Pause"}
        </button>
        <button
          type="button"
          onClick={exportCsv}
          disabled={shown.length === 0}
          style={btnStyle}
        >
          Export CSV
        </button>
        <span style={metaStyle}>
          {paused ? "Paused, display frozen" : `Live, poll ${TAPE_POLL_MS / 1000}s`} ·{" "}
          {utcStamp} UTC · buffer {buffer.length}/{TAPE_MAX_TRADES}
        </span>
      </section>

      {feedDown ? (
        <div role="status" style={warnStyle}>
          {(reason ?? "Trade feed unavailable") + " Showing the last prints received."}
        </div>
      ) : null}

      <section style={kpiGrid} aria-label="Buy and sell flow">
        <StatCard
          label="Buy 1m"
          value={formatCompact(w1.buyVolume)}
          caption={`${formatPct(w1.buyShare, 0, false)} of classified · ${coverage(w1)}`}
          tone="positive"
        />
        <StatCard
          label="Sell 1m"
          value={formatCompact(w1.sellVolume)}
          caption={`${w1.prints} prints in 1m`}
          tone="negative"
        />
        <StatCard
          label="Buy 5m"
          value={formatCompact(w5.buyVolume)}
          caption={`${formatPct(w5.buyShare, 0, false)} of classified · ${coverage(w5)}`}
          tone="positive"
        />
        <StatCard
          label="Sell 5m"
          value={formatCompact(w5.sellVolume)}
          caption={
            lastPrint
              ? `last print ${new Date(lastPrint.t).toISOString().slice(11, 19)} UTC`
              : "no prints yet"
          }
          tone="negative"
        />
      </section>

      <TimeSeriesChart
        series={[{ id: "prints", label: "Prints per 10 s", points: rate, kind: "bar" }]}
        title="Prints per 10 s"
        subtitle="last 5 min"
        height={120}
        source={SOURCE_LABEL}
        asOf={asOf}
        emptyText="No prints in the buffer yet."
        testId="micro-tape-rate"
      />

      <TradeTape
        trades={tapeRows}
        maxRows={60}
        largeTradeMultiple={5}
        showMinSizeControl
        showSource
        title="Time and sales"
        subtitle={`${sym} · large = 5× median size`}
        emptyText={
          feedDown
            ? "Feed unavailable; no new prints."
            : "Waiting for the first prints from Binance."
        }
        testId="micro-tape-table"
      />

      <p style={metaStyle}>
        Source: {SOURCE_LABEL}. As of {asOf ?? "—"}. Side = taker side. The buffer holds the
        latest {shown.length} prints ({Math.round(w5.coveredMs / 1000)}s of tape), a rolling
        window rather than a full trade history.
      </p>
    </div>
  );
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
  gap: 8,
};

const btnStyle: CSSProperties = {
  font: "inherit",
  fontSize: "var(--font-size-xs)",
  padding: "4px 10px",
  borderRadius: "var(--radius-sm)",
  border: "1px solid var(--border-subtle)",
  background: "var(--surface-2)",
  color: "var(--text-secondary)",
  cursor: "pointer",
};

const btnOnStyle: CSSProperties = {
  color: "var(--accent)",
  borderColor: "var(--accent)",
};

const metaStyle: CSSProperties = {
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
  fontVariantNumeric: "tabular-nums",
  margin: 0,
};

const warnStyle: CSSProperties = {
  fontSize: "var(--font-size-xs)",
  color: "var(--warn)",
};
