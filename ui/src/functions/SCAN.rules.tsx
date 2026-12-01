/**
 * SCAN rule panel: a rule scan over a universe, built with the STRA condition
 * builder (`RulesEditor` from STRA.tsx), the STRA indicator set, and a universe
 * from the scanner catalogue.
 *
 * Results show, per symbol, the rule text that matched, the last value of each
 * indicator, the bar time the decision refers to and the bar source. Symbols the
 * providers could not load are listed by name, never counted as "no match".
 * "Save as watch" writes the matched symbols to the watchlist and saves the scan
 * as a background watch on the backend. The backend re-runs each watch on its own
 * interval while showMe runs and logs only the symbols that newly match to the
 * ALRT history. Saved watches are listed from the server, not from this browser.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  Card,
  CardBody,
  CardHeader,
  DataGrid,
  type DataGridColumn,
  Empty,
  Pill,
} from "@/design-system";
import type { UniverseSummary } from "@/lib/scanner";
import { addSymbol, isWatched } from "@/lib/watchlist";
import { validateOperand } from "@/lib/validators";
import type { IndicatorRef, Rule } from "@/lib/strategy-store";
import {
  createScanWatch,
  deleteScanWatch,
  fetchScanWatches,
  runScanRules,
  setScanWatchEnabled,
  SCAN_RULE_INTERVALS,
  type ScanRuleMatch,
  type ScanRulesRequest,
  type ScanRulesResult,
  type ScanWatch,
  type ScanWatchList,
} from "@/lib/scanner-rules";
import { normalizeSymbol } from "@/lib/market-data";
import { RulesEditor } from "./STRA";

const PRICE_OPERANDS = ["close", "open", "high", "low", "volume"];
const INDICATOR_IDS = [
  "rsi",
  "ema",
  "sma",
  "macd",
  "atr",
  "adx",
  "cci",
  "bollinger_upper",
  "bollinger_lower",
] as const;
/** Indicators that take no period. */
const NO_PERIOD = new Set<string>(["macd"]);
const MAX_SYMBOLS = 40;
/** How often a saved scan watch re-runs. The backend clamps it to its own range. */
const DEFAULT_WATCH_MINUTES = 60;
const ALIAS_RE = /^[A-Za-z0-9_]{1,64}$/;

/** Editable indicator row. `period` stays text so a half-typed value is visible. */
interface IndicatorDraft {
  alias: string;
  id: string;
  period: string;
}

const DEFAULT_INDICATORS: IndicatorDraft[] = [{ alias: "rsi14", id: "rsi", period: "14" }];
const DEFAULT_RULES: Rule[] = [
  { kind: "crosses_below", left: "rsi14", right: "literal:30" },
];

const panelStyle: CSSProperties = { display: "grid", gap: 12 };
const rowStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "minmax(90px, 130px) minmax(120px, 170px) 80px auto",
  gap: 6,
  alignItems: "center",
};
const numericStyle: CSSProperties = {
  fontVariantNumeric: "tabular-nums",
  textAlign: "right",
};
const labelStyle: CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontSize: "var(--font-size-2xs)",
  letterSpacing: "var(--tracking-label)",
  textTransform: "uppercase",
  color: "var(--text-mute)",
};

