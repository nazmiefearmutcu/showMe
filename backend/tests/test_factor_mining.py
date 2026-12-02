"""Factor mining: candidate parsing, train/test windows, the mining loop with a stub LLM, and the FACM handler.

Market data is an offline fake; the model is a stub. No test touches the network.
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timezone

import numpy as np
import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.services import factor_data as fd
from showme.engine.services import factor_lab as fl
from showme.engine.services import factor_mining as fm


# ------------------------------------------------------------------ fixtures


def _growth_panel(n_dates: int = 520, n_names: int = 6) -> pd.DataFrame:
    """Each name grows at its own constant rate, so its rank is the same every date (after day 0)."""
    dates = pd.bdate_range(end=datetime(2026, 10, 30, tzinfo=timezone.utc).date(), periods=n_dates)
    t = np.arange(n_dates, dtype=float)
    cols = {}
    for i in range(n_names):
        k = 0.002 + 0.0007 * i
        cols[f"S{i}"] = 100.0 * (1.0 + k) ** t
    return pd.DataFrame(cols, index=dates)


def _momentum_panel(n_dates: int = 1300, n_names: int = 12, seed: int = 7) -> pd.DataFrame:
    """Daily returns that persist (AR(1), phi 0.6): trailing returns carry real forward-return information.

    Each name has its own independent innovations, so a per-date cross-section is a fair test of a signal
    and a date shuffle destroys its timing link.
    """
    rng = np.random.default_rng(seed)
    dates = pd.bdate_range("2022-01-03", periods=n_dates)
    eps = rng.normal(0.0, 0.01, size=(n_dates, n_names))
    ret = np.zeros_like(eps)
    for t in range(1, n_dates):
        ret[t] = 0.6 * ret[t - 1] + eps[t]
    close = 100.0 * np.exp(np.cumsum(ret, axis=0))
    return pd.DataFrame(close, index=dates, columns=[f"S{i}" for i in range(n_names)])


class _BarsAdapter:
    """Offline stand-in for the yfinance adapter: OHLCV bars per symbol."""

    def __init__(self, frames: dict[str, pd.DataFrame]) -> None:
        self._frames = frames
        self.calls = 0

    async def fetch(self, request):
        self.calls += 1
        sym = request.instrument.symbol
        if sym not in self._frames:
            raise RuntimeError(f"no data for {sym}")
        return self._frames[sym]


def _bars_for(close: pd.DataFrame, *, volume: bool = True) -> dict[str, pd.DataFrame]:
    frames = {}
    for col in close.columns:
        frame = pd.DataFrame(
            {
                "open": close[col] * 0.99,
                "high": close[col] * 1.01,
                "low": close[col] * 0.98,
                "close": close[col],
            },
            index=close.index,
        )
        if volume:
            frame["volume"] = 1_000_000.0
        frames[col] = frame
    return frames


def _stub(text: str | None = None, *, expressions: list[str] | None = None, raise_exc: Exception | None = None,
          calls: list | None = None, tokens=(123, 45)) -> fm.LlmCall:
    if text is None:
        items = [{"expression": e, "rationale": f"rationale for {e}"} for e in (expressions or [])]
        text = json.dumps({"candidates": items})

    async def call(system: str, user: str) -> fm.LlmOutput:
        if calls is not None:
            calls.append((system, user))
        if raise_exc is not None:
            raise raise_exc
        return fm.LlmOutput(text=text, model="stub:model", tokens_in=tokens[0], tokens_out=tokens[1])

    return call


# ------------------------------------------------------------ reply parsing


def test_parse_candidates_reads_a_fenced_json_reply():
    reply = "```json\n" + json.dumps({"candidates": [{"expression": "rank(close)", "rationale": "momentum"}]}) + "\n```"
    items, error = fm.parse_candidates(reply, 5)
    assert error is None
    assert items == [{"expression": "rank(close)", "rationale": "momentum", "malformed": ""}]


def test_parse_candidates_keeps_malformed_entries_visible():
    reply = json.dumps({"candidates": [
        {"expression": "rank(close)", "rationale": "ok"},
        "not an object",
        {"expression": 5, "rationale": "x"},
    ]})
    items, error = fm.parse_candidates(reply, 10)
    assert error is None
    assert [i["malformed"] for i in items] == ["", "candidate is not an object", "expression is not text"]


def test_parse_candidates_respects_the_limit_and_truncates_rationale():
    reply = json.dumps({"candidates": [
        {"expression": f"close + {i}", "rationale": "r" * 1000} for i in range(9)
    ]})
    items, _ = fm.parse_candidates(reply, 3)
    assert len(items) == 3
    assert len(items[0]["rationale"]) == fm.MAX_RATIONALE_CHARS


@pytest.mark.parametrize(
    "reply, fragment",
    [
        ("sorry, I cannot help", "no JSON object"),
        ("{not json}", "does not parse"),
        (json.dumps({"other": []}), "candidates list"),
        (json.dumps({"candidates": []}), "empty"),
    ],
)
def test_parse_candidates_reports_unusable_replies(reply, fragment):
    items, error = fm.parse_candidates(reply, 5)
    assert items == []
    assert error and fragment in error


def test_prompt_carries_the_grammar_and_no_market_data():
    system, user = fm.build_prompt(4, ["AAA", "BBB", "CCC", "DDD", "EEE"], 21)
    assert "rank(x)" in system and "corr(x,y,n)" in system and "JSON" in system
    assert "exactly 4" in user and "21-trading-day" in user
    assert "close" not in user.lower().replace("close:", "")  # the user text names no prices or values


# ------------------------------------------------------------------ windows


def test_windows_are_disjoint_with_an_embargo_of_one_horizon():
    index = pd.bdate_range("2024-01-01", periods=400)
    train, test = fm.split_windows(index, 21)
    assert train[-1] < test[0]
    # The last train sample's forward return ends before the first test date.
    gap = index.get_loc(test[0]) - index.get_loc(train[-1])
    assert gap >= 21
    assert len(train) > len(test) > 0


def test_short_history_has_no_windows():
    assert fm.split_windows(pd.bdate_range("2024-01-01", periods=30), 21) is None


# ------------------------------------------------------------- mining loop


def _run(panel_close: pd.DataFrame, llm, *, n=5, top_k=2, horizon=21):
    fields = {"close": panel_close, "returns": panel_close.pct_change(fill_method=None)}
    forward = fl.forward_returns(panel_close, horizon)
    return asyncio.run(fm.run_mining(
        field_panels=fields,
        forward=forward,
        index=panel_close.index,
        horizon=horizon,
        n_candidates=n,
        top_k=top_k,
        llm_call=llm,
        universe=list(panel_close.columns),
    ))


def test_mining_loop_screens_parses_evaluates_and_gates_out_of_sample():
    close = _momentum_panel()
    calls: list = []
    llm = _stub(
        expressions=[
            "rank(returns)",
            "rank(-returns)",
            "close +",
            "rank(volume)",
            "ts_mean(returns, 3)",
        ],
        calls=calls,
    )
    out = _run(close, llm, n=5, top_k=2)

    assert out["status"] == "ok"
    assert len(calls) == 1  # one proposal request
    assert out["llm"] == {"model": "stub:model", "tokens_in": 123, "tokens_out": 45}

    # Accepted candidates are the only ones in the main list; the rest sit in `rejected` with the gate named.
    accepted = {r["expression"]: r for r in out["candidates"]}
    rejected = {r["expression"]: r for r in out["rejected"]}
    assert {"rank(returns)", "rank(-returns)"} <= set(accepted)
    assert set(accepted) | set(rejected) == {
        "rank(returns)", "rank(-returns)", "close +", "rank(volume)", "ts_mean(returns, 3)",
    }
    assert rejected["close +"]["parse_status"] == "invalid" and rejected["close +"]["train"] is None
    assert rejected["close +"]["failed_gates"] == ["parse"] and rejected["close +"]["parse_error"]
    assert rejected["rank(volume)"]["failed_gates"] == ["evaluation"]
    assert "volume" in rejected["rank(volume)"]["eval_error"]
    assert rejected["rank(volume)"]["train"] is None

    for row in accepted.values():
        assert row["failed_gates"] == []
        assert row["decay"] == pytest.approx(row["test"]["ic"]["mean"] - row["train"]["ic"]["mean"])
        assert {g["name"] for g in row["gates"]} == {
            "sample_size", "null_baseline", "fold_consistency", "train_oos_sign",
        }
        assert all(g["passed"] for g in row["gates"])

    # Planted structure: trailing returns predict the forward return; the negated signal predicts the opposite.
    assert accepted["rank(returns)"]["test"]["ic"]["mean"] > 0.0
    assert accepted["rank(-returns)"]["test"]["ic"]["mean"] < 0.0

    # Selection uses train |IC| only, over the accepted candidates, top two. |IC| is compared at
    # 10 decimals and ties keep the proposal order: rank(returns) and rank(-returns) tie up to
    # rounding noise that differs by platform.
    proposed = ["rank(returns)", "rank(-returns)", "close +", "rank(volume)", "ts_mean(returns, 3)"]
    ranked = sorted(accepted.values(), key=lambda r: (round(abs(r["train"]["ic"]["mean"]), 10),
                                                      -proposed.index(r["expression"])), reverse=True)
    assert out["selected"] == [ranked[0]["expression"], ranked[1]["expression"]]
    assert {r["expression"] for r in out["candidates"] if r["selected"]} == set(out["selected"])

    windows = out["windows"]
    assert windows["scheme"] == "purged_walk_forward"
    assert windows["folds"] == 4 and windows["embargo_days"] == 21 and windows["purge_days"] == 21
    assert len(windows["folds_detail"]) == 4
    for detail in windows["folds_detail"]:
        assert detail["purged_days"] == (0 if detail["fold"] == 1 else 21)
        assert detail["embargoed_days"] == (0 if detail["fold"] == 4 else 21)
        assert detail["test_start"] <= detail["test_end"]


def test_a_signal_with_no_timing_information_fails_the_null_gate():
    """A 200-day-lagged return is independent of the next 21 days: it must not clear the null baseline."""
    close = _momentum_panel()
    out = _run(close, _stub(expressions=["rank(delay(returns, 200))"]), n=1, top_k=1)
    assert out["candidates"] == []
    assert out["status"] == "no_candidate_passed"
    (row,) = out["rejected"]
    assert row["failed_gates"], row
    assert "null_baseline" in row["failed_gates"] or "train_oos_sign" in row["failed_gates"]
    null_gate = next(g for g in row["gates"] if g["name"] == "null_baseline")
    assert null_gate["threshold"] is not None and null_gate["value"] is not None


def test_null_gate_threshold_is_the_95th_percentile_of_shuffled_draws():
    close = _momentum_panel()
    out = _run(close, _stub(expressions=["rank(returns)"]), n=1, top_k=1)
    (row,) = out["candidates"]
    gate = next(g for g in row["gates"] if g["name"] == "null_baseline")
    assert gate["passed"] is True
    assert gate["value"] > gate["threshold"] > 0.0
    assert out["null_baseline"]["quantile"] == 0.95
    assert out["null_baseline"]["draws_used"] >= fm.MIN_NULL_DRAWS


def test_leakage_tripwire_holds_for_every_fold_of_the_walk_forward():
    from showme.engine.services.purged_kfold import assert_no_leakage, purged_kfold_splits

    index = pd.bdate_range("2022-01-03", periods=520)
    folds, why = fm.purged_walk_forward(index, 21, 4)
    assert why is None and folds is not None and len(folds) == 4
    for fold in folds:
        # No training date may fall in the held-out block, the 21 dates before it, or the 21 after it.
        pos = index.get_indexer(fold.train)
        test_pos = index.get_indexer(fold.test)
        assert not set(pos) & set(test_pos)
        lo, hi = test_pos[0], test_pos[-1]
        assert not any(lo - 21 <= p <= hi + 21 for p in pos)
    raw = purged_kfold_splits(len(index), 4, purge_len=21, embargo_pct=21 / len(index))
    assert_no_leakage(raw, n=len(index))


def test_leakage_tripwire_fails_when_a_training_bar_sits_in_the_purge():
    from showme.engine.services.purged_kfold import LeakageError, assert_no_leakage, purged_kfold_splits

    raw = purged_kfold_splits(200, 4, purge_len=10, embargo_pct=0.05)
    bad = list(raw)
    tampered = type(raw[1])(
        fold=raw[1].fold, test_lo=raw[1].test_lo, test_hi=raw[1].test_hi,
        train_idx=np.union1d(raw[1].train_idx, [raw[1].test_lo - 1]),
        purged=raw[1].purged, embargoed=raw[1].embargoed,
    )
    bad[1] = tampered
    with pytest.raises(LeakageError):
        assert_no_leakage(bad, n=200)


def test_selection_never_uses_the_test_window():
    """Two accepted candidates are ranked by train IC alone, never by held-out IC."""
    close = _momentum_panel()
    out = _run(close, _stub(expressions=["rank(returns)", "rank(-returns)"]), n=2, top_k=1)
    assert out["candidates"], out
    # The twins tie on train |IC| at 10 decimals, so the first proposed one is selected.
    best = max(round(abs(r["train"]["ic"]["mean"]), 10) for r in out["candidates"])
    first_best = next(r for r in out["candidates"] if round(abs(r["train"]["ic"]["mean"]), 10) == best)
    assert out["selected"] == [first_best["expression"]] == ["rank(returns)"]


def test_short_walk_forward_history_is_reported_not_scored():
    folds, why = fm.purged_walk_forward(pd.bdate_range("2024-01-01", periods=100), 21, 4)
    assert folds is None and why


def test_model_failure_is_a_reported_state():
    out = _run(_growth_panel(), _stub(raise_exc=RuntimeError("anthropic returned HTTP 500")))
    assert out["status"] == "llm_error"
    assert "HTTP 500" in out["reason"]
    assert out["candidates"] == [] and out["selected"] == []


def test_unparseable_model_reply_is_a_reported_state():
    out = _run(_growth_panel(), _stub(text="I refuse"))
    assert out["status"] == "llm_error"
    assert "no JSON object" in out["reason"]


def test_all_candidates_invalid_is_no_valid_candidates():
    out = _run(_momentum_panel(), _stub(expressions=["close +", "os.system('x')"]), n=2)
    assert out["status"] == "no_valid_candidates"
    assert out["selected"] == [] and out["candidates"] == []
    assert all(r["train"] is None for r in out["rejected"])


def test_short_history_skips_the_model_entirely():
    calls: list = []
    out = _run(_growth_panel(n_dates=30), _stub(expressions=["rank(close)"], calls=calls))
    assert out["status"] == "insufficient_history"
    assert calls == []  # no tokens spent on a run that cannot be scored
    assert out["windows"] is None


# ----------------------------------------------------------- FACM handler


def _fake_target():
    from showme.engine.functions.portfolio.factm import LlmTarget

    return LlmTarget(provider="anthropic", model="claude-haiku-4-5", api_key="test-key-not-real")


def _run_facm(adapter, **params):
    from showme.engine.functions.portfolio.factm import FactorMiningFunction

    fn = FactorMiningFunction(deps=FunctionDeps(yfinance=adapter))
    return asyncio.run(fn.execute(**params))


def test_facm_is_registered_and_its_declared_inputs_are_read():
    import showme.engine.functions.portfolio.factm  # noqa: F401
    import showme.manifest.seeds.factm_seed  # noqa: F401
    from showme.manifest.registry import REGISTRY

    assert FunctionRegistry.get("FACM") is not None
    manifest = REGISTRY.get("FACM")
    names = {spec.name for spec in manifest.inputs}
    assert {"universe", "horizon", "days", "candidates", "top_k"} <= names
    assert manifest.caching.ttl_seconds == 0  # a paid call is never cached or re-run on a timer


def test_facm_rejects_a_short_universe_without_calling_anything(monkeypatch):
    from showme.engine.functions.portfolio.factm import FactorMiningFunction

    adapter = _BarsAdapter({})
    monkeypatch.setattr(FactorMiningFunction, "resolve_target", staticmethod(lambda: (None, "unused")))
    result = _run_facm(adapter, universe=["AAA", "BBB"])
    assert result.data["status"] == "input_error"
    assert adapter.calls == 0


def test_facm_without_a_configured_llm_sends_nothing(monkeypatch):
    from showme.engine.functions.portfolio.factm import FactorMiningFunction

    close = _growth_panel(n_names=6)
    adapter = _BarsAdapter(_bars_for(close))
    reason = "No Anthropic API key is set. Add one in Preferences to enable factor mining."
    monkeypatch.setattr(FactorMiningFunction, "resolve_target", staticmethod(lambda: (None, reason)))

    result = _run_facm(adapter, universe=list(close.columns))
    data = result.data
    assert data["status"] == "llm_not_configured"
    assert data["reason"] == reason
    assert data["data_mode"] == "unavailable"
    assert data["candidates"] == [] and data["selected"] == []
    assert result.sources == []
    assert adapter.calls == 0  # the market-data provider is not touched either


def test_facm_runs_the_loop_with_a_configured_stub_and_labels_results_modeled(monkeypatch):
    from showme.engine.functions.portfolio.factm import FactorMiningFunction

    close = _momentum_panel(n_names=12)
    adapter = _BarsAdapter(_bars_for(close))
    calls: list = []
    stub = _stub(
        expressions=["rank(returns)", "rank(-returns)", "close +", "ts_mean(returns, 5)", "rank(volume)"],
        calls=calls,
    )
    monkeypatch.setattr(FactorMiningFunction, "resolve_target", staticmethod(lambda: (_fake_target(), None)))
    monkeypatch.setattr(FactorMiningFunction, "make_call", staticmethod(lambda target: stub))

    result = _run_facm(adapter, universe=list(close.columns), candidates=5, top_k=2, confirm_cost=True)
    data = result.data
    assert data["status"] == "ok"
    assert data["data_mode"] == "modeled"
    assert data["as_of"]
    assert len(calls) == 1
    assert data["llm"]["provider"] == "anthropic"
    assert data["llm"]["tokens_in"] == 123 and data["llm"]["tokens_out"] == 45
    assert data["summary"]["proposed"] == 5
    assert data["summary"]["parsed"] == 4  # the malformed expression is counted out
    # Development-accepted candidates are scored once more on the untouched holdout. The stub's
    # ts_mean(returns, 5) passes the development gates but fails the holdout, so it is rejected
    # and only the candidate that survives the holdout is carried forward.
    assert data["selected"] == ["rank(returns)"]
    assert data["holdout"]["feedback_sees_holdout"] is False
    holdout_failures = {r["expression"]: r["failed_gates"] for r in data["rejected"]}
    assert any(name.startswith("holdout_") for name in holdout_failures["ts_mean(returns, 5)"])
    assert any("did not parse" in w for w in result.warnings)
    assert "llm:anthropic" in result.sources
    assert data["field_dictionary"]["decay"]


def test_facm_reports_a_model_error_without_crashing(monkeypatch):
    from showme.engine.functions.portfolio.factm import FactorMiningFunction

    close = _momentum_panel(n_names=12)
    adapter = _BarsAdapter(_bars_for(close))
    stub = _stub(raise_exc=RuntimeError("openai returned HTTP 401"))
    monkeypatch.setattr(FactorMiningFunction, "resolve_target", staticmethod(lambda: (_fake_target(), None)))
    monkeypatch.setattr(FactorMiningFunction, "make_call", staticmethod(lambda target: stub))

    result = _run_facm(adapter, universe=list(close.columns), confirm_cost=True)
    assert result.data["status"] == "llm_error"
    assert "HTTP 401" in result.data["reason"]
    assert result.data["data_mode"] == "unavailable"


def test_resolve_llm_target_names_the_missing_key(monkeypatch):
    from showme import llm_settings, secret_store
    from showme.engine.functions.portfolio import factm

    monkeypatch.setattr(llm_settings, "load", lambda: llm_settings.LlmSettings(provider="anthropic"))
    monkeypatch.setattr(secret_store, "resolve_key", lambda provider_id: (None, None))
    target, reason = factm.resolve_llm_target()
    assert target is None and "Anthropic API key" in reason


def test_resolve_llm_target_returns_the_saved_model_and_key(monkeypatch):
    from showme import llm_settings, secret_store
    from showme.engine.functions.portfolio import factm

    monkeypatch.setattr(llm_settings, "load", lambda: llm_settings.LlmSettings(provider="openai", model="gpt-4o-mini"))
    monkeypatch.setattr(secret_store, "resolve_key", lambda provider_id: ("test-key-not-real", "environment"))
    target, reason = factm.resolve_llm_target()
    assert reason is None
    assert (target.provider, target.model) == ("openai", "gpt-4o-mini")


def test_resolve_llm_target_refuses_providers_the_feature_does_not_call(monkeypatch):
    from showme import llm_settings
    from showme.engine.functions.portfolio import factm

    monkeypatch.setattr(
        llm_settings,
        "load",
        lambda: llm_settings.LlmSettings(provider="openai_compatible", model="local", base_url="http://localhost:11434/v1"),
    )
    target, reason = factm.resolve_llm_target()
    assert target is None and "openai_compatible" in reason


def test_bars_normalise_and_keep_missing_fields_as_absent():
    close = _growth_panel(n_names=2)
    frame = fd.normalise_bars(pd.DataFrame({"close": close["S0"].to_numpy()}, index=close.index))
    assert list(frame.columns) == ["close"]
    assert frame.index.tz is None  # naive calendar days, so symbols line up on one index


def test_model_call_stays_inside_the_client_request_limit(monkeypatch):
    """A model read longer than the client's 50 s request limit would show a timeout while the paid call still completes."""
    from showme.engine.functions.portfolio import factm
    from showme.engine.functions.quant import arena_llm

    seen: dict = {}

    async def fake_call(provider, model, system, user, *, api_key, timeout=30.0, transport=None):
        seen["timeout"] = timeout
        seen["api_key"] = api_key
        return arena_llm.LlmReply('{"candidates": []}', 3, 4)

    monkeypatch.setattr(arena_llm, "call_model", fake_call)
    call = factm.make_llm_call(factm.LlmTarget(provider="anthropic", model="m", api_key="k"))
    out = asyncio.run(call("sys", "user"))
    assert seen["timeout"] == factm.MODEL_TIMEOUT_SECONDS
    assert seen["timeout"] <= 30.0
    assert out.tokens_in == 3 and out.tokens_out == 4


