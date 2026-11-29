/**
 * QLAB - Quant lab pane.
 *
 * Six tools behind one segmented switch: Labels (triple barrier, fixed horizon,
 * trend scanning, with the purge length), Factors (safe expression over a
 * universe, processors, latest ranked scores), Rotation (TopK-Dropout equity and
 * turnover), Statistics (trend, bootstrap, tests, sample size), Book walk
 * (slippage on the live Binance L2 ladder) and Quotes (Avellaneda-Stoikov).
 *
 * Payload keys consumed (data.data): status, mode, as_of, source, reason,
 * labels/dates/class_counts/class_share/warnings/purge_bars, scores/before/after/ic,
 * equity/dates/turnover/summary, result (cfa), walk (book), quotes (avs),
 * missing_symbols. Every panel names its source and as-of. Null is a gap.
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
} from "@/design-system";
import { Segmented, TimeSeriesChart, type TsSeries } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { openFunctionTarget } from "@/lib/palette-actions";
import { FunctionControlGroup, LoadStatePill } from "./function-controls";
import type { FunctionPaneProps } from "./registry-types";
import {
  DEFAULT_QLAB_FORM,
  QLAB_TOOLS,
  buildQlabParams,
  fmtAge,
  fmtBps,
  fmtInterval,
  fmtNum,
  fmtPValue,
  fmtPct,
  fmtScore,
  isComputed,
  labelName,
  statusText,
  type QlabForm,
  type QlabTool,
} from "./QLAB-model";

/** One row of the ranked signal table. A null score is a gap, never zero. */
interface SignalRow {
  symbol: string;
  status: string;
  reason?: string;
  score: number | null;
  rank: number | null;
  direction?: string | null;
  signal?: string | null;
  oos_hit_rate: number | null;
  oos_hit_rate_ci95: [number | null, number | null] | null;
  oos_scored: number | null;
  last_bar: string | null;
  age_seconds: number | null;
  stale: boolean | null;
  backend?: string | null;
  score_method?: string | null;
  links?: { code: string; label: string; symbol: string; mode?: string }[];
}

