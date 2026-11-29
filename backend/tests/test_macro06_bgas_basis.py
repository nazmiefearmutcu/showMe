"""macro06: NG=F minus EIA Henry Hub spot (the BGAS basis view).

The basis runs only with an EIA key: without one the EIA adapter is never called and the
envelope names the missing key. With a key, the basis is futures minus spot on each date
both series observe; a date missing from either side is dropped, never zero-filled.
No network: the EIA adapter and the NG=F snapshot are in-memory fakes.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta

import pandas as pd

import showme.engine.functions.commodity._funcs as funcs
from showme.engine.core.base_function import FunctionDeps, FunctionRegistry


class _Eia:
    """EIA adapter stand-in: a key, and a Henry Hub frame returned by fetch()."""

    def __init__(self, api_key: str, frame: pd.DataFrame) -> None:
        self.api_key = api_key
        self._frame = frame
        self.calls = 0

    async def fetch(self, request):  # noqa: ARG002 - matches the adapter signature
        self.calls += 1
        return self._frame


def _day(offset: int) -> str:
    return (datetime.now(UTC).date() - timedelta(days=offset)).isoformat()


def _spot_frame(values: dict[int, float]) -> pd.DataFrame:
    """EIA-shaped frame: a period index with value and units columns."""
    offsets = sorted(values, reverse=True)
    index = pd.DatetimeIndex([pd.Timestamp(_day(k)) for k in offsets], name="period")
    return pd.DataFrame(
        {"value": [values[k] for k in offsets], "units": ["$/MMBtu"] * len(offsets)},
        index=index,
    )


def _patch_futures(monkeypatch, closes: dict[int, float | None]) -> None:
    history = [{"date": _day(k), "close": closes[k]} for k in sorted(closes, reverse=True)]

    async def _snapshot(yfinance, symbol, *, days, timeout, include_history):  # noqa: ARG001
        return None, history, []

    monkeypatch.setattr(funcs, "_contract_snapshot", _snapshot)


def _basis(deps: FunctionDeps):
    return asyncio.run(funcs.BGASFunction(deps).execute(view="basis"))


def test_bgas_and_ngas_are_registered() -> None:
    assert FunctionRegistry.get("BGAS") is not None
    assert FunctionRegistry.get("NGAS") is not None


def test_without_an_eia_key_nothing_is_fetched_and_the_key_is_named(monkeypatch) -> None:
    _patch_futures(monkeypatch, {1: 3.5})
    eia = _Eia("", _spot_frame({1: 3.0}))
    result = _basis(FunctionDeps(eia=eia, yfinance=object()))
    assert result.data["status"] == "needs_eia_key"
    assert eia.calls == 0
    assert result.data["basis_rows"] == []
    assert any("EIA_API_KEY" in w for w in result.warnings)


def test_a_missing_eia_adapter_is_the_same_named_state() -> None:
    result = _basis(FunctionDeps(eia=None, yfinance=object()))
    assert result.data["status"] == "needs_eia_key"
    assert result.data["basis_rows"] == []


def test_with_a_key_basis_is_futures_minus_spot_on_shared_dates_only(monkeypatch) -> None:
    # Spot observed on days 4..0 (old to new), futures on 4..1 with day 2 missing,
    # so the shared dates are 4, 3 and 1; day 0 has spot but no futures.
    spot = {4: 3.0, 3: 3.1, 2: 3.2, 1: 3.3, 0: 3.4}
    futures = {4: 3.5, 3: 3.6, 1: 3.9}
    _patch_futures(monkeypatch, futures)
    eia = _Eia("key-present", _spot_frame(spot))
    result = _basis(FunctionDeps(eia=eia, yfinance=object()))
    assert result.data["status"] == "ok"
    assert eia.calls == 1
    rows = {row["date"]: row for row in result.data["basis_rows"]}
    assert set(rows) == {_day(4), _day(3), _day(1)}
    assert rows[_day(4)]["basis"] == 0.5
    assert rows[_day(3)]["basis"] == 0.5
    assert rows[_day(1)]["basis"] == 0.6
    assert result.data["basis_as_of"] == _day(1)
    assert result.data["spot_as_of"] == _day(0)
    assert result.data["futures_as_of"] == _day(1)
    assert set(result.sources) == {"yfinance", "eia"}


def test_a_futures_gap_is_dropped_not_zero_filled(monkeypatch) -> None:
    spot = {1: 3.0, 0: 3.1}
    _patch_futures(monkeypatch, {1: None, 0: 3.6})
    result = _basis(FunctionDeps(eia=_Eia("k", _spot_frame(spot)), yfinance=object()))
    assert [row["date"] for row in result.data["basis_rows"]] == [_day(0)]
    assert result.data["basis_rows"][0]["basis"] == 0.5


def test_no_shared_dates_is_an_empty_state_not_zero_rows_of_basis(monkeypatch) -> None:
    _patch_futures(monkeypatch, {5: 3.5})
    result = _basis(FunctionDeps(eia=_Eia("k", _spot_frame({0: 3.0})), yfinance=object()))
    assert result.data["status"] == "empty"
    assert result.data["basis_rows"] == []
    assert result.data["reason"]


def test_eia_failure_is_reported_as_provider_unavailable(monkeypatch) -> None:
    class _Broken(_Eia):
        async def fetch(self, request):  # noqa: ARG002
            raise RuntimeError("eia timeout")

    _patch_futures(monkeypatch, {1: 3.5})
    result = _basis(FunctionDeps(eia=_Broken("k", pd.DataFrame()), yfinance=object()))
    assert result.data["status"] == "provider_unavailable"
    assert result.data["basis_rows"] == []
    assert "eia: eia timeout" in result.warnings


def test_basis_points_pure_helper_aligns_on_date() -> None:
    points = funcs._basis_points(
        [{"date": "2026-11-20", "close": 3.5}, {"date": "2026-11-21", "close": None}],
        [{"date": "2026-11-20", "close": 3.0}, {"date": "2026-11-21", "close": 3.1}],
    )
    assert points == [{"date": "2026-11-20", "futures": 3.5, "spot": 3.0, "basis": 0.5}]


def test_eia_key_check_reads_the_adapter_key() -> None:
    assert funcs._eia_key_present(None) is False
    assert funcs._eia_key_present(_Eia("", pd.DataFrame())) is False
    assert funcs._eia_key_present(_Eia("  ", pd.DataFrame())) is False
    assert funcs._eia_key_present(_Eia("k", pd.DataFrame())) is True