def test_a_constant_signal_has_no_ic_on_any_platform():
    """Identical floats can leave a ~1e-17 std; that residue must not become an IC."""
    from showme.engine.services import factor_lab as fl
    from showme.engine.services.factor_mining import _mean_ic_numpy

    flat = np.full(12, 6.5 / 12)  # a percentile rank of twelve tied names
    forward = np.linspace(-0.02, 0.03, 12)
    assert fl.pearson(flat, forward) is None
    assert fl.pearson(forward, flat) is None
    assert _mean_ic_numpy(np.tile(flat, (4, 1)), np.tile(forward, (4, 1))) is None
    assert fl.pearson(forward, forward[::-1]) is not None


def test_sign_flipped_twins_keep_proposal_order_whatever_the_last_bits():
    """rank(x) and rank(-x) tie on |IC| up to rounding noise; the noise must not reorder them."""
    from showme.engine.services.factor_mining import _strength_key

    def row(name, mean):
        return {"expression": name, "train": {"ic": {"mean": mean}}}

    for noise in (3e-17, -3e-17):
        rows = [row("rank(returns)", 0.16886920902782482), row("rank(-returns)", -(0.16886920902782482 + noise)),
                row("weak", 0.05)]
        rows.sort(key=_strength_key)
        assert [r["expression"] for r in rows] == ["rank(returns)", "rank(-returns)", "weak"]

