"""EE reads Awareness first (earnings history, filing fallback, corporate calendar).

Offline by construction: Awareness is a route fake injected through the ``_awareness`` seam, and the
Finnhub and yfinance supplements are fakes. Honesty rules under test (from the EE#1-EE#5 history):
reported rows lead and future rows never count as reported; a missing EPS is never invented; a
provider error stays visible; a source is listed only once it contributed a value; an unanswered
Awareness is ``provider_unavailable``; an answered call with no rows is ``empty``.
"""

from __future__ import annotations

import asyncio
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
from showme.engine.functions.calendar._common import parse_day  # noqa: E402
from showme.engine.functions.equity.ee import EEFunction  # noqa: E402

AAPL = Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY)
THY = Instrument(symbol="THYAO.IS", asset_class=AssetClass.EQUITY)
OK_PROVIDERS = [{"provider": "test.fixture", "status": "ok", "last_ok_at": None, "last_error": None}]
HIST = "/earnings/history/AAPL"
NOT_DEPLOYED = AwarenessUnavailable("awareness answered HTTP 404 for /v1/markets/earnings/history/AAPL: Not Found", status_code=404)


def _run(coro):
    return asyncio.run(coro)


def _today() -> date:
    return datetime.now(UTC).date()


def _future(days: int) -> str:
    return (_today() + timedelta(days=days)).isoformat()


def _past(days: int) -> str:
    return (_today() - timedelta(days=days)).isoformat()


class Routes:
    """Awareness fake keyed by endpoint path (without ``/v1/markets``). Exceptions are raised."""

    def __init__(self, table: dict[str, Any] | None = None, *, down: str | None = None) -> None:
        self.table = table or {}
        self.down = down
        self.calls: list[tuple[str, dict[str, Any]]] = []

    async def get(self, path: str, params: dict[str, Any] | None = None) -> AwarenessResponse:
        self.calls.append((path, dict(params or {})))
        if self.down:
            raise AwarenessUnavailable(self.down)
        payload = self.table.get(path, [])
        if isinstance(payload, Exception):
            raise payload
        meta = {"generated_at": "2026-11-08T00:00:00+00:00", "providers": OK_PROVIDERS, "notes": []}
        return AwarenessResponse(data=payload, meta=meta, url=path)

    def paths(self) -> list[str]:
        return [path for path, _ in self.calls]


class _Finnhub:
    def __init__(self, payload: Any = None, error: Exception | None = None) -> None:
        self.payload = payload if payload is not None else []
        self.error = error
        self.calls = 0

    async def _get(self, path: str, **kwargs: Any) -> Any:
        assert path == "/stock/earnings"
        self.calls += 1
        if self.error is not None:
            raise self.error
        return self.payload


class _YF:
    def __init__(self, payload: Any = None, error: Exception | None = None) -> None:
        self.payload = payload or {}
        self.error = error

    async def fetch(self, *args: Any, **kwargs: Any) -> Any:
        if self.error is not None:
            raise self.error
        return self.payload


def _fn(routes: Routes, *, finnhub: Any = None, yfinance: Any = None) -> EEFunction:
    fn = EEFunction(FunctionDeps(finnhub=finnhub, yfinance=yfinance))
    fn._awareness = routes
    return fn


def _history(date_: str, actual: float | None, estimate: float | None, **extra: Any) -> dict[str, Any]:
    row = {
        "date": date_, "time_of_day": "amc", "reported_at": f"{date_}T21:05:00Z",
        "fiscal_period": "FY2026-Q3", "eps_actual": actual, "eps_estimate": estimate,
        "eps_surprise_pct": None, "revenue_actual": None, "revenue_estimate": None,
        "sources": [{"provider": "corp.nasdaq", "url": "x", "fetched_at": None, "basis": "reported"}],
        "sec_url": "https://www.sec.gov/x",
    }
    row.update(extra)
    return row


def _cal(date_: str, *, symbol: str = "AAPL", kap: bool = False, estimate: float | None = None) -> dict[str, Any]:
    fields: dict[str, Any] = {"eps_estimate": estimate, "fiscal_quarter": "FY2026 Q4"}
    if kap:
        fields.update({"source_kind": "kap_expected_report", "period": "2026-9M"})
    return {
        "date": date_, "time_of_day": "unknown", "symbol": symbol, "type": "earnings",
        "status": "scheduled", "fields": fields, "sources": [{"provider": "corp.kap" if kap else "corp.nasdaq"}],
    }


