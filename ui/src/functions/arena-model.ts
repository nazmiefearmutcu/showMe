/**
 * ARENA view-model: payload types, gap-preserving series, the setup draft and
 * its client-side checks, and the report downloads.
 *
 * Every helper is pure. Missing values stay null and render as the em dash;
 * nothing here invents a number. The backend remains the authority on limits
 * and runs its own validation when a setup is applied.
 */
import type { TsSeries } from "@/viz";
import { formatMissing } from "@/lib/format";

export type ArenaProvider = "anthropic" | "openai";
export type ArenaAgentStatus = "active" | "degraded" | "blocked" | "waiting" | "paused";
export type ArenaDecisionStatus = "ok" | "invalid" | "error" | "blocked";

export interface ArenaAgentConfig {
  name: string;
  provider: ArenaProvider;
  model: string;
  prompt: string;
}

export interface ArenaConfig {
  agents: ArenaAgentConfig[];
  symbols: string[];
  starting_capital: number;
  fee_bps: number;
  slippage_bps: number;
  round_seconds: number;
}

export interface ArenaLeaderRow {
  agent: string;
  provider: ArenaProvider;
  model: string;
  mode: "paper";
  status: ArenaAgentStatus;
  status_reason: string | null;
  rounds: number;
  equity: number | null;
  return_pct: number | null;
  max_drawdown_pct: number | null;
  sharpe: number | null;
  sharpe_n: number;
  turnover: number | null;
  win_rate_pct: number | null;
  win_n: number;
  unrealised_pnl: number | null;
  open_positions: number;
  fees_paid: number;
  /** Funding paid by the agent (negative when received). Null before the first completed round. */
  funding_paid: number | null;
  tokens: number;
}

export interface ArenaEquitySeries {
  agent: string;
  points: { t: number; v: number }[];
}

/** One symbol's action as the model sent it, validated by the backend. */
export interface ArenaDecisionAction {
  action: "hold" | "buy" | "sell";
  size: number | null;
  stop: number | null;
}

export interface ArenaStopExit {
  symbol: string;
  fill_price: number | null;
  fee?: number | null;
}

export interface ArenaDecision {
  t: number;
  round: number;
  agent: string;
  status: ArenaDecisionStatus;
  reason: string | null;
  targets: Record<string, number>;
  rationale: string;
  equity: number | null;
  /** Symbols the model targeted that had no price this round; they were not traded. */
  unpriced_targets?: string[];
  /** Action form only: per-symbol action as validated. Absent for the legacy targets form. */
  actions?: Record<string, ArenaDecisionAction>;
  /** Protective stop levels set this round, by symbol. */
  stops?: Record<string, number>;
  /** Stops reached on the new bar this round and closed at the stop level. */
  stop_exits?: ArenaStopExit[];
  /** Provider token usage for this decision's call. */
  input_tokens?: number;
  output_tokens?: number;
  /** SHA-256 of the exact prompt sent, and its length. The audit bundle also carries the text. */
  prompt_sha256?: string;
  prompt_chars?: number;
  provider?: string;
  model?: string;
}

export interface ArenaTrade {
  t: number;
  round: number;
  agent: string;
  symbol: string;
  side: "buy" | "sell";
  quantity: number;
  reference_price: number;
  fill_price: number;
  notional: number;
  fee: number;
  realised_pnl_net: number | null;
  /** "rebalance" for a trade toward a target, "stop" for a protective exit at the stop level. */
  reason?: "rebalance" | "stop";
}

export interface ArenaFundingGap {
  from_ms: number;
  to_ms: number;
  reasons: Record<string, string>;
}

export interface ArenaFundingRound {
  status: "ok" | "gap" | "not_configured" | "not_started" | "no_perpetual_positions";
  reason?: string;
  symbols?: string[];
  events_charged?: number;
  missing?: Record<string, string>;
}

export interface ArenaFunding {
  source: string;
  last_round: ArenaFundingRound | null;
  gaps: ArenaFundingGap[];
  gap_count: number;
}

export interface ArenaKeyStatus {
  has_key: boolean;
  env_var: string;
}

export interface ArenaLastRound {
  status?: "ok" | "market_unavailable";
  as_of?: string | null;
  reason?: string;
  priced_symbols?: string[];
  unpriced_symbols?: string[];
  round?: number;
  /** Funding summary of the last round (what was charged, or why an interval was not). */
  funding?: ArenaFundingRound | null;
  /** Stops reached in the last round, by agent name. */
  stop_exits?: Record<string, ArenaStopExitFill[]>;
}

/** A stop exit as recorded in the round summary (symbol and fill price only). */
export interface ArenaStopExitFill {
  symbol: string;
  fill_price: number | null;
}

