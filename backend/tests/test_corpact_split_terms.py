"""corpact: Zacks split rows are kept (ratio_first / ratio_second), with kind and factor text.

Offline: the Awareness client is a route fake injected through the ``_awareness`` seam.
"""

from __future__ import annotations

import asyncio
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

from showme.engine.core.base_function import FunctionDeps  # noqa: E402
from showme.engine.data_sources.awareness import AwarenessResponse, AwarenessUnavailable  # noqa: E402
from showme.engine.functions.calendar._common import (  # noqa: E402
    split_factor,
    split_kind,
    split_new_per_old,
    split_terms,
)
from showme.engine.functions.equity.cact import CACTFunction  # noqa: E402

OK_PROVIDERS = [{"provider": "test.fixture", "status": "ok", "last_ok_at": None, "last_error": None}]


def _day(offset: int) -> str:
    return (datetime.now(UTC).date() + timedelta(days=offset)).isoformat()


class Routes:
    def __init__(self, table: dict[str, Any] | None = None, *, down: str | None = None) -> None:
        self.table = table or {}
        self.down = down
        self.calls: list[tuple[str, dict[str, Any]]] = []

    async def get(self, path: str, params: dict[str, Any] | None = None) -> AwarenessResponse:
        self.calls.append((path, dict(params or {})))
        if self.down:
            raise AwarenessUnavailable(self.down)
        meta = {"generated_at": "2026-11-29T00:00:00+00:00", "providers": OK_PROVIDERS,
                "notes": [], "filters": dict(params or {})}
        return AwarenessResponse(data=self.table.get(path, []), meta=meta, url=path)


def _run(coro):
    return asyncio.run(coro)


# ── helpers ─────────────────────────────────────────────────────────────

@pytest.mark.parametrize(
    ("fields", "value", "kind", "factor"),
    [
        ({"ratio": "1.05:1", "ratio_first": 1.05, "ratio_second": 1.0, "kind": "forward"}, 1.05, "forward", "1.05-for-1"),
        ({"ratio": "0.1250:1", "ratio_first": 0.125, "ratio_second": 1.0, "kind": "reverse"}, 0.125, "reverse", "1-for-8"),
        ({"ratio": "1:40", "ratio_first": 1.0, "ratio_second": 40.0, "kind": None}, 0.025, "reverse", "1-for-40"),
        ({"ratio": "0.0526:1", "ratio_first": 0.0526, "ratio_second": 1.0, "kind": None}, 0.0526, "reverse", "1-for-19"),
        ({"ratio_first": 1.5, "ratio_second": 1.0}, 1.5, "forward", "3-for-2"),
        ({"ratio_first": 2.0, "ratio_second": 1.0}, 2.0, "forward", "2-for-1"),
        ({"ratio_first": 1.0, "ratio_second": 1.0}, 1.0, None, "1-for-1"),
    ],
)
def test_split_terms_value_kind_and_factor(fields, value, kind, factor):
    terms = split_terms(fields)
    assert terms["new_per_old"] == pytest.approx(value)
    assert terms["kind"] == kind
    assert terms["factor"] == factor


def test_split_new_per_old_prefers_first_pair_and_falls_back_to_to_from():
    assert split_new_per_old({"ratio_first": 1.5, "ratio_second": 1.0, "ratio_to": 4, "ratio_from": 1}) == 1.5
    assert split_new_per_old({"ratio_to": 4.0, "ratio_from": 1.0}) == 4.0
    assert split_new_per_old({"ratio": "1:4"}) is None
    assert split_new_per_old({"ratio_first": 0, "ratio_second": 1}) is None


def test_split_kind_ratio_wins_over_a_contradicting_kind():
    assert split_kind({"kind": "forward", "ratio_first": 0.5, "ratio_second": 1}, 0.5) == "reverse"
    assert split_kind({"kind": "reverse", "ratio_first": 3, "ratio_second": 1}, 3.0) == "forward"
    assert split_kind({"kind": "reverse", "ratio_to": 4, "ratio_from": 1}, 4.0) == "forward"
    assert split_kind({"kind": "forward", "ratio_first": 1, "ratio_second": 1}, 1.0) == "forward"
    assert split_kind({"kind": "reverse"}, None) == "reverse"


