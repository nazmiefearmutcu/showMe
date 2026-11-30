"""MLSIG model library: walk-forward blocks, purge, candidates table, selection,
ensemble, tuning, noise warning and honest not-run states.

No network and no optional packages: lightgbm, xgboost and sklearn are blocked so
the NumPy zoo runs deterministically.
"""

from __future__ import annotations

import sys

import numpy as np
import pandas as pd
import pytest

from showme.engine.services import ml_signals
from showme.engine.services.ml_signals import (
    ZOO,
    _Candidate,
    _mean_importance_share,
    _noise_warning,
    fit_predict,
    make_features,
    walk_forward_blocks,
)
from showme.engine.quantlab.labels import purged_train_mask


@pytest.fixture()
def no_tree_packages(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("lightgbm", "xgboost", "sklearn", "sklearn.ensemble"):
        monkeypatch.setitem(sys.modules, name, None)


def _walk(n: int = 900, seed: int = 7, drift: float = 0.0) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    close = 100.0 * np.exp(np.cumsum(rng.normal(drift, 0.01, n)))
    idx = pd.bdate_range("2021-01-01", periods=n)
    return pd.DataFrame(
        {"open": close, "high": close * 1.004, "low": close * 0.996, "close": close,
         "volume": rng.integers(1_000, 5_000, n).astype(float)},
        index=idx,
    )


def _features(horizon: int = 1, **kw):
    return make_features(_walk(**kw), horizon=horizon)


# ---------------------------------------------------------------------------
# Walk-forward blocks and purge
# ---------------------------------------------------------------------------

def test_walk_forward_blocks_tile_the_rest_of_the_sample() -> None:
    blocks = walk_forward_blocks(1000, train_pct=0.7, folds=4)
    assert blocks[0][0] == 700
    assert blocks[-1][1] == 1000
    for (_, end), (start, _) in zip(blocks, blocks[1:]):
        assert end == start


def test_training_rows_are_purged_by_the_label_horizon() -> None:
    """Rows whose label looks into the test block are dropped from training."""
    n, horizon = 500, 5
    for train_end, _ in walk_forward_blocks(n, 0.7, 4):
        mask = purged_train_mask(n, train_end, horizon)
        last_train = int(np.flatnonzero(mask).max())
        assert last_train <= train_end - horizon - 1


@pytest.mark.parametrize("kwargs", [{"train_pct": 0.95}, {"folds": 1}, {"folds": 9}])
def test_invalid_split_inputs_are_rejected(kwargs) -> None:
    with pytest.raises(ValueError):
        walk_forward_blocks(800, **{"train_pct": 0.7, "folds": 4, **kwargs})


# ---------------------------------------------------------------------------
# Candidates table and honest not-run states
# ---------------------------------------------------------------------------

def test_auto_lists_every_zoo_member_and_marks_missing_packages(no_tree_packages) -> None:
    report = fit_predict(_features(), model_family="auto")
    by_model = {row["model"]: row for row in report["candidates"]}

    for member in ("logistic", "ridge", "lasso", "knn"):
        assert by_model[member]["status"] == "ok", by_model[member]
        assert by_model[member]["oos_logloss"] is not None
        assert by_model[member]["train_logloss"] is not None
    # The random forest runs on its NumPy backend when scikit-learn is absent (wave 5 finish).
    assert by_model["random_forest"]["status"] == "ok"
    assert by_model["random_forest"]["backend"] == "random_forest_numpy"
    # The gradient-boosting member runs on its NumPy backend when the packages are absent (wave 5
    # continuation round 3): it reports the backend that ran, never a stand-in.
    assert by_model["gbm"]["status"] == "ok"
    assert by_model["gbm"]["backend"] == "gbm_numpy"
    assert by_model["gbm"]["oos_logloss"] is not None
    assert set(ZOO) == set(by_model) - {"ensemble_top_k"}


def test_selected_model_is_best_by_oos_logloss(no_tree_packages) -> None:
    report = fit_predict(_features(), model_family="auto", selection_rule="oos_logloss")
    ok = [r for r in report["candidates"] if r["status"] == "ok" and r["model"] != "ensemble_top_k"]
    best = min(ok, key=lambda r: r["oos_logloss"])
    assert report["selected_model"] == best["model"]
    assert best["rank"] == 1 and best["selected"] is True


def test_selection_by_oos_sharpe_picks_highest_sharpe(no_tree_packages) -> None:
    report = fit_predict(_features(drift=0.0005, seed=3), model_family="auto", selection_rule="oos_sharpe")
    ok = [r for r in report["candidates"] if r["status"] == "ok" and r["model"] != "ensemble_top_k"]
    best = max(ok, key=lambda r: r["oos_sharpe"] if r["oos_sharpe"] is not None else -np.inf)
    assert report["selected_model"] == best["model"]
    assert report["selection"]["rule"] == "oos_sharpe"


def test_unknown_selection_rule_and_family_are_input_errors(no_tree_packages) -> None:
    assert "error" in fit_predict(_features(), selection_rule="accuracy")
    assert "error" in fit_predict(_features(), model_family="transformer")


def test_requested_family_that_cannot_run_falls_back_to_zoo(no_tree_packages) -> None:
    report = fit_predict(_features(), model_family="lightgbm")
    assert report["requested_model"]["ran"] is False
    assert report["requested_model"]["reason"]
    # lightgbm is missing, so the request runs the gbm member on its NumPy backend and says so.
    assert report["requested_model"]["backend"] == "gbm_numpy"
    assert report["selected_model"] == "gbm"


def test_single_requested_family_runs_only_that_model(no_tree_packages) -> None:
    report = fit_predict(_features(), model_family="ridge")
    assert report["requested_model"]["ran"] is True
    models = [r["model"] for r in report["candidates"]]
    assert models == ["ridge"]
    assert report["backend"] == "ridge_numpy"


# ---------------------------------------------------------------------------
# Ensemble
# ---------------------------------------------------------------------------

def test_ensemble_averages_the_top_k_members(no_tree_packages) -> None:
    report = fit_predict(_features(), model_family="ensemble", ensemble_k=3)
    ens = next(r for r in report["candidates"] if r["model"] == "ensemble_top_k")
    assert report["selected_model"] == "ensemble_top_k"
    assert ens["selected"] is True and ens["backend"] == "ensemble"
    assert len(ens["members"]) == 3
    ranked = sorted(
        (r for r in report["candidates"] if r["status"] == "ok" and r["model"] != "ensemble_top_k"),
        key=lambda r: r["rank"],
    )
    assert ens["members"] == [r["model"] for r in ranked[:3]]
    assert all(r["in_ensemble"] for r in ranked[:3])
    assert ens["train_logloss"] is None, "an ensemble has no per-fold train fit"


def test_ensemble_predictions_cover_the_oos_rows_only(no_tree_packages) -> None:
    report = fit_predict(_features(), model_family="ensemble", ensemble_k=2)
    probs = np.array([p["prob_up"] for p in report["predictions"]])
    assert probs.min() >= 0.0 and probs.max() <= 1.0
    assert report["walk_forward"]["oos_rows"] == len(probs)
    assert report["walk_forward"]["initial_train_rows"] + len(probs) == report["labelled_samples"]


# ---------------------------------------------------------------------------
# Tuning
# ---------------------------------------------------------------------------

def test_grid_tuning_reports_trials_and_uses_a_grid_value(no_tree_packages) -> None:
    report = fit_predict(_features(), model_family="knn", tune=True, search_mode="grid")
    row = report["candidates"][0]
    assert row["model"] == "knn"
    assert row["tuned"] is True
    assert row["tuning_trials"] == 4
    assert row["params"]["k"] in {5, 15, 30, 60}


def test_random_tuning_samples_n_configurations(no_tree_packages) -> None:
    report = fit_predict(_features(), model_family="ridge", tune=True, search_mode="random", n_samples=2)
    row = report["candidates"][0]
    assert row["tuning_trials"] == 2
    assert row["params"]["alpha"] in {0.1, 1.0, 10.0, 100.0}
    assert report["tuning"]["search_mode"] == "random"


def test_tree_members_are_tuned_on_their_leaf_size_knob(no_tree_packages) -> None:
    report = fit_predict(_features(), model_family="auto", tune=True, search_mode="random", n_samples=2)
    tuned = {r["model"]: r["tuned"] for r in report["candidates"] if r["status"] == "ok"}
    assert tuned["logistic"] is True and tuned["knn"] is True
    assert tuned["random_forest"] is True
    assert tuned["gbm"] is True  # gbm is tuned on its max_depth knob


def test_tuning_leaves_oos_rows_untouched(no_tree_packages) -> None:
    """Tuning only sees the training block before the first OOS block: the OOS rows
    reported by a tuned run are the same rows an untuned run reports."""
    feats = _features()
    tuned = fit_predict(feats, model_family="knn", tune=True)
    plain = fit_predict(feats, model_family="knn", tune=False)
    assert [p["time"] for p in tuned["predictions"]] == [p["time"] for p in plain["predictions"]]


# ---------------------------------------------------------------------------
# Noise warning
# ---------------------------------------------------------------------------

def _cand(family: str, rows: np.ndarray, rule: str) -> _Candidate:
    c = _Candidate(family=family, status="ok")
    if rule == "oos_logloss":
        c.metrics = {"ll_rows": -rows}
    else:
        c.metrics = {"strat_rows": rows}
    return c


def test_noise_warning_when_best_is_within_one_standard_error() -> None:
    """Identical per-row scores give a zero paired difference: within one SE, so flagged."""
    rng = np.random.default_rng(1)
    base = rng.normal(0.0, 1.0, 400)
    best = _cand("ridge", base, "oos_sharpe")
    other = _cand("knn", base.copy(), "oos_sharpe")
    warning = _noise_warning([best, other], "oos_sharpe")
    assert warning is not None
    assert warning["within_one_standard_error"] == ["knn"]
    assert warning["best"] == "ridge"
    assert "autocorrelation" in warning["standard_error_basis"]


def test_noise_warning_names_only_the_models_inside_one_se() -> None:
    rng = np.random.default_rng(4)
    base = rng.normal(0.0, 1.0, 400)
    best = _cand("ridge", base, "oos_sharpe")
    near = _cand("knn", base.copy(), "oos_sharpe")
    far = _cand("lasso", base - 5.0, "oos_sharpe")
    warning = _noise_warning([best, near, far], "oos_sharpe")
    assert warning["within_one_standard_error"] == ["knn"]


def test_no_noise_warning_when_best_is_clearly_better() -> None:
    rng = np.random.default_rng(2)
    best = _cand("ridge", rng.normal(1.0, 0.1, 400), "oos_sharpe")
    other = _cand("knn", rng.normal(-1.0, 0.1, 400), "oos_sharpe")
    assert _noise_warning([best, other], "oos_sharpe") is None


def test_single_model_gets_no_noise_warning(no_tree_packages) -> None:
    report = fit_predict(_features(), model_family="ridge")
    assert report["noise_warning"] is None


# ---------------------------------------------------------------------------
# Latest prediction and signal
# ---------------------------------------------------------------------------

def test_latest_prediction_is_consistent_with_latest_probability(no_tree_packages) -> None:
    report = fit_predict(_features(), model_family="auto")
    p = report["latest_prob_up"]
    assert 0.0 <= p <= 1.0
    expected = "up" if p > 0.5 else ("down" if p < 0.5 else "flat")
    assert report["latest_prediction"] == expected
    assert report["signal"] == {"up": "long_bias", "down": "short_bias", "flat": "neutral"}[expected]


def test_too_few_rows_is_an_error() -> None:
    assert "error" in fit_predict(make_features(_walk(n=120), horizon=1))


def test_random_forest_is_tuned_on_leaf_size_through_its_fitter(monkeypatch: pytest.MonkeyPatch) -> None:
    """A fake scikit-learn forest records the leaf size each fit receives, so the test
    proves the tuned value reaches the tree, not only the report."""
    import types

    leaves: list[int] = []

    class FakeForest:
        def __init__(self, n_estimators, min_samples_leaf, random_state, n_jobs):
            self.min_samples_leaf = min_samples_leaf

        def fit(self, X, y):
            leaves.append(self.min_samples_leaf)
            self.classes_ = np.array([0, 1])
            self.feature_importances_ = np.full(X.shape[1], 1.0 / X.shape[1])
            self._p = float(np.mean(y))
            return self

        def predict_proba(self, X):
            p = np.full(len(X), self._p)
            return np.column_stack([1.0 - p, p])

    ensemble = types.ModuleType("sklearn.ensemble")
    ensemble.RandomForestClassifier = FakeForest
    root = types.ModuleType("sklearn")
    monkeypatch.setitem(sys.modules, "sklearn", root)
    monkeypatch.setitem(sys.modules, "sklearn.ensemble", ensemble)
    for name in ("lightgbm", "xgboost"):
        monkeypatch.setitem(sys.modules, name, None)

    report = fit_predict(_features(), model_family="random_forest", tune=True, search_mode="grid")
    row = next(r for r in report["candidates"] if r["model"] == "random_forest")
    assert row["status"] == "ok"
    assert row["tuned"] is True
    assert row["tuning_trials"] == 3
    assert row["params"]["min_samples_leaf"] in {5, 20, 50}
    # The last fit is the final walk-forward model; it must carry the tuned leaf size.
    assert leaves[-1] == int(row["params"]["min_samples_leaf"])


# ---------------------------------------------------------------------------
# Importances belong to the selected model; ensemble importances are averaged shares
# ---------------------------------------------------------------------------

def test_mean_importance_share_averages_normalised_shares() -> None:
    # Two members in different units: gain (sums to 1) and abs coefficients (sums to 4).
    gain = {"ret_1": 0.6, "rsi_14": 0.4}
    coef = {"ret_1": 3.0, "rsi_14": 1.0}
    out = _mean_importance_share([gain, coef])
    assert out["ret_1"] == pytest.approx((0.6 + 0.75) / 2)
    assert out["rsi_14"] == pytest.approx((0.4 + 0.25) / 2)
    assert sum(out.values()) == pytest.approx(1.0)


def test_mean_importance_share_skips_members_without_importances() -> None:
    assert _mean_importance_share([{}, {}]) == {}
    only = _mean_importance_share([{}, {"a": 2.0, "b": 2.0}])
    assert only == {"a": 0.5, "b": 0.5}


def test_selected_model_without_importances_reports_none_not_another_models(no_tree_packages) -> None:
    """kNN reports no importances; the payload must not borrow ridge's table for it."""
    report = fit_predict(_features(), model_family="knn")
    assert report["selected_model"] == "knn"
    assert report["feature_importance"] == {}
    assert report["importance_model"] is None


def test_selected_linear_model_names_the_model_its_importances_come_from(no_tree_packages) -> None:
    report = fit_predict(_features(), model_family="ridge")
    assert report["selected_model"] == "ridge"
    assert report["feature_importance"]
    assert report["importance_model"] == "ridge"


def test_ensemble_importance_is_the_average_of_its_members(no_tree_packages) -> None:
    feats = _features()
    report = fit_predict(feats, model_family="ensemble", ensemble_k=3)
    assert report["selected_model"] == ml_signals.ENSEMBLE_NAME
    assert report["importance_model"] == ml_signals.ENSEMBLE_NAME
    assert report["feature_importance"]
    # Shares over all features sum to one across the members that report importances.
    assert sum(report["feature_importance"].values()) <= 1.0 + 1e-9


# ---------------------------------------------------------------------------
# A failing fitter is that model's not-run state, not a crash of the run
# ---------------------------------------------------------------------------

def test_a_fitter_exception_is_recorded_as_not_run_and_the_zoo_still_runs(
    no_tree_packages, monkeypatch: pytest.MonkeyPatch
) -> None:
    def _boom(*args, **kwargs):
        raise ValueError("singular design in test")

    monkeypatch.setitem(ml_signals._FITTERS, "ridge", _boom)
    report = fit_predict(_features(), model_family="auto")
    by_model = {row["model"]: row for row in report["candidates"]}

    assert "error" not in report
    assert by_model["ridge"]["status"] == "not_run"
    assert "ValueError" in by_model["ridge"]["reason"]
    assert by_model["ridge"]["oos_logloss"] is None
    for member in ("logistic", "lasso", "knn"):
        assert by_model[member]["status"] == "ok", by_model[member]
    assert report["selected_model"] != "ridge"


# ---------------------------------------------------------------------------
# Honesty fields: selection bias and which models were tuned
# ---------------------------------------------------------------------------

def test_selection_states_that_the_selected_oos_numbers_are_optimistic(no_tree_packages) -> None:
    report = fit_predict(_features(), model_family="auto")
    note = report["selection"]["bias_note"]
    assert "same out-of-sample blocks" in note
    assert "optimistic" in note


def test_tuned_models_lists_only_models_that_were_actually_tuned(no_tree_packages) -> None:
    untuned = fit_predict(_features(), model_family="auto", tune=False)
    assert untuned["tuning"]["tuned_models"] == []

    tuned = fit_predict(_features(), model_family="auto", tune=True)
    tuned_names = set(tuned["tuning"]["tuned_models"])
    ok_with_grid = {
        row["model"] for row in tuned["candidates"]
        if row["status"] == "ok" and row["tuned"] is True
    }
    assert tuned_names == ok_with_grid
    assert tuned_names, "linear and kNN models have grids and must be tuned on this sample"