export interface ArenaReport {
  markdown: string;
  json: Record<string, unknown>;
}

export interface ArenaPayload {
  status: "ok" | "empty" | "input_error" | "provider_unavailable";
  status_reason: string | null;
  action: string;
  mode: "paper";
  live_trading: false;
  as_of: string | null;
  generated_at: string;
  started_at?: string | null;
  paused?: boolean;
  rounds?: number;
  round_seconds?: number;
  next_round_at?: string | null;
  round_in_progress?: boolean;
  last_round?: ArenaLastRound;
  /** One entry per agent from the last completed round, prompt text left out. */
  last_round_agents?: ArenaDecision[];
  keys?: Record<string, ArenaKeyStatus>;
  funding?: ArenaFunding;
  config?: ArenaConfig;
  leaderboard: ArenaLeaderRow[];
  equity: ArenaEquitySeries[];
  decisions: ArenaDecision[];
  trades: ArenaTrade[];
  skipped: string[];
  report: ArenaReport | null;
  disclaimer?: string;
}

export const ARENA_PROVIDERS: readonly ArenaProvider[] = ["anthropic", "openai"] as const;
export const ARENA_MIN_AGENTS = 2;
export const ARENA_MAX_AGENTS = 6;
export const ARENA_MAX_SYMBOLS = 8;
export const ARENA_ROUND_MIN = 60;
export const ARENA_ROUND_MAX = 3600;
export const ARENA_CAPITAL_MIN = 100;
export const ARENA_CAPITAL_MAX = 10_000_000;
export const ARENA_BPS_MAX = 100;
/** Same rule as the backend: letters, digits, spaces and _.- up to 40 characters. */
export const ARENA_NAME_PATTERN = /^[A-Za-z0-9 _.-]{1,40}$/;

/** Metric definitions, mirrored from the backend so tooltips and the report agree. */
export const ARENA_DEFINITIONS: Record<string, string> = {
  equity:
    "Paper equity at the last completed round: cash plus open positions marked at the snapshot price.",
  return: "Equity at the last round over starting capital, minus one, in percent.",
  drawdown: "Largest peak-to-trough fall of the round-by-round equity curve, in percent.",
  sharpe:
    "Annualised Sharpe of round returns, risk-free rate 0. Shown from 10 round returns; the count is in brackets.",
  turnover: "Traded notional, fees excluded, divided by starting capital.",
  winRate:
    "Share of reducing or closing fills with a net profit. Opening fills are not counted. The count is in brackets.",
  unrealised: "Mark-to-market profit on open positions against their average entry price.",
  fees: "Sum of fees charged on paper fills.",
  funding:
    "Perpetual funding paid by the agent over the intervals whose funding history was read. Positive means paid, negative received. An interval whose history could not be read is not charged and is listed as a gap.",
  tokens: "Input plus output tokens reported by the model provider.",
  trend:
    "Paper equity per completed round for this agent, drawn from its own curve. A dash means fewer than two rounds; missing rounds are skipped, not drawn as zero.",
};

export const ARENA_SHARPE_MIN_RETURNS = 10;

/** Epoch-ms points with gaps kept as null. Returns one series per agent. */
export function equitySeriesToTs(series: ArenaEquitySeries[]): TsSeries[] {
  return series
    .filter((s) => s.points.length >= 2)
    .map((s) => ({
      id: `arena-${s.agent}`,
      label: s.agent,
      points: s.points.map((p) => ({ t: p.t, v: Number.isFinite(p.v) ? p.v : null })),
      kind: "line" as const,
    }));
}

/**
 * One agent's equity per completed round, in round order, for a sparkline.
 * A null marks a gap: a stretch with no completed round (for example the market was
 * unavailable) longer than 1.5 round lengths. Gaps break the line; they are never zero.
 */
export function trendWithGaps(series: ArenaEquitySeries | undefined, roundSeconds: number | undefined): Array<number | null> {
  if (!series) return [];
  const cadenceMs = (roundSeconds && roundSeconds > 0 ? roundSeconds : 900) * 1000;
  const out: Array<number | null> = [];
  let prevT: number | null = null;
  for (const p of series.points) {
    if (prevT !== null && p.t - prevT > cadenceMs * 1.5) out.push(null);
    out.push(Number.isFinite(p.v) ? p.v : null);
    prevT = p.t;
  }
  return out;
}

/** Share of a trend that has a value, for the "not enough rounds" test. */
export function finiteValueCount(values: ReadonlyArray<number | null>): number {
  return values.reduce<number>((n, v) => (v === null ? n : n + 1), 0);
}

