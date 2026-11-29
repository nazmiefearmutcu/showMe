/**
 * StrategyBacktestPanel — runs a saved strategy over REAL bars and shows the
 * results view. Used inside the STRA editor below the preview.
 *
 * The run is explicit (a button), never automatic, so nothing pops up while the
 * user is still editing. It needs a saved strategy (no unsaved edits) and
 * names the provider and reason when no bars can be loaded.
 */
import { useState } from "react";
import { sidecarFetch } from "@/lib/sidecar";
import { BacktestResults } from "./BacktestResults";
import { normalizeReport, type BacktestReport } from "./report-model";

const INTERVALS = ["1h", "4h", "1d", "1w"] as const;

export interface StrategyBacktestPanelProps {
  strategyId: string | undefined;
  /** True while the draft has unsaved edits: the run waits for a save. */
  dirty: boolean;
}

type RunState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "done"; report: BacktestReport };

export function StrategyBacktestPanel({ strategyId, dirty }: StrategyBacktestPanelProps) {
  const [symbol, setSymbol] = useState("AAPL");
  const [barInterval, setBarInterval] = useState<(typeof INTERVALS)[number]>("1d");
  const [run, setRun] = useState<RunState>({ status: "idle" });

  const blockedReason = !strategyId
    ? "Save the strategy before running a backtest."
    : dirty
      ? "Save the strategy first: the backtest runs the saved rules."
      : null;

  async function onRun() {
    if (!strategyId || blockedReason || run.status === "loading") return;
    setRun({ status: "loading" });
    const query = new URLSearchParams({
      symbol: symbol.trim(),
      interval: barInterval,
      limit: "500",
    }).toString();
    try {
      const raw = await sidecarFetch<unknown>(
        `/api/strategies/${encodeURIComponent(strategyId)}/backtest?${query}`,
        { method: "POST" },
      );
      setRun({ status: "done", report: normalizeReport(raw) });
    } catch (e) {
      setRun({ status: "error", message: e instanceof Error ? e.message : String(e) });
    }
  }

  return (
    <section
      data-testid="stra-backtest-panel"
      className="stra-backtest"
      aria-label="Backtest on real bars"
    >
      <div className="stra-backtest__controls">
        <label className="stra-backtest__field">
          <span>Symbol</span>
          <input
            type="text"
            value={symbol}
            maxLength={32}
            onChange={(e) => setSymbol(e.target.value)}
            data-testid="stra-backtest-symbol"
          />
        </label>
        <label className="stra-backtest__field">
          <span>Interval</span>
          <select
            value={barInterval}
            onChange={(e) => setBarInterval(e.target.value as (typeof INTERVALS)[number])}
            data-testid="stra-backtest-interval"
          >
            {INTERVALS.map((iv) => (
              <option key={iv} value={iv}>
                {iv}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="btn btn--primary"
          data-testid="stra-backtest-run"
          disabled={
            blockedReason !== null || symbol.trim() === "" || run.status === "loading"
          }
          aria-busy={run.status === "loading" || undefined}
          title={blockedReason ?? undefined}
          onClick={() => void onRun()}
        >
          {run.status === "loading" ? "Running…" : "Run backtest on real bars"}
        </button>
        {blockedReason ? <span className="u-text-mute">{blockedReason}</span> : null}
      </div>
      {run.status === "error" ? (
        <p role="alert" className="u-text-secondary" data-testid="stra-backtest-error">
          The backtest could not run: {run.message}
        </p>
      ) : null}
      {run.status === "done" ? (
        <BacktestResults report={run.report} stem={`strategy-${strategyId ?? "draft"}`} />
      ) : null}
    </section>
  );
}
