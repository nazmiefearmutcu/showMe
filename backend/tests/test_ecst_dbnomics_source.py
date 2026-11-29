"""ECST source=dbnomics: one explicit keyless provider, honest gaps and provenance.

No network: the DBnomics HTTP calls go through an httpx MockTransport, and FRED is
never reached because the DBnomics source does not build a FRED adapter.
"""

from __future__ import annotations

import asyncio
import json

import httpx
import pytest

import showme.engine.functions.macro.ecst as ecst_mod
from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.data_sources.macro.explorer import common


async def _no_pace(host: str, min_gap_s: float) -> None:  # noqa: ARG001
    return None


@pytest.fixture(autouse=True)
def _offline(monkeypatch):
    common.clear_cache()
    monkeypatch.setattr(common, "_pace", _no_pace)
    monkeypatch.delenv("FRED_API_KEY", raising=False)
    monkeypatch.setattr(common, "_TRANSPORT", None)
    yield
    common.clear_cache()


def _serve(monkeypatch, responder) -> list[str]:
    """Route every request through ``responder``; return the list of requested URLs."""
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        return responder(request)

    monkeypatch.setattr(common, "_TRANSPORT", httpx.MockTransport(handler))
    return seen


def _json(payload) -> httpx.Response:
    return httpx.Response(200, content=json.dumps(payload).encode(), headers={"content-type": "application/json"})


SERIES_PAYLOAD = {
    "series": {
        "docs": [
            {
                "code": "CPI_TEST",
                "series_name": "Test consumer prices",
                "frequency": "monthly",
                "unit": "Index 2015=100",
                "period": ["2026-01", "2026-02", "2026-03"],
                "value": [100.0, None, 103.0],
            }
        ],
        "num_found": 1,
    }
}


def _run(**params):
    fn = ecst_mod.ECSTFunction(FunctionDeps())
    return asyncio.run(fn.execute(**params))


def test_ecst_is_registered_so_the_app_can_reach_the_dbnomics_source():
    assert FunctionRegistry.get("ECST") is not None


def test_dbnomics_series_keeps_gaps_and_reports_provenance(monkeypatch):
    seen = _serve(monkeypatch, lambda request: _json(SERIES_PAYLOAD))
    result = _run(source="dbnomics", series_id="IMF/TEST/CPI_TEST", date_range="MAX")

    assert result.data["status"] == "ok", result.data
    assert result.data["source_mode"] == "dbnomics"
    assert result.sources == ["dbnomics"]
    dates = [row["date"] for row in result.data["rows"]]
    assert dates == ["2026-01-01", "2026-02-01", "2026-03-01"]
    # The missing February is kept as a null row: a chart breaks there, it never draws a zero or a line across it.
    assert [row["value"] for row in result.data["rows"]] == [100.0, None, 103.0]
    row = result.data["rows"][0]
    assert row["series_name"] == "Test consumer prices"
    assert row["unit"] == "Index 2015=100"
    assert row["frequency"] == "monthly"
    assert row["source_mode"] == "dbnomics"
    assert result.data["latest_observation"] == "2026-03-01"
    assert result.data["source_label"].startswith("DBnomics")
    assert result.data["source_endpoint"].endswith("/series/IMF/TEST/CPI_TEST")
    assert result.data["retrieved_at"]
    assert any("api.db.nomics.world" in url for url in seen)
    assert not any("stlouisfed" in url or "fred" in url for url in seen), "FRED must not be read"


def test_dbnomics_mode_never_mixes_in_a_fred_or_worldbank_fallback(monkeypatch):
    class _BoomFred:
        async def series(self, *args, **kwargs):  # pragma: no cover - must not be called
            raise AssertionError("FRED adapter must not be used in dbnomics mode")

    seen = _serve(monkeypatch, lambda request: httpx.Response(404))
    fn = ecst_mod.ECSTFunction(FunctionDeps(fred=_BoomFred()))
    result = asyncio.run(fn.execute(source="dbnomics", series_id="IMF/TEST/MISSING"))

    assert result.data["status"] == "provider_unavailable"
    assert result.data["rows"] == []
    assert result.sources == ["no_live_source"]
    assert seen, "the DBnomics endpoint was asked"


def test_dbnomics_missing_series_names_not_found(monkeypatch):
    _serve(monkeypatch, lambda request: _json({"series": {"docs": [], "num_found": 0}}))
    result = _run(source="dbnomics", series_id="IMF/TEST/NOPE")
    assert result.data["status"] == "provider_unavailable"
    assert result.data["rows"] == []
    assert "not_found" in result.data["reason"]
    assert any("not_found" in warning for warning in result.warnings)


def test_dbnomics_rate_limit_is_named_not_served_as_data(monkeypatch):
    _serve(monkeypatch, lambda request: httpx.Response(429))
    result = _run(source="dbnomics", series_id="IMF/TEST/CPI_TEST")
    assert result.data["rows"] == []
    assert "rate_limited" in result.data["reason"]