def _filing(date_: str, form: str, codes: list[str], *, accession: str, provider: str = "corp.sec",
            subject: str | None = None) -> dict[str, Any]:
    fields: dict[str, Any] = {"form": form, "accession": accession, "url": f"https://x/{accession}",
                              "items": [{"code": c, "label": "x"} for c in codes]}
    if subject is not None:
        fields["subject"] = subject
    return {"date": date_, "symbol": "AAPL", "type": "filing", "sources": [{"provider": provider}], "fields": fields}


# ── Awareness history answers ─────────────────────────────────────────


def test_history_rows_newest_first_with_awareness_values_and_sources() -> None:
    routes = Routes({
        HIST: [
            _history(_future(10), None, 2.92),  # not reported yet: must not be a reported row
            _history(_past(20), 2.10, 1.99),
            _history(_past(110), 1.65, 1.60),
        ],
        "/calendar/corporate": [],
    })
    result = _run(_fn(routes).execute(instrument=AAPL))
    rows = result.data["rows"]
    assert [r["date"] for r in rows] == [_past(20), _past(110)]
    assert rows[0]["actual"] == 2.10 and rows[0]["estimate"] == 1.99
    assert rows[0]["surprisePercent"] is not None
    assert rows[0]["value_sources"]["eps_actual"] == "awareness:earnings_history"
    assert rows[0]["source_mode"] == "awareness_earnings_history"
    assert result.data["history_source"] == "awareness:earnings_history"
    assert result.data["earnings_history_endpoint"] == "answered"
    assert result.sources == ["awareness:corporate", "awareness:earnings_history"]
    assert result.data["status"] == "ok"
    assert result.metadata.get("data_mode") == "live_official"


def test_history_limit_is_applied_after_sorting() -> None:
    routes = Routes({HIST: [_history(_past(d), 1.0, 0.9) for d in (30, 120, 210, 300)], "/calendar/corporate": []})
    result = _run(_fn(routes).execute(instrument=AAPL, history=2))
    assert len(result.data["rows"]) == 2
    assert result.data["rows"][0]["date"] == _past(30)


def test_history_row_computes_surprise_only_when_provider_gave_none() -> None:
    routes = Routes({HIST: [_history(_past(20), 2.0, 1.0)], "/calendar/corporate": []})
    row = _run(_fn(routes).execute(instrument=AAPL)).data["rows"][0]
    assert row["surprisePercent"] == 100.0
    assert row["value_sources"]["eps_surprise_pct"] == "computed"


def test_calendar_query_asks_for_earnings_in_the_next_120_days() -> None:
    routes = Routes({HIST: [], "/calendar/corporate": []})
    _run(_fn(routes).execute(instrument=AAPL))
    cal = [params for path, params in routes.calls if path == "/calendar/corporate"]
    assert cal == [{"types": "earnings", "symbols": "AAPL", "from": _today().isoformat(),
                    "to": (_today() + timedelta(days=120)).isoformat()}]


# ── next report from the Awareness corporate calendar ─────────────────


def test_next_report_is_the_earliest_upcoming_calendar_row() -> None:
    routes = Routes({HIST: [], "/calendar/corporate": [_cal(_future(70), estimate=2.4), _cal(_future(20), estimate=2.1)]})
    result = _run(_fn(routes).execute(instrument=AAPL))
    nxt = result.data["next_report"]
    assert nxt["date"] == _future(20)
    assert nxt["estimate"] == 2.1
    assert nxt["date_kind"] == "report_date"
    assert nxt["source"] == "awareness:corporate"
    assert result.data["status"] == "ok"


def test_kap_calendar_row_is_a_deadline_not_a_report_day() -> None:
    routes = Routes({HIST: [], "/calendar/corporate": [_cal(_future(40), symbol="THYAO.IS", kap=True)]})
    nxt = _run(_fn(routes).execute(instrument=THY)).data["next_report"]
    assert nxt["date_kind"] == "deadline"
    assert nxt["status"] == "estimated"
    assert nxt["source_mode"] == "awareness_kap_deadline"
    assert nxt["estimate"] is None


