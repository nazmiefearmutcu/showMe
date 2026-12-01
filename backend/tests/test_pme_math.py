"""PME maths pins (Kaplan-Schoar ratio and direct alpha) on hand-checkable cases.

No network: the index is a pandas Series built in the test.
"""
from __future__ import annotations

from datetime import date

import pandas as pd
import pytest

from showme.analytical import pme as p


def _index(points: list[tuple[str, float]]) -> pd.Series:
    idx = pd.DatetimeIndex([pd.Timestamp(d) for d, _ in points])
    return pd.Series([v for _, v in points], index=idx, dtype=float)


TWO_YEAR_INDEX = _index([("2020-01-01", 100.0), ("2021-01-01", 150.0), ("2022-01-01", 200.0)])


def test_pme_is_one_and_alpha_zero_when_fund_matches_index() -> None:
    res = p.compute_pme([("2020-01-01", -100.0)], TWO_YEAR_INDEX, end_day="2022-01-01", nav_end=200.0)
    assert res.pme == pytest.approx(1.0)
    assert res.direct_alpha == pytest.approx(0.0, abs=1e-9)


def test_pme_above_one_and_positive_alpha_when_fund_beats_index() -> None:
    res = p.compute_pme([("2020-01-01", -100.0)], TWO_YEAR_INDEX, end_day="2022-01-01", nav_end=240.0)
    assert res.pme == pytest.approx(1.2)
    # 200 * (1 + alpha)^T = 240 with T = 731 days / 365.25 (2020 is a leap year).
    tenor = 731 / 365.25
    assert res.direct_alpha == pytest.approx(1.2 ** (1.0 / tenor) - 1.0, rel=1e-6)


def test_interim_distribution_is_valued_at_the_index_on_its_date() -> None:
    # Contribute 100 at index 100; receive 50 at index 150 in 2021; NAV 120 at end, index 200.
    res = p.compute_pme(
        [("2020-01-01", -100.0), ("2021-01-01", 50.0)],
        TWO_YEAR_INDEX,
        end_day="2022-01-01",
        nav_end=120.0,
    )
    fv_dist = 50.0 * 200.0 / 150.0 + 120.0
    fv_contrib = 100.0 * 200.0 / 100.0
    assert res.pme == pytest.approx(fv_dist / fv_contrib)
    assert res.contributions == pytest.approx(100.0)
    assert res.distributions == pytest.approx(50.0)


def test_flow_before_index_history_is_excluded_and_named() -> None:
    res = p.compute_pme(
        [("2019-06-01", -50.0), ("2020-01-01", -100.0)],
        TWO_YEAR_INDEX,
        end_day="2022-01-01",
        nav_end=200.0,
    )
    assert res.unvalued_flows == 1
    assert res.pme == pytest.approx(1.0)
    assert any("before the index history" in w for w in res.warnings)


def test_no_valued_flow_gives_no_pme() -> None:
    res = p.compute_pme([("2010-01-01", -100.0)], TWO_YEAR_INDEX, end_day="2022-01-01", nav_end=10.0)
    assert res.pme is None and res.direct_alpha is None


def test_end_before_index_history_is_unavailable() -> None:
    res = p.compute_pme([("2018-01-01", -100.0)], TWO_YEAR_INDEX, end_day="2019-01-01", nav_end=10.0)
    assert res.pme is None and res.direct_alpha is None
    assert any("No index close" in w for w in res.warnings)


def test_flow_after_end_date_is_rejected() -> None:
    with pytest.raises(p.PmeInputError):
        p.compute_pme([("2020-01-01", -100.0), ("2023-01-01", 10.0)], TWO_YEAR_INDEX, end_day="2022-01-01", nav_end=10.0)


def test_needs_a_contribution() -> None:
    with pytest.raises(p.PmeInputError):
        p.compute_pme([("2021-01-01", 10.0)], TWO_YEAR_INDEX, end_day="2022-01-01", nav_end=10.0)


def test_index_on_or_before_uses_last_close() -> None:
    assert p.index_on_or_before(TWO_YEAR_INDEX, date(2021, 6, 30)) == 150.0
    assert p.index_on_or_before(TWO_YEAR_INDEX, date(2019, 1, 1)) is None
