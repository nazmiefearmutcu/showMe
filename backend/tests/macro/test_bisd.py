"""BISD — BIS statistics by country. Network and disk cache are faked.

The fixtures are small in-memory bulk zips shaped like the BIS csv_col files (the
dimension columns and the period columns follow the published layout). Pins:

  - BISD is registered (a missing registration answers "unknown function");
  - each dataset picks the series for the area code and its dimension filter;
  - periods before from_year are dropped; a period with no value is a null gap;
  - the dataset id, series key, title and unit come from the file;
  - no matching series is ``empty``; a bad dataset or area code is ``input_error``
    and makes no request; a feed that cannot be read is ``provider_unavailable``;
  - a layout change is reported, not papered over;
  - the disk cache is used before the network, and a stale copy is used when the
    network fails.
"""
from __future__ import annotations

import asyncio
import csv
import io
import zipfile
from datetime import UTC, datetime
from typing import Any

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.macro import bisd
from showme.engine.functions.macro import btmm

PERIODS = ["1999-Q4", "2000-Q1", "2000-Q2", "2000-Q3", "2000-Q4"]


def _zip(headers: list[str], rows: list[dict[str, str]]) -> bytes:
    buf = io.StringIO()
    writer = csv.DictWriter(buf, fieldnames=headers, extrasaction="ignore")
    writer.writeheader()
    for row in rows:
        writer.writerow(row)
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("data_csv_col.csv", buf.getvalue())
    return out.getvalue()


def _credit_zip() -> bytes:
    headers = [
        "FREQ", "BORROWERS_CTY", "TC_BORROWERS", "TC_LENDERS", "VALUATION", "UNIT_TYPE", "TC_ADJUST",
        "UNIT_MULT", "Unit Multiplier", "UNIT_MEASURE", "Unit of measure", "TITLE_TS", "Series", *PERIODS,
    ]
    base = {
        "FREQ": "Q", "TC_LENDERS": "A", "VALUATION": "M", "UNIT_TYPE": "770", "TC_ADJUST": "A",
        "UNIT_MULT": "0", "Unit Multiplier": "Units", "UNIT_MEASURE": "367", "Unit of measure": "Per cent",
    }
    rows = [
        {**base, "BORROWERS_CTY": "US", "TC_BORROWERS": "P", "TITLE_TS": "US - Credit to Private non financial sector",
         "Series": "Q:US:P:A:M:770:A", "1999-Q4": "150.0", "2000-Q1": "", "2000-Q2": "151.0", "2000-Q3": "152.2",
         "2000-Q4": "nan"},
        # Same country, a different borrower sector: must not be picked for the private series.
        {**base, "BORROWERS_CTY": "US", "TC_BORROWERS": "G", "TITLE_TS": "US - Credit to general government",
         "Series": "Q:US:G:A:M:770:A", "1999-Q4": "10", "2000-Q1": "11", "2000-Q2": "12", "2000-Q3": "13",
         "2000-Q4": "14"},
        {**base, "BORROWERS_CTY": "KR", "TC_BORROWERS": "P", "TITLE_TS": "KR - Credit to Private non financial sector",
         "Series": "Q:KR:P:A:M:770:A", "1999-Q4": "90", "2000-Q1": "91", "2000-Q2": "92", "2000-Q3": "93",
         "2000-Q4": "94"},
    ]
    return _zip(headers, rows)


def _property_zip() -> bytes:
    headers = [
        "FREQ", "REF_AREA", "VALUE", "UNIT_MEASURE", "Unit of measure", "BREAKS", "COVERAGE", "TITLE_TS", "Series",
        *PERIODS,
    ]
    rows = [
        {"FREQ": "Q", "REF_AREA": "GB", "VALUE": "N", "UNIT_MEASURE": "771", "Unit of measure": "Year-on-year changes, in per cent",
         "TITLE_TS": "GB - nominal", "Series": "Q:GB:N:771", "1999-Q4": "1", "2000-Q1": "2", "2000-Q2": "3",
         "2000-Q3": "4", "2000-Q4": "5"},
        {"FREQ": "Q", "REF_AREA": "GB", "VALUE": "R", "UNIT_MEASURE": "628", "Unit of measure": "Index",
         "TITLE_TS": "GB - real residential property prices", "Series": "Q:GB:R:628", "1999-Q4": "100",
         "2000-Q1": "101.5", "2000-Q2": "", "2000-Q3": "103", "2000-Q4": "104.25"},
    ]
    return _zip(headers, rows)