/** Turns the draft form into the request body, or names what is wrong. */
export function buildScanRulesRequest(input: {
  universe: string;
  customSymbols: string;
  interval: string;
  indicators: IndicatorDraft[];
  rules: Rule[];
  logic: "all" | "any";
}): { ok: true; body: ScanRulesRequest } | { ok: false; reason: string } {
  const aliases = input.indicators.map((i) => i.alias.trim());
  if (input.indicators.length === 0)
    return { ok: false, reason: "Add at least one indicator." };
  if (input.rules.length === 0) return { ok: false, reason: "Add at least one rule." };
  if (aliases.some((a) => !ALIAS_RE.test(a))) {
    return {
      ok: false,
      reason: "Indicator names use letters, digits and underscores only.",
    };
  }
  if (new Set(aliases).size !== aliases.length) {
    return { ok: false, reason: "Each indicator needs a unique name." };
  }
  const operands = [...PRICE_OPERANDS, ...aliases];
  for (const r of input.rules) {
    if (!operands.includes(r.left))
      return { ok: false, reason: `Rule left side "${r.left}" is not defined.` };
    const err = validateOperand(r.right, operands);
    if (err)
      return { ok: false, reason: `Rule right side "${r.right}" is not valid: ${err}` };
  }
  const indicators: IndicatorRef[] = input.indicators.map((i) => {
    const params: Record<string, number> = {};
    const period = Number(i.period);
    if (!NO_PERIOD.has(i.id) && i.period.trim() !== "" && Number.isFinite(period)) {
      params.period = Math.trunc(period);
    }
    return { alias: i.alias.trim(), id: i.id, params };
  });
  const symbols = input.customSymbols
    .split(/[\s,;]+/)
    .map((s) => normalizeSymbol(s))
    .filter((s) => s.length > 0);
  const unique = [...new Set(symbols)];
  if (unique.length > MAX_SYMBOLS) {
    return {
      ok: false,
      reason: `${unique.length} symbols listed; the rule scan takes at most ${MAX_SYMBOLS}.`,
    };
  }
  const body: ScanRulesRequest = {
    interval: input.interval,
    indicators,
    rules: input.rules,
    logic: input.logic,
  };
  if (unique.length > 0) body.symbols = unique;
  else body.universe = input.universe;
  return { ok: true, body };
}

function formatValue(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return Math.abs(v) >= 1000 ? v.toFixed(0) : v.toFixed(2);
}

function describeSaved(s: ScanWatch): string {
  return `${s.universe || "custom"} · ${s.rules.length} rule${s.rules.length === 1 ? "" : "s"} · ${s.logic}`;
}

/** Local time of a stored UTC instant, or a dash when the watch has not run yet. */
function whenText(iso: string | null): string {
  if (!iso) return "not yet";
  const t = new Date(iso);
  return Number.isNaN(t.getTime()) ? "not yet" : t.toLocaleString();
}

/**
 * Line under the saved-watch list: whether the background evaluator runs them,
 * and the honest reason when it does not.
 */
function watchEvaluatorNote(list: ScanWatchList | null): string {
  if (!list) return "Reading the saved watches.";
  if (list.evaluator_running) {
    return "The backend re-runs each watch on its own interval while showMe runs, and logs new matches to the ALRT history.";
  }
  return "The background evaluator is not running, so saved watches will not re-run until it starts. They stay saved.";
}