def test_no_upcoming_calendar_row_means_no_next_report_not_a_guess() -> None:
    routes = Routes({HIST: [_history(_past(20), 2.1, 2.0)], "/calendar/corporate": [_cal(_past(3))]})
    result = _run(_fn(routes).execute(instrument=AAPL))
    assert result.data["next_report"] is None
    assert result.data["rows"]


# ── endpoint not deployed: filing-index fallback ──────────────────────


def test_404_falls_back_to_8k_item_202_filings_without_eps() -> None:
    routes = Routes({
        HIST: NOT_DEPLOYED,
        "/filings": [
            _filing(_past(25), "8-K", ["2.02", "9.01"], accession="a1"),
            _filing(_past(60), "8-K", ["5.02"], accession="a2"),  # not an earnings release
            _filing(_past(90), "8-K/A", ["2.02"], accession="a3"),
            _filing(_future(5), "8-K", ["2.02"], accession="a4"),  # future: not reported
        ],
        "/calendar/corporate": [],
    })
    result = _run(_fn(routes).execute(instrument=AAPL))
    filing_call = [params for path, params in routes.calls if path == "/filings"]
    assert filing_call and filing_call[0]["forms"] == "8-K" and filing_call[0]["days"] == 400
    rows = result.data["rows"]
    assert [r["date"] for r in rows] == [_past(25), _past(90)]
    assert all(r["actual"] is None and r["estimate"] is None for r in rows)
    assert rows[0]["source_mode"] == "awareness_filing_8k_2_02"
    assert result.data["history_source"] == "awareness:filings"
    assert result.data["earnings_history_endpoint"] == "not_deployed"
    assert any("not deployed" in w for w in result.warnings)
    assert "awareness:filings" in result.sources


def test_404_fallback_for_borsa_istanbul_uses_kap_financial_reports() -> None:
    routes = Routes({
        "/earnings/history/THYAO.IS": NOT_DEPLOYED,
        "/filings": [
            _filing(_past(40), "FR", [], accession="k1", provider="corp.kap", subject="Finansal Rapor"),
            _filing(_past(50), "ODA", [], accession="k2", provider="corp.kap", subject="Özel Durum Açıklaması (Genel)"),
        ],
        "/calendar/corporate": [],
    })
    result = _run(_fn(routes).execute(instrument=THY))
    filing_call = [params for path, params in routes.calls if path == "/filings"]
    assert filing_call[0]["forms"] == "FR"
    assert [r["source_mode"] for r in result.data["rows"]] == ["awareness_kap_financial_report"]
    assert result.data["rows"][0]["actual"] is None


def test_404_with_empty_filings_is_empty_not_ok() -> None:
    routes = Routes({HIST: NOT_DEPLOYED, "/filings": [], "/calendar/corporate": []})
    result = _run(_fn(routes).execute(instrument=AAPL))
    assert result.data["status"] == "empty"
    assert result.data["rows"] == []
    assert result.data["reason"]


# ── honesty: unanswered and partial answers ───────────────────────────


def test_awareness_down_is_provider_unavailable_with_its_reason() -> None:
    routes = Routes(down="awareness service is not running at http://127.0.0.1:8086")
    result = _run(_fn(routes).execute(instrument=AAPL))
    assert result.data["status"] == "provider_unavailable"
    assert result.data["rows"] == []
    assert result.sources == ["no_live_source"]
    assert result.metadata.get("live") is False
    assert result.metadata.get("fallback") is True
    assert any("not running" in w for w in result.warnings)


def test_answered_calls_with_no_rows_are_empty() -> None:
    routes = Routes({HIST: [], "/calendar/corporate": []})
    result = _run(_fn(routes).execute(instrument=AAPL))
    assert result.data["status"] == "empty"
    assert result.data["rows"] == [] and result.data["next_report"] is None
    assert result.data["reason"]


def test_calendar_failure_keeps_history_and_names_the_failed_leg() -> None:
    routes = Routes({HIST: [_history(_past(20), 2.1, 2.0)], "/calendar/corporate": AwarenessUnavailable("calendar timed out")})
    result = _run(_fn(routes).execute(instrument=AAPL))
    assert result.data["status"] == "partial"
    assert "corporate calendar" in result.data["reason"]
    assert result.data["rows"]
    assert result.data["next_report"] is None
    assert any("corporate calendar: calendar timed out" in w for w in result.warnings)
    assert "awareness:corporate" not in result.sources


