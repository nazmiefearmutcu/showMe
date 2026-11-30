"""Leaderboard, chart series and the evaluation report bundle for Alpha Arena.

Everything here is derived from the persisted competition state. A metric
without enough observations is ``None`` and listed under ``skipped`` in the
bundle; nothing is filled in with zero or a demo value.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Mapping

from . import arena_metrics as m
from . import arena_llm as llm_mod
from .arena_engine import ArenaState, _iso

SCHEMA = "showme.arena.report/1"
PAPER_DISCLAIMER = (
    "Paper trading only. Fills are simulated on delayed, keyless market data with the fee and "
    "slippage shown. No order is sent to any broker or exchange."
)
MARKET_SOURCE = "Yahoo Finance hourly bars via the showMe yfinance adapter (delayed reference)"


def _agent_status(state: ArenaState, name: str, key_ok: bool, rounds_done: int) -> tuple[str, str | None]:
    if not key_ok:
        env = llm_mod.PROVIDER_KEY_ENV[_provider_of(state, name)]
        return "blocked", f"{env} is not set"
    if state.paused:
        return "paused", "Competition paused"
    if rounds_done == 0:
        return "waiting", "No completed round yet"
    last = [d for d in state.books[name].decisions if d.get("round") == state.rounds]
    if last and last[-1].get("status") in ("invalid", "error"):
        return "degraded", str(last[-1].get("reason") or "last decision was not usable")
    return "active", None


def _provider_of(state: ArenaState, name: str) -> str:
    for agent in state.config.agents:
        if agent.name == name:
            return agent.provider
    return "anthropic"


def leaderboard(state: ArenaState, key_ok: Mapping[str, bool] | None = None) -> list[dict[str, Any]]:
    cfg = state.config
    rows: list[dict[str, Any]] = []
    for agent in cfg.agents:
        book = state.books[agent.name]
        ok = bool((key_ok or {}).get(agent.name, True))
        curve = [p["equity"] for p in book.equity_curve]
        rounds_done = max(0, len(curve) - 1)
        status, reason = _agent_status(state, agent.name, ok, rounds_done)
        has_metrics = rounds_done > 0
        last_equity = curve[-1] if has_metrics else None
        sharpe, sharpe_n = m.sharpe_ratio(curve, cfg.round_seconds) if has_metrics else (None, 0)
        win, win_n = m.win_rate_pct(book.realised_fills) if has_metrics else (None, 0)
        rows.append(
            {
                "agent": agent.name,
                "provider": agent.provider,
                "model": agent.model,
                "mode": "paper",
                "status": status,
                "status_reason": reason,
                "rounds": rounds_done,
                "equity": last_equity,
                "return_pct": m.total_return_pct(cfg.starting_capital, last_equity),
                "max_drawdown_pct": m.max_drawdown_pct(curve) if has_metrics else None,
                "sharpe": sharpe,
                "sharpe_n": sharpe_n,
                "turnover": m.turnover_ratio(book.traded_notional, cfg.starting_capital) if has_metrics else None,
                "win_rate_pct": win,
                "win_n": win_n,
                "unrealised_pnl": book.unrealised_pnl() if has_metrics else None,
                "open_positions": len(book.positions_view()),
                "fees_paid": round(book.fees_paid, 4),
                # Funding is charged only on intervals whose history was read; None before the first round.
                "funding_paid": round(book.funding_paid, 4) if has_metrics else None,
                "tokens": book.tokens,
            }
        )
    rows.sort(key=lambda r: (r["equity"] is None, -(r["equity"] or 0.0), r["agent"]))
    return rows


def equity_series(state: ArenaState) -> list[dict[str, Any]]:
    out = []
    for agent in state.config.agents:
        book = state.books[agent.name]
        points = [{"t": int(p["t"]), "v": float(p["equity"])} for p in book.equity_curve]
        if len(points) < 2:
            continue
        out.append({"agent": agent.name, "points": points})
    return out


def recent_decisions(state: ArenaState, limit: int, *, include_prompt: bool = False) -> list[dict[str, Any]]:
    """Newest decisions first. The prompt text is left out of the pane payload unless asked for (audit bundle)."""
    rows: list[dict[str, Any]] = []
    for agent in state.config.agents:
        for entry in state.books[agent.name].decisions:
            row = dict(entry)
            if not include_prompt:
                row.pop("prompt", None)
            rows.append(row)
    rows.sort(key=lambda r: (int(r.get("t") or 0), str(r.get("agent"))), reverse=True)
    return rows[:limit]


def recent_trades(state: ArenaState, limit: int) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for agent in state.config.agents:
        for trade in state.books[agent.name].trades:
            rows.append({"agent": agent.name, **trade})
    rows.sort(key=lambda r: (int(r.get("t") or 0), str(r.get("agent"))), reverse=True)
    return rows[:limit]


def skipped_metrics(rows: list[dict[str, Any]]) -> list[str]:
    skipped: list[str] = []
    for row in rows:
        if row["status"] in ("blocked", "waiting"):
            skipped.append(f"{row['agent']}: no metrics ({row['status_reason']})")
            continue
        if row["sharpe"] is None:
            skipped.append(
                f"{row['agent']}: Sharpe needs at least {m.MIN_SHARPE_RETURNS} round returns (have {row['sharpe_n']})"
            )
        if row["win_rate_pct"] is None:
            skipped.append(f"{row['agent']}: win rate needs at least one reducing or closing fill")
    return skipped


def build_bundle(
    state: ArenaState,
    rows: list[dict[str, Any]],
    *,
    as_of: str | None,
    generated_at: str,
    key_ok: Mapping[str, bool],
    trade_limit: int = 500,
    decision_limit: int = 500,
) -> dict[str, Any]:
    cfg = state.config
    skipped = skipped_metrics(rows)
    if not key_ok or not all(key_ok.values()):
        missing = [a.name for a in cfg.agents if not key_ok.get(a.name, True)]
        if missing:
            skipped.append("Blocked agents (no key): " + ", ".join(missing))
    sources = [MARKET_SOURCE] + [
        f"{p} ({', '.join(sorted({a.model for a in cfg.agents if a.provider == p}))})"
        for p in sorted({a.provider for a in cfg.agents})
    ]
    return {
        "schema": SCHEMA,
        "generated_at": generated_at,
        "as_of": as_of,
        "mode": "paper",
        "disclaimer": PAPER_DISCLAIMER,
        "config": cfg.to_public(),
        "rounds": state.rounds,
        "started_at": _iso(state.started_ms),
        "sources": sources,
        "leaderboard": rows,
        "equity_curves": [
            {
                "agent": agent.name,
                "points": [
                    {"t": _iso(int(p["t"])), "equity": p["equity"]}
                    for p in state.books[agent.name].equity_curve
                ],
            }
            for agent in cfg.agents
        ],
        "decisions": recent_decisions(state, decision_limit, include_prompt=True),
        "trades": recent_trades(state, trade_limit),
        "skipped": skipped,
    }


def bundle_markdown(bundle: dict[str, Any]) -> str:
    cfg = bundle["config"]
    lines: list[str] = []
    lines.append("# Alpha Arena evaluation report")
    lines.append("")
    lines.append(bundle["disclaimer"])
    lines.append("")
    lines.append(f"- Generated: {bundle['generated_at']}")
    lines.append(f"- Market data as of: {bundle['as_of'] or 'not yet available'}")
    lines.append(f"- Competition started: {bundle['started_at']}; completed rounds: {bundle['rounds']}")
    lines.append(f"- Symbols: {', '.join(cfg['symbols'])}")
    lines.append(
        f"- Starting capital per agent: {cfg['starting_capital']:,.2f}; fee {cfg['fee_bps']:g} bps; "
        f"slippage {cfg['slippage_bps']:g} bps; round {cfg['round_seconds']} s"
    )
    lines.append("- Sources: " + "; ".join(bundle["sources"]))
    lines.append("")
    lines.append("## Leaderboard")
    lines.append("")
    lines.append("| Agent | Status | Equity | Return % | Max DD % | Sharpe (n) | Turnover | Win % (n) | Unrealised | Fees | Tokens |")
    lines.append("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
    for r in bundle["leaderboard"]:
        lines.append(
            "| {agent} | {status} | {eq} | {ret} | {dd} | {sh} | {to} | {win} | {upnl} | {fees} | {tok} |".format(
                agent=r["agent"],
                status=r["status"],
                eq=_fmt(r["equity"], 2),
                ret=_fmt(r["return_pct"], 2),
                dd=_fmt(r["max_drawdown_pct"], 2),
                sh=f"{_fmt(r['sharpe'], 2)} ({r['sharpe_n']})",
                to=_fmt(r["turnover"], 2),
                win=f"{_fmt(r['win_rate_pct'], 1)} ({r['win_n']})",
                upnl=_fmt(r["unrealised_pnl"], 2),
                fees=_fmt(r["fees_paid"], 2),
                tok=r["tokens"],
            )
        )
    lines.append("")
    lines.append("Definitions:")
    for key, text in m.METRIC_DEFINITIONS.items():
        lines.append(f"- {key}: {text}")
    lines.append("")
    lines.append("## Equity curves (last 20 points per agent)")
    for curve in bundle["equity_curves"]:
        pts = curve["points"][-20:]
        if len(pts) < 2:
            lines.append(f"- {curve['agent']}: no completed rounds")
            continue
        lines.append("")
        lines.append(f"### {curve['agent']}")
        lines.append("| Time (UTC) | Equity |")
        lines.append("|---|---:|")
        for p in pts:
            lines.append(f"| {p['t']} | {_fmt(p['equity'], 2)} |")
    lines.append("")
    lines.append("## Decisions (latest first, up to 50)")
    lines.append("")
    lines.append("| Time (UTC) | Agent | Status | Targets | Rationale or reason |")
    lines.append("|---|---|---|---|---|")
    for d in bundle["decisions"][:50]:
        targets = ", ".join(f"{k} {v:+.2f}" for k, v in (d.get("targets") or {}).items()) or "flat"
        text = (d.get("rationale") or d.get("reason") or "").replace("|", "/").replace("\n", " ")
        unpriced = d.get("unpriced_targets") or []
        if unpriced:
            text = f"{text} (not traded, no price this round: {', '.join(unpriced)})".strip()
        lines.append(f"| {_iso(int(d.get('t') or 0))} | {d.get('agent')} | {d.get('status')} | {targets} | {text} |")
    lines.append("")
    lines.append("## Skipped sections")
    if bundle["skipped"]:
        lines.extend(f"- {item}" for item in bundle["skipped"])
    else:
        lines.append("- None")
    lines.append("")
    lines.append("Methodology: round-by-round equity marked at the snapshot close; holdings without a fresh price are carried at the last known price. Sharpe uses round returns annualised by the round length, risk-free rate 0.")
    return "\n".join(lines) + "\n"


def _fmt(value: Any, digits: int) -> str:
    if value is None:
        return "n/a"
    return f"{float(value):,.{digits}f}"


def now_iso() -> str:
    return datetime.now(tz=timezone.utc).isoformat()
