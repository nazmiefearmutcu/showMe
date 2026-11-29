"""Shared OHLCV plumbing for FACT (custom factor) and FACM (factor mining).

Bars come from the yfinance adapter already wired for FACT. Each symbol keeps
whatever of open, high, low, close and volume the provider returned; a field a
symbol lacks is a gap, never zero. Dates are normalised to naive calendar days
so symbols line up on one index.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from typing import Any, Mapping

import numpy as np
import pandas as pd

from showme.engine.core.base_data_source import DataKind, DataRequest
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.services import factor_lab as fl

BAR_COLUMNS: tuple[str, ...] = ("open", "high", "low", "close", "volume")
SYMBOL_TIMEOUT = 8.0


def normalise_bars(df: pd.DataFrame | None) -> pd.DataFrame:
    """Numeric bar frame indexed by naive date. Empty when there is no close column."""
    if df is None or df.empty or "close" not in df:
        return pd.DataFrame(columns=list(BAR_COLUMNS), dtype=float)
    idx = pd.to_datetime(df.index, utc=True, errors="coerce").tz_localize(None).normalize()
    data = {
        col: pd.to_numeric(df[col], errors="coerce").to_numpy(dtype=float)
        for col in BAR_COLUMNS
        if col in df.columns
    }
    frame = pd.DataFrame(data, index=idx)
    frame = frame[~frame.index.isna()]
    frame = frame.groupby(level=0).last().sort_index()
    return frame


async def fetch_bars(
    deps: Any,
    symbols: list[str],
    days: int,
    *,
    timeout: float = SYMBOL_TIMEOUT,
) -> dict[str, pd.DataFrame]:
    """Daily bars per symbol. A failed or empty symbol is left out, not zero-filled."""
    adapter = getattr(deps, "yfinance", None)
    if not adapter:
        return {}
    start = datetime.now(timezone.utc) - timedelta(days=days)
    registry = getattr(deps, "symbol_registry", None)

    async def one(sym: str) -> tuple[str, pd.DataFrame]:
        try:
            inst = await registry.resolve(sym) if registry else None
            if not inst:
                inst = Instrument(symbol=sym, asset_class=AssetClass.EQUITY)
            df = await asyncio.wait_for(
                adapter.fetch(DataRequest(kind=DataKind.OHLCV, instrument=inst, start=start, interval="1d")),
                timeout=timeout,
            )
            return sym, normalise_bars(df)
        except Exception:  # noqa: BLE001 - a failed symbol is a gap, not a stop
            return sym, pd.DataFrame(columns=list(BAR_COLUMNS), dtype=float)

    results = await asyncio.gather(*(one(s) for s in symbols))
    return {sym: frame for sym, frame in results if "close" in frame and frame["close"].notna().any()}


def close_series(bars: Mapping[str, pd.DataFrame]) -> dict[str, pd.Series]:
    """Close series per symbol with gaps dropped."""
    out: dict[str, pd.Series] = {}
    for sym, frame in bars.items():
        close = frame["close"].dropna() if "close" in frame else pd.Series(dtype=float)
        if not close.empty:
            out[sym] = close
    return out


def field_panels(
    bars: Mapping[str, pd.DataFrame],
    columns: list[str],
    index: pd.Index,
    close_prices: pd.DataFrame,
) -> dict[str, pd.DataFrame]:
    """Field panels on a shared index and column set, for the expression evaluator.

    ``close_prices`` is the forward-filled close panel the built-in factors use,
    so ``close`` matches them. A field that no symbol provides is left out, and
    the evaluator then reports it by name.
    """
    panels: dict[str, pd.DataFrame] = {}
    for col in BAR_COLUMNS:
        if col == "close":
            continue
        present = [s for s in columns if s in bars and col in bars[s].columns]
        if not present:
            continue
        frame = pd.DataFrame({s: bars[s][col] for s in present}).reindex(index=index)
        panels[col] = frame.reindex(columns=columns)
    close = close_prices.reindex(index=index, columns=columns)
    panels["close"] = close
    panels["returns"] = close.pct_change(fill_method=None).replace([np.inf, -np.inf], np.nan)
    return panels


def score_block(
    panel: pd.DataFrame,
    forward: pd.DataFrame,
    sample_index: pd.Index,
    *,
    buckets: int,
) -> dict[str, Any]:
    """IC, rank IC and quantile spread of one factor panel on the sampled dates."""
    dates = panel.index.intersection(sample_index)
    ic_df = fl.cross_sectional_ic(panel.loc[dates], forward.loc[forward.index.intersection(dates)])
    names = ic_df.loc[ic_df["n"] > 0, "n"]
    quantiles = fl.quantile_returns(
        panel.loc[dates],
        forward.loc[forward.index.intersection(dates)],
        buckets=buckets,
        min_names=max(5, buckets),
    )
    return {
        "ic_df": ic_df,
        "ic": fl.ic_summary(ic_df["ic"]),
        "rank_ic": fl.ic_summary(ic_df["rank_ic"]),
        "names_median": float(names.median()) if not names.empty else None,
        "quantiles": quantiles,
    }


__all__ = [
    "BAR_COLUMNS",
    "close_series",
    "fetch_bars",
    "field_panels",
    "normalise_bars",
    "score_block",
]
