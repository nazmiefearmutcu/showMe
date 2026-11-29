"""SUPH - crypto supply history (implied circulating supply over time).

Keyless CoinGecko data only. The time series is implied circulating supply
(market cap divided by price, per timestamp) and is labelled derived. The
snapshot total and max supply are drawn as reference lines. Burn history is
not available from a free source, so it is reported as a gap, never zero.

Every response carries as_of, source and a data_mode. A 404 from CoinGecko is
not_found; a network failure is provider_unavailable. No values are invented.
"""

from __future__ import annotations

import asyncio
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.data_sources.crypto import supply_history as sh

_BURN_GAP = "Burn history is not published by a free source wired into showMe; shown as a gap, not zero."


@FunctionRegistry.register
class SUPHFunction(BaseFunction):
    code = "SUPH"
    name = "Supply History"
    asset_classes = (AssetClass.CRYPTO,)
    category = "misc"
    description = "Crypto supply history: implied circulating supply over time with total and max supply references."

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        raw_symbol = str(params.get("symbol") or (instrument.symbol if instrument else "") or "").strip()
        days = str(params.get("days") or "365").strip().lower()
        if days not in sh.SUPPLY_DAYS:
            days = "365"
        timeout = float(params.get("timeout", 15) or 15)
        as_of = sh.as_of_iso()
        if not raw_symbol or not sh.valid_symbol(raw_symbol):
            return _result(status="invalid_input", symbol=raw_symbol, days=days, as_of=as_of,
                           reason="Enter a crypto ticker such as BTC, ETH or SOL.")

        cg_id = sh.coin_id(raw_symbol)
        try:
            chart, snapshot = await asyncio.wait_for(self._fetch(cg_id, days), timeout=timeout)
        except sh.SupplyNotFound:
            return _result(status="not_found", symbol=raw_symbol, days=days, as_of=as_of,
                           reason=f"CoinGecko has no asset for {raw_symbol.upper()}.")
        except Exception as e:  # noqa: BLE001 - network or provider failure
            return _result(status="provider_unavailable", symbol=raw_symbol, days=days, as_of=as_of,
                           reason=f"Supply history unavailable: {str(e) or type(e).__name__}")

        points = sh.parse_market_chart(chart)
        snap = sh.parse_snapshot(snapshot)
        implied_count = sum(1 for p in points if p["implied_circulating"] is not None)
        status = "ok" if implied_count else "empty"
        reason = None if implied_count else "CoinGecko returned no market-cap history for this asset."
        return _result(
            status=status, symbol=raw_symbol, days=days, as_of=as_of, reason=reason,
            coin_id=cg_id, name=snap.get("name"), series_points=points,
            snapshot={
                "circulating_supply": snap["circulating_supply"],
                "total_supply": snap["total_supply"],
                "max_supply": snap["max_supply"],
                "burned_supply": None,
                "burned_note": _BURN_GAP,
            },
        )

    async def _fetch(self, cg_id: str, days: str) -> tuple[Any, Any]:
        from showme.providers._http import get_client

        client = await get_client()
        chart, snapshot = await asyncio.gather(
            sh.fetch_market_chart(client, cg_id, days),
            sh.fetch_snapshot(client, cg_id),
        )
        return chart, snapshot


def _result(*, status: str, symbol: str, days: str, as_of: str, reason: str | None = None,
            coin_id: str | None = None, name: str | None = None,
            series_points: list[dict[str, Any]] | None = None,
            snapshot: dict[str, Any] | None = None) -> FunctionResult:
    points = series_points or []
    # "empty" means CoinGecko answered without market-cap history: live, but no series.
    live = status in ("ok", "empty")
    data_mode = "delayed_reference" if live else ("not_configured" if status in
                                                  {"provider_unavailable", "invalid_input", "not_found"}
                                                  else "cached_snapshot")
    snap = snapshot or {"circulating_supply": None, "total_supply": None, "max_supply": None,
                        "burned_supply": None, "burned_note": _BURN_GAP}
    rows = [
        {
            "date": p["date"],
            "price_usd": p["price_usd"],
            "market_cap_usd": p["market_cap_usd"],
            "implied_circulating": p["implied_circulating"],
        }
        for p in points
    ]
    data = {
        "status": status,
        "data_mode": data_mode,
        "symbol": symbol.upper() if symbol else None,
        "name": name,
        "coin_id": coin_id,
        "days": days,
        "as_of": as_of,
        "source": "coingecko",
        "reason": reason,
        "series": [{"t": p["t"], "implied_circulating": p["implied_circulating"], "price_usd": p["price_usd"]}
                   for p in points],
        "rows": rows,
        "snapshot": snap,
        "cards": [
            {"key": "circulating", "label": "Circulating (snapshot)", "value": snap.get("circulating_supply")},
            {"key": "total", "label": "Total supply", "value": snap.get("total_supply")},
            {"key": "max", "label": "Max supply", "value": snap.get("max_supply")},
            {"key": "burned", "label": "Burned", "value": None},
            {"key": "data_mode", "label": "Mode", "value": data_mode},
        ],
        "methodology": (
            "SUPH reads CoinGecko's keyless market_chart (price and market cap per timestamp) and coin "
            "detail (snapshot circulating, total and max supply). The history line is implied circulating "
            "supply = market cap / price, labelled derived; it can differ from the reported circulating "
            "supply. Total and max supply are drawn as reference lines only when CoinGecko reports them. "
            + _BURN_GAP
        ),
        "field_dictionary": {
            "implied_circulating": "Market cap divided by price at each timestamp (derived, units of the asset).",
            "snapshot.circulating_supply": "Reported circulating supply now (null when not reported).",
            "snapshot.total_supply": "Reported total supply now (null when not reported).",
            "snapshot.max_supply": "Reported maximum supply now (null when uncapped or not reported).",
            "snapshot.burned_supply": "Always null: no free verifiable burn source is wired.",
        },
    }
    warnings = [reason] if reason else []
    return FunctionResult(
        code="SUPH",
        instrument=None,
        data=data,
        # A source is listed only when it answered: an outage or invalid input names none.
        sources=["coingecko"] if status in ("ok", "empty") else [],
        warnings=warnings,
        metadata={"symbol": symbol, "days": days, "points": len(points)},
    )


__all__ = ["SUPHFunction"]