def _debt_zip() -> bytes:
    headers = [
        "FREQ", "ISSUER_NAT", "ISSUER_BUS_IMM", "ISSUE_TYPE", "ISSUE_CUR_GROUP", "MEASURE", "TITLE_TS", "Series",
        "UNIT_MULT", "Unit Multiplier", "UNIT_MEASURE", "Unit of measure", *PERIODS,
    ]
    base = {
        "FREQ": "Q", "ISSUER_BUS_IMM": "1", "ISSUE_TYPE": "A", "ISSUE_CUR_GROUP": "A", "MEASURE": "I",
        "UNIT_MULT": "6", "Unit Multiplier": "Millions", "UNIT_MEASURE": "USD", "Unit of measure": "US dollar",
    }
    rows = [
        {**base, "ISSUER_NAT": "CN", "TITLE_TS": "China - debt securities", "Series": "Q:CN:1:A:A:I",
         "1999-Q4": "100", "2000-Q1": "110", "2000-Q2": "120", "2000-Q3": "130", "2000-Q4": "140"},
        {**base, "ISSUER_NAT": "CN", "ISSUER_BUS_IMM": "2", "TITLE_TS": "China - other issuers",
         "Series": "Q:CN:2:A:A:I", "1999-Q4": "1", "2000-Q1": "1", "2000-Q2": "1", "2000-Q3": "1", "2000-Q4": "1"},
    ]
    return _zip(headers, rows)


PAYLOADS = {"WS_TC": _credit_zip(), "WS_SPP": _property_zip(), "WS_DEBT_SEC2_PUB": _debt_zip()}


@pytest.fixture(autouse=True)
def _no_disk_cache(monkeypatch: pytest.MonkeyPatch) -> None:
    """Every test starts with an empty disk cache and no network."""
    monkeypatch.setattr(btmm, "_read_disk_cache", lambda max_age_seconds=None, name=btmm._CBPOL_CACHE_NAME: None)
    monkeypatch.setattr(btmm, "_write_disk_cache", lambda payload, name=btmm._CBPOL_CACHE_NAME: None)


class _FakeResponse:
    def __init__(self, content: bytes) -> None:
        self.content = content

    def raise_for_status(self) -> None:
        return None


def _fake_network(monkeypatch: pytest.MonkeyPatch, calls: list[str], payloads: dict[str, bytes] | None = None) -> None:
    table = payloads if payloads is not None else PAYLOADS

    class _Client:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        def __enter__(self) -> "_Client":
            return self

        def __exit__(self, *exc: Any) -> None:
            return None

        def get(self, url: str, headers: dict[str, str] | None = None) -> _FakeResponse:
            calls.append(url)
            flow = url.rsplit("/", 1)[-1].removesuffix("_csv_col.zip")
            return _FakeResponse(table[flow])

    import httpx

    monkeypatch.setattr(httpx, "Client", _Client)


def _run(**params: Any) -> dict[str, Any]:
    return asyncio.run(bisd.BISDFunction().execute(**params)).data


def test_bisd_is_registered() -> None:
    assert FunctionRegistry.get("BISD") is not None