/** Percent or currency figure; null or non-finite renders as the em dash. */
export function fmtArena(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value))
    return formatMissing;
  return value.toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

export function fmtSigned(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value))
    return formatMissing;
  const body = Math.abs(value).toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  if (value > 0) return `+${body}`;
  if (value < 0) return `-${body}`;
  return body;
}

/** Action form: "BTC-USD buy 0.50 stop 60000, ETH-USD hold". Empty when the reply used the targets form. */
export function fmtActions(actions: Record<string, ArenaDecisionAction> | undefined): string {
  return Object.entries(actions ?? {})
    .map(([sym, a]) => {
      if (a.action === "hold") return `${sym} hold`;
      const stop = a.stop === null || a.stop === undefined ? "" : ` stop ${fmtArena(a.stop, 2)}`;
      return `${sym} ${a.action} ${fmtArena(a.size, 2)}${stop}`;
    })
    .join(", ");
}

/** One line on what funding did this round and what was left out. Null when there is nothing to say. */
export function fundingNote(funding: ArenaFunding | undefined): string | null {
  if (!funding) return null;
  const parts: string[] = [];
  const last = funding.last_round;
  if (last?.status === "ok") {
    const n = last.events_charged ?? 0;
    parts.push(
      n > 0
        ? `Funding charged on ${n} event${n === 1 ? "" : "s"} this round.`
        : "No funding event fell in the interval since the last round.",
    );
  } else if (last?.status === "gap") {
    parts.push(
      `Funding history unavailable this round; that interval is not charged (${last.reason ?? "see gaps"}).`,
    );
  } else if (last?.status === "not_configured") {
    parts.push(
      last.reason
        ? `No funding source is configured: ${last.reason}.`
        : "No funding source is configured.",
    );
  }
  if (funding.gap_count > 0) {
    parts.push(
      `${funding.gap_count} interval${funding.gap_count === 1 ? "" : "s"} not charged because funding history was unavailable.`,
    );
  }
  return parts.length === 0 ? null : `${parts.join(" ")} Source: ${funding.source}.`;
}

/** "BTC-USD 60,000.00, ETH-USD 2,950.00" from a stop map. Empty string when there are none. */
export function fmtStops(stops: Record<string, number> | undefined): string {
  return Object.entries(stops ?? {})
    .map(([sym, px]) => `${sym} at ${fmtArena(px, 2)}`)
    .join(", ");
}

/** "BTC-USD at 58,100.00" for each stop exit of one agent, or null when there were none. */
export function fmtStopExits(exits: ReadonlyArray<ArenaStopExitFill> | undefined): string | null {
  if (!exits || exits.length === 0) return null;
  return exits.map((x) => `${x.symbol} at ${fmtArena(x.fill_price, 2)}`).join(", ");
}

/** Short proof of the prompt sent: the first 12 hex digits of its SHA-256 and its size. */
export function fmtPromptProof(d: { prompt_sha256?: string; prompt_chars?: number }): string | null {
  if (!d.prompt_sha256) return null;
  const size = typeof d.prompt_chars === "number" ? `, ${d.prompt_chars.toLocaleString("en-US")} chars` : "";
  return `prompt sha256 ${d.prompt_sha256.slice(0, 12)}${size}`;
}

/** Token line for one decision, or null when the provider did not report usage. */
export function fmtTokens(d: { input_tokens?: number; output_tokens?: number }): string | null {
  if (typeof d.input_tokens !== "number" && typeof d.output_tokens !== "number") return null;
  const i = typeof d.input_tokens === "number" ? d.input_tokens.toLocaleString("en-US") : formatMissing;
  const o = typeof d.output_tokens === "number" ? d.output_tokens.toLocaleString("en-US") : formatMissing;
  return `${i} in / ${o} out tokens`;
}

export function fmtTargets(targets: Record<string, number> | undefined): string {
  const entries = Object.entries(targets ?? {});
  if (entries.length === 0) return "flat";
  return entries.map(([sym, w]) => `${sym} ${fmtSigned(w, 2)}`).join(", ");
}

export function statusTone(
  status: ArenaAgentStatus,
): "positive" | "negative" | "warn" | "neutral" | "muted" {
  switch (status) {
    case "active":
      return "positive";
    case "degraded":
    case "paused":
      return "warn";
    case "blocked":
      return "negative";
    default:
      return "muted";
  }
}

export function statusLabel(status: ArenaAgentStatus): string {
  switch (status) {
    case "active":
      return "Active";
    case "degraded":
      return "Last reply unusable";
    case "blocked":
      return "Blocked";
    case "paused":
      return "Paused";
    default:
      return "Waiting";
  }
}

