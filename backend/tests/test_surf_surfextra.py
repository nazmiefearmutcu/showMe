"""SURF extra surfaces: OIS basis proxy, country sovereign yields, implied cross-currency basis.

Network is never touched: the FRED adapter is replaced by an in-memory fake, and the
catalogue entries without a free source are checked for honest unavailable states.
"""

from __future__ import annotations

import asyncio

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.misc import _surf_math as m
from showme.engine.functions.misc import surf as surf_mod
from showme.engine.functions.misc.surf import CATALOGUE, SURFFunction


class _FakeSeries:
    def __init__(self, data):
        self.data = data

    async def series(self, sid, start=None):
        import pandas as pd

        values = self.data.get(sid)
        if not values:
            return pd.DataFrame(columns=["value"])
        return pd.DataFrame({"value": list(values.values())}, index=pd.to_datetime(list(values)))


@pytest.fixture
def fake_fred(monkeypatch):
    def install(data):
        monkeypatch.setattr(surf_mod, "fred_with_keyless_fallback", lambda *a, **k: _FakeSeries(data))

    return install


def _run(**params):
    return asyncio.run(SURFFunction().execute(None, **params))


def test_new_surfaces_are_registered_and_listed():
    assert FunctionRegistry.get("SURF") is SURFFunction
    ids = {s["id"] for s in CATALOGUE}
    assert {"ois_basis", "country_yields", "xccy_basis"} <= ids


@pytest.mark.parametrize("sid", ["swaption_vol", "capfloor_vol", "credit_transition", "recovery_rates"])
def test_licensed_only_surfaces_have_no_function_and_name_the_feed(sid):
    entry = next(s for s in CATALOGUE if s["id"] == sid)
    assert entry["tier"] == "unavailable"
    assert entry["views"] == []
    assert entry["function"] is None
    assert entry["needs"]  # names the licensed feed, never hidden


def test_ois_basis_is_treasury_yield_minus_sofr_in_bp_with_gap_rules(fake_fred):
    fake_fred({
        "SOFR": {"2026-01-05": 4.30, "2026-01-06": 4.31},
        "DGS3MO": {"2026-01-02": 4.00, "2026-01-05": 4.02},
        "DGS6MO": {"2025-12-01": 3.90},  # too old for 2026 dates: gap, not zero
    })
    result = _run(surface="ois_basis", days=400)
    payload = result.data
    assert payload["status"] == "ok"
    grid = payload["surface_grid"]
    assert grid["y_labels"] == ["3M bill minus SOFR", "6M bill minus SOFR"]
    dates = grid["x_labels"]
    row = grid["z"][0]
    assert grid["z"][1] == [None, None]  # a stale bill is a gap row, never zeros
    assert row[dates.index("2026-01-05")] == pytest.approx((4.02 - 4.30) * 100)
    assert row[dates.index("2026-01-06")] == pytest.approx((4.02 - 4.31) * 100)
    assert "1M" in payload["missing"] and "1Y" in payload["missing"]
    assert payload["proxy"] is True
    assert any("Proxy" in w for w in result.warnings)
    assert payload["lineage"]["as_of"] == "2026-01-06"


def test_ois_basis_uses_constant_maturity_series_not_discount_basis_bills(monkeypatch):
    requested: list[str] = []

    class _Recorder(_FakeSeries):
        async def series(self, sid, start=None):
            requested.append(sid)
            return await super().series(sid, start=start)

    monkeypatch.setattr(surf_mod, "fred_with_keyless_fallback", lambda *a, **k: _Recorder({}))
    _run(surface="ois_basis")
    assert {"DGS1MO", "DGS3MO", "DGS6MO", "DGS1", "SOFR"} <= set(requested)
    assert not any(s.startswith("DTB") for s in requested)


def test_ois_basis_without_sofr_is_provider_unavailable(fake_fred):
    fake_fred({"DGS3MO": {"2026-01-02": 4.0}})
    payload = _run(surface="ois_basis").data
    assert payload["status"] == "provider_unavailable"
    assert payload["surface_grid"] is None


