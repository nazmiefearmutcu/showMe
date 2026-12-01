import { type ReactNode, useEffect, useMemo, useState } from "react";
import {
  DataGrid,
  type DataGridColumn,
  buildGridCsv,
  downloadGridCsv,
  gridCsvFilename,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  Skeleton,
  StatCard,
  Tabs,
  type GridCsvColumn,
} from "@/design-system";
import { TimeSeriesChart } from "@/viz";
import { useDebouncedValue } from "@/lib/useDebouncedValue";
import { useFunction } from "@/lib/useFunction";
import { MAX_BACKTEST_HANDOFF_SYMBOLS, useBacktestHandoffStore } from "@/lib/backtest-handoff";
import { navigate } from "@/lib/router";
import { BtfwBatchPanel } from "./BTFW.batch-panel";
import { BacktestResults } from "./backtest/BacktestResults";
import { RetrainPanel, retrainPropsFromBtfw } from "./backtest/RetrainPanel";
import { normalizeReport } from "./backtest/report-model";
import {
  formatCompactNumber,
  formatMissing,
  formatNumber,
  formatNumberFixed,
  formatPercent,
  formatPrice,
} from "@/lib/format";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentOption, usePersistentString } from "./function-control-state";
import {
  overviewSeries,
  rollingSeries,
  underwaterSeries,
  ZERO_LINE,
  type PnavDrawdown,
  type PnavPeriod,
  type PnavPoint,
  formatPnavAmount,
  type PnavReport,
} from "./pnav-model";
import type { FunctionPaneProps } from "./registry-types";
import { StrsPriceBasis } from "./strs-basis";
import { PcaScreePanel } from "./PcaScree";
import { VarGridPanel } from "./VarGrid";
import { MlsigCandidatesPanel } from "./MlsigCandidates";
import {
  DEFAULT_MLSIG_MODEL_OPTIONS,
  MlsigModelControls,
  mlsigModelParams,
  type MlsigModelOptions,
} from "./MlsigModelControls";
import { StressPnlPanel } from "./StressPnl";
import {
  StressExecutedEcho,
  StressShockEditor,
  buildStressShockPayload,
  emptyShockDraft,
  strsCustomParams,
  type StressShockDraft,
} from "./portfolio/StressShockEditor";

type Row = Record<string, unknown>;

/** Pause after the last shock edit before the STRS custom run is requested. */
const SHOCK_APPLY_DELAY_MS = 400;

interface PortfolioPayload {
  status?: string;
  reason?: string;
  // Honesty signals (heterogeneous across the 20 backends — see
  // portfolioDataMode). Any one of these flips the pane out of "live".
  data_mode?: string;
  source_mode?: string;
  return_data_state?: string;
  fallback?: boolean;
  fallback_reason?: string;
  rows?: Row[];
  positions?: Row[];
  comparisons?: Row[];
  orders?: Row[];
  liquidations?: Row[];
  asset_returns?: Row[];
  top_loadings?: Row[];
  loadings?: Row[];
  efficient_frontier?: Row[];
  series?: Row[];
  summary?: Row;
  totals?: Row;
  field_dictionary?: Record<string, string>;
  methodology?: string;
  next_actions?: string[];
  [key: string]: unknown;
}

interface ToolConfig {
  title: string;
  subtitle: string;
  defaultSymbols?: string;
  defaultSymbol?: string;
  usesUniverse?: boolean;
  usesSymbol?: boolean;
  /** Shows a bar-count horizon input that is sent as the backend's label_horizon. */
  usesHorizon?: boolean;
  /** true: the pane will not run until the universe has at least one symbol. */
  requiresUniverse?: boolean;
  /** false: never forward the dock/linked symbol (portfolio-wide tools whose
   *  backend treats a symbol as a filter, e.g. LOTS list). */
  sendsDockSymbol?: boolean;
  supportsLive?: boolean;
  modes?: readonly string[];
}

const PORTFOLIO_TOOLS = [
  "PORT",
  "PVAR",
  "RPAR",
  "PORT_OPT",
  "REBA",
  "STRS",
  "BLAK",
  "PCAS",
  "PFA",
  "PSC",
  "PORT_WHATIF",
  "MARS",
  "TRA",
  "TLH",
  // U1: the six codes that ship in the registry + TOOL_CONFIG but were
  // previously absent from the toolbar, leaving them unreachable from the
  // strip. All 20 portfolio codes are now discoverable here.
  "ACCT",
  "BMTX",
  "BTFW",
  "BTUNE",
  "LOTS",
  "MGN",
  "MLSIG",
] as const;

// ACCT and TRA stay in the toolbar strip but are served by their own panes
// (registry: AcctPane, TotalReturnPane), so they have no config here
// (ACCT#4, TRA#5: the dead entries claimed cash/margin and a LIVE toggle).
const TOOL_CONFIG: Record<string, ToolConfig> = {
  BLAK: {
    title: "Black-Litterman",
    subtitle: "Prior, posterior return, and implied allocation",
    defaultSymbols: "SPY,QQQ,TLT,GLD",
    usesUniverse: true,
    supportsLive: true,
  },
  BMTX: {
    title: "Backtest Matrix",
    subtitle: "Strategy by symbol backtests, in-sample ranking with holdout check",
    usesUniverse: true,
    supportsLive: true,
  },
  BTFW: {
    title: "Walk-Forward Backtest",
    subtitle: "Historical out-of-sample folds; equity curve requires live mode",
    defaultSymbol: "AAPL",
    usesSymbol: true,
    supportsLive: true,
  },
  BTUNE: {
    title: "Backtest Auto-Tuner",
    subtitle: "Hyperparameter sweep across strategies",
    defaultSymbol: "AAPL",
    usesSymbol: true,
    supportsLive: true,
  },
  LOTS: {
    sendsDockSymbol: false,
    title: "Tax Lots",
    subtitle: "Local tax-lot ledger: open lots, sells and realized P&L",
  },
  MARS: {
    title: "Multi-Asset Risk",
    subtitle: "Factor loadings, VaR, and residual risk",
    defaultSymbols: "SPY,TLT,GLD",
    usesUniverse: true,
    // MARS is live by default in the backend (ETF proxies). This pane's default
    // live flag is false, so exposing the toggle here would silently serve the
    // template; the MultiAssetRisk pane owns the MODEL toggle for MARS.
    supportsLive: false,
  },
  MGN: {
    title: "Margin",
    subtitle: "Modeled initial and maintenance margin, excess equity, and buying power",
  },
  MLSIG: {
    // XPORT-R1: the handler classifies ONE instrument. It gets its own
    // symbol control instead of silently taking the linked dock symbol.
    usesSymbol: true,
    title: "ML Signals",
    subtitle: "Next-day direction classifier for one symbol, scored against always-long",
    usesHorizon: true,
    supportsLive: true,
  },
  PCAS: {
    title: "PCA Stress",
    subtitle: "Principal-component shock and P&L projection",
    supportsLive: true,
  },
  PFA: {
    title: "Performance Attribution",
    subtitle: "Allocation, selection, and interaction effects",
  },
  PORT_OPT: {
    title: "Portfolio Optimizer",
    subtitle: "Frontier, max-Sharpe, min-vol, and risk parity weights",
    defaultSymbols: "SPY,QQQ,IWM,TLT,GLD,EFA,EEM",
    usesUniverse: true,
    supportsLive: true,
    modes: ["all", "frontier", "max_sharpe", "min_vol", "risk_parity"],
  },
  PORT_WHATIF: {
    title: "Portfolio What-If",
    subtitle: "Hypothetical trade delta against current book",
    defaultSymbol: "AAPL",
    usesSymbol: true,
  },
  PSC: {
    // G3 residual: the Symbol control was dead — `buildParams` never sent it
    // and psc.py computes purely from account/entry/stop/target params. It is
    // removed rather than left as a control that changes nothing.
    title: "Position Sizing",
    subtitle: "Risk budget, R multiple, and Kelly sizing",
  },
  PVAR: {
    title: "Position VaR",
    subtitle: "Marginal and component contribution to portfolio risk",
    supportsLive: true,
  },
  REBA: {
    title: "Rebalancer",
    subtitle: "Target weights, drift, and estimated order deltas",
    // G3: surfaces reba.py's existing live_portfolio mode — MODEL computes
    // the order preview against the Capital input, LIVE derives current
    // weights from the real portfolio book (portfolio_state).
    supportsLive: true,
  },
  RPAR: {
    // XPORT-R1: the universe is the symbols input; the dock symbol must not
    // replace an empty universe with a single-asset one.
    sendsDockSymbol: false,
    title: "Risk Parity",
    subtitle: "Equal-risk-contribution (default) and inverse-vol allocation",
    defaultSymbols: "AAPL,MSFT,BTCUSDT,EURUSD,GC=F",
    usesUniverse: true,
    requiresUniverse: true,
    supportsLive: true,
    // ERC is the first (default) mode: inverse-vol is only an approximation,
    // and the default view must match the Risk Parity title.
    modes: ["erc", "inverse_vol"],
  },
  STRS: {
    title: "Stress Test",
    subtitle: "Scenario P&L and stressed return ranking",
    supportsLive: true,
    // custom: the user's own shock vector (action=custom), edited in StressShockEditor.
    modes: ["compare", "custom", "list"],
  },
  TLH: {
    title: "Tax-Loss Harvesting",
    subtitle: "Harvest candidates and wash-sale risk",
  },
};

