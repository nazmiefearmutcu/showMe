"""Awareness v2 calendar contract for ERN, IPO, ECO, MEET and EE.

Offline by construction: Awareness is a route fake injected through the ``_awareness`` seam. The rows
come from ``tests/fixtures/awareness_v2/real_samples.json``, copied verbatim from the live v2 payloads
(GET only). Where the samples carry no case (a date conflict, a market-implied read, an upcoming EE row),
the fake row is built from the field names in the v2 schema notes and is marked as such in the test.

Rules under test: v2 earnings fields pass through unchanged; an unconfirmed or conflicting date is
labelled, never shown as confirmed; IPO defaults include_listed to false and says so; an unavailable
economic actual is labelled, never left as a blank that reads as scheduled; market_implied keeps its
provider, url and as_of; EE reads the real earnings-history fields and keeps its 404 fallback.
"""

from __future__ import annotations

import asyncio
import copy
import json
import sys
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

from showme.engine.core.base_function import FunctionDeps  # noqa: E402
from showme.engine.core.instrument import AssetClass, Instrument  # noqa: E402
from showme.engine.data_sources.awareness import AwarenessResponse, AwarenessUnavailable  # noqa: E402
from showme.engine.functions.calendar import ern as ern_mod  # noqa: E402
from showme.engine.functions.calendar import ipo as ipo_mod  # noqa: E402
from showme.engine.functions.comm import meet as meet_mod  # noqa: E402
from showme.engine.functions.equity.ee import EEFunction  # noqa: E402
from showme.engine.functions.macro import eco as eco_mod  # noqa: E402

_FIXTURE = Path(__file__).resolve().parent / "fixtures" / "awareness_v2" / "real_samples.json"
SAMPLES: dict[str, Any] = json.loads(_FIXTURE.read_text(encoding="utf-8"))
PROVIDERS = [{"provider": "test.fixture", "status": "ok", "last_ok_at": None, "last_error": None}]
AAPL = Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY)
HIST = "/earnings/history/AAPL"


def _run(coro):
    return asyncio.run(coro)


def _today() -> date:
    return datetime.now(UTC).date()


def _day(offset: int) -> str:
    return (_today() + timedelta(days=offset)).isoformat()


def _corp(symbol: str) -> dict[str, Any]:
    """A real corporate row by symbol (AAPL reported, ADEA unconfirmed)."""
    return copy.deepcopy(next(r for r in SAMPLES["corp_rows"] if r["symbol"] == symbol))


def _econ(status: str, *, is_past: bool | None = None) -> dict[str, Any]:
    row = next(r for r in SAMPLES["econ_rows"] if r["status"] == status and (is_past is None or r.get("is_past") is is_past))
    return copy.deepcopy(row)


class Routes:
    """Awareness fake keyed by endpoint path (without /v1/markets). Records every call."""

    def __init__(self, table: dict[str, Any] | None = None, *, down: str | None = None,
                 providers: list[dict[str, Any]] | None = None) -> None:
        self.table = table or {}
        self.down = down
        self.providers = providers or PROVIDERS
        self.calls: list[tuple[str, dict[str, Any]]] = []

    async def get(self, path: str, params: dict[str, Any] | None = None) -> AwarenessResponse:
        self.calls.append((path, dict(params or {})))
        if self.down:
            raise AwarenessUnavailable(self.down)
        payload = self.table.get(path, [])
        if isinstance(payload, Exception):
            raise payload
        meta = {"generated_at": "2026-11-28T23:50:00+00:00", "providers": self.providers, "notes": [],
                "filters": dict(params or {})}
        return AwarenessResponse(data=payload, meta=meta, url=path)

    def params_for(self, path: str) -> list[dict[str, Any]]:
        return [params for called, params in self.calls if called == path]

    def paths(self) -> list[str]:
        return [called for called, _ in self.calls]


# ── ERN ─────────────────────────────────────────────────────────────────

def _ern(rows: list[dict[str, Any]]) -> Any:
    fn = ern_mod.ERNFunction(FunctionDeps())
    fn._awareness = Routes({"/calendar/corporate": rows, "/watchlist": []})
    return fn


