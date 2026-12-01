/**
 * ARENA — Alpha Arena. Paper-only competition between LLM trading agents.
 *
 * Tabs: Leaderboard (per-agent metrics with definitions on each header),
 * Equity (one curve per agent, gaps kept), Decisions and Trades (the model's
 * rationale next to the validated targets), Setup (agents, symbols, friction,
 * cadence) and Report (the evaluation bundle as Markdown or JSON).
 *
 * Rounds run on the backend's schedule while this pane polls; there is no
 * refresh button. Every figure names its source and as-of, and nothing is sent
 * to a broker. Missing keys and unavailable prices are named, never zeroed.
 */
import { useMemo, useState, type CSSProperties, type ReactNode } from "react";
import {
  DataGrid,
  Pane,
  PaneBody,
  PaneEmpty,
  PaneError,
  PaneFooter,
  PaneHeader,
  PaneLoading,
  Pill,
  Tabs,
} from "@/design-system";
import { Sparkline, type DataGridColumn } from "@/design-system";
import { formatMissing } from "@/lib/format";
import { Segmented, TimeSeriesChart, downloadCsv } from "@/viz";
import { runFunction } from "@/lib/functions";
import { useFunction } from "@/lib/useFunction";
import { LoadStatePill, FunctionControlGroup } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import {
  ARENA_DEFINITIONS,
  ARENA_MAX_AGENTS,
  ARENA_MIN_AGENTS,
  ARENA_PROVIDERS,
  ARENA_ROUND_MAX,
  ARENA_ROUND_MIN,
  EQUITY_CSV_HEADER,
  configToJson,
  defaultDraft,
  equityCsvRows,
  equitySeriesToTs,
  finiteValueCount,
  fmtActions,
  fmtArena,
  fmtPromptProof,
  fmtSigned,
  fmtStopExits,
  fmtStops,
  fmtTargets,
  fmtTokens,
  fundingNote,
  parseSymbols,
  reportDownload,
  statusLabel,
  statusTone,
  trendWithGaps,
  validateConfig,
  ARENA_SHARPE_MIN_RETURNS,
  type ArenaAgentConfig,
  type ArenaConfig,
  type ArenaDecision,
  type ArenaEquitySeries,
  type ArenaLastRound,
  type ArenaLeaderRow,
  type ArenaPayload,
  type ArenaProvider,
  type ArenaTrade,
} from "./arena-model";

const TABS = ["board", "equity", "activity", "setup", "report"] as const;
type TabId = (typeof TABS)[number];
const ACTIVITY = ["round", "decisions", "trades"] as const;
type ActivityId = (typeof ACTIVITY)[number];

const SOURCE_LINE =
  "Market: Yahoo Finance hourly closes via showMe (delayed, keyless). Fills: simulated paper books.";
const DISCLAIMER = "Paper only. No order is sent to any broker or exchange.";
/** Why live execution is not offered. Shown in the header and its tooltip, never as a gate. */
const ARENA_LIVE_UNAVAILABLE =
  "Live execution needs a signed broker or exchange account and an owner decision on per-bot permission. This build runs paper fills only.";

function Metric({
  label,
  title,
  children,
}: {
  label: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <span title={title} aria-label={`${label}: ${title}`}>
      {children}
    </span>
  );
}

function signedTone(value: number | null | undefined): CSSProperties {
  if (value === null || value === undefined || !Number.isFinite(value) || value === 0)
    return {};
  return { color: value > 0 ? "var(--positive)" : "var(--negative)" };
}

function TrendCell({ agent, values }: { agent: string; values: Array<number | null> }) {
  const points = finiteValueCount(values);
  if (points < 2) {
    return (
      <span
        style={{ color: "var(--text-mute)", fontVariantNumeric: "tabular-nums" }}
        title="Fewer than two rounds of equity: no trend yet"
        aria-label={`${agent} trend: not enough rounds`}
      >
        {formatMissing}
      </span>
    );
  }
  const finite = values.filter((v): v is number => v !== null);
  const first = finite[0];
  const last = finite[finite.length - 1];
  const tone = last > first ? "positive" : last < first ? "negative" : "neutral";
  return (
    <Sparkline
      values={values}
      width={96}
      height={24}
      tone={tone}
      ariaLabel={`${agent} equity over ${points} rounds`}
    />
  );
}