export function ScanRulePanel({ universes }: { universes: UniverseSummary[] }) {
  const [universe, setUniverse] = useState("EQUITY:US:LARGE");
  const [customSymbols, setCustomSymbols] = useState("");
  const [barInterval, setBarInterval] = useState<string>(SCAN_RULE_INTERVALS[0]);
  const [indicators, setIndicators] = useState<IndicatorDraft[]>(DEFAULT_INDICATORS);
  const [rules, setRules] = useState<Rule[]>(DEFAULT_RULES);
  const [logic, setLogic] = useState<"all" | "any">("all");
  const [status, setStatus] = useState<"idle" | "running" | "done" | "error">("idle");
  const [result, setResult] = useState<ScanRulesResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [watchNote, setWatchNote] = useState<string | null>(null);
  const [scanName, setScanName] = useState("");
  const [watchList, setWatchList] = useState<ScanWatchList | null>(null);
  const [watchLoadError, setWatchLoadError] = useState<string | null>(null);
  const saved: ScanWatch[] = watchList?.rows ?? [];
  const [watching, setWatching] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const reloadWatches = useCallback(async (signal?: AbortSignal) => {
    try {
      const list = await fetchScanWatches(signal);
      setWatchList(list);
      setWatchLoadError(null);
    } catch (err) {
      if (signal?.aborted) return;
      setWatchLoadError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    const ac = new AbortController();
    void reloadWatches(ac.signal);
    return () => ac.abort();
  }, [reloadWatches]);

  const operandOptions = useMemo(
    () => [...PRICE_OPERANDS, ...indicators.map((i) => i.alias.trim()).filter(Boolean)],
    [indicators],
  );
  const aliasColumns = useMemo(
    () => indicators.map((i) => i.alias.trim()).filter(Boolean),
    [indicators],
  );

  const run = async () => {
    const built = buildScanRulesRequest({
      universe,
      customSymbols,
      interval: barInterval,
      indicators,
      rules,
      logic,
    });
    if (!built.ok) {
      setError(built.reason);
      setStatus("error");
      return;
    }
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setStatus("running");
    setError(null);
    setResult(null);
    setWatchNote(null);
    try {
      const out = await runScanRules(built.body, ac.signal);
      if (abortRef.current !== ac) return;
      setResult(out);
      setStatus("done");
    } catch (err) {
      if (abortRef.current !== ac) return;
      if (ac.signal.aborted) return;
      setError(err instanceof Error ? err.message : String(err));
      setStatus("error");
    }
  };

  const stop = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setStatus("idle");
    setWatchNote("Scan stopped. No results are shown for a stopped run.");
  };

  const saveAsWatch = async () => {
    if (!result || result.matches.length === 0) return;
    setWatching(true);
    let added = 0;
    let already = 0;
    let failed = 0;
    try {
      for (const m of result.matches) {
        if (isWatched(m.symbol)) {
          already += 1;
          continue;
        }
        try {
          await addSymbol(m.symbol);
          added += 1;
        } catch {
          failed += 1;
        }
      }
      const built = buildScanRulesRequest({
        universe,
        customSymbols,
        interval: barInterval,
        indicators,
        rules,
        logic,
      });
      const label =
        scanName.trim() || `${universe} · ${rules.map((r) => r.left).join(", ")}`;
      const watchLine =
        `Watchlist: ${added} added, ${already} already watched${failed ? `, ${failed} failed` : ""}.`;
      if (!built.ok) {
        setWatchNote(`${watchLine} Watch not saved: ${built.reason}`);
        return;
      }
      try {
        await createScanWatch({
          name: label,
          ...(built.body.universe
            ? { universe: built.body.universe }
            : { symbols: built.body.symbols ?? [] }),
          interval: barInterval,
          indicators: built.body.indicators,
          rules,
          logic,
          interval_minutes: DEFAULT_WATCH_MINUTES,
        });
        await reloadWatches();
        setWatchNote(
          `${watchLine} Saved as a background watch, re-run every ${DEFAULT_WATCH_MINUTES} min while showMe runs.`,
        );
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        setWatchNote(`${watchLine} Watch not saved: ${reason}`);
      }
    } finally {
      setWatching(false);
    }
  };

  const toggleWatch = async (s: ScanWatch) => {
    try {
      await setScanWatchEnabled(s.id, !s.enabled);
      await reloadWatches();
    } catch (err) {
      setWatchLoadError(err instanceof Error ? err.message : String(err));
    }
  };

  const removeWatch = async (s: ScanWatch) => {
    try {
      await deleteScanWatch(s.id);
      await reloadWatches();
    } catch (err) {
      setWatchLoadError(err instanceof Error ? err.message : String(err));
    }
  };

  const loadSavedIntoForm = (s: ScanWatch) => {
    setUniverse(s.universe || "EQUITY:US:LARGE");
    setCustomSymbols(s.symbols.join(", "));
    setBarInterval(s.interval);
    setIndicators(
      s.indicators.map((i) => ({
        alias: i.alias,
        id: i.id,
        period:
          i.params && typeof i.params.period === "number" ? String(i.params.period) : "",
      })),
    );
    setRules(s.rules);
    setLogic(s.logic);
    setScanName(s.name);
  };

  const columns = useMemo<DataGridColumn<ScanRuleMatch>[]>(
    () => [
      { key: "symbol", header: "Symbol", width: 90, render: (r) => r.symbol },
      {
        key: "matched",
        header: "Matched condition",
        render: (r) => r.matched_rules.join(" · "),
      },
      ...aliasColumns.map((alias) => ({
        key: `v_${alias}`,
        header: alias,
        width: 90,
        numeric: true,
        render: (r: ScanRuleMatch) => (
          <span style={numericStyle}>{formatValue(r.values[alias])}</span>
        ),
      })),
      {
        key: "as_of",
        header: "Bar",
        width: 100,
        render: (r) => r.as_of.slice(0, 10),
      },
      { key: "source", header: "Source", width: 90, render: (r) => r.source },
    ],
    [aliasColumns],
  );

  const updateIndicator = (idx: number, patch: Partial<IndicatorDraft>) =>
    setIndicators((list) => list.map((row, i) => (i === idx ? { ...row, ...patch } : row)));

  return (
    <div style={panelStyle} data-testid="scan-rule-panel">
      <Card>
        <CardHeader
          trailing={
            <Pill tone="muted" variant="soft" withDot={false}>
              {barInterval}
            </Pill>
          }
        >
          Rule scan
        </CardHeader>
        <CardBody>
          <div style={panelStyle}>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "minmax(160px, 1fr) 120px",
                gap: 8,
              }}
            >
              <label style={{ display: "grid", gap: 4 }}>
                <span style={labelStyle}>Universe</span>
                <select
                  aria-label="Scan universe"
                  value={universe}
                  onChange={(e) => setUniverse(e.target.value)}
                  disabled={customSymbols.trim() !== ""}
                >
                  {!universes.some((u) => u.key === universe) && (
                    <option value={universe}>{universe}</option>
                  )}
                  {universes.map((u) => (
                    <option key={u.key} value={u.key}>
                      {u.key} · {u.size}
                    </option>
                  ))}
                </select>
              </label>
              <label style={{ display: "grid", gap: 4 }}>
                <span style={labelStyle}>Bars</span>
                <select
                  aria-label="Scan bar interval"
                  value={barInterval}
                  onChange={(e) => setBarInterval(e.target.value)}
                >
                  {SCAN_RULE_INTERVALS.map((iv) => (
                    <option key={iv} value={iv}>
                      {iv}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <label style={{ display: "grid", gap: 4 }}>
              <span style={labelStyle}>Symbols (optional, replaces the universe)</span>
              <input
                aria-label="Custom symbols"
                value={customSymbols}
                onChange={(e) => setCustomSymbols(e.target.value)}
                placeholder="AAPL, MSFT, BTCUSDT"
                spellCheck={false}
              />
            </label>

            <div>
              <span style={labelStyle}>Indicators</span>
              <div style={{ display: "grid", gap: 6, marginTop: 6 }}>
                {indicators.map((ind, idx) => (
                  <div key={idx} style={rowStyle}>
                    <input
                      aria-label={`Indicator ${idx} name`}
                      value={ind.alias}
                      onChange={(e) => updateIndicator(idx, { alias: e.target.value })}
                    />
                    <select
                      aria-label={`Indicator ${idx} type`}
                      value={ind.id}
                      onChange={(e) => updateIndicator(idx, { id: e.target.value })}
                    >
                      {INDICATOR_IDS.map((id) => (
                        <option key={id} value={id}>
                          {id}
                        </option>
                      ))}
                    </select>
                    <input
                      aria-label={`Indicator ${idx} period`}
                      inputMode="numeric"
                      value={NO_PERIOD.has(ind.id) ? "" : ind.period}
                      disabled={NO_PERIOD.has(ind.id)}
                      placeholder="period"
                      onChange={(e) => updateIndicator(idx, { period: e.target.value })}
                      style={numericStyle}
                    />
                    <button
                      type="button"
                      className="btn btn--ghost"
                      aria-label={`Remove indicator ${idx}`}
                      onClick={() =>
                        setIndicators((list) => list.filter((_, i) => i !== idx))
                      }
                      disabled={indicators.length <= 1}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
              <button
                type="button"
                className="btn btn--ghost u-btn-mini"
                style={{ marginTop: 6 }}
                onClick={() =>
                  setIndicators((list) => [
                    ...list,
                    { alias: `ind${list.length + 1}`, id: "ema", period: "20" },
                  ])
                }
              >
                + Add indicator
              </button>
            </div>

            <div>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 8,
                }}
              >
                <span style={labelStyle}>Conditions</span>
                <label style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
                  <span style={labelStyle}>Match</span>
                  <select
                    aria-label="Scan rule logic"
                    value={logic}
                    onChange={(e) => setLogic(e.target.value as "all" | "any")}
                  >
                    <option value="all">all rules</option>
                    <option value="any">any rule</option>
                  </select>
                </label>
              </div>
              <div style={{ marginTop: 6 }}>
                <RulesEditor
                  rules={rules}
                  onChange={setRules}
                  operandOptions={operandOptions}
                  testIdPrefix="scan"
                />
              </div>
            </div>

            <div
              style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}
            >
              {status === "running" ? (
                <button
                  type="button"
                  className="btn"
                  onClick={stop}
                  aria-label="Stop rule scan"
                >
                  Stop
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn--accent"
                  onClick={() => void run()}
                  aria-label="Run rule scan"
                >
                  Run rule scan
                </button>
              )}
              <Pill
                tone={
                  status === "running" ? "warn" : status === "done" ? "positive" : "muted"
                }
                variant="soft"
                withDot
              >
                {status === "running"
                  ? "Scanning"
                  : status === "done"
                    ? "Done"
                    : status === "error"
                      ? "Error"
                      : "Idle"}
              </Pill>
            </div>
            {error && (
              <p
                role="alert"
                className="u-text-negative"
                style={{ margin: 0, fontSize: 12 }}
              >
                {error}
              </p>
            )}
            {watchNote && !result && (
              <p role="status" style={{ margin: 0, fontSize: 12 }}>
                {watchNote}
              </p>
            )}
          </div>
        </CardBody>
      </Card>

      {result && (
        <Card>
          <CardHeader
            trailing={
              <Pill
                tone={result.status === "ok" ? "positive" : "warn"}
                variant="soft"
                withDot
              >
                {result.matched} matched · {result.scanned}/{result.requested} loaded
              </Pill>
            }
          >
            Matches
          </CardHeader>
          <CardBody>
            {result.unreached && result.unreached.length > 0 && (
              <p role="status" style={{ margin: "0 0 8px", fontSize: 12, color: "var(--text-mute)" }}>
                {result.unreached.length} of {result.requested} symbols were not reached inside this
                run&apos;s time budget. They are not counted as no match. Save the scan as a watch to
                cover the full roster across passes.
              </p>
            )}
            <div style={panelStyle}>
              {result.matches.length === 0 ? (
                <Empty
                  title="No symbol matched these conditions"
                  body={
                    result.scanned === 0
                      ? "No bars could be loaded for any symbol, so nothing was evaluated."
                      : "Every loaded symbol was checked on its last bar and none met the conditions."
                  }
                />
              ) : (
                <DataGrid
                  columns={columns}
                  rows={result.matches}
                  rowKey={(r) => r.symbol}
                  density="compact"
                  persistKey="scan-rules-results"
                  pageSize={50}
                />
              )}
              {result.failures.length > 0 && (
                <details>
                  <summary style={{ cursor: "pointer", fontSize: 12 }}>
                    {result.failures.length} symbol{result.failures.length === 1 ? "" : "s"}{" "}
                    could not be loaded
                  </summary>
                  <ul style={{ margin: "6px 0 0", paddingLeft: 18, fontSize: 12 }}>
                    {result.failures.map((f) => (
                      <li key={f.symbol}>
                        <strong>{f.symbol}</strong>: {f.reason}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              <p
                style={{ margin: 0, fontSize: 11, color: "var(--text-mute)" }}
                data-testid="scan-rules-provenance"
              >
                Source: {result.sources.length > 0 ? result.sources.join(", ") : "none"} ·
                run at {result.as_of.replace("T", " ").slice(0, 16)} UTC · each row shows its own bar date ·{" "}
                {result.source_note}
              </p>
              <div
                style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}
              >
                <input
                  aria-label="Saved scan name"
                  placeholder="Name this scan (optional)"
                  value={scanName}
                  onChange={(e) => setScanName(e.target.value)}
                  style={{ minWidth: 200 }}
                />
                <button
                  type="button"
                  className="btn btn--accent"
                  onClick={() => void saveAsWatch()}
                  disabled={result.matches.length === 0 || watching}
                  aria-label="Save as watch"
                >
                  Save as watch
                </button>
              </div>
              {watchNote && (
                <p role="status" style={{ margin: 0, fontSize: 12 }}>
                  {watchNote}
                </p>
              )}
            </div>
          </CardBody>
        </Card>
      )}

      <Card>
        <CardHeader
          trailing={
            <Pill tone="muted" variant="soft" withDot={false}>
              {saved.length} saved
            </Pill>
          }
        >
          Saved scans
        </CardHeader>
        <CardBody>
          {watchLoadError && (
            <p role="alert" style={{ margin: "0 0 8px", fontSize: 12, color: "var(--negative)" }}>
              Could not read saved watches: {watchLoadError}
            </p>
          )}
          <p style={{ margin: "0 0 8px", fontSize: 12, color: "var(--text-mute)" }}>
            {watchEvaluatorNote(watchList)}
          </p>
          {saved.length === 0 ? (
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-mute)" }}>
              Scans saved with "Save as watch" appear here. They are stored by the backend.
            </p>
          ) : (
            <ul
              style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 6 }}
            >
              {saved.map((s) => (
                <li
                  key={s.id}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    gap: 8,
                    alignItems: "center",
                    flexWrap: "wrap",
                  }}
                >
                  <span>
                    <strong>{s.name}</strong>
                    <span
                      style={{ color: "var(--text-mute)", fontSize: 12, marginLeft: 8 }}
                    >
                      {describeSaved(s)} · every {s.interval_minutes} min · next run{" "}
                      {s.enabled ? whenText(s.next_run_at) : "paused"} · last run{" "}
                      {whenText(s.last_run_at)} · {s.matched.length} matched
                      {s.baseline_done === false && s.symbols.length > 0
                        ? ` · baseline ${(s.covered ?? []).length} of ${s.symbols.length} symbols (no alerts until complete)`
                        : ""}
                      {s.last_coverage && s.last_coverage.reached < s.last_coverage.requested
                        ? ` · last pass reached ${s.last_coverage.reached} of ${s.last_coverage.requested}; resumes next pass`
                        : ""}
                      {s.last_error ? ` · last run failed: ${s.last_error}` : ""}
                    </span>
                  </span>
                  <span style={{ display: "inline-flex", gap: 6 }}>
                    <button
                      type="button"
                      className="btn btn--ghost u-btn-mini"
                      onClick={() => loadSavedIntoForm(s)}
                    >
                      Load
                    </button>
                    <button
                      type="button"
                      className="btn btn--ghost u-btn-mini"
                      aria-label={`${s.enabled ? "Pause" : "Resume"} saved scan ${s.name}`}
                      onClick={() => void toggleWatch(s)}
                    >
                      {s.enabled ? "Pause" : "Resume"}
                    </button>
                    <button
                      type="button"
                      className="btn btn--ghost u-btn-mini"
                      aria-label={`Delete saved scan ${s.name}`}
                      onClick={() => void removeWatch(s)}
                    >
                      Delete
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </CardBody>
      </Card>
    </div>
  );
}
