"""Alpha Arena engine: configuration, persisted competition state and rounds.

A competition runs several LLM agents on the same market snapshot. Each round:

1. fetch the latest hourly closes for every configured symbol (free, keyless
   Yahoo data through the existing adapter; a symbol without bars is a gap),
2. ask every agent with a configured key for target weights, in parallel,
3. execute the valid targets in that agent's own paper book (fees and slippage
   from the shared PaperBroker), and
4. mark every book at the snapshot prices and record the decision.

Nothing here can reach a broker. Live execution is out of scope for this build.
API keys come from the environment and are never written to the state file.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import math
import os
import re
import tempfile
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Awaitable, Callable, Mapping

from showme.engine.services.funding_history import FundingFetcher, perp_symbol

from . import arena_llm as llm_mod
from .arena_book import AgentBook

SCHEMA_VERSION = 1
MIN_AGENTS = 2
MAX_AGENTS = 6
MAX_SYMBOLS = 8
MIN_ROUND_SECONDS = 60
MAX_ROUND_SECONDS = 3600
MAX_FEE_BPS = 100.0
MAX_SLIPPAGE_BPS = 100.0
MIN_CAPITAL = 100.0
MAX_CAPITAL = 10_000_000.0
SNAPSHOT_BARS = 24
LOOKBACK_HOURS = 48
ROUND_TIMEOUT_S = 40.0
MAX_RECENT_ROWS = 100
MAX_FUNDING_GAPS = 200

_SYMBOL_RE = re.compile(r"^[A-Z0-9.^=\-]{1,16}$")
_NAME_RE = re.compile(r"^[A-Za-z0-9 _.\-]{1,40}$")

DEFAULT_SYMBOLS = ["BTC-USD", "ETH-USD"]
DEFAULT_CAPITAL = 10_000.0
DEFAULT_FEE_BPS = 10.0
DEFAULT_SLIPPAGE_BPS = 5.0
DEFAULT_ROUND_SECONDS = 900

MarketBars = Mapping[str, list[tuple[int, float]]]
MarketFetcher = Callable[[list[str]], Awaitable[tuple[dict[str, list[tuple[int, float]]], dict[str, str]]]]
Clock = Callable[[], int]


class ConfigError(ValueError):
    """A configuration value is out of range; the message names the field."""


@dataclass(frozen=True)
class AgentConfig:
    name: str
    provider: str
    model: str
    prompt: str = ""


@dataclass(frozen=True)
class ArenaConfig:
    agents: tuple[AgentConfig, ...]
    symbols: tuple[str, ...]
    starting_capital: float = DEFAULT_CAPITAL
    fee_bps: float = DEFAULT_FEE_BPS
    slippage_bps: float = DEFAULT_SLIPPAGE_BPS
    round_seconds: int = DEFAULT_ROUND_SECONDS

    def to_public(self) -> dict[str, Any]:
        """Config as shown to users. Contains no key material; there is none to show."""
        return {
            "agents": [
                {"name": a.name, "provider": a.provider, "model": a.model, "prompt": a.prompt}
                for a in self.agents
            ],
            "symbols": list(self.symbols),
            "starting_capital": self.starting_capital,
            "fee_bps": self.fee_bps,
            "slippage_bps": self.slippage_bps,
            "round_seconds": self.round_seconds,
        }


def _num(raw: Any, field_name: str, lo: float, hi: float, default: float) -> float:
    if raw in (None, ""):
        return default
    try:
        value = float(raw)
    except (TypeError, ValueError) as exc:
        raise ConfigError(f"{field_name} must be a number") from exc
    if not math.isfinite(value) or value < lo or value > hi:
        raise ConfigError(f"{field_name} must be between {lo:g} and {hi:g}")
    return value


def parse_config(raw: Mapping[str, Any] | str | None) -> ArenaConfig:
    """Validate a configuration. Raises ConfigError with the offending field."""
    if isinstance(raw, str):
        try:
            raw = json.loads(raw) if raw.strip() else {}
        except json.JSONDecodeError as exc:
            raise ConfigError("config must be valid JSON") from exc
    if raw is None:
        raw = {}
    if not isinstance(raw, Mapping):
        raise ConfigError("config must be an object")

    agents_raw = raw.get("agents")
    if not isinstance(agents_raw, list) or not (MIN_AGENTS <= len(agents_raw) <= MAX_AGENTS):
        raise ConfigError(f"agents must be a list of {MIN_AGENTS} to {MAX_AGENTS} entries")
    agents: list[AgentConfig] = []
    seen: set[str] = set()
    for idx, item in enumerate(agents_raw, start=1):
        if not isinstance(item, Mapping):
            raise ConfigError(f"agent {idx} must be an object")
        name = str(item.get("name") or "").strip()
        if not _NAME_RE.match(name):
            raise ConfigError(f"agent {idx} needs a name of 1 to 40 letters, digits, spaces or _.-")
        if name.lower() in seen:
            raise ConfigError(f"agent name '{name}' is used twice")
        seen.add(name.lower())
        provider = str(item.get("provider") or "").strip().lower()
        if provider not in llm_mod.PROVIDER_KEY_ENV:
            raise ConfigError(f"agent '{name}' provider must be anthropic or openai")
        model = str(item.get("model") or "").strip() or llm_mod.DEFAULT_MODELS[provider]
        if len(model) > 80:
            raise ConfigError(f"agent '{name}' model name is too long")
        prompt = str(item.get("prompt") or "").strip()
        if len(prompt) > llm_mod.MAX_PROMPT_CHARS:
            raise ConfigError(f"agent '{name}' prompt is longer than {llm_mod.MAX_PROMPT_CHARS} characters")
        agents.append(AgentConfig(name=name, provider=provider, model=model, prompt=prompt))

    symbols_raw = raw.get("symbols")
    if isinstance(symbols_raw, str):
        symbols_raw = [s for s in re.split(r"[,\s]+", symbols_raw) if s]
    if not isinstance(symbols_raw, list) or not symbols_raw:
        symbols_raw = list(DEFAULT_SYMBOLS)
    symbols: list[str] = []
    for sym in symbols_raw:
        text = str(sym).strip().upper()
        if not _SYMBOL_RE.match(text):
            raise ConfigError(f"symbol '{text or '?'}' is not a valid ticker")
        if text not in symbols:
            symbols.append(text)
    if len(symbols) > MAX_SYMBOLS:
        raise ConfigError(f"at most {MAX_SYMBOLS} symbols")

    capital = _num(raw.get("starting_capital"), "starting_capital", MIN_CAPITAL, MAX_CAPITAL, DEFAULT_CAPITAL)
    fee = _num(raw.get("fee_bps"), "fee_bps", 0.0, MAX_FEE_BPS, DEFAULT_FEE_BPS)
    slip = _num(raw.get("slippage_bps"), "slippage_bps", 0.0, MAX_SLIPPAGE_BPS, DEFAULT_SLIPPAGE_BPS)
    round_s = int(
        _num(raw.get("round_seconds"), "round_seconds", MIN_ROUND_SECONDS, MAX_ROUND_SECONDS, DEFAULT_ROUND_SECONDS)
    )
    return ArenaConfig(
        agents=tuple(agents),
        symbols=tuple(symbols),
        starting_capital=capital,
        fee_bps=fee,
        slippage_bps=slip,
        round_seconds=round_s,
    )


# ── Market snapshot ──────────────────────────────────────────────────────


@dataclass
class Snapshot:
    prices: dict[str, float] = field(default_factory=dict)
    bar_ms: dict[str, int] = field(default_factory=dict)
    closes: dict[str, list[float | None]] = field(default_factory=dict)
    missing: dict[str, str] = field(default_factory=dict)

    @property
    def as_of_ms(self) -> int | None:
        return max(self.bar_ms.values()) if self.bar_ms else None


def build_snapshot(symbols: list[str], bars: MarketBars, errors: Mapping[str, str]) -> Snapshot:
    snap = Snapshot()
    for sym in symbols:
        series = sorted((int(t), float(c)) for t, c in bars.get(sym, []) if c is not None and math.isfinite(c))
        series = [(t, c) for t, c in series if c > 0]
        if not series:
            snap.missing[sym] = errors.get(sym) or "no bars returned"
            continue
        last_t, last_c = series[-1]
        snap.prices[sym] = last_c
        snap.bar_ms[sym] = last_t
        snap.closes[sym] = [c for _, c in series[-SNAPSHOT_BARS:]]
    return snap


def _iso(ms: int | None) -> str | None:
    if ms is None:
        return None
    return datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc).isoformat()


# ── Persisted state ──────────────────────────────────────────────────────


@dataclass
class ArenaState:
    config: ArenaConfig
    started_ms: int
    paused: bool = False
    rounds: int = 0
    next_round_ms: int | None = None
    last_round: dict[str, Any] = field(default_factory=dict)
    books: dict[str, AgentBook] = field(default_factory=dict)
    # Market as-of of the last round that had prices. Kept apart from last_round so
    # an unavailable round does not erase the as-of of the equities still shown.
    last_market_as_of: str | None = None
    # Funding accrues over the interval since this instant; None until the first round.
    funding_cursor_ms: int | None = None
    # Intervals whose funding history could not be read. They were not charged.
    funding_gaps: list[dict[str, Any]] = field(default_factory=list)

    @classmethod
    def fresh(cls, config: ArenaConfig, now_ms: int) -> "ArenaState":
        state = cls(config=config, started_ms=now_ms, next_round_ms=now_ms, funding_cursor_ms=now_ms)
        for agent in config.agents:
            book = AgentBook(
                agent.name,
                config.starting_capital,
                fee_bps=config.fee_bps,
                slippage_bps=config.slippage_bps,
            )
            book.record_equity(now_ms, config.starting_capital)
            state.books[agent.name] = book
        return state

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema": SCHEMA_VERSION,
            "config": self.config.to_public(),
            "started_ms": self.started_ms,
            "paused": self.paused,
            "rounds": self.rounds,
            "next_round_ms": self.next_round_ms,
            "last_round": self.last_round,
            "last_market_as_of": self.last_market_as_of,
            "funding_cursor_ms": self.funding_cursor_ms,
            "funding_gaps": self.funding_gaps,
            "books": {name: book.to_dict() for name, book in self.books.items()},
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> "ArenaState":
        config = parse_config(data["config"])
        state = cls(
            config=config,
            started_ms=int(data["started_ms"]),
            paused=bool(data.get("paused", False)),
            rounds=int(data.get("rounds", 0)),
            next_round_ms=data.get("next_round_ms"),
            last_round=dict(data.get("last_round") or {}),
            last_market_as_of=data.get("last_market_as_of"),
            funding_cursor_ms=data.get("funding_cursor_ms"),
            funding_gaps=list(data.get("funding_gaps") or []),
        )
        for name, raw in (data.get("books") or {}).items():
            state.books[name] = AgentBook.from_dict(raw)
        return state


class ArenaStore:
    """JSON file under the app runtime directory, written atomically."""

    def __init__(self, path: Path) -> None:
        self.path = path

    def load(self) -> ArenaState | None:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return None
        except (OSError, json.JSONDecodeError):
            return None
        if not isinstance(data, dict) or data.get("schema") != SCHEMA_VERSION:
            return None
        try:
            return ArenaState.from_dict(data)
        except (KeyError, TypeError, ValueError, ConfigError):
            return None

    def save(self, state: ArenaState) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = json.dumps(state.to_dict(), ensure_ascii=False, default=str)
        fd, tmp = tempfile.mkstemp(dir=str(self.path.parent), prefix=".arena-", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(payload)
            os.replace(tmp, self.path)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)


# ── Rounds ───────────────────────────────────────────────────────────────


def key_status(config: ArenaConfig) -> dict[str, dict[str, Any]]:
    out: dict[str, dict[str, Any]] = {}
    for agent in config.agents:
        has_key = llm_mod.api_key_for(agent.provider) is not None
        out[agent.name] = {
            "has_key": has_key,
            "env_var": llm_mod.PROVIDER_KEY_ENV[agent.provider],
        }
    return out


def _book_payload(book: AgentBook, prices: Mapping[str, float]) -> dict[str, Any]:
    equity = book.mark(prices)
    weights = {}
    for pos in book.positions_view():
        px = prices.get(pos["symbol"])
        if px and equity > 0:
            weights[pos["symbol"]] = round(pos["quantity"] * px / equity, 6)
    return {
        "equity": round(equity, 4),
        "cash": round(book.broker.cash, 4),
        "current_weights": weights,
        "stop_levels": {sym: stop["price"] for sym, stop in sorted(book.stops.items())},
        "funding_paid_so_far": round(book.funding_paid, 6),
    }


def _plan_from_decision(
    book: AgentBook,
    decision: llm_mod.Decision,
    snap: Snapshot,
    symbols: list[str],
) -> tuple[dict[str, float], dict[str, float], str | None]:
    """Full target weights and stop levels for one agent's decision, or the reason it is invalid.

    Legacy ``targets`` replies keep their meaning: a symbol left out is flat. Action
    replies: hold keeps the current weight, buy and sell set the signed size, and a
    symbol left out of the actions is held unchanged.
    """
    if decision.form != "actions":
        return dict(decision.targets), {}, None

    targets: dict[str, float] = {}
    for sym in symbols:
        if sym in decision.actions:
            if decision.actions[sym]["action"] == "hold":
                targets[sym] = book.weight(sym, snap.prices)
            else:
                targets[sym] = decision.targets[sym]
        elif book.signed_qty(sym) != 0.0:
            targets[sym] = book.weight(sym, snap.prices)
    total = sum(abs(w) for w in targets.values())
    if total > 1.0 + 1e-9:
        return {}, {}, f"combined exposure {total:.3f} is above 1 once held positions are counted"

    stops: dict[str, float] = {}
    for sym, stop in decision.stops.items():
        if sym not in snap.prices:
            continue  # no price this round: the stop cannot be checked, so it is not set
        held = book.signed_qty(sym)
        action = decision.actions.get(sym, {}).get("action")
        if action == "hold" and held == 0.0:
            return {}, {}, f"stop for '{sym}' has no open position to protect"
        last = snap.prices[sym]
        # The side the stop protects: a buy or sell sets it on the position the trade will open,
        # a hold protects the position already held.
        action = decision.actions.get(sym, {}).get("action")
        side = 1.0 if action == "buy" else -1.0 if action == "sell" else (1.0 if held > 0 else -1.0)
        if side > 0 and stop >= last:
            return {}, {}, f"stop for '{sym}' must be below the last price {last:g} for a long position"
        if side < 0 and stop <= last:
            return {}, {}, f"stop for '{sym}' must be above the last price {last:g} for a short position"
        stops[sym] = stop
    return targets, stops, None


async def _accrue_funding(
    state: ArenaState,
    prices: Mapping[str, float],
    now_ms: int,
    funding_fetcher: FundingFetcher | None,
) -> dict[str, Any]:
    """Charge perpetual funding for the interval since the last round, or record it as a gap.

    The interval is charged only when every perpetual position's funding history was read;
    otherwise nothing is charged for it and the interval is recorded in ``funding_gaps``.
    Positions are the ones held at the start of this round, which are the ones held
    through the interval because trades only happen inside a round.
    """
    cursor = state.funding_cursor_ms
    state.funding_cursor_ms = now_ms
    if cursor is None or now_ms <= cursor:
        return {"status": "not_started", "reason": "funding accrues from the round after the competition starts"}
    perp_held = sorted({
        sym for book in state.books.values() for sym in book.held_symbols() if perp_symbol(sym) is not None
    })
    if not perp_held:
        return {"status": "no_perpetual_positions", "reason": "no open position in a perpetual symbol"}
    if funding_fetcher is None:
        return {"status": "not_configured", "reason": "no funding source is configured for this run", "symbols": perp_held}
    events, errors = await funding_fetcher(perp_held, cursor, now_ms)
    missing = {sym: errors.get(sym, "no funding history returned") for sym in perp_held if sym not in events}
    missing.update({sym: why for sym, why in errors.items() if sym in perp_held})
    if missing:
        gap = {"from_ms": cursor, "to_ms": now_ms, "reasons": missing}
        state.funding_gaps.append(gap)
        if len(state.funding_gaps) > MAX_FUNDING_GAPS:
            del state.funding_gaps[: len(state.funding_gaps) - MAX_FUNDING_GAPS]
        return {"status": "gap", "reason": "funding history unavailable; this interval is not charged", "missing": missing}
    charged = 0
    for book in state.books.values():
        for sym in book.held_symbols():
            if sym in events and sym in prices:
                charged += len(book.accrue_funding(sym, [e for e in events[sym] if cursor < e[0] <= now_ms], price=float(prices[sym])))
            elif sym in events:
                # Priced by the book's last mark when the symbol has no price this round.
                pos = book.broker._positions.get(sym)
                ref = (pos.current_price or pos.entry_price) if pos else None
                if ref:
                    charged += len(book.accrue_funding(sym, [e for e in events[sym] if cursor < e[0] <= now_ms], price=float(ref)))
    return {"status": "ok", "symbols": perp_held, "events_charged": charged}


async def run_round(
    state: ArenaState,
    *,
    now_ms: int,
    fetcher: MarketFetcher,
    llm: llm_mod.LlmCaller,
    key_lookup: Callable[[str], str | None] = llm_mod.api_key_for,
    round_timeout: float = ROUND_TIMEOUT_S,
    funding_fetcher: FundingFetcher | None = None,
) -> dict[str, Any]:
    """Run one competition round in place and return the round summary.

    Order inside a round: market snapshot, perpetual funding for the interval since the
    last round, protective stops reached by the new bar, then each agent's decision.
    """
    config = state.config
    state.next_round_ms = now_ms + config.round_seconds * 1000
    try:
        bars, errors = await fetcher(list(config.symbols))
    except Exception as exc:  # network or adapter failure; the message is shown, not the trace
        bars, errors = {}, {sym: f"market fetch failed: {type(exc).__name__}" for sym in config.symbols}
    snap = build_snapshot(list(config.symbols), bars, errors)
    if not snap.prices:
        summary = {
            "status": "market_unavailable",
            "at_ms": now_ms,
            "round": state.rounds,
            "reason": "No price bars returned for any symbol: " + "; ".join(
                f"{sym}: {why}" for sym, why in sorted(snap.missing.items())
            ),
        }
        state.last_round = summary
        return summary

    round_no = state.rounds + 1
    funding_summary = await _accrue_funding(state, snap.prices, now_ms, funding_fetcher)
    stop_exits: dict[str, list[dict[str, Any]]] = {}
    for name, book in state.books.items():
        exits = await book.exit_stops(snap.prices, snap.bar_ms, when_ms=now_ms, round_no=round_no)
        if exits:
            stop_exits[name] = exits

    snapshot_payload = {
        "as_of": _iso(snap.as_of_ms),
        "round": round_no,
        "interval": "1h",
        "symbols": {
            sym: {
                "last_close": snap.prices[sym],
                "bar_time": _iso(snap.bar_ms[sym]),
                "recent_closes": snap.closes[sym],
            }
            for sym in snap.prices
        },
        "unpriced_symbols": sorted(snap.missing),
    }

    prompts: dict[str, dict[str, Any]] = {}

    async def one_agent(agent: AgentConfig) -> dict[str, Any]:
        book = state.books[agent.name]
        if key_lookup(agent.provider) is None:
            return {"agent": agent.name, "status": "blocked", "reason": f"{llm_mod.PROVIDER_KEY_ENV[agent.provider]} is not set"}
        system, user = llm_mod.build_prompt(agent.prompt, snapshot_payload, _book_payload(book, snap.prices))
        # The prompt is logged exactly as sent, so every decision can be audited later.
        prompt_text = system + "\n\n" + user
        prompts[agent.name] = {
            "prompt_sha256": hashlib.sha256(prompt_text.encode("utf-8")).hexdigest(),
            "prompt_chars": len(prompt_text),
            "prompt": prompt_text,
        }
        try:
            reply = await asyncio.wait_for(llm(agent.provider, agent.model, system, user), timeout=round_timeout)
        except asyncio.TimeoutError:
            entry = {"agent": agent.name, "status": "error", "reason": f"model did not answer within {round_timeout:g}s"}
            return entry
        except Exception as exc:  # provider error; LlmCallError messages carry no key material
            return {"agent": agent.name, "status": "error", "reason": str(exc)[:200] or type(exc).__name__}

        book.tokens += int(reply.input_tokens) + int(reply.output_tokens)
        decision = llm_mod.parse_decision(reply.text, config.symbols)
        entry: dict[str, Any] = {
            "agent": agent.name,
            "provider": agent.provider,
            "model": agent.model,
            "input_tokens": int(reply.input_tokens),
            "output_tokens": int(reply.output_tokens),
        }
        if not decision.ok:
            entry.update({"status": "invalid", "reason": decision.error, "targets": {}, "rationale": "", "actions": {}})
            return entry
        targets, stops, plan_error = _plan_from_decision(book, decision, snap, list(config.symbols))
        if plan_error is not None:
            entry.update({"status": "invalid", "reason": plan_error, "targets": {}, "rationale": decision.rationale, "actions": decision.actions})
            return entry
        # A target for a symbol with no price this round cannot be executed honestly
        # (there is no fill price), so it is reported and left out of the trades.
        unpriced = sorted(sym for sym in targets if sym not in snap.prices)
        priced_targets = {sym: w for sym, w in targets.items() if sym in snap.prices}
        fills = await book.rebalance(priced_targets, snap.prices, when_ms=now_ms, round_no=round_no)
        for sym in list(book.stops):
            if book.signed_qty(sym) == 0.0:
                book.clear_stop(sym)
        applied_stops: dict[str, float] = {}
        for sym, stop in stops.items():
            # set_stop is a no-op when the trade did not open a position (below the minimum notional).
            book.set_stop(sym, stop, bar_ms=int(snap.bar_ms[sym]))
            if sym in book.stops:
                applied_stops[sym] = stop
        entry.update(
            {
                "status": "ok",
                "reason": None,
                "targets": targets,
                "rationale": decision.rationale,
                "actions": decision.actions,
                "stops": applied_stops,
                "fills": len(fills),
                "unpriced_targets": unpriced,
            }
        )
        return entry

    active = [a for a in config.agents if key_lookup(a.provider) is not None]
    results = await asyncio.gather(*(one_agent(a) for a in active)) if active else []
    blocked = [
        {
            "agent": a.name,
            "status": "blocked",
            "reason": f"{llm_mod.PROVIDER_KEY_ENV[a.provider]} is not set",
        }
        for a in config.agents
        if key_lookup(a.provider) is None
    ]

    for entry in results:
        book = state.books[entry["agent"]]
        equity = book.mark(snap.prices)
        book.record_equity(now_ms, equity)
        entry["equity"] = round(equity, 4)
        entry["t"] = now_ms
        entry["round"] = round_no
        entry["stop_exits"] = [
            {"symbol": t["symbol"], "fill_price": t["fill_price"], "fee": t["fee"]}
            for t in stop_exits.get(entry["agent"], [])
        ]
        entry.update(prompts.get(entry["agent"], {}))
        if entry.get("status") in ("ok", "invalid", "error"):
            book.record_decision(dict(entry))
    for name, exits in stop_exits.items():
        if not any(e["agent"] == name for e in results):
            book = state.books[name]
            book.record_equity(now_ms, book.mark(snap.prices))

    state.rounds = round_no
    summary = {
        "status": "ok",
        "at_ms": now_ms,
        "round": round_no,
        "as_of": _iso(snap.as_of_ms),
        "priced_symbols": sorted(snap.prices),
        "unpriced_symbols": sorted(snap.missing),
        "funding": funding_summary,
        "stop_exits": {name: [{"symbol": t["symbol"], "fill_price": t["fill_price"]} for t in exits] for name, exits in stop_exits.items()},
        "agents": results + blocked,
    }
    state.last_round = summary
    state.last_market_as_of = summary["as_of"]
    return summary
