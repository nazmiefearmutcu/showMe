"""FACM untouched holdout (quant-deep-agent-factor-mining, wave 6).

The last ``HOLDOUT_FRACTION`` of the dates is reserved before any round runs. Feedback to the model is
built from the development folds only, and the holdout gates are scored once after the loop. These
tests pin that split, the purge, the feedback isolation and the holdout rejection. No network: the
model is a stub.
"""

from __future__ import annotations

import asyncio
import json

import numpy as np
import pandas as pd

from showme.engine.functions.portfolio import factm
from showme.engine.services import factor_lab as fl
from showme.engine.services import factor_mining as fm
from tests.test_factor_mining import _momentum_panel


def _scripted(batches: list[list[str]], calls: list[tuple[str, str]]):
    queue = list(batches)

    async def call(system: str, user: str) -> fm.LlmOutput:
        calls.append((system, user))
        batch = queue.pop(0) if queue else []
        text = json.dumps({"candidates": [{"expression": e, "rationale": "r"} for e in batch]})
        return fm.LlmOutput(text=text, model="stub:model", tokens_in=10, tokens_out=5)

    return call


def _run(close: pd.DataFrame, llm, *, rounds: int, n: int, top_k: int = 5, horizon: int = 21):
    fields = {"close": close, "returns": close.pct_change(fill_method=None)}
    forward = fl.forward_returns(close, horizon)
    return asyncio.run(fm.run_rounds(
        field_panels=fields, forward=forward, index=close.index, horizon=horizon,
        n_candidates=n, top_k=top_k, llm_call=llm, universe=list(close.columns), rounds=rounds,
    ))


def test_holdout_is_the_tail_after_a_purge_and_excludes_unscorable_dates() -> None:
    index = pd.bdate_range("2020-01-01", periods=1300)
    holdout, why = fm.build_holdout(index, 21, 4)
    assert holdout is not None and why is None
    # Development dates end a full horizon before the holdout starts: no label reaches into the holdout.
    assert holdout.dev_index[-1] < holdout.start
    gap = index.get_loc(holdout.start) - index.get_loc(holdout.dev_index[-1])
    assert gap > 21
    # The final horizon of dates has no forward return, so the holdout never scores them.
    assert holdout.end < index[-21]
    # Every holdout fold is a non-overlapping, purged sample set inside the holdout.
    assert holdout.folds == 4
    for sample in holdout.samples:
        assert len(sample) >= fm.MIN_SAMPLES_PER_WINDOW
        assert sample.min() >= holdout.start and sample.max() <= holdout.end


def test_holdout_too_short_is_reported_not_faked() -> None:
    holdout, why = fm.build_holdout(pd.bdate_range("2020-01-01", periods=200), 21, 4)
    assert holdout is None
    assert why


def test_feedback_never_carries_holdout_gates_or_numbers() -> None:
    close = _momentum_panel()
    calls: list[tuple[str, str]] = []
    llm = _scripted([["rank(returns)", "rank(volume)", "log(close)"],
                     ["ts_mean(returns, 10)", "rank(ts_std(returns, 20))", "log(volume)"]], calls)
    out = _run(close, llm, rounds=2, n=3)
    assert len(calls) == 2
    feedback_prompt = calls[1][1]
    assert "Previous round results" in feedback_prompt
    assert "Untouched holdout:" not in feedback_prompt
    assert "holdout_" not in feedback_prompt
    assert out["holdout"]["feedback_sees_holdout"] is False
    assert out["holdout"]["untouched_by_feedback"] is True


def test_candidates_are_gated_on_the_holdout_after_the_loop() -> None:
    close = _momentum_panel()
    calls: list[tuple[str, str]] = []
    llm = _scripted([["rank(returns)", "ts_mean(returns, 5)"]], calls)
    out = _run(close, llm, rounds=1, n=2, top_k=5)
    rows = {r["expression"]: r for r in out["candidates"] + out["rejected"]}
    for row in rows.values():
        if row.get("parse_status") == "ok" and row.get("train") is not None:
            assert row["holdout_gates"], row["expression"]
            assert [g["name"] for g in row["holdout_gates"]] == [
                "holdout_sample_size", "holdout_null_baseline", "holdout_fold_consistency", "holdout_train_oos_sign",
            ]
    for row in out["candidates"]:
        assert all(g["passed"] for g in row["holdout_gates"])
        assert row["failed_gates"] == []
    for row in out["rejected"]:
        if row.get("holdout_gates") and row["failed_gates"]:
            assert all(name.startswith("holdout_") for name in row["failed_gates"])
    assert set(out["selected"]) <= {r["expression"] for r in out["candidates"]}