interface QlabPayload {
  mode?: QlabTool;
  // signals
  rows?: SignalRow[];
  scored?: number;
  universe_size?: number;
  interval?: string;
  signal_horizon?: number;
  backends?: string[];
  score_note?: string;
  status?: string;
  as_of?: string;
  source?: string;
  reason?: string;
  missing_symbols?: string[];
  // labels
  labels?: (number | null)[];
  dates?: string[];
  purge_bars?: number;
  horizon?: number;
  method?: string;
  class_counts?: Record<string, number>;
  class_share?: Record<string, number>;
  warnings?: string[];
  // factor
  scores?: { symbol: string; score: number; rank: number }[];
  ic?: { mean_ic: number | null; ic_ir: number | null; dates: number } | null;
  // topk
  equity?: (number | null)[];
  turnover?: number[];
  summary?: {
    total_return: number | null;
    max_drawdown: number | null;
    avg_turnover: number | null;
    rebalances: number;
    missing_name_periods: number;
  };
  // cfa
  result?: unknown;
  // book
  walk?: {
    status: string;
    avg_fill: number | null;
    slippage_bps: number | null;
    filled: number;
    unfilled: number;
    levels_used: number;
    best_price?: number;
  } | null;
  // avs
  quotes?: {
    bid: number;
    ask: number;
    reservation_price: number;
    spread_bps: number;
    mid: number;
    k: number;
  } | null;
}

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
} as const;
const CELL_LEFT = {
  textAlign: "left",
  padding: "4px 8px",
  borderBottom: "1px solid var(--border-subtle)",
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

function numberField(
  label: string,
  value: number,
  onChange: (v: number) => void,
  extra: { min?: number; max?: number; step?: number | "any" } = {},
) {
  return (
    <Field label={label}>
      <input
        type="number"
        aria-label={label}
        style={INPUT_STYLE}
        value={Number.isFinite(value) ? value : ""}
        min={extra.min}
        max={extra.max}
        step={extra.step ?? "any"}
        onChange={(e) => {
          const v = Number(e.target.value);
          if (Number.isFinite(v)) onChange(v);
        }}
      />
    </Field>
  );
}

function textField(
  label: string,
  value: string,
  onChange: (v: string) => void,
  placeholder?: string,
) {
  return (
    <Field label={label}>
      <input
        type="text"
        aria-label={label}
        style={INPUT_STYLE}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );
}

function selectField<T extends string>(
  label: string,
  value: T,
  options: readonly T[],
  onChange: (v: T) => void,
) {
  return (
    <Field label={label}>
      <select
        aria-label={label}
        style={INPUT_STYLE}
        value={value}
        onChange={(e) => onChange(e.target.value as T)}
      >
        {options.map((o) => (
          <option key={o} value={o}>
            {o.replace(/_/g, " ")}
          </option>
        ))}
      </select>
    </Field>
  );
}

function ToolForm({
  tool,
  form,
  setForm,
}: {
  tool: QlabTool;
  form: QlabForm;
  setForm: (f: QlabForm) => void;
}) {
  const patch = (p: Partial<QlabForm>) => setForm({ ...form, ...p });
  switch (tool) {
    case "signals":
      return (
        <div style={GRID_STYLE}>
          {textField(
            "Universe",
            form.universe,
            (v) => patch({ universe: v }),
            "AAPL, MSFT, BTCUSDT",
          )}
          {numberField("Label horizon (bars)", form.signalHorizon, (v) => patch({ signalHorizon: v }), {
            min: 1,
            max: 60,
            step: 1,
          })}
        </div>
      );
    case "labels":
      return (
        <div style={GRID_STYLE}>
          {textField("Symbol", form.symbol, (v) => patch({ symbol: v }), "AAPL or BTCUSDT")}
          {selectField(
            "Label method",
            form.labelMethod,
            ["triple_barrier", "fixed_horizon", "trend_scanning"] as const,
            (v) => patch({ labelMethod: v }),
          )}
          {numberField("Horizon (bars)", form.horizon, (v) => patch({ horizon: v }), {
            min: 1,
            max: 250,
            step: 1,
          })}
        </div>
      );
    case "factor":
      return (
        <div style={GRID_STYLE}>
          {textField(
            "Universe",
            form.universe,
            (v) => patch({ universe: v }),
            "AAPL, MSFT, NVDA",
          )}
          {textField("Expression", form.expression, (v) => patch({ expression: v }))}
          {textField(
            "Processors",
            form.processors,
            (v) => patch({ processors: v }),
            "zscore, winsorize",
          )}
        </div>
      );
    case "topk":
      return (
        <div style={GRID_STYLE}>
          {textField(
            "Universe",
            form.universe,
            (v) => patch({ universe: v }),
            "AAPL, MSFT, NVDA, GOOG",
          )}
          {textField("Score expression", form.expression, (v) => patch({ expression: v }))}
          {numberField("Top K", form.k, (v) => patch({ k: v }), {
            min: 1,
            max: 15,
            step: 1,
          })}
          {numberField("Max drops", form.nDrop, (v) => patch({ nDrop: v }), {
            min: 0,
            max: 15,
            step: 1,
          })}
          {numberField(
            "Rebalance (bars)",
            form.rebalanceEvery,
            (v) => patch({ rebalanceEvery: v }),
            { min: 1, max: 250, step: 1 },
          )}
        </div>
      );
    case "cfa":
      return (
        <div style={GRID_STYLE}>
          {textField("Symbol", form.symbol, (v) => patch({ symbol: v }), "AAPL")}
          {selectField(
            "Analysis",
            form.analysis,
            ["trend", "bootstrap_mean", "t_test", "permutation", "sample_size"] as const,
            (v) => patch({ analysis: v }),
          )}
          {numberField("Sigma (sample size)", form.sigma, (v) => patch({ sigma: v }), {
            min: 0,
            step: "any",
          })}
          {numberField("Margin of error", form.margin, (v) => patch({ margin: v }), {
            min: 0,
            step: "any",
          })}
          {numberField("Confidence", form.confidence, (v) => patch({ confidence: v }), {
            min: 0.5,
            max: 0.999,
            step: 0.005,
          })}
        </div>
      );
    case "book":
      return (
        <div style={GRID_STYLE}>
          {textField("Symbol", form.symbol, (v) => patch({ symbol: v }), "BTCUSDT")}
          {selectField("Side", form.side, ["buy", "sell"] as const, (v) =>
            patch({ side: v }),
          )}
          {numberField("Size (base units)", form.size, (v) => patch({ size: v }), {
            min: 0,
            step: "any",
          })}
        </div>
      );
    case "avs":
      return (
        <div style={GRID_STYLE}>
          {numberField("Mid price", form.mid, (v) => patch({ mid: v }), {
            min: 0,
            step: "any",
          })}
          {numberField("Inventory", form.inventory, (v) => patch({ inventory: v }), {
            step: "any",
          })}
          {numberField("Risk aversion (gamma)", form.gamma, (v) => patch({ gamma: v }), {
            min: 0.000001,
            step: "any",
          })}
          {numberField("Volatility (sigma)", form.sigma, (v) => patch({ sigma: v }), {
            min: 0,
            step: "any",
          })}
          {numberField("Time left", form.timeLeft, (v) => patch({ timeLeft: v }), {
            min: 0,
            step: "any",
          })}
        </div>
      );
  }
}

function Unavailable({ payload }: { payload: QlabPayload | undefined }) {
  return (
    <Empty
      title={statusText(payload?.status)}
      body={
        payload?.reason ?? "Nothing was computed for these inputs. No values are shown."
      }
    />
  );
}

function LabelsView({ payload }: { payload: QlabPayload }) {
  const series: TsSeries[] = useMemo(() => {
    const points = (payload.dates ?? []).map((d, i) => ({
      t: Date.parse(d),
      v: payload.labels?.[i] ?? null,
    }));
    return [{ id: "label", label: "Label", points, kind: "step" }];
  }, [payload.dates, payload.labels]);
  const classRows = Object.entries(payload.class_share ?? {});
  return (
    <>
      <div style={GRID_STYLE}>
        <StatCard label="Method" value={payload.method ? payload.method.replace(/_/g, " ") : "—"} />
        <StatCard
          label="Purge (bars)"
          value={payload.purge_bars ?? "—"}
          caption="Rows before a test block to drop"
        />
        <StatCard
          label="Labelled bars"
          value={(payload.labels ?? []).filter((v) => v !== null).length}
        />
      </div>
      {payload.warnings?.map((w) => (
        <p key={w} style={{ color: "var(--warn)", fontSize: 12, margin: "8px 0" }}>
          {w}
        </p>
      ))}
      {series[0].points.length > 0 ? (
        <TimeSeriesChart
          series={series}
          height={180}
          source={payload.source ?? null}
          asOf={payload.as_of ?? null}
          hidePresets
          hideValueModes
        />
      ) : null}
      <table style={TABLE_STYLE} aria-label="Class balance">
        <thead>
          <tr>
            <th style={CELL_LEFT}>Class</th>
            <th style={CELL_RIGHT}>Share</th>
            <th style={CELL_RIGHT}>Count</th>
          </tr>
        </thead>
        <tbody>
          {classRows.map(([k, share]) => (
            <tr key={k}>
              <td style={CELL_LEFT}>{labelName(k)}</td>
              <td style={CELL_RIGHT}>{fmtPct(share, 1)}</td>
              <td style={CELL_RIGHT}>{payload.class_counts?.[k] ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function FactorView({ payload }: { payload: QlabPayload }) {
  return (
    <>
      <div style={GRID_STYLE}>
        <StatCard
          label="Rank IC (mean)"
          value={fmtNum(payload.ic?.mean_ic, 3)}
          caption={
            payload.ic ? `${payload.ic.dates} dates` : "Set an IC horizon to compute"
          }
        />
        <StatCard label="IC IR" value={fmtNum(payload.ic?.ic_ir, 2)} />
        <StatCard
          label="Missing symbols"
          value={
            payload.missing_symbols?.length ? payload.missing_symbols.join(", ") : "none"
          }
        />
      </div>
      <table style={TABLE_STYLE} aria-label="Latest factor scores">
        <thead>
          <tr>
            <th style={CELL_RIGHT}>Rank</th>
            <th style={CELL_LEFT}>Symbol</th>
            <th style={CELL_RIGHT}>Score</th>
          </tr>
        </thead>
        <tbody>
          {(payload.scores ?? []).map((row) => (
            <tr key={row.symbol}>
              <td style={CELL_RIGHT}>{row.rank}</td>
              <td style={CELL_LEFT}>{row.symbol}</td>
              <td style={CELL_RIGHT}>{fmtNum(row.score, 4)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function TopkView({ payload }: { payload: QlabPayload }) {
  const series: TsSeries[] = useMemo(() => {
    const points = (payload.dates ?? []).map((d, i) => ({
      t: Date.parse(d),
      v: payload.equity?.[i] ?? null,
    }));
    return [{ id: "equity", label: "Equity (start 1.0)", points, kind: "line" }];
  }, [payload.dates, payload.equity]);
  const s = payload.summary;
  return (
    <>
      <div style={GRID_STYLE}>
        <StatCard label="Total return" value={fmtPct(s?.total_return, 2)} />
        <StatCard label="Max drawdown" value={fmtPct(s?.max_drawdown, 2)} />
        <StatCard
          label="Avg turnover"
          value={fmtPct(s?.avg_turnover, 1)}
          caption="per rebalance"
        />
        <StatCard
          label="Priced-name gaps"
          value={s?.missing_name_periods ?? "—"}
          caption="holdings without a price"
        />
      </div>
      <TimeSeriesChart
        series={series}
        height={200}
        source={payload.source ?? "yfinance"}
        asOf={payload.as_of ?? null}
        hidePresets
        hideValueModes
      />
    </>
  );
}

const COUNT_KEYS = new Set(["n", "dof", "n_boot", "n_perm", "dates"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function statValue(key: string, value: unknown): string {
  if (key.includes("p_value")) return fmtPValue(value);
  if (typeof value === "number") {
    if (COUNT_KEYS.has(key) && Number.isInteger(value)) return String(value);
    return fmtNum(value, 6);
  }
  if (value === null || value === undefined) return "—";
  return String(value);
}

function StatsTable({ caption, rows }: { caption: string; rows: [string, unknown][] }) {
  return (
    <table style={TABLE_STYLE} aria-label={caption}>
      <caption style={{ textAlign: "left", fontSize: 12, color: "var(--text-mute)", padding: "4px 0" }}>
        {caption}
      </caption>
      <tbody>
        {rows.map(([k, v]) => (
          <tr key={k}>
            <td style={CELL_LEFT}>{k.replace(/_/g, " ")}</td>
            <td style={CELL_RIGHT}>{statValue(k, v)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Flat results (t-test, bootstrap, permutation, sample size) form one table; the trend
 *  result nests a model per section (linear, quadratic), each rendered as its own table. */
function StatsView({ payload }: { payload: QlabPayload }) {
  const result = payload.result;
  if (!isRecord(result)) return <Unavailable payload={payload} />;
  const flat = Object.entries(result).filter(([, v]) => !isRecord(v)) as [string, unknown][];
  const nested = Object.entries(result).filter(([, v]) => isRecord(v)) as [string, Record<string, unknown>][];
  return (
    <>
      {flat.length > 0 ? <StatsTable caption="Statistics" rows={flat} /> : null}
      {nested.map(([name, model]) => (
        <StatsTable
          key={name}
          caption={`${name.replace(/_/g, " ")} trend`}
          rows={Object.entries(model)}
        />
      ))}
    </>
  );
}

function BookView({ payload }: { payload: QlabPayload }) {
  const w = payload.walk;
  return (
    <div style={GRID_STYLE}>
      <StatCard
        label="Average fill"
        value={fmtNum(w?.avg_fill, 4)}
        caption={w?.best_price != null ? `touch ${fmtNum(w.best_price, 4)}` : undefined}
      />
      <StatCard label="Slippage" value={fmtBps(w?.slippage_bps, 1)} caption="vs touch" />
      <StatCard
        label="Filled"
        value={fmtNum(w?.filled, 6)}
        caption={
          w ? `${w.levels_used} levels, ${fmtNum(w.unfilled, 6)} unfilled` : undefined
        }
      />
      <StatusSection label="depth" value={statusText(w?.status)} />
    </div>
  );
}

function SignalsView({ payload }: { payload: QlabPayload }) {
  const rows = payload.rows ?? [];
  const staleCount = rows.filter((r) => r.stale === true).length;
  return (
    <>
      <div style={GRID_STYLE}>
        <StatCard
          label="Scored"
          value={`${payload.scored ?? 0} of ${payload.universe_size ?? rows.length}`}
          caption="symbols with a model score"
        />
        <StatCard
          label="Stale"
          value={staleCount}
          caption="newest bar older than one interval"
        />
        <StatCard
          label="Label horizon"
          value={payload.signal_horizon != null ? `${payload.signal_horizon} bar(s)` : "—"}
          caption={`bar ${payload.interval ?? "1d"}`}
        />
      </div>
      <table style={TABLE_STYLE} aria-label="Ranked signals">
        <thead>
          <tr>
            <th style={CELL_RIGHT}>Rank</th>
            <th style={CELL_LEFT}>Symbol</th>
            <th style={CELL_RIGHT}>Score</th>
            <th style={CELL_RIGHT}>OOS hit rate</th>
            <th style={CELL_LEFT}>Last bar</th>
            <th style={CELL_LEFT}>Freshness</th>
            <th style={CELL_LEFT}>Links</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.symbol}>
              <td style={CELL_RIGHT}>{row.rank ?? "—"}</td>
              <td style={CELL_LEFT}>
                {row.symbol}
                {row.score === null && row.reason ? (
                  <div style={{ fontSize: 11, color: "var(--text-mute)" }}>{row.reason}</div>
                ) : null}
              </td>
              <td style={CELL_RIGHT} title={row.score_method ?? undefined}>
                {fmtScore(row.score)}
              </td>
              <td style={CELL_RIGHT}>
                <div>{fmtPct(row.oos_hit_rate, 1)}</div>
                <div style={{ fontSize: 11, color: "var(--text-mute)" }}>
                  {fmtInterval(row.oos_hit_rate_ci95)}
                  {row.oos_scored != null ? `, n ${row.oos_scored}` : ""}
                </div>
              </td>
              <td style={CELL_LEFT}>{row.last_bar ? row.last_bar.slice(0, 10) : "—"}</td>
              <td style={CELL_LEFT}>
                {row.stale === null ? (
                  "—"
                ) : (
                  <Pill tone={row.stale ? "warn" : "positive"} variant="soft" withDot={false}>
                    {row.stale ? `Stale, ${fmtAge(row.age_seconds)} old` : "Fresh"}
                  </Pill>
                )}
              </td>
              <td style={CELL_LEFT}>
                {(row.links ?? []).map((link) => (
                  <button
                    key={`${link.code}-${link.mode ?? ""}`}
                    type="button"
                    onClick={() => openFunctionTarget(link.code, row.symbol)}
                    style={{
                      background: "none",
                      border: "none",
                      padding: "0 6px 0 0",
                      color: "var(--accent)",
                      cursor: "pointer",
                      fontSize: 12,
                    }}
                  >
                    {link.label}
                  </button>
                ))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p style={{ fontSize: 12, color: "var(--text-mute)", margin: 0 }}>
        Score is the latest-bar model output in [-1, 1]; a dash means no score, not zero. The hit
        rate is measured on the model's test split with a 95% Wilson interval. Ranking is by score,
        highest first.
      </p>
      {payload.backends && payload.backends.length > 0 ? (
        <p style={{ fontSize: 12, color: "var(--text-mute)", margin: 0 }}>
          Model backend: {payload.backends.join(", ")}.
          {payload.score_note ? ` ${payload.score_note}` : ""}
        </p>
      ) : null}
    </>
  );
}

function QuotesView({ payload }: { payload: QlabPayload }) {
  const q = payload.quotes;
  return (
    <>
      <div style={GRID_STYLE}>
        <StatCard label="Bid" value={fmtNum(q?.bid, 4)} />
        <StatCard label="Ask" value={fmtNum(q?.ask, 4)} />
        <StatCard label="Reservation" value={fmtNum(q?.reservation_price, 4)} />
        <StatCard
          label="Spread"
          value={fmtBps(q?.spread_bps, 1)}
          caption={`k = ${fmtNum(q?.k, 2)} (assumption)`}
        />
      </div>
      <p style={{ fontSize: 12, color: "var(--text-mute)", marginTop: 8 }}>
        Model output from the inputs above, not trading advice. Arrival intensity k is an
        assumption.
      </p>
    </>
  );
}

export function QLABPane({ symbol }: FunctionPaneProps) {
  const [tool, setTool] = useState<QlabTool>("labels");
  const [form, setForm] = useState<QlabForm>({
    ...DEFAULT_QLAB_FORM,
    symbol: symbol ?? "",
  });
  const params = useMemo(() => buildQlabParams(tool, form), [tool, form]);
  const { state, data } = useFunction<QlabPayload>({ code: "QLAB", params, enabled: true });
  const payload = data?.data as QlabPayload | undefined;
  const meta = QLAB_TOOLS.find((t) => t.id === tool);
  // A book walk that exceeds displayed depth still prices the filled part; show it with its named state.
  const computed =
    isComputed(payload?.status) ||
    (tool === "book" && payload?.status === "exceeds_displayed_depth");

  let body: ReactNode;
  if (!payload) {
    body =
      state === "error" ? (
        <Empty
          title="Could not run this tool"
          body="The request failed, so no values are shown. The status above names the state."
        />
      ) : (
        <Empty title="Loading" body="Running the selected tool." />
      );
  } else if (!computed) {
    body = <Unavailable payload={payload} />;
  } else if (tool === "labels") {
    body = <LabelsView payload={payload} />;
  } else if (tool === "factor") {
    body = <FactorView payload={payload} />;
  } else if (tool === "topk") {
    body = <TopkView payload={payload} />;
  } else if (tool === "cfa") {
    body = <StatsView payload={payload} />;
  } else if (tool === "book") {
    body = <BookView payload={payload} />;
  } else if (tool === "signals") {
    body = <SignalsView payload={payload} />;
  } else {
    body = <QuotesView payload={payload} />;
  }

  return (
    <Pane>
      <PaneHeader
        code="QLAB"
        title="Quant lab"
        subtitle={meta?.note}
        trailing={
          <FunctionControlGroup>
            <Segmented
              ariaLabel="Quant tool"
              options={QLAB_TOOLS.map((t) => ({ id: t.id, label: t.label }))}
              value={tool}
              onChange={(v) => setTool(v)}
            />
            <LoadStatePill state={state} status={payload?.status} />
          </FunctionControlGroup>
        }
      />
      <PaneBody>
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <ToolForm tool={tool} form={form} setForm={setForm} />
          {body}
        </div>
      </PaneBody>
      <PaneFooter>
        <StatusSection label="source" value={payload?.source ?? "—"} />
        <StatusDivider />
        <StatusSection label="as of" value={payload?.as_of ?? "—"} />
        <StatusDivider />
        <Pill tone="muted" variant="soft" withDot={false}>
          {statusText(payload?.status)}
        </Pill>
      </PaneFooter>
    </Pane>
  );
}
