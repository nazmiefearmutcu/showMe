/**
 * MLSIG model library panel: every candidate the walk-forward run considered, with
 * train and out-of-sample numbers, the selection rule, and a noise banner when the best
 * model is within one standard error of another. Missing numbers stay gaps ("-"), never
 * zeros, and a model that could not run shows its reason instead of metrics.
 */
import { DataGrid, Pill, type DataGridColumn } from "@/design-system";

export interface MlsigCandidateRow {
  model?: unknown;
  backend?: unknown;
  status?: unknown;
  reason?: unknown;
  params?: unknown;
  tuned?: unknown;
  tuning_trials?: unknown;
  train_logloss?: unknown;
  train_accuracy?: unknown;
  oos_logloss?: unknown;
  oos_accuracy?: unknown;
  oos_sharpe?: unknown;
  oos_samples?: unknown;
  members?: unknown;
  rank?: unknown;
  selected?: unknown;
  in_ensemble?: unknown;
}

export interface MlsigCandidatesPayload {
  [key: string]: unknown;
  candidates?: unknown;
  noise_warning?: unknown;
  label?: unknown;
  class_balance?: unknown;
  selection?: unknown;
  walk_forward?: unknown;
  tuning?: unknown;
  requested_model?: unknown;
  latest_bar?: unknown;
  bar_size?: unknown;
}

/** Source line; the bar size comes from the run, never a hard-coded frequency. */
function sourceLine(barSize: string | null): string {
  const bars = barSize ? `${barSize} bars` : "bars at the requested size";
  return `yfinance OHLCV, ${bars}; walk-forward out-of-sample blocks`;
}

/** A finite number, or null: a missing value is a gap, never zero. */
function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function candidateRows(value: unknown): MlsigCandidateRow[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (row): row is MlsigCandidateRow => typeof row === "object" && row !== null,
  );
}

const DASH = "-";

function fmtNum(value: number | null, digits: number): string {
  return value == null ? DASH : value.toFixed(digits);
}

function fmtPct(value: number | null): string {
  return value == null ? DASH : `${(value * 100).toFixed(1)}%`;
}

function modelLabel(row: MlsigCandidateRow): string {
  return text(row.model) ?? DASH;
}

function statusCell(row: MlsigCandidateRow): string {
  if (text(row.status) === "ok") return "ran";
  return text(row.reason) ?? "not run";
}

function roleCell(row: MlsigCandidateRow): string {
  if (row.selected === true) return "Selected";
  if (row.in_ensemble === true) return "Ensemble member";
  return DASH;
}

const COLUMNS: DataGridColumn<MlsigCandidateRow>[] = [
  {
    key: "model",
    header: "Model",
    sortable: true,
    sortValue: (row) => modelLabel(row),
    render: (row) => <span className="mono">{modelLabel(row)}</span>,
  },
  {
    key: "backend",
    header: "Backend",
    sortable: true,
    sortValue: (row) => text(row.backend) ?? "",
    render: (row) => text(row.backend) ?? DASH,
  },
  {
    key: "rank",
    header: "Rank",
    numeric: true,
    align: "right",
    sortable: true,
    sortValue: (row) => finiteOrNull(row.rank),
    render: (row) =>
      finiteOrNull(row.rank) == null ? DASH : String(finiteOrNull(row.rank)),
  },
  {
    key: "train_logloss",
    header: "Train log-loss",
    numeric: true,
    align: "right",
    sortable: true,
    sortValue: (row) => finiteOrNull(row.train_logloss),
    render: (row) => fmtNum(finiteOrNull(row.train_logloss), 4),
  },
  {
    key: "oos_logloss",
    header: "OOS log-loss",
    numeric: true,
    align: "right",
    sortable: true,
    sortValue: (row) => finiteOrNull(row.oos_logloss),
    render: (row) => fmtNum(finiteOrNull(row.oos_logloss), 4),
  },
  {
    key: "train_accuracy",
    header: "Train acc.",
    numeric: true,
    align: "right",
    sortable: true,
    sortValue: (row) => finiteOrNull(row.train_accuracy),
    render: (row) => fmtPct(finiteOrNull(row.train_accuracy)),
  },
  {
    key: "oos_accuracy",
    header: "OOS acc.",
    numeric: true,
    align: "right",
    sortable: true,
    sortValue: (row) => finiteOrNull(row.oos_accuracy),
    render: (row) => fmtPct(finiteOrNull(row.oos_accuracy)),
  },
  {
    key: "oos_sharpe",
    header: "OOS Sharpe",
    numeric: true,
    align: "right",
    sortable: true,
    sortValue: (row) => finiteOrNull(row.oos_sharpe),
    render: (row) => fmtNum(finiteOrNull(row.oos_sharpe), 2),
  },
  {
    key: "oos_samples",
    header: "OOS rows",
    numeric: true,
    align: "right",
    sortable: true,
    sortValue: (row) => finiteOrNull(row.oos_samples),
    render: (row) => {
      const n = finiteOrNull(row.oos_samples);
      return n == null ? DASH : String(n);
    },
  },
  {
    key: "tuned",
    header: "Tuned",
    sortable: true,
    sortValue: (row) => (row.tuned === true ? 1 : 0),
    render: (row) => {
      if (row.tuned === true) {
        const params = asRecord(row.params);
        const trials = finiteOrNull(row.tuning_trials);
        const detail = params
          ? Object.entries(params)
              .map(([k, v]) => `${k}=${String(v)}`)
              .join(", ")
          : "";
        return trials != null ? `${detail} (${trials} tried)` : detail || "yes";
      }
      return DASH;
    },
  },
  {
    key: "role",
    header: "Role",
    sortable: true,
    sortValue: (row) => roleCell(row),
    render: (row) => {
      const role = roleCell(row);
      return role === DASH ? (
        <span>{statusCell(row) === "ran" ? DASH : statusCell(row)}</span>
      ) : (
        <Pill
          tone={row.selected === true ? "accent" : "neutral"}
          variant="soft"
          withDot={false}
        >
          {role}
        </Pill>
      );
    },
  },
];

