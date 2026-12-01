"""PERF gross versus net-of-fees: registration, input handling, fee mechanics and agreement with ALTV.

No network: the handler and the shared module are pure computation on the user's own series.
"""

from __future__ import annotations

import asyncio
import math

import pytest

from showme.analytical import alt
from showme.analytical.return_stats import fee_schedule, gross_vs_net, series_stats
from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.portfolio.perf import PERFFunction, _parse_returns


def _run(**params):
    return asyncio.run(PERFFunction().execute(None, **params))


def test_perf_is_registered_so_the_app_does_not_answer_unknown_function() -> None:
    assert FunctionRegistry.get("PERF") is not None


def test_perf_manifest_declares_the_fee_inputs() -> None:
    from showme.manifest import REGISTRY, load_seeds

    load_seeds()
    manifest = REGISTRY.get("PERF")
    names = {spec.name for spec in manifest.inputs}
    assert {"returns", "management_fee_pct", "performance_fee_pct", "high_water_mark"} <= names


def test_empty_series_is_an_input_error_not_a_zero_performance() -> None:
    res = _run(returns="")
    assert res.data["status"] == "input_error"
    assert "returns" in res.data["reason"]
    assert res.data.get("table") is None


def test_parses_commas_spaces_newlines_and_percent_signs() -> None:
    assert _parse_returns("1.5, -0.8\n2%  3") == pytest.approx([0.015, -0.008, 0.02, 0.03])
    assert _parse_returns([1, -2.5]) == pytest.approx([0.01, -0.025])
    assert _parse_returns("[1.0, \"2.0\"]") == pytest.approx([0.01, 0.02])


def test_bad_token_names_the_item_instead_of_guessing() -> None:
    res = _run(returns="1.0, abc, 2.0")
    assert res.data["status"] == "input_error"
    assert "monthly return 2" in res.data["reason"]


def test_return_at_or_below_minus_100_percent_is_rejected() -> None:
    res = _run(returns="1.0, -100, 2.0")
    assert res.data["status"] == "input_error"


def test_fee_out_of_range_is_rejected() -> None:
    res = _run(returns="1, 2, 3", management_fee_pct=45)
    assert res.data["status"] == "input_error"
    assert "management_fee_pct" in res.data["reason"]


def test_gross_and_net_table_shows_fee_drag_per_statistic() -> None:
    series = "1.2, 0.8, -1.5, 2.4, 1.1, 0.6, -0.7, 1.9, 0.9, 1.3, -0.4, 2.0"
    res = _run(returns=series, management_fee_pct=2, performance_fee_pct=20)
    data = res.data
    assert data["status"] == "ok"
    assert data["observations"] == 12
    assert data["short_history"] is False
    rows = {row["key"]: row for row in data["table"]}
    assert {"cagr", "volatility", "sharpe", "max_drawdown", "ending_nav"} <= rows.keys()
    cagr = rows["cagr"]
    assert cagr["drag"] == pytest.approx(cagr["gross"] - cagr["net"])
    assert cagr["net"] < cagr["gross"]  # fees reduce the compounded return
    assert data["total_performance_fees"] > 0
    assert data["total_management_fees"] > 0


def test_zero_fees_leave_no_drag() -> None:
    res = _run(returns="1, -2, 3, 0.5", management_fee_pct=0, performance_fee_pct=0)
    for key in ("cagr", "volatility", "sharpe", "max_drawdown"):
        assert res.data["fee_drag"][key] == pytest.approx(0.0, abs=1e-12)
    assert res.data["total_performance_fees"] == pytest.approx(0.0)


def test_high_water_mark_charges_less_performance_fee_after_a_drawdown() -> None:
    # +10%, then -20%, then +25%: with a high-water mark the recovery back to the old peak is not fee-bearing.
    on = fee_schedule([0.10, -0.20, 0.25], management_fee=0.0, performance_fee=0.20, high_water_mark=True)
    off = fee_schedule([0.10, -0.20, 0.25], management_fee=0.0, performance_fee=0.20, high_water_mark=False)
    assert sum(on["performance_fees"]) == pytest.approx(0.02)
    assert sum(off["performance_fees"]) == pytest.approx(0.0632)
    assert sum(off["performance_fees"]) > sum(on["performance_fees"])


