"""corpact: DVD shows Zacks fields, and a down provider that backs no row only adds a coverage warning.

Offline: every test injects a route fake through the ``_awareness`` seam.
"""

from __future__ import annotations

import asyncio
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

from showme.engine.core.base_function import FunctionDeps  # noqa: E402
from showme.engine.data_sources.awareness import AwarenessResponse, AwarenessUnavailable  # noqa: E402
from showme.engine.functions.calendar import _common as common  # noqa: E402
from showme.engine.functions.calendar.ern import ERNFunction  # noqa: E402
from showme.engine.functions.equity.dvd import DVDFunction  # noqa: E402

NOW = datetime(2026, 11, 29, 12, 0, 0, tzinfo=UTC)


def _day(offset: int) -> str:
    return (datetime.now(UTC).date() + timedelta(days=offset)).isoformat()


def _provider(name: str, status: str, last_ok: str | None = None, error: str | None = None) -> dict[str, Any]:
    return {"provider": name, "status": status, "last_ok_at": last_ok, "last_error": error}


# Answered an hour before the test run, so the 36 h staleness rule never turns it stale over time.
OK_ZACKS = _provider("corp.zacks", "ok", (datetime.now(UTC) - timedelta(hours=1)).isoformat())
YAHOO_DOWN = _provider("corp.yahoo", "down", None, "Yahoo blocked")
NASDAQ_DOWN = _provider("corp.nasdaq", "down", "2026-11-20T00:00:00+00:00", "NasdaqBlocked")


class Routes:
    def __init__(self, table: dict[str, Any] | None = None, *, providers: list[dict[str, Any]] | None = None) -> None:
        self.table = table or {}
        self.providers = providers or [OK_ZACKS]

    async def get(self, path: str, params: dict[str, Any] | None = None) -> AwarenessResponse:
        payload = self.table.get(path, [])
        if isinstance(payload, Exception):
            raise payload
        meta = {"generated_at": "2026-11-29T12:00:00+00:00", "providers": self.providers,
                "notes": [], "filters": dict(params or {})}
        return AwarenessResponse(data=payload, meta=meta, url=path)


def _run(coro):
    return asyncio.run(coro)


# ── provider families ───────────────────────────────────────────────────

def test_provider_family_strips_corp_and_takes_text_before_first_underscore():
    assert common.provider_family("corp.zacks_actions") == "zacks"
    assert common.provider_family("corp.sec_ipo") == "sec"
    assert common.provider_family("corp.kap_detail") == "kap"
    assert common.provider_family("corp.kap_expected") == "kap"
    assert common.provider_family("yahoo") == "yahoo"
    assert common.provider_family("corp.nasdaq") == "nasdaq"


def test_row_families_reads_row_sources_and_is_none_without_any_provider():
    items = [
        {"sources": [{"provider": "zacks"}]},
        {"sources": [{"provider": "corp.kap_detail"}]},
        {"sources": []},
    ]
    assert common.row_families(items) == frozenset({"zacks", "kap"})
    assert common.row_families([{"sources": []}, {}]) is None
    assert common.row_families([]) is None


# ── coverage warning versus stale snapshot ──────────────────────────────

def test_ern_with_zacks_rows_only_and_yahoo_down_stays_live_with_coverage_warning():
    fn = ERNFunction(FunctionDeps())
    row = {"id": "e1", "type": "earnings", "symbol": "AAPL", "company": "Apple", "date": _day(2),
           "time_of_day": "amc", "status": "scheduled", "sources": [{"provider": "zacks"}],
           "fields": {"eps_estimate": 1.5, "market_cap": 3.0e12}}
    fn._awareness = Routes({"/calendar/corporate": [row], "/watchlist": []},
                           providers=[OK_ZACKS, YAHOO_DOWN])
    result = _run(fn.execute(days=7))
    assert result.data["status"] == "ok"
    assert result.metadata["data_mode"] == "live_official"
    assert result.metadata["live"] is True
    coverage = [w for w in result.warnings if "corp.yahoo" in w]
    assert coverage and "contributes no rows to this answer; coverage from it is missing" in coverage[0]
    assert "stale snapshot" not in " ".join(result.warnings)


def test_nasdaq_row_while_corp_nasdaq_is_down_is_a_cached_snapshot_with_stale_warning():
    fn = DVDFunction(FunctionDeps())
    row = {"id": "d1", "type": "dividend", "symbol": "KO", "company": "Coca-Cola", "date": _day(5),
           "status": "confirmed", "sources": [{"provider": "nasdaq"}],
           "fields": {"amount": 0.51}}
    fn._awareness = Routes({"/calendar/corporate": [row]}, providers=[OK_ZACKS, NASDAQ_DOWN])
    result = _run(fn.execute(symbol="KO", history=False))
    assert result.data["status"] == "ok"
    assert result.metadata["data_mode"] == "cached_snapshot"
    assert result.metadata["live"] is False
    assert any("corp.nasdaq is down" in w and "stale snapshot" in w for w in result.warnings)


def test_empty_answer_with_down_relied_provider_is_still_provider_unavailable():
    fn = ERNFunction(FunctionDeps())
    fn._awareness = Routes({"/calendar/corporate": [], "/watchlist": []}, providers=[YAHOO_DOWN])
    result = _run(fn.execute(days=7))
    assert result.data["status"] == "provider_unavailable"
    assert "corp.yahoo" in result.data["reason"]