export function PortfolioAnalyticsPane({ code, symbol }: FunctionPaneProps) {
  const upper = code.toUpperCase();
  const config = TOOL_CONFIG[upper] ?? {
    title: upper,
    subtitle: "Portfolio analytics",
  };
  const [symbols, setSymbols] = useState(config.defaultSymbols ?? "SPY,QQQ,TLT,GLD");
  // BTFW runs one symbol per request. A list staged from WATCH, the screener or a
  // row menu becomes a picker: the first symbol loads into the Symbol control and
  // each other symbol is one click away. The staged list is consumed once on mount.
  const [batch, setBatch] = useState<{ symbols: string[]; source: string; dropped: number }>(() => {
    const staged = upper === "BTFW" ? useBacktestHandoffStore.getState().pending : null;
    return staged
      ? { symbols: staged.symbols, source: staged.source, dropped: staged.dropped }
      : { symbols: [], source: "", dropped: 0 };
  });
  const stagedHandoff = useBacktestHandoffStore((s) => s.pending);
  useEffect(() => {
    if (upper !== "BTFW" || !stagedHandoff) return;
    const taken = useBacktestHandoffStore.getState().consume();
    if (!taken) return;
    setBatch({ symbols: taken.symbols, source: taken.source, dropped: taken.dropped });
    setSymbolInput(taken.symbols[0]);
    setSymbolTouched(true);
  }, [upper, stagedHandoff]);
  const [targetText, setTargetText] = useState("SPY:40, QQQ:25, TLT:20, GLD:15");
  // XPORT-R1: the typed Symbol control wins once the user has typed in it.
  // Until then the linked dock symbol (or the tool's own default) is shown
  // and used, so the control never shows one value while another is sent.
  const [symbolInput, setSymbolInput] = useState("");
  const [symbolTouched, setSymbolTouched] = useState(false);
  const symbolDisplay = symbolTouched ? symbolInput : (symbol || config.defaultSymbol || "");
  const [liveOverride, setLiveOverride] = useState<{ code: string; value: boolean } | null>(null);
  const live = liveOverride?.code === upper ? liveOverride.value : ["REBA", "STRS", "PVAR", "PCAS", "BTFW"].includes(upper);
  const setLive = (value: boolean) => setLiveOverride({ code: upper, value });
  const [mode, setMode] = useState(config.modes?.[0] ?? "all");
  // STRS custom shock vector: typed per factor, sent as fractions in action=custom.
  const [shockDraft, setShockDraft] = useState<StressShockDraft>(emptyShockDraft);
  // The request uses the draft only after typing pauses, so each keystroke does not start
  // a provider-backed STRS run (stale results and a flicker per character).
  const [appliedShockDraft, setAppliedShockDraft] = useState<StressShockDraft>(shockDraft);
  useEffect(() => {
    const handle = window.setTimeout(() => setAppliedShockDraft(shockDraft), SHOCK_APPLY_DELAY_MS);
    return () => window.clearTimeout(handle);
  }, [shockDraft]);
  // MLSIG label horizon in bars (sent as label_horizon). Default matches the
  // routed run (1 bar).
  const [horizon, setHorizon] = useState("1");
  // MLSIG model library: family, selection rule and tuning (defaults match the backend).
  const [mlsigModel, setMlsigModel] = useState<MlsigModelOptions>(DEFAULT_MLSIG_MODEL_OPTIONS);
  // REBA capital: the rebalance order deltas are computed against this
  // notional, so it must be an explicit user input (was hardcoded 100000).
  const [capital, setCapital] = useState("100000");
  // PORT_WHATIF relabels `account` as Quantity. It starts blank: the backend
  // prices a what-if only from a quantity and a cost the user typed (a 100
  // placeholder used to show as a real P&L gain).
  // PSC starts EMPTY (2026-11-07, strict truth audit): it used to size a
  // demo trade (account 10,000 / entry 100 / stop 95 / target 115). Blank
  // fields are not sent — the backend uses the live price for entry and
  // the portfolio value for account, and requires the stop.
  const isPsc = upper === "PSC";
  const isWhatIf = upper === "PORT_WHATIF";
  const [account, setAccount] = useState(() => (isPsc || isWhatIf ? "" : "100"));
  const [entry, setEntry] = useState(() => (isPsc || isWhatIf ? "" : "100"));
  const [stop, setStop] = useState("");
  const [target, setTarget] = useState("");
  // BLAK#5: the prior's inputs were only reachable through the API. Window,
  // tau, delta and views are sent as typed; the backend validates them and
  // answers input_error for a malformed value instead of a silent default.
  const [blak, setBlak] = useState<BlakInputs>({
    window: "1Y",
    tau: "0.05",
    delta: "2.5",
    views: "",
    marketCaps: "",
  });
  // MGN#5: cash and the account it belongs to, for the saved-book margin calculation.
  // Blank means "not stated": the backend then uses the recorded or PORT cash.
  const [cash, setCash] = useState("");
  const [cashAccount, setCashAccount] = useState("");
  // PSC direction and sizing assumptions. Side defaults to LONG (the backend
  // default). Risk is typed in percent and sent as a fraction. Win rate is
  // typed in percent and starts blank: no Kelly fraction is invented.
  const [side, setSide] = useState("LONG");
  const [riskPct, setRiskPct] = useState("1");
  const [winRate, setWinRate] = useState("");
  // BTFW#3: strategy, history window, train share and walk steps. The defaults are
  // the handler defaults; a typed value is sent as typed and validated by the backend.
  const [btfw, setBtfw] = useState<BtfwInputs>({
    strategy: "sma_crossover",
    window: "3Y",
    trainPct: "0.7",
    walkSteps: "5",
  });

  const effectiveSymbol = config.usesSymbol
    ? (symbolDisplay.trim() || undefined)
    : config.sendsDockSymbol === false
      ? undefined
      : symbol;
  // A blank input must not fall through to a backend default (MLSIG would
  // analyse BTCUSDT, RPAR a built-in five-name list): the pane waits instead.
  const missingInput = config.usesSymbol
    ? !effectiveSymbol
    : Boolean(config.requiresUniverse) && splitSymbols(symbols).length === 0;
  // STRS custom: the run waits until every typed shock row is valid. A partial vector
  // would report a P&L that silently leaves out the rows the user meant to shock. The check
  // reads the draft as typed (not the debounced copy), so no stale result is shown meanwhile.
  const shockIssues =
    upper === "STRS" && mode === "custom" ? buildStressShockPayload(shockDraft).issues : [];
  const shockBlocked = shockIssues.length > 0;
  const params = useMemo(
    () =>
      buildParams(upper, {
        symbols,
        targetText,
        live,
        mode,
        account,
        capital,
        entry,
        stop,
        target,
        blak,
        cash,
        cashAccount,
        horizon,
        mlsigModel,
        side,
        riskPct,
        winRate,
        btfw,
        shockDraft: appliedShockDraft,
      }),
    [upper, symbols, targetText, live, mode, account, capital, entry, stop, target, blak, cash, cashAccount, horizon, mlsigModel, side, riskPct, winRate, btfw, appliedShockDraft],
  );
  const { state, data, error, refetch } = useFunction<PortfolioPayload>({
    code: upper,
    symbol: effectiveSymbol,
    params,
    enabled: !missingInput && !shockBlocked,
  });

  const payload = data?.data;
  const rows = useMemo(() => extractRows(payload), [payload]);
  const columns = useMemo(() => columnsForRows(rows), [rows]);
  const metrics = useMemo(() => deriveMetrics(payload), [payload]);
  const status = payload?.status ?? data?.status ?? "ok";
  const warnings = data?.warnings ?? [];
  // H1: shared data-quality classification. Reads the heterogeneous
  // "not-fully-live" signals every one of the 20 backends already emits
  // (status / data_mode / source_mode / return_data_state / fallback /
  // metadata + any synthetic `sources` entry) so a SINGLE badge covers
  // all codes at once. Computed in the pane so it's available to both the
  // populated and the empty render branch.
  const dataQuality = useMemo(
    () => portfolioDataMode(payload, data?.metadata, data?.sources),
    [payload, data?.metadata, data?.sources],
  );

  const body = missingInput ? (
    <div role="status">
      <Empty
        title="Input Required"
        body={config.usesSymbol ? "Enter a symbol to run this analysis." : "Enter at least one symbol in the universe."}
        icon="⌖"
      />
    </div>
  ) : shockBlocked ? (
    <div role="status" data-testid="strs-shock-blocked">
      <Empty
        title="Shock vector incomplete"
        body={`Fix ${shockIssues.length} shock row${shockIssues.length === 1 ? "" : "s"} to run. The run is paused, so no partial result is shown.`}
        icon="!"
      />
    </div>
  ) : state === "loading" || state === "idle" ? (
      <div className="portfolio-analytics-loading">
        <Skeleton height={70} />
        <Skeleton height={180} />
        <Skeleton height={26} width="60%" />
      </div>
    ) : state === "error" ? (
      <div role="status">
        <Empty
          title="Function error"
          body={error?.message ?? "—"}
          icon="!"
          action={<button className="btn" onClick={refetch}>Retry</button>}
        />
      </div>
    ) : (
      <PortfolioAnalyticsView
        code={upper}
        payload={payload}
        rows={rows}
        columns={columns}
        metrics={metrics}
        warnings={warnings}
        dataQuality={dataQuality}
        refetch={refetch}
      />
    );

  return (
    <div className="portfolio-analytics-host">
      <Pane>
        <PaneHeader
          code={upper}
          title={config.title}
          subtitle={config.subtitle}
          trailing={
            <FunctionControlGroup>
              {config.supportsLive ? (
                <button
                  type="button"
                  className={`btn btn--ghost portfolio-analytics-live${live ? " portfolio-analytics-live--on" : ""}`}
                  onClick={() => setLive(!live)}
                  aria-pressed={live}
                  title={
                    upper === "REBA"
                      ? "Use the live portfolio book (live_portfolio) instead of the model sample"
                      : "Toggle live provider mode"
                  }
                >
                  {live ? "LIVE" : "MODEL"}
                </button>
              ) : null}
              {config.modes ? (
                <SegmentedControl
                  label="MODE"
                  value={mode}
                  options={config.modes}
                  onChange={setMode}
                />
              ) : null}
              <LoadStatePill state={state} status={status} />

            </FunctionControlGroup>
          }
        />
        <PaneBody className="portfolio-analytics-body">
          <PortfolioToolStrip active={upper} />
          <PortfolioControls
            config={config}
            code={upper}
            batch={batch.symbols}
            batchSource={batch.source}
            batchDropped={batch.dropped}
            symbols={symbols}
            setSymbols={setSymbols}
            targetText={targetText}
            setTargetText={setTargetText}
            symbolInput={symbolDisplay}
            setSymbolInput={(value: string) => {
              setSymbolTouched(true);
              setSymbolInput(value);
            }}
            account={account}
            setAccount={setAccount}
            capital={capital}
            setCapital={setCapital}
            entry={entry}
            setEntry={setEntry}
            stop={stop}
            setStop={setStop}
            target={target}
            setTarget={setTarget}
            blak={blak}
            setBlak={setBlak}
            cash={cash}
            setCash={setCash}
            cashAccount={cashAccount}
            setCashAccount={setCashAccount}
            horizon={horizon}
            setHorizon={setHorizon}
            mlsigModel={mlsigModel}
            setMlsigModel={setMlsigModel}
            side={side}
            setSide={setSide}
            riskPct={riskPct}
            setRiskPct={setRiskPct}
            winRate={winRate}
            setWinRate={setWinRate}
            btfw={btfw}
            setBtfw={setBtfw}
          />
          {upper === "BTFW" && batch.symbols.length > 0 ? (
            <BtfwBatchPanel
              symbols={batch.symbols}
              params={params}
              onOpen={(sym) => {
                setSymbolInput(sym);
                setSymbolTouched(true);
              }}
            />
          ) : null}
          {upper === "STRS" && mode === "custom" ? (
            // Shown before any run so the user can type the vector; it is not part of the data view.
            <StressShockEditor draft={shockDraft} onChange={setShockDraft} />
          ) : null}
          {body}
        </PaneBody>
        <PaneFooter>
          <span>elapsed · {data?.elapsed_ms?.toFixed(0) ?? "—"} ms</span>
          <span>sources · {data?.sources?.join(", ") || "—"}</span>
          <span>rows · {rows.length}</span>
          {warnings.length ? <span>{warnings.length} warn</span> : null}
        </PaneFooter>
      </Pane>
    </div>
  );
}

function PortfolioToolStrip({ active }: { active: string }) {
  return (
    <nav className="portfolio-tool-strip" aria-label="Portfolio tools">
      {PORTFOLIO_TOOLS.map((tool) => (
        <button
          key={tool}
          type="button"
          className={`portfolio-tool-strip__btn${tool === active ? " portfolio-tool-strip__btn--active" : ""}`}
          onClick={() => navigate(`/fn/${tool}`)}
          disabled={tool === active}
        >
          {tool}
        </button>
      ))}
    </nav>
  );
}