def test_switching_the_high_water_mark_off_is_reported_in_the_payload() -> None:
    res = _run(returns="10, -20, 25", management_fee_pct=0, performance_fee_pct=20, high_water_mark=False)
    assert res.data["inputs"]["high_water_mark"] is False
    assert res.data["total_performance_fees"] == pytest.approx(0.0632)


def test_short_history_adds_a_warning() -> None:
    res = _run(returns="1, 2, 3")
    assert res.data["short_history"] is True
    assert any("indicative" in w for w in res.warnings)


def test_perf_and_altv_hedge_fund_fees_agree_on_the_same_series() -> None:
    series_pct = [1.2, 0.8, -1.5, 2.4, 1.1, 0.6, -0.7, 1.9, 0.9, 1.3, -0.4, 2.0]
    perf = _run(returns=", ".join(str(v) for v in series_pct), management_fee_pct=2,
                performance_fee_pct=20, risk_free_rate_pct=1.0)
    altv = alt.hedge_fund_fees({
        "monthly_returns": [v / 100.0 for v in series_pct],
        "management_fee": 0.02,
        "performance_fee": 0.20,
        "risk_free_rate": 0.01,
    })
    for key in ("cagr", "volatility", "sharpe", "max_drawdown"):
        assert perf.data["gross"][key] == pytest.approx(altv["gross"][key], rel=1e-12)
        assert perf.data["net"][key] == pytest.approx(altv["net"][key], rel=1e-12)
        assert perf.data["fee_drag"][key] == pytest.approx(altv["fee_drag"][key], rel=1e-12)
    assert perf.data["net_returns"] == pytest.approx(altv["net_returns"], rel=1e-12)


def test_series_stats_single_observation_has_no_volatility_or_sharpe() -> None:
    stats = series_stats([0.01], 0.0)
    assert stats["volatility"] is None
    assert stats["sharpe"] is None
    assert stats["cagr"] == pytest.approx(1.01 ** 12 - 1.0)


def test_empty_series_stats_are_gaps() -> None:
    assert series_stats([], 0.0) == {"cagr": None, "volatility": None, "sharpe": None, "max_drawdown": None}


def test_gross_vs_net_is_consistent_with_its_own_fee_schedule() -> None:
    series = [0.02, -0.03, 0.04, 0.01]
    out = gross_vs_net(series, management_fee=0.02, performance_fee=0.2, risk_free_rate=0.0)
    assert out["ending_nav_net"] == pytest.approx(math.prod(1.0 + r for r in out["net_returns"]))
    assert out["ending_nav_gross"] == pytest.approx(math.prod(1.0 + r for r in series))


def test_a_fee_schedule_that_exhausts_nav_never_yields_a_return_below_minus_100_percent() -> None:
    # A -99% month with a 20% management fee would leave a negative NAV without the floor.
    fees = fee_schedule([-0.99, 0.05, 0.05], management_fee=0.20, performance_fee=0.20)
    assert fees["wiped_out"] is True
    assert all(r >= -1.0 for r in fees["net_returns"])
    assert fees["ending_nav_net"] == 0.0


def test_a_wiped_out_series_reports_net_statistics_as_gaps_not_numbers() -> None:
    out = gross_vs_net([-0.99, 0.05, 0.05], management_fee=0.20, performance_fee=0.20, risk_free_rate=0.0)
    assert out["net_wiped_out"] is True
    assert all(v is None for v in out["net"].values())
    assert all(v is None for v in out["fee_drag"].values())
    assert out["gross"]["cagr"] is not None  # gross statistics stay as computed


def test_perf_warns_when_the_fee_schedule_wipes_out_the_series() -> None:
    res = _run(returns="-99, 5, 5", management_fee_pct=20, performance_fee_pct=20)
    assert res.data["status"] == "ok"
    assert res.data["net"]["max_drawdown"] is None
    assert any("zero" in w for w in (res.warnings or []))


def test_an_ordinary_series_is_not_flagged_as_wiped_out() -> None:
    out = gross_vs_net([0.01, -0.02, 0.03], management_fee=0.02, performance_fee=0.2, risk_free_rate=0.0)
    assert out["net_wiped_out"] is False
