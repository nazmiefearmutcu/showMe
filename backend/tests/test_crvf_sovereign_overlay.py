"""CRVF keyless non-US curves (EA, JP, CA) and the ``compare`` overlay.

Offline: every official feed is replaced by a monkeypatched fetch on the
``sovereign_curve_adapter`` module, and the US FRED curve is replaced on
``crvf._fetch_live_curve``, so no HTTP request is made.
"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

_HERE = Path(__file__).resolve()
_BACKEND_DIR = _HERE.parents[1]
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry  # noqa: E402
from showme.engine.data_sources.macro import sovereign_curve_adapter as cv  # noqa: E402
from showme.engine.functions.bond import crvf as crvf_mod  # noqa: E402
from showme.engine.functions.bond.crvf import (  # noqa: E402
    CRVFFunction,
    _requested_compare,
)


def _run(coro):
    return asyncio.run(coro)


def _fn() -> CRVFFunction:
    return CRVFFunction(FunctionDeps())


JGB = {
    "1Y": [("2026-11-27", 0.7), ("2026-11-28", 0.72)],
    "2Y": [("2026-11-27", 0.9), ("2026-11-28", 0.92)],
    "10Y": [("2026-11-27", 1.8), ("2026-11-28", 1.84)],
    "30Y": [("2026-11-27", 3.1), ("2026-11-28", 3.2)],
}
ECB = {
    "3M": [("2026-11-27", 2.0), ("2026-11-28", 2.01)],
    "2Y": [("2026-11-27", 2.2), ("2026-11-28", 2.25)],
    "10Y": [("2026-11-27", 2.7), ("2026-11-28", 2.72)],
}
US_CURVE = {"2Y": 4.1, "10Y": 4.4, "30Y": 4.7}
US_DATES = {"2Y": "2026-11-27", "10Y": "2026-11-27", "30Y": "2026-11-27"}


async def _ok(curve):
    return curve, None


async def _fail(reason):
    return None, reason


def test_crvf_is_registered_so_the_app_can_answer_it():
    assert FunctionRegistry.get("CRVF") is not None


def test_requested_compare_keeps_only_overlay_codes_once():
    assert _requested_compare("EA, jp,ZZ,EA,CA") == ["EA", "JP", "CA"]
    assert _requested_compare(["US", "US", "de"]) == ["US"]
    assert _requested_compare(None) == []


def test_japan_live_curve_is_served_from_the_official_feed(monkeypatch):
    monkeypatch.setattr(cv, "fetch_jgb_curve", lambda: _ok(JGB))
    res = _run(_fn().execute(country="JP"))
    assert res.data.get("status") is None
    assert res.metadata == {"country": "JP", "mode": "sovereign_official",
                            "live": True, "data_mode": "live_official"}
    assert res.sources == ["mof_jgb"]
    assert res.data["summary"]["source_mode"] == "sovereign_official"
    assert "Ministry of Finance" in res.data["summary"]["source_label"]
    assert res.data["summary"]["as_of"] == "2026-11-28"
    assert res.data["summary"]["latest_10y"] == 1.84
    tenors = [row["tenor"] for row in res.data["rows"]]
    assert tenors == ["1Y", "2Y", "10Y", "30Y"]
    assert [row["tenor_years"] for row in res.data["rows"]] == [1.0, 2.0, 10.0, 30.0]
    assert res.data["rows"][0]["yield"] == 0.72
    assert res.data["rows"][0]["as_of"] == "2026-11-28"


def test_missing_tenors_stay_absent_never_zero(monkeypatch):
    monkeypatch.setattr(cv, "fetch_ecb_aaa_curve", lambda: _ok(ECB))
    res = _run(_fn().execute(country="EA"))
    assert [row["tenor"] for row in res.data["rows"]] == ["3M", "2Y", "10Y"]
    assert all(row["yield"] != 0 for row in res.data["rows"])
    assert "1Y" not in {row["tenor"] for row in res.data["rows"]}


def test_euro_area_is_labelled_as_the_ecb_curve_not_germany(monkeypatch):
    monkeypatch.setattr(cv, "fetch_ecb_aaa_curve", lambda: _ok(ECB))
    res = _run(_fn().execute(country="EA"))
    assert "Euro area" in res.data["summary"]["source_label"]
    assert "Germany" not in res.data["summary"]["source_label"]
    assert res.data["rows"][0]["country"] == "EA"


def test_failed_official_feed_is_unavailable_and_substitutes_nothing(monkeypatch):
    monkeypatch.setattr(cv, "fetch_boc_curve", lambda: _fail("Bank of Canada HTTP 503"))
    res = _run(_fn().execute(country="CA"))
    assert res.data["status"] == "provider_unavailable"
    assert res.data["rows"] == []
    assert "Bank of Canada HTTP 503" in res.data["reason"]
    assert "curves" not in res.data
    assert res.metadata["live"] is False


def test_reference_request_for_a_sovereign_curve_is_unavailable_not_a_us_model(monkeypatch):
    monkeypatch.setattr(cv, "fetch_jgb_curve", lambda: _ok(JGB))
    res = _run(_fn().execute(country="JP", reference=True))
    assert res.data["status"] == "provider_unavailable"
    assert res.data["rows"] == []
    assert "computed model exists only for US" in res.data["reason"]


def test_unwired_countries_still_answer_unavailable_without_a_request(monkeypatch):
    calls: list[str] = []

    async def spy():
        calls.append("called")
        return None, "should not run"

    monkeypatch.setattr(cv, "fetch_jgb_curve", spy)
    monkeypatch.setattr(cv, "fetch_ecb_aaa_curve", spy)
    monkeypatch.setattr(cv, "fetch_boc_curve", spy)
    res = _run(_fn().execute(country="DE"))
    assert res.data["status"] == "provider_unavailable"
    assert calls == []


def test_tenor_filter_with_no_match_is_the_empty_state(monkeypatch):
    monkeypatch.setattr(cv, "fetch_jgb_curve", lambda: _ok(JGB))
    res = _run(_fn().execute(country="JP", tenors=["5Y"]))
    assert res.data["status"] == "empty"
    assert res.data["rows"] == []
    assert res.data["summary"]["tenor_filter"] == ["5Y"]


def test_compare_overlays_other_official_curves_next_to_the_primary(monkeypatch):
    monkeypatch.setattr(cv, "fetch_jgb_curve", lambda: _ok(JGB))
    monkeypatch.setattr(cv, "fetch_ecb_aaa_curve", lambda: _ok(ECB))
    res = _run(_fn().execute(country="JP", compare=["EA"]))
    ids = [c["id"] for c in res.data["curves"]]
    assert ids == ["today", "ea-latest"]
    overlay = res.data["curves"][1]
    assert overlay["label"] == "Euro area AAA (ECB) latest"
    assert {p["tenor"]: p["yield"] for p in overlay["points"]} == {"3M": 2.01, "2Y": 2.25, "10Y": 2.72}
    assert res.data["compare_status"] == [
        {"id": "EA", "status": "ok", "tenors": 3, "as_of": "2026-11-28"},
    ]


def test_failed_compare_curve_is_reported_and_left_off_the_chart(monkeypatch):
    monkeypatch.setattr(cv, "fetch_jgb_curve", lambda: _ok(JGB))
    monkeypatch.setattr(cv, "fetch_boc_curve", lambda: _fail("Bank of Canada HTTP 500"))
    res = _run(_fn().execute(country="JP", compare=["CA"]))
    assert [c["id"] for c in res.data["curves"]] == ["today"]
    assert res.data["compare_status"][0]["id"] == "CA"
    assert res.data["compare_status"][0]["status"] == "provider_unavailable"
    assert "Bank of Canada HTTP 500" in res.data["compare_status"][0]["reason"]
    # A failed overlay does not turn the primary live curve into a warning state.
    assert res.metadata["live"] is True


def test_compare_skips_the_primary_curve_itself(monkeypatch):
    monkeypatch.setattr(cv, "fetch_jgb_curve", lambda: _ok(JGB))
    res = _run(_fn().execute(country="JP", compare=["JP"]))
    assert res.data["compare_status"] == []
    assert [c["id"] for c in res.data["curves"]] == ["today"]


def _us_fetch(monkeypatch):
    async def fake_live(fred, client, frames_out=None):
        return dict(US_CURVE), dict(US_DATES), ""

    monkeypatch.setattr(crvf_mod, "_fetch_live_curve", fake_live)


def test_compare_on_the_us_curve_adds_other_countries_to_the_fred_overlay(monkeypatch):
    _us_fetch(monkeypatch)
    monkeypatch.setattr(cv, "fetch_jgb_curve", lambda: _ok(JGB))
    res = _run(_fn().execute(country="US", compare=["JP"]))
    assert res.data["summary"]["source_mode"] == "fred"
    ids = [c["id"] for c in res.data["curves"]]
    assert ids[-1] == "jp-latest"
    assert res.data["compare_status"][0]["status"] == "ok"


def test_us_primary_with_no_compare_keeps_the_fred_overlay_unchanged(monkeypatch):
    _us_fetch(monkeypatch)
    res = _run(_fn().execute(country="US"))
    assert res.data["compare_status"] == []
    assert all(not c["id"].endswith("-latest") for c in res.data["curves"])


def test_jp_primary_can_compare_against_us_fred(monkeypatch):
    _us_fetch(monkeypatch)
    monkeypatch.setattr(cv, "fetch_jgb_curve", lambda: _ok(JGB))
    res = _run(_fn().execute(country="JP", compare=["US"]))
    labels = [c["label"] for c in res.data["curves"]]
    assert labels == ["Japan latest", "United States latest"]
    us_points = res.data["curves"][1]["points"]
    assert {p["tenor"]: p["as_of"] for p in us_points}["10Y"] == "2026-11-27"


def test_each_drawn_curve_names_its_own_publisher(monkeypatch):
    """The overlay must not carry only the primary's label when it draws another publisher's curve."""
    monkeypatch.setattr(cv, "fetch_jgb_curve", lambda: _ok(JGB))
    monkeypatch.setattr(cv, "fetch_ecb_aaa_curve", lambda: _ok(ECB))
    res = _run(_fn().execute(country="JP", compare=["EA"]))
    sources = {c["id"]: c["source"] for c in res.data["curves"]}
    assert sources["today"] == "Japan: Ministry of Finance JGB yields"
    assert sources["ea-latest"] == "Euro area AAA (ECB): ECB AAA government spot curve (Svensson)"


def test_us_snapshot_and_compare_curves_are_labelled_as_fred(monkeypatch):
    """FRED-drawn curves (the compare leg for US, and the snapshot overlay) carry the FRED label."""
    _us_fetch(monkeypatch)
    monkeypatch.setattr(cv, "fetch_jgb_curve", lambda: _ok(JGB))
    res = _run(_fn().execute(country="JP", compare=["US"]))
    by_id = {c["id"]: c for c in res.data["curves"]}
    assert by_id["today"]["source"] == "Japan: Ministry of Finance JGB yields"
    assert by_id["us-latest"]["source"] == "FRED DGS* Treasury curve"
    history = {"10Y": {"2026-11-27": 4.4, "2026-11-28": 4.45}}
    snapshots = crvf_mod._snapshot_curves(history, None)
    assert snapshots and all(c["source"] == "FRED DGS* Treasury curve" for c in snapshots)