def test_history_failure_other_than_404_is_named_not_hidden() -> None:
    routes = Routes({HIST: AwarenessUnavailable("awareness answered HTTP 500 for /v1/markets/earnings/history/AAPL", status_code=500),
                     "/calendar/corporate": [_cal(_future(15))]})
    result = _run(_fn(routes).execute(instrument=AAPL))
    assert result.data["rows"] == []
    assert result.data["next_report"]["date"] == _future(15)
    assert result.data["status"] == "partial"
    assert "earnings history" in result.data["reason"]
    assert any("HTTP 500" in w for w in result.warnings)
    assert "awareness:filings" not in result.sources  # no filing fallback on a non-404 failure


def test_history_500_with_empty_calendar_is_provider_unavailable_not_empty() -> None:
    routes = Routes({HIST: AwarenessUnavailable("awareness answered HTTP 500 for /v1/markets/earnings/history/AAPL", status_code=500),
                     "/calendar/corporate": []})
    result = _run(_fn(routes).execute(instrument=AAPL))
    assert result.data["status"] == "provider_unavailable"
    assert "No reported earnings" not in (result.data["reason"] or "")
    assert "earnings history" in result.data["reason"]
    assert result.metadata["data_mode"] == "provider_unavailable"
    assert result.metadata["live"] is False
    assert "awareness:earnings_history" not in result.sources  # the failed leg is not counted as a source


def test_404_then_filings_failure_with_empty_calendar_is_provider_unavailable() -> None:
    routes = Routes({HIST: NOT_DEPLOYED,
                     "/filings": AwarenessUnavailable("filings timed out"),
                     "/calendar/corporate": []})
    result = _run(_fn(routes).execute(instrument=AAPL))
    assert result.data["status"] == "provider_unavailable"
    assert "filings" in result.data["reason"]
    assert "No reported earnings" not in result.data["reason"]
    assert result.metadata["data_mode"] == "provider_unavailable"
    assert any("filings: filings timed out" in w for w in result.warnings)


def test_unexpected_history_payload_is_named() -> None:
    routes = Routes({HIST: {"unexpected": True}, "/calendar/corporate": []})
    result = _run(_fn(routes).execute(instrument=AAPL))
    assert result.data["rows"] == []
    assert result.data["status"] == "provider_unavailable"
    assert any("unexpected payload" in w for w in result.warnings)


# ── supplements: consensus estimate only, labelled, never invented ────


def test_finnhub_fills_a_missing_estimate_on_the_matching_quarter() -> None:
    # Report 30 days after the quarter end: Finnhub's period is the quarter end.
    report = _past(20)
    quarter_end = (parse_day(report) - timedelta(days=30)).isoformat()
    routes = Routes({HIST: [_history(report, 2.10, None)], "/calendar/corporate": []})
    finnhub = _Finnhub([{"period": quarter_end, "actual": 9.9, "estimate": 1.99, "surprisePercent": None}])
    result = _run(_fn(routes, finnhub=finnhub).execute(instrument=AAPL))
    row = result.data["rows"][0]
    assert row["estimate"] == 1.99
    assert row["value_sources"]["eps_estimate"] == "finnhub"
    assert row["surprisePercent"] is not None and row["value_sources"]["eps_surprise_pct"].startswith("computed")
    assert row["actual"] == 2.10, "a Finnhub actual must never replace the Awareness actual"
    assert "finnhub" in result.sources
    assert result.data["supplement_sources"] == ["finnhub"]


def test_awareness_estimate_is_never_overwritten_by_a_supplement() -> None:
    report = _past(20)
    quarter_end = (parse_day(report) - timedelta(days=30)).isoformat()
    routes = Routes({HIST: [_history(report, 2.10, 2.00)], "/calendar/corporate": []})
    finnhub = _Finnhub([{"period": quarter_end, "estimate": 9.0}])
    result = _run(_fn(routes, finnhub=finnhub).execute(instrument=AAPL))
    row = result.data["rows"][0]
    assert row["estimate"] == 2.00
    assert row["value_sources"]["eps_estimate"] == "awareness:earnings_history"
    assert "finnhub" not in result.sources
    assert finnhub.calls == 0


