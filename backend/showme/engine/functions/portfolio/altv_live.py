"""Live inputs for the ALTV market and contract analysers.

Every fetcher is keyless and returns plain dicts with ``as_of`` dates. A failed
or empty provider gives ``None`` values and a named entry in ``errors``, so the
analyser can show a gap instead of a guess. Tests replace these functions; the
network is never touched by the unit tests.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, date, datetime
from typing import Any

from showme.analytical.alt_markets import contract_symbol, listed_months

_TIPS_LOOKBACK_DAYS = 40
_CPI_LOOKBACK_DAYS = 400
_CPI_SERIES = "CPIAUCSL"


def _last_fred_point(frame: Any) -> tuple[float | None, str | None]:
    """Latest value of a fredgraph frame as a decimal (FRED reports percent)."""
    if frame is None or getattr(frame, "empty", True):
        return None, None
    value = float(frame["value"].iloc[-1])
    if value != value:  # NaN guard
        return None, None
    return value / 100.0, frame.index[-1].date().isoformat()


async def fetch_tips_live(*, client: Any = None) -> dict[str, Any]:
    """Real (DFII) and nominal (DGS) yields for the TIPS tenors, plus CPI-U year over year."""
    from showme.analytical.alt_markets import TIPS_TENORS
    from showme.engine.functions._fred_csv import fetch_fred_csv_series

    async def latest(series: str, lookback: int) -> Any:
        try:
            return await fetch_fred_csv_series(series, client=client, lookback_days=lookback)
        except Exception:  # noqa: BLE001 - a failed series is a named gap
            return None

    real: dict[int, dict[str, Any]] = {}
    nominal: dict[int, dict[str, Any]] = {}
    errors: list[str] = []
    for tenor in TIPS_TENORS:
        real_sid, nominal_sid = f"DFII{tenor}", f"DGS{tenor}"
        r_value, r_asof = _last_fred_point(await latest(real_sid, _TIPS_LOOKBACK_DAYS))
        n_value, n_asof = _last_fred_point(await latest(nominal_sid, _TIPS_LOOKBACK_DAYS))
        real[tenor] = {"value": r_value, "as_of": r_asof}
        nominal[tenor] = {"value": n_value, "as_of": n_asof}
        if r_value is None:
            errors.append(real_sid)
        if n_value is None:
            errors.append(nominal_sid)

    cpi_yoy = _cpi_year_over_year(await latest(_CPI_SERIES, _CPI_LOOKBACK_DAYS))
    if cpi_yoy["value"] is None:
        errors.append(_CPI_SERIES)

    return {
        "source": "FRED fredgraph.csv (keyless)",
        "real": real,
        "nominal": nominal,
        "cpi_yoy": cpi_yoy,
        "errors": errors,
    }


def _cpi_year_over_year(frame: Any) -> dict[str, Any]:
    """CPI-U change over twelve observations, accepted only when the window spans about a year."""
    empty = {"value": None, "as_of": None}
    if frame is None or getattr(frame, "empty", True) or len(frame.index) < 13:
        return empty
    last_date = frame.index[-1]
    prior_date = frame.index[-13]
    span_days = (last_date - prior_date).days
    if not 330 <= span_days <= 400:
        return empty
    last = float(frame["value"].iloc[-1])
    prior = float(frame["value"].iloc[-13])
    if not (last > 0 and prior > 0):
        return empty
    return {"value": last / prior - 1.0, "as_of": last_date.date().isoformat()}


def _last_close(symbol: str) -> dict[str, Any]:
    """Last close for a Yahoo symbol via yfinance (blocking; run in a thread)."""
    import yfinance as yf  # local import keeps module import cheap

    hist = yf.Ticker(symbol).history(period="5d")
    if hist is None or getattr(hist, "empty", True) or "Close" not in hist.columns:
        return {"price": None, "as_of": None}
    closes = hist["Close"].dropna()
    if closes.empty:
        return {"price": None, "as_of": None}
    price = float(closes.iloc[-1])
    stamp = closes.index[-1]
    as_of = stamp.date().isoformat() if hasattr(stamp, "date") else str(stamp)
    return {"price": price, "as_of": as_of}


async def fetch_commodity_quotes(root: str, as_of: date, count: int) -> dict[str, Any]:
    """Continuous front quote and the next ``count`` listed contract months for one root."""
    symbols = [
        symbol
        for year, month in listed_months(root, as_of, count)
        if (symbol := contract_symbol(root, year, month)) is not None
    ]
    quotes: dict[str, Any] = {}
    errors: list[str] = []
    for symbol in [f"{root}=F", *symbols]:
        try:
            quote = await asyncio.to_thread(_last_close, symbol)
        except Exception:  # noqa: BLE001 - a provider failure is a named gap
            quote = {"price": None, "as_of": None}
        quotes["spot" if symbol == f"{root}=F" else symbol] = quote
        if quote.get("price") is None:
            errors.append(symbol)
    return {"source": "Yahoo Finance (yfinance, keyless)", "quotes": quotes, "errors": errors}


async def fetch_coin_supply(coin_id: str, *, client: Any = None) -> dict[str, Any]:
    """CoinGecko snapshot and one year of market chart for a coin, both keyless."""
    from showme.engine.data_sources.crypto.supply_history import (
        SupplyNotFound,
        fetch_market_chart,
        fetch_snapshot,
        parse_market_chart,
    )
    from showme.providers._http import get_client

    http = client if client is not None else await get_client()
    errors: list[str] = []
    snapshot = None
    chart: list[dict[str, Any]] | None = None
    not_found = False
    try:
        snapshot = await fetch_snapshot(http, coin_id)
    except SupplyNotFound:
        not_found = True
    except Exception:  # noqa: BLE001 - provider failure is a named gap
        errors.append("coingecko snapshot")
    if not not_found:
        try:
            chart = parse_market_chart(await fetch_market_chart(http, coin_id, "365"))
        except SupplyNotFound:
            not_found = True
        except Exception:  # noqa: BLE001
            errors.append("coingecko market chart")
    return {"source": "CoinGecko public API (keyless)", "snapshot": snapshot,
            "chart": chart, "errors": errors, "not_found": not_found,
            "fetched_at": datetime.now(UTC).isoformat()}


async def fetch_call_row(underlier: str, expiry: str | None, strike: float) -> dict[str, Any]:
    """Listed call at the exact strike for an expiry, from the OMON chain provider.

    The premium is the bid/ask mid when both sides are quoted, otherwise the last trade. A strike
    with no listed call returns no premium; a nearby strike is never substituted.
    """
    from showme.engine.functions.derivative.omon import _fetch_chain_sync

    try:
        chain = await asyncio.to_thread(_fetch_chain_sync, underlier, expiry or None)
    except Exception as exc:  # noqa: BLE001
        return {"premium": None, "provider_down": True,
                "error": f"option chain unavailable: {type(exc).__name__}"}

    chosen = str(chain.get("expiry") or "")
    # The chain provider falls back to its first expiry when the requested one is not listed.
    # That fallback is never used for a premium: the user's expiry must be the one read.
    if expiry and chosen != expiry:
        return {"expiry": chosen, "premium": None,
                "error": f"no listed expiry {expiry} for {underlier}; the chain offered {chosen}, not used",
                "spot": _pos(chain.get("spot"))}
    row = None
    for record in chain.get("calls", []) or []:
        try:
            if abs(float(record.get("strike")) - strike) < 1e-9:
                row = record
                break
        except (TypeError, ValueError):
            continue
    if row is None:
        return {"expiry": chosen, "premium": None, "error": f"no listed call at strike {strike:g} for {chosen}",
                "spot": chain.get("spot")}
    bid = _pos(row.get("bid"))
    ask = _pos(row.get("ask"))
    last = _pos(row.get("lastPrice"))
    if bid is not None and ask is not None:
        premium = (bid + ask) / 2.0
    else:
        premium = last
    days = None
    try:
        days = (date.fromisoformat(chosen) - datetime.now(UTC).date()).days
    except ValueError:
        days = None
    return {
        "expiry": chosen,
        "strike": strike,
        "premium": premium,
        "bid": bid,
        "ask": ask,
        "last": last,
        "days_to_expiry": days if (days is not None and days > 0) else None,
        "spot": _pos(chain.get("spot")),
        "as_of": datetime.now(UTC).isoformat(),
        "error": None,
    }


def _pos(value: Any) -> float | None:
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    if out != out or out <= 0:
        return None
    return out
