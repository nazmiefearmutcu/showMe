/**
 * OSA straddle simulator: an intraday short-ATM-straddle run on real 5-minute bars and the
 * chain's ATM implied vol, with re-centring, slippage per leg, a P&L chart, a trade log and a
 * summary. It sits in a closed section under the OSA strategy panel so it adds no clutter;
 * it loads only when opened and re-runs when its inputs change (there is no refresh button).
 * The model label is shown verbatim: this is a model simulation, not historical option prices.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { DataGrid, Empty, Skeleton, Tabs, type DataGridColumn } from "@/design-system";
import { TimeSeriesChart } from "@/viz";
import { sidecarFetch, type SidecarError } from "@/lib/sidecar";
import { usePersistentNumber, usePersistentString } from "./function-control-state";
import {
  fmtMoney,
  fmtPct,
  fmtTime,
  pnlSeries,
  statusMessage,
  summaryItems,
  tradeRows,
  type StraddlePayload,
  type TradeRow,
} from "./OSA-straddle-model";

const ENDPOINT = "/api/osa/straddle-sim";
const SECTION_TABS = [
  { id: "pnl", label: "P&L" },
  { id: "trades", label: "Trades" },
] as const;
type SectionId = (typeof SECTION_TABS)[number]["id"];

export interface StraddleSimulatorProps {
  /** The OSA underlying, used when the straddle symbol is left blank. */
  underlying: string;
  /** OSA risk-free rate in percent (as the OSA panel stores it). */
  ratePct: number;
  /** OSA dividend yield in percent. */
  dividendPct: number;
}

function requestPath(params: {
  symbol: string;
  expiry: string;
  thresholdPct: number;
  slippagePct: number;
  windowDays: number;
  ratePct: number;
  dividendPct: number;
}): string {
  const q = new URLSearchParams({
    symbol: params.symbol,
    threshold: String(params.thresholdPct / 100),
    slippage_pct: String(params.slippagePct / 100),
    window_days: String(params.windowDays),
    rate: String(params.ratePct / 100),
    dividend: String(params.dividendPct / 100),
  });
  if (params.expiry.trim()) q.set("expiry", params.expiry.trim());
  return `${ENDPOINT}?${q.toString()}`;
}

function errorPayload(err: unknown): StraddlePayload {
  const detail = (err as SidecarError | undefined)?.detail;
  if (
    detail &&
    typeof detail === "object" &&
    "errors" in detail &&
    Array.isArray((detail as { errors: unknown }).errors)
  ) {
    const errors = (detail as { errors: Array<{ param: string; message: string }> }).errors;
    return { status: "input_error", model: "", errors, missing: [] };
  }
  // Anything other than a refused input (network, 5xx, sidecar down) is a provider state: no numbers.
  const reason = err instanceof Error ? err.message : "The simulation request failed.";
  return {
    status: "provider_unavailable",
    model: "",
    reason: `The straddle simulation could not be loaded: ${reason}`,
    missing: [],
  };
}

function NumberField({
  label,
  value,
  onChange,
  min,
  max,
  step,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  min: number;
  max: number;
  step: number;
}) {
  return (
    <label style={{ display: "grid", gap: 2, fontSize: 11, color: "var(--text-mute)" }}>
      {label}
      <input
        type="number"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={Number.isFinite(value) ? value : ""}
        onChange={(e) => {
          const next = Number(e.target.value);
          if (Number.isFinite(next)) onChange(next);
        }}
        style={{ minWidth: 90 }}
      />
    </label>
  );
}

