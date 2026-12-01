"""ARENA - Alpha Arena: paper-only competition between LLM trading agents.

Several agents (each a provider, a model and a prompt) receive the same hourly
market snapshot on a schedule and answer with target weights as JSON. Their
targets are executed in separate paper books that share the PaperBroker, with
fees and slippage. The leaderboard, decision log, equity curves and the
evaluation report bundle are all derived from that persisted state.

Rounds are driven by requests: each ``view`` or ``report`` call runs one round
when the scheduled time has passed and the competition is not paused. The
pane polls on a live cadence, so rounds keep their schedule while it is open.

Honesty rules: no synthetic numbers, missing values are null, every payload
carries its as-of and sources, and a missing key or provider names exactly
what is missing. This function never places a real order.
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.base_data_source import DataKind, DataRequest
from showme.engine.core.instrument import AssetClass, Instrument

from . import arena_llm as llm_mod
from . import arena_report as report
from showme.engine.services import funding_history
from .arena_engine import (
    ArenaState,
    ArenaStore,
    ConfigError,
    LOOKBACK_HOURS,
    key_status,
    parse_config,
    run_round,
)

ACTIONS = ("view", "report", "configure", "pause", "resume", "force_round", "reset")
_ROUND_LOCK = asyncio.Lock()
MAX_RECENT_ROWS = 100
FETCH_TIMEOUT_S = 10.0


class _Runtime:
    """Injection points. Production leaves them at their defaults; tests replace them."""

    store_path: Path | None = None
    clock: Callable[[], int] | None = None
    fetcher: Callable[..., Any] | None = None
    llm: Callable[..., Any] | None = None
    funding_fetcher: Callable[..., Any] | None = None


RUNTIME = _Runtime()


FUNDING_SOURCE = "Binance USDT perpetual funding history (public, keyless); perpetual symbols only"
FUNDING_GAPS_SHOWN = 20


def _now_ms() -> int:
    if RUNTIME.clock is not None:
        return int(RUNTIME.clock())
    return int(datetime.now(tz=timezone.utc).timestamp() * 1000)


def _iso_ms(ms: int | None) -> str | None:
    if ms is None:
        return None
    return datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc).isoformat()


def _store() -> ArenaStore:
    if RUNTIME.store_path is not None:
        return ArenaStore(RUNTIME.store_path)
    from showme.app_paths import runtime_path

    return ArenaStore(runtime_path("arena_state.json"))


def _make_yfinance_fetcher(yfinance: Any) -> Callable[[list[str]], Any]:
    """Hourly closes per symbol from the keyless yfinance adapter."""

    async def fetch(symbols: list[str]) -> tuple[dict[str, list[tuple[int, float]]], dict[str, str]]:
        bars: dict[str, list[tuple[int, float]]] = {}
        errors: dict[str, str] = {}
        if yfinance is None:
            return bars, {sym: "yfinance adapter is not configured" for sym in symbols}
        start = datetime.now(tz=timezone.utc).timestamp() - LOOKBACK_HOURS * 3600
        start_dt = datetime.fromtimestamp(start, tz=timezone.utc)
        for sym in symbols:
            asset = AssetClass.CRYPTO if sym.endswith("-USD") else AssetClass.EQUITY
            try:
                frame = await asyncio.wait_for(
                    yfinance.fetch(
                        DataRequest(
                            kind=DataKind.OHLCV,
                            instrument=Instrument(symbol=sym, asset_class=asset),
                            start=start_dt,
                            interval="1h",
                            extra={"timeout": FETCH_TIMEOUT_S},
                        )
                    ),
                    timeout=FETCH_TIMEOUT_S + 1,
                )
            except Exception as exc:  # adapter failure is shown per symbol, never as a price
                errors[sym] = f"provider error: {type(exc).__name__}"
                continue
            series: list[tuple[int, float]] = []
            if frame is not None and getattr(frame, "empty", True) is False and "close" in frame.columns:
                import pandas as pd

                for ts, close in zip(frame.index, frame["close"].tolist()):
                    stamp = pd.Timestamp(ts).to_pydatetime()
                    if stamp.tzinfo is None:
                        stamp = stamp.replace(tzinfo=timezone.utc)
                    series.append((int(stamp.timestamp() * 1000), float(close)))
            bars[sym] = series
            if not series:
                errors[sym] = "no bars returned"
        return bars, errors

    return fetch


async def _default_llm(provider: str, model: str, system: str, user: str) -> llm_mod.LlmReply:
    key = llm_mod.api_key_for(provider)
    if key is None:
        raise llm_mod.LlmCallError(f"{llm_mod.PROVIDER_KEY_ENV.get(provider, provider)} is not set")
    return await llm_mod.call_model(provider, model, system, user, api_key=key)


def _result(data: dict[str, Any], *, warnings: list[str], sources: list[str]) -> FunctionResult:
    return FunctionResult(
        code="ARENA",
        instrument=None,
        data=data,
        metadata={
            "data_state": data.get("status"),
            "as_of": data.get("as_of"),
            "mode": "paper",
            "live_trading": False,
        },
        sources=sources,
        warnings=warnings,
    )


def _payload(status: str, reason: str | None, action: str, **extra: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "status": status,
        "status_reason": reason,
        "action": action,
        "mode": "paper",
        "live_trading": False,
        "as_of": None,
        "generated_at": _iso_ms(_now_ms()),
        "leaderboard": [],
        "equity": [],
        "decisions": [],
        "trades": [],
        "report": None,
        "skipped": [],
    }
    base.update(extra)
    return base


@FunctionRegistry.register
class ARENAFunction(BaseFunction):
    code = "ARENA"
    name = "Alpha Arena"
    category = "portfolio"
    description = (
        "Paper-only LLM trading competition: several model agents trade the same hourly snapshot "
        "in separate paper books with fees and slippage. Leaderboard, decision log and report bundle."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        action = str(params.get("action") or "view").strip().lower()
        if action not in ACTIONS:
            data = _payload("input_error", f"action must be one of: {', '.join(ACTIONS)}", action)
            return _result(data, warnings=[data["status_reason"]], sources=[])

        store = _store()
        now = _now_ms()
        fetcher = RUNTIME.fetcher or _make_yfinance_fetcher(getattr(self.deps, "yfinance", None))
        llm = RUNTIME.llm or _default_llm
        funding = RUNTIME.funding_fetcher or funding_history.make_binance_funding_fetcher()
        warnings: list[str] = []

        if action == "configure":
            try:
                config = parse_config(params.get("config"))
            except ConfigError as exc:
                data = _payload("input_error", str(exc), action)
                return _result(data, warnings=[str(exc)], sources=[])
            async with _ROUND_LOCK:
                state = ArenaState.fresh(config, now)
                store.save(state)
            return await self._respond(state, action, store, warnings, include_report=False, now=now)

        if action in ("view", "report") and _ROUND_LOCK.locked():
            # A round is already running: answer from the stored state instead of queueing behind it.
            busy = store.load()
            if busy is None:
                return _result(_payload("empty", "No competition yet.", action), warnings=[], sources=[])
            warnings.append("A round is running; figures are from the last completed round.")
            return await self._respond(busy, action, store, warnings, include_report=False, now=now)

        async with _ROUND_LOCK:
            state = store.load()
            if state is None:
                data = _payload(
                    "empty",
                    "No competition yet. Choose at least two agents and apply the setup to start.",
                    action,
                    generated_at=_iso_ms(now),
                )
                return _result(data, warnings=[], sources=[])

            if action == "pause":
                state.paused = True
                store.save(state)
            elif action == "resume":
                state.paused = False
                state.next_round_ms = now
                store.save(state)
            elif action == "reset":
                state = ArenaState.fresh(state.config, now)
                store.save(state)
            elif action == "force_round":
                await run_round(state, now_ms=now, fetcher=fetcher, llm=llm, funding_fetcher=funding)
                store.save(state)
            else:  # view or report: run a due round, otherwise just read
                if not state.paused and state.next_round_ms is not None and now >= state.next_round_ms:
                    await run_round(state, now_ms=now, fetcher=fetcher, llm=llm, funding_fetcher=funding)
                    store.save(state)

        return await self._respond(
            state, action, store, warnings, include_report=action in ("report", "force_round"), now=now
        )

    async def _respond(
        self,
        state: ArenaState,
        action: str,
        store: ArenaStore,
        warnings: list[str],
        *,
        include_report: bool,
        now: int,
    ) -> FunctionResult:
        cfg = state.config
        keys = key_status(cfg)
        key_ok = {name: info["has_key"] for name, info in keys.items()}
        rows = report.leaderboard(state, key_ok)
        last = state.last_round or {}
        # The figures shown are from the last round that had prices, so that round's
        # market as-of is the honest one even when a later round had no data.
        as_of = last.get("as_of") or state.last_market_as_of
        generated = _iso_ms(now)
        missing_keys = [f"{cfg_agent.name} ({keys[cfg_agent.name]['env_var']})" for cfg_agent in cfg.agents if not keys[cfg_agent.name]["has_key"]]
        status = "ok"
        reason: str | None = None
        if last.get("status") == "market_unavailable":
            status = "provider_unavailable"
            reason = str(last.get("reason") or "Market data unavailable for this round.")
            warnings.append(reason)
        if missing_keys:
            warnings.append("No API key for: " + ", ".join(missing_keys))

        bundle = report.build_bundle(
            state,
            rows,
            as_of=as_of,
            generated_at=generated,
            key_ok=key_ok,
        )
        markdown_report = report.bundle_markdown(bundle) if include_report else None
        data: dict[str, Any] = {
            "status": status,
            "status_reason": reason,
            "action": action,
            "mode": "paper",
            "live_trading": False,
            "as_of": as_of,
            "generated_at": generated,
            "started_at": _iso_ms(state.started_ms),
            "paused": state.paused,
            "rounds": state.rounds,
            "round_seconds": cfg.round_seconds,
            "next_round_at": _iso_ms(state.next_round_ms) if not state.paused else None,
            "last_round": {k: v for k, v in last.items() if k != "agents"},
            "funding": {
                "source": FUNDING_SOURCE,
                "last_round": last.get("funding"),
                "gaps": list(state.funding_gaps[-FUNDING_GAPS_SHOWN:]),
                "gap_count": len(state.funding_gaps),
            },
            "last_round_agents": [
                {k: v for k, v in agent.items() if k != "prompt"} for agent in last.get("agents", [])
            ],
            "config": cfg.to_public(),
            "keys": keys,
            "leaderboard": rows,
            "equity": report.equity_series(state),
            "decisions": report.recent_decisions(state, MAX_RECENT_ROWS),
            "trades": report.recent_trades(state, MAX_RECENT_ROWS),
            "skipped": bundle["skipped"],
            "report": (
                {"markdown": markdown_report, "json": bundle} if include_report and markdown_report else None
            ),
            "disclaimer": report.PAPER_DISCLAIMER,
        }
        sources = list(bundle["sources"])
        return _result(data, warnings=warnings, sources=sources)

    def render(self, result: FunctionResult, format: str = "json") -> str:
        if format == "markdown" and isinstance(result.data, dict) and result.data.get("report"):
            return str(result.data["report"]["markdown"])
        return json.dumps(result.to_dict(), default=str, indent=2)