def test_calendar_freshness_without_row_families_keeps_the_old_rule():
    resp = AwarenessResponse(data=[], meta={"providers": [NASDAQ_DOWN]}, url="/calendar/corporate")
    fresh = common.calendar_freshness([resp], now=NOW)
    assert fresh.stale is True
    assert any("stale snapshot" in w for w in fresh.warnings)


def test_calendar_freshness_with_row_families_splits_backing_from_coverage():
    resp = AwarenessResponse(data=[], meta={"providers": [NASDAQ_DOWN, OK_ZACKS]}, url="/calendar/corporate")
    fresh = common.calendar_freshness([resp], now=NOW, row_families=frozenset({"zacks"}))
    assert fresh.stale is False
    assert fresh.outage is None
    by_name = {row["provider"]: row for row in fresh.freshness}
    assert by_name["corp.nasdaq"]["backs_rows"] is False
    assert by_name["corp.nasdaq"]["stale"] is True
    assert by_name["corp.zacks"]["stale"] is False
    assert any("corp.nasdaq is down" in w and "contributes no rows" in w for w in fresh.warnings)


# ── DVD Zacks fields ────────────────────────────────────────────────────

def test_dvd_upcoming_rows_carry_zacks_yield_price_market_cap_and_provider():
    fn = DVDFunction(FunctionDeps())
    row = {"id": "d1", "type": "dividend", "symbol": "AAPL", "company": "Apple", "date": _day(4),
           "status": "confirmed", "sources": [{"provider": "zacks", "url": "https://z.example/aapl"}],
           "fields": {"amount": 0.27, "annual_amount": 1.08, "pay_date": _day(8), "yield_pct": 0.41,
                      "price": 262.5, "market_cap_musd": 3900000}}
    fn._awareness = Routes({"/calendar/corporate": [row]}, providers=[OK_ZACKS])
    result = _run(fn.execute(symbol="AAPL", history=False))
    upcoming = result.data["upcoming"][0]
    assert upcoming["yield_pct"] == 0.41
    assert upcoming["price"] == 262.5
    assert upcoming["market_cap_musd"] == 3900000
    assert upcoming["provider"] == "zacks"
    assert upcoming["pay_date"] == _day(8)
    assert result.data["summary"]["yield_pct"] == 0.41
    assert "Zacks" in result.data["methodology"] and "KAP" in result.data["methodology"]
    assert result.data["field_dictionary"]["yield_pct"]


def test_dvd_summary_yield_is_the_next_rows_yield_and_none_when_absent():
    fn = DVDFunction(FunctionDeps())
    first = {"id": "d1", "type": "dividend", "symbol": "AAPL", "date": _day(4), "status": "confirmed",
             "sources": [{"provider": "zacks"}], "fields": {"amount": 0.27}}
    later = {"id": "d2", "type": "dividend", "symbol": "AAPL", "date": _day(90), "status": "confirmed",
             "sources": [{"provider": "zacks"}], "fields": {"amount": 0.27, "yield_pct": 0.5}}
    fn._awareness = Routes({"/calendar/corporate": [later, first]}, providers=[OK_ZACKS])
    result = _run(fn.execute(symbol="AAPL", history=False))
    assert result.data["summary"]["next_ex_date"] == _day(4)
    assert result.data["summary"]["yield_pct"] is None
    assert result.data["upcoming"][0]["yield_pct"] is None


def test_dvd_never_computes_a_yield_or_market_cap_it_was_not_given():
    fn = DVDFunction(FunctionDeps())
    row = {"id": "d1", "type": "dividend", "symbol": "KO", "date": _day(3), "status": "confirmed",
           "sources": [{"provider": "kap_detail"}], "fields": {"amount": 1.2, "pay_date": None}}
    fn._awareness = Routes({"/calendar/corporate": [row]}, providers=[OK_ZACKS])
    upcoming = _run(fn.execute(symbol="KO", history=False)).data["upcoming"][0]
    assert upcoming["yield_pct"] is None
    assert upcoming["price"] is None
    assert upcoming["market_cap_musd"] is None
    assert upcoming["provider"] == "kap_detail"


def test_dvd_unavailable_still_answers_unavailable():
    fn = DVDFunction(FunctionDeps())

    class Down:
        async def get(self, path, params=None):
            raise AwarenessUnavailable("down")

    fn._awareness = Down()
    assert _run(fn.execute(symbol="AAPL", history=False)).data["status"] == "provider_unavailable"


def test_dvd_live_yfinance_history_is_not_staled_by_awareness_yahoo_being_down():
    class _YF:
        async def fetch(self, *args, **kwargs):
            raise AssertionError("not used")

    fn = DVDFunction(FunctionDeps())
    fn._awareness = Routes({"/calendar/corporate": []}, providers=[OK_ZACKS, YAHOO_DOWN])
    import showme.engine.functions.equity.dvd as dvd_mod
    original = dvd_mod._history_rows
    dvd_mod._history_rows = lambda events, symbol: [{"symbol": symbol, "date": _day(-30), "amount": 0.26, "source": "yfinance"}]
    try:
        result = _run(fn.execute(symbol="AAPL"))
    finally:
        dvd_mod._history_rows = original
    assert result.data["status"] == "ok"
    assert result.metadata.get("data_mode") != "cached_snapshot"
    assert any("contributes no rows" in w for w in result.warnings)
