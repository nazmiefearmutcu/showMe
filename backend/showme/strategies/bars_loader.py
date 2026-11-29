"""Load real OHLCV for backtests through the existing keyless bars providers.

This reuses the same routing as ``GET /api/bars`` (Binance spot for crypto,
Yahoo chart for everything else, one interval map per provider). It never
fabricates bars: on any failure it returns ``df=None`` with a ``reason`` that
names the provider, so the caller can show a no-data state instead of numbers.
"""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

import pandas as pd

LOG = logging.getLogger("showme.strategies.bars_loader")

MAX_BARS = 1000
MIN_BARS = 60
_FETCH_TIMEOUT_S = 15.0


@dataclass(frozen=True)
class OhlcvLoad:
    df: pd.DataFrame | None
    symbol: str
    interval: str
    source: str            # "binance" | "yahoo"
    as_of: str
    reason: str | None = None

    @property
    def ok(self) -> bool:
        return self.df is not None and len(self.df) >= 1


def _rows_to_frame(rows: list[dict[str, Any]]) -> pd.DataFrame:
    frame = pd.DataFrame(
        {
            "open": [float(r["o"]) for r in rows],
            "high": [float(r["h"]) for r in rows],
            "low": [float(r["l"]) for r in rows],
            "close": [float(r["c"]) for r in rows],
            "volume": [float(r.get("v", 0.0)) for r in rows],
        },
        index=pd.DatetimeIndex(
            [pd.Timestamp(int(r["t"]), unit="ms", tz="UTC") for r in rows], name="time"
        ),
    )
    frame = frame[~frame.index.duplicated(keep="last")].sort_index()
    return frame


async def load_ohlcv(symbol: str, interval: str, limit: int = 500) -> OhlcvLoad:
    """Fetch up to ``limit`` bars for ``symbol`` at a showMe interval id."""
    # Imported lazily so the pure backtest modules stay importable without the
    # HTTP layer; these are the same helpers the bars route uses.
    from showme.crypto_aliases import is_crypto_symbol
    from showme.quotes import clean_symbol
    from showme.chart_history import INDEX_YAHOO_TICKERS
    from showme.server_routes import bars as bars_route

    target = clean_symbol(symbol)
    interval_id = bars_route.normalize_interval(interval)
    crypto = is_crypto_symbol(target)
    if not crypto and target.upper() in INDEX_YAHOO_TICKERS:
        target = INDEX_YAHOO_TICKERS[target.upper()]
    source = "binance" if crypto else "yahoo"
    as_of = datetime.now(UTC).isoformat()
    cap = max(MIN_BARS, min(int(limit), MAX_BARS))

    available = (interval_id in bars_route.BINANCE_INTERVAL_MAP if crypto
                 else interval_id in bars_route.YAHOO_INTERVAL_MAP)
    if not available:
        return OhlcvLoad(None, target, interval_id, source, as_of,
                         f"{interval_id} bars are not available from {source}")
    try:
        if crypto:
            fetched = await asyncio.wait_for(
                bars_route.fetch_binance_bars(
                    target, bars_route.BINANCE_INTERVAL_MAP[interval_id], cap),
                timeout=_FETCH_TIMEOUT_S,
            )
        else:
            y_interval, y_range = bars_route.YAHOO_INTERVAL_MAP[interval_id]
            fetched = await asyncio.wait_for(
                bars_route.fetch_yahoo_bars(target, y_interval, y_range),
                timeout=_FETCH_TIMEOUT_S,
            )
    except Exception as exc:  # noqa: BLE001 - any provider failure is a named no-data state
        LOG.warning("backtest bars: %s fetch failed for %s: %r", source, target, exc)
        return OhlcvLoad(None, target, interval_id, source, as_of,
                         f"{source} fetch failed: {str(exc) or type(exc).__name__}")
    rows = bars_route._finalize_bars(fetched, cap)
    if len(rows) < MIN_BARS:
        return OhlcvLoad(None, target, interval_id, source, as_of,
                         f"{source} returned {len(rows)} {interval_id} bars for {target}; "
                         f"at least {MIN_BARS} are needed")
    return OhlcvLoad(_rows_to_frame(rows), target, interval_id, source, as_of, None)
