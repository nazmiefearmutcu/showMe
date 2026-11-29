"""FA and HDS accept bare CN/HK codes: yfinance gets the Yahoo suffix and SEC/13F is skipped (no network)."""

from __future__ import annotations

import asyncio
from typing import Any

from showme.engine.core.base_function import FunctionDeps
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.equity._cn import resolve_bare_cn_instrument
from showme.engine.functions.equity.fa import FAFunction
from showme.engine.functions.equity.hds import HDSFunction


class _RecordingYf:
    def __init__(self) -> None:
        self.symbols: list[str] = []

    async def fetch(self, request: Any) -> dict[str, Any]:
        self.symbols.append(request.instrument.symbol)
        return {}


class _RecordingSec:
    def __init__(self) -> None:
        self.calls: list[str] = []

    async def standard_fundamentals(self, ticker: str, period: str = "annual") -> dict[str, Any]:
        self.calls.append(ticker)
        return {}

    async def cik_for(self, ticker: str) -> None:
        self.calls.append(ticker)
        return None

    async def query_holdings_by_security(self, **kwargs: Any) -> Any:
        self.calls.append(str(kwargs))
        return None


def test_resolver_rewrites_bare_cn_and_hk_codes() -> None:
    cn, resolved = resolve_bare_cn_instrument(Instrument(symbol="600519", asset_class=AssetClass.EQUITY))
    assert resolved and cn.symbol == "600519.SS" and cn.currency == "CNY"
    assert cn.metadata["input_symbol"] == "600519"
    shenzhen, _ = resolve_bare_cn_instrument(Instrument(symbol="000001", asset_class=AssetClass.EQUITY))
    assert shenzhen.symbol == "000001.SZ"
    hong_kong, resolved_hk = resolve_bare_cn_instrument(Instrument(symbol="700", asset_class=AssetClass.EQUITY))
    assert resolved_hk and hong_kong.symbol == "0700.HK" and hong_kong.currency == "HKD"


def test_resolver_leaves_us_tickers_and_suffixed_symbols_alone() -> None:
    for raw in ("AAPL", "600519.SS", "7203.T"):
        instrument = Instrument(symbol=raw, asset_class=AssetClass.EQUITY)
        same, resolved = resolve_bare_cn_instrument(instrument)
        assert same is instrument and resolved is False


def test_fa_sends_the_yahoo_suffix_to_yfinance_and_skips_sec_for_a_cn_code() -> None:
    yf = _RecordingYf()
    sec = _RecordingSec()
    fn = FAFunction(FunctionDeps(yfinance=yf, sec_edgar=sec))
    result = asyncio.run(fn.execute(Instrument(symbol="600519", asset_class=AssetClass.EQUITY)))
    assert "600519.SS" in yf.symbols
    assert sec.calls == []
    assert result.data["symbol"] == "600519.SS"


def test_hds_sends_the_yahoo_suffix_and_skips_13f_for_a_cn_code() -> None:
    yf = _RecordingYf()
    sec = _RecordingSec()
    fn = HDSFunction(FunctionDeps(yfinance=yf, sec_edgar=sec, sec_13f=sec))
    result = asyncio.run(fn.execute(Instrument(symbol="600519", asset_class=AssetClass.EQUITY), live=True))
    assert yf.symbols == ["600519.SS"]
    assert sec.calls == []
    assert result.instrument is not None and result.instrument.symbol == "600519.SS"
    assert result.data["status"] == "empty"
