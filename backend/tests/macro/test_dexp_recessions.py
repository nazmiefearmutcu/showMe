"""DEXP fetch carries NBER recession periods (FRED USREC) for chart shading.

Everything is offline: the explorer fetch and the recession reader are replaced, so no
network call happens. The contract under test: shading rides on the fetch response, a
failed recession read is a named unavailable state (never an empty list that reads as
"no recessions"), and ``recessions=off`` skips the read entirely.
"""

from __future__ import annotations

import asyncio

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.macro import explorer
from showme.engine.data_sources.macro.explorer.common import FetchResult
from showme.engine.functions.macro import dexp as dexp_mod

OBSERVATIONS = [
    {"date": "2024-01-01", "value": 3.7},
    {"date": "2024-02-01", "value": None},
    {"date": "2024-03-01", "value": 3.8},
]


def _fake_fetch_result() -> FetchResult:
    return FetchResult(
        series={"id": "UNRATE", "title": "Unemployment", "unit": "%", "frequency": "monthly",
                "source": "FRED", "observations": [dict(item) for item in OBSERVATIONS]},
        dropped_rows=0,
        source="FRED",
        endpoint="fixture",
    )


async def _fake_explorer_fetch(*args, **kwargs):  # noqa: ARG001
    return _fake_fetch_result()


@pytest.fixture
def dexp_offline(monkeypatch):
    monkeypatch.setattr(explorer, "fetch", _fake_explorer_fetch)
    calls: list[dict] = []

    async def fake_recessions(_fred, *, start_date, timeout):  # noqa: ARG001
        calls.append({"start_date": start_date})
        return {
            "status": "ok",
            "source": "FRED USREC",
            "reason": None,
            "as_of": "2024-03-01",
            "periods": [{"start": "2020-02-01", "end": "2020-04-01"}],
            "last_period": {"start": "2020-02-01", "end": "2020-04-01"},
        }

    monkeypatch.setattr(dexp_mod, "fetch_recessions", fake_recessions)
    return calls


def _execute(**params):
    handler = FunctionRegistry.get("DEXP")()
    return asyncio.run(handler.execute(None, **params))


def test_dexp_is_registered():
    assert FunctionRegistry.get("DEXP") is not None


def test_fetch_includes_recession_periods_by_default(dexp_offline):
    result = _execute(mode="fetch", provider="fred", series_id="UNRATE", date_range="10Y")
    assert result.data["status"] == "ok"
    recessions = result.data["recessions"]
    assert recessions["status"] == "ok"
    assert recessions["periods"] == [{"start": "2020-02-01", "end": "2020-04-01"}]
    assert len(dexp_offline) == 1


def test_recessions_off_skips_the_read(dexp_offline):
    result = _execute(mode="fetch", provider="fred", series_id="UNRATE", date_range="10Y",
                      recessions="off")
    assert result.data["status"] == "ok"
    assert "recessions" not in result.data
    assert dexp_offline == []


def test_recession_read_failure_is_a_named_state(monkeypatch, dexp_offline):
    async def failing(_fred, *, start_date, timeout):  # noqa: ARG001
        return {"status": "unavailable", "source": "FRED USREC", "reason": "USREC unavailable: timeout",
                "as_of": None, "periods": [], "last_period": None}

    monkeypatch.setattr(dexp_mod, "fetch_recessions", failing)
    result = _execute(mode="fetch", provider="fred", series_id="UNRATE", date_range="10Y")
    assert result.data["status"] == "ok"
    assert result.data["recessions"]["status"] == "unavailable"
    assert result.data["recessions"]["periods"] == []
    assert "timeout" in result.data["recessions"]["reason"]


def test_no_recession_read_for_a_failed_series(monkeypatch, dexp_offline):
    async def empty_fetch(*args, **kwargs):  # noqa: ARG001
        result = _fake_fetch_result()
        result.series["observations"] = [{"date": "2024-01-01", "value": None}]
        return result

    monkeypatch.setattr(explorer, "fetch", empty_fetch)
    result = _execute(mode="fetch", provider="fred", series_id="UNRATE", date_range="10Y")
    assert result.data["status"] != "ok"
    assert dexp_offline == []


def test_recessions_wanted_parses_flags():
    wanted = dexp_mod._recessions_wanted
    assert wanted({}) is True
    assert wanted({"recessions": "on"}) is True
    assert wanted({"recessions": "off"}) is False
    assert wanted({"recessions": False}) is False
    assert wanted({"recessions": "0"}) is False
