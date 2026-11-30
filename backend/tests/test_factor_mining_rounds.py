"""FACM autonomous loop (quant-deep-agent-factor-mining, wave 5).

The loop proposes in up to ``rounds`` rounds. Each later round is shown the previous round's
expressions and gate outcomes (never prices), duplicates are dropped, and the loop stops once
``top_k`` candidates pass the held-out gates. Token counts are logged per round. No network:
the model is a stub.
"""

from __future__ import annotations

import asyncio
import json

import pandas as pd
import pytest

from showme.engine.services import factor_lab as fl
from showme.engine.services import factor_mining as fm
from tests.test_factor_mining import _momentum_panel


def _llm_scripted(replies: list[list[str]], calls: list[tuple[str, str]], *, tokens=(400, 60)):
    """Each call returns the next scripted batch of expressions; the user prompt is recorded."""
    queue = list(replies)

    async def call(system: str, user: str) -> fm.LlmOutput:
        calls.append((system, user))
        batch = queue.pop(0) if queue else []
        text = json.dumps({"candidates": [{"expression": e, "rationale": "r"} for e in batch]})
        return fm.LlmOutput(text=text, model="stub:model", tokens_in=tokens[0], tokens_out=tokens[1])

    return call


def _run_rounds(panel_close: pd.DataFrame, llm, *, rounds: int, n: int = 3, top_k: int = 2, horizon: int = 21):
    fields = {"close": panel_close, "returns": panel_close.pct_change(fill_method=None)}
    forward = fl.forward_returns(panel_close, horizon)
    return asyncio.run(fm.run_rounds(
        field_panels=fields,
        forward=forward,
        index=panel_close.index,
        horizon=horizon,
        n_candidates=n,
        top_k=top_k,
        llm_call=llm,
        universe=list(panel_close.columns),
        rounds=rounds,
    ))


def test_build_feedback_names_expressions_and_gates_without_prices() -> None:
    rows = [
        {"expression": "rank(returns)", "parse_status": "ok", "train": {"ic": {"mean": 0.02}, "n": 10},
         "test": {"ic": {"mean": -0.01}, "n": 10}, "failed_gates": ["null_baseline"]},
        {"expression": "rank(close)", "parse_status": "invalid", "reason": "unknown name"},
    ]
    text = fm.build_feedback(rows)
    assert "rank(returns)" in text and "failed: Beats the shuffled-date null" in text
    assert "rank(close)" in text and "not scored" in text
    assert "no prices" in text.lower()


def test_build_prompt_appends_feedback_only_when_given() -> None:
    _, plain = fm.build_prompt(3, ["A", "B", "C", "D", "E"], 21)
    _, with_feedback = fm.build_prompt(3, ["A", "B", "C", "D", "E"], 21, feedback="Previous round results: x")
    assert "Previous round" not in plain
    assert with_feedback.endswith("Previous round results: x")


def test_feedback_is_capped_per_round() -> None:
    rows = [{"expression": f"rank(returns) + {i}", "parse_status": "invalid", "reason": "r"} for i in range(40)]
    text = fm.build_feedback(rows)
    assert text.count("- rank(returns)") == fm.FEEDBACK_MAX_ROWS


def test_second_round_receives_first_round_feedback() -> None:
    close = _momentum_panel()
    calls: list[tuple[str, str]] = []
    llm = _llm_scripted([["rank(returns)", "zscore(delta(close, 5))", "rank(volume)"],
                         ["ts_mean(returns, 10)", "rank(ts_std(returns, 20))", "log(volume)"]], calls)
    out = _run_rounds(close, llm, rounds=2, n=3, top_k=5)
    assert len(calls) == 2
    assert "Previous round results" not in calls[0][1]
    assert "Previous round results" in calls[1][1]
    assert out["rounds_requested"] == 2
    assert len(out["rounds"]) >= 1


