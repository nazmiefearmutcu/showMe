"""Completion pass for the geo maritime and trade-policy panes (cmpgeo).

Network is always mocked: AISStream and GTA are replaced by fakes, nothing is fetched.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.maritime import aisstream
from showme.engine.data_sources.trade import gta
from showme.engine.functions.geo import vsl
from showme.engine.functions.trade import tpcl as tpcl_mod
from showme.engine.services import trade_policy_calcs as calcs
from showme.manifest.seeds import tpcl_seed

NOW = datetime(2026, 11, 29, 12, 0, 0, tzinfo=timezone.utc)


@pytest.fixture(autouse=True)
def _isolate(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db = tmp_path / "maritime.sqlite3"
    monkeypatch.setattr(vsl, "_db_path", lambda: db)
    monkeypatch.setattr(vsl, "_snapshot_cache", {"at": 0.0, "key": None, "meta": None})
    monkeypatch.delenv(aisstream.KEY_ENV, raising=False)
    monkeypatch.delenv(gta.KEY_ENV, raising=False)
    yield db


def _run(coro):
    return asyncio.run(coro)


def _ts(minutes_ago: int) -> str:
    return (datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)).strftime("%Y-%m-%dT%H:%M:%SZ")


# --- maritime: IMO lookup with a live query on a cold cache ----------------------------


def test_imo_lookup_cold_cache_runs_one_live_listen_and_finds_the_vessel(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv(aisstream.KEY_ENV, "test-key")
    calls: list[tuple] = []

    async def fake(key, bbox, *, seconds, max_messages=5000, connect=None):
        calls.append((key, bbox, seconds))
        return aisstream.SnapshotResult(
            positions=[{"mmsi": 211000001, "ts": _ts(1), "lat": 51.9, "lon": 4.1, "sog": 5.0,
                        "cog": 90.0, "heading": None}],
            statics=[{"mmsi": 211000001, "imo": 9321483, "name": "EXAMPLE TANKER",
                      "destination": "ROTTERDAM", "ship_type": 80}],
            messages=4,
        )

    monkeypatch.setattr(aisstream, "read_snapshot", fake)
    res = _run(vsl.VSLFunction().execute(view="lookup", imo="9321483"))
    d = res.data
    assert d["status"] == "ok"
    assert [v["name"] for v in d["vessels"]] == ["EXAMPLE TANKER"]
    assert d["not_found"] == []
    assert d["live_query"]["status"] == "ok"
    assert d["live_query"]["messages"] == 4
    assert calls == [("test-key", None, 20)]


def test_imo_lookup_unseen_identifier_is_not_found_with_listen_window_named(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv(aisstream.KEY_ENV, "test-key")

    async def fake(key, bbox, *, seconds, max_messages=5000, connect=None):
        return aisstream.SnapshotResult(messages=10)

    monkeypatch.setattr(aisstream, "read_snapshot", fake)
    d = _run(vsl.VSLFunction().execute(view="lookup", imo="9999999")).data
    assert d["not_found"] == ["9999999"]
    assert d["vessels"] == []
    assert d["status"] == "empty"
    assert d["live_query"]["status"] == "ok"
    assert any("20-second AIS listen" in n for n in d["notes"])


def test_imo_lookup_provider_error_with_nothing_stored_is_provider_unavailable(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv(aisstream.KEY_ENV, "test-key")

    async def fail(key, bbox, *, seconds, max_messages=5000, connect=None):
        return aisstream.SnapshotResult(error="ConnectionRefusedError: no route")

    monkeypatch.setattr(aisstream, "read_snapshot", fail)
    d = _run(vsl.VSLFunction().execute(view="lookup", imo="9321483")).data
    assert d["status"] == "provider_unavailable"
    assert "no route" in (d["reason"] or "")
    assert d["not_found"] == ["9321483"]


def test_imo_lookup_without_key_makes_no_connection(monkeypatch: pytest.MonkeyPatch):
    def boom(*a, **k):
        raise AssertionError("no connection without a key")

    monkeypatch.setattr(aisstream, "read_snapshot", boom)
    d = _run(vsl.VSLFunction().execute(view="lookup", imo="9321483")).data
    assert d["status"] == "key_missing"
    assert "live_query" not in d


# --- maritime: last-message freshness per source ---------------------------------------


def test_fleet_source_reports_last_message_timestamp_and_age(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv(aisstream.KEY_ENV, "test-key")
    last = _ts(3)

    async def fake(key, bbox, *, seconds, max_messages=5000, connect=None):
        return aisstream.SnapshotResult(
            positions=[{"mmsi": 211000001, "ts": _ts(10), "lat": 51.9, "lon": 4.1, "sog": 5.0,
                        "cog": 90.0, "heading": None},
                       {"mmsi": 538000002, "ts": last, "lat": 1.2, "lon": 103.8, "sog": 0.0,
                        "cog": 90.0, "heading": None}],
            messages=2,
        )

    monkeypatch.setattr(aisstream, "read_snapshot", fake)
    d = _run(vsl.VSLFunction().execute(view="fleet")).data
    src = next(s for s in d["sources"] if s["id"] == "aisstream")
    assert src["last_position_utc"] == last
    assert 2.5 <= src["position_age_min"] <= 3.6
    assert src["messages"] == 2


def test_fleet_source_last_message_is_null_when_no_position_arrived(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv(aisstream.KEY_ENV, "test-key")

    async def fake(key, bbox, *, seconds, max_messages=5000, connect=None):
        return aisstream.SnapshotResult(messages=0)

    monkeypatch.setattr(aisstream, "read_snapshot", fake)
    d = _run(vsl.VSLFunction().execute(view="fleet")).data
    src = next(s for s in d["sources"] if s["id"] == "aisstream")
    assert src["last_position_utc"] is None
    assert src["position_age_min"] is None


def test_age_helper_returns_none_for_unreadable_timestamp():
    assert vsl._age_min("not-a-time", NOW) is None
    assert vsl._age_min(None, NOW) is None


# --- trade policy calculators ------------------------------------------------------------


def test_trade_openness_is_trade_over_gdp_in_percent():
    d = calcs.trade_openness(500, 2000)
    assert d["status"] == "ok"
    assert d["trade_to_gdp_pct"] == 25.0


def test_trade_openness_needs_both_inputs_and_never_defaults_gdp():
    d = calcs.trade_openness(500, None)
    assert d["status"] == "needs_input"
    assert d["missing"] == ["gdp_usd"]
    assert calcs.trade_openness(500, 0)["status"] == "input_error"


def test_viner_switch_with_diversion_loss_and_creation_gain():
    # ratio 1.1 <= 1 + 0.20 -> switch. Diversion V_B*(r-1)=100, revenue -t*V_B=-200, creation 0.5*500*0.2=50.
    d = calcs.viner(1000, 1.1, 20, 500, 20)
    assert d["status"] == "ok"
    assert d["switch_to_member"] is True
    assert d["diversion_cost_usd"] == pytest.approx(100.0)
    assert d["tariff_revenue_change_usd"] == pytest.approx(-200.0)
    assert d["trade_creation_gain_usd"] == pytest.approx(50.0)
    assert d["net_welfare_usd"] == pytest.approx(-50.0)


def test_viner_no_switch_when_member_is_too_expensive_for_the_tariff():
    d = calcs.viner(1000, 1.3, 20, 0, 0)
    assert d["switch_to_member"] is False
    assert d["diversion_cost_usd"] == 0.0
    assert d["tariff_revenue_change_usd"] == 0.0


def test_viner_cheaper_member_is_a_resource_saving_not_a_diversion_loss():
    d = calcs.viner(1000, 0.9, 10, 0, 0)
    assert d["switch_to_member"] is True
    assert d["resource_saving_usd"] == pytest.approx(100.0)
    assert d["diversion_cost_usd"] == 0.0


def test_viner_missing_domestic_premium_leaves_creation_null_not_zero():
    d = calcs.viner(1000, 1.1, 20, 500, None)
    assert d["trade_creation_gain_usd"] is None
    assert d["net_welfare_usd"] is None
    assert d["notes"] and "null" in d["notes"][-1]


def test_viner_rejects_nonpositive_cost_ratio():
    assert calcs.viner(1000, 0, 10, 0, 0)["status"] == "input_error"


def test_quota_gives_price_rise_tariff_equivalent_and_rent():
    # cut 20% with elasticity 2: M1=800, dP=0.2/2=10%, rent=0.1*800=80.
    d = calcs.quota(1000, 2, 20)
    assert d["status"] == "ok"
    assert d["imports_after_usd"] == 800.0
    assert d["price_rise_pct"] == 10.0
    assert d["tariff_equivalent_pct"] == 10.0
    assert d["quota_rent_usd"] == 80.0


def test_quota_pass_through_below_one_raises_tariff_equivalent():
    d = calcs.quota(1000, 2, 20, 0.5)
    assert d["tariff_equivalent_pct"] == 20.0
    assert d["inputs"][-1]["source"] == "user"


def test_quota_assumes_full_pass_through_and_labels_it():
    d = calcs.quota(1000, 2, 20)
    assert [i for i in d["inputs"] if i["key"] == "pass_through"][0]["source"] == "assumption"


def test_quota_cut_must_be_strictly_between_zero_and_hundred():
    assert calcs.quota(1000, 2, 0)["status"] == "input_error"
    assert calcs.quota(1000, 2, 100)["status"] == "input_error"


def test_subsidy_fiscal_cost_and_deadweight_loss():
    # V1 = 1000*(1+2*0.1)=1200; fiscal = 0.1*1200 = 120; DWL = 0.5*0.01*2*1000 = 10.
    d = calcs.subsidy(1000, 2, 10)
    assert d["status"] == "ok"
    assert d["output_after_usd"] == 1200.0
    assert d["fiscal_cost_usd"] == 120.0
    assert d["deadweight_loss_usd"] == 10.0


def test_subsidy_zero_rate_changes_nothing():
    d = calcs.subsidy(1000, 2, 0)
    assert d["output_change_usd"] == 0.0
    assert d["fiscal_cost_usd"] == 0.0
    assert d["deadweight_loss_usd"] == 0.0


def test_subsidy_needs_supply_elasticity_and_does_not_assume_one():
    d = calcs.subsidy(1000, None, 10)
    assert d["status"] == "needs_input"
    assert d["missing"] == ["supply_elasticity"]


def test_ntb_runs_ad_valorem_equivalent_through_the_tariff_arithmetic():
    d = calcs.ntb(1000, 2, 10)
    assert d["status"] == "ok"
    assert d["scenario"]["imports_after_usd"] == 800.0
    assert d["scenario"]["import_change_pct"] == -20.0


def test_tpcl_dispatches_by_mode_and_defaults_to_tariff(monkeypatch: pytest.MonkeyPatch):
    async def run(**kw):
        return await tpcl_mod.TPCLFunction().execute(**kw)

    default = _run(run(import_value_usd=1000, tariff_pct=10, elasticity=1.5))
    assert default.data["mode"] == "tariff"
    assert default.data["status"] == "ok"
    assert default.metadata["model"] == "small_country_partial_equilibrium"

    gdp = _run(run(mode="trade_gdp", trade_usd=500, gdp_usd=2000))
    assert gdp.data["trade_to_gdp_pct"] == 25.0
    assert gdp.metadata["model"] == "trade_openness_ratio"

    sub = _run(run(mode="subsidy", output_value_usd=1000, supply_elasticity=2, subsidy_pct=10))
    assert sub.data["fiscal_cost_usd"] == 120.0


def test_tpcl_unknown_mode_is_input_error_not_a_default():
    res = _run(tpcl_mod.TPCLFunction().execute(mode="bogus"))
    assert res.data["status"] == "input_error"
    assert "mode must be one of" in res.data["reason"]


def test_tpcl_is_still_registered_after_adding_modes():
    assert FunctionRegistry.get("TPCL") is not None


def test_tpcl_seed_exposes_mode_select_with_every_mode_and_no_forced_required_inputs():
    inputs = {spec.name: spec for spec in tpcl_seed.tpcl.inputs}
    assert inputs["mode"].options == ["tariff", "trade_gdp", "viner", "quota", "subsidy", "ntb"]
    assert inputs["mode"].required is True
    for name in ("import_value_usd", "tariff_pct", "elasticity"):
        assert inputs[name].required is False


# --- GTA feed: links are http(s) only -------------------------------------------------------


def test_gta_normalise_drops_non_http_source_links():
    assert gta.normalise({"source": "javascript:alert(1)"})["source_url"] is None
    assert gta.normalise({"source": "data:text/html,x"})["source_url"] is None
    ok = gta.normalise({"source": "https://www.example.org/measure/1"})
    assert ok["source_url"] == "https://www.example.org/measure/1"


def test_gta_normalise_keeps_absent_link_null():
    assert gta.normalise({})["source_url"] is None


def test_viner_missing_creation_volume_is_null_not_zero_and_tagged_missing():
    d = calcs.viner(1000, 1.1, 20, None, 20)
    assert d["status"] == "ok"
    assert d["trade_creation_gain_usd"] is None
    assert d["net_welfare_usd"] is None
    assert {"key": "creation_volume_usd", "value": None, "source": "missing"} in d["inputs"]
    assert "creation volume not given" in d["notes"][-1].lower()


def test_viner_without_switch_creates_no_trade_so_creation_is_a_true_zero():
    d = calcs.viner(1000, 1.3, 20, 500, 20)
    assert d["switch_to_member"] is False
    assert d["trade_creation_gain_usd"] == 0.0
    assert d["net_welfare_usd"] == 0.0


def test_viner_without_switch_and_no_inputs_for_creation_still_reports_zero_creation():
    d = calcs.viner(1000, 1.3, 20, None, None)
    assert d["switch_to_member"] is False
    assert d["trade_creation_gain_usd"] == 0.0


def test_subscription_splits_an_antimeridian_box_into_two_boxes():
    sub = aisstream.build_subscription("k", (-10.0, 170.0, 10.0, -170.0))
    assert sub["BoundingBoxes"] == [
        [[-10.0, 170.0], [10.0, 180.0]],
        [[-10.0, -180.0], [10.0, -170.0]],
    ]


def test_subscription_plain_box_is_one_box_and_no_box_is_global():
    assert aisstream.build_subscription("k", (1.0, 2.0, 3.0, 4.0))["BoundingBoxes"] == [
        [[1.0, 2.0], [3.0, 4.0]]
    ]
    assert len(aisstream.build_subscription("k", None)["BoundingBoxes"]) == 1