function leaderColumns(
  seriesByAgent: ReadonlyMap<string, ArenaEquitySeries>,
  roundSeconds: number | undefined,
): DataGridColumn<ArenaLeaderRow>[] {
  return [
    {
      key: "agent",
      header: "Agent",
      render: (r) => (
        <span
          style={{ display: "inline-flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}
        >
          <strong>{r.agent}</strong>
          <span style={{ color: "var(--text-mute)", fontSize: 12 }}>
            {r.mode} · {r.provider} · {r.model}
          </span>
          <span title={r.status_reason ?? undefined}>
            <Pill tone={statusTone(r.status)} variant="soft">
              {statusLabel(r.status)}
            </Pill>
          </span>
        </span>
      ),
    },
    {
      key: "trend",
      header: (
        <Metric label="Trend" title={ARENA_DEFINITIONS.trend}>
          Trend
        </Metric>
      ),
      render: (r) => (
        <TrendCell
          agent={r.agent}
          values={trendWithGaps(seriesByAgent.get(r.agent), roundSeconds)}
        />
      ),
    },
    {
      key: "equity",
      header: (
        <Metric label="Equity" title={ARENA_DEFINITIONS.equity}>
          Equity
        </Metric>
      ),
      numeric: true,
      align: "right",
      render: (r) => (
        <span style={{ fontVariantNumeric: "tabular-nums" }}>{fmtArena(r.equity)}</span>
      ),
    },
    {
      key: "return_pct",
      header: (
        <Metric label="Return" title={ARENA_DEFINITIONS.return}>
          Return %
        </Metric>
      ),
      numeric: true,
      align: "right",
      render: (r) => (
        <span style={{ ...signedTone(r.return_pct), fontVariantNumeric: "tabular-nums" }}>
          {fmtSigned(r.return_pct)}
        </span>
      ),
    },
    {
      key: "max_drawdown_pct",
      header: (
        <Metric label="Max drawdown" title={ARENA_DEFINITIONS.drawdown}>
          Max DD %
        </Metric>
      ),
      numeric: true,
      align: "right",
      render: (r) => (
        <span style={{ fontVariantNumeric: "tabular-nums" }}>
          {fmtSigned(r.max_drawdown_pct)}
        </span>
      ),
    },
    {
      key: "sharpe",
      header: (
        <Metric label="Sharpe" title={ARENA_DEFINITIONS.sharpe}>
          Sharpe (n)
        </Metric>
      ),
      numeric: true,
      align: "right",
      render: (r) =>
        r.sharpe === null || r.sharpe === undefined ? (
          <span
            style={{ color: "var(--text-mute)", fontVariantNumeric: "tabular-nums" }}
            title={`Shown from ${ARENA_SHARPE_MIN_RETURNS} round returns; this agent has ${r.sharpe_n}.`}
          >
            {`${r.sharpe_n} of ${ARENA_SHARPE_MIN_RETURNS} returns`}
          </span>
        ) : (
          <span style={{ fontVariantNumeric: "tabular-nums" }}>
            {fmtArena(r.sharpe)}{" "}
            <span style={{ color: "var(--text-mute)" }}>({r.sharpe_n})</span>
          </span>
        ),
    },
    {
      key: "turnover",
      header: (
        <Metric label="Turnover" title={ARENA_DEFINITIONS.turnover}>
          Turnover
        </Metric>
      ),
      numeric: true,
      align: "right",
      render: (r) => (
        <span style={{ fontVariantNumeric: "tabular-nums" }}>{fmtArena(r.turnover)}</span>
      ),
    },
    {
      key: "win_rate_pct",
      header: (
        <Metric label="Win rate" title={ARENA_DEFINITIONS.winRate}>
          Win % (n)
        </Metric>
      ),
      numeric: true,
      align: "right",
      render: (r) => (
        <span style={{ fontVariantNumeric: "tabular-nums" }}>
          {fmtArena(r.win_rate_pct, 1)}{" "}
          <span style={{ color: "var(--text-mute)" }}>({r.win_n})</span>
        </span>
      ),
    },
    {
      key: "unrealised_pnl",
      header: (
        <Metric label="Unrealised" title={ARENA_DEFINITIONS.unrealised}>
          Unrealised
        </Metric>
      ),
      numeric: true,
      align: "right",
      render: (r) => (
        <span
          style={{ ...signedTone(r.unrealised_pnl), fontVariantNumeric: "tabular-nums" }}
        >
          {fmtSigned(r.unrealised_pnl)}
        </span>
      ),
    },
    {
      key: "fees_paid",
      header: (
        <Metric label="Fees" title={ARENA_DEFINITIONS.fees}>
          Fees
        </Metric>
      ),
      numeric: true,
      align: "right",
      render: (r) => (
        <span style={{ fontVariantNumeric: "tabular-nums" }}>{fmtArena(r.fees_paid)}</span>
      ),
    },
    {
      key: "funding_paid",
      header: (
        <Metric label="Funding" title={ARENA_DEFINITIONS.funding}>
          Funding
        </Metric>
      ),
      numeric: true,
      align: "right",
      render: (r) => (
        <span style={{ fontVariantNumeric: "tabular-nums" }}>{fmtArena(r.funding_paid, 4)}</span>
      ),
    },
    {
      key: "open_positions",
      header: "Open",
      numeric: true,
      align: "right",
      render: (r) => (
        <span style={{ fontVariantNumeric: "tabular-nums" }}>{r.open_positions}</span>
      ),
    },
    {
      key: "tokens",
      header: (
        <Metric label="Tokens" title={ARENA_DEFINITIONS.tokens}>
          Tokens
        </Metric>
      ),
      numeric: true,
      align: "right",
      render: (r) => (
        <span style={{ fontVariantNumeric: "tabular-nums" }}>
          {r.tokens.toLocaleString("en-US")}
        </span>
      ),
    },
  ];
}

function decisionColumns(): DataGridColumn<ArenaDecision>[] {
  return [
    {
      key: "t",
      header: "Time (UTC)",
      sortable: true,
      sortValue: (d) => d.t,
      render: (d) => (
        <span style={{ fontVariantNumeric: "tabular-nums" }}>
          {new Date(d.t).toISOString().slice(0, 16).replace("T", " ")}
        </span>
      ),
    },
    { key: "agent", header: "Agent", sortable: true },
    {
      key: "status",
      header: "Status",
      sortable: true,
      render: (d) => (
        <Pill
          tone={
            d.status === "ok" ? "positive" : d.status === "invalid" ? "warn" : "negative"
          }
          variant="soft"
        >
          {d.status}
        </Pill>
      ),
    },
    {
      key: "targets",
      header: "Actions (size of equity)",
      render: (d) => (
        <span style={{ fontVariantNumeric: "tabular-nums" }}>
          {d.actions && Object.keys(d.actions).length > 0
            ? fmtActions(d.actions)
            : fmtTargets(d.targets)}
          {d.stops && Object.keys(d.stops).length > 0 && (
            <span style={{ display: "block", color: "var(--text-mute)", fontSize: 12 }}>
              Stops set: {Object.entries(d.stops).map(([s, p]) => `${s} at ${fmtArena(p, 2)}`).join(", ")}
            </span>
          )}
        </span>
      ),
    },
    {
      key: "rationale",
      header: "Rationale or reason",
      render: (d) => (
        <span style={{ whiteSpace: "normal" }}>
          {d.status === "ok" ? d.rationale || "No rationale given." : (d.reason ?? "—")}
          {d.stop_exits && d.stop_exits.length > 0 && (
            <span style={{ display: "block", color: "var(--warn)", fontSize: 12 }}>
              Stop exit: {d.stop_exits.map((x) => `${x.symbol} at ${fmtArena(x.fill_price, 2)}`).join(", ")}
            </span>
          )}
          {d.unpriced_targets && d.unpriced_targets.length > 0 && (
            <span style={{ display: "block", color: "var(--warn)", fontSize: 12 }}>
              Not traded, no price this round: {d.unpriced_targets.join(", ")}
            </span>
          )}
          <AuditLine decision={d} />
        </span>
      ),
    },
  ];
}

/** Audit proof of one model call: token use and the prompt's hash and size. */
function AuditLine({ decision }: { decision: ArenaDecision }) {
  const tokens = fmtTokens(decision);
  const proof = fmtPromptProof(decision);
  if (!tokens && !proof) return null;
  return (
    <span
      style={{
        display: "block",
        color: "var(--text-mute)",
        fontSize: 11,
        fontVariantNumeric: "tabular-nums",
      }}
    >
      {[tokens, proof].filter(Boolean).join(" · ")}
    </span>
  );
}

function lastRoundColumns(): DataGridColumn<ArenaDecision>[] {
  return [
    {
      key: "agent",
      header: "Agent",
      render: (d) => (
        <span style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
          <strong>{d.agent}</strong>
          <Pill
            tone={d.status === "ok" ? "positive" : d.status === "invalid" ? "warn" : "negative"}
            variant="soft"
          >
            {d.status}
          </Pill>
        </span>
      ),
    },
    {
      key: "actions",
      header: "Actions (size of equity)",
      render: (d) => (
        <span style={{ fontVariantNumeric: "tabular-nums" }}>
          {d.status !== "ok"
            ? (d.reason ?? "No usable action.")
            : d.actions && Object.keys(d.actions).length > 0
              ? fmtActions(d.actions)
              : fmtTargets(d.targets)}
        </span>
      ),
    },
    {
      key: "stops",
      header: "Stops set",
      render: (d) => (
        <span style={{ fontVariantNumeric: "tabular-nums" }}>{fmtStops(d.stops) || "none"}</span>
      ),
    },
    {
      key: "stop_exit",
      header: "Stop exits",
      render: (d) => (
        <span style={{ fontVariantNumeric: "tabular-nums" }}>
          {fmtStopExits(d.stop_exits) ?? "none"}
        </span>
      ),
    },
    {
      key: "audit",
      header: "Model call",
      render: (d) => (
        <span style={{ fontVariantNumeric: "tabular-nums", fontSize: 12 }}>
          {fmtTokens(d) ?? "usage not reported"}
          {fmtPromptProof(d) && (
            <span style={{ display: "block", color: "var(--text-mute)" }}>{fmtPromptProof(d)}</span>
          )}
        </span>
      ),
    },
  ];
}

/** What the last completed round did: each agent's action, stops, stop exits and the funding summary. */
function LastRoundPanel({ payload }: { payload: ArenaPayload }) {
  const cols = useMemo(lastRoundColumns, []);
  const last: ArenaLastRound = payload.last_round ?? {};
  const agents = payload.last_round_agents ?? [];
  const exits = last.stop_exits ?? {};
  const exitLines = Object.entries(exits)
    .map(([agent, list]) => ({ agent, text: fmtStopExits(list) }))
    .filter((x): x is { agent: string; text: string } => x.text !== null);
  const note = fundingNote(payload.funding);
  const roundNo = last.round ?? payload.rounds ?? 0;
  if (roundNo === 0 || agents.length === 0) {
    return (
      <PaneEmpty
        title="No completed round yet"
        body="The last round and its actions appear here once a round has run with a configured agent."
      />
    );
  }
  const priced = last.priced_symbols ?? [];
  const unpriced = last.unpriced_symbols ?? [];
  return (
    <div style={{ display: "grid", gap: 10 }}>
      <p style={{ margin: 0, fontSize: 12, color: "var(--text-mute)" }}>
        Round {roundNo} · market as of {last.as_of ?? payload.as_of ?? "n/a"} · priced:{" "}
        {priced.length > 0 ? priced.join(", ") : "none"}
        {unpriced.length > 0 ? ` · no price this round: ${unpriced.join(", ")}` : ""}
      </p>
      <DataGrid
        columns={cols}
        rows={agents}
        rowKey={(d) => d.agent}
        ariaLabel="Last round agent actions"
        empty={<span>No agent answered in the last round.</span>}
      />
      <div style={{ display: "grid", gap: 4, fontSize: 12 }}>
        <span style={{ color: "var(--text-mute)" }}>
          {exitLines.length === 0
            ? "No protective stop was reached in the last round."
            : "Stop exits in the last round:"}
        </span>
        {exitLines.length > 0 && (
          <ul style={{ margin: 0, paddingLeft: 18 }} aria-label="Stop exits in the last round">
            {exitLines.map((x) => (
              <li key={x.agent}>
                {x.agent}: {x.text}
              </li>
            ))}
          </ul>
        )}
      </div>
      {note && (
        <p role="note" style={{ margin: 0, color: "var(--text-mute)", fontSize: 12 }}>
          {note}
        </p>
      )}
    </div>
  );
}

function tradeColumns(): DataGridColumn<ArenaTrade>[] {
  return [
    {
      key: "t",
      header: "Time (UTC)",
      render: (t) => (
        <span style={{ fontVariantNumeric: "tabular-nums" }}>
          {new Date(t.t).toISOString().slice(0, 16).replace("T", " ")}
        </span>
      ),
    },
    { key: "agent", header: "Agent" },
    { key: "symbol", header: "Symbol" },
    { key: "side", header: "Side" },
    {
      key: "quantity",
      header: "Qty",
      numeric: true,
      align: "right",
      render: (t) => (
        <span style={{ fontVariantNumeric: "tabular-nums" }}>
          {fmtArena(t.quantity, 4)}
        </span>
      ),
    },
    {
      key: "fill_price",
      header: "Fill",
      numeric: true,
      align: "right",
      render: (t) => (
        <span style={{ fontVariantNumeric: "tabular-nums" }}>
          {fmtArena(t.fill_price, 4)}
        </span>
      ),
    },
    {
      key: "notional",
      header: "Notional",
      numeric: true,
      align: "right",
      render: (t) => (
        <span style={{ fontVariantNumeric: "tabular-nums" }}>{fmtArena(t.notional)}</span>
      ),
    },
    {
      key: "fee",
      header: "Fee",
      numeric: true,
      align: "right",
      render: (t) => (
        <span style={{ fontVariantNumeric: "tabular-nums" }}>{fmtArena(t.fee, 4)}</span>
      ),
    },
    {
      key: "reason",
      header: "Reason",
      render: (t) =>
        t.reason === "stop" ? "Stop exit" : t.reason === "rebalance" ? "Rebalance" : formatMissing,
    },
    {
      key: "realised_pnl_net",
      header: "Realised (net)",
      numeric: true,
      align: "right",
      render: (t) => (
        <span
          style={{ ...signedTone(t.realised_pnl_net), fontVariantNumeric: "tabular-nums" }}
        >
          {fmtSigned(t.realised_pnl_net)}
        </span>
      ),
    },
  ];
}

function saveText(filename: string, mime: string, content: string) {
  const blob = new Blob([content], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function stampNow(): string {
  return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}

function SetupForm({
  initial,
  busy,
  onApply,
}: {
  initial: ArenaConfig;
  busy: boolean;
  onApply: (cfg: ArenaConfig) => void;
}) {
  const [draft, setDraft] = useState<ArenaConfig>(initial);
  const [symbolsText, setSymbolsText] = useState(initial.symbols.join(", "));
  const [problems, setProblems] = useState<string[]>([]);

  const updateAgent = (idx: number, patch: Partial<ArenaAgentConfig>) =>
    setDraft((d) => ({
      ...d,
      agents: d.agents.map((a, i) => (i === idx ? { ...a, ...patch } : a)),
    }));

  const addAgent = () =>
    setDraft((d) =>
      d.agents.length >= ARENA_MAX_AGENTS
        ? d
        : {
            ...d,
            agents: [
              ...d.agents,
              {
                name: `Agent ${d.agents.length + 1}`,
                provider: "anthropic",
                model: "claude-haiku-4-5",
                prompt: "",
              },
            ],
          },
    );

  const removeAgent = (idx: number) =>
    setDraft((d) =>
      d.agents.length <= ARENA_MIN_AGENTS
        ? d
        : { ...d, agents: d.agents.filter((_, i) => i !== idx) },
    );

  const apply = () => {
    const next: ArenaConfig = { ...draft, symbols: parseSymbols(symbolsText) };
    const found = validateConfig(next);
    setProblems(found);
    if (found.length === 0) onApply(next);
  };

  return (
    <div style={{ display: "grid", gap: 14, maxWidth: 860 }}>
      <p style={{ margin: 0, color: "var(--text-mute)", fontSize: 12 }}>
        Applying starts a new competition and resets every paper book. Each agent needs its
        provider key in the environment where showMe runs (ANTHROPIC_API_KEY or
        OPENAI_API_KEY). Agents without a key are shown as blocked.
      </p>
      {draft.agents.map((agent, idx) => (
        <fieldset
          key={idx}
          style={{
            border: "1px solid var(--border-subtle)",
            borderRadius: 6,
            padding: 10,
            display: "grid",
            gap: 8,
          }}
        >
          <legend style={{ fontSize: 12, padding: "0 4px" }}>Agent {idx + 1}</legend>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
              Name
              <input
                aria-label={`Agent ${idx + 1} name`}
                value={agent.name}
                maxLength={40}
                onChange={(e) => updateAgent(idx, { name: e.target.value })}
              />
            </label>
            <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
              Provider
              <select
                aria-label={`Agent ${idx + 1} provider`}
                value={agent.provider}
                onChange={(e) =>
                  updateAgent(idx, { provider: e.target.value as ArenaProvider })
                }
              >
                {ARENA_PROVIDERS.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </label>
            <label
              style={{ display: "grid", gap: 4, fontSize: 12, flex: 1, minWidth: 180 }}
            >
              Model
              <input
                aria-label={`Agent ${idx + 1} model`}
                value={agent.model}
                maxLength={80}
                onChange={(e) => updateAgent(idx, { model: e.target.value })}
              />
            </label>
          </div>
          <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
            Prompt (optional)
            <textarea
              aria-label={`Agent ${idx + 1} prompt`}
              value={agent.prompt}
              maxLength={2000}
              rows={2}
              onChange={(e) => updateAgent(idx, { prompt: e.target.value })}
            />
          </label>
          <div>
            <button
              type="button"
              onClick={() => removeAgent(idx)}
              disabled={draft.agents.length <= ARENA_MIN_AGENTS}
            >
              Remove agent {idx + 1}
            </button>
          </div>
        </fieldset>
      ))}
      <div>
        <button
          type="button"
          onClick={addAgent}
          disabled={draft.agents.length >= ARENA_MAX_AGENTS}
        >
          Add agent
        </button>
      </div>
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
        <label style={{ display: "grid", gap: 4, fontSize: 12, minWidth: 260 }}>
          Symbols (comma separated, up to 8)
          <input
            aria-label="Symbols"
            value={symbolsText}
            onChange={(e) => setSymbolsText(e.target.value)}
          />
        </label>
        <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
          Starting capital per agent
          <input
            aria-label="Starting capital"
            type="number"
            min={100}
            step={100}
            value={draft.starting_capital}
            onChange={(e) =>
              setDraft((d) => ({ ...d, starting_capital: Number(e.target.value) }))
            }
          />
        </label>
        <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
          Fee (bps)
          <input
            aria-label="Fee in basis points"
            type="number"
            min={0}
            max={100}
            step={1}
            value={draft.fee_bps}
            onChange={(e) => setDraft((d) => ({ ...d, fee_bps: Number(e.target.value) }))}
          />
        </label>
        <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
          Slippage (bps)
          <input
            aria-label="Slippage in basis points"
            type="number"
            min={0}
            max={100}
            step={1}
            value={draft.slippage_bps}
            onChange={(e) =>
              setDraft((d) => ({ ...d, slippage_bps: Number(e.target.value) }))
            }
          />
        </label>
        <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
          Round length (seconds, {ARENA_ROUND_MIN} to {ARENA_ROUND_MAX})
          <input
            aria-label="Round length in seconds"
            type="number"
            min={ARENA_ROUND_MIN}
            max={ARENA_ROUND_MAX}
            step={60}
            value={draft.round_seconds}
            onChange={(e) =>
              setDraft((d) => ({ ...d, round_seconds: Number(e.target.value) }))
            }
          />
        </label>
      </div>
      {problems.length > 0 && (
        <ul role="alert" style={{ margin: 0, color: "var(--negative)", fontSize: 12 }}>
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      <div>
        <button type="button" onClick={apply} disabled={busy}>
          Apply and start competition
        </button>
      </div>
    </div>
  );
}

export function ARENAPane({ code }: FunctionPaneProps) {
  const [tab, setTab] = usePersistentOption<TabId>("arena.tab", TABS, "board");
  const [activity, setActivity] = usePersistentOption<ActivityId>(
    "arena.activity",
    ACTIVITY,
    "decisions",
  );
  const [pending, setPending] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  const wantsReport = tab === "report";
  const { state, data, error, refetch } = useFunction<ArenaPayload>({
    code: "ARENA",
    params: { action: wantsReport ? "report" : "view" },
  });
  const payload = data?.data as ArenaPayload | undefined;
  const sources = data?.sources ?? [];
  const asOf = payload?.as_of ?? null;
  const hasCompetition = payload?.status !== "empty" && payload !== undefined;

  const runAction = async (action: string, config?: ArenaConfig) => {
    setPending(action);
    setActionError(null);
    try {
      const res = await runFunction<ArenaPayload>(code, {
        params: config ? { action, config: configToJson(config) } : { action },
      });
      if (res.data?.status === "input_error")
        setActionError(res.data.status_reason ?? "The setup was refused.");
      if (action === "configure" && res.data?.status !== "input_error") setTab("board");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "The action failed.");
    } finally {
      setPending(null);
      setConfirmReset(false);
      refetch();
    }
  };

  const equityByAgent = useMemo(() => {
    const map = new Map<string, ArenaEquitySeries>();
    for (const s of payload?.equity ?? []) map.set(s.agent, s);
    return map;
  }, [payload?.equity]);
  const leaderColumnsMemo = useMemo(
    () => leaderColumns(equityByAgent, payload?.round_seconds),
    [equityByAgent, payload?.round_seconds],
  );
  const decisionCols = useMemo(decisionColumns, []);
  const tradeCols = useMemo(tradeColumns, []);
  const series = useMemo(() => equitySeriesToTs(payload?.equity ?? []), [payload?.equity]);

  const blocked = (payload?.leaderboard ?? []).filter((r) => r.status === "blocked");
  const marketDown = payload?.last_round?.status === "market_unavailable";
  const running =
    payload && hasCompetition ? (payload.paused ? "Paused" : "Running") : "Not started";

  const body = (() => {
    if (state === "idle" || state === "loading") return <PaneLoading rows={8} />;
    if (state === "error")
      return (
        <PaneError message={error?.message ?? "ARENA request failed."} onRetry={refetch} />
      );
    if (tab === "setup") {
      return (
        <div style={{ padding: 4 }}>
          <SetupForm
            initial={payload?.config ?? defaultDraft()}
            busy={pending !== null}
            onApply={(cfg) => void runAction("configure", cfg)}
          />
        </div>
      );
    }

    if (!payload || payload.status === "empty") {
      return (
        <PaneEmpty
          title="No competition yet"
          body={
            // The backend reason repeats the title; show only what follows it.
            (payload?.status_reason ?? "").replace(/^No competition yet\.\s*/, "") ||
            "Set up at least two agents to start a paper competition."
          }
          action={
            <button type="button" onClick={() => setTab("setup")}>
              Set up competition
            </button>
          }
        />
      );
    }
    if (payload.status === "input_error") {
      return <PaneError message={payload.status_reason ?? "The request was refused."} />;
    }

    const notices = (
      <div style={{ display: "grid", gap: 6, marginBottom: 10 }}>
        {marketDown && (
          <p role="status" style={{ margin: 0, color: "var(--warn)", fontSize: 12 }}>
            Market data unavailable for the last round: {payload.last_round?.reason}. No
            trades were made on it.
          </p>
        )}
        {blocked.length > 0 && (
          <p role="status" style={{ margin: 0, color: "var(--negative)", fontSize: 12 }}>
            Blocked:{" "}
            {blocked.map((r) => `${r.agent} (${r.status_reason ?? "no key"})`).join("; ")}.
          </p>
        )}
        {actionError && (
          <p role="alert" style={{ margin: 0, color: "var(--negative)", fontSize: 12 }}>
            {actionError}
          </p>
        )}
      </div>
    );

    if (tab === "board") {
      return (
        <div>
          {notices}
          <DataGrid
            columns={leaderColumnsMemo}
            rows={payload.leaderboard}
            rowKey={(r) => r.agent}
            ariaLabel="Alpha Arena leaderboard"
            empty={<span>No agents configured.</span>}
          />
          {fundingNote(payload.funding) && (
            <p role="note" style={{ margin: "10px 0 0", color: "var(--text-mute)", fontSize: 12 }}>
              {fundingNote(payload.funding)}
            </p>
          )}
          {payload.skipped.length > 0 && (
            <ul
              style={{
                margin: "10px 0 0",
                paddingLeft: 18,
                color: "var(--text-mute)",
                fontSize: 12,
              }}
            >
              {payload.skipped.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ul>
          )}
        </div>
      );
    }

    if (tab === "equity") {
      return (
        <div>
          {notices}
          <TimeSeriesChart
            series={series}
            height={360}
            title="Paper equity per agent"
            hideValueModes
            valueFormat={{ decimals: 2 }}
            source={SOURCE_LINE}
            asOf={asOf}
            exportName="alpha-arena-equity"
            emptyText="Equity curves appear after the first completed round."
            testId="arena-equity-chart"
          />
        </div>
      );
    }

    if (tab === "activity") {
      return (
        <div>
          {notices}
          <div style={{ marginBottom: 8 }}>
            <Segmented
              ariaLabel="Activity view"
              value={activity}
              onChange={setActivity}
              options={[
                { id: "round", label: "Last round" },
                { id: "decisions", label: `Decisions (${payload.decisions.length})` },
                { id: "trades", label: `Trades (${payload.trades.length})` },
              ]}
            />
          </div>
          {activity === "round" ? (
            <LastRoundPanel payload={payload} />
          ) : activity === "decisions" ? (
            <DataGrid
              columns={decisionCols}
              rows={payload.decisions}
              rowKey={(d) => `${d.agent}-${d.t}`}
              ariaLabel="Agent decisions"
              empty={<span>No model decisions yet.</span>}
            />
          ) : (
            <DataGrid
              columns={tradeCols}
              rows={payload.trades}
              rowKey={(t) => `${t.agent}-${t.t}-${t.symbol}`}
              ariaLabel="Paper trades"
              empty={<span>No paper fills yet.</span>}
            />
          )}
        </div>
      );
    }

    // report
    const markdown = payload.report?.markdown ?? "";
    return (
      <div style={{ display: "grid", gap: 10 }}>
        {notices}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            disabled={!payload.report}
            onClick={() => {
              const dl = reportDownload(payload, "markdown", stampNow());
              if (dl) saveText(dl.filename, dl.mime, dl.content);
            }}
          >
            Download report (Markdown)
          </button>
          <button
            type="button"
            disabled={!payload.report}
            onClick={() => {
              const dl = reportDownload(payload, "json", stampNow());
              if (dl) saveText(dl.filename, dl.mime, dl.content);
            }}
          >
            Download bundle (JSON)
          </button>
          <button
            type="button"
            disabled={payload.equity.length === 0}
            onClick={() => {
              const rows = equityCsvRows(payload.equity);
              downloadCsv("alpha-arena-equity", [...EQUITY_CSV_HEADER], rows, {
                source: SOURCE_LINE,
                asOf,
              });
            }}
          >
            Export equity (CSV)
          </button>
        </div>
        {markdown ? (
          <pre
            aria-label="Report preview"
            tabIndex={0}
            style={{
              margin: 0,
              maxHeight: 420,
              overflow: "auto",
              whiteSpace: "pre-wrap",
              fontSize: 12,
              padding: 12,
              border: "1px solid var(--border-subtle)",
              borderRadius: 6,
              background: "var(--surface-1)",
            }}
          >
            {markdown}
          </pre>
        ) : (
          <PaneEmpty
            title="Report not ready"
            body="The report is generated with the next completed round."
          />
        )}
      </div>
    );
  })();

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Alpha Arena"
          subtitle={
            payload
              ? `${payload.leaderboard.length} agents · ${payload.rounds ?? 0} rounds · paper only`
              : "Paper-only LLM competition"
          }
          trailing={
            <FunctionControlGroup>
              <LoadStatePill state={state} status={payload?.status} />
              <Pill tone="neutral" variant="soft" withDot={false}>
                Paper only
              </Pill>
              <span
                data-testid="arena-live-state"
                title={ARENA_LIVE_UNAVAILABLE}
                aria-label={`Live trading: unavailable. ${ARENA_LIVE_UNAVAILABLE}`}
              >
                <Pill tone="muted" variant="soft" withDot={false}>
                  Live unavailable
                </Pill>
              </span>
              <Pill
                tone={payload?.paused ? "warn" : hasCompetition ? "positive" : "muted"}
                variant="soft"
              >
                {running}
              </Pill>
              {hasCompetition && (
                <>
                  <button
                    type="button"
                    onClick={() => void runAction(payload?.paused ? "resume" : "pause")}
                    disabled={pending !== null}
                  >
                    {payload?.paused ? "Resume" : "Pause"}
                  </button>
                  <button
                    type="button"
                    onClick={() => void runAction("force_round")}
                    disabled={pending !== null || payload?.paused}
                  >
                    Run round now
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      confirmReset ? void runAction("reset") : setConfirmReset(true)
                    }
                    disabled={pending !== null}
                  >
                    {confirmReset ? "Confirm reset" : "Reset books"}
                  </button>
                </>
              )}
            </FunctionControlGroup>
          }
        />
        <PaneBody>
          <div style={{ display: "grid", gap: 10 }}>
            <Tabs
              ariaLabel="Alpha Arena sections"
              active={tab}
              onChange={(id) => setTab(id as TabId)}
              items={[
                { id: "board", label: "Leaderboard" },
                { id: "equity", label: "Equity" },
                { id: "activity", label: "Decisions & trades" },
                { id: "setup", label: "Setup" },
                { id: "report", label: "Report" },
              ]}
            />
            {body}
          </div>
        </PaneBody>
        <PaneFooter>
          <span style={{ fontSize: 12, color: "var(--text-mute)" }}>
            {SOURCE_LINE} {asOf ? `As of ${asOf}.` : "As of: no completed round yet."}{" "}
            {sources.length > 0 ? `Sources: ${sources.join("; ")}. ` : ""}
            {payload?.disclaimer ?? DISCLAIMER}
          </span>
        </PaneFooter>
      </Pane>
    </div>
  );
}