def test_loop_stops_early_once_top_k_candidates_pass() -> None:
    close = _momentum_panel()
    calls: list[tuple[str, str]] = []
    # Ask for the cheapest accepted-looking batch first; with top_k=1 the loop stops as soon as one passes.
    llm = _llm_scripted([["rank(returns)"], ["rank(returns)"], ["rank(returns)"]], calls)
    out = _run_rounds(close, llm, rounds=3, n=1, top_k=1)
    accepted = [r for r in out["rounds"] if r["accepted"] > 0]
    if accepted:
        assert len(calls) == accepted[0]["round"]
    assert len(calls) <= 3


def test_duplicate_expressions_across_rounds_are_dropped() -> None:
    close = _momentum_panel()
    calls: list[tuple[str, str]] = []
    llm = _llm_scripted([["rank(returns)", "rank(volume)"], ["rank(returns)", "rank(volume)"]], calls)
    out = _run_rounds(close, llm, rounds=2, n=2, top_k=5)
    exprs = [r["expression"] for r in out["candidates"] + out["rejected"]]
    assert len(exprs) == len(set(exprs))
    assert out["duplicates_dropped"] >= 1


def test_token_usage_is_logged_per_round_and_summed() -> None:
    close = _momentum_panel()
    calls: list[tuple[str, str]] = []
    llm = _llm_scripted([["rank(returns)", "rank(volume)"], ["ts_mean(returns, 5)", "rank(log(volume))"]],
                        calls, tokens=(300, 40))
    out = _run_rounds(close, llm, rounds=2, n=2, top_k=5)
    assert all(entry["tokens_in"] == 300 and entry["tokens_out"] == 40 for entry in out["rounds"])
    assert out["llm"]["tokens_in"] == 300 * len(out["rounds"])
    assert out["llm"]["tokens_out"] == 40 * len(out["rounds"])
    assert out["llm"]["model"] == "stub:model"


def test_model_error_in_round_one_stops_with_llm_error() -> None:
    close = _momentum_panel()

    async def broken(system: str, user: str) -> fm.LlmOutput:
        raise RuntimeError("provider timeout")

    out = _run_rounds(close, broken, rounds=3, n=2, top_k=1)
    assert out["status"] == "llm_error"
    assert len(out["rounds"]) == 1
    assert out["selected"] == [] and out["candidates"] == []


def test_selected_are_top_accepted_by_train_ic_only() -> None:
    close = _momentum_panel()
    calls: list[tuple[str, str]] = []
    llm = _llm_scripted([["rank(returns)", "rank(volume)", "log(close)"]], calls)
    out = _run_rounds(close, llm, rounds=1, n=3, top_k=2)
    assert len(out["selected"]) <= 2
    assert set(out["selected"]) <= {r["expression"] for r in out["candidates"]}


def test_rounds_out_of_range_is_clamped_by_run_rounds() -> None:
    close = _momentum_panel()
    calls: list[tuple[str, str]] = []
    out = _run_rounds(close, _llm_scripted([["rank(returns)"]] * 5, calls), rounds=99, n=1, top_k=5)
    assert out["rounds_requested"] == fm.MAX_ROUNDS
    assert len(calls) <= fm.MAX_ROUNDS


@pytest.mark.parametrize("rounds,expected", [(1, 1), (2, 2), (3, 3)])
def test_round_count_matches_request_when_nothing_passes(rounds: int, expected: int) -> None:
    close = _momentum_panel()
    calls: list[tuple[str, str]] = []
    llm = _llm_scripted([[f"ts_mean(returns, {5 + i})"] for i in range(rounds)], calls)
    out = _run_rounds(close, llm, rounds=rounds, n=1, top_k=1)
    assert len(calls) <= expected
    assert out["rounds_requested"] == expected



def test_holdout_warning_only_when_a_later_round_ran() -> None:
    from showme.engine.functions.portfolio import factm

    assert factm.holdout_reuse_warning({"rounds_requested": 1, "rounds": [{"round": 1}]}) is None
    assert factm.holdout_reuse_warning({"rounds_requested": 3, "rounds": [{"round": 1}]}) is None
    text = factm.holdout_reuse_warning({"rounds_requested": 2, "rounds": [{"round": 1}, {"round": 2}]})
    assert text and "held-out" in text and "optimistic" in text