def test_a_development_pass_that_fails_the_holdout_is_rejected() -> None:
    close = _momentum_panel()
    calls: list[tuple[str, str]] = []
    llm = _scripted([["rank(returns)", "ts_mean(returns, 5)", "rank(-returns)"]], calls)
    out = _run(close, llm, rounds=1, n=3, top_k=5)
    accepted = {r["expression"] for r in out["candidates"]}
    # Every row that passed the development gates was re-tested on the holdout; the ones that failed
    # there are listed as rejected, name the holdout gate and never appear as accepted.
    holdout_rejects = [r for r in out["rejected"] if any(n.startswith("holdout_") for n in r["failed_gates"])]
    assert holdout_rejects, "expected at least one development pass to fail the holdout"
    for row in holdout_rejects:
        assert row["expression"] not in accepted
        assert "untouched holdout" in row["reason"].lower()


def test_holdout_warning_is_not_raised_for_untouched_holdout_results() -> None:
    close = _momentum_panel()
    calls: list[tuple[str, str]] = []
    llm = _scripted([["rank(returns)"], ["rank(volume)"]], calls)
    out = _run(close, llm, rounds=2, n=1, top_k=5)
    assert out["rounds_requested"] == 2
    assert factm.holdout_reuse_warning(out) is None
    assert factm.holdout_reuse_warning({"rounds_requested": 2, "rounds": [{"round": 1}, {"round": 2}]})


def test_short_history_stops_before_any_model_call() -> None:
    close = _momentum_panel(n_dates=200)
    calls: list[tuple[str, str]] = []
    out = _run(close, _scripted([["rank(returns)"]], calls), rounds=2, n=1)
    assert out["status"] == "insufficient_history"
    assert calls == []
    assert out["holdout"] is None


def _dev_null_thresholds(close: pd.DataFrame, llm, *, perturb_holdout: bool, rounds: int = 1) -> dict[str, float | None]:
    """Null thresholds of the development-stage rows, with the holdout stage switched off.

    With ``perturb_holdout`` the signal values of the holdout dates are replaced by noise. Only the holdout
    may change; the development gates must not, because a development null draw must not read holdout rows.
    """
    index = close.index
    holdout, why = fm.build_holdout(index, 21, 4)
    assert holdout is not None, why
    returns = close.pct_change(fill_method=None)
    if perturb_holdout:
        late = index >= holdout.start
        rng = np.random.default_rng(321)
        returns = returns.copy()
        returns.loc[late] = rng.normal(0.0, 5.0, size=(int(late.sum()), close.shape[1]))
    fields = {"close": close, "returns": returns}
    forward = fl.forward_returns(close, 21)
    out = asyncio.run(fm.run_rounds(
        field_panels=fields, forward=forward, index=index, horizon=21,
        n_candidates=3, top_k=5, llm_call=llm, universe=list(close.columns), rounds=rounds,
    ))
    return {r["expression"]: r.get("null_threshold") for r in out["candidates"] + out["rejected"]}


def test_development_null_draws_never_read_holdout_signal_values(monkeypatch) -> None:
    close = _momentum_panel()
    monkeypatch.setattr(fm, "_holdout_stage", lambda *args, **kwargs: None)
    batch = [["rank(returns)", "ts_mean(returns, 5)", "rank(-returns)"]]
    clean = _dev_null_thresholds(close, _scripted(batch, []), perturb_holdout=False)
    perturbed = _dev_null_thresholds(close, _scripted(batch, []), perturb_holdout=True)
    assert clean and all(value is not None for value in clean.values())
    assert perturbed == clean


def test_a_later_round_model_error_keeps_the_earlier_confirmed_candidates() -> None:
    close = _momentum_panel()
    batch = ["rank(returns)", "ts_mean(returns, 5)", "rank(-returns)"]
    reference = _run(close, _scripted([batch], []), rounds=1, n=3, top_k=5)
    confirmed = {r["expression"] for r in reference["candidates"]}
    assert confirmed, "the first round must confirm at least one candidate for this test to mean anything"

    scripted = _scripted([batch], [])
    seen = {"calls": 0}

    async def second_round_fails(system: str, user: str) -> fm.LlmOutput:
        seen["calls"] += 1
        if seen["calls"] == 1:
            return await scripted(system, user)
        raise RuntimeError("provider down")

    out = _run(close, second_round_fails, rounds=2, n=3, top_k=5)
    assert out["rounds"][-1]["status"] == "llm_error"
    assert {r["expression"] for r in out["candidates"]} == confirmed
    assert out["status"] == "ok"
    assert "provider down" in (out["reason"] or "")