export function MlsigCandidatesPanel({
  payload,
}: {
  payload: MlsigCandidatesPayload | undefined;
}) {
  if (!payload) return null;
  const rows = candidateRows(payload.candidates);
  if (rows.length === 0) return null;
  const selection = asRecord(payload.selection);
  const walk = asRecord(payload.walk_forward);
  const tuning = asRecord(payload.tuning);
  const noise = asRecord(payload.noise_warning);
  const noiseMessage = noise ? text(noise.message) : null;
  const rule = selection ? text(selection.rule) : null;
  const folds = walk ? finiteOrNull(walk.folds) : null;
  const oosRows = walk ? finiteOrNull(walk.oos_rows) : null;
  const trainPct = walk ? finiteOrNull(walk.train_pct) : null;
  const latest = text(payload.latest_bar);
  const requested = asRecord(payload.requested_model);
  const requestedNotRun =
    requested && requested.ran === false ? text(requested.reason) : null;
  const tunedRaw = tuning?.tuned_models;
  const tunedModels = Array.isArray(tunedRaw)
    ? tunedRaw.filter((m): m is string => typeof m === "string")
    : [];
  const biasNote = selection ? text(selection.bias_note) : null;
  const labelInfo = asRecord(payload.label);
  const balance = asRecord(payload.class_balance);
  const labelType = labelInfo ? text(labelInfo.label_type) : null;
  const labelPurge = labelInfo ? finiteOrNull(labelInfo.purge_bars) : null;
  const upShare = balance ? finiteOrNull(balance.up_share) : null;
  const balanceWarning = balance ? text(balance.warning) : null;
  // The label generator checks every class, including the neutral (zero) class that the model
  // never trains on, so a label set can be under the threshold even when the trained up/down split is not.
  const labelWarningsRaw = labelInfo?.label_warnings;
  const labelWarnings = Array.isArray(labelWarningsRaw)
    ? labelWarningsRaw.filter((w): w is string => typeof w === "string" && w.trim().length > 0)
    : [];

  return (
    <section className="portfolio-mlsig-candidates" aria-label="Model library candidates">
      <header className="port-section-head">
        <div>
          <h3>Model library</h3>
          <span>
            {rule === "oos_sharpe" ? "Ranked by OOS Sharpe" : "Ranked by OOS log-loss"}
            {folds != null ? ` · ${folds} walk-forward folds` : ""}
            {oosRows != null ? ` · ${oosRows} OOS rows` : ""}
            {trainPct != null ? ` · first ${Math.round(trainPct * 100)}% trains` : ""}
          </span>
        </div>
        <span className="portfolio-analytics-muted">
          Source: {sourceLine(text(payload.bar_size))}
          {latest ? ` · as of ${latest}` : ""}
          {tunedModels.length > 0
            ? ` · ${tunedModels.join(", ")} tuned on the first training block`
            : ""}
        </span>
      </header>
      {labelType ? (
        <p className="portfolio-analytics-muted" data-testid="mlsig-label-line">
          Label: {labelType.replace(/_/g, " ")}
          {labelPurge != null ? ` · purge ${labelPurge} bars` : ""}
          {upShare != null
            ? ` · class balance ${(upShare * 100).toFixed(1)}% up, ${((1 - upShare) * 100).toFixed(1)}% not up`
            : " · class balance unavailable"}
        </p>
      ) : null}
      {balanceWarning ? (
        <p role="status" className="portfolio-warning-strip" data-testid="mlsig-class-warning">
          {balanceWarning}
        </p>
      ) : null}
      {labelWarnings.map((warning) => (
        <p role="status" key={warning} className="portfolio-warning-strip" data-testid="mlsig-label-warning">
          Label balance: {warning}
        </p>
      ))}
      {noiseMessage ? (
        <p
          role="status"
          className="portfolio-warning-strip"
          data-testid="mlsig-noise-warning"
        >
          {noiseMessage}
        </p>
      ) : null}
      {requestedNotRun ? (
        <p
          role="status"
          className="portfolio-analytics-muted"
          data-testid="mlsig-requested-not-run"
        >
          Requested model did not run: {requestedNotRun}. The zoo selection ran instead.
        </p>
      ) : null}
      <DataGrid
        columns={COLUMNS}
        rows={rows}
        rowKey={(row, idx) => `${modelLabel(row)}-${idx}`}
        ariaLabel="MLSIG model candidates with train and out-of-sample metrics"
        defaultSortKey="rank"
        density="compact"
      />
      {biasNote ? (
        <p className="portfolio-analytics-muted" data-testid="mlsig-selection-bias">
          {biasNote}
        </p>
      ) : null}
    </section>
  );
}
