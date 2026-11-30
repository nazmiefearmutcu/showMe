"""SURF handler: registration, catalogue, dispatch, honesty states and CSV import.

The network is never touched: ``download_closes`` (yfinance) and the FRED adapter
are replaced by in-memory fakes.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime

import numpy as np
import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.misc import surf as surf_mod
from showme.engine.functions.misc.surf import CATALOGUE, SURFFunction


def test_surf_is_registered_in_function_registry():
    assert FunctionRegistry.get("SURF") is not None
    assert FunctionRegistry.get("SURF") is SURFFunction


def _run(**params):
    fn = SURFFunction()
    return asyncio.run(fn.execute(None, **params))


def _closes(days: int = 120, start: float = 100.0, drift: float = 0.0005, seed: int = 11) -> pd.Series:
    rng = np.random.default_rng(seed)
    idx = pd.bdate_range("2020-01-01", periods=days)
    values = start * np.exp(np.cumsum(drift + rng.normal(0, 0.01, days)))
    return pd.Series(values, index=idx, dtype=float)


class FakeDownloader:
    """Maps symbol -> close series. Missing symbols are simply absent."""

    def __init__(self, data: dict[str, pd.Series]):
        self.data = data
        self.calls: list[list[str]] = []

    def __call__(self, symbols, days, timeout):
        self.calls.append(list(symbols))
        return {s: self.data[s] for s in symbols if s in self.data}


class FakeFredSeries:
    def __init__(self, data: dict[str, dict[str, float]]):
        self.data = data

    async def series(self, sid, start=None):
        values = self.data.get(sid)
        if not values:
            return pd.DataFrame(columns=["value"])
        idx = pd.to_datetime(list(values))
        return pd.DataFrame({"value": list(values.values())}, index=idx)


@pytest.fixture
def fake_fred(monkeypatch):
    def install(data):
        monkeypatch.setattr(surf_mod, "fred_with_keyless_fallback", lambda *a, **k: FakeFredSeries(data))
    return install


@pytest.fixture
def fake_download(monkeypatch):
    def install(data):
        downloader = FakeDownloader(data)
        monkeypatch.setattr(surf_mod, "download_closes", downloader)
        return downloader
    return install


# ----------------------------------------------------------- catalogue


def test_catalogue_lists_every_category_with_tier_and_views():
    result = _run()
    data = result.data
    assert data["status"] == "ok"
    assert data["categories"] == ["Volatility", "Rates", "Credit", "Commodities", "FX", "Risk", "Custom"]
    by_id = {s["id"]: s for s in data["surfaces"]}
    assert by_id["oas"]["tier"] == "live"
    assert by_id["oas"]["views"] == ["3d", "heat", "lines", "table"]
    assert by_id["custom_csv"]["tier"] == "user"
    assert by_id["cds_curve"]["tier"] == "unavailable"
    assert by_id["cds_curve"]["needs"]  # names the licensed feed, never hidden
    assert sum(len(g["surfaces"]) for g in data["groups"]) == len(CATALOGUE)


def test_catalogue_counts_match_tiers():
    counts = _run().data["counts"]
    assert counts["unavailable"] == sum(1 for s in CATALOGUE if s["tier"] == "unavailable")


def test_unknown_surface_is_input_error_not_crash():
    result = _run(surface="does_not_exist")
    assert result.data["status"] == "input_error"
    assert "catalogue" in " ".join(result.data["next_actions"])


# ----------------------------------------------------------- OAS (FRED)


def test_oas_grid_is_in_basis_points_with_gaps_for_missing_ratings(fake_fred):
    fake_fred({
        "BAMLC0A1CAAA": {"2026-01-02": 0.80, "2026-01-05": 0.82},
        "BAMLH0A3HYC": {"2026-01-02": 8.5},
    })
    result = _run(surface="oas", days=400)
    data = result.data
    assert data["status"] == "ok"
    grid = data["surface_grid"]
    assert grid["y_labels"] == surf_mod.OAS_RATINGS
    assert grid["z"][0][0] == pytest.approx(80.0)
    assert grid["z"][1] == [None, None]  # AA has no data: a gap row, not zeros
    assert "AA" in data["missing"]
    assert data["lineage"]["sources"] == ["fred"]
    assert data["lineage"]["as_of"] == "2026-01-05"


def test_oas_provider_down_is_provider_unavailable_with_no_numbers(fake_fred):
    fake_fred({})
    result = _run(surface="oas")
    assert result.data["status"] == "provider_unavailable"
    assert result.data["surface_grid"] is None
    assert result.data["reason"]
    assert result.data["lineage"]["fetch_log"]


# ----------------------------------------------------------- futures


def test_forward_curve_marks_missing_contract_months_as_gaps(fake_download, monkeypatch):
    import datetime as _dt

    class _Frozen(_dt.datetime):
        @classmethod
        def now(cls, tz=None):
            return _dt.datetime(2026, 11, 5, tzinfo=tz)

    monkeypatch.setattr(surf_mod, "datetime", _Frozen)
    idx = pd.bdate_range("2026-10-20", periods=12)
    data = {
        "CLF27.NYM": pd.Series(np.linspace(70, 71, 12), index=idx),
        "CLG27.NYM": pd.Series(np.linspace(71, 72, 12), index=idx),
    }
    fake_download(data)
    result = _run(surface="forward_curve", root="CL")
    payload = result.data
    assert payload["status"] == "ok"
    assert "Dec 26" in payload["missing_contracts"]
    assert payload["structure"] in {"contango", "backwardation", "flat"}
    grid = payload["surface_grid"]
    assert grid["z"][-1].count(None) > 0


def test_forward_curve_bad_root_is_input_error():
    result = _run(surface="forward_curve", root="ZZ")
    assert result.data["status"] == "input_error"


def test_crack_spread_uses_three_legs_and_reports_21d_average(fake_download):
    idx = pd.bdate_range("2026-01-01", periods=60)
    legs = {
        "RB=F": pd.Series(np.full(60, 2.0), index=idx),
        "HO=F": pd.Series(np.full(60, 2.2), index=idx),
        "CL=F": pd.Series(np.full(60, 70.0), index=idx),
    }
    fake_download(legs)
    result = _run(surface="crack_crush", spread="crack321", days=400)
    payload = result.data
    assert payload["status"] == "ok"
    expected = (2 * 2.0 * 42 + 2.2 * 42) / 3 - 70.0
    assert payload["surface_grid"]["z"][0][-1] == pytest.approx(expected)
    assert payload["surface_grid"]["y_labels"][1] == "21D average"
    assert payload["surface_grid"]["z"][1][0] is None  # first 20 days have no full average


def test_crack_with_missing_leg_is_provider_unavailable(fake_download):
    idx = pd.bdate_range("2026-01-01", periods=30)
    fake_download({"RB=F": pd.Series(np.ones(30), index=idx), "CL=F": pd.Series(np.ones(30), index=idx)})
    result = _run(surface="crack_crush", spread="crack321")
    assert result.data["status"] == "provider_unavailable"
    assert "HO=F" in result.data["missing"]


def test_realised_vol_returns_window_by_date_grid(fake_download):
    fake_download({"CL=F": _closes(300)})
    result = _run(surface="realised_vol", root="CL")
    payload = result.data
    assert payload["status"] == "ok"
    assert payload["surface_grid"]["y_labels"] == ["21D", "63D", "126D"]
    assert payload["unit"] == "%"
    assert set(payload["latest"]) == {"21D", "63D", "126D"}


def test_policy_path_uses_implied_rate_from_price(fake_download):
    rng = np.random.default_rng(5)
    idx = pd.bdate_range("2026-10-01", periods=40)
    today = datetime.now(UTC).date()
    y, mo, _label = surf_mod.m.contract_months(today, 12)[0]
    sym = surf_mod.m.contract_symbol("ZQ", surf_mod.POLICY_ROOTS["ZQ"], y, mo)
    fake_download({sym: pd.Series(95.5 + rng.normal(0, 0.01, 40), index=idx)})
    payload = _run(surface="policy_path").data
    assert payload["status"] == "ok"
    row = payload["surface_grid"]["z"][0]
    assert row[-1] == pytest.approx(4.5, abs=0.1)
    assert payload["missing"]  # the other listed contracts are gaps, and named


# ----------------------------------------------------------- FX


def test_fx_forward_points_use_cip_and_name_rate_sources(fake_fred):
    dates = pd.bdate_range("2026-01-01", periods=80)
    day_keys = [d.date().isoformat() for d in dates]
    spot = {d: 1.10 for d in day_keys}
    data = {
        "DEXUSEU": spot,
        "DGS3MO": {d: 4.0 for d in day_keys},
        "IR3TIB01EZM156N": {d: 2.0 for d in day_keys},
    }
    fake_fred(data)
    result = _run(surface="fx_forward_points", days=400)
    payload = result.data
    assert payload["status"] == "ok"
    assert "EURUSD" in payload["surface_grid"]["y_labels"]
    eur_row = payload["surface_grid"]["y_labels"].index("EURUSD")
    value = payload["surface_grid"]["z"][eur_row][-1]
    # quote USD 4% over base EUR 2%: forward above spot -> positive points
    assert value is not None and value > 0
    assert "rate_series" in payload
    assert payload["lineage"]["sources"] == ["fred"]
    # pairs with no series are listed as missing, never zero rows
    assert "USDJPY" in payload["missing"]


# ----------------------------------------------------------- risk


def test_basket_var_historical_and_parametric_and_method_switch(fake_download):
    closes = {"SPY": _closes(900, seed=1), "TLT": _closes(900, seed=2)}
    fake_download(closes)
    hist = _run(surface="basket_var", symbols="SPY,TLT", method="historical")
    para = _run(surface="basket_var", symbols="SPY,TLT", method="parametric")
    assert hist.data["status"] == "ok"
    assert hist.data["surface_grid"]["y_labels"] == ["90%", "95%", "99%"]
    assert hist.data["surface_grid"] != para.data["surface_grid"]
    assert para.data["method"] == "parametric"
    assert all(v is not None and v > 0 for v in hist.data["surface_grid"]["z"][1])


def test_basket_var_no_history_is_provider_unavailable(fake_download):
    fake_download({})
    result = _run(surface="basket_var", symbols="SPY")
    assert result.data["status"] == "provider_unavailable"
    assert result.data["surface_grid"] is None


def test_rolling_beta_benchmark_and_grid_shape(fake_download):
    bench = _closes(600, seed=3)
    asset = bench * 1.2
    fake_download({"SPY": bench, "QQQ": asset})
    result = _run(surface="rolling_beta", symbols="QQQ", benchmark="SPY")
    payload = result.data
    assert payload["status"] == "ok"
    assert payload["surface_grid"]["y_labels"] == ["21D", "63D", "126D", "252D"]
    assert payload["benchmark"] == "SPY"
    assert payload["latest"]["63D"] == pytest.approx(1.0, abs=0.05)


def test_rolling_drawdown_grid_and_worst_values(fake_download):
    fake_download({"SPY": _closes(500, seed=4), "TLT": _closes(500, seed=5)})
    result = _run(surface="rolling_drawdown", symbols="SPY,TLT")
    payload = result.data
    assert payload["status"] == "ok"
    assert payload["surface_grid"]["y_labels"] == ["21D", "63D", "126D", "252D"]
    assert all(v <= 0 for row in payload["surface_grid"]["z"] for v in row if v is not None)
    assert "adjusted" in payload["price_basis"]


def test_pca_returns_loadings_and_explained_variance(fake_download):
    base = _closes(300, seed=6)
    fake_download({"A": base, "B": base * 1.01, "C": _closes(300, seed=7)})
    result = _run(surface="pca", symbols="A,B,C")
    payload = result.data
    assert payload["status"] == "ok"
    assert len(payload["explained"]) == 3
    assert sum(payload["explained"]) == pytest.approx(1.0)
    assert payload["surface_grid"]["y_labels"] == ["A", "B", "C"]


def test_stress_pnl_requires_positions_and_gaps_unpriced(fake_download):
    result = _run(surface="stress_pnl", positions="")
    assert result.data["status"] == "input_error"
    fake_download({"SPY": _closes(300, seed=8)})
    priced = _run(surface="stress_pnl", positions="SPY:10000,ZZZ:5000", benchmark="SPY")
    payload = priced.data
    assert payload["status"] == "ok"
    row = payload["surface_grid"]["z"][0]
    assert row[0] is not None
    assert row[1] is None  # no history for ZZZ: a gap, never zero
    assert "ZZZ" in payload["missing"]
    assert payload["betas"]["SPY"] == pytest.approx(1.0, abs=0.05)
    assert payload["totals"]["Benchmark -10%"] is not None


def test_stress_pnl_custom_shock_adds_a_scenario(fake_download):
    fake_download({"SPY": _closes(300, seed=8)})
    payload = _run(surface="stress_pnl", positions="SPY:1000", benchmark="SPY", custom_shock=-0.15).data
    assert any(name.startswith("Custom") for name in payload["totals"])


# ----------------------------------------------------------- custom CSV


def test_custom_csv_is_labelled_user_csv_and_keeps_gaps():
    text = "strike,dte,iv\n100,30,0.20\n110,30,0.22\n100,60,0.25\n"
    result = _run(surface="custom_csv", csv_text=text)
    payload = result.data
    assert payload["status"] == "ok"
    assert payload["lineage"]["sources"] == ["user_csv"]
    assert payload["lineage"]["source_label"].startswith("USER CSV")
    assert payload["surface_grid"]["z"][1][1] is None
    assert payload["preview"]


def test_custom_csv_invalid_reports_lines_without_grid():
    result = _run(surface="custom_csv", csv_text="strike,dte,iv\n100,30,abc\n")
    payload = result.data
    assert payload["status"] == "input_error"
    assert payload["errors"][0]["line"] == 2


def test_custom_csv_empty_is_input_error():
    assert _run(surface="custom_csv", csv_text="").data["status"] == "input_error"


def test_provider_exception_becomes_provider_unavailable(monkeypatch):
    def boom(*a, **k):
        raise RuntimeError("network down")

    monkeypatch.setattr(surf_mod, "download_closes", boom)
    result = _run(surface="realised_vol", root="CL")
    assert result.data["status"] == "provider_unavailable"


def test_pca_reports_the_as_of_date_of_its_returns(fake_download):
    base = _closes(300, seed=6)
    fake_download({"A": base, "B": base * 1.01, "C": _closes(300, seed=7)})
    payload = _run(surface="pca", symbols="A,B,C").data
    assert payload["lineage"]["as_of"] == str(base.index[-1].date())


def test_each_symbol_is_fetched_alone_with_its_own_log_row(fake_download):
    base = _closes(120, seed=3)
    downloader = fake_download({"A": base, "B": base * 1.02})
    payload = _run(surface="pca", symbols="A,B,ZZZ").data
    # One download per symbol, so each log row times only its own fetch.
    assert sorted(call[0] for call in downloader.calls) == ["A", "B", "ZZZ"]
    log = {row["target"]: row for row in payload["lineage"]["fetch_log"]}
    assert set(log) == {"A", "B", "ZZZ"}
    assert log["A"]["ok"] is True and log["A"]["rows"] == len(base)
    assert log["ZZZ"]["ok"] is False and log["ZZZ"]["rows"] == 0
    assert log["ZZZ"]["error"] == "no data"


def test_payload_mirrors_as_of_and_points_at_top_level(fake_download):
    base = _closes(300, seed=6)
    fake_download({"A": base, "B": base * 1.01, "C": _closes(300, seed=7)})
    payload = _run(surface="pca", symbols="A,B,C").data
    assert payload["as_of"] == payload["lineage"]["as_of"]
    assert payload["points"] == payload["lineage"]["rows"]


@pytest.fixture(autouse=True)
def _offline_bis(monkeypatch):
    """The BIS CBPOL overlay never touches the network in tests."""
    from showme.engine.functions.macro import btmm

    def offline(timeout, force_refresh=False):
        raise OSError("BIS CBPOL offline in tests")

    monkeypatch.setattr(btmm, "_fetch_rows", offline)


def test_policy_path_overlays_bis_cbpol_us_policy_rate(fake_download, monkeypatch):
    from showme.engine.functions.macro import btmm

    rng = np.random.default_rng(5)
    idx = pd.bdate_range("2026-10-01", periods=40)
    today = datetime.now(UTC).date()
    y, mo, _label = surf_mod.m.contract_months(today, 12)[0]
    sym = surf_mod.m.contract_symbol("ZQ", surf_mod.POLICY_ROOTS["ZQ"], y, mo)
    fake_download({sym: pd.Series(95.5 + rng.normal(0, 0.01, 40), index=idx)})
    history = [
        {"date": "2026-10-01", "policy_rate": 4.25, "country_code": "US"},
        {"date": "2026-10-02", "policy_rate": 4.5, "country_code": "US"},
    ]
    rows = [{"country_code": "EU", "history": [{"date": "2026-10-02", "policy_rate": 2.0}]},
            {"country_code": "US", "history": history}]
    monkeypatch.setattr(btmm, "_fetch_rows", lambda timeout, force_refresh=False: (rows, "live_official"))
    payload = _run(surface="policy_path").data
    overlay = payload["cbpol_overlay"]
    assert overlay["status"] == "ok"
    assert overlay["series"] == [{"date": "2026-10-01", "rate": 4.25}, {"date": "2026-10-02", "rate": 4.5}]
    assert overlay["as_of"] == "2026-10-02"
    assert "BIS CBPOL" in payload["lineage"]["sources"]


def test_policy_path_names_bis_failure_and_never_draws_a_constant(fake_download, monkeypatch):
    from showme.engine.functions.macro import btmm

    rng = np.random.default_rng(5)
    idx = pd.bdate_range("2026-10-01", periods=40)
    today = datetime.now(UTC).date()
    y, mo, _label = surf_mod.m.contract_months(today, 12)[0]
    sym = surf_mod.m.contract_symbol("ZQ", surf_mod.POLICY_ROOTS["ZQ"], y, mo)
    fake_download({sym: pd.Series(95.5 + rng.normal(0, 0.01, 40), index=idx)})

    def boom(timeout, force_refresh=False):
        raise OSError("bis down")

    monkeypatch.setattr(btmm, "_fetch_rows", boom)
    payload = _run(surface="policy_path").data
    assert payload["status"] == "ok"
    overlay = payload["cbpol_overlay"]
    assert overlay["status"] == "unavailable"
    assert overlay["series"] == []
    assert "bis down" in overlay["reason"]
    assert "BIS CBPOL unavailable" in payload["lineage"]["fetch_log"][-1]["error"]
    assert "BIS CBPOL" not in payload["lineage"]["sources"]


# ----------------------------------------------------------- realised vol by root


def _recent_closes(days: int = 300, seed: int = 11, lag_days: int = 0) -> pd.Series:
    """Business-day closes ending ``lag_days`` before today, so they are not stale."""
    base = _closes(days, seed=seed)
    end = pd.Timestamp.now().normalize() - pd.Timedelta(days=lag_days)
    return pd.Series(base.values, index=pd.bdate_range(end=end, periods=days), dtype=float)


def test_realised_vol_roots_is_registered_in_catalogue_as_computed_heat_and_table():
    entry = {s["id"]: s for s in CATALOGUE}["realised_vol_roots"]
    assert entry["tier"] == "computed"
    assert entry["function"] == "SURF"
    assert entry["views"] == ["heat", "table"]
    assert entry["source"].startswith("Yahoo")
    assert surf_mod.REALISED_ROOTS == ("CL", "NG", "GC", "ZC", "ZS", "RB", "HO")


def test_realised_vol_roots_builds_root_by_window_grid_with_missing_root_as_gap(fake_download):
    roots = {root: _recent_closes(300, seed=20 + i) for i, root in enumerate(surf_mod.REALISED_ROOTS) if root != "HO"}
    downloader = fake_download({f"{root}=F": series for root, series in roots.items()})
    result = _run(surface="realised_vol_roots")
    payload = result.data
    assert payload["status"] == "ok"
    grid = payload["surface_grid"]
    assert grid["x_labels"] == ["21D", "63D", "126D"]
    assert grid["y_labels"] == list(surf_mod.REALISED_ROOTS)
    assert payload["missing"] == ["HO"]
    ho_row = grid["y_labels"].index("HO")
    assert grid["z"][ho_row] == [None, None, None]  # a gap row, never zeros
    cl_row = grid["y_labels"].index("CL")
    assert all(v is not None and v > 0 for v in grid["z"][cl_row])
    assert payload["unit"] == "%"
    assert payload["lineage"]["sources"] == ["yfinance"]
    assert "HO" in " ".join(result.warnings)
    assert sorted(call[0] for call in downloader.calls) == sorted(f"{r}=F" for r in surf_mod.REALISED_ROOTS)


def test_realised_vol_roots_two_roots_others_missing_are_named(fake_download):
    cl = _recent_closes(300, seed=31)
    ng = _recent_closes(300, seed=32)
    fake_download({"CL=F": cl, "NG=F": ng})
    payload = _run(surface="realised_vol_roots").data
    assert payload["status"] == "ok"
    grid = payload["surface_grid"]
    expected_missing = [r for r in surf_mod.REALISED_ROOTS if r not in {"CL", "NG"}]
    assert payload["missing"] == expected_missing
    for root in expected_missing:
        assert grid["z"][grid["y_labels"].index(root)] == [None, None, None]
    # The two present roots carry the same latest values as the single-root surface.
    expected_cl = surf_mod.m.realised_vol_grid(cl, surf_mod.VOL_WINDOWS, last_n=252)["latest"]
    cl_row = grid["z"][grid["y_labels"].index("CL")]
    assert cl_row == pytest.approx([expected_cl["21D"], expected_cl["63D"], expected_cl["126D"]])
    assert payload["latest_by_root"]["NG"]["21D"] is not None


def test_realised_vol_roots_as_of_is_per_root_last_close(fake_download):
    early = _recent_closes(300, seed=41, lag_days=7)
    late = _recent_closes(300, seed=42)
    fake_download({"CL=F": early, "NG=F": late})
    payload = _run(surface="realised_vol_roots").data
    assert payload["as_of_by_root"]["CL"] == str(early.index[-1].date())
    assert payload["as_of_by_root"]["NG"] == str(late.index[-1].date())
    assert payload["as_of"] == payload["as_of_by_root"]["NG"]


def test_realised_vol_roots_too_short_history_is_a_gap_not_a_value(fake_download):
    fake_download({"CL=F": _recent_closes(300, seed=51), "NG=F": _recent_closes(5, seed=52)})
    payload = _run(surface="realised_vol_roots").data
    assert "NG" in payload["missing"]
    assert payload["surface_grid"]["z"][payload["surface_grid"]["y_labels"].index("NG")] == [None, None, None]


def test_realised_vol_roots_stale_series_is_a_named_gap_not_a_latest_value(fake_download):
    # NG's fixture ends in 2021: its old value must not be presented as the latest reading.
    fake_download({"CL=F": _recent_closes(300, seed=61), "NG=F": _closes(300, seed=62)})
    result = _run(surface="realised_vol_roots")
    payload = result.data
    assert payload["status"] == "ok"
    grid = payload["surface_grid"]
    assert "NG" in payload["missing"]
    assert payload["stale_roots"] == ["NG"]
    assert grid["z"][grid["y_labels"].index("NG")] == [None, None, None]
    assert "NG" not in payload["latest_by_root"]
    assert any("older than 14 days" in w and "NG" in w for w in result.warnings)
    assert payload["as_of"] == payload["as_of_by_root"]["CL"]


def test_realised_vol_roots_no_history_is_provider_unavailable(fake_download):
    fake_download({})
    payload = _run(surface="realised_vol_roots").data
    assert payload["status"] == "provider_unavailable"
    assert payload["surface_grid"] is None
    assert payload["reason"]
    assert payload["missing"] == list(surf_mod.REALISED_ROOTS)
