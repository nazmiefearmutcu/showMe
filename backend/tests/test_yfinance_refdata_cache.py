"""A failed yfinance profile (empty ``info``) is not cached; a good one is."""
from __future__ import annotations

import asyncio

from showme.engine.core.base_data_source import DataKind, DataRequest
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.data_sources.equity.yfinance_adapter import YFinanceAdapter

AAPL = Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY)


class _Ticker:
    def __init__(self, outcomes: list) -> None:
        self._outcomes = outcomes

    @property
    def info(self):
        outcome = self._outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome


def _refdata(adapter: YFinanceAdapter):
    return asyncio.run(adapter._fetch_refdata(DataRequest(kind=DataKind.REFDATA, instrument=AAPL)))


def test_failed_profile_is_not_cached_and_the_next_call_retries(monkeypatch):
    adapter = YFinanceAdapter()
    outcomes = [ConnectionError("Connection refused"), {"sector": "Technology", "exchange": "NMS"}]
    monkeypatch.setattr(adapter, "_ticker", lambda symbol: _Ticker(outcomes))

    first = _refdata(adapter)
    assert first.sector is None
    assert first.extras["raw"]["info_error"] == "Connection refused"

    second = _refdata(adapter)
    assert second.sector == "Technology"
    assert outcomes == []


def test_good_profile_is_served_from_cache(monkeypatch):
    adapter = YFinanceAdapter()
    outcomes = [{"sector": "Technology", "exchange": "NMS"}]
    monkeypatch.setattr(adapter, "_ticker", lambda symbol: _Ticker(outcomes))

    assert _refdata(adapter).sector == "Technology"
    assert _refdata(adapter).sector == "Technology"
    assert outcomes == []