def test_ern_passes_real_v2_earnings_fields_through():
    row = _corp("AAPL")
    out = _run_ern([row]).data["rows"][0]
    fields = row["fields"]
    assert out["status"] == "reported"
    assert out["eps_actual"] == fields["eps_actual"] == 2.11
    assert out["eps_estimate"] == 1.98
    assert out["sec_url"] == fields["sec_url"]
    assert out["reported_at"] == fields["reported_at"]
    assert out["date_sources"] == {"sec": "2026-11-02"}
    assert out["field_sources"] == fields["field_sources"]
    # Fields the sample does not state stay null, never invented.
    assert out["eps_surprise_pct"] is None
    assert out["revenue_actual"] is None
    assert out["date_status"] == "reported"
    assert out["date_kind"] == "report_date"


def test_ern_reads_zacks_market_cap_in_millions_and_filters_on_it():
    # Awareness v2 (Zacks) states the cap as market_cap_musd (millions of USD); ERN's floor is in USD.
    big = _corp("AAPL")
    big["fields"].pop("market_cap", None)
    big["fields"]["market_cap_musd"] = 262163.0
    small = copy.deepcopy(big)
    small["symbol"], small["id"] = "SMALL", "small-1"
    small["fields"]["market_cap_musd"] = 900.0
    fn = _ern([big, small])
    rows = _run(fn.execute(days=3)).data["rows"]
    assert {r["symbol"]: r["market_cap"] for r in rows} == {"AAPL": 262163.0 * 1_000_000, "SMALL": 900.0 * 1_000_000}
    floored = _run(_ern([big, small]).execute(days=3, min_market_cap=10_000_000_000)).data["rows"]
    assert [r["symbol"] for r in floored] == ["AAPL"]


def _run_ern(rows: list[dict[str, Any]]) -> Any:
    return _run(_ern(rows).execute(days=3))


def test_ern_unconfirmed_row_is_labelled_not_confirmed():
    row = _corp("ADEA")
    assert row["status"] == "unconfirmed"
    out = _run_ern([row]).data["rows"][0]
    assert out["status"] == "unconfirmed"
    assert out["date_status"] == "unconfirmed"
    assert out["date_confirmed"] is None  # the sample does not state it; it is not claimed as true


def test_ern_date_conflict_is_labelled_and_warned():
    row = _corp("AAPL")
    row["status"] = "scheduled"
    row["fields"]["date_conflict"] = {"sec": "2026-11-02", "nasdaq": "2026-11-03"}
    row["fields"]["date_sources"] = {"sec": "2026-11-02", "nasdaq": "2026-11-03"}
    result = _run_ern([row])
    out = result.data["rows"][0]
    assert out["date_status"] == "conflict"
    assert out["date_conflict"] == {"sec": "2026-11-02", "nasdaq": "2026-11-03"}
    assert any("conflicting provider dates" in w for w in result.warnings)


def test_ern_stale_row_is_flagged_and_warned():
    row = _corp("ADEA")
    row["fields"]["stale"] = True
    result = _run_ern([row])
    assert result.data["rows"][0]["stale"] is True
    assert any("stale provider data" in w for w in result.warnings)


def test_ern_kap_deadline_row_keeps_deadline_kind():
    row = _corp("ADEA")
    row["symbol"] = "THYAO.IS"
    row["fields"]["source_kind"] = "kap_expected_report"
    out = _run_ern([row]).data["rows"][0]
    assert out["date_kind"] == "deadline"
    assert out["date_status"] == "deadline"


def test_ern_methodology_explains_date_status():
    text = _run_ern([_corp("AAPL")]).data["methodology"]
    assert "date_status" in text and "never shown as confirmed" in text


# ── IPO ─────────────────────────────────────────────────────────────────

def _ipo_routes(**kwargs: Any) -> Routes:
    listed = {"id": "s1", "type": "ipo", "symbol": "LIST", "company": "Listed Co", "exchange": None,
              "date": _day(-4), "time_of_day": None, "status": "filed", "fields": {"form": "S-1"}, "sources": []}
    return Routes({"/calendar/corporate": [listed]}, **kwargs)


