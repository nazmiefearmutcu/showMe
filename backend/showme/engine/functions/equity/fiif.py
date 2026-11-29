"""FIIF — India institutional flows: FII/FPI and DII daily net buy and sell (NSE, keyless).

The NSE feed carries the latest session only. Each session is stored locally on
first sight, so the daily series, the cumulative lines and the rolling sums grow
from the first day collected (``collecting_since``). Nothing is back-filled.

Statuses:
* ``ok``: stored sessions are served (``cache_state`` says whether the latest one is
  fresh, within its cache life, or a stale cached session served after an outage).
* ``not_published``: NSE has not released the latest session yet; stored sessions
  are still served with a reason.
* ``provider_unavailable``: NSE could not be reached and no session is stored.
* ``input_error``: the lookback is not one of the offered windows.

Values are rupee crore. A missing leg stays null, never zero.

The index overlay aligns each stored session with the NIFTY 50 (``^NSEI``) daily
close from the keyless Yahoo chart feed already used by the other panes: the
session's return against the previous index close. A session whose index close or
prior close is missing gets a null, never a zero.
"""

from __future__ import annotations

import asyncio
import datetime as dt
from bisect import bisect_left
from typing import Any

from showme.engine.core.base_data_source import DataKind, DataRequest
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.data_sources.equity.nse_fiidii_adapter import (
    SOURCE_LABEL,
    FiiDiiProviderError,
    NseFiiDiiAdapter,
    load_history,
    record_session,
)

DEFAULT_LOOKBACK = "60D"
LOOKBACK_ROWS: dict[str, int | None] = {"20D": 20, "60D": 60, "1Y": 260, "MAX": None}
ROLLING_WINDOWS = (5, 20)
UNIT = "INR crore"
INDEX_SYMBOL = "^NSEI"
INDEX_LABEL = "NIFTY 50"
INDEX_SOURCE = "Yahoo Finance daily close (^NSEI) via the keyless chart feed"
INDEX_TIMEOUT_S = 8.0
# yfinance period buckets, smallest first; the overlay requests the smallest one that covers the stored sessions.
_INDEX_PERIODS: tuple[tuple[int, str], ...] = (
    (31, "1mo"),
    (92, "3mo"),
    (183, "6mo"),
    (366, "1y"),
    (731, "2y"),
    (1826, "5y"),
)

_METHODOLOGY = (
    "Daily FII/FPI (foreign portfolio investors) and DII (domestic institutions) trading activity on "
    "the NSE cash market, in rupee crore, as published by NSE each evening for the session just closed. "
    "Net = buy minus sell; when the feed omits net, it is derived from buy and sell, and a missing leg "
    "stays null. Cumulative net is the running sum from the first session collected by showMe, not from "
    "a calendar date. The 5-day and 20-day sums need that many collected sessions and are null until then. "
    "NSE publishes only the latest session, so the history is built from the days this app saw. "
    "The index overlay is the NIFTY 50 close-to-close return on each session (Yahoo Finance daily close, keyless); "
    "it is null where either close is missing. Flows are a market-activity reading, not a forecast."
)

_FIELD_DICTIONARY: dict[str, str] = {
    "date": "NSE trade date of the session.",
    "fii_buy": "FII/FPI gross buy value, INR crore.",
    "fii_sell": "FII/FPI gross sell value, INR crore.",
    "fii_net": "FII/FPI buy minus sell, INR crore; null when either leg is missing.",
    "dii_buy": "DII gross buy value, INR crore.",
    "dii_sell": "DII gross sell value, INR crore.",
    "dii_net": "DII buy minus sell, INR crore; null when either leg is missing.",
    "combined_net": "FII/FPI net plus DII net; null when either net is missing.",
    "fii_cum": "Running FII/FPI net from the first collected session; null for a session with no FII net.",
    "dii_cum": "Running DII net from the first collected session; null for a session with no DII net.",
    "rolling.*_5d / *_20d": "Sum of the last 5 or 20 collected sessions; null until that many sessions exist or a leg is missing.",
    "index_return_pct": "NIFTY 50 daily close-to-close return on that session, percent; null when the index close or the prior close is missing or the index feed failed.",
}