function PortfolioControls({
  config,
  code,
  batch,
  batchSource,
  batchDropped,
  symbols,
  setSymbols,
  targetText,
  setTargetText,
  symbolInput,
  setSymbolInput,
  account,
  setAccount,
  capital,
  setCapital,
  entry,
  setEntry,
  stop,
  setStop,
  target,
  setTarget,
  blak,
  setBlak,
  cash,
  setCash,
  cashAccount,
  setCashAccount,
  horizon,
  setHorizon,
  mlsigModel,
  setMlsigModel,
  side,
  setSide,
  riskPct,
  setRiskPct,
  winRate,
  setWinRate,
  btfw,
  setBtfw,
}: {
  config: ToolConfig;
  code: string;
  /** BTFW only: the staged symbol list picked from (empty when nothing is staged). */
  batch: readonly string[];
  batchSource: string;
  /** BTFW only: symbols past the handoff cap that were not staged. */
  batchDropped: number;
  symbols: string;
  setSymbols: (value: string) => void;
  targetText: string;
  setTargetText: (value: string) => void;
  symbolInput: string;
  setSymbolInput: (value: string) => void;
  account: string;
  setAccount: (value: string) => void;
  capital: string;
  setCapital: (value: string) => void;
  entry: string;
  setEntry: (value: string) => void;
  stop: string;
  setStop: (value: string) => void;
  target: string;
  setTarget: (value: string) => void;
  blak: BlakInputs;
  setBlak: (value: BlakInputs) => void;
  cash: string;
  setCash: (value: string) => void;
  cashAccount: string;
  setCashAccount: (value: string) => void;
  horizon: string;
  setHorizon: (value: string) => void;
  mlsigModel: MlsigModelOptions;
  setMlsigModel: (value: MlsigModelOptions) => void;
  side: string;
  setSide: (value: string) => void;
  riskPct: string;
  setRiskPct: (value: string) => void;
  winRate: string;
  setWinRate: (value: string) => void;
  btfw: BtfwInputs;
  setBtfw: (value: BtfwInputs) => void;
}) {
  if (!config.usesUniverse && !config.usesSymbol && code !== "REBA" && code !== "PSC" && code !== "MGN") {
    return null;
  }
  // A1: each field binds <label htmlFor> ↔ input id so the control is
  // programmatically associated for screen readers (the old <span>+<input>
  // wrapping was visual-only). ids are namespaced per code to stay unique
  // when more than one portfolio pane mounts.
  const fid = (name: string) => `portx-${code.toLowerCase()}-${name}`;
  return (
    <div className="portfolio-controls">
      {code === "BTFW" && batch.length > 0 ? (
        <div className="portfolio-batch" role="group" aria-label="Staged symbols">
          <span className="u-text-mute u-text-11">
            {batch.length} from {batchSource || "a list"}, one run per symbol
            {batchDropped > 0 ? `. ${batchDropped} more not staged (limit ${MAX_BACKTEST_HANDOFF_SYMBOLS}).` : ""}
          </span>
          {batch.map((sym) => (
            <button
              key={sym}
              type="button"
              className="btn btn--ghost u-btn-mini"
              aria-pressed={sym === symbolInput.trim().toUpperCase()}
              onClick={() => setSymbolInput(sym)}
            >
              {sym}
            </button>
          ))}
        </div>
      ) : null}
      {config.usesUniverse ? (
        <label className="portfolio-control-field portfolio-control-field--wide" htmlFor={fid("universe")}>
          <span>Universe</span>
          <input
            id={fid("universe")}
            value={symbols}
            onChange={(e) => setSymbols(e.target.value.toUpperCase())}
            spellCheck={false}
          />
        </label>
      ) : null}
      {config.usesSymbol ? (
        <label className="portfolio-control-field" htmlFor={fid("symbol")}>
          <span>Symbol</span>
          <input
            id={fid("symbol")}
            value={symbolInput}
            onChange={(e) => setSymbolInput(e.target.value.toUpperCase())}
            spellCheck={false}
          />
        </label>
      ) : null}
      {code === "BLAK" ? (
        <>
          <label className="portfolio-control-field" htmlFor={fid("window")}>
            <span>Window</span>
            <select
              id={fid("window")}
              value={blak.window}
              onChange={(e) => setBlak({ ...blak, window: e.target.value })}
            >
              {BLAK_WINDOWS.map((w) => (
                <option key={w} value={w}>
                  {w}
                </option>
              ))}
            </select>
          </label>
          <label className="portfolio-control-field" htmlFor={fid("tau")}>
            <span>Tau</span>
            <input
              id={fid("tau")}
              value={blak.tau}
              onChange={(e) => setBlak({ ...blak, tau: e.target.value })}
              inputMode="decimal"
            />
          </label>
          <label className="portfolio-control-field" htmlFor={fid("delta")}>
            <span>Risk aversion (δ)</span>
            <input
              id={fid("delta")}
              value={blak.delta}
              onChange={(e) => setBlak({ ...blak, delta: e.target.value })}
              inputMode="decimal"
            />
          </label>
          <label className="portfolio-control-field portfolio-control-field--wide" htmlFor={fid("views")}>
            <span>Views</span>
            <input
              id={fid("views")}
              value={blak.views}
              placeholder="AAPL:8, AAPL>SPY:2 (annual %; > = relative)"
              onChange={(e) => setBlak({ ...blak, views: e.target.value.toUpperCase() })}
              spellCheck={false}
            />
          </label>
          <label className="portfolio-control-field portfolio-control-field--wide" htmlFor={fid("market-caps")}>
            <span>Market caps</span>
            <input
              id={fid("market-caps")}
              value={blak.marketCaps}
              placeholder="SPY:7.9e11, QQQ:3e11 (USD, optional)"
              onChange={(e) => setBlak({ ...blak, marketCaps: e.target.value })}
              spellCheck={false}
            />
          </label>
        </>
      ) : null}
      {config.usesHorizon ? (
        <label className="portfolio-control-field" htmlFor={fid("horizon")}>
          <span>Horizon (bars)</span>
          <input
            id={fid("horizon")}
            value={horizon}
            onChange={(e) => setHorizon(e.target.value.replace(/[^0-9]/g, ""))}
            inputMode="numeric"
          />
        </label>
      ) : null}
      {code === "MLSIG" ? (
        <MlsigModelControls options={mlsigModel} onChange={setMlsigModel} />
      ) : null}
      {code === "BTFW" ? (
        <>
          <label className="portfolio-control-field" htmlFor={fid("strategy")}>
            <span>Strategy</span>
            <select
              id={fid("strategy")}
              value={btfw.strategy}
              onChange={(e) => setBtfw({ ...btfw, strategy: e.target.value })}
            >
              {BTFW_STRATEGIES.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label className="portfolio-control-field" htmlFor={fid("window")}>
            <span>History</span>
            <select
              id={fid("window")}
              value={btfw.window}
              onChange={(e) => setBtfw({ ...btfw, window: e.target.value })}
            >
              {BTFW_WINDOWS.map((w) => (
                <option key={w} value={w}>
                  {w}
                </option>
              ))}
            </select>
          </label>
          <label className="portfolio-control-field" htmlFor={fid("train-pct")}>
            <span>Train share (fraction)</span>
            <input
              id={fid("train-pct")}
              value={btfw.trainPct}
              onChange={(e) => setBtfw({ ...btfw, trainPct: e.target.value })}
              inputMode="decimal"
              placeholder="0.1 to 0.95"
            />
          </label>
          <label className="portfolio-control-field" htmlFor={fid("walk-steps")}>
            <span>Walk steps</span>
            <input
              id={fid("walk-steps")}
              value={btfw.walkSteps}
              onChange={(e) => setBtfw({ ...btfw, walkSteps: e.target.value })}
              inputMode="numeric"
              placeholder="2 or more"
            />
          </label>
        </>
      ) : null}
      {code === "REBA" ? (
        <label className="portfolio-control-field portfolio-control-field--wide" htmlFor={fid("targets")}>
          <span>Targets</span>
          <input id={fid("targets")} value={targetText} onChange={(e) => setTargetText(e.target.value.toUpperCase())} />
        </label>
      ) : null}
      {code === "REBA" ? (
        // The order deltas are computed against this notional. It used to be
        // hardcoded to $100k with no control, so every shown delta silently
        // belonged to a $100k model book.
        <label className="portfolio-control-field" htmlFor={fid("capital")}>
          <span>Capital</span>
          <input
            id={fid("capital")}
            value={capital}
            onChange={(e) => setCapital(e.target.value)}
            inputMode="decimal"
          />
        </label>
      ) : null}
      {code === "MGN" ? (
        // MGN#5: the pane had no cash input, so buying power ignored the user's cash. Blank
        // keeps the recorded or PORT cash; a stated cash applies to the named account only.
        <>
          <label className="portfolio-control-field" htmlFor={fid("cash")}>
            <span>Cash</span>
            <input
              id={fid("cash")}
              value={cash}
              onChange={(e) => setCash(e.target.value)}
              inputMode="decimal"
              placeholder="recorded cash"
            />
          </label>
          <label className="portfolio-control-field" htmlFor={fid("cash-account")}>
            <span>Cash account</span>
            <input
              id={fid("cash-account")}
              value={cashAccount}
              onChange={(e) => setCashAccount(e.target.value)}
              placeholder="single account"
            />
          </label>
        </>
      ) : null}
      {code === "PSC" || code === "PORT_WHATIF" ? (
        <>
          <label className="portfolio-control-field" htmlFor={fid("account")}>
            <span>{code === "PSC" ? "Account" : "Quantity"}</span>
            <input
              id={fid("account")}
              value={account}
              onChange={(e) => setAccount(e.target.value)}
              inputMode="decimal"
              placeholder={code === "PSC" ? "portfolio value" : undefined}
            />
          </label>
          <label className="portfolio-control-field" htmlFor={fid("entry")}>
            <span>Entry</span>
            <input
              id={fid("entry")}
              value={entry}
              onChange={(e) => setEntry(e.target.value)}
              inputMode="decimal"
              placeholder={
                code === "PSC" ? "live price" : code === "PORT_WHATIF" ? "cost per share (required)" : undefined
              }
            />
          </label>
          {code === "PSC" ? (
            <>
              <label className="portfolio-control-field" htmlFor={fid("stop")}>
                <span>Stop</span>
                <input
                  id={fid("stop")}
                  value={stop}
                  onChange={(e) => setStop(e.target.value)}
                  inputMode="decimal"
                  placeholder="required"
                  aria-required="true"
                />
              </label>
              <label className="portfolio-control-field" htmlFor={fid("target")}>
                <span>Target</span>
                <input
                  id={fid("target")}
                  value={target}
                  onChange={(e) => setTarget(e.target.value)}
                  inputMode="decimal"
                  placeholder="optional"
                />
              </label>
              <label className="portfolio-control-field" htmlFor={fid("side")}>
                <span>Side</span>
                <select id={fid("side")} value={side} onChange={(e) => setSide(e.target.value)}>
                  <option value="LONG">LONG</option>
                  <option value="SHORT">SHORT</option>
                </select>
              </label>
              <label className="portfolio-control-field" htmlFor={fid("risk")}>
                <span>Risk per trade (%)</span>
                <input
                  id={fid("risk")}
                  value={riskPct}
                  onChange={(e) => setRiskPct(e.target.value)}
                  inputMode="decimal"
                />
              </label>
              <label className="portfolio-control-field" htmlFor={fid("winrate")}>
                <span>Win rate (%)</span>
                <input
                  id={fid("winrate")}
                  value={winRate}
                  onChange={(e) => setWinRate(e.target.value)}
                  inputMode="decimal"
                  placeholder="optional (Kelly)"
                />
              </label>
            </>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function PortfolioAnalyticsView({
  code,
  payload,
  rows,
  columns,
  metrics,
  warnings,
  dataQuality,
  refetch,
}: {
  code: string;
  payload: PortfolioPayload | undefined;
  rows: Row[];
  columns: DataGridColumn<Row>[];
  metrics: Array<{ key: string; label: string; value: unknown }>;
  warnings: string[];
  dataQuality: PortfolioDataQuality;
  refetch: () => void;
}) {
  const nextActions = payload?.next_actions ?? [];
  const emptyReason = payload?.reason ?? nextActions[0];
  const accuracyContext = accuracyContextLines(payload);

  const isStatusEmptyOrError =
    payload?.status === "ready_no_positions" ||
    payload?.status === "input_error" ||
    payload?.status === "input_required" ||
    payload?.status === "needs_input" ||
    payload?.status === "empty" ||
    payload?.status === "empty_portfolio" ||
    payload?.status === "not_configured" ||
    payload?.status === "provider_unavailable";

  // BTFW: a real walk-forward run renders the shared results view (equity and
  // drawdown, metrics, trades, monthly, rolling, benchmark and null baseline).
  if (code === "BTFW" && payload?.status === "ok") {
    return (
      <div className="portfolio-analytics-view">
        <PortfolioDataBadge quality={dataQuality} />
        <BacktestResults
          report={normalizeReport(payload)}
          stem={`btfw-${String(payload.symbol ?? "symbol")}`}
        />
        <RetrainPanel {...retrainPropsFromBtfw(payload)} />
      </div>
    );
  }

  if (rows.length === 0 || isStatusEmptyOrError) {
    let title = "No data available";
    let icon = "∅";
    let body = emptyReason ?? "This portfolio function returned no data.";
    let action: React.ReactNode = null;

    if (
      payload?.status === "ready_no_positions" ||
      payload?.status === "empty_portfolio" ||
      payload?.status === "empty" ||
      (!payload?.status && rows.length === 0)
    ) {
      title = "No portfolio positions";
      icon = "∅";
      body = emptyReason ?? "You do not have any open positions in your portfolio. Connect a broker account or use Portfolio What-If to simulate trades.";
      action = (
        // D2: was `empty-actions` (no such class) + inline flex. Use the
        // shared flex utilities so the two buttons sit on one row.
        <div className="u-flex u-gap-8">
          <button type="button" className="btn btn--accent" onClick={() => navigate("/fn/CONN")}>
            Connect Broker
          </button>
          <button type="button" className="btn" onClick={() => navigate("/fn/PORT_WHATIF")}>
            Open What-If
          </button>
        </div>
      );
    } else if (payload?.status === "input_error") {
      title = "Invalid Parameters";
      icon = "!";
      body = emptyReason ?? "Please check the input parameters and try again.";
    } else if (payload?.status === "input_required" || payload?.status === "needs_input") {
      title = "Input Required";
      icon = "⌖";
      body = emptyReason ?? "This function requires additional inputs to run.";
    } else if (payload?.status === "provider_unavailable") {
      title = "Provider Unavailable";
      icon = "!";
      body = emptyReason ?? "The required data provider is currently offline or unavailable. Please check your credentials or try again later.";
      action = (
        <button type="button" className="btn btn--accent" onClick={() => refetch()}>
          Retry
        </button>
      );
    } else if (payload?.status === "not_configured") {
      title = "Not Configured";
      icon = "⚙️";
      body = emptyReason ?? "This function has not been configured yet.";
      action = (
        <button type="button" className="btn btn--accent" onClick={() => navigate("/fn/CONN")}>
          Configure Connection
        </button>
      );
    }

    return (
      <div className="portfolio-analytics-empty">
        {/* H1: disclosure must survive zero rows — render the badge above
            the empty state too, so a synthetic/sample fallback is never
            mistaken for "the portfolio is genuinely empty live". */}
        <PortfolioDataBadge quality={dataQuality} />
        {/* A11y: the badge above is already a polite live region (role=status).
            The Empty content is static, so a second role=status here would
            double-announce — keep just one live region in this branch. */}
        <div>
          <Empty
            title={title}
            body={body}
            icon={icon}
            action={action}
          />
        </div>
        {/* MLSIG: a run can finish with no feature importances (e.g. kNN alone);
            the model library still shows what was considered. */}
        {code === "MLSIG" && payload?.status === "ok" ? <MlsigCandidatesPanel payload={payload} /> : null}
      </div>
    );
  }

  return (
    <div className="portfolio-analytics-view">
      {/* H1: prominent shared data-quality badge ABOVE the analytics. */}
      <PortfolioDataBadge quality={dataQuality} />
      <section className="portfolio-analytics-summary">
        <div className="portfolio-analytics-summary__hero">
          <span className="portfolio-analytics-label">{code}</span>
          <strong>{heroValue(metrics)}</strong>
          <span>{payload?.status ?? "ready"}</span>
        </div>
        <div className="portfolio-analytics-summary__metrics">
          {metrics.slice(0, 6).map((metric) => (
            <div key={metric.key} className="portfolio-analytics-metric">
              <span>{metric.label}</span>
              <strong className={signToneClass(metric.key, metric.value)}>
                {formatSmart(metric.key, metric.value)}
              </strong>
            </div>
          ))}
        </div>
        {accuracyContext.length ? (
          // MLSIG#7: the baseline, interval and sample count sit beside the accuracy.
          <p className="portfolio-analytics-accuracy-context" data-testid="mlsig-accuracy-context">
            {accuracyContext.map((line) => (
              <span key={line}>{line}</span>
            ))}
          </p>
        ) : null}
      </section>

      {warnings.length ? (
        // A2: live region so screen readers announce warnings as they arrive.
        <div
          className="portfolio-warning-strip"
          role="status"
          aria-live="polite"
          data-testid="portx-warning-strip"
        >
          {warnings.slice(0, 3).map((warning) => (
            <Pill key={warning} tone="warn" variant="soft" withDot={false}>
              {warning}
            </Pill>
          ))}
        </div>
      ) : null}

      {code === "STRS" ? <StrsPriceBasis payload={payload} /> : null}

      {code === "STRS" ? <StressExecutedEcho payload={payload} /> : null}

      {code === "PCAS" && payload?.status === "ok" ? <PcaScreePanel payload={payload} /> : null}

      {code === "PVAR" && payload?.status === "ok" ? <VarGridPanel payload={payload} /> : null}

      {code === "MLSIG" && payload?.status === "ok" ? <MlsigCandidatesPanel payload={payload} /> : null}

      {code === "STRS" ? <StressPnlPanel payload={payload} /> : null}

      <div className="portfolio-analytics-grid">
        <section className="portfolio-table-panel">
          <header className="port-section-head">
            <div>
              <h3>Matrix</h3>
              <span>{rows.length} row(s)</span>
            </div>
            {/* G3: REBA order list (BUY/SELL preview + liquidations) exports
                through the shared CSV kit. Only REBA ships a broker-shaped
                order list, so the control stays scoped to it. */}
            {code === "REBA" ? (
              <button
                type="button"
                className="btn btn--ghost"
                data-testid="portx-reba-export-csv"
                aria-label="Download the rebalance order list as CSV"
                title="Download CSV"
                disabled={rows.length === 0}
                onClick={() =>
                  downloadGridCsv(gridCsvFilename("reba-orders"), buildRebaOrdersCsv(rows))
                }
              >
                CSV
              </button>
            ) : null}
          </header>
          <DataGrid
            columns={columns}
            rows={rows}
            rowKey={(row, idx) => row.symbol ? `${String(row.symbol)}-${idx}` : idx}
            density="compact"
            ariaLabel={`${code} portfolio analytics`}
          />
        </section>

        <aside className="portfolio-analytics-rail">
          <PortfolioVisual payload={payload} rows={rows} />
          {payload?.methodology ? (
            <section className="portfolio-method-panel">
              <h3>Method</h3>
              <p>{payload.methodology}</p>
            </section>
          ) : null}
        </aside>
      </div>
    </div>
  );
}

function PortfolioVisual({
  payload,
  rows,
}: {
  payload: PortfolioPayload | undefined;
  rows: Row[];
}) {
  const frontier = arrayOfRecords(payload?.efficient_frontier);
  if (frontier.length > 1) {
    return <FrontierChart points={frontier} />;
  }
  const ladderSources: Array<keyof Row | string> = [
    "weight_pct",
    "component_pct_of_portfolio_risk",
    "risk_contribution_pct",
    "total_effect",
    "total_pnl",
    "notional_delta",
    "value",
  ];
  const ladderRows = rows
    .map((row) => {
      const label = String(row.symbol ?? row.sector ?? row.factor ?? row.metric ?? row.scenario ?? row.action ?? "row");
      // Track WHICH key produced the value so the value text can be
      // sign-coloured only for sign-meaningful sources (D1) — weight /
      // risk-contribution stay neutral.
      const source = ladderSources.find((key) => numberValue(row[key]) != null);
      const raw = source ? numberValue(row[source]) : null;
      return raw == null ? null : { label, value: raw, labelKey: String(source) };
    })
    .filter((row): row is { label: string; value: number; labelKey: string } => Boolean(row))
    .slice(0, 8);

  return (
    <section className="portfolio-visual-panel">
      <h3>Exposure</h3>
      {ladderRows.length ? (
        <div className="portfolio-ladder">
          {ladderRows.map((row) => {
            const max = Math.max(...ladderRows.map((r) => Math.abs(r.value)), 1);
            const width = Math.min(100, Math.abs(row.value) / max * 100);
            return (
              <div key={`${row.label}-${row.value}`} className="portfolio-ladder__row">
                <span>{row.label}</span>
                <div className="portfolio-ladder__track">
                  <i
                    className={row.value < 0 ? "portfolio-ladder__bar portfolio-ladder__bar--neg" : "portfolio-ladder__bar"}
                    style={{ ["--u-width" as string]: `${width}%` }}
                  />
                </div>
                <strong className={signToneClass(row.labelKey, row.value)}>
                  {formatSmart(row.labelKey, row.value)}
                </strong>
              </div>
            );
          })}
        </div>
      ) : (
        <span className="portfolio-analytics-muted">No visual series.</span>
      )}
    </section>
  );
}

function FrontierChart({ points }: { points: Row[] }) {
  const clean = points.flatMap((p) => {
    const x = numberValue(p.vol) ?? numberValue(p.volatility);
    const y = numberValue(p.return) ?? numberValue(p.expected_return);
    if (x == null || y == null) return [];
    return [{ x, y, sharpe: numberValue(p.sharpe) }];
  });
  if (clean.length < 2) {
    return (
      <section className="portfolio-visual-panel">
        <h3>Efficient frontier</h3>
        <span className="portfolio-analytics-muted">No plottable frontier points.</span>
      </section>
    );
  }
  const minX = Math.min(...clean.map((p) => p.x));
  const maxX = Math.max(...clean.map((p) => p.x));
  const minY = Math.min(...clean.map((p) => p.y));
  const maxY = Math.max(...clean.map((p) => p.y));
  const path = clean
    .map((p, idx) => {
      const x = scale(p.x, minX, maxX, 10, 210);
      const y = scale(p.y, minY, maxY, 112, 10);
      return `${idx === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");

  return (
    <section className="portfolio-visual-panel">
      <h3>Efficient frontier</h3>
      <svg viewBox="0 0 220 124" className="portfolio-frontier">
        <path d={path} />
        {clean.map((p, idx) => (
          <circle
            key={`${p.x}-${p.y}-${idx}`}
            cx={scale(p.x, minX, maxX, 10, 210)}
            cy={scale(p.y, minY, maxY, 112, 10)}
            r={p.sharpe && p.sharpe > 1 ? 3.4 : 2.4}
          />
        ))}
      </svg>
      <div className="portfolio-frontier__axis">
        <span>vol {formatPercent(minX, { fromFraction: true })}</span>
        <span>return {formatPercent(maxY, { fromFraction: true })}</span>
      </div>
    </section>
  );
}

function columnsForRows(rows: Row[]): DataGridColumn<Row>[] {
  const keys = prioritizedKeys(rows).slice(0, 9);
  if (keys.length === 0) {
    return [{ key: "value", header: "Value", render: () => formatMissing }];
  }
  return keys.map((key) => ({
    key,
    header: humanLabel(key),
    numeric: rows.some((row) => typeof row[key] === "number"),
    width: key === "symbol" || key === "sector" || key === "metric" ? 116 : 128,
    render: (row) => renderCell(key, row[key]),
  }));
}

function prioritizedKeys(rows: Row[]): string[] {
  const present = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) present.add(key);
  }
  const priority = [
    "symbol",
    "sector",
    "factor",
    "metric",
    "action",
    "side",
    "weight_pct",
    "market_weight",
    "optimal_weight",
    "risk_contribution_pct",
    "component_pct_of_portfolio_risk",
    "current_weight_pct",
    "target_weight_pct",
    "drift_pct",
    "notional_delta",
    "total_pnl",
    "pnl",
    "return",
    "vol",
    "sharpe",
    "value",
  ];
  const ordered = priority.filter((key) => present.has(key));
  const rest = Array.from(present)
    .filter((key) => !ordered.includes(key) && !isLowSignalKey(key))
    .sort();
  return [...ordered, ...rest];
}

function renderCell(key: string, value: unknown) {
  if (key === "symbol" && typeof value === "string") {
    return (
      <button type="button" className="u-symbol-link" onClick={() => navigate(`/symbol/${value}/DES`)}>
        {value}
      </button>
    );
  }
  if (key === "action" || key === "side") {
    const text = String(value ?? formatMissing);
    const tone = /buy|long/i.test(text) ? "positive" : /sell|short/i.test(text) ? "negative" : "muted";
    return <Pill tone={tone} variant="soft" withDot={false}>{text}</Pill>;
  }
  if (typeof value === "boolean") return value ? "yes" : "no";
  // D1: sign-meaningful numerics (P&L / return / drawdown / …) get a
  // tone class; neutral metrics (weight / vol / price / count) stay plain.
  const numClass = numberValue(value) != null ? "portfolio-analytics-num" : undefined;
  const tone = signToneClass(key, value);
  const cls = [numClass, tone].filter(Boolean).join(" ") || undefined;
  return <span className={cls}>{formatSmart(key, value)}</span>;
}

function extractRows(payload: PortfolioPayload | undefined): Row[] {
  if (!payload) return [];
  const candidates = [
    payload.rows,
    payload.positions,
    payload.comparisons,
    payload.orders,
    payload.liquidations,
    payload.asset_returns,
    payload.top_loadings,
    payload.loadings,
    payload.series,
    // BMTX (and sibling matrix producers) emit `cells`/`surface` instead of
    // `rows`; without these the pane always fell to "No data available".
    payload.cells,
    payload.surface,
  ];
  for (const candidate of candidates) {
    const rows = arrayOfRecords(candidate);
    if (rows.length) return rows;
  }
  const summary = recordValue(payload.summary ?? payload.totals);
  if (summary) {
    return Object.entries(summary).map(([metric, value]) => ({ metric, value }));
  }
  return [];
}

/**
 * MLSIG#7: the always-long baseline, the 95% interval around test accuracy and
 * the scored row count, as readable lines. Only lines whose inputs the backend
 * really sent are returned; a missing-data state yields none.
 */
function accuracyContextLines(payload: PortfolioPayload | undefined): string[] {
  if (!payload) return [];
  const lines: string[] = [];
  const baseline = numberValue(payload.test_baseline_always_long_accuracy);
  if (baseline != null) {
    lines.push(`Always-long baseline ${formatPercent(baseline, { fromFraction: true })}`);
  }
  const interval = Array.isArray(payload.test_accuracy_ci95) ? (payload.test_accuracy_ci95 as unknown[]) : null;
  if (interval && interval.length === 2) {
    const low = numberValue(interval[0]);
    const high = numberValue(interval[1]);
    if (low != null && high != null) {
      lines.push(
        `95% CI ${formatPercent(low, { fromFraction: true })} to ${formatPercent(high, { fromFraction: true })}`,
      );
    }
  }
  const scored = numberValue(payload.scored_samples);
  const tested = numberValue(payload.test_samples);
  if (scored != null && tested != null) {
    lines.push(`Scored ${scored} of ${tested} test rows`);
  }
  return lines;
}

function deriveMetrics(payload: PortfolioPayload | undefined): Array<{ key: string; label: string; value: unknown }> {
  if (!payload) return [];
  const merged = {
    ...(recordValue(payload.totals) ?? {}),
    ...(recordValue(payload.summary) ?? {}),
  };
  for (const [key, value] of Object.entries(payload)) {
    if (Object.keys(merged).length >= 8) break;
    if (isMetricValue(value) && !isLowSignalKey(key)) merged[key] = value;
  }
  return Object.entries(merged)
    .filter(([, value]) => isMetricValue(value))
    .slice(0, 8)
    .map(([key, value]) => ({ key, label: humanLabel(key), value }));
}

function buildParams(
  code: string,
  state: {
    symbols: string;
    targetText: string;
    live: boolean;
    mode: string;
    account: string;
    capital: string;
    entry: string;
    stop: string;
    target: string;
    blak: BlakInputs;
    cash: string;
    cashAccount: string;
    horizon: string;
    mlsigModel: MlsigModelOptions;
    side: string;
    riskPct: string;
    winRate: string;
    btfw: BtfwInputs;
    shockDraft: StressShockDraft;
  },
): Record<string, unknown> {
  const symbols = splitSymbols(state.symbols);
  switch (code) {
    case "MGN": {
      // MGN#5: only what the user typed is sent; blanks keep the backend's recorded/PORT cash.
      const out: Record<string, unknown> = {};
      const amount = optionalNumber(state.cash);
      if (amount !== undefined) out.cash = amount;
      const account = state.cashAccount.trim();
      if (account) out.account = account;
      return out;
    }
    case "BLAK":
      return {
        symbols,
        live: state.live,
        window: state.blak.window,
        tau: state.blak.tau,
        delta: state.blak.delta,
        views_text: state.blak.views,
        // BLAK#5: optional SYMBOL:USD overrides; the engine parses the text and
        // refuses a malformed value, a blank field means provider market caps.
        market_caps: state.blak.marketCaps,
      };
    case "MARS":
      // No live key: the backend defaults to live ETF proxies (see supportsLive above).
      return { symbols };
    case "BMTX":
      // Live backtest matrix — without this the backend always served the
      // reference template (`_matrix_template`) and the live path was dead.
      return { symbols, live_backtest: state.live };
    case "BTUNE":
      // Live parameter sweep — same dead-path issue as BMTX.
      return { live_backtest: state.live };
    case "MLSIG":
      // MODEL sends live_ml=false (no live fit, the backend says so); LIVE trains
      // on live OHLCV. label_horizon is the bar count the target is built from.
      return { live_ml: state.live, label_horizon: num(state.horizon, 1), ...mlsigModelParams(state.mlsigModel) };
    case "PORT_OPT":
      return { symbols, mode: state.mode, live: state.live, days: 756 };
    case "RPAR":
      return { symbols, method: state.mode, live_risk: state.live, model: !state.live };
    case "REBA":
      return {
        targets: parseTargets(state.targetText),
        // A blank or invalid capital is omitted, never replaced by a silent 100000.
        max_notional: optionalNumber(state.capital),
        // G3: wire the MODEL/LIVE toggle to reba.py's live_portfolio mode.
        // Explicit `false` keeps the model path (unchanged default).
        live_portfolio: state.live,
      };
    case "STRS":
      // custom: the typed shock vector (percent / 100 fractions); blank rows are not sent.
      if (state.mode === "custom") {
        return { action: "custom", refresh_prices: state.live, ...strsCustomParams(state.shockDraft) };
      }
      return { action: state.mode, refresh_prices: state.live };
    case "PVAR":
      return { confidence: 0.95, max_positions: 12, live_risk: state.live };
    case "PCAS":
      return { live: state.live, live_prices: state.live, include_legacy: true };
    case "PSC": {
      // Only what the user typed is sent; blanks fall to the backend's real
      // defaults (live price / portfolio value) or its input request (stop).
      // Risk and win rate are typed in percent and sent as fractions.
      const out: Record<string, unknown> = { side: state.side === "SHORT" ? "SHORT" : "LONG" };
      const risk = pscTyped(state.riskPct);
      if (risk !== undefined) out.risk_pct = typeof risk === "number" ? risk / 100 : risk;
      const fields = { account: state.account, entry: state.entry, stop: state.stop, target: state.target };
      for (const [key, raw] of Object.entries(fields)) {
        const value = pscTyped(raw);
        if (value !== undefined) out[key] = value;
      }
      const winRate = pscTyped(state.winRate);
      if (winRate !== undefined) out.win_rate = typeof winRate === "number" ? winRate / 100 : winRate;
      return out;
    }
    case "PORT_WHATIF": {
      // Quantity and cost are sent only when typed; a blank value is never
      // replaced by a placeholder (the backend answers needs_input instead).
      const out: Record<string, unknown> = {};
      const quantity = optionalNumber(state.account);
      if (quantity !== undefined) out.quantity = quantity;
      const cost = optionalNumber(state.entry);
      if (cost !== undefined) out.cost = cost;
      return out;
    }
    case "BTFW": {
      // BTFW#3: only what the user typed is sent (blank keeps the handler default). A typed
      // value that does not parse is sent as the trimmed text, so the backend names it.
      const out: Record<string, unknown> = { live: state.live, strategy_id: state.btfw.strategy };
      out.window_length = state.btfw.window;
      const trainPct = pscTyped(state.btfw.trainPct);
      if (trainPct !== undefined) out.train_pct = trainPct;
      const walkSteps = pscTyped(state.btfw.walkSteps);
      if (walkSteps !== undefined) out.walk_steps = walkSteps;
      return out;
    }
    default:
      return {};
  }
}

function splitSymbols(raw: string): string[] {
  return raw
    .split(/[,\s]+/)
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
}

/** BLAK#5: the pane's typed prior inputs (strings until the backend validates them). */
interface BlakInputs {
  window: string;
  tau: string;
  delta: string;
  views: string;
  marketCaps: string;
}

/** Lookback windows the BLAK seed declares (calendar days in blak.py). */
const BLAK_WINDOWS = ["180d", "1Y", "2Y", "5Y"] as const;

/** BTFW#3: typed walk-forward controls. Values mirror the manifest options. */
interface BtfwInputs {
  strategy: string;
  window: string;
  trainPct: string;
  walkSteps: string;
}
const BTFW_STRATEGIES = ["sma_crossover", "rsi_meanrev", "buy_and_hold"] as const;
const BTFW_WINDOWS = ["30d", "90d", "180d", "1Y", "2Y", "3Y"] as const;

function parseTargets(raw: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of raw.split(",")) {
    const [symbol, value] = part.split(":").map((s) => s.trim());
    if (!symbol || !value) continue;
    const pct = Number(value);
    // Keep EXPLICIT zero targets: "SPY:60, QQQ:0" is a full-exit instruction
    // for QQQ, not an omitted symbol. Dropping it silently re-normalized the
    // book to SPY 100% (the user's liquidation intent vanished).
    if (Number.isFinite(pct) && pct >= 0) out[symbol.toUpperCase()] = pct / 100;
  }
  return out;
}

// G3: REBA order-list export columns — the exact broker-shaped fields
// reba.py emits for both the model and live_portfolio paths. Rows are
// `orders + liquidations` (the shared Matrix rows), so both are covered.
const REBA_ORDER_CSV_COLUMNS: GridCsvColumn<Row>[] = [
  { key: "symbol", header: "Symbol", value: (row) => row.symbol },
  { key: "action", header: "Action", value: (row) => row.action },
  { key: "quantity", header: "Quantity", value: (row) => row.quantity },
  { key: "price", header: "Price", value: (row) => row.price },
  { key: "notional_delta", header: "Notional delta", value: (row) => row.notional_delta },
  { key: "current_weight_pct", header: "Current weight %", value: (row) => row.current_weight_pct },
  { key: "target_weight_pct", header: "Target weight %", value: (row) => row.target_weight_pct },
  { key: "drift_pct", header: "Drift %", value: (row) => row.drift_pct },
];

/** CSV of the REBA order preview (BUY/SELL deltas + liquidations). */
export function buildRebaOrdersCsv(rows: Row[]): string {
  return buildGridCsv(REBA_ORDER_CSV_COLUMNS, rows);
}

// Flagship metrics for the hero KPI, most meaningful first. The backend
// summaries are heterogeneous (RPAR leads with `symbols`, a COUNT), so
// picking the first numeric field rendered "5.00" instead of portfolio vol.
const HERO_METRIC_PREFERENCE = [
  "portfolio_vol",
  "total_return",
  "return",
  "total_pnl",
  "pnl",
  "sharpe",
  "vol",
];

function heroValue(metrics: Array<{ key: string; label: string; value: unknown }>): string {
  for (const key of HERO_METRIC_PREFERENCE) {
    const metric = metrics.find(
      (candidate) => candidate.key.toLowerCase() === key && typeof candidate.value === "number",
    );
    if (metric) return formatSmart(metric.key, metric.value);
  }
  const first = metrics.find((metric) => typeof metric.value === "number") ?? metrics[0];
  return first ? formatSmart(first.key, first.value) : formatMissing;
}

function formatSmart(key: string, value: unknown): string {
  if (value == null || value === "") return formatMissing;
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "yes" : "no";
  // Nested dicts (e.g. BTUNE rows[].params = {fast: 5, slow: 30}) must render
  // as a readable `k=v` summary — never "[object Object]".
  if (typeof value === "object") {
    if (Array.isArray(value)) return value.map((entry) => String(entry)).join(", ");
    return formatObjectSummary(value as Record<string, unknown>);
  }
  if (typeof value !== "number" || !Number.isFinite(value)) return String(value);
  const k = key.toLowerCase();
  // Epoch timestamps (LOTS `opened_at` ships UNIX seconds) must not fall
  // through to the compact-number formatter ("1.74B").
  if (isDateKey(k)) {
    const iso = formatEpochDate(value);
    if (iso) return iso;
  }
  if (k.includes("pct") || k.includes("percent")) return formatPercent(value);
  // UI-4: a bare weight has no declared unit (a fraction in rpar / pcas /
  // port_opt, percent x100 in pvar under the same key), so it is never guessed
  // from magnitude. It shows the raw number; percent comes from the explicit
  // *_pct siblings (weight_pct, target_weight_pct, ...).
  if (k === "weight" || k.endsWith("_weight") || k.includes("fraction")) {
    return value.toFixed(4);
  }
  // HNT-04: the return/vol/rate/alpha family is a FRACTION by backend
  // contract (bmtx/btune total_return = final equity / initial − 1, rpar
  // portfolio_vol, tlh tax rates, psc win_rate). The old magnitude
  // heuristic (|v| ≤ 2 → fraction) read multi-year/crypto returns > 2 as
  // already-percent and rendered them 100× small. Percent-unit fields carry
  // an explicit pct/percent suffix and were handled above.
  if (k.includes("return") || k.includes("vol") || k.includes("rate") || k.includes("alpha")) {
    return formatPercent(value, { fromFraction: true });
  }
  if (
    k.includes("pnl") ||
    k.includes("notional") ||
    k.includes("market_value") ||
    k.includes("cash") ||
    k.includes("equity") ||
    k.includes("account") ||
    k.includes("dollar") ||
    k.includes("cost")
  ) {
    // A generic Hub payload names no currency for these amounts, so they are plain numbers:
    // never converted to the display currency and never given a symbol they may not have.
    return Math.abs(value) >= 100000 ? formatCompactNumber(value) : formatNumber(value, 2);
  }
  if (k.includes("price") || k === "entry" || k === "stop" || k === "target") return formatPrice(value);
  if (Math.abs(value) >= 1000000) return formatCompactNumber(value);
  return formatNumber(value, Math.abs(value) < 10 && value % 1 !== 0 ? 4 : 2);
}

/** Compact `key=value, key=value` summary for a nested dict cell. */
function formatObjectSummary(record: Record<string, unknown>): string {
  const entries = Object.entries(record);
  if (!entries.length) return "—";
  return entries
    .map(([entryKey, entryValue]) => {
      const scalar =
        entryValue == null
          ? formatMissing
          : typeof entryValue === "object"
            ? "[…]"
            : String(entryValue);
      return `${entryKey}=${scalar}`;
    })
    .join(", ");
}

/**
 * Date-ish field names whose numeric values are epoch timestamps. Kept to
 * explicit suffixes so magnitude fields (e.g. `weight`, `notional`) are never
 * re-interpreted as dates.
 */
function isDateKey(key: string): boolean {
  return (
    key === "date" ||
    key === "datetime" ||
    key === "timestamp" ||
    key === "as_of" ||
    key.endsWith("_at") ||
    key.endsWith("_date") ||
    key.endsWith("_ts") ||
    key.endsWith("_time")
  );
}

/** Epoch seconds (10-digit) or milliseconds (13-digit) → ISO `YYYY-MM-DD`. */
function formatEpochDate(value: number): string | null {
  if (!Number.isFinite(value)) return null;
  const ms = Math.abs(value) >= 1e12 ? value : value * 1000;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  const year = date.getUTCFullYear();
  if (year < 1990 || year > 2200) return null;
  return date.toISOString().slice(0, 10);
}

function humanLabel(key: string): string {
  return key
    .replace(/_/g, " ")
    .replace(/\bpct\b/gi, "%")
    .replace(/\bvar\b/gi, "VaR")
    .replace(/\bpnl\b/gi, "P&L")
    .replace(/\b([a-z])/g, (m) => m.toUpperCase());
}

function arrayOfRecords(value: unknown): Row[] {
  if (!Array.isArray(value)) return [];
  return value.filter((row): row is Row => row != null && typeof row === "object" && !Array.isArray(row));
}

function recordValue(value: unknown): Row | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Row;
}

function isMetricValue(value: unknown): boolean {
  return ["string", "number", "boolean"].includes(typeof value) && value !== "";
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** A typed number, or undefined for a blank/invalid field (never a default). */
export function optionalNumber(raw: string): number | undefined {
  if (raw.trim() === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * A PSC field as typed: a number when it parses, the trimmed text when it does
 * not (the backend then names the field as not a number), undefined when blank.
 * A typed value is never dropped or replaced by a default.
 */
function pscTyped(raw: string): number | string | undefined {
  if (raw.trim() === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : raw.trim();
}

function num(raw: string, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function scale(value: number, min: number, max: number, low: number, high: number): number {
  if (max === min) return (low + high) / 2;
  return low + ((value - min) / (max - min)) * (high - low);
}

function isLowSignalKey(key: string): boolean {
  return [
    "methodology",
    "field_dictionary",
    "next_actions",
    "warnings",
    "sources",
    "metadata",
    "live_fetch_errors",
    "status",
    "reason",
    "error",
    "message",
  ].includes(key);
}

// ── Honesty: shared data-quality classification (H1) ──────────────────────

type PortfolioDataModeKind = "live" | "modeled" | "sample" | "degraded";

// L8: exported so the specialized `functions/portfolio/*` panes share the
// exact same classifier + badge (single source of truth). Behavior of this
// pane is unchanged.
export interface PortfolioDataQuality {
  mode: PortfolioDataModeKind;
  /** Short human reason (fallback_reason / source_mode / status) if known. */
  reason?: string;
}

// Free-text provider `sources[]` names: match ONLY unambiguous synthetic
// markers. "reference" is DELIBERATELY excluded here — a legitimate live
// provider source can legitimately contain it (e.g. a security-master
// "*_reference_*"), and matching it would falsely brand real data "MODEL".
// "reference" is still detected, but only on the CONTROLLED enum fields
// (status / data_mode / return_data_state) below, where the value space is
// fixed and unambiguous.
// "placeholder" is unambiguous: BTFW's no-run payload ships
// `sources:["placeholder_no_backtest_run"]` (plus `status:"placeholder"`),
// which previously escaped every pattern and rendered badge-less.
const SYNTHETIC_SOURCE_RE = /model|template|synthetic|sample|placeholder/i;

/**
 * Classify a portfolio payload as live / modeled / sample / degraded by
 * reading the HETEROGENEOUS "not-fully-live" signals the 20 backends emit.
 * One shared classifier ⇒ one shared badge covering every code:
 *
 *   - `status` ∈ {reference, modeled, provider_unavailable, empty}
 *   - `data_mode` ("modeled" / "delayed_reference")
 *   - `source_mode` containing model/reference/template
 *   - `return_data_state` ("synthetic_fallback")
 *   - `fallback === true` / `fallback_reason`
 *   - `metadata.degraded` / `metadata.fallback` / `metadata.live === false`
 *   - `is_placeholder === true` or a status/source containing "placeholder"
 *   - any free-text `sources[]` entry matching /model|template|synthetic|sample|placeholder/i
 *     (NOT "reference" — ambiguous in provider names; only the controlled
 *     `status`/`data_mode`/`return_data_state` enums detect "reference")
 *
 * "sample" is reserved for explicitly sample/template payloads; everything
 * else non-live is "modeled", with "degraded" for partial-live (provider
 * unavailable / metadata-degraded but no explicit model signal).
 */
export function portfolioDataMode(
  payload: PortfolioPayload | undefined,
  metadata: Record<string, unknown> | undefined,
  sources: string[] | undefined,
): PortfolioDataQuality {
  const status = String(payload?.status ?? "").toLowerCase();
  const dataMode = String(payload?.data_mode ?? "").toLowerCase();
  const sourceMode = String(payload?.source_mode ?? "").toLowerCase();
  const returnState = String(payload?.return_data_state ?? "").toLowerCase();
  const fallback = payload?.fallback === true;
  const fallbackReason = typeof payload?.fallback_reason === "string" ? payload.fallback_reason : "";
  const metaDegraded = metadata?.degraded === true || metadata?.fallback === true;
  // Explicit backend admission that the payload is not live (e.g. MGN's
  // sample margin book declares metadata.live = false). Treated as modeled
  // unless the status already says the provider is unavailable — that case
  // is "degraded" (partial live), not a model.
  const metaNotLive = metadata?.live === false;
  const isPlaceholder = payload?.is_placeholder === true;
  const syntheticSource = (sources ?? []).find((s) => SYNTHETIC_SOURCE_RE.test(s));

  // Explicit sample / template / placeholder wins as "sample".
  const sampleSignal =
    isPlaceholder ||
    /sample|template|placeholder/.test(sourceMode) ||
    /sample|template|placeholder/.test(status) ||
    (syntheticSource ? /sample|template|placeholder/i.test(syntheticSource) : false);
  if (sampleSignal) {
    return {
      mode: "sample",
      reason: fallbackReason || sourceMode || syntheticSource || status || undefined,
    };
  }

  // Synthetic / modeled returns or computed-from-model covariance.
  const modeledSignal =
    returnState === "synthetic_fallback" ||
    dataMode === "modeled" ||
    /model|reference/.test(sourceMode) ||
    status === "reference" ||
    status === "modeled" ||
    fallback ||
    (metaNotLive && status !== "provider_unavailable") ||
    Boolean(syntheticSource);
  if (modeledSignal) {
    return {
      mode: "modeled",
      reason: fallbackReason || dataMode || sourceMode || returnState || syntheticSource || status || undefined,
    };
  }

  // Partial-live: provider unavailable / delayed reference / metadata degraded
  // without an explicit model signal.
  const degradedSignal =
    metaDegraded ||
    status === "provider_unavailable" ||
    dataMode === "delayed_reference";
  if (degradedSignal) {
    return {
      mode: "degraded",
      reason: fallbackReason || (status === "provider_unavailable" ? "provider unavailable" : dataMode) || undefined,
    };
  }

  return { mode: "live" };
}

/**
 * Prominent shared data-quality badge. Mirrors WEI's ModelDataBadge tone.
 * Silent when the data is genuinely live; otherwise warns that the figures
 * are illustrative (modeled / sample) or only partially live (degraded).
 */
export function PortfolioDataBadge({ quality }: { quality: PortfolioDataQuality }) {
  if (quality.mode === "live") return null;
  const degraded = quality.mode === "degraded";
  const headline = degraded ? "PARTIAL LIVE DATA" : "SAMPLE/MODEL DATA";
  const detail = degraded
    ? "some values are not from the live provider — they may be missing or delayed."
    : "not a live market; values are illustrative.";
  const title = quality.reason ? `${headline} — ${quality.reason}` : headline;
  return (
    <div
      className={`portx-data-badge${degraded ? " portx-data-badge--degraded" : ""}`}
      role="status"
      data-testid="portx-data-badge"
      data-mode={quality.mode}
      aria-label={`${headline} — ${detail}`}
      title={title}
    >
      <span className="portx-data-badge__dot" aria-hidden />
      <strong>{headline}</strong>
      <span className="u-text-secondary">{detail}</span>
      {quality.reason ? (
        <span className="portx-data-badge__reason u-text-secondary">· {quality.reason}</span>
      ) : null}
    </div>
  );
}

// ── Display: sign tone for financial numerics (D1) ────────────────────────

// Keys whose sign carries meaning (P&L / return / drawdown / alpha / …).
// Neutral metrics (weight, vol, price, count, ratio) are deliberately
// excluded so they never render red/green.
const SIGN_MEANINGFUL_RE =
  /pnl|return|alpha|delta|drawdown|surprise|notional|effect|gain|loss|contribution/i;

/**
 * Returns a sign-tone utility class for a sign-meaningful numeric key, or
 * undefined for neutral keys / non-numeric / zero values. "contribution" is
 * matched but `risk_contribution_pct` / `component_*` are weight-like, so
 * exclude the risk-contribution family explicitly.
 */
function signToneClass(key: string, value: unknown): string | undefined {
  const n = numberValue(value);
  if (n == null || n === 0) return undefined;
  const k = key.toLowerCase();
  if (!SIGN_MEANINGFUL_RE.test(k)) return undefined;
  // Risk-contribution / component-risk are non-negative weight-like shares,
  // not directional P&L — keep them neutral.
  if (/risk_contribution|component_pct|risk_contribution_pct/.test(k)) return undefined;
  return n < 0 ? "u-text-negative" : "u-text-positive";
}

/* ── Analytics hub ──────────────────────────────────────────────────
 * One tab row over existing portfolio codes: Overview, Benchmark,
 * Optimization, Rebased, Drawdowns and Rolling. The hub is a layout: the
 * ledger NAV, TWR, drawdown and rolling series come from PNAV (one request),
 * the Optimization tab reads PORT_OPT's METHODS run only while that tab is
 * open, and no new calculation lives here. */

type HubTabId = "overview" | "benchmark" | "optimization" | "rebased" | "drawdowns" | "rolling";
const HUB_TABS: { id: HubTabId; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "benchmark", label: "Benchmark" },
  { id: "optimization", label: "Optimization" },
  { id: "rebased", label: "Rebased" },
  { id: "drawdowns", label: "Drawdowns" },
  { id: "rolling", label: "Rolling" },
];
const HUB_TAB_IDS: HubTabId[] = HUB_TABS.map((tab) => tab.id);
const HUB_DEFAULT_BENCHMARK = "SPY";
const HUB_BENCHMARK_DEBOUNCE_MS = 400;
const HUB_SOURCE = "local tax-lot ledger · yfinance daily closes";
const HUB_OPT_SECTIONS = [
  "max_sharpe",
  "min_volatility",
  "risk_parity",
  "hrp",
  "inverse_vol",
  "max_diversification",
  "equal_weight",
  "min_tracking_error",
  "cvar",
] as const;
const HUB_OPT_LABELS: Record<string, string> = {
  max_sharpe: "Max Sharpe",
  min_volatility: "Min vol",
  risk_parity: "Risk parity",
  hrp: "HRP",
  inverse_vol: "Inverse vol",
  max_diversification: "Max diversification",
  equal_weight: "Equal weight",
  min_tracking_error: "Min tracking error",
  cvar: "Min CVaR",
};

interface HubOptPayload {
  status?: string;
  reason?: string;
  covariance_model?: string;
  summary?: Row;
  [key: string]: unknown;
}

interface HubMethodRow {
  key: string;
  method: string;
  ret: number | null;
  vol: number | null;
  sharpe: number | null;
  te: number | null;
}

interface HubRelativeRow {
  metric: string;
  value: number | null;
  display: string;
}

/**
 * Relative-risk metrics in the order the table shows them. Alpha, tracking error and the
 * capture ratios are fractions in the PNAV payload and are shown as percent; beta and the
 * information ratio are unitless. Any other key in the payload (for example the
 * `insufficient` flag) is not a metric and is left out.
 */
const HUB_RELATIVE_METRICS: { key: string; label: string; format: "pct" | "num" | "count" }[] = [
  { key: "alpha_annual", label: "Alpha (annual)", format: "pct" },
  { key: "beta", label: "Beta", format: "num" },
  { key: "r_squared", label: "R squared", format: "num" },
  { key: "tracking_error", label: "Tracking error (annual)", format: "pct" },
  { key: "information_ratio", label: "Information ratio", format: "num" },
  { key: "up_capture", label: "Up capture", format: "pct" },
  { key: "down_capture", label: "Down capture", format: "pct" },
  { key: "n_aligned", label: "Aligned days", format: "count" },
];

function hubRelativeRows(relative: PnavReport["relative"]): HubRelativeRow[] {
  // The payload marks too few aligned days with `insufficient`; no metric is shown then.
  if (!relative || relative.insufficient === true) return [];
  return HUB_RELATIVE_METRICS.map(({ key, label, format }) => {
    const value = hubFinite(relative[key]);
    let display: string;
    if (format === "pct") display = hubPct(value);
    else if (format === "count") display = value == null ? formatMissing : String(Math.round(value));
    else display = hubNum(value, 3);
    return { metric: label, value, display };
  });
}

function hubPct(value: number | null | undefined, signed = false): string {
  if (value == null || !Number.isFinite(value)) return formatMissing;
  return formatPercent(value, { fromFraction: true, digits: 2, signed });
}

function hubNum(value: number | null | undefined, digits = 2): string {
  return value == null || !Number.isFinite(value) ? formatMissing : formatNumberFixed(value, digits);
}

function hubFinite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function hubTone(value: number | null | undefined): string {
  if (value == null || value === 0 || !Number.isFinite(value)) return "";
  return value < 0 ? "u-text-negative" : "u-text-positive";
}

/** StatCard tone for a signed figure; a missing figure stays neutral, never coloured. */
function hubStatTone(value: number | null | undefined): "positive" | "negative" | "neutral" {
  if (value == null || value === 0 || !Number.isFinite(value)) return "neutral";
  return value < 0 ? "negative" : "positive";
}

function hubRecord(value: unknown): Row | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Row;
}

function HubSectionHead({ title, meta }: { title: string; meta?: string }) {
  return (
    <header className="port-section-head">
      <div>
        <h3>{title}</h3>
        {meta ? <span className="portfolio-analytics-muted">{meta}</span> : null}
      </div>
    </header>
  );
}

const HUB_PERIOD_COLUMNS: DataGridColumn<PnavPeriod>[] = [
  { key: "label", header: "Period", width: 120, render: (row) => row.label },
  {
    key: "portfolio",
    header: "Portfolio",
    width: 120,
    align: "right",
    numeric: true,
    render: (row) => <span className="portfolio-analytics-num">{hubPct(row.portfolio, true)}</span>,
  },
  {
    key: "benchmark",
    header: "Benchmark",
    width: 120,
    align: "right",
    numeric: true,
    render: (row) => <span className="portfolio-analytics-num">{hubPct(row.benchmark, true)}</span>,
  },
  {
    key: "excess",
    header: "Excess",
    width: 120,
    align: "right",
    numeric: true,
    render: (row) => (
      <span className={`portfolio-analytics-num ${hubTone(row.excess)}`}>{hubPct(row.excess, true)}</span>
    ),
  },
];

const HUB_DRAWDOWN_COLUMNS: DataGridColumn<PnavDrawdown>[] = [
  { key: "peak", header: "Peak", width: 110, render: (row) => <span className="portfolio-analytics-num">{row.peak}</span> },
  { key: "trough", header: "Trough", width: 110, render: (row) => <span className="portfolio-analytics-num">{row.trough}</span> },
  {
    key: "recovery",
    header: "Recovered",
    width: 110,
    render: (row) => <span className="portfolio-analytics-num">{row.recovery ?? "open"}</span>,
  },
  {
    key: "depth",
    header: "Depth",
    width: 100,
    align: "right",
    numeric: true,
    render: (row) => <span className="portfolio-analytics-num u-text-negative">{hubPct(row.depth)}</span>,
  },
  {
    key: "length",
    header: "Length (days)",
    width: 110,
    align: "right",
    numeric: true,
    render: (row) => <span className="portfolio-analytics-num">{row.length_days}</span>,
  },
];

const HUB_RELATIVE_COLUMNS: DataGridColumn<HubRelativeRow>[] = [
  { key: "metric", header: "Metric", width: 240, render: (row) => row.metric },
  {
    key: "value",
    header: "Value",
    width: 140,
    align: "right",
    numeric: true,
    render: (row) => <span className="portfolio-analytics-num">{row.display}</span>,
  },
];

const HUB_METHOD_COLUMNS: DataGridColumn<HubMethodRow>[] = [
  { key: "method", header: "Method", width: 180, render: (row) => row.method },
  {
    key: "ret",
    header: "Return (ex-ante)",
    width: 140,
    align: "right",
    numeric: true,
    render: (row) => <span className={`portfolio-analytics-num ${hubTone(row.ret)}`}>{hubPct(row.ret, true)}</span>,
  },
  {
    key: "vol",
    header: "Vol",
    width: 110,
    align: "right",
    numeric: true,
    render: (row) => <span className="portfolio-analytics-num">{hubPct(row.vol)}</span>,
  },
  {
    key: "sharpe",
    header: "Sharpe",
    width: 100,
    align: "right",
    numeric: true,
    render: (row) => <span className="portfolio-analytics-num">{hubNum(row.sharpe)}</span>,
  },
  {
    key: "te",
    header: "Tracking error",
    width: 130,
    align: "right",
    numeric: true,
    render: (row) => <span className="portfolio-analytics-num">{hubPct(row.te)}</span>,
  },
];

export function PortfolioAnalyticsHubPane({ code }: FunctionPaneProps) {
  const [benchmarkInput, setBenchmarkInput] = usePersistentString(
    "portfolio.hub.benchmark",
    HUB_DEFAULT_BENCHMARK,
  );
  // Requests follow the settled benchmark, not each keystroke (no partial symbols sent to yfinance).
  const typedBenchmark = benchmarkInput.trim().toUpperCase() || HUB_DEFAULT_BENCHMARK;
  const benchmark = useDebouncedValue(typedBenchmark, HUB_BENCHMARK_DEBOUNCE_MS);
  const [tab, setTab] = usePersistentOption<HubTabId>("portfolio.hub.tab", HUB_TAB_IDS, "overview");
  const pnavParams = useMemo(() => ({ benchmark }), [benchmark]);
  const pnav = useFunction<PnavReport>({ code: "PNAV", params: pnavParams });
  const report = pnav.data?.data;
  const points = useMemo(() => report?.series?.points ?? [], [report]);
  const universe = useMemo(() => report?.ledger?.symbols ?? [], [report]);
  const universeKey = universe.join(",");
  const optParams = useMemo(
    () => ({
      symbols: universeKey ? universeKey.split(",") : [],
      mode: "methods",
      live: true,
      days: 756,
      risk_free: 0.04,
      risk_model: "ledoit_wolf",
      benchmark,
    }),
    [universeKey, benchmark],
  );
  const optEnabled = tab === "optimization" && universe.length >= 2;
  const opt = useFunction<HubOptPayload>({ code: "PORT_OPT", params: optParams, enabled: optEnabled });

  const asOf = report?.as_of ?? null;

  let body: ReactNode;
  if (pnav.state === "idle" || pnav.state === "loading") {
    body = (
      <div className="portfolio-analytics-loading" aria-busy="true">
        <Skeleton height={70} />
        <Skeleton height={180} />
      </div>
    );
  } else if (pnav.state === "error") {
    body = (
      <div role="status">
        <Empty
          title="Function error"
          body={pnav.error?.message ?? formatMissing}
          icon="!"
          action={
            <button type="button" className="btn" onClick={pnav.refetch}>
              Retry
            </button>
          }
        />
      </div>
    );
  } else if (!report || report.status !== "ok") {
    body = (
      <div role="status">
        <Empty
          title={report?.status === "empty_ledger" ? "No ledger positions" : "Not enough priced history"}
          body={
            report?.reason ??
            "The analytics hub reads the local tax-lot ledger. Record lots with LOTS and price history will fill the tabs."
          }
          icon="∅"
        />
      </div>
    );
  } else {
    body = (
      <HubTabBody
        tab={tab}
        report={report}
        points={points}
        asOf={asOf}
        benchmark={benchmark}
        opt={opt}
        universe={universe}
      />
    );
  }

  return (
    <div className="portfolio-analytics-host">
      <Pane>
        <PaneHeader
          code={code.toUpperCase()}
          title="Analytics Hub"
          subtitle="Overview, benchmark, optimisation, rebased growth, drawdowns and rolling risk over one ledger"
          trailing={
            <FunctionControlGroup>
              <label className="portfolio-control-field" htmlFor={`hub-${code}-benchmark`}>
                <span>Benchmark</span>
                <input
                  id={`hub-${code}-benchmark`}
                  value={benchmarkInput}
                  onChange={(event) => setBenchmarkInput(event.target.value.toUpperCase())}
                  spellCheck={false}
                  title="Benchmark index for the hub (yfinance daily closes)"
                />
              </label>
              <LoadStatePill state={pnav.state} status={report?.status ?? pnav.data?.status ?? "ok"} />
            </FunctionControlGroup>
          }
        />
        <PaneBody className="portfolio-analytics-body">
          {report?.status === "ok" ? (
            <Tabs
              items={HUB_TABS}
              active={tab}
              onChange={(id) => setTab(id as HubTabId)}
              ariaLabel="Analytics hub sections"
              variant="segmented"
            />
          ) : null}
          {body}
        </PaneBody>
        <PaneFooter>
          <span>as of · {asOf ?? "—"}</span>
          <span>sources · {HUB_SOURCE}</span>
          <span>benchmark · {benchmark}</span>
        </PaneFooter>
      </Pane>
    </div>
  );
}

interface HubTabBodyProps {
  tab: HubTabId;
  report: PnavReport;
  points: PnavPoint[];
  asOf: string | null;
  benchmark: string;
  opt: OptState;
  universe: string[];
}

interface OptState {
  state: string;
  data?: { data?: HubOptPayload };
  error?: Error | null;
  refetch: () => void;
}

function HubTabBody({ tab, report, points, asOf, benchmark, opt, universe }: HubTabBodyProps) {
  const kpis = report.kpis;
  const windows = report.rolling?.windows ?? [];
  const rollingPoints = report.rolling?.points ?? [];
  const rollingMin = windows[0] ?? 63;

  if (tab === "overview") {
    return (
      <div className="u-grid-gap-12" role="tabpanel">
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 8 }}>
          <StatCard
            label="NAV"
            value={formatPnavAmount(kpis?.nav_last, kpis?.nav_currency)}
            caption={`Cost ${formatPnavAmount(kpis?.cost_basis_last, kpis?.nav_currency)}${kpis?.nav_currency === null ? " · no single currency" : ""}`}
          />
          <StatCard
            label="TWR since first trade"
            value={hubPct(kpis?.twr_total ?? null, true)}
            tone={hubStatTone(kpis?.twr_total)}
          />
          <StatCard label="CAGR" value={hubPct(kpis?.cagr ?? null, true)} />
          <StatCard label="Volatility (ann.)" value={hubPct(kpis?.vol_annual ?? null)} />
          <StatCard label="Sharpe" value={hubNum(kpis?.sharpe ?? null)} />
          <StatCard
            label="Max drawdown"
            value={hubPct(kpis?.max_drawdown ?? null)}
            tone={hubStatTone(kpis?.max_drawdown)}
            caption={`Now ${hubPct(kpis?.current_drawdown ?? null)}`}
          />
        </div>
        <TimeSeriesChart
          testId="hub-overview-chart"
          hidePresets
          hideValueModes
          series={overviewSeries(points, { view: "twr", showBenchmark: true, benchmarkLabel: benchmark })}
          title="Time-weighted return against the benchmark"
          subtitle={report.series?.basis}
          height={300}
          source={HUB_SOURCE}
          asOf={asOf}
          exportName="portfolio-hub-overview"
        />
      </div>
    );
  }

  if (tab === "benchmark") {
    const relative = hubRelativeRows(report.relative);
    return (
      <div className="u-grid-gap-12" role="tabpanel">
        <DataGrid
          ariaLabel="Portfolio against benchmark by period"
          columns={HUB_PERIOD_COLUMNS}
          rows={report.periods ?? []}
          rowKey={(row) => row.label}
          density="compact"
          empty={<span className="portfolio-analytics-muted">No period returns are available yet.</span>}
        />
        <section className="portfolio-table-panel">
          <HubSectionHead title="Relative risk" meta={`against ${benchmark} · daily returns`} />
          <DataGrid
            ariaLabel="Relative risk metrics against the benchmark"
            columns={HUB_RELATIVE_COLUMNS}
            rows={relative}
            rowKey={(row) => row.metric}
            density="compact"
            empty={<span className="portfolio-analytics-muted">Relative metrics need more priced days.</span>}
          />
        </section>
      </div>
    );
  }

  if (tab === "optimization") {
    return <HubOptimizationTab opt={opt} universe={universe} />;
  }

  if (tab === "rebased") {
    return (
      <div role="tabpanel">
        <TimeSeriesChart
          testId="hub-rebased-chart"
          hidePresets
          hideValueModes
          series={overviewSeries(points, { view: "rebased", showBenchmark: true, benchmarkLabel: benchmark })}
          title="Growth of 100"
          subtitle="Portfolio time-weighted index and the benchmark, both rebased to 100"
          height={340}
          source={HUB_SOURCE}
          asOf={asOf}
          exportName="portfolio-hub-rebased"
        />
      </div>
    );
  }

  if (tab === "drawdowns") {
    return (
      <div className="u-grid-gap-12" role="tabpanel">
        <TimeSeriesChart
          testId="hub-drawdown-chart"
          hidePresets
          hideValueModes
          series={overviewSeries(points, { view: "twr", showBenchmark: false, benchmarkLabel: benchmark })}
          lowerPane={{
            title: "Underwater (drawdown from peak)",
            series: underwaterSeries(points),
            refLines: [ZERO_LINE],
            valueFormat: { suffix: "%", multiplier: 100, decimals: 1 },
            height: 150,
          }}
          title="Time-weighted return and drawdown"
          height={220}
          source={HUB_SOURCE}
          asOf={asOf}
          exportName="portfolio-hub-drawdowns"
        />
        <DataGrid
          ariaLabel="Worst drawdown periods"
          columns={HUB_DRAWDOWN_COLUMNS}
          rows={report.drawdowns?.periods ?? []}
          rowKey={(row) => `${row.peak}-${row.trough}`}
          density="compact"
          empty={<span className="portfolio-analytics-muted">No drawdown deeper than zero in the priced history.</span>}
        />
      </div>
    );
  }

  // rolling
  return (
    <div className="u-grid-gap-12" role="tabpanel">
      <TimeSeriesChart
        testId="hub-rolling-vol"
        hidePresets
        hideValueModes
        series={rollingSeries(rollingPoints, "vol", windows)}
        title="Rolling volatility (annualised, %)"
        height={220}
        source={HUB_SOURCE}
        asOf={asOf}
        exportName="portfolio-hub-rolling-vol"
        emptyText={`Rolling risk needs at least ${rollingMin} priced days.`}
      />
      <TimeSeriesChart
        testId="hub-rolling-sharpe"
        hidePresets
        hideValueModes
        series={rollingSeries(rollingPoints, "sharpe", windows)}
        title="Rolling Sharpe (annualised)"
        height={220}
        source={HUB_SOURCE}
        asOf={asOf}
        exportName="portfolio-hub-rolling-sharpe"
        emptyText={`Rolling risk needs at least ${rollingMin} priced days.`}
      />
    </div>
  );
}

function HubOptimizationTab({ opt, universe }: { opt: OptState; universe: string[] }) {
  if (universe.length < 2) {
    return (
      <Empty
        title="Needs two or more ledger symbols"
        body="The optimisation tab optimises the symbols already held in the ledger. Record at least two holdings with LOTS."
        icon="∅"
      />
    );
  }
  if (opt.state === "idle" || opt.state === "loading") {
    return <Skeleton height={180} />;
  }
  if (opt.state === "error") {
    return (
      <Empty
        title="Optimizer error"
        body={opt.error?.message ?? formatMissing}
        icon="!"
        action={
          <button type="button" className="btn" onClick={opt.refetch}>
            Retry
          </button>
        }
      />
    );
  }
  const payload = opt.data?.data;
  const rows: HubMethodRow[] = HUB_OPT_SECTIONS.flatMap((key) => {
    const section = hubRecord(payload?.[key]);
    if (!section) return [];
    return [
      {
        key,
        method: HUB_OPT_LABELS[key] ?? key,
        ret: hubFinite(section.return),
        vol: hubFinite(section.vol),
        sharpe: hubFinite(section.sharpe),
        te: key === "min_tracking_error" ? hubFinite(section.tracking_error) : null,
      },
    ];
  });
  if (rows.length === 0) {
    return (
      <Empty
        title="No optimiser output"
        body={payload?.reason ?? "PORT_OPT returned no method weights for these holdings."}
        icon="∅"
      />
    );
  }
  const summary = hubRecord(payload?.summary);
  const lookback = summary?.lookback_calendar_days;
  const meta = [
    payload?.covariance_model ? `covariance ${String(payload.covariance_model)}` : null,
    lookback != null ? `lookback ${String(lookback)} calendar days` : null,
    "ex-ante, annualised",
    summary?.as_of ? `as of ${String(summary.as_of)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="u-grid-gap-12" role="tabpanel">
      <section className="portfolio-table-panel">
        <HubSectionHead title="Methods on the ledger universe" meta={meta} />
        <DataGrid
          ariaLabel="Optimiser methods on ledger holdings"
          columns={HUB_METHOD_COLUMNS}
          rows={rows}
          rowKey={(row) => row.key}
          density="compact"
        />
      </section>
      <div>
        <button type="button" className="btn btn--ghost" onClick={() => navigate("/fn/PORT_OPT")}>
          Open full optimizer
        </button>
      </div>
    </div>
  );
}

export default PortfolioAnalyticsPane;