def test_dbnomics_malformed_id_is_an_input_error_without_a_request(monkeypatch):
    seen = _serve(monkeypatch, lambda request: _json(SERIES_PAYLOAD))
    result = _run(source="dbnomics", series_id="CPIAUCSL")
    assert result.data["status"] == "input_error"
    assert result.data["rows"] == []
    assert seen == []


def test_unknown_source_is_an_input_error(monkeypatch):
    seen = _serve(monkeypatch, lambda request: _json(SERIES_PAYLOAD))
    result = _run(source="bloomberg", series_id="CPIAUCSL")
    assert result.data["status"] == "input_error"
    assert "unknown source" in result.data["reason"]
    assert seen == []


def test_dbnomics_pinned_frequency_and_vintage_are_reported_as_not_applied(monkeypatch):
    _serve(monkeypatch, lambda request: _json(SERIES_PAYLOAD))
    result = _run(
        source="dbnomics",
        series_id="IMF/TEST/CPI_TEST",
        frequency="quarterly",
        vintage="2024-04-25",
    )
    assert result.data["status"] == "ok"
    assert result.data["frequency_applied"] is False
    assert result.data["vintage_applied"] is False
    joined = " | ".join(result.warnings)
    assert "frequency quarterly not applied" in joined
    assert "vintage 2024-04-25 not applied" in joined


def test_dbnomics_drops_fred_overlays_with_a_warning(monkeypatch):
    seen = _serve(monkeypatch, lambda request: _json(SERIES_PAYLOAD))
    result = _run(
        source="dbnomics",
        series_id="IMF/TEST/CPI_TEST",
        compare_with="UNRATE",
        compare_series="GDPC1",
    )
    assert result.data["status"] == "ok"
    assert result.data["comparisons"] == []
    assert "compare_series_id" not in result.data
    assert any("overlays are FRED series" in warning for warning in result.warnings)
    assert not any("UNRATE" in url or "GDPC1" in url for url in seen)


def test_dbnomics_recession_shading_is_explicitly_unavailable(monkeypatch):
    _serve(monkeypatch, lambda request: _json(SERIES_PAYLOAD))
    result = _run(source="dbnomics", series_id="IMF/TEST/CPI_TEST")
    recessions = result.data["recessions"]
    assert recessions is not None
    assert "unavailable" in json.dumps(recessions).lower()


def test_fred_default_source_is_unchanged_and_does_not_touch_dbnomics(monkeypatch):
    seen = _serve(monkeypatch, lambda request: _json(SERIES_PAYLOAD))
    result = _run(series_id="UNRATE", date_range="1Y")
    assert result.data["source_mode"] != "dbnomics"
    assert not any("db.nomics" in url for url in seen)


def _monthly_payload(values: list[float | None]) -> dict:
    periods = [f"{2025 + i // 12}-{i % 12 + 1:02d}" for i in range(len(values))]
    return {
        "series": {
            "docs": [
                {
                    "code": "CPI_TEST",
                    "series_name": "Test consumer prices",
                    "frequency": "monthly",
                    "unit": "Index 2015=100",
                    "period": periods,
                    "value": values,
                }
            ],
            "num_found": 1,
        }
    }


def test_dbnomics_latest_is_the_newest_real_value_not_a_trailing_gap(monkeypatch):
    _serve(monkeypatch, lambda request: _json(_monthly_payload([100.0, 102.0, None])))
    result = _run(source="dbnomics", series_id="IMF/TEST/CPI_TEST", date_range="MAX")

    assert result.data["status"] == "ok"
    # _monthly_payload starts in 2025-01, so the last real value (100 -> 102) is 2025-02.
    assert result.data["latest_observation"] == "2025-02-01"
    cards ={card["label"]: card["value"] for card in result.data["cards"]}
    assert cards["Latest"] == 102.0
    assert result.data["rows"][-1]["value"] is None


def test_dbnomics_yoy_keeps_a_gap_where_no_yoy_value_can_be_formed(monkeypatch):
    values: list[float | None] = [100.0 + i for i in range(15)]
    values[13] = None  # 2026-02 is missing in the source
    _serve(monkeypatch, lambda request: _json(_monthly_payload(values)))
    result = _run(
        source="dbnomics",
        series_id="IMF/TEST/CPI_TEST",
        transform="yoy",
        date_range="MAX",
    )

    by_date = {row["date"]: row["value"] for row in result.data["rows"]}
    assert by_date["2026-02-01"] is None, "no invented y/y for a missing month"
    assert by_date["2026-01-01"] == pytest.approx(12.0)  # 112 against 100 a year earlier
    assert by_date["2026-03-01"] == pytest.approx((114.0 / 102.0 - 1.0) * 100.0)
    assert "2026-02-01" in by_date, "the gap stays on its own date"


def test_dbnomics_unavailable_series_states_no_read_time(monkeypatch):
    _serve(monkeypatch, lambda request: httpx.Response(404))
    result = _run(source="dbnomics", series_id="IMF/TEST/MISSING")
    assert result.data["retrieved_at"] is None
    assert result.data["source_label"] is None
