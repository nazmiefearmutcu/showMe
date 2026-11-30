/**
 * PERF — gross versus net-of-fees view for a user-entered monthly return series.
 *
 * The user types monthly returns (percent), a management fee, a performance fee
 * and the high-water mark switch. The `PERF` backend handler returns the gross
 * and net statistics and the fee drag per statistic, computed with the same code
 * as the ALTV hedge-fund analyser. The result recalculates as the inputs settle
 * (no refresh button). Source and as-of are stated; nothing is fetched.
 */
import { useEffect, useMemo, useState } from "react";
import { DataGrid, Empty, type DataGridColumn } from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { formatMissing, formatPercent } from "@/lib/format";
import {
  formatFeeDrag,
  formatFeeStat,
  parseReturnsInput,
  returnsCountHint,
  type FeeStatRow,
} from "./perf-fees-model";

interface FeeEnvelope {
  status?: "ok" | "input_error" | string;
  reason?: string | null;
  observations?: number;
  short_history?: boolean;
  table?: FeeStatRow[];
  total_management_fees?: number | null;
  total_performance_fees?: number | null;
  as_of?: string | null;
  methodology?: string | null;
  warnings?: string[];
}

const DEBOUNCE_MS = 350;

function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setSettled(value), ms);
    return () => window.clearTimeout(id);
  }, [value, ms]);
  return settled;
}

function statColumns(): DataGridColumn<FeeStatRow>[] {
  return [
    { key: "label", header: "Statistic", width: 220, render: (r) => r.label },
    {
      key: "gross",
      header: "Gross",
      numeric: true,
      width: 120,
      render: (r) => <span className="u-tabular">{formatFeeStat(r.gross, r.unit)}</span>,
    },
    {
      key: "net",
      header: "Net of fees",
      numeric: true,
      width: 130,
      render: (r) => <span className="u-tabular">{formatFeeStat(r.net, r.unit)}</span>,
    },
    {
      key: "drag",
      header: "Fee drag",
      numeric: true,
      width: 120,
      render: (r) => (
        <span className="u-tabular u-text-negative">{formatFeeDrag(r.drag, r.unit)}</span>
      ),
    },
  ];
}

const fieldStyle = {
  display: "flex",
  flexDirection: "column" as const,
  gap: 4,
  minWidth: 150,
};