def test_split_kind_derived_from_pair_or_value():
    assert split_kind({"ratio_first": 0.5, "ratio_second": 1}, 0.5) == "reverse"
    assert split_kind({"ratio_first": 3, "ratio_second": 1}, 3.0) == "forward"
    assert split_kind({"ratio_first": 2, "ratio_second": 2}, 1.0) is None
    assert split_kind({"ratio_to": 4, "ratio_from": 1}, 4.0) == "forward"


def test_split_factor_forward_small_pair_or_plain_value():
    assert split_factor("forward", 1.5) == "3-for-2"
    assert split_factor("forward", 1.05) == "1.05-for-1"
    assert split_factor("reverse", 0.0526) == "1-for-19"
    assert split_factor(None, None) is None


@pytest.mark.parametrize(
    ("kind", "value", "factor"),
    [
        ("forward", 1.005, "1.005-for-1"),
        ("forward", 1.0, "1-for-1"),
        ("forward", 1.00001, "1.00001-for-1"),
        ("reverse", 0.99999, "0.99999-for-1"),
        ("reverse", 0.7, "7-for-10"),
        ("reverse", 0.6, "3-for-5"),
        ("reverse", 0.55, "0.55-for-1"),
        ("reverse", 0.5, "1-for-2"),
        ("forward", 1.5, "3-for-2"),
    ],
)
def test_split_factor_edge_cases(kind, value, factor):
    assert split_factor(kind, value) == factor


def test_split_factor_never_says_one_for_one_unless_exactly_one():
    assert split_factor("forward", 1.005) != "1-for-1"
    assert split_factor("forward", 1.0000001) != "1-for-1"
    assert split_factor("reverse", 0.995) != "1-for-1"
    assert split_factor("forward", 1.0) == "1-for-1"


def test_split_factor_overflowing_reciprocal_is_none_not_an_exception():
    assert split_factor("reverse", 1e-310) is None
    assert split_factor(None, 1e-310) is None
    terms = split_terms({"ratio_first": 1e-310, "ratio_second": 1})
    assert terms["new_per_old"] == pytest.approx(1e-310)
    assert terms["kind"] == "reverse"
    assert terms["factor"] is None


def test_split_terms_ratio_wins_over_contradicting_kind():
    reverse_by_ratio = split_terms({"kind": "forward", "ratio_first": 0.6, "ratio_second": 1})
    assert reverse_by_ratio == {"new_per_old": pytest.approx(0.6), "kind": "reverse", "factor": "3-for-5"}
    forward_by_ratio = split_terms({"kind": "reverse", "ratio_first": 1.005, "ratio_second": 1})
    assert forward_by_ratio["kind"] == "forward"
    assert forward_by_ratio["factor"] == "1.005-for-1"
    assert split_terms({"kind": "reverse", "ratio_first": 0.7, "ratio_second": 1})["factor"] == "7-for-10"


# ── CACT split and dividend rows ────────────────────────────────────────

def test_cact_keeps_zacks_split_rows_with_value_and_factor():
    fn = CACTFunction(FunctionDeps())
    zacks_fwd = {"id": "s1", "type": "split", "symbol": "AAA", "company": "Aaa", "date": _day(-3),
                 "status": "completed", "sources": [{"provider": "zacks", "url": "https://z.example/1"}],
                 "fields": {"ratio": "1.05:1", "ratio_first": 1.05, "ratio_second": 1.0, "kind": "forward"}}
    zacks_rev = {"id": "s2", "type": "split", "symbol": "AAA", "company": "Aaa", "date": _day(-9),
                 "status": "completed", "sources": [{"provider": "zacks"}],
                 "fields": {"ratio": "0.1250:1", "ratio_first": 0.125, "ratio_second": 1.0, "kind": "reverse"}}
    fn._awareness = Routes({"/calendar/corporate": [zacks_fwd, zacks_rev]})
    rows = [r for r in _run(fn.execute(symbol="AAA", days_back=30, days_ahead=30)).data["rows"]
            if r["action_type"] == "split"]
    by_value = {round(r["value"], 4): r for r in rows}
    assert set(by_value) == {1.05, 0.125}
    assert by_value[1.05]["factor"] == "1.05-for-1"
    assert by_value[1.05]["unit"] == "1.05-for-1"
    assert by_value[1.05]["kind"] == "forward"
    assert by_value[0.125]["factor"] == "1-for-8"
    assert by_value[0.125]["kind"] == "reverse"
    assert by_value[0.125]["ratio"] == "0.1250:1"
    assert by_value[1.05]["provider"] == "zacks"