def test_ipo_include_listed_defaults_to_false_and_is_sent_to_awareness():
    fn = ipo_mod.IPOFunction(FunctionDeps())
    fn._awareness = _ipo_routes()
    result = _run(fn.execute())
    for params in fn._awareness.params_for("/calendar/corporate"):
        assert params["include_listed"] == "false"
    assert result.data["filters"]["include_listed"] is False
    assert "include_listed defaults to false" in result.data["methodology"]


def test_ipo_include_listed_true_is_passed_through():
    fn = ipo_mod.IPOFunction(FunctionDeps())
    fn._awareness = _ipo_routes()
    result = _run(fn.execute(include_listed="true"))
    assert {p["include_listed"] for p in fn._awareness.params_for("/calendar/corporate")} == {"true"}
    assert result.data["filters"]["include_listed"] is True


# ── ECO ─────────────────────────────────────────────────────────────────

def _eco_routes(rows: list[dict[str, Any]], holidays: list[dict[str, Any]] | None = None) -> Routes:
    return Routes({"/calendar/economic": rows, "/calendar/holidays": holidays or []})


def test_eco_unavailable_actual_is_labelled_not_blank_or_scheduled():
    unavailable = _econ("actual_unavailable")
    unavailable["scheduled_at"] = _day(0) + "T15:00:00Z"
    released = _econ("released")
    released["scheduled_at"] = _day(0) + "T13:30:00Z"
    fn = eco_mod.ECOFunction(FunctionDeps())
    fn._awareness = _eco_routes([unavailable, released])
    result = _run(fn.execute(country="US", days=3))
    by_title = {row["event"]: row for row in result.data["rows"]}
    assert unavailable["title"] in by_title
    row = by_title[unavailable["title"]]
    assert row["status"] == "actual_unavailable"
    assert row["actual_state"] == "unavailable"
    assert "Actual unavailable" in row["actual_note"]
    assert row["actual"] is None
    assert row["is_past"] is True
    assert by_title[released["title"]]["actual_state"] == "released"
    assert by_title[released["title"]]["actual_note"] is None
    assert result.data["rows"] and any("unavailable actual" in w for w in result.warnings)


def test_eco_past_scheduled_row_without_actual_is_not_called_scheduled():
    past = _econ("scheduled", is_past=True)
    past["scheduled_at"] = _day(-1) + "T13:25:00Z"
    fn = eco_mod.ECOFunction(FunctionDeps())
    fn._awareness = _eco_routes([past])
    row = _run(fn.execute(country="US", days=3)).data["rows"][0]
    assert row["actual_state"] == "past_no_actual"
    assert row["is_past"] is True


def test_eco_market_implied_keeps_provider_url_and_as_of():
    # Built from the v2 schema notes: the real sample carries no market_implied row yet.
    row = _econ("scheduled", is_past=False)
    row["scheduled_at"] = _day(1) + "T13:30:00Z"
    row["market_implied"] = {"provider": "kalshi", "series": "KXCPI", "event_ticker": "KXCPI-26NOV",
                             "median": 0.31, "expected": 0.30, "unit": "%", "close_time": _day(1) + "T13:30:00Z",
                             "url": "https://kalshi.com/markets/kxcpi", "as_of": "2026-11-28T23:40:00+00:00",
                             "extra_internal": "dropped"}
    row["surprise_z"] = 1.4
    row["consensus_source"] = "mql5"
    fn = eco_mod.ECOFunction(FunctionDeps())
    fn._awareness = _eco_routes([row])
    result = _run(fn.execute(country="US", days=3))
    out = result.data["rows"][0]
    assert out["market_implied"]["provider"] == "kalshi"
    assert out["market_implied"]["url"] == "https://kalshi.com/markets/kxcpi"
    assert out["market_implied"]["as_of"] == "2026-11-28T23:40:00+00:00"
    assert "extra_internal" not in out["market_implied"]
    assert out["surprise_z"] == 1.4
    assert out["consensus_source"] == "mql5"
    assert result.data["market_implied_providers"] == ["kalshi"]


