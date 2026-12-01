"""Isolation-forest anomaly flags (numpy, seeded): an injected spike is isolated,
the same input gives the same flags, and NaN points are never flagged."""

from __future__ import annotations

import numpy as np
import pytest

from showme.analytical import forecast as fc


def _series_with_spike(n: int = 300, spike_at: int = 150, seed: int = 4) -> np.ndarray:
    rng = np.random.default_rng(seed)
    x = rng.normal(0.0, 0.01, n)
    x[spike_at] = 0.25
    return x


def test_isolation_forest_flags_the_injected_spike() -> None:
    x = _series_with_spike()
    out = fc.detect_anomalies(x, method="isolation_forest")
    assert out["method"] == "isolation_forest"
    assert bool(out["flags"][150]) is True
    assert out["scores"][150] == pytest.approx(np.nanmax(out["scores"]))
    assert out["threshold"] == pytest.approx(0.6)
    assert out["count"] == int(out["flags"].sum())


def test_isolation_forest_is_seeded_and_reproducible() -> None:
    x = _series_with_spike(seed=9)
    a = fc.isolation_forest_scores(x, seed=42)
    b = fc.isolation_forest_scores(x, seed=42)
    np.testing.assert_allclose(a, b)
    c = fc.isolation_forest_scores(x, seed=7)
    assert not np.allclose(a, c)


def test_isolation_forest_never_flags_or_scores_nan_gaps() -> None:
    x = _series_with_spike()
    x[10] = np.nan
    out = fc.detect_anomalies(x, method="isolation_forest")
    assert np.isnan(out["scores"][10])
    assert bool(out["flags"][10]) is False


def test_isolation_forest_scores_lie_in_unit_interval_and_need_enough_points() -> None:
    scores = fc.isolation_forest_scores(np.random.default_rng(1).normal(size=120))
    finite = scores[np.isfinite(scores)]
    assert finite.size == 120
    assert np.all((finite > 0.0) & (finite <= 1.0))
    with pytest.raises(ValueError):
        fc.isolation_forest_scores(np.array([1.0, 2.0, 3.0]))


def test_unknown_method_message_lists_isolation_forest() -> None:
    with pytest.raises(ValueError, match="isolation_forest"):
        fc.detect_anomalies(np.arange(20.0), method="nope")
