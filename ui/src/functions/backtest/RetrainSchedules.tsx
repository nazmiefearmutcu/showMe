/**
 * RetrainSchedules — rolling walk-forward re-fit schedules for the BTFW pane.
 *
 * A schedule re-runs the walk-forward backtest on a daily, weekly or monthly
 * cadence. Runs happen while the app is open: this component checks the
 * schedule list every minute and runs any schedule whose time has passed. Each
 * stored run keeps its per-window out-of-sample results, which chart here as a
 * Sharpe history. The schedule list is read on mount and then every minute; the
 * history of one schedule is read only when that schedule is selected.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { TimeSeriesChart, type TsSeries } from "@/viz";
import { Empty } from "@/design-system";
import { sidecarFetch } from "@/lib/sidecar";
import { EM_DASH } from "./report-model";

export interface WindowRow {
  window: number;
  test_start?: string;
  test_end?: string;
  sharpe: number | null;
  oos_return?: number | null;
  measured: boolean;
}

interface RunSummary {
  oos_sharpe: number | null;
  oos_total_return: number | null;
  oos_max_drawdown: number | null;
  sample_sufficient: boolean | null;
  window_count: number;
  measured_windows: number;
  as_of: string | null;
  source: string;
}

export interface ScheduleRun {
  run_id: string;
  ran_at: string;
  status: string;
  reason: string | null;
  summary: RunSummary | null;
  windows: WindowRow[];
  drift: { status?: string; drift_count?: number | null; reason?: string | null };
}

export interface ScheduleSummary {
  id: string;
  symbol: string;
  strategy_id: string;
  window_length: string;
  walk_steps: number;
  train_pct: number;
  walk_mode: string;
  commission_bps: number;
  interval: string;
  benchmark: string;
  cadence: string;
  enabled: boolean;
  created_at: string;
  next_run_at: string | null;
  last_run_at: string | null;
  run_count: number;
  due: boolean;
}

interface ListResponse {
  schedules: ScheduleSummary[];
  cadences: { id: string; every_days: number }[];
  window_lengths: string[];
  as_of: string;
  source: string;
}

interface PreviewFold {
  window: number;
  train_bars: number;
  test_bars: number;
}

interface PreviewResponse {
  status: string;
  reason?: string;
  folds: PreviewFold[];
  estimated?: boolean;
  estimate_note?: string;
}

export interface RetrainScheduleDefaults {
  symbol: string;
  strategy: string;
  windowLength: string;
  walkSteps: number;
  trainPct: number;
  walkMode: string;
  commissionBps: number;
}

const LIST_REFRESH_MS = 60_000;
const WINDOW_OPTIONS = ["30d", "90d", "180d", "1Y", "2Y", "3Y"];
const CADENCE_OPTIONS = ["daily", "weekly", "monthly"];

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : "The schedule request failed.";
}

function when(iso: string | null | undefined): string {
  if (!iso) return EM_DASH;
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? EM_DASH
    : d.toISOString().slice(0, 16).replace("T", " ");
}

export function RetrainSchedules({ defaults }: { defaults: RetrainScheduleDefaults }) {
  const [schedules, setSchedules] = useState<ScheduleSummary[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [runs, setRuns] = useState<ScheduleRun[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const runningDue = useRef(false);

  const [symbol, setSymbol] = useState(defaults.symbol);
  const [cadence, setCadence] = useState("weekly");
  const [windowLength, setWindowLength] = useState(
    WINDOW_OPTIONS.includes(defaults.windowLength) ? defaults.windowLength : "3Y",
  );
  const [walkSteps, setWalkSteps] = useState(String(defaults.walkSteps));
  const [trainPct, setTrainPct] = useState(String(defaults.trainPct));
  const [walkMode, setWalkMode] = useState(
    defaults.walkMode === "rolling" ? "rolling" : "anchored",
  );
  const [preview, setPreview] = useState<PreviewResponse | null>(null);

  const loadList = useCallback(async (): Promise<ScheduleSummary[] | null> => {
    try {
      const res = await sidecarFetch<ListResponse>("/api/btfw/schedules");
      setSchedules(res.schedules ?? []);
      setListError(null);
      return res.schedules;
    } catch (err) {
      setListError(errorText(err));
      return null;
    }
  }, []);

  useEffect(() => {
    void loadList();
    const timer = window.setInterval(async () => {
      const rows = await loadList();
      if (rows && rows.some((r) => r.due) && !runningDue.current) {
        runningDue.current = true;
        try {
          await sidecarFetch("/api/btfw/schedules/run-due", { method: "POST" });
          await loadList();
        } catch (err) {
          setListError(errorText(err));
        } finally {
          runningDue.current = false;
        }
      }
    }, LIST_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [loadList]);

  useEffect(() => {
    if (!selectedId) {
      setRuns([]);
      return;
    }
    let cancelled = false;
    sidecarFetch<{ runs: ScheduleRun[] }>(
      `/api/btfw/schedules/${selectedId}/history?limit=40`,
    )
      .then((res) => {
        if (!cancelled) setRuns([...res.runs].reverse());
      })
      .catch((err) => {
        if (!cancelled) setActionError(errorText(err));
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, schedules]);

  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams({
      window_length: windowLength,
      walk_steps: walkSteps || "5",
      train_pct: trainPct || "0.7",
      walk_mode: walkMode,
      interval: "1d",
    });
    sidecarFetch<PreviewResponse>(`/api/btfw/windows/preview?${params.toString()}`)
      .then((res) => {
        if (!cancelled) setPreview(res);
      })
      .catch(() => {
        if (!cancelled) setPreview(null);
      });
    return () => {
      cancelled = true;
    };
  }, [windowLength, walkSteps, trainPct, walkMode]);

  async function createSchedule() {
    setBusy("create");
    setActionError(null);
    try {
      const body = {
        symbol: symbol.trim().toUpperCase(),
        strategy_id: defaults.strategy,
        cadence,
        window_length: windowLength,
        walk_steps: Number(walkSteps),
        train_pct: Number(trainPct),
        walk_mode: walkMode,
        commission_bps: defaults.commissionBps,
      };
      const res = await sidecarFetch<{ schedule: ScheduleSummary }>("/api/btfw/schedules", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      await loadList();
      setSelectedId(res.schedule.id);
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  async function runNow(id: string) {
    setBusy(`run:${id}`);
    setActionError(null);
    try {
      await sidecarFetch(`/api/btfw/schedules/${id}/run`, { method: "POST" });
      await loadList();
      setSelectedId(id);
      const hist = await sidecarFetch<{ runs: ScheduleRun[] }>(
        `/api/btfw/schedules/${id}/history?limit=40`,
      );
      setRuns([...hist.runs].reverse());
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  async function removeSchedule(id: string) {
    setBusy(`delete:${id}`);
    setActionError(null);
    try {
      await sidecarFetch(`/api/btfw/schedules/${id}`, { method: "DELETE" });
      if (selectedId === id) setSelectedId(null);
      await loadList();
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  const selected = schedules?.find((s) => s.id === selectedId) ?? null;
  const sharpeHistory: TsSeries[] = [
    {
      id: "oos-sharpe",
      label: "OOS Sharpe per run",
      points: runs.map((r) => ({
        t: Date.parse(r.ran_at),
        v: r.summary?.oos_sharpe ?? null,
      })),
    },
  ];
  const windowIndexes = Array.from(
    new Set(runs.flatMap((r) => r.windows.map((w) => w.window))),
  ).sort((a, b) => a - b);
  const windowHistory: TsSeries[] = windowIndexes.map((k) => ({
    id: `w${k}`,
    label: `W${k}`,
    points: runs.map((r) => ({
      t: Date.parse(r.ran_at),
      v: r.windows.find((w) => w.window === k)?.sharpe ?? null,
    })),
  }));

  return (
    <div className="u-grid-gap-8">
      <form
        aria-label="New rolling schedule"
        className="u-grid-gap-8"
        onSubmit={(e) => {
          e.preventDefault();
          void createSchedule();
        }}
        style={{
          gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
          alignItems: "end",
        }}
      >
        <label className="u-grid-gap-4">
          <span>Symbol</span>
          <input
            value={symbol}
            onChange={(e) => setSymbol(e.target.value)}
            maxLength={16}
          />
        </label>
        <label className="u-grid-gap-4">
          <span>Cadence</span>
          <select value={cadence} onChange={(e) => setCadence(e.target.value)}>
            {CADENCE_OPTIONS.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label className="u-grid-gap-4">
          <span>History</span>
          <select value={windowLength} onChange={(e) => setWindowLength(e.target.value)}>
            {WINDOW_OPTIONS.map((w) => (
              <option key={w} value={w}>
                {w}
              </option>
            ))}
          </select>
        </label>
        <label className="u-grid-gap-4">
          <span>Walk steps</span>
          <input
            type="number"
            min={2}
            max={200}
            step={1}
            value={walkSteps}
            onChange={(e) => setWalkSteps(e.target.value)}
          />
        </label>
        <label className="u-grid-gap-4">
          <span>Train share</span>
          <input
            type="number"
            min={0.1}
            max={0.95}
            step={0.05}
            value={trainPct}
            onChange={(e) => setTrainPct(e.target.value)}
          />
        </label>
        <label className="u-grid-gap-4">
          <span>Walk mode</span>
          <select value={walkMode} onChange={(e) => setWalkMode(e.target.value)}>
            <option value="anchored">anchored</option>
            <option value="rolling">rolling</option>
          </select>
        </label>
        <button type="submit" disabled={busy === "create" || !symbol.trim()}>
          {busy === "create" ? "Saving" : "Create schedule"}
        </button>
      </form>

      {preview?.status === "ok" ? (
        <div aria-label="Window preview" style={{ fontVariantNumeric: "tabular-nums" }}>
          <div style={{ color: "var(--text-mute)", fontSize: "var(--font-size-xs)" }}>
            Window preview ({preview.estimated ? "estimated bars" : "exact bars"})
          </div>
          {preview.folds.map((f) => (
            <div
              key={f.window}
              style={{ display: "flex", justifyContent: "space-between", gap: 12 }}
            >
              <span>W{f.window}</span>
              <span>
                train {f.train_bars} bars, test {f.test_bars} bars
              </span>
            </div>
          ))}
        </div>
      ) : preview && preview.status !== "ok" ? (
        <div style={{ color: "var(--text-mute)" }}>
          {preview.reason ?? "Window preview unavailable."}
        </div>
      ) : null}

      {actionError ? (
        <div role="alert" style={{ color: "var(--negative)" }}>
          {actionError}
        </div>
      ) : null}

      {listError ? (
        <div role="alert" style={{ color: "var(--negative)" }}>
          Schedules unavailable: {listError}
        </div>
      ) : null}

      {schedules === null && !listError ? (
        <div style={{ color: "var(--text-mute)" }}>Loading schedules</div>
      ) : schedules && schedules.length === 0 ? (
        <Empty
          title="No schedules yet"
          body="Create a rolling schedule to re-fit this strategy on a cadence and keep each window's out-of-sample result."
          icon="⟳"
        />
      ) : schedules ? (
        <div role="table" aria-label="Schedules" className="u-grid-gap-4">
          {schedules.map((s) => (
            <div
              key={s.id}
              role="row"
              aria-selected={s.id === selectedId}
              style={{
                display: "grid",
                gridTemplateColumns: "1fr auto",
                gap: 8,
                padding: "6px 8px",
                border: "1px solid var(--border-subtle)",
                borderRadius: 4,
                background: s.id === selectedId ? "var(--surface-2)" : "transparent",
              }}
            >
              <button
                type="button"
                onClick={() => setSelectedId(s.id)}
                aria-pressed={s.id === selectedId}
                style={{
                  textAlign: "left",
                  background: "none",
                  border: 0,
                  color: "inherit",
                  cursor: "pointer",
                }}
              >
                <strong>{s.symbol}</strong> · {s.cadence} · {s.window_length} ·{" "}
                {s.walk_steps} windows
                <div style={{ color: "var(--text-mute)", fontSize: "var(--font-size-xs)" }}>
                  {s.run_count} runs · next {when(s.next_run_at)}
                  {s.due ? " · due" : ""}
                </div>
              </button>
              <div
                className="u-grid-gap-4"
                style={{ display: "flex", gap: 6, alignItems: "center" }}
              >
                <button
                  type="button"
                  onClick={() => void runNow(s.id)}
                  disabled={busy === `run:${s.id}`}
                >
                  {busy === `run:${s.id}` ? "Running" : "Run now"}
                </button>
                <button
                  type="button"
                  onClick={() => void removeSchedule(s.id)}
                  disabled={busy === `delete:${s.id}`}
                  aria-label={`Delete schedule ${s.symbol}`}
                >
                  Delete
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {selected ? (
        <div className="u-grid-gap-8">
          {runs.length === 0 ? (
            <Empty
              title="No runs yet"
              body="Run now, or wait for the next cadence. Each run stores every window's out-of-sample result here."
              icon="∅"
            />
          ) : (
            <>
              <TimeSeriesChart
                testId="btfw-schedule-sharpe"
                series={sharpeHistory}
                height={200}
                title={`${selected.symbol} · OOS Sharpe per run`}
                source="Stored BTFW runs (local schedule store); out-of-sample on each run's stitched curve"
                asOf={runs[runs.length - 1]?.summary?.as_of ?? null}
                hidePresets
                hideValueModes
                exportName={`btfw-schedule-${selected.symbol}-sharpe`}
              />
              {windowHistory.length > 0 ? (
                <TimeSeriesChart
                  testId="btfw-window-history"
                  series={windowHistory}
                  height={200}
                  title={`${selected.symbol} · OOS Sharpe per window over runs`}
                  source="Stored BTFW runs; each window measured on its own out-of-sample slice"
                  asOf={runs[runs.length - 1]?.summary?.as_of ?? null}
                  hidePresets
                  hideValueModes
                  exportName={`btfw-schedule-${selected.symbol}-windows`}
                />
              ) : null}
              <ol aria-label="Run history" style={{ margin: 0, paddingLeft: 18 }}>
                {runs.slice(-10).reverse().map((r) => (
                  <li key={r.run_id} style={{ fontVariantNumeric: "tabular-nums" }}>
                    {when(r.ran_at)} · {r.status}
                    {r.summary?.oos_sharpe != null
                      ? ` · Sharpe ${r.summary.oos_sharpe.toFixed(2)}`
                      : ""}
                    {r.reason && r.status !== "ok" ? ` · ${r.reason}` : ""}
                  </li>
                ))}
              </ol>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