def test_country_yields_monthly_grid_with_gaps_for_missing_countries(fake_fred):
    fake_fred({
        "DGS10": {"2026-01-02": 4.10, "2026-01-30": 4.20, "2026-02-27": 4.30},
        "IRLTLT01DEM156N": {"2026-01-01": 2.60, "2026-02-01": 2.65},
    })
    payload = _run(surface="country_yields", days=900).data
    assert payload["status"] == "ok"
    grid = payload["surface_grid"]
    assert grid["x_labels"] == ["2026-01", "2026-02"]
    rows = dict(zip(grid["y_labels"], grid["z"]))
    assert rows["United States"] == [pytest.approx(4.20), pytest.approx(4.30)]  # last daily value per month
    assert rows["Germany"] == [pytest.approx(2.60), pytest.approx(2.65)]
    assert "Japan" in payload["missing"]
    assert "Japan" not in grid["y_labels"]  # a missing country is listed, not drawn as zeros
    assert payload["lineage"]["as_of"] == "2026-02-27"
    assert payload["summary"]["source_mode"] == "fred"  # provider series, not a derived value


def test_country_yields_without_any_series_is_provider_unavailable(fake_fred):
    fake_fred({})
    payload = _run(surface="country_yields").data
    assert payload["status"] == "provider_unavailable"


def test_xccy_basis_without_a_forward_is_an_input_error_naming_the_missing_quote():
    payload = _run(surface="xccy_basis", pair="EURUSD").data
    assert payload["status"] == "input_error"
    assert "forward" in payload["missing"]
    assert "3M market forward" in payload["reason"]


def test_xccy_basis_rejects_an_unsupported_pair():
    payload = _run(surface="xccy_basis", pair="XAUUSD", forward="2000").data
    assert payload["status"] == "input_error"


def test_xccy_implied_basis_recovers_the_basis_used_to_build_the_forward():
    t = 91 / 360
    spot, rb, rq, basis = 1.10, 3.5, 4.0, -0.0030
    forward = spot * (1 + rq / 100 * t) / (1 + (rb / 100 + basis) * t)
    result = m.xccy_implied_basis(spot, forward, rb, rq, 91)
    assert result["basis_bp"] == pytest.approx(-30.0, abs=1e-6)
    assert result["deviation"] == pytest.approx(forward - result["cip_forward"])


def test_xccy_implied_basis_is_zero_at_cip_forward():
    cip = 1.10 * (1 + 0.04 * 91 / 360) / (1 + 0.02 * 91 / 360)
    assert m.xccy_implied_basis(1.10, cip, 2.0, 4.0, 91)["basis_bp"] == pytest.approx(0.0, abs=1e-9)


def test_xccy_basis_uses_fred_rates_and_labels_the_result_implied(fake_fred):
    # USD 3M is a bond-equivalent (ACT/365) rate: 4.0 is restated to ACT/360 before CIP.
    usd_360 = 4.0 * 360 / 365
    cip = 1.10 * (1 + usd_360 / 100 * 91 / 360) / (1 + 2.0 / 100 * 91 / 360)
    fake_fred({
        "DEXUSEU": {"2026-01-05": 1.10},
        "IR3TIB01EZM156N": {"2025-12-01": 2.0},
        "DGS3MO": {"2026-01-02": 4.0, "2026-01-05": 4.0},
    })
    payload = _run(surface="xccy_basis", pair="EURUSD", forward=str(cip * 1.0001)).data
    assert payload["status"] == "ok"
    assert payload["market_forward"] == pytest.approx(cip * 1.0001)
    assert payload["basis_bp"] < 0  # a forward above CIP implies a negative base-leg basis
    assert payload["basis_bp"] == pytest.approx(-3.96, abs=0.05)  # 1 bp of forward is about 4 bp of basis at 3M
    assert "implied" in payload["title"].lower() or "implied" in payload["lineage"]["source_label"].lower()
    assert payload["surface_grid"]["x_labels"] == ["2026-01-05"]