export function PerfFeesPanel() {
  const [text, setText] = useState("");
  const [mgmt, setMgmt] = useState("2");
  const [perf, setPerf] = useState("20");
  const [rf, setRf] = useState("0");
  const [hwm, setHwm] = useState(true);

  const parse = useMemo(() => parseReturnsInput(text), [text]);
  const settledText = useDebounced(text, DEBOUNCE_MS);
  const settledMgmt = useDebounced(mgmt, DEBOUNCE_MS);
  const settledPerf = useDebounced(perf, DEBOUNCE_MS);
  const settledRf = useDebounced(rf, DEBOUNCE_MS);

  const isNumberText = (v: string) => v.trim() !== "" && Number.isFinite(Number(v));
  const liveNumericOk = [mgmt, perf, rf].every(isNumberText);
  const numericOk = [settledMgmt, settledPerf, settledRf].every(isNumberText);
  // One return is not a series: say what is missing instead of showing nothing.
  const hasSeries = parse.values.length >= 2 && parse.invalid.length === 0;
  const settledParse = useMemo(() => parseReturnsInput(settledText), [settledText]);
  const settledHasSeries =
    settledParse.invalid.length === 0 && settledParse.values.length >= 2;
  const enabled = numericOk && settledHasSeries;

  const { state, data, error } = useFunction<FeeEnvelope>({
    code: "PERF",
    params: {
      returns: settledText,
      management_fee_pct: Number(settledMgmt),
      performance_fee_pct: Number(settledPerf),
      risk_free_rate_pct: Number(settledRf),
      high_water_mark: hwm,
    },
    enabled,
    autoRefreshMs: false,
  });

  const env = data?.data;
  const columns = useMemo(() => statColumns(), []);
  const rows = Array.isArray(env?.table) ? env.table : [];
  const isInputError = env?.status === "input_error";
  const asOf = env?.as_of ? String(env.as_of).slice(0, 19).replace("T", " ") : null;

  return (
    <section
      aria-label="Gross versus net of fees"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 12,
        padding: 16,
        overflowY: "auto",
        height: "100%",
      }}
    >
      <div>
        <h4 style={{ margin: 0 }}>Gross versus net of fees</h4>
        <p
          className="u-text-mute"
          style={{ margin: "4px 0 0", fontSize: "var(--font-size-sm)" }}
        >
          Source: your monthly returns (user input, no market data). Fees accrue monthly;
          the performance fee respects the high-water mark when it is on.
        </p>
      </div>

      <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "flex-end" }}>
        <label style={{ ...fieldStyle, flex: "1 1 320px" }}>
          <span>Monthly returns (%)</span>
          <textarea
            aria-label="Monthly returns in percent"
            aria-describedby="perf-fee-returns-hint"
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={3}
            placeholder="1.2, 0.8, -1.5, 2.4"
            style={{ fontFamily: "var(--font-mono, monospace)", resize: "vertical" }}
          />
          <span
            id="perf-fee-returns-hint"
            className="u-text-mute"
            style={{ fontSize: "var(--font-size-sm)" }}
          >
            {returnsCountHint(parse)}
          </span>
        </label>
        <label style={fieldStyle}>
          <span>Management fee (% a year)</span>
          <input
            type="number"
            aria-label="Management fee percent a year"
            min={0}
            max={20}
            step={0.25}
            value={mgmt}
            onChange={(e) => setMgmt(e.target.value)}
          />
        </label>
        <label style={fieldStyle}>
          <span>Performance fee (%)</span>
          <input
            type="number"
            aria-label="Performance fee percent"
            min={0}
            max={100}
            step={0.5}
            value={perf}
            onChange={(e) => setPerf(e.target.value)}
          />
        </label>
        <label style={fieldStyle}>
          <span>Risk-free rate (% a year)</span>
          <input
            type="number"
            aria-label="Risk-free rate percent a year"
            min={-10}
            max={50}
            step={0.25}
            value={rf}
            onChange={(e) => setRf(e.target.value)}
          />
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 6, paddingBottom: 6 }}>
          <input type="checkbox" checked={hwm} onChange={(e) => setHwm(e.target.checked)} />
          <span>High-water mark</span>
        </label>
      </div>

      {!hasSeries ? (
        <Empty
          title="No returns to test yet"
          body="Enter at least two monthly returns. Each number is a month's return in percent."
        />
      ) : null}

      {!liveNumericOk ? (
        <p role="alert" className="u-text-negative" style={{ margin: 0 }}>
          Fees and the risk-free rate must be numbers.
        </p>
      ) : null}

      {enabled && state === "loading" && !env ? (
        <p role="status" className="u-text-mute" style={{ margin: 0 }}>
          Calculating gross and net statistics…
        </p>
      ) : null}

      {state === "error" ? (
        <p role="alert" className="u-text-negative" style={{ margin: 0 }}>
          The performance calculation failed{error?.message ? `: ${error.message}` : "."}
        </p>
      ) : null}

      {isInputError ? (
        <p role="alert" className="u-text-negative" style={{ margin: 0 }}>
          {env?.reason ?? "The inputs could not be used."}
        </p>
      ) : null}

      {enabled && env && !isInputError && rows.length > 0 ? (
        <>
          <DataGrid
            columns={columns}
            rows={rows}
            rowKey={(r) => r.key}
            density="compact"
            ariaLabel="Gross and net statistics with fee drag"
            keyboardNavigable
          />
          <dl
            className="u-text-mute"
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: 16,
              margin: 0,
              fontSize: "var(--font-size-sm)",
            }}
          >
            <div>
              <dt style={{ display: "inline" }}>Months: </dt>
              <dd style={{ display: "inline", margin: 0 }}>
                {env.observations ?? formatMissing}
              </dd>
            </div>
            <div>
              <dt style={{ display: "inline" }}>Management fees taken: </dt>
              <dd style={{ display: "inline", margin: 0 }} className="u-tabular">
                {formatPercent(env.total_management_fees ?? null, {
                  fromFraction: true,
                  digits: 2,
                })}
              </dd>
            </div>
            <div>
              <dt style={{ display: "inline" }}>Performance fees taken: </dt>
              <dd style={{ display: "inline", margin: 0 }} className="u-tabular">
                {formatPercent(env.total_performance_fees ?? null, {
                  fromFraction: true,
                  digits: 2,
                })}
              </dd>
            </div>
          </dl>
          {(env.warnings ?? []).map((w) => (
            <p
              key={w}
              className="u-text-mute"
              style={{ margin: 0, fontSize: "var(--font-size-sm)" }}
            >
              {w}
            </p>
          ))}
          <p className="u-text-mute" style={{ margin: 0, fontSize: "var(--font-size-sm)" }}>
            As of {asOf ? `${asOf} UTC` : formatMissing}. Fee drag is the gross figure minus
            the net figure: the amount fees take off each statistic.
            {env.methodology ? ` ${env.methodology}` : ""}
          </p>
        </>
      ) : null}
    </section>
  );
}
