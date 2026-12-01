import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { UTCTimestamp } from "lightweight-charts";
import { Empty, Skeleton } from "@/design-system";
import { useFocusTrap } from "@/lib/a11y";
import { useFunction } from "@/lib/useFunction";
import { SeriesChart } from "@/panes/function_stub/charts";
import type { ChartSeries } from "@/panes/function_stub/_types";
import type { MarketMapRow } from "./market-map-model";
import "./market-map-history.css";

interface HistoryData {
  status?: string;
  coin_id?: string;
  currency?: string;
  days?: number | "max";
  points?: { time: number; value: number }[];
  as_of?: string | null;
  reason?: string;
  source?: string;
  source_url?: string;
  coverage_note?: string;
}
const RANGES: { days: number | "max"; label: string }[] = [{ days: 1, label: "1D" }, { days: 7, label: "7D" }, { days: 30, label: "1M" }, { days: 90, label: "3M" }, { days: 365, label: "1Y" }, { days: 1825, label: "5Y" }, { days: "max", label: "Max" }];

export function MarketMapHistory({ row, onClose }: { row: MarketMapRow; onClose: () => void }) {
  const [days, setDays] = useState<number | "max">(30);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  useFocusTrap(dialogRef, true);
  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onClose();
    };
    // Capture before the workspace/expanded map handles the same Escape key.
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const { data, state, error } = useFunction<HistoryData>({
    code: "MAP", params: { view: "history", coin_id: row.id, days, live: true, screen_timeout: 10 },
  });
  const payload = data?.data;
  // An old or mismatched asset response must never be displayed under this symbol.
  const identityMatches = payload?.coin_id === row.id;
  const rangeMatches = payload?.days === days;
  const points = useMemo(() => {
    if (!identityMatches || !Array.isArray(payload?.points)) return [];
    const valid = new Map<number, number>();
    for (const point of payload.points) {
      if (typeof point.time !== "number" || !Number.isFinite(point.time) || point.time <= 0 ||
          typeof point.value !== "number" || !Number.isFinite(point.value) || point.value <= 0) continue;
      valid.set(Math.floor(point.time), point.value);
    }
    return [...valid.entries()].sort((a, b) => a[0] - b[0]).map(([time, value]) => ({ time, value }));
  }, [payload, identityMatches]);
  const series = useMemo<ChartSeries>(() => ({
    kind: "line", title: `${row.name} price`, rows: [], xKey: "UTC", labelKey: null, yKey: "USD",
    points: points.map(point => ({ time: point.time as UTCTimestamp, y: point.value,
      xLabel: new Date(point.time * 1000).toLocaleString("en-GB", { timeZone: "UTC", year: "numeric", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) })),
  }), [points, row.name]);
  const busy = state === "loading" || state === "idle";
  const available = identityMatches && rangeMatches && payload?.status === "ok" && points.length >= 2;
  const reason = error?.message || (payload && !identityMatches ? "The provider response did not match the selected asset." : payload?.reason) || "No price history is available for this asset. This view retries automatically; you can also select another range.";
  const source = payload?.source === "yahoo_chart" ? "Yahoo Finance" : "CoinGecko";
  const sourceUrl = payload?.source === "yahoo_chart" && /^https:\/\/finance\.yahoo\.com\/quote\/[A-Z0-9-]+\/history\/$/.test(payload.source_url ?? "")
    ? payload.source_url : `https://www.coingecko.com/en/coins/${encodeURIComponent(row.id)}`;
  const dateLabel = (time: number) => new Date(time * 1000).toLocaleString("en-GB", { timeZone: "UTC" });
  return createPortal(
    <div className="mm-history-backdrop" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div ref={dialogRef} className="mm-history" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
        <header><div><h2 id={titleId}>{row.symbol} price chart</h2><p>{row.name}</p></div><button ref={closeRef} onClick={onClose} aria-label="Close price chart">Close</button></header>
        <div className="mm-history-toolbar"><div aria-label="Price history range">{RANGES.map(range => <button key={range.days} aria-pressed={days === range.days} onClick={() => setDays(range.days)}>{range.label}</button>)}</div><span className="mm-history-live">Auto · USD observations</span></div>
        {busy && !available ? <div aria-live="polite" aria-busy="true"><Skeleton height={330} /></div> : available ? <SeriesChart key={`${row.id}:${days}`} chartId="market-map-history" series={series} fitAll boundHistory /> : <div role="status"><Empty title="Price history unavailable" body={reason} /></div>}
        {state === "error" && available && <p role="status">{error?.message} Showing the last received history.</p>}
        {available && payload?.coverage_note && <p className="mm-history-coverage">{payload.coverage_note}</p>}
        <footer><span>Source: {source} / {row.id}{available ? ` / ${points.length} observations` : ""}</span><span>{available ? `${dateLabel(points[0].time)} — ${dateLabel(points.at(-1)!.time)} UTC` : "Observation time unavailable"}</span><a href={sourceUrl} target="_blank" rel="noopener noreferrer">View source</a></footer>
      </div>
    </div>, document.body,
  );
}