/** Client-side guard for the setup form. The backend repeats these checks. */
export function validateConfig(cfg: ArenaConfig): string[] {
  const problems: string[] = [];
  if (cfg.agents.length < ARENA_MIN_AGENTS || cfg.agents.length > ARENA_MAX_AGENTS) {
    problems.push(`Choose ${ARENA_MIN_AGENTS} to ${ARENA_MAX_AGENTS} agents.`);
  }
  const names = new Set<string>();
  for (const agent of cfg.agents) {
    const name = agent.name.trim();
    if (!name) problems.push("Every agent needs a name.");
    else if (!ARENA_NAME_PATTERN.test(name))
      problems.push(`Agent name "${name}" may use letters, digits, spaces, _ . - (1 to 40).`);
    if (names.has(name.toLowerCase())) problems.push(`Agent name "${name}" is used twice.`);
    names.add(name.toLowerCase());
    if (!agent.model.trim()) problems.push(`Agent "${name || "?"}" needs a model name.`);
  }
  if (cfg.symbols.length === 0 || cfg.symbols.length > ARENA_MAX_SYMBOLS) {
    problems.push(`Use 1 to ${ARENA_MAX_SYMBOLS} symbols.`);
  }
  if (!inRange(cfg.starting_capital, ARENA_CAPITAL_MIN, ARENA_CAPITAL_MAX)) {
    problems.push(
      `Starting capital must be ${ARENA_CAPITAL_MIN.toLocaleString("en-US")} to ${ARENA_CAPITAL_MAX.toLocaleString("en-US")}.`,
    );
  }
  if (!inRange(cfg.fee_bps, 0, ARENA_BPS_MAX)) {
    problems.push(`Fee must be 0 to ${ARENA_BPS_MAX} basis points.`);
  }
  if (!inRange(cfg.slippage_bps, 0, ARENA_BPS_MAX)) {
    problems.push(`Slippage must be 0 to ${ARENA_BPS_MAX} basis points.`);
  }
  if (!inRange(cfg.round_seconds, ARENA_ROUND_MIN, ARENA_ROUND_MAX)) {
    problems.push(`Round length must be ${ARENA_ROUND_MIN} to ${ARENA_ROUND_MAX} seconds.`);
  }
  return problems;
}

function inRange(value: number, lo: number, hi: number): boolean {
  return Number.isFinite(value) && value >= lo && value <= hi;
}

export function parseSymbols(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[\s,]+/)) {
    const sym = raw.trim().toUpperCase();
    if (sym && !out.includes(sym)) out.push(sym);
  }
  return out;
}

export function defaultDraft(): ArenaConfig {
  return {
    agents: [
      { name: "Claude", provider: "anthropic", model: "claude-haiku-4-5", prompt: "" },
      { name: "GPT", provider: "openai", model: "gpt-4o-mini", prompt: "" },
    ],
    symbols: ["BTC-USD", "ETH-USD"],
    starting_capital: 10000,
    fee_bps: 10,
    slippage_bps: 5,
    round_seconds: 900,
  };
}

/** The JSON the backend's configure action expects. */
export function configToJson(cfg: ArenaConfig): string {
  return JSON.stringify({
    agents: cfg.agents.map((a) => ({
      name: a.name.trim(),
      provider: a.provider,
      model: a.model.trim(),
      prompt: a.prompt,
    })),
    symbols: cfg.symbols,
    starting_capital: cfg.starting_capital,
    fee_bps: cfg.fee_bps,
    slippage_bps: cfg.slippage_bps,
    round_seconds: cfg.round_seconds,
  });
}

export interface ArenaDownload {
  filename: string;
  mime: string;
  content: string;
}

/** Report exports. Returns null when the payload carries no report. */
export function reportDownload(
  payload: ArenaPayload,
  kind: "markdown" | "json",
  stamp: string,
): ArenaDownload | null {
  if (!payload.report) return null;
  const base = `alpha-arena-report-${stamp}`;
  if (kind === "markdown") {
    return {
      filename: `${base}.md`,
      mime: "text/markdown",
      content: payload.report.markdown,
    };
  }
  return {
    filename: `${base}.json`,
    mime: "application/json",
    content: JSON.stringify(payload.report.json, null, 2),
  };
}

/** Fixed key order so the CSV columns stay stable between downloads. */
export const EQUITY_CSV_HEADER = ["timestamp_utc", "agent", "equity"] as const;

export function equityCsvRows(series: ArenaEquitySeries[]): (string | number)[][] {
  const rows: (string | number)[][] = [];
  for (const s of series) {
    for (const p of s.points) {
      rows.push([new Date(p.t).toISOString(), s.agent, Number.isFinite(p.v) ? p.v : ""]);
    }
  }
  return rows;
}