def test_eco_real_rows_without_market_implied_carry_none():
    rows = [_econ("released"), _econ("actual_unavailable")]
    fn = eco_mod.ECOFunction(FunctionDeps())
    fn._awareness = _eco_routes(rows)
    result = _run(fn.execute(country="US", days=30))
    assert all(row["market_implied"] is None for row in result.data["rows"])
    assert result.data["market_implied_providers"] == []


def test_eco_holiday_leg_still_reads_calendar_holidays_and_economic_query_is_not_widened():
    holiday = {"date": _day(1), "country": "TR", "exchange": None, "name": "Republic Day",
               "local_name": None, "kind": "public", "early_close_time": None, "source": {"provider": "nager"}}
    fn = eco_mod.ECOFunction(FunctionDeps())
    fn._awareness = _eco_routes([_econ("released")], holidays=[holiday])
    result = _run(fn.execute(country="TR", days=7))
    assert result.data["holidays"][0]["name"] == "Republic Day"
    assert result.data["holidays_status"] == "ok"
    economic_query = fn._awareness.params_for("/calendar/economic")[0]
    assert "categories" not in economic_query  # holidays stay excluded from the economic leg by default
    assert fn._awareness.params_for("/calendar/holidays")


def test_eco_methodology_names_holiday_default_and_market_implied():
    fn = eco_mod.ECOFunction(FunctionDeps())
    fn._awareness = _eco_routes([_econ("released")])
    text = _run(fn.execute(country="US", days=3)).data["methodology"]
    assert "excludes holidays" in text and "market_implied" in text


# ── MEET ────────────────────────────────────────────────────────────────

def test_meet_economic_v2_labels_reach_the_economic_rows():
    unavailable = _econ("actual_unavailable")
    unavailable["scheduled_at"] = (datetime.now(UTC) - timedelta(hours=2)).isoformat()
    fn = meet_mod.MEETFunction(FunctionDeps())
    fn._awareness = Routes({"/calendar/economic": [unavailable], "/calendar/holidays": [], "/news": []})
    result = _run(fn.execute(limit=50))
    economic = [row for row in result.data["rows"] if row.get("kind") == "economic"]
    assert economic, "the unavailable release should be in the MEET economic rows"
    details = economic[0]["details"]
    assert details["actual_state"] == "unavailable"
    assert "Actual unavailable" in details["actual_note"]
    assert details["status"] == "actual_unavailable"
    assert details["is_past"] is True
    assert details.get("actual") in (None, "")


# ── EE ──────────────────────────────────────────────────────────────────

def _ee(table: dict[str, Any], **kw: Any) -> tuple[EEFunction, Routes]:
    fn = EEFunction(FunctionDeps())
    routes = Routes(table, **kw)
    fn._awareness = routes
    return fn, routes


def test_ee_reads_the_real_earnings_history_fields():
    fn, _ = _ee({HIST: SAMPLES["hist_rows"], "/calendar/corporate": []})
    result = _run(fn.execute(AAPL, history=8))
    assert result.data["earnings_history_endpoint"] == "answered"
    assert result.data["history_source"] == "awareness:earnings_history"
    first = result.data["rows"][0]
    real = SAMPLES["hist_rows"][0]
    assert first["date"] == real["date"]
    assert first["status"] == "reported"
    assert first["actual"] == real["eps_actual"] == 2.11
    assert first["estimate"] == real["eps_estimate"] == 1.98
    assert first["surprisePercent"] == real["eps_surprise_pct"] == 6.57
    assert first["reported_at"] == real["reported_at"]
    assert first["sec_url"] == real["sec_url"]
    assert first["sources"] == ["sec", "nasdaq"]
    assert first["date_status"] == "reported"
    assert first["eps_actual_derived"] is True
    # Awareness derived this actual from the filing, so EE labels it as such.
    assert first["value_sources"]["eps_actual"] == "awareness_derived_from_filing"
    # The row without an estimate stays without one, no value is invented.
    second = result.data["rows"][1]
    assert second["estimate"] is None and second["surprisePercent"] is None
    assert second["revenue_actual"] is None