function TradesTable({ rows }: { rows: TradeRow[] }) {
  const columns: DataGridColumn<TradeRow>[] = [
    { key: "open", header: "Opened (UTC)", render: (r) => r.open },
    { key: "close", header: "Closed (UTC)", render: (r) => r.close },
    {
      key: "strike",
      header: "Strike",
      align: "right",
      numeric: true,
      render: (r) => r.strike,
    },
    {
      key: "premium",
      header: "Premium",
      align: "right",
      numeric: true,
      render: (r) => r.premium,
    },
    {
      key: "costs",
      header: "Costs",
      align: "right",
      numeric: true,
      render: (r) => r.costs,
    },
    { key: "pnl", header: "P&L", align: "right", numeric: true, render: (r) => r.pnl },
    { key: "reason", header: "Reason", render: (r) => r.reason },
  ];
  return (
    <DataGrid
      columns={columns}
      rows={rows}
      rowKey={(r) => r.key}
      density="compact"
      ariaLabel="Straddle trade log"
      empty={
        <Empty
          title="No trades"
          body="The simulation opened no straddle for this window."
        />
      }
    />
  );
}

const STRADDLE_REFRESH_MS = 60_000;

export function StraddleSimulator({
  underlying,
  ratePct,
  dividendPct,
}: StraddleSimulatorProps) {
  const [open, setOpen] = useState(false);
  const [symbolText, setSymbolText] = usePersistentString("showme.osa.straddle.symbol", "");
  const [expiry, setExpiry] = usePersistentString("showme.osa.straddle.expiry", "");
  const [thresholdPct, setThresholdPct] = usePersistentNumber(
    "showme.osa.straddle.threshold",
    1,
  );
  const [slippagePct, setSlippagePct] = usePersistentNumber(
    "showme.osa.straddle.slippage",
    0,
  );
  const [windowDays, setWindowDays] = usePersistentNumber("showme.osa.straddle.window", 1);
  const [section, setSection] = useState<SectionId>("pnl");
  const [payload, setPayload] = useState<StraddlePayload | null>(null);
  const [loading, setLoading] = useState(false);
  const runId = useRef(0);

  const symbol = (symbolText.trim() || underlying.trim()).toUpperCase();
  const path = useMemo(
    () =>
      symbol
        ? requestPath({
            symbol,
            expiry,
            thresholdPct,
            slippagePct,
            windowDays: Math.min(5, Math.max(1, Math.round(windowDays))),
            ratePct,
            dividendPct,
          })
        : null,
    [symbol, expiry, thresholdPct, slippagePct, windowDays, ratePct, dividendPct],
  );

  // Pane-owned cadence (on by default while the section is open): the intraday bars and the
  // chain snapshot move, so the simulation re-runs every minute without a manual button.
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!open || !path) return;
    const timer = window.setInterval(() => setTick((t) => t + 1), STRADDLE_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [open, path]);

  useEffect(() => {
    if (!open || !path) return;
    const id = ++runId.current;
    setLoading(true);
    sidecarFetch<StraddlePayload>(path)
      .then((res) => {
        if (id === runId.current) setPayload(res);
      })
      .catch((err: unknown) => {
        if (id === runId.current) setPayload(errorPayload(err));
      })
      .finally(() => {
        if (id === runId.current) setLoading(false);
      });
  }, [open, path, tick]);

  const message = payload ? statusMessage(payload) : null;
  const ok = payload?.status === "ok";
  const rows = useMemo(() => tradeRows(payload?.trades ?? []), [payload]);
  const series = useMemo(() => pnlSeries(payload?.pnl ?? []), [payload]);

  return (
    <details
      className="osa-straddle"
      onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
      style={{ borderTop: "1px solid var(--border-subtle)", paddingTop: 10 }}
    >
      <summary style={{ cursor: "pointer", fontSize: 13, color: "var(--text-primary)" }}>
        Straddle simulator (intraday, model)
      </summary>
      <div className="u-grid-gap-14" style={{ display: "grid", gap: 12, marginTop: 10 }}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "end" }}>
          <label
            style={{ display: "grid", gap: 2, fontSize: 11, color: "var(--text-mute)" }}
          >
            Symbol
            <input
              aria-label="Straddle symbol"
              placeholder={underlying || "AAPL"}
              value={symbolText}
              onChange={(e) => setSymbolText(e.target.value)}
              style={{ minWidth: 110 }}
            />
          </label>
          <label
            style={{ display: "grid", gap: 2, fontSize: 11, color: "var(--text-mute)" }}
          >
            Expiry (YYYY-MM-DD)
            <input
              aria-label="Straddle expiry"
              placeholder="nearest"
              value={expiry}
              onChange={(e) => setExpiry(e.target.value)}
              style={{ minWidth: 130 }}
            />
          </label>
          <NumberField
            label="Re-centre move (%)"
            value={thresholdPct}
            onChange={setThresholdPct}
            min={0.1}
            max={20}
            step={0.1}
          />
          <NumberField
            label="Slippage per leg (%)"
            value={slippagePct}
            onChange={setSlippagePct}
            min={0}
            max={5}
            step={0.01}
          />
          <NumberField
            label="Window (days)"
            value={windowDays}
            onChange={setWindowDays}
            min={1}
            max={5}
            step={1}
          />
        </div>
        {!open ? null : !path ? (
          <Empty
            title="Enter a symbol"
            body="Type an underlying ticker, or set one in the strategy above."
          />
        ) : !payload || (loading && !payload) ? (
          <Skeleton height={220} />
        ) : (
          <div className="u-grid-gap-14" style={{ display: "grid", gap: 12 }}>
            {message ? (
              <div
                role="status"
                style={{
                  fontSize: 12,
                  color: message.tone === "error" ? "var(--negative)" : "var(--warn)",
                }}
              >
                <strong>{message.title}.</strong> {message.body}
                {message.missing.length > 0 ? (
                  <ul aria-label="Missing inputs" style={{ margin: "4px 0 0 16px" }}>
                    {message.missing.map((m) => (
                      <li key={m}>Missing: {m}</li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}
            {ok ? (
              <>
                <dl
                  aria-label="Straddle summary"
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))",
                    gap: 8,
                    margin: 0,
                  }}
                >
                  {summaryItems(payload).map((item) => (
                    <div key={item.label} style={{ display: "grid", gap: 2 }}>
                      <dt style={{ fontSize: 11, color: "var(--text-mute)" }}>
                        {item.label}
                      </dt>
                      <dd
                        style={{
                          margin: 0,
                          fontVariantNumeric: "tabular-nums",
                          textAlign: "right",
                        }}
                      >
                        {item.value}
                      </dd>
                    </div>
                  ))}
                </dl>
                <Tabs
                  variant="segmented"
                  ariaLabel="Straddle views"
                  items={SECTION_TABS.map((t) => ({ id: t.id, label: t.label }))}
                  active={section}
                  onChange={(id) => setSection(id as SectionId)}
                />
                {section === "pnl" ? (
                  series.length > 0 ? (
                    <TimeSeriesChart
                      series={series}
                      height={240}
                      source={payload.sources?.bars ?? null}
                      asOf={payload.as_of ?? null}
                      hidePresets
                      hideValueModes
                      exportName="osa-straddle-pnl"
                      testId="osa-straddle-chart"
                      emptyText="No P&L points for this window."
                    />
                  ) : (
                    <Empty
                      title="No P&L points"
                      body="The simulation produced no points for this window."
                    />
                  )
                ) : (
                  <TradesTable rows={rows} />
                )}
                <p
                  aria-label="Model label"
                  style={{ fontSize: 11, color: "var(--text-mute)", margin: 0 }}
                >
                  {payload.model}
                </p>
                <p style={{ fontSize: 11, color: "var(--text-mute)", margin: 0 }}>
                  Bars: {payload.sources?.bars ?? "—"} · chain:{" "}
                  {payload.sources?.chain ?? "—"} · expiry {payload.expiry ?? "—"} · IV{" "}
                  {fmtPct(payload.iv)} · spot {fmtMoney(payload.spot)} · as of{" "}
                  {fmtTime(payload.as_of)}
                </p>
              </>
            ) : null}
          </div>
        )}
      </div>
    </details>
  );
}

export default StraddleSimulator;