def test_cact_keeps_nasdaq_reverse_and_kap_bonus_rows():
    fn = CACTFunction(FunctionDeps())
    nasdaq = {"id": "n1", "type": "split", "symbol": "MICR", "company": "Micro", "date": _day(-5),
              "status": "completed", "sources": [{"provider": "nasdaq"}],
              "fields": {"ratio": "1:40", "ratio_first": 1, "ratio_second": 40, "kind": None}}
    fn._awareness = Routes({"/calendar/corporate": [nasdaq]})
    row = next(r for r in _run(fn.execute(symbol="MICR", days_back=30, days_ahead=30)).data["rows"]
               if r["action_type"] == "split")
    assert row["value"] == pytest.approx(0.025)
    assert row["kind"] == "reverse"
    assert row["factor"] == "1-for-40"

    kap = {"id": "k1", "type": "split", "symbol": "THYAO.IS", "company": "Turk", "date": _day(-2),
           "status": "confirmed", "sources": [{"provider": "corp.kap_detail"}],
           "fields": {"ratio_first": 1.5, "ratio_second": 1, "ex_date": _day(-2)}}
    fn2 = CACTFunction(FunctionDeps())
    fn2._awareness = Routes({"/calendar/corporate": [kap]})
    kap_row = next(r for r in _run(fn2.execute(symbol="THYAO.IS", days_back=30, days_ahead=30)).data["rows"]
                   if r["action_type"] == "split")
    assert kap_row["factor"] == "3-for-2"
    assert kap_row["kind"] == "forward"


def test_cact_dividend_rows_carry_pay_date_yield_and_provider():
    fn = CACTFunction(FunctionDeps())
    div = {"id": "d1", "type": "dividend", "symbol": "AAPL", "company": "Apple", "date": _day(-4),
           "status": "confirmed", "sources": [{"provider": "zacks", "url": "https://z.example/d"}],
           "fields": {"amount": 0.26, "pay_date": _day(10), "yield_pct": 0.41}}
    fn._awareness = Routes({"/calendar/corporate": [div]})
    row = next(r for r in _run(fn.execute(symbol="AAPL", days_back=30, days_ahead=30)).data["rows"]
               if r["action_type"] == "dividend")
    assert row["value"] == 0.26
    assert row["pay_date"] == _day(10)
    assert row["yield_pct"] == 0.41
    assert row["provider"] == "zacks"


def test_cact_split_without_any_ratio_is_dropped_not_invented():
    fn = CACTFunction(FunctionDeps())
    bare = {"id": "x", "type": "split", "symbol": "AAA", "company": "Aaa", "date": _day(-1),
            "status": "scheduled", "sources": [], "fields": {"ratio": "n/a"}}
    fn._awareness = Routes({"/calendar/corporate": [bare]})
    rows = _run(fn.execute(symbol="AAA", days_back=30, days_ahead=30)).data["rows"]
    assert not [r for r in rows if r["action_type"] == "split"]


def test_split_ratio_whose_quotient_overflows_is_no_value_and_no_exception():
    assert split_new_per_old({"ratio_first": "1", "ratio_second": "1e-320"}) is None
    assert split_new_per_old({"ratio_first": "1e308", "ratio_second": "1e-308"}) is None
    assert split_new_per_old({"ratio_first": "1e-320", "ratio_second": "1e300"}) is None