def _lookback(value: Any) -> str | None:
    text = str(value or DEFAULT_LOOKBACK).strip().upper()
    return text if text in LOOKBACK_ROWS else None


def _rolling_sum(nets: list[float | None], window: int) -> float | None:
    if len(nets) < window:
        return None
    tail = nets[-window:]
    if any(value is None for value in tail):
        return None
    return round(sum(tail), 2)  # type: ignore[arg-type]


def _combined(fii_net: float | None, dii_net: float | None) -> float | None:
    if fii_net is None or dii_net is None:
        return None
    return round(fii_net + dii_net, 2)


def _running(nets: list[float | None]) -> list[float | None]:
    """Running sum over the sessions that have a net; a session without one is a gap, not a zero."""
    total = 0.0
    out: list[float | None] = []
    for net in nets:
        if net is None:
            out.append(None)
            continue
        total += net
        out.append(round(total, 2))
    return out


def _finite_positive(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number != number or number in (float("inf"), float("-inf")) or number <= 0:
        return None
    return number


def _date_key(index: Any) -> str:
    strftime = getattr(index, "strftime", None)
    return strftime("%Y-%m-%d") if callable(strftime) else str(index)[:10]


def index_closes(frame: Any) -> dict[str, float]:
    """Daily index closes keyed by ISO date; rows without a usable close are dropped."""
    closes: dict[str, float] = {}
    if frame is None or getattr(frame, "empty", True):
        return closes
    for index, row in frame.iterrows():
        close = _finite_positive(row.get("close"))
        if close is not None:
            closes[_date_key(index)] = close
    return closes


def index_returns_for(dates: list[str], closes: dict[str, float]) -> dict[str, float | None]:
    """Close-to-close percent return for each session date; a missing close or prior close is a gap."""
    ordered = sorted(closes)
    out: dict[str, float | None] = {}
    for date in dates:
        out[date] = None
        if date not in closes:
            continue
        position = bisect_left(ordered, date)
        if position == 0:
            continue
        prior = closes[ordered[position - 1]]
        out[date] = round((closes[date] / prior - 1.0) * 100.0, 2)
    return out


def _index_period(stored: list[dict[str, Any]], today: dt.date) -> str:
    oldest = dt.date.fromisoformat(stored[0]["date"])
    span = (today - oldest).days + 10  # room for the prior close of the oldest session
    for limit, period in _INDEX_PERIODS:
        if span <= limit:
            return period
    return "max"


async def _index_overlay(source: Any, stored: list[dict[str, Any]]) -> tuple[dict[str, float | None], dict[str, Any]]:
    """Index daily returns for the stored sessions plus the overlay's own status block."""
    dates = [day["date"] for day in stored]
    meta: dict[str, Any] = {
        "symbol": INDEX_SYMBOL,
        "label": INDEX_LABEL,
        "source": INDEX_SOURCE,
        "status": "unavailable",
        "reason": None,
        "as_of": None,
    }
    empty = {date: None for date in dates}
    if not stored:
        meta["status"] = "no_sessions"
        meta["reason"] = "No stored sessions to align with the index yet."
        return {}, meta
    if source is None:
        meta["reason"] = "Index prices are not configured, so the index overlay is empty."
        return empty, meta
    today = dt.datetime.now(dt.timezone.utc).date()
    request = DataRequest(
        kind=DataKind.OHLCV,
        instrument=Instrument(symbol=INDEX_SYMBOL, asset_class=AssetClass.INDEX),
        extra={"period": _index_period(stored, today), "timeout": INDEX_TIMEOUT_S},
    )
    try:
        frame = await asyncio.wait_for(source.fetch(request), timeout=INDEX_TIMEOUT_S + 2.0)
    except Exception as exc:  # noqa: BLE001 — the overlay is optional; a failure is a gap, not an error
        meta["reason"] = f"NIFTY 50 prices could not be fetched ({type(exc).__name__}); the overlay is empty."
        return empty, meta
    closes = index_closes(frame)
    if not closes:
        meta["reason"] = "No NIFTY 50 closes came back; the overlay is empty."
        return empty, meta
    returns = index_returns_for(dates, closes)
    meta["status"] = "ok"
    meta["as_of"] = max(closes)
    if all(value is None for value in returns.values()):
        meta["reason"] = "No stored session has both its own and the prior NIFTY 50 close yet."
    return returns, meta


def _history_rows(
    stored: list[dict[str, Any]],
    index_returns: dict[str, float | None] | None = None,
) -> list[dict[str, Any]]:
    """Every stored session with cumulative sums and the index return, oldest first."""
    fii_nets = [day["fii"]["net"] for day in stored]
    dii_nets = [day["dii"]["net"] for day in stored]
    fii_cum = _running(fii_nets)
    dii_cum = _running(dii_nets)
    returns = index_returns or {}
    rows: list[dict[str, Any]] = []
    for index, day in enumerate(stored):
        rows.append(
            {
                "date": day["date"],
                "fii_buy": day["fii"]["buy"],
                "fii_sell": day["fii"]["sell"],
                "fii_net": day["fii"]["net"],
                "dii_buy": day["dii"]["buy"],
                "dii_sell": day["dii"]["sell"],
                "dii_net": day["dii"]["net"],
                "combined_net": _combined(day["fii"]["net"], day["dii"]["net"]),
                "fii_cum": fii_cum[index],
                "dii_cum": dii_cum[index],
                "index_return_pct": returns.get(day["date"]),
            }
        )
    return rows


def _rolling(stored: list[dict[str, Any]]) -> dict[str, Any]:
    fii_nets = [day["fii"]["net"] for day in stored]
    dii_nets = [day["dii"]["net"] for day in stored]
    out: dict[str, Any] = {"sessions_collected": len(stored), "windows": list(ROLLING_WINDOWS)}
    for window in ROLLING_WINDOWS:
        out[f"fii_net_{window}d"] = _rolling_sum(fii_nets, window)
        out[f"dii_net_{window}d"] = _rolling_sum(dii_nets, window)
    return out


async def _envelope(
    *,
    status: str,
    reason: str | None,
    lookback: str,
    stored: list[dict[str, Any]] | None = None,
    cache_state: str | None = None,
    fetched_at: str | None = None,
    data_mode: str,
    warnings: list[str] | None = None,
    next_actions: list[str] | None = None,
    provider_errors: list[str] | None = None,
    index_source: Any = None,
) -> FunctionResult:
    stored_list = stored or []
    index_returns, index_meta = await _index_overlay(index_source, stored_list)
    rows_all = _history_rows(stored_list, index_returns)
    limit = LOOKBACK_ROWS.get(lookback)
    rows = rows_all if limit is None else rows_all[-limit:]
    latest = rows_all[-1] if rows_all else None
    as_of = latest["date"] if latest else None
    data: dict[str, Any] = {
        "status": status,
        "reason": reason,
        "unit": UNIT,
        "lookback": lookback,
        "source": SOURCE_LABEL,
        "as_of": as_of,
        "latest": latest,
        "history": rows,
        "history_sessions": len(rows_all),
        "collecting_since": rows_all[0]["date"] if rows_all else None,
        "rolling": _rolling(stored_list),
        "index": index_meta,
        "cache_state": cache_state,
        "fetched_at": fetched_at,
        "rolling_windows": list(ROLLING_WINDOWS),
        "methodology": _METHODOLOGY,
        "field_dictionary": _FIELD_DICTIONARY,
        "next_actions": list(next_actions or []),
    }
    sources = ["nse:api/fiidiiTradeReact"] if rows_all else []
    if index_meta["status"] == "ok":
        sources.append("yahoo:^NSEI")
    return FunctionResult(
        code=FIIFFunction.code,
        instrument=None,
        data=data,
        sources=sources,
        warnings=list(warnings or []),
        metadata={
            "fallback": data_mode != "live_official",
            "live": data_mode == "live_official",
            "data_mode": data_mode,
            "provider_errors": list(provider_errors or []),
        },
    )


@FunctionRegistry.register
class FIIFFunction(BaseFunction):
    code = "FIIF"
    name = "Institutional Flows"
    asset_classes = (AssetClass.INDEX, AssetClass.EQUITY)
    category = "equity"
    description = (
        "India FII/FPI and DII daily net flows in rupee crore from NSE (keyless): buy, sell and net per "
        "session, cumulative and rolling 5/20-session sums, built from locally stored sessions."
    )

    def _adapter(self) -> Any:
        injected = getattr(self, "_fiidii_adapter", None)
        return injected if injected is not None else NseFiiDiiAdapter()

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        lookback = _lookback(params.get("lookback"))
        if lookback is None:
            return await _envelope(
                index_source=self.deps.yfinance,
                status="input_error",
                reason=f"Lookback must be one of {', '.join(LOOKBACK_ROWS)}.",
                lookback=DEFAULT_LOOKBACK,
                data_mode="provider_unavailable",
                next_actions=["Choose 20D, 60D, 1Y or MAX."],
            )
        adapter = self._adapter()
        try:
            record, cache_state, fetched_at = await adapter.fetch_latest()
        except FiiDiiProviderError as exc:
            stored = load_history()
            if stored:
                last = stored[-1]["date"]
                return await _envelope(
                    index_source=self.deps.yfinance,
                    status="ok",
                    reason=f"NSE could not be reached. Showing the sessions stored up to {last}.",
                    lookback=lookback,
                    stored=stored,
                    cache_state="stale",
                    data_mode="cached_snapshot",
                    warnings=[f"NSE FII/DII feed unreachable: showing stored sessions up to {last}."],
                    provider_errors=[str(exc)],
                    next_actions=["The feed is retried automatically; no action is needed."],
                )
            return await _envelope(
                index_source=self.deps.yfinance,
                status="provider_unavailable",
                reason=(
                    "The NSE FII/DII feed did not answer and no session is stored yet. "
                    f"{exc}"
                ),
                lookback=lookback,
                data_mode="provider_unavailable",
                provider_errors=[str(exc)],
                next_actions=["Showing data again once NSE answers; sessions are stored as they are seen."],
            )

        if record is None:
            stored = load_history()
            reason = "NSE has not published the FII/DII report for the latest session yet (usually after the evening release)."
            return await _envelope(
                index_source=self.deps.yfinance,
                status="not_published",
                reason=reason,
                lookback=lookback,
                stored=stored,
                cache_state=cache_state,
                fetched_at=fetched_at,
                data_mode="cached_snapshot" if stored else "provider_unavailable",
                next_actions=["The session appears after NSE publishes it in the evening."],
            )

        stale = cache_state == "stale"
        warnings: list[str] = []
        if stale:
            warnings.append(f"NSE could not be reached: showing the session cached on {fetched_at}.")
        try:
            stored = record_session(record, fetched_at)
        except OSError:
            # The feed answered, but the local history could not be read or written.
            # Serve this session from memory and say so, rather than failing the pane.
            stored = _with_session_in_memory(record, fetched_at)
            warnings.append("The session could not be saved to local history; the history shown may be incomplete.")
        return await _envelope(
            index_source=self.deps.yfinance,
            status="ok",
            reason=None,
            lookback=lookback,
            stored=stored,
            cache_state=cache_state,
            fetched_at=fetched_at,
            data_mode="live_official" if cache_state == "fresh" else "cached_snapshot",
            warnings=warnings,
            next_actions=["The feed is retried automatically; no action is needed."] if stale else [],
        )


def _with_session_in_memory(record: dict[str, Any], fetched_at: str) -> list[dict[str, Any]]:
    """The stored history with this session added in memory only (oldest first)."""
    merged = {day["date"]: day for day in load_history()}
    merged[record["date"]] = {
        "date": record["date"],
        "fii": record["fii"],
        "dii": record["dii"],
        "fetched_at": fetched_at,
    }
    return [merged[key] for key in sorted(merged)]


__all__ = ["FIIFFunction", "LOOKBACK_ROWS", "DEFAULT_LOOKBACK", "ROLLING_WINDOWS"]
