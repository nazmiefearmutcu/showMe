/**
 * GOAL - Goal Planning.
 *
 * Retirement and goal planner. Three sections: Retirement (percentile fan of the
 * seeded simulation, the deterministic path and the withdrawal phase), Goal (the
 * target in nominal terms, required monthly saving and funding without new saving)
 * and Assumptions (every input and its source). Inputs commit on Enter or blur, so
 * typing does not refetch per keystroke. Historical assumptions come from the SPY
 * proxy or from the user's own portfolio NAV. "Optimise for this return" hands the
 * return the goal needs to PORT_OPT. The simulation is labelled as such and no advice
 * is given.
 */
import { useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  DataGrid,
  Pane,
  PaneBody,
  PaneEmpty,
  PaneError,
  PaneFooter,
  PaneHeader,
  PaneLoading,
  StatCard,
  Tabs,
} from "@/design-system";
import type { DataGridColumn } from "@/design-system";
import { TimeSeriesChart } from "@/viz";
import { formatMissing, formatPercent } from "@/lib/format";
import { openFunctionTarget } from "@/lib/palette-actions";
import { useFunction } from "@/lib/useFunction";
import { LoadStatePill, FunctionControlGroup } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import { writeGoalHandoff } from "./goal-handoff";
import {
  DEFAULT_GOAL_INPUTS,
  GOAL_INPUT_LABELS,
  GOAL_RETURN_MODES,
  GOAL_RETURN_MODE_LABELS,
  fanSeries,
  goalRequestSource,
  parseGoalNumber,
  pathSeries,
  type GoalAssumption,
  type GoalInputKey,
  type GoalReport,
  type GoalReturnMode,
} from "./GOAL-model";

const TAB_IDS = ["retirement", "goal", "assumptions"] as const;
type TabId = (typeof TAB_IDS)[number];
const TABS: { id: TabId; label: string }[] = [
  { id: "retirement", label: "Retirement" },
  { id: "goal", label: "Goal" },
  { id: "assumptions", label: "Assumptions" },
];

const SOURCE_LINE = "User inputs; proxy-index or portfolio NAV history when selected";
const HISTORY_SUBTITLE: Record<GoalReturnMode, string> = {
  manual: "Manual return assumptions",
  proxy: "Proxy index return assumptions",
  nav: "Portfolio NAV return assumptions",
};
const PCT = { fromFraction: true, digits: 1 } as const;
/** Rates are typed and shown as percentages; the request still carries the fraction. */
const PERCENT_INPUTS: ReadonlySet<GoalInputKey> = new Set([
  "contribution_growth",
  "withdrawal_rate",
  "expected_return",
  "volatility",
  "inflation",
]);

function draftFor(value: number, percent: boolean): string {
  return percent ? String(Number((value * 100).toFixed(4))) : String(value);
}

function money(v: number | null | undefined): string {
  if (typeof v !== "number" || !Number.isFinite(v)) return formatMissing;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(v);
}

function pct(v: number | null | undefined): string {
  return formatPercent(v ?? null, PCT);
}

const ASSUMPTION_COLUMNS: DataGridColumn<GoalAssumption>[] = [
  { key: "name", header: "Assumption" },
  {
    key: "value",
    header: "Value",
    align: "right",
    numeric: true,
    // Every assumption row is a rate (returns, volatility, inflation, growth, withdrawal share).
    render: (r) => (r.value === null ? formatMissing : pct(r.value)),
  },
  { key: "source", header: "Source", sortable: false },
];

/** A labelled number field that commits on Enter or blur. Rates are shown and typed as percent. */
function NumberField({
  label,
  value,
  onCommit,
  percent = false,
}: {
  label: string;
  value: number;
  onCommit: (next: number) => void;
  percent?: boolean;
}) {
  const [draft, setDraft] = useState<string>(draftFor(value, percent));
  // Keep the draft in step with the committed value when it changes elsewhere.
  const [seen, setSeen] = useState(value);
  if (seen !== value) {
    setSeen(value);
    setDraft(draftFor(value, percent));
  }
  const commit = () => {
    const parsed = parseGoalNumber(draft);
    const next = parsed === null ? null : percent ? parsed / 100 : parsed;
    if (next === null || Math.abs(next - value) < 1e-12) {
      setDraft(draftFor(value, percent));
      return;
    }
    onCommit(next);
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") commit();
  };
  const shownLabel = percent ? `${label} (%)` : label;
  return (
    <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12 }}>
      <span>{shownLabel}</span>
      <input
        aria-label={shownLabel}
        type="text"
        inputMode="decimal"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={onKey}
        style={{ width: 110, fontVariantNumeric: "tabular-nums", textAlign: "right" }}
      />
    </label>
  );
}

