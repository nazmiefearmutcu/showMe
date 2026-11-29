"""ASIA symbol normalisation: bare codes resolve by exchange digit range, or are refused."""

from __future__ import annotations

import pytest

from showme.engine.data_sources.asia.symbols import eastmoney_symbol, normalise_symbol


@pytest.mark.parametrize(
    ("raw", "symbol", "exchange", "market"),
    [
        ("600519", "600519.SS", "SS", "CN"),
        ("601398", "601398.SS", "SS", "CN"),
        ("500001", "500001.SS", "SS", "CN"),
        ("000001", "000001.SZ", "SZ", "CN"),
        ("300750", "300750.SZ", "SZ", "CN"),
        ("002594", "002594.SZ", "SZ", "CN"),
        ("430047", "430047.BJ", "BJ", "CN"),
        ("830799", "830799.BJ", "BJ", "CN"),
        ("920001", "920001.BJ", "BJ", "CN"),
        ("700", "0700.HK", "HK", "HK"),
        ("00700", "0700.HK", "HK", "HK"),
        ("02687", "2687.HK", "HK", "HK"),
        ("0700.hk", "0700.HK", "HK", "HK"),
        ("600519.ss", "600519.SS", "SS", "CN"),
        ("000001.SZ", "000001.SZ", "SZ", "CN"),
        ("SH600519", "600519.SS", "SS", "CN"),
        ("sz000001", "000001.SZ", "SZ", "CN"),
        ("  600519  ", "600519.SS", "SS", "CN"),
    ],
)
def test_resolves_known_formats(raw: str, symbol: str, exchange: str, market: str) -> None:
    resolved = normalise_symbol(raw)
    assert resolved is not None
    assert resolved.symbol == symbol
    assert resolved.exchange == exchange
    assert resolved.market == market


@pytest.mark.parametrize(
    "raw",
    ["", "   ", "abc", "1234567", "999999", "12.5", "600519.XX", "60051.SS", None, "600519.SZ", "000001.SS", "430047.SZ"],
)
def test_refuses_codes_it_cannot_place(raw: object) -> None:
    assert normalise_symbol(raw) is None


def test_secid_and_secucode_follow_the_exchange() -> None:
    shanghai = normalise_symbol("600519")
    shenzhen = normalise_symbol("000001")
    hong_kong = normalise_symbol("700")
    assert shanghai is not None and shenzhen is not None and hong_kong is not None
    assert shanghai.secid == "1.600519"
    assert shanghai.secucode == "600519.SH"
    assert shenzhen.secid == "0.000001"
    assert shenzhen.secucode == "000001.SZ"
    assert hong_kong.secid == "116.00700"
    assert hong_kong.secucode is None


def test_eastmoney_row_codes_are_normalised_per_market() -> None:
    hk = eastmoney_symbol("02687", "HK")
    cn = eastmoney_symbol("600519", "CN")
    assert hk is not None and hk.symbol == "2687.HK"
    assert cn is not None and cn.symbol == "600519.SS"
