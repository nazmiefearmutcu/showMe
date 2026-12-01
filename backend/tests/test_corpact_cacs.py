"""corpact: CACS, the market-wide corporate-action calendar (dividends and splits by ex-date).

Offline: an Awareness route double is injected through the ``_awareness`` seam.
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
from showme.engine.functions.calendar.cacs import CACSFunction  # noqa: E402
from showme.engine.functions.calendar._common import relied_market_providers  # noqa: E402
from showme.manifest.seeds.cacs_seed import cacs as cacs_manifest  # noqa: E402

# A healthy provider answered an hour ago (relative to the test run, so the 36 h staleness rule
# never turns this fixture stale as the calendar moves on).
OK_ZACKS = {"provider": "corp.zacks_actions", "status": "ok",
            "last_ok_at": (datetime.now(UTC) - timedelta(hours=1)).isoformat(),
            "last_error": None}
YAHOO_DOWN = {"provider": "corp.yahoo", "status": "down", "last_ok_at": None, "last_error": "Yahoo blocked"}


def _day(offset: int) -> str:
    return (datetime.now(UTC).date() + timedelta(days=offset)).isoformat()


class Route:
    def __init__(self, rows: Any = None, *, providers: list[dict[str, Any]] | None = None,
                 down: str | None = None) -> None:
        self.rows = rows if rows is not None else []
        self.providers = providers or [OK_ZACKS]
        self.down = down
        self.calls: list[tuple[str, dict[str, Any]]] = []

    async def get(self, path: str, params: dict[str, Any] | None = None) -> AwarenessResponse:
        self.calls.append((path, dict(params or {})))
        if self.down:
            raise AwarenessUnavailable(self.down)
        meta = {"generated_at": "2026-11-29T12:00:00+00:00", "providers": self.providers, "notes": [],
                "filters": dict(params or {})}
        return AwarenessResponse(data=self.rows, meta=meta, url=path)


def _run(coro):
    return asyncio.run(coro)


def _fn(client: Route) -> CACSFunction:
    fn = CACSFunction(FunctionDeps())
    fn._awareness = client
    return fn


ZACKS_DIV = {"id": "d-aapl", "type": "dividend", "symbol": "AAPL", "company": "Apple", "date": _day(2),
             "status": "confirmed", "sources": [{"provider": "zacks", "url": "https://z.example/aapl"}],
             "fields": {"amount": 0.26, "yield_pct": 0.41, "pay_date": _day(9), "record_date": _day(2),
                        "market_cap_musd": 3900000, "price": 262.5}}
ZACKS_FWD = {"id": "s-aaa", "type": "split", "symbol": "AAA", "company": "Aaa", "date": _day(1),
             "status": "scheduled", "sources": [{"provider": "zacks"}],
             "fields": {"ratio": "1.05:1", "ratio_first": 1.05, "ratio_second": 1.0, "kind": "forward",
                        "market_cap_musd": 800}}
ZACKS_REV = {"id": "s-bbb", "type": "split", "symbol": "BBB", "company": "Bbb", "date": _day(5),
             "status": "completed", "sources": [{"provider": "zacks"}],
             "fields": {"ratio": "0.1250:1", "ratio_first": 0.125, "ratio_second": 1.0, "kind": "reverse",
                        "market_cap_musd": 50}}
KAP_DIV = {"id": "k-thy", "type": "dividend", "symbol": "THYAO.IS", "company": "THY", "date": _day(3),
           "status": "confirmed", "sources": [{"provider": "corp.kap_detail", "url": "https://kap.example/x"}],
           "fields": {"amount": 1.2, "net_amount": 1.02, "pay_date": _day(10), "groups": ["ODA"]}}
KAP_BONUS = {"id": "k-bonus", "type": "split", "symbol": "THYAO.IS", "company": "THY", "date": _day(4),
             "status": "confirmed", "sources": [{"provider": "corp.kap_detail"}],
             "fields": {"ratio_first": 1.5, "ratio_second": 1, "ex_date": _day(4)}}


def test_rows_carry_zacks_dividend_and_split_fields_with_factor_text():
    client = Route([ZACKS_DIV, ZACKS_FWD, ZACKS_REV])
    result = _run(_fn(client).execute(days_ahead=14))
    rows = {row["symbol"]: row for row in result.data["rows"]}
    div = rows["AAPL"]
    assert div["type"] == "dividend" and div["amount"] == 0.26 and div["currency"] == "USD"
    assert div["yield_pct"] == 0.41 and div["pay_date"] == _day(9) and div["market_cap_musd"] == 3900000
    assert div["provider"] == "zacks" and div["url"] == "https://z.example/aapl"
    fwd = rows["AAA"]
    assert fwd["new_per_old"] == 1.05 and fwd["factor"] == "1.05-for-1" and fwd["kind"] == "forward"
    assert fwd["ratio"] == "1.05:1" and fwd["market_cap_musd"] == 800
    rev = rows["BBB"]
    assert rev["new_per_old"] == 0.125 and rev["factor"] == "1-for-8" and rev["kind"] == "reverse"


def test_kap_rows_are_in_turkish_lira_and_bonus_is_a_forward_three_for_two():
    client = Route([KAP_DIV, KAP_BONUS])
    result = _run(_fn(client).execute(days_ahead=14, market="tr"))
    div = next(r for r in result.data["rows"] if r["type"] == "dividend")
    assert div["currency"] == "TRY" and div["amount"] == 1.2 and div["net_amount"] == 1.02
    assert div["provider"] == "corp.kap_detail"
    bonus = next(r for r in result.data["rows"] if r["type"] == "split")
    assert bonus["factor"] == "3-for-2" and bonus["kind"] == "forward"


def test_missing_values_are_listed_with_null_never_invented():
    bare_div = {"id": "x1", "type": "dividend", "symbol": "KO", "date": _day(2), "status": "confirmed",
                "sources": [], "fields": {}}
    bare_split = {"id": "x2", "type": "split", "symbol": "ZZZ", "date": _day(3), "status": "scheduled",
                  "sources": [], "fields": {"ratio": None}}
    result = _run(_fn(Route([bare_div, bare_split])).execute(days_ahead=14))
    rows = {r["symbol"]: r for r in result.data["rows"]}
    assert rows["KO"]["amount"] is None and rows["KO"]["yield_pct"] is None and rows["KO"]["market_cap_musd"] is None
    assert rows["KO"]["currency"] == "USD"
    assert rows["ZZZ"]["new_per_old"] is None and rows["ZZZ"]["factor"] is None
    assert result.data["status"] == "ok"


def test_types_market_and_limit_are_sent_and_applied():
    client = Route([ZACKS_DIV, KAP_DIV])
    result = _run(_fn(client).execute(types="dividend", market="us", days_ahead=30, limit=5000))
    path, params = client.calls[0]
    assert path == "/calendar/corporate"
    assert params["types"] == "dividend" and params["limit"] == 5000
    assert params["from"] <= _day(0) <= params["to"]
    assert [r["symbol"] for r in result.data["rows"]] == ["AAPL"], "the us filter drops .IS rows"
    assert result.data["filters"]["market"] == "us"


def test_default_types_are_both_and_days_ahead_is_clamped():
    client = Route([])
    _run(_fn(client).execute(days_ahead=500, days_back=99))
    params = client.calls[0][1]
    assert params["types"] == "dividend,split"
    start = datetime.fromisoformat(params["from"]).date()
    end = datetime.fromisoformat(params["to"]).date()
    assert (end - datetime.now(UTC).date()).days == 60
    assert (datetime.now(UTC).date() - start).days == 30


def test_min_market_cap_drops_unknown_caps_and_keeps_the_rest():
    no_cap = {"id": "n", "type": "dividend", "symbol": "NOC", "date": _day(2), "status": "confirmed",
              "sources": [{"provider": "zacks"}], "fields": {"amount": 0.1}}
    result = _run(_fn(Route([ZACKS_DIV, ZACKS_FWD, no_cap])).execute(min_market_cap_musd=100))
    assert {r["symbol"] for r in result.data["rows"]} == {"AAPL", "AAA"}
    assert result.data["filters"]["dropped_no_market_cap"] == 1
    assert any("no market cap" in w for w in result.warnings)


def test_dropped_count_equals_the_rows_actually_dropped_for_no_cap():
    no_cap_a = {"id": "na", "type": "dividend", "symbol": "NOA", "date": _day(2), "status": "confirmed",
                "sources": [{"provider": "zacks"}], "fields": {"amount": 0.1}}
    no_cap_b = {"id": "nb", "type": "split", "symbol": "NOB", "date": _day(3), "status": "scheduled",
                "sources": [{"provider": "zacks"}],
                "fields": {"ratio_first": 2, "ratio_second": 1}}
    result = _run(_fn(Route([ZACKS_DIV, ZACKS_FWD, ZACKS_REV, no_cap_a, no_cap_b]))
                  .execute(min_market_cap_musd=100))
    assert result.data["filters"]["dropped_no_market_cap"] == 2
    assert {r["symbol"] for r in result.data["rows"]} == {"AAPL", "AAA"}
    assert result.data["matched"] == 2


@pytest.mark.parametrize("floor", [0, -5])
def test_a_floor_of_zero_or_less_means_no_floor(floor):
    no_cap = {"id": "n", "type": "dividend", "symbol": "NOC", "date": _day(2), "status": "confirmed",
              "sources": [{"provider": "zacks"}], "fields": {"amount": 0.1}}
    result = _run(_fn(Route([ZACKS_DIV, ZACKS_FWD, ZACKS_REV, no_cap])).execute(min_market_cap_musd=floor))
    assert {r["symbol"] for r in result.data["rows"]} == {"AAPL", "AAA", "BBB", "NOC"}
    assert result.data["filters"].get("dropped_no_market_cap", 0) == 0
    assert not any("no market cap" in w for w in result.warnings)


def test_watchlist_restricts_symbols():
    result = _run(_fn(Route([ZACKS_DIV, ZACKS_FWD])).execute(watchlist="aapl, nope"))
    assert [r["symbol"] for r in result.data["rows"]] == ["AAPL"]


def test_sort_is_by_date_then_market_cap_descending_with_missing_last():
    same_day_small = {"id": "s", "type": "dividend", "symbol": "SMALL", "date": _day(2), "status": "confirmed",
                      "sources": [{"provider": "zacks"}], "fields": {"amount": 0.1, "market_cap_musd": 10}}
    same_day_none = {"id": "n", "type": "dividend", "symbol": "NONE", "date": _day(2), "status": "confirmed",
                     "sources": [{"provider": "zacks"}], "fields": {"amount": 0.1}}
    later = {"id": "l", "type": "dividend", "symbol": "LATER", "date": _day(6), "status": "confirmed",
             "sources": [{"provider": "zacks"}], "fields": {"amount": 0.1, "market_cap_musd": 999}}
    rows = _run(_fn(Route([later, same_day_none, same_day_small, ZACKS_DIV])).execute(days_ahead=14)).data["rows"]
    symbols = [r["symbol"] for r in rows]
    assert symbols.index("AAPL") < symbols.index("SMALL") < symbols.index("NONE") < symbols.index("LATER")


def test_by_day_and_counts_and_empty_state():
    result = _run(_fn(Route([ZACKS_DIV, ZACKS_FWD, ZACKS_REV])).execute(days_ahead=14))
    assert result.data["counts"] == {"dividend": 1, "split": 2}
    assert sum(d["dividends"] for d in result.data["by_day"]) == 1
    assert sum(d["splits"] for d in result.data["by_day"]) == 2
    empty = _run(_fn(Route([])).execute(days_ahead=14))
    assert empty.data["status"] == "empty"
    assert empty.data["rows"] == []
    assert empty.data["next_actions"]


def test_awareness_down_is_provider_unavailable_not_an_empty_calendar():
    result = _run(_fn(Route(down="awareness down")).execute())
    assert result.data["status"] == "provider_unavailable"
    assert result.metadata["live"] is False


def test_down_yahoo_is_a_coverage_warning_when_no_row_comes_from_it():
    client = Route([ZACKS_DIV], providers=[OK_ZACKS, YAHOO_DOWN])
    result = _run(_fn(client).execute(days_ahead=14))
    assert result.data["status"] == "ok"
    assert result.metadata["data_mode"] == "live_official"
    assert any("corp.yahoo" in w and "contributes no rows" in w for w in result.warnings)


def test_relied_providers_by_market():
    assert "corp.zacks_actions" in relied_market_providers(["dividend", "split"], "us")
    assert relied_market_providers(["split"], "tr") == frozenset({"corp.kap"})
    union = relied_market_providers(["dividend", "split"], "all")
    assert {"corp.zacks_actions", "corp.kap", "corp.yahoo"} <= union


def test_cacs_is_registered_with_a_manifest_seed():
    manifest = cacs_manifest
    assert manifest.code == "CACS"
    assert CACSFunction.code == "CACS" and CACSFunction.category == "macro"
    assert {i.name for i in manifest.inputs} >= {"days_ahead", "days_back", "types", "market",
                                                  "min_market_cap_musd", "watchlist", "limit"}