def test_xccy_basis_restates_act365_usd_rate_before_computing_basis(fake_fred):
    usd_360 = 4.0 * 360 / 365
    # A forward built from the ACT/365 restated USD rate has zero basis; the raw rate would not.
    forward_at_cip = 1.10 * (1 + usd_360 / 100 * 91 / 360) / (1 + 2.0 / 100 * 91 / 360)
    fake_fred({
        "DEXUSEU": {"2026-01-05": 1.10},
        "IR3TIB01EZM156N": {"2025-12-01": 2.0},
        "DGS3MO": {"2026-01-05": 4.0},
    })
    payload = _run(surface="xccy_basis", pair="EURUSD", forward=repr(forward_at_cip)).data
    assert payload["basis_bp"] == pytest.approx(0.0, abs=1e-6)
    assert payload["quote_rate_act360_pct"] == pytest.approx(usd_360)
    assert payload["base_rate_act360_pct"] == pytest.approx(2.0)  # EUR money-market rate is ACT/360 already
    assert any("ACT/365" in w for w in _run(surface="xccy_basis", pair="EURUSD", forward=repr(forward_at_cip)).warnings)


def test_xccy_basis_for_usdjpy_puts_usd_on_the_base_leg(fake_fred):
    # USD is the base currency here: the basis is added to the USD 3M leg (ACT/365 restated).
    usd_360 = 4.0 * 360 / 365
    jpy_rate = 0.5  # ACT/365 money-market rate, restated to ACT/360 as well
    jpy_360 = jpy_rate * 360 / 365
    t = 91 / 360
    spot = 150.0
    forward = spot * (1 + jpy_360 / 100 * t) / (1 + (usd_360 - 0.20) / 100 * t)  # -20 bp on USD leg
    fake_fred({
        "DEXJPUS": {"2026-01-05": spot},
        "IR3TIB01JPM156N": {"2025-12-01": jpy_rate},
        "DGS3MO": {"2026-01-05": 4.0},
    })
    payload = _run(surface="xccy_basis", pair="USDJPY", forward=repr(forward)).data
    assert payload["status"] == "ok"
    assert payload["basis_bp"] == pytest.approx(-20.0, abs=1e-6)


def test_policy_path_reports_implied_move_against_the_front_contract(monkeypatch):
    import datetime as _dt

    import numpy as np
    import pandas as pd

    rng = np.random.default_rng(3)
    idx = pd.bdate_range("2026-10-01", periods=10)
    today = _dt.datetime.now(_dt.UTC).date()
    months = surf_mod.m.contract_months(today, 12)
    y0, mo0, lbl0 = months[0]
    y1, mo1, lbl1 = months[1]
    sym0 = surf_mod.m.contract_symbol("ZQ", surf_mod.POLICY_ROOTS["ZQ"], y0, mo0)
    sym1 = surf_mod.m.contract_symbol("ZQ", surf_mod.POLICY_ROOTS["ZQ"], y1, mo1)
    closes = {
        sym0: pd.Series(95.5 + rng.normal(0, 0.001, 10), index=idx),
        sym1: pd.Series(95.25 + rng.normal(0, 0.001, 10), index=idx),
    }
    monkeypatch.setattr(surf_mod, "download_closes", lambda symbols, days, timeout: {s: closes[s] for s in symbols if s in closes})
    payload = _run(surface="policy_path").data
    assert payload["status"] == "ok"
    moves = payload["implied_move_bp"]
    assert payload["implied_move_base"] == f"ZQ {lbl0}"
    assert moves[f"ZQ {lbl0}"] == pytest.approx(0.0, abs=1e-6)
    assert moves[f"ZQ {lbl1}"] == pytest.approx(25.0, abs=0.5)  # price 95.25 vs 95.50 is 25 bp higher in rate


@pytest.fixture(autouse=True)
def _offline_bis(monkeypatch):
    """The BIS CBPOL overlay never touches the network in tests."""
    from showme.engine.functions.macro import btmm

    def offline(timeout, force_refresh=False):
        raise OSError("BIS CBPOL offline in tests")

    monkeypatch.setattr(btmm, "_fetch_rows", offline)