def test_ee_404_fallback_to_filing_index_still_works():
    fn, routes = _ee({"/filings": [], "/calendar/corporate": []}, )
    fn._awareness.table[HIST] = AwarenessUnavailable(
        "awareness answered HTTP 404 for /v1/markets/earnings/history/AAPL: Not Found", status_code=404)
    result = _run(fn.execute(AAPL, history=8))
    assert result.data["earnings_history_endpoint"] == "not_deployed"
    assert result.data["history_source"] == "awareness:filings"
    assert any("not deployed" in w for w in result.warnings)
    assert "/filings" in routes.paths()


def test_ee_unconfirmed_next_report_is_labelled():
    upcoming = _corp("ADEA")
    upcoming["symbol"] = "AAPL"
    upcoming["date"] = _day(10)
    fn, _ = _ee({HIST: [], "/calendar/corporate": [upcoming]})
    result = _run(fn.execute(AAPL, history=4))
    nxt = result.data["next_report"]
    assert nxt["date"] == _day(10)
    assert nxt["status"] == "unconfirmed"
    assert nxt["date_status"] == "unconfirmed"


def test_ee_conflicting_next_report_is_labelled_and_keeps_sources():
    upcoming = _corp("AAPL")
    upcoming["date"] = _day(10)
    upcoming["status"] = "scheduled"
    upcoming["fields"].pop("eps_actual", None)
    upcoming["fields"]["date_conflict"] = {"sec": _day(10), "nasdaq": _day(12)}
    upcoming["fields"]["date_sources"] = {"sec": _day(10), "nasdaq": _day(12)}
    fn, _ = _ee({HIST: [], "/calendar/corporate": [upcoming]})
    nxt = _run(fn.execute(AAPL, history=4)).data["next_report"]
    assert nxt["date_status"] == "conflict"
    assert nxt["date_sources"] == {"sec": _day(10), "nasdaq": _day(12)}
    assert nxt["date_conflict"] == {"sec": _day(10), "nasdaq": _day(12)}


def test_ee_history_unavailable_is_partial_not_silent():
    fn, _ = _ee({HIST: AwarenessUnavailable("awareness down for history", status_code=503),
                 "/calendar/corporate": []})
    result = _run(fn.execute(AAPL, history=4))
    assert result.data["earnings_history_endpoint"] == "error"
    assert any("earnings history" in w for w in result.warnings)


def test_economic_duplicate_with_released_actual_makes_merged_state_released():
    """Same-snapshot duplicates: a released Actual on the second row must not leave the first row's
    past_no_actual state (and its note) on the merged row."""
    from showme.engine.services import world_events as we

    when = f"{_day(-1)}T12:30:00Z"
    base = {"event": "CPI m/m", "date": when, "country": "US", "importance": "high", "is_past": True}
    first = {**base, "actual": None, "status": "scheduled", "actual_state": "past_no_actual",
             "actual_note": "no actual has been published yet"}
    second = {**base, "actual": "2.1", "status": "released", "actual_state": "released", "actual_note": None}
    rows, dropped = we.economic_rows([first, second], now=datetime.now(UTC))
    assert dropped == 0
    assert len(rows) == 1
    details = rows[0]["details"]
    assert details["actual"] == "2.1"
    assert details["revised"] is True
    assert details["actual_state"] == "released"
    assert details["actual_note"] is None
    assert details["status"] == "released"  # not the first row's stale "scheduled"


def test_eco_marks_frozen_source_rows_and_counts_them():
    from showme.engine.functions.macro import eco as eco_mod
    from showme.engine.services import world_events as we

    row = {"id": "f1", "country": "US", "currency": "USD", "title": "Durable Goods", "category": "growth",
           "scheduled_at": f"{_day(3)}T13:30:00Z", "importance": 2, "status": "scheduled", "stale": True,
           "sources": [{"provider": "nasdaq"}]}
    mapped = eco_mod._econ_row(row)
    assert mapped["stale"] is True and "frozen source" in mapped["stale_note"]
    assert eco_mod._econ_row({**row, "stale": False})["stale_note"] is None
    assert "stale" in we._ECON_V2_DETAIL_KEYS