def test_finnhub_error_is_a_warning_and_no_estimate_is_invented() -> None:
    routes = Routes({HIST: [_history(_past(20), 2.10, None)], "/calendar/corporate": []})
    finnhub = _Finnhub(error=RuntimeError("FINNHUB_API_KEY not set"))
    result = _run(_fn(routes, finnhub=finnhub).execute(instrument=AAPL))
    row = result.data["rows"][0]
    assert row["estimate"] is None and row["value_sources"].get("eps_estimate") is None
    assert "finnhub: FINNHUB_API_KEY not set" in result.warnings
    assert "finnhub" not in result.sources
    assert result.data["status"] == "ok"


def test_non_list_finnhub_payload_contributes_nothing() -> None:
    routes = Routes({HIST: [_history(_past(20), 2.10, None)], "/calendar/corporate": []})
    result = _run(_fn(routes, finnhub=_Finnhub({"error": "bad"})).execute(instrument=AAPL))
    assert "finnhub" not in result.sources
    assert any("unexpected payload" in w for w in result.warnings)


def test_yfinance_fills_the_estimate_when_finnhub_has_none() -> None:
    import pandas as pd

    report = _past(20)
    frame = pd.DataFrame({
        "Earnings Date": [pd.Timestamp(_past(21))],  # within 3 days of the Awareness report date
        "EPS Estimate": [1.95],
        "Reported EPS": [2.10],
        "Surprise(%)": [7.7],
    }).set_index("Earnings Date")
    routes = Routes({HIST: [_history(report, 2.10, None)], "/calendar/corporate": []})
    result = _run(_fn(routes, finnhub=_Finnhub([]), yfinance=_YF({"earnings_dates": frame})).execute(instrument=AAPL))
    row = result.data["rows"][0]
    assert row["estimate"] == 1.95
    assert row["value_sources"]["eps_estimate"] == "yfinance"
    assert "yfinance" in result.sources
    assert row["actual"] == 2.10


def test_yfinance_timeout_is_a_warning() -> None:
    routes = Routes({HIST: [_history(_past(20), 2.10, None)], "/calendar/corporate": []})
    result = _run(_fn(routes, yfinance=_YF(error=TimeoutError())).execute(instrument=AAPL))
    assert any(w.startswith("yfinance:") for w in result.warnings), result.warnings
    assert "yfinance" not in result.sources


def test_no_supplement_is_called_when_awareness_already_has_every_estimate() -> None:
    routes = Routes({HIST: [_history(_past(20), 2.10, 2.0)], "/calendar/corporate": []})
    finnhub = _Finnhub([])
    _run(_fn(routes, finnhub=finnhub).execute(instrument=AAPL))
    assert finnhub.calls == 0


def test_reference_mode_serves_no_figures_and_calls_no_provider() -> None:
    routes = Routes({HIST: [_history(_past(20), 2.10, 2.0)]})
    finnhub = _Finnhub([{"period": _past(40), "estimate": 2.0}])
    result = _run(_fn(routes, finnhub=finnhub).execute(instrument=AAPL, reference=True))
    assert result.data["rows"] == []
    assert result.data["status"] == "empty"
    assert result.data["reason"] == "reference_mode_has_no_figures"
    assert result.sources == []
    assert routes.calls == [] and finnhub.calls == 0


def test_one_kap_financial_report_per_day_not_its_companion_statements() -> None:
    # A KAP report day carries the report plus the activity report and the responsibility statement.
    day = _past(25)
    routes = Routes({
        "/earnings/history/THYAO.IS": NOT_DEPLOYED,
        "/filings": [
            _filing(day, "FR", [], accession="a", provider="corp.kap", subject="Finansal Rapor"),
            _filing(day, "FR", [], accession="b", provider="corp.kap", subject="Faaliyet Raporu (Konsolide)"),
            _filing(day, "FR", [], accession="c", provider="corp.kap", subject="Sorumluluk Beyanı (Konsolide)"),
        ],
        "/calendar/corporate": [],
    })
    rows = _run(_fn(routes).execute(instrument=THY)).data["rows"]
    assert [r["date"] for r in rows] == [day]
