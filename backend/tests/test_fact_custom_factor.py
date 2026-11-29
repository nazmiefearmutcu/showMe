"""FACT custom factor: an expression is evaluated on the FACT universe and reported next to the built-ins.

The fake adapter is offline. A custom expression that equals a built-in factor
must produce the same IC, because both use the same sampled dates.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone

import numpy as np
import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry

_UNIVERSE = ["AAA", "BBB", "CCC", "DDD", "EEE", "FFF"]
_REGRESSORS = ["SPY", "IWM", "VLUE", "MTUM", "QUAL", "USMV"]


class _FakeAdapter:
    """Close and OHLCV bars, deterministic. ``ohlcv=False`` returns close only, as the original test fake does."""

    def __init__(self, names, *, ohlcv: bool = True):
        rng = np.random.default_rng(21)
        end = datetime(2026, 10, 30, tzinfo=timezone.utc)
        dates = pd.bdate_range(end=end.date(), periods=900)
        self._frames: dict[str, pd.DataFrame] = {}
        for i, name in enumerate(names):
            drift = 0.0002 + 0.0004 * i
            rets = drift + 0.01 * rng.normal(size=len(dates))
            close = pd.Series(100.0 * np.exp(np.cumsum(rets)), index=dates)
            if ohlcv:
                frame = pd.DataFrame(
                    {"open": close * 0.995, "high": close * 1.01, "low": close * 0.99,
                     "close": close, "volume": 1e6 + 1e4 * i},
                    index=dates,
                )
            else:
                frame = pd.DataFrame({"close": close.to_numpy()}, index=dates)
            self._frames[name] = frame

    async def fetch(self, request):
        sym = request.instrument.symbol
        if sym not in self._frames:
            raise RuntimeError(f"no data for {sym}")
        return self._frames[sym]

    async def fetch_refdata_batch(self, symbols, **_kwargs):
        return {sym: {"marketCap": 1e9 * (i + 1), "priceToBook": 1.0 + i} for i, sym in enumerate(symbols)}


def _run(adapter, **params):
    from showme.engine.functions.portfolio.fact import FactFunction

    fn = FactFunction(deps=FunctionDeps(yfinance=adapter))
    return asyncio.run(fn.execute(**params))


def _base(**extra):
    return {"symbols": _UNIVERSE, "regressors": _REGRESSORS, "target": "AAA", "days": 1460,
            "horizon": 21, "buckets": 3, **extra}


def test_no_expression_means_no_custom_block():
    result = _run(_FakeAdapter(_UNIVERSE + _REGRESSORS), **_base(factor="momentum"))
    assert result.data["custom"] is None


def test_expression_equal_to_the_built_in_momentum_reproduces_its_ic():
    result = _run(
        _FakeAdapter(_UNIVERSE + _REGRESSORS),
        **_base(factor="momentum", expression="delay(close, 21) / delay(close, 252) - 1"),
    )
    data = result.data
    custom = data["custom"]
    assert custom["status"] == "ok"
    assert custom["fields"] == ["close"]
    builtin = {row["key"]: row for row in data["factors"]}["momentum"]["ic"]
    assert custom["ic"]["n"] == builtin["n"]
    assert custom["ic"]["mean"] == pytest.approx(builtin["mean"], rel=1e-12)
    assert custom["ic"]["icir"] == pytest.approx(builtin["icir"], rel=1e-12)
    assert custom["ic"]["t_stat"] == pytest.approx(builtin["t_stat"], rel=1e-12)
    assert custom["quantiles"]["status"] == "ok"
    assert custom["quantiles"]["buckets"] == 3
    assert len(custom["quantiles"]["bucket_rows"]) == 3
    # The first sampled dates have no 252-day history yet, so their IC is a gap, not zero.
    assert custom["ic_series"]
    assert any(point["n"] > 0 and point["ic"] is not None for point in custom["ic_series"])
    assert custom["ic_series"][0]["ic"] is None


def test_invalid_expression_is_reported_with_the_reason_and_no_numbers():
    result = _run(_FakeAdapter(_UNIVERSE + _REGRESSORS), **_base(factor="momentum", expression="close.shift(1)"))
    custom = result.data["custom"]
    assert custom["status"] == "invalid"
    assert "attribute access" in custom["reason"]
    assert custom["ic"] is None and custom["ic_series"] == []
    assert any("Custom factor was not computed" in w for w in result.warnings)
    # The built-in factors are unaffected by a bad custom expression.
    assert result.data["status"] == "ok"


def test_missing_field_is_unavailable_and_names_the_field():
    result = _run(
        _FakeAdapter(_UNIVERSE + _REGRESSORS, ohlcv=False),
        **_base(factor="momentum", expression="rank(volume)"),
    )
    custom = result.data["custom"]
    assert custom["status"] == "unavailable"
    assert "'volume' has no data" in custom["reason"]
    assert custom["ic"] is None


def test_ohlcv_fields_are_used_when_the_provider_sends_them():
    result = _run(
        _FakeAdapter(_UNIVERSE + _REGRESSORS),
        **_base(factor="momentum", expression="rank(volume) + 0 * close"),
    )
    custom = result.data["custom"]
    assert custom["fields"] == ["close", "volume"]
    assert custom["status"] in ("ok", "unavailable")  # constant volume may leave no variation per date
    if custom["status"] == "unavailable":
        assert custom["reason"]


def test_custom_block_is_registered_with_the_manifest_input():
    import showme.engine.functions.portfolio.fact  # noqa: F401
    import showme.manifest.seeds.fact_seed  # noqa: F401
    from showme.manifest.registry import REGISTRY

    assert FunctionRegistry.get("FACT") is not None
    names = {spec.name for spec in REGISTRY.get("FACT").inputs}
    assert "expression" in names
