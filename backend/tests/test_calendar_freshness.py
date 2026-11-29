"""Calendar honesty: provider freshness for ERN, IPO, DVD, CACT, EVTS and ECO.

Offline by construction: every test injects a route fake through the ``_awareness`` seam. The
Awareness fake carries ``meta.providers`` (status, last_ok_at, last_error), so the functions see
exactly what the Nasdaq outage looks like. Honesty rules under test:

- a down or degraded provider, or one whose last_ok_at is older than the threshold, is named in
  ``warnings`` with its last_ok_at, and listed in ``data.freshness``;
- rows are never dropped; when they come from a stale provider the result is ``stale`` with
  ``data_mode`` cached_snapshot and ``live`` false;
- an empty answer caused by a down provider is ``provider_unavailable`` with a reason that names
  the outage, never ``ok`` or a plain ``empty``.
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
from showme.engine.functions.calendar.ipo import IPOFunction  # noqa: E402
from showme.engine.functions.equity.cact import CACTFunction  # noqa: E402
from showme.engine.functions.equity.dvd import DVDFunction  # noqa: E402
from showme.engine.functions.macro.eco import ECOFunction  # noqa: E402
from showme.engine.functions.news.evts import EVTSFunction  # noqa: E402

NOW = datetime(2026, 11, 29, 12, 0, tzinfo=UTC)
NASDAQ_DOWN_LAST_OK = "2026-11-09T12:55:17Z"


def _run(coro):
    return asyncio.run(coro)


def _ago(hours: float) -> str:
    return (datetime.now(UTC) - timedelta(hours=hours)).replace(microsecond=0).isoformat()


def _provider(name: str, status: str = "ok", last_ok_at: str | None = None,
              last_error: str | None = None) -> dict[str, Any]:
    return {"provider": name, "status": status, "last_ok_at": last_ok_at, "last_error": last_error}


NASDAQ_DOWN = _provider("corp.nasdaq", "down", NASDAQ_DOWN_LAST_OK,
                        "NasdaqBlocked: api.nasdaq.com refuses this client (403 Access Denied)")
KAP_OK = _provider("corp.kap_expected", "ok", _ago(1))


class Routes:
    """Awareness fake: per-path payloads, one shared provider list for every answer."""

    def __init__(self, table: dict[str, Any] | None = None, *, providers: list[dict[str, Any]] | None = None,
                 down: str | None = None) -> None:
        self.table = table or {}
        self.providers = providers if providers is not None else [KAP_OK]
        self.down = down

    async def get(self, path: str, params: dict[str, Any] | None = None) -> AwarenessResponse:
        if self.down:
            raise AwarenessUnavailable(self.down)
        payload = self.table.get(path, [])
        meta = {"generated_at": "2026-11-29T11:00:00+00:00", "providers": self.providers, "notes": [],
                "filters": dict(params or {})}
        return AwarenessResponse(data=payload, meta=meta, url=path)


def _earning(symbol: str, provider: str = "corp.nasdaq", day: str = "2026-11-30") -> dict[str, Any]:
    return {
        "date": day, "symbol": symbol, "company": f"{symbol} Inc", "time_of_day": "amc",
        "type": "earnings", "status": "scheduled", "fields": {"eps_estimate": 1.2},
        "sources": [{"provider": provider}],
    }


def _ipo(symbol: str) -> dict[str, Any]:
    return {"date": "2026-12-02", "symbol": symbol, "company": symbol, "exchange": "NYSE",
            "status": "upcoming", "fields": {}, "sources": [{"provider": "corp.nasdaq"}]}


# ── shared helper ──────────────────────────────────────────────────────

def _resp(providers: list[dict[str, Any]]) -> AwarenessResponse:
    return AwarenessResponse(data=[], meta={"providers": providers, "notes": []})


def test_down_provider_is_named_with_last_ok_at_and_listed_in_freshness():
    fresh = common.calendar_freshness([_resp([NASDAQ_DOWN, KAP_OK])], now=NOW)
    assert len(fresh.warnings) == 1
    assert "corp.nasdaq" in fresh.warnings[0]
    assert NASDAQ_DOWN_LAST_OK in fresh.warnings[0]
    assert "NasdaqBlocked" in fresh.warnings[0]
    assert fresh.stale is True
    assert fresh.stale_providers == ["corp.nasdaq"]
    by_name = {row["provider"]: row for row in fresh.freshness}
    assert by_name["corp.nasdaq"] == {
        "provider": "corp.nasdaq", "status": "down", "last_ok_at": NASDAQ_DOWN_LAST_OK,
        "age_hours": round((NOW - datetime(2026, 11, 9, 12, 55, 17, tzinfo=UTC)).total_seconds() / 3600, 1),
        "stale": True, "backs_rows": True,
    }
    assert by_name["corp.kap_expected"]["stale"] is False
    assert fresh.outage and "corp.nasdaq" in fresh.outage


def test_degraded_provider_is_stale_and_part_of_outage():
    fresh = common.calendar_freshness(
        [_resp([_provider("econ.nasdaq", "degraded", _ago(2))])], now=NOW,
    )
    assert fresh.stale is True
    assert "econ.nasdaq is degraded" in fresh.warnings[0]
    assert fresh.outage is not None


def test_aged_provider_with_ok_status_warns_but_is_not_an_outage():
    old = (NOW - timedelta(hours=48)).isoformat()
    fresh = common.calendar_freshness([_resp([_provider("corp.nasdaq", "ok", old)])], now=NOW)
    assert fresh.stale is True
    assert old in fresh.warnings[0]
    assert "48.0h old" in fresh.warnings[0]
    assert fresh.outage is None


def test_fresh_provider_produces_no_warning():
    fresh = common.calendar_freshness([_resp([_provider("corp.kap_expected", "ok",
                                                         (NOW - timedelta(hours=2)).isoformat())])], now=NOW)
    assert fresh.warnings == []
    assert fresh.stale is False
    assert fresh.outage is None
    assert fresh.freshness[0]["age_hours"] == 2.0


def test_unknown_last_ok_at_gets_no_invented_age():
    fresh = common.calendar_freshness([_resp([_provider("corp.kap_expected", "ok", None)])], now=NOW)
    assert fresh.warnings == []
    assert fresh.freshness[0]["age_hours"] is None
    assert fresh.freshness[0]["last_ok_at"] is None


def test_threshold_is_configurable_and_defaults_to_36_hours():
    assert common.CALENDAR_STALE_AFTER_HOURS == 36.0
    twenty = (NOW - timedelta(hours=20)).isoformat()
    assert common.calendar_freshness([_resp([_provider("p", "ok", twenty)])], now=NOW).stale is False
    assert common.calendar_freshness([_resp([_provider("p", "ok", twenty)])], now=NOW,
                                     stale_after_hours=12).stale is True


def test_calendar_status_maps_rows_outage_and_empty():
    ok = common.calendar_freshness([_resp([KAP_OK])], now=NOW)
    down = common.calendar_freshness([_resp([NASDAQ_DOWN])], now=NOW)
    assert common.calendar_status(True, down) == ("ok", None)
    assert common.calendar_status(True, ok) == ("ok", None)
    assert common.calendar_status(False, ok) == ("empty", None)
    status, reason = common.calendar_status(False, down)
    assert status == "provider_unavailable"
    assert "corp.nasdaq" in reason


# ── ERN ────────────────────────────────────────────────────────────────

def test_ern_empty_because_nasdaq_down_is_provider_unavailable_naming_the_outage():
    fn = ERNFunction(FunctionDeps())
    fn._awareness = Routes({"/calendar/corporate": []}, providers=[NASDAQ_DOWN, KAP_OK])
    result = _run(fn.execute(days=7))
    assert result.data["status"] == "provider_unavailable"
    assert "corp.nasdaq" in result.data["reason"]
    assert NASDAQ_DOWN_LAST_OK in result.data["reason"]
    assert result.data["rows"] == []
    assert result.metadata["data_mode"] == "provider_unavailable"
    assert result.metadata["live"] is False
    assert result.metadata["stale"] is True
    assert any("corp.nasdaq" in w for w in result.warnings)


def test_ern_stale_rows_are_kept_labelled_and_warned():
    fn = ERNFunction(FunctionDeps())
    fn._awareness = Routes({"/calendar/corporate": [_earning("BOSC", "corp.nasdaq")]},
                           providers=[NASDAQ_DOWN, KAP_OK])
    result = _run(fn.execute(days=365, **{"from": "2026-11-28"}))
    assert result.data["status"] == "ok"
    assert [row["symbol"] for row in result.data["rows"]] == ["BOSC"]
    assert result.metadata["data_mode"] == "cached_snapshot"
    assert result.metadata["live"] is False
    assert result.metadata["stale"] is True
    assert result.data["freshness"][0]["provider"] == "corp.nasdaq"
    assert any("corp.nasdaq" in w and NASDAQ_DOWN_LAST_OK in w for w in result.warnings)


def test_ern_fresh_providers_keep_live_flags_and_no_freshness_warning():
    fn = ERNFunction(FunctionDeps())
    fn._awareness = Routes({"/calendar/corporate": [_earning("AAPL", "corp.kap_expected")]},
                           providers=[KAP_OK])
    result = _run(fn.execute(days=7))
    assert result.data["status"] == "ok"
    assert result.metadata["stale"] is False
    assert result.metadata["data_mode"] == "live_official"
    assert result.warnings == []


def test_ern_unrelated_provider_outage_keeps_data_mode_live():
    # ERN relies on the earnings providers only; an SEC filings or KAP outage is not one of them.
    fn = ERNFunction(FunctionDeps())
    fn._awareness = Routes({"/calendar/corporate": [_earning("AAPL", "corp.zacks")]},
                           providers=[_provider("corp.zacks", "ok", _ago(1)),
                                      _provider("corp.sec_filings", "down", NASDAQ_DOWN_LAST_OK, "SEC 503"),
                                      _provider("corp.kap", "down", NASDAQ_DOWN_LAST_OK, "KAP 503")])
    result = _run(fn.execute(days=7))
    assert result.data["status"] == "ok"
    assert result.metadata["data_mode"] == "live_official"
    assert result.metadata["live"] is True
    assert result.metadata["stale"] is False
    assert not any("corp.sec_filings" in w or "corp.kap" in w for w in result.warnings)


# ── IPO ────────────────────────────────────────────────────────────────

def test_ipo_empty_with_nasdaq_down_is_provider_unavailable():
    fn = IPOFunction(FunctionDeps())
    fn._awareness = Routes({"/calendar/corporate": []}, providers=[NASDAQ_DOWN])
    result = _run(fn.execute())
    assert result.data["status"] == "provider_unavailable"
    assert "corp.nasdaq" in result.data["reason"]
    assert result.data["freshness"][0]["stale"] is True


def test_ipo_stale_rows_stay_in_their_section_with_a_warning():
    fn = IPOFunction(FunctionDeps())
    fn._awareness = Routes({"/calendar/corporate": [_ipo("NEWCO")]}, providers=[NASDAQ_DOWN])
    result = _run(fn.execute())
    assert result.data["status"] == "ok"
    assert [row["symbol"] for row in result.data["sections"]["upcoming"]] == ["NEWCO"]
    assert result.metadata["data_mode"] == "cached_snapshot"
    assert result.metadata["stale"] is True


# ── DVD ────────────────────────────────────────────────────────────────

def test_dvd_empty_with_nasdaq_down_is_provider_unavailable_not_empty():
    fn = DVDFunction(FunctionDeps())
    fn._awareness = Routes({"/calendar/corporate": []}, providers=[NASDAQ_DOWN])
    result = _run(fn.execute(symbol="AAPL", history="false"))
    assert result.data["status"] == "provider_unavailable"
    assert "corp.nasdaq" in result.data["reason"]
    assert result.metadata["data_mode"] == "provider_unavailable"


def test_dvd_upcoming_from_stale_provider_is_labelled_cached_snapshot():
    fn = DVDFunction(FunctionDeps())
    row = {"date": "2026-11-30", "symbol": "CSX", "status": "confirmed", "fields": {"amount": 0.1},
           "sources": [{"provider": "corp.nasdaq"}]}
    fn._awareness = Routes({"/calendar/corporate": [row]}, providers=[NASDAQ_DOWN])
    result = _run(fn.execute(symbol="CSX", history="false"))
    assert result.data["status"] == "ok"
    assert result.data["upcoming"][0]["symbol"] == "CSX"
    assert result.metadata["data_mode"] == "cached_snapshot"
    assert result.metadata["stale"] is True
    assert any("corp.nasdaq" in w for w in result.warnings)


# ── CACT ───────────────────────────────────────────────────────────────

def test_cact_empty_with_nasdaq_down_is_provider_unavailable():
    fn = CACTFunction(FunctionDeps())
    fn._awareness = Routes({"/calendar/corporate": [], "/filings": []}, providers=[NASDAQ_DOWN])
    result = _run(fn.execute(symbol="KO"))
    assert result.data["status"] == "provider_unavailable"
    assert "corp.nasdaq" in result.data["reason"]
    assert result.metadata["live"] is False


def test_cact_filings_still_answer_when_calendar_is_down_without_claiming_ok_for_calendar():
    fn = CACTFunction(FunctionDeps())
    filing_day = (datetime.now(UTC) - timedelta(days=5)).date().isoformat()
    filing = {"date": filing_day, "fields": {"form": "8-K", "accession": "A1", "url": "u",
                                               "items": [{"code": "5.02", "label": "Officer"}]},
              "sources": [{"provider": "sec.edgar"}]}
    fn._awareness = Routes({"/calendar/corporate": [], "/filings": [filing]}, providers=[NASDAQ_DOWN])
    result = _run(fn.execute(symbol="KO"))
    assert result.data["status"] == "ok"
    # corp.nasdaq backs none of the filing rows: a coverage warning, not a stale snapshot.
    assert result.metadata["stale"] is False
    assert result.metadata["data_mode"] == "live_official"
    assert any("corp.nasdaq" in w and "contributes no rows" in w for w in result.warnings)


# ── EVTS ───────────────────────────────────────────────────────────────

def test_evts_empty_with_nasdaq_down_is_provider_unavailable():
    fn = EVTSFunction(FunctionDeps())
    fn._awareness = Routes({"/calendar/corporate": []}, providers=[NASDAQ_DOWN])
    result = _run(fn.execute(symbol="AAPL", types="earnings,dividend"))
    assert result.data["status"] == "provider_unavailable"
    assert "corp.nasdaq" in result.data["reason"]
    assert result.data["freshness"][0]["provider"] == "corp.nasdaq"


def test_evts_stale_rows_are_kept_and_labelled():
    fn = EVTSFunction(FunctionDeps())
    upcoming_day = (datetime.now(UTC) + timedelta(days=5)).date().isoformat()
    row = {"date": upcoming_day, "type": "earnings", "symbol": "AAPL", "status": "scheduled",
           "fields": {}, "sources": [{"provider": "corp.nasdaq"}]}
    fn._awareness = Routes({"/calendar/corporate": [row]}, providers=[NASDAQ_DOWN])
    result = _run(fn.execute(symbol="AAPL", types="earnings"))
    assert result.data["status"] == "ok"
    assert len(result.data["upcoming"]) == 1
    assert result.metadata["data_mode"] == "cached_snapshot"
    assert result.metadata["stale"] is True


# ── ECO ────────────────────────────────────────────────────────────────

def test_eco_aged_provider_keeps_rows_and_flags_cached_snapshot():
    fn = ECOFunction(FunctionDeps())
    aged = _provider("econ.nasdaq", "ok", _ago(60))
    event = {"id": "e1", "country": "US", "title": "CPI MoM", "scheduled_at": "2026-12-01T13:30:00Z",
             "importance": 3, "status": "scheduled", "sources": []}
    fn._awareness = Routes({"/calendar/economic": [event], "/calendar/holidays": []}, providers=[aged])
    result = _run(fn.execute(country="US", days=7))
    assert result.data["status"] == "ok"
    assert len(result.data["rows"]) == 1
    assert result.metadata["stale"] is True
    assert result.metadata["data_mode"] == "cached_snapshot"
    assert result.metadata["live"] is False
    assert any("econ.nasdaq" in w and "60.0h old" in w for w in result.warnings)


def test_eco_empty_with_econ_provider_down_is_provider_unavailable():
    fn = ECOFunction(FunctionDeps())
    down = _provider("econ.nasdaq", "down", NASDAQ_DOWN_LAST_OK, "NasdaqBlocked")
    fn._awareness = Routes({"/calendar/economic": [], "/calendar/holidays": []}, providers=[down])
    result = _run(fn.execute(country="US", days=7))
    assert result.data["status"] == "provider_unavailable"
    assert "econ.nasdaq" in result.data["reason"]
    assert result.metadata["data_mode"] == "provider_unavailable"


def test_eco_fresh_empty_window_stays_empty_not_provider_unavailable():
    fn = ECOFunction(FunctionDeps())
    fn._awareness = Routes({"/calendar/economic": [], "/calendar/holidays": []}, providers=[KAP_OK])
    result = _run(fn.execute(country="TR", days=3))
    assert result.data["status"] == "empty"
    assert result.data["freshness"][0]["stale"] is False


def test_a_nasdaq_outage_is_not_reported_against_a_borsa_istanbul_symbol():
    fn = CACTFunction(FunctionDeps())
    fn._awareness = Routes({"/calendar/corporate": [], "/filings": []},
                           providers=[NASDAQ_DOWN, _provider("corp.kap", "ok", _ago(1))])
    result = _run(fn.execute(symbol="THYAO.IS"))
    assert not any("corp.nasdaq" in w for w in result.warnings), result.warnings
    assert result.data["status"] != "provider_unavailable"


def test_relied_providers_follow_the_market_of_the_symbol():
    assert common.relied_calendar_providers("THYAO.IS") == frozenset({"corp.kap", "corp.kap_expected"})
    assert "corp.nasdaq" in common.relied_calendar_providers("AAPL")
    assert common.relied_calendar_providers("") is None


def test_relied_providers_per_type_for_us_symbols():
    assert common.relied_calendar_providers("AAPL", ["earnings"]) == frozenset({
        "corp.zacks", "corp.yahoo", "corp.sec_earnings", "corp.reconcile", "corp.nasdaq",
        "corp.alphavantage", "corp.finnhub",
    })
    assert common.relied_calendar_providers("AAPL", ("dividend",)) == frozenset(
        {"corp.zacks_actions", "corp.nasdaq", "corp.yahoo"})
    assert common.relied_calendar_providers("AAPL", ("split",)) == frozenset({"corp.zacks_actions", "corp.nasdaq"})
    assert common.relied_calendar_providers("AAPL", ("ipo",)) == frozenset({"corp.sec_ipo", "corp.nasdaq"})
    assert common.relied_calendar_providers("AAPL", ("filing",)) == frozenset({"corp.sec_filings", "corp.sec_submissions"})
    # A dividend answer does not depend on the SEC filing pipelines or on KAP.
    dividend = common.relied_calendar_providers("AAPL", ("dividend",))
    assert "corp.sec_filings" not in dividend and "corp.kap" not in dividend


def test_relied_providers_per_type_for_is_symbols():
    assert common.relied_calendar_providers("THYAO.IS", ["earnings"]) == frozenset({"corp.kap_expected"})
    assert common.relied_calendar_providers("THYAO.IS", ["dividend"]) == frozenset({"corp.kap"})
    assert common.relied_calendar_providers("THYAO.IS", ["split"]) == frozenset({"corp.kap"})
    assert common.relied_calendar_providers("THYAO.IS", ["filing"]) == frozenset({"corp.kap"})
    # A Nasdaq or SEC outage is never reported against a KAP symbol.
    assert "corp.nasdaq" not in common.relied_calendar_providers("THYAO.IS", ["dividend", "split"])
    assert "corp.sec_ipo" not in common.relied_calendar_providers("THYAO.IS", ["ipo"])


def test_relied_providers_none_types_is_the_union_of_the_market():
    us = common.relied_calendar_providers("AAPL")
    us_union = common.relied_calendar_providers("AAPL", ["earnings", "dividend", "split", "ipo", "filing"])
    assert us == us_union
    assert {"corp.zacks", "corp.yahoo", "corp.sec_ipo", "corp.sec_filings", "corp.kap"} & us == {
        "corp.zacks", "corp.yahoo", "corp.sec_ipo", "corp.sec_filings"}
    assert "corp.kap" not in us
    kap = common.relied_calendar_providers("THYAO.IS")
    assert kap == frozenset({"corp.kap", "corp.kap_expected"})
    assert common.relied_calendar_providers("", ["dividend"]) is None


def test_relied_providers_ignore_types_the_market_does_not_carry():
    assert common.relied_calendar_providers("THYAO.IS", ["ipo"]) == frozenset()
    assert common.relied_calendar_providers("AAPL", ["unknown"]) == frozenset()


def test_awareness_client_source_compiles_without_syntax_warning():
    # Compiling (not reloading) keeps the awareness exception classes the rest of the suite holds.
    import warnings

    import showme.engine.data_sources.awareness.client as client_mod

    source = Path(client_mod.__file__).read_text(encoding="utf-8")
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        compile(source, client_mod.__file__, "exec")
    syntax = [w for w in caught if issubclass(w.category, SyntaxWarning)]
    assert syntax == [], [str(w.message) for w in syntax]


# ── data_mode is scoped to the providers the call relies on ──────────────

def test_dvd_unrelated_provider_outage_keeps_data_mode_live():
    # DVD asks for dividend only; a SEC earnings outage is not one of its providers.
    fn = DVDFunction(FunctionDeps())
    row = {"date": "2026-11-30", "symbol": "AAPL", "status": "confirmed", "fields": {"amount": 0.25},
           "sources": [{"provider": "corp.nasdaq"}]}
    sec_down = _provider("corp.sec_earnings", "down", NASDAQ_DOWN_LAST_OK, "SEC 503")
    fn._awareness = Routes({"/calendar/corporate": [row]}, providers=[sec_down, _provider("corp.nasdaq", "ok", _ago(1))])
    result = _run(fn.execute(symbol="AAPL", history="false"))
    assert result.data["status"] == "ok"
    assert result.metadata["data_mode"] == "live_official"
    assert result.metadata["live"] is True
    assert result.metadata["stale"] is False
    assert not any("corp.sec_earnings" in w for w in result.warnings)


def test_evts_unrelated_provider_outage_keeps_data_mode_live():
    # EVTS asked for dividend only; Zacks (earnings) being down is not relied on here.
    fn = EVTSFunction(FunctionDeps())
    upcoming_day = (datetime.now(UTC) + timedelta(days=5)).date().isoformat()
    row = {"date": upcoming_day, "type": "dividend", "symbol": "AAPL", "status": "confirmed",
           "fields": {}, "sources": [{"provider": "corp.nasdaq"}]}
    zacks_down = _provider("corp.zacks", "down", NASDAQ_DOWN_LAST_OK, "Zacks 500")
    fn._awareness = Routes({"/calendar/corporate": [row]}, providers=[zacks_down, _provider("corp.nasdaq", "ok", _ago(1))])
    result = _run(fn.execute(symbol="AAPL", types="dividend"))
    assert result.data["status"] == "ok"
    assert result.metadata["data_mode"] == "live_official"
    assert result.metadata["stale"] is False


def test_cact_unrelated_provider_outage_keeps_data_mode_live():
    # CACT asks for dividend, split and filing; a Zacks earnings outage is not one of its providers.
    fn = CACTFunction(FunctionDeps())
    zacks_down = _provider("corp.zacks", "down", NASDAQ_DOWN_LAST_OK, "Zacks 500")
    fn._awareness = Routes({"/calendar/corporate": [], "/filings": []}, providers=[zacks_down])
    result = _run(fn.execute(symbol="KO"))
    assert result.metadata["stale"] is False
    assert result.metadata["data_mode"] == "live_official"
    assert result.metadata["live"] is True
    assert not any("corp.zacks" in w for w in result.warnings)
