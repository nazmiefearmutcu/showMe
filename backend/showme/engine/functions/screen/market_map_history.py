"""Exact CoinGecko-ID price history for the MAP instrument drilldown.

CoinGecko market_chart observations are prices, never synthetic candles.
"""

from __future__ import annotations

import asyncio
import math
from datetime import datetime, timezone
from typing import Any

from showme.engine.core.base_function import FunctionDeps, FunctionResult
from showme.engine.data_sources.crypto.coingecko_adapter import validate_history_request


def _positive_number(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return number if math.isfinite(number) and number > 0 else None


def normalize_prices(prices: Any) -> list[dict[str, Any]]:
    """Convert provider millisecond timestamps to sorted, unique UTC seconds."""
    if not isinstance(prices, list):
        return []
    by_second: dict[int, float] = {}
    for row in prices:
        if not isinstance(row, (list, tuple)) or len(row) < 2:
            continue
        milliseconds, value = _positive_number(row[0]), _positive_number(row[1])
        if milliseconds is None or value is None:
            continue
        second = int(milliseconds / 1000)
        try:
            # Reject unrepresentable/malformed dates instead of advertising
            # a fetch timestamp as a provider observation.
            datetime.fromtimestamp(second, timezone.utc)
        except (ValueError, OverflowError, OSError):
            continue
        if second > 0:
            by_second[second] = value
    return [{"time": second, "value": by_second[second]} for second in sorted(by_second)]


def _result(coin_id: Any, days: Any, *, status: str,
            points: list[dict[str, Any]] | None = None, reason: str | None = None,
            source: str = "coingecko", source_url: str | None = None,
            coverage_note: str | None = None) -> FunctionResult:
    points = points or []
    as_of = datetime.fromtimestamp(points[-1]["time"], timezone.utc).isoformat() if points else None
    coverage_start = datetime.fromtimestamp(points[0]["time"], timezone.utc).isoformat() if points else None
    mode = "delayed_reference" if status == "ok" else "provider_unavailable"
    period = "MAX" if days == "max" else "5Y" if days == 1825 else f"{days}D"
    data = {"status": status, "view": "history", "coin_id": coin_id,
            "currency": "USD", "days": days, "points": points, "as_of": as_of,
            "data_mode": mode, "rows": [], "period": period, "source": source,
            "source_url": source_url or f"https://www.coingecko.com/en/coins/{coin_id}",
            "coverage_start": coverage_start}
    if reason:
        data["reason"] = reason
    if coverage_note:
        data["coverage_note"] = coverage_note
    return FunctionResult(code="MAP", instrument=None, data=data, sources=[source],
                          metadata={"data_mode": mode, "as_of": as_of, "degraded": status != "ok"})


async def execute_crypto_history(deps: FunctionDeps, **params: Any) -> FunctionResult:
    coin_id, days = params.get("coin_id"), params.get("days", 30)
    details: dict[str, Any] = {}
    try:
        coin_id, days = validate_history_request(coin_id, days)
    except ValueError as exc:
        return _result(coin_id if isinstance(coin_id, str) else None,
                       days if isinstance(days, (int, str)) else None,
                       status="input_error", reason=str(exc))

    # A history request has no modeled-price branch. An explicit offline
    # request remains unavailable instead of inventing observations.
    live = params.get("live_screen", params.get("live", True))
    if not (live is True or str(live or "").lower().strip() in {"1", "true", "yes", "on"}):
        return _result(coin_id, days, status="provider_unavailable",
                       reason="CoinGecko price history requires provider access; live=false supplies no modeled prices.")

    budget = _positive_number(params.get("screen_timeout")) or 9.0
    budget = max(0.1, min(budget, 12.0))
    provider = deps.coingecko
    if not callable(getattr(provider, "price_history_by_id", None)):
        # Reuse the same lazy public instance as the crypto market-map batch.
        from showme.engine.functions.screen import market_map
        from showme.engine.data_sources.crypto.coingecko_adapter import CoinGeckoAdapter

        if market_map._PUBLIC_COINGECKO is None:
            market_map._PUBLIC_COINGECKO = CoinGeckoAdapter()
        provider = market_map._PUBLIC_COINGECKO
    try:
        # Leave slack for the adapter's timeout/negative-cache write, while
        # still bounding arbitrary injected adapters by the screen budget.
        history_details = getattr(provider, "price_history_details_by_id", None)
        if callable(history_details):
            response = await asyncio.wait_for(
                history_details(coin_id, days=days, timeout=min(6.0, budget * 0.8)), budget)
            details = response if isinstance(response, dict) else {}
            prices = details.get("prices")
        else:
            prices = await asyncio.wait_for(
                provider.price_history_by_id(coin_id, days=days, timeout=min(6.0, budget * 0.8)), budget)
        points = normalize_prices(prices)
    except Exception:  # noqa: BLE001 — provider errors retain exact identity
        points = []
    provenance = {"source": details.get("source") or "coingecko",
                  "source_url": details.get("source_url"),
                  "coverage_note": details.get("coverage_note")}
    if len(points) < 2:
        return _result(coin_id, days, status="provider_unavailable", points=points,
                       reason=details.get("reason") or "The history provider returned fewer than two usable price observations. This view retries automatically.",
                       **provenance)
    return _result(coin_id, days, status="ok", points=points, **provenance)