export function GOALPane({ code }: FunctionPaneProps) {
  const [tab, setTab] = usePersistentOption<TabId>("goal.tab", TAB_IDS, "retirement");
  const [inputs, setInputs] = useState<Record<GoalInputKey, number>>({
    ...DEFAULT_GOAL_INPUTS,
  });
  const [source, setSource] = usePersistentOption<GoalReturnMode>(
    "goal.source",
    GOAL_RETURN_MODES,
    "manual",
  );
  const [handoffNote, setHandoffNote] = useState<string | null>(null);

  const params = useMemo(
    () => ({ ...inputs, ...goalRequestSource(source), proxy: "SPY" }),
    [inputs, source],
  );
  const { state, data, error, refetch } = useFunction<GoalReport>({ code: "GOAL", params });
  const report = data?.data as GoalReport | undefined;
  const asOf = report?.as_of ?? null;
  const sourceLine = `${SOURCE_LINE}${asOf ? ` · as of ${asOf}` : ""}`;
  const startYear = new Date().getUTCFullYear();
  const requiredReturn = report?.goal?.required_annual_return_no_new_saving ?? null;
  /** What the run actually used: a failed NAV or proxy falls back, and the subtitle says so. */
  const usedHistory: GoalReturnMode =
    report?.return_source === "historical" && report.history_source
      ? report.history_source === "nav"
        ? "nav"
        : "proxy"
      : "manual";

  const optimiseForReturn = () => {
    if (requiredReturn === null) return;
    const stored = writeGoalHandoff({
      source: "GOAL",
      targetReturn: requiredReturn,
      horizonYears: inputs.goal_years,
      goalNominal: report?.goal?.target_nominal ?? null,
      asOf,
    });
    if (!stored) {
      setHandoffNote("Browser storage is blocked, so the return cannot be passed to the optimiser.");
      return;
    }
    openFunctionTarget("PORT_OPT");
  };

  const setInput = (key: GoalInputKey) => (next: number) =>
    setInputs((prev) => ({ ...prev, [key]: next }));

  const fan = useMemo(
    () => fanSeries(report?.monte_carlo?.bands, startYear),
    [report, startYear],
  );
  const detPath = useMemo(
    () =>
      pathSeries(
        report?.retirement?.deterministic_path,
        startYear,
        "det",
        "Deterministic (expected return)",
      ),
    [report, startYear],
  );
  const wdPath = useMemo(
    () =>
      pathSeries(
        report?.retirement?.withdrawal_path,
        startYear + (report?.retirement?.years_to_retire ?? 0),
        "wd",
        "Balance in retirement",
      ),
    [report, startYear],
  );

  let body: ReactNode = null;
  if (state === "idle" || state === "loading") {
    body = <PaneLoading rows={8} />;
  } else if (state === "error") {
    body = (
      <PaneError message={error?.message ?? "GOAL request failed."} onRetry={refetch} />
    );
  } else if (!report) {
    body = <PaneEmpty title="No plan" body="GOAL returned no payload." />;
  } else if (report.status === "input_error") {
    body = (
      <PaneEmpty
        title="Check the inputs"
        body={report.reason ?? "The inputs were not accepted."}
      />
    );
  } else if (tab === "retirement") {
    const mc = report.monte_carlo;
    body = (
      <div className="u-grid-gap-8">
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
            gap: 8,
          }}
        >
          <StatCard
            label="Success probability"
            value={mc ? pct(mc.success_probability) : formatMissing}
            caption={mc ? mc.label : undefined}
          />
          <StatCard
            label="Balance at retirement"
            value={money(report.retirement?.balance_at_retirement_nominal)}
            caption={`Real ${money(report.retirement?.balance_at_retirement_real)}`}
          />
          <StatCard
            label="Year-one withdrawal"
            value={money(report.retirement?.initial_annual_withdrawal_nominal)}
            caption="Indexed to inflation after year one"
          />
          <StatCard
            label="Deterministic depletion"
            value={
              report.retirement?.withdrawal_depleted_year == null
                ? "Lasts to plan age"
                : `Year ${report.retirement.withdrawal_depleted_year}`
            }
            tone={
              report.retirement?.withdrawal_depleted_year == null ? "positive" : "negative"
            }
          />
        </div>
        <TimeSeriesChart
          testId="goal-fan-chart"
          series={fan}
          title="Simulated balance, 10th to 90th percentile"
          subtitle={
            mc ? `${mc.trials.toLocaleString("en-US")} trials, seed ${mc.seed}` : undefined
          }
          height={320}
          source={sourceLine}
          asOf={asOf}
          exportName="goal-fan"
          valueFormat={{ decimals: 0 }}
          hidePresets
          hideValueModes
        />
        <TimeSeriesChart
          testId="goal-det-chart"
          series={[...detPath, ...wdPath]}
          title="Deterministic accumulation and drawdown"
          height={240}
          source={sourceLine}
          asOf={asOf}
          exportName="goal-deterministic"
          valueFormat={{ decimals: 0 }}
          hidePresets
          hideValueModes
        />
      </div>
    );
  } else if (tab === "goal") {
    const g = report.goal;
    body = (
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
          gap: 8,
        }}
      >
        <StatCard
          label="Goal, nominal at the goal date"
          value={money(g?.target_nominal)}
          caption={`Today's money ${money(g?.target_real)}`}
        />
        <StatCard
          label="Required monthly saving"
          value={money(g?.required_monthly)}
          caption="At the expected return"
        />
        <StatCard
          label="Funded without new saving"
          value={pct(g?.funded_ratio_no_new_saving ?? null)}
          caption={`Value at goal ${money(g?.value_at_goal_no_new_saving)}`}
        />
        <StatCard
          label="Shortfall without new saving"
          value={money(g?.shortfall_no_new_saving)}
          tone="negative"
        />
        <StatCard
          label="Return needed, no new saving"
          value={pct(requiredReturn)}
          caption={
            requiredReturn === null
              ? "Needs a positive balance and a goal date"
              : `Annual, from current savings over ${inputs.goal_years} years`
          }
        />
        <div style={{ gridColumn: "1 / -1", display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <button
            type="button"
            onClick={optimiseForReturn}
            disabled={requiredReturn === null || state === "refreshing"}
          >
            Optimise for this return
          </button>
          <span style={{ fontSize: 12, color: "var(--text-mute)" }}>
            Opens PORT_OPT with this return and horizon, to see the lowest-volatility frontier point that reaches it.
          </span>
          {handoffNote ? (
            <span role="alert" style={{ fontSize: 12, color: "var(--warn)" }}>
              {handoffNote}
            </span>
          ) : null}
        </div>
      </div>
    );
  } else {
    body = (
      <DataGrid
        ariaLabel="Planning assumptions"
        columns={ASSUMPTION_COLUMNS}
        rows={report.assumptions}
        rowKey={(r) => r.name}
        empty="No assumptions."
      />
    );
  }

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Goal planning"
          subtitle={HISTORY_SUBTITLE[usedHistory]}
          trailing={
            <FunctionControlGroup>
              <LoadStatePill state={state} status={report?.status} />
              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 12,
                }}
              >
                <span>Returns</span>
                <select
                  aria-label="Return assumptions"
                  value={source}
                  onChange={(e) => setSource(e.target.value as GoalReturnMode)}
                >
                  {GOAL_RETURN_MODES.map((mode) => (
                    <option key={mode} value={mode}>
                      {GOAL_RETURN_MODE_LABELS[mode]}
                    </option>
                  ))}
                </select>
              </label>
            </FunctionControlGroup>
          }
        />
        <div style={{ padding: "0 12px", display: "flex", flexWrap: "wrap", gap: 8 }}>
          {(
            [
              "current_age",
              "retire_age",
              "end_age",
              "current_savings",
              "annual_contribution",
              "contribution_growth",
            ] as GoalInputKey[]
          ).map((k) => (
            <NumberField
              key={k}
              label={GOAL_INPUT_LABELS[k]}
              value={inputs[k]}
              onCommit={setInput(k)}
              percent={PERCENT_INPUTS.has(k)}
            />
          ))}
        </div>
        <div style={{ padding: "4px 12px 8px", display: "flex", flexWrap: "wrap", gap: 8 }}>
          {(
            [
              "expected_return",
              "volatility",
              "inflation",
              "withdrawal_rate",
              "goal_amount",
              "goal_years",
            ] as GoalInputKey[]
          ).map((k) => (
            <NumberField
              key={k}
              label={GOAL_INPUT_LABELS[k]}
              value={inputs[k]}
              onCommit={setInput(k)}
              percent={PERCENT_INPUTS.has(k)}
            />
          ))}
        </div>
        <div style={{ padding: "0 12px 8px", display: "flex", flexWrap: "wrap", gap: 8 }}>
          {(["mc_trials", "mc_seed"] as GoalInputKey[]).map((k) => (
            <NumberField
              key={k}
              label={GOAL_INPUT_LABELS[k]}
              value={inputs[k]}
              onCommit={setInput(k)}
            />
          ))}
        </div>
        <div style={{ padding: "0 12px" }}>
          <Tabs
            items={TABS}
            active={tab}
            onChange={(id) => setTab(id as TabId)}
            ariaLabel="GOAL sections"
          />
        </div>
        <PaneBody>
          <div role="tabpanel">{body}</div>
          {report?.warnings && report.warnings.length > 0 ? (
            <ul style={{ fontSize: 12, color: "var(--text-mute)", marginTop: 8 }}>
              {report.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          ) : null}
        </PaneBody>
        <PaneFooter>
          <span style={{ fontSize: 12, color: "var(--text-mute)" }}>
            {sourceLine}. A simulation of stated assumptions, not a forecast or advice.
          </span>
        </PaneFooter>
      </Pane>
    </div>
  );
}

export default GOALPane;