def test_credit_selects_the_country_and_private_sector_series(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[str] = []
    _fake_network(monkeypatch, calls)
    data = _run(dataset="credit", country="us", from_year=2000)
    assert data["status"] == "ok"
    assert data["series_key"] == "Q:US:P:A:M:770:A"
    assert data["series_title"] == "US - Credit to Private non financial sector"
    assert data["dataset_id"] == "WS_TC"
    assert data["unit"] == "Per cent"
    assert data["unit_multiplier"] == "Units"
    assert calls == ["https://data.bis.org/static/bulk/WS_TC_csv_col.zip"]
    periods = [r["period"] for r in data["rows"]]
    assert periods == ["2000-Q1", "2000-Q2", "2000-Q3", "2000-Q4"]


def test_gaps_are_nulls_and_as_of_is_last_observed(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_network(monkeypatch, [])
    data = _run(dataset="credit", country="US", from_year=2000)
    by_period = {r["period"]: r["value"] for r in data["rows"]}
    assert by_period["2000-Q1"] is None          # empty cell
    assert by_period["2000-Q4"] is None          # "nan" cell
    assert by_period["2000-Q2"] == pytest.approx(151.0)
    assert data["n"] == 2
    assert data["gaps"] == 2
    assert data["as_of"] == "2000-Q3"


def test_from_year_drops_earlier_periods(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_network(monkeypatch, [])
    data = _run(dataset="credit", country="KR", from_year=2000)
    assert [r["period"] for r in data["rows"]][0] == "2000-Q1"
    assert data["rows"][0]["date"] == "2000-01-01"
    assert data["rows"][-1]["value"] == pytest.approx(94.0)


def test_property_prices_use_the_real_series(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_network(monkeypatch, [])
    data = _run(dataset="property_prices", country="GB", from_year=2000)
    assert data["status"] == "ok"
    assert data["series_key"] == "Q:GB:R:628"
    assert data["unit"] == "Index"
    assert data["dataset_id"] == "WS_SPP"
    by_period = {r["period"]: r["value"] for r in data["rows"]}
    assert by_period["2000-Q2"] is None
    assert by_period["2000-Q4"] == pytest.approx(104.25)


def test_debt_securities_filter_issuer_nationality_and_all_issuers(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_network(monkeypatch, [])
    data = _run(dataset="debt_securities", country="CN", from_year=2000)
    assert data["status"] == "ok"
    assert data["series_key"] == "Q:CN:1:A:A:I"
    assert data["unit_multiplier"] == "Millions"
    assert data["matches"] == 1


def test_no_matching_series_is_empty_with_reason(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_network(monkeypatch, [])
    data = _run(dataset="credit", country="ZZ")
    assert data["status"] == "empty"
    assert data["rows"] == []
    assert "no series for ZZ" in str(data["reason"])
    assert data["series_key"] is None


def test_unknown_dataset_and_bad_area_code_make_no_request(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[str] = []
    _fake_network(monkeypatch, calls)
    unknown = _run(dataset="gdp", country="US")
    assert unknown["status"] == "input_error"
    bad_area = _run(dataset="credit", country="united states!")
    assert bad_area["status"] == "input_error"
    assert calls == []


def test_unreadable_feed_is_provider_unavailable_with_reason(monkeypatch: pytest.MonkeyPatch) -> None:
    class _Broken:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            raise ConnectionError("no route")

    import httpx

    monkeypatch.setattr(httpx, "Client", _Broken)
    data = _run(dataset="credit", country="US")
    assert data["status"] == "provider_unavailable"
    assert data["rows"] == []
    assert "ConnectionError" in str(data["reason"])


def test_layout_change_is_reported_not_guessed(monkeypatch: pytest.MonkeyPatch) -> None:
    headers = ["FREQ", "REF_AREA", "Series", "2000-Q1"]
    bad = _zip(headers, [{"FREQ": "Q", "REF_AREA": "US", "Series": "x", "2000-Q1": "1"}])
    _fake_network(monkeypatch, [], payloads={"WS_SPP": bad})
    data = _run(dataset="property_prices", country="US")
    assert data["status"] == "provider_unavailable"
    assert "layout changed" in str(data["reason"])


def test_disk_cache_is_used_before_the_network(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[str] = []
    _fake_network(monkeypatch, calls)
    cached = PAYLOADS["WS_TC"]
    monkeypatch.setattr(
        btmm, "_read_disk_cache",
        lambda max_age_seconds=None, name=btmm._CBPOL_CACHE_NAME: cached if name == "bis_ws_tc.zip" else None,
    )
    data = _run(dataset="credit", country="US")
    assert data["status"] == "ok"
    assert calls == []
    assert data["source_mode"] == "cached_snapshot"


def test_live_fetch_is_written_to_the_disk_cache(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_network(monkeypatch, [])
    written: dict[str, bytes] = {}
    monkeypatch.setattr(btmm, "_write_disk_cache", lambda payload, name=btmm._CBPOL_CACHE_NAME: written.update({name: payload}))
    data = _run(dataset="credit", country="US")
    assert data["source_mode"] == "live_official"
    assert written["bis_ws_tc.zip"] == PAYLOADS["WS_TC"]


def test_stale_copy_is_used_only_when_the_network_fails(monkeypatch: pytest.MonkeyPatch) -> None:
    class _Broken:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            raise ConnectionError("down")

    import httpx

    monkeypatch.setattr(httpx, "Client", _Broken)
    monkeypatch.setattr(
        btmm, "_read_disk_cache",
        lambda max_age_seconds=None, name=btmm._CBPOL_CACHE_NAME: PAYLOADS["WS_TC"] if max_age_seconds is None else None,
    )
    data = _run(dataset="credit", country="US")
    assert data["status"] == "ok"
    assert data["source_mode"] == "cached_snapshot"


def test_period_labels_map_to_period_starts() -> None:
    assert bisd._period_start("2000-Q3") == datetime(2000, 7, 1, tzinfo=UTC)
    assert bisd._period_start("1999-05") == datetime(1999, 5, 1, tzinfo=UTC)
    assert bisd._period_start("2001") == datetime(2001, 1, 1, tzinfo=UTC)
