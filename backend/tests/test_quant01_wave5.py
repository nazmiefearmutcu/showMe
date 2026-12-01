"""Wave 5 finish pass (quant01): Alpha Arena prompt logging, decision log bounds,
the evaluation report's shared rank IC, and the registration of the arena handler.

Network is mocked: the market fetcher, the model call and funding are in-test stand-ins.
"""
from __future__ import annotations

import asyncio
import json
import re

import numpy as np
import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.quant import arena as arena_mod
from showme.engine.functions.quant import arena_llm as llm
from showme.engine.functions.quant.arena_book import MAX_PROMPT_TEXT_LOG, AgentBook
from showme.engine.services import eval_report as er
from showme.engine.services import factor_lab

T0 = 1_800_000_000_000
HOUR = 3_600_000
CONFIG = {
    "agents": [
        {"name": "Alpha", "provider": "anthropic", "model": "model-a", "prompt": "Trend follower."},
        {"name": "Beta", "provider": "openai", "model": "model-b", "prompt": ""},
    ],
    "symbols": ["BTC-USD", "ETH-USD"],
    "starting_capital": 10_000,
    "fee_bps": 10,
    "slippage_bps": 5,
    "round_seconds": 900,
}


def _bars(last: dict[str, float]) -> dict[str, list[tuple[int, float]]]:
    out: dict[str, list[tuple[int, float]]] = {}
    for sym, close in last.items():
        out[sym] = [(T0 - (30 - i) * HOUR, close * (0.9 + 0.1 * i / 30)) for i in range(31)]
        out[sym][-1] = (T0, close)
    return out


class _Clock:
    now = T0

    def __call__(self) -> int:
        return self.now


@pytest.fixture
def runtime(tmp_path, monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-test-not-real")
    monkeypatch.setenv("OPENAI_API_KEY", "sk-test-not-real")
    clock = _Clock()
    bars = _bars({"BTC-USD": 100.0, "ETH-USD": 50.0})
    replies = {
        "model-a": '{"targets":[{"symbol":"BTC-USD","weight":0.5}],"rationale":"up"}',
        "model-b": '{"targets":[{"symbol":"ETH-USD","weight":0.2}],"rationale":"eth"}',
    }

    async def fetcher(symbols):
        return {s: bars.get(s, []) for s in symbols}, {}

    async def llm_call(provider, model, system, user):
        return llm.LlmReply(replies[model], input_tokens=100, output_tokens=20)

    async def funding_fetcher(symbols, start_ms, end_ms):
        return {s: [] for s in symbols}, {}

    arena_mod.RUNTIME.store_path = tmp_path / "arena_state.json"
    arena_mod.RUNTIME.clock = clock
    arena_mod.RUNTIME.fetcher = fetcher
    arena_mod.RUNTIME.llm = llm_call
    arena_mod.RUNTIME.funding_fetcher = funding_fetcher
    yield
    arena_mod.RUNTIME.store_path = None
    arena_mod.RUNTIME.clock = None
    arena_mod.RUNTIME.fetcher = None
    arena_mod.RUNTIME.llm = None
    arena_mod.RUNTIME.funding_fetcher = None


def _call(**params):
    return asyncio.run(arena_mod.ARENAFunction().execute(**params)).data


def test_arena_handler_is_registered_under_its_code():
    assert FunctionRegistry.get("ARENA") is arena_mod.ARENAFunction


def test_each_decision_logs_the_prompt_hash_size_and_token_use(runtime):
    _call(action="configure", config=json.dumps(CONFIG))
    data = _call(action="view")
    assert data["rounds"] == 1
    decisions = [d for d in data["decisions"] if d.get("status") == "ok"]
    assert len(decisions) == 2
    for d in decisions:
        assert re.fullmatch(r"[0-9a-f]{64}", d["prompt_sha256"])
        assert d["prompt_chars"] > 0
        assert d["input_tokens"] == 100 and d["output_tokens"] == 20
        # The pane payload carries the hash, never the full prompt text.
        assert "prompt" not in d


def test_audit_bundle_keeps_the_full_prompt_that_was_sent(runtime):
    _call(action="configure", config=json.dumps(CONFIG))
    data = _call(action="report")
    bundle = data["report"]["json"]
    prompts = [d["prompt"] for d in bundle["decisions"] if d.get("prompt")]
    assert prompts, "the audit bundle must carry the prompt text"
    assert all("market_snapshot" in p and "your_paper_book" in p for p in prompts)
    assert any("Trend follower." in p for p in prompts)


def test_last_round_agents_in_the_payload_carry_no_prompt_text(runtime):
    _call(action="configure", config=json.dumps(CONFIG))
    data = _call(action="view")
    assert data["last_round_agents"]
    for entry in data["last_round_agents"]:
        assert "prompt" not in entry
        assert re.fullmatch(r"[0-9a-f]{64}", entry["prompt_sha256"])


def test_book_keeps_full_prompt_text_only_for_the_newest_decisions():
    book = AgentBook("Alpha", 10_000.0, fee_bps=10.0, slippage_bps=5.0)
    total = MAX_PROMPT_TEXT_LOG + 5
    for i in range(total):
        book.record_decision({"round": i, "status": "ok", "prompt": f"p{i}", "prompt_sha256": "x" * 64})
    assert all("prompt" not in d for d in book.decisions[: total - MAX_PROMPT_TEXT_LOG])
    kept = book.decisions[total - MAX_PROMPT_TEXT_LOG :]
    assert [d["prompt"] for d in kept] == [f"p{i}" for i in range(5, total)]
    # Every decision keeps its hash, so the audit trail is complete even after trimming.
    assert all(d["prompt_sha256"] == "x" * 64 for d in book.decisions)


def test_evaluation_rank_ic_is_the_shared_factor_lab_rank_ic():
    rng = np.random.default_rng(4)
    dates = pd.bdate_range("2024-01-01", periods=30)
    names = [f"S{i}" for i in range(12)]
    scores = pd.DataFrame(rng.normal(size=(30, 12)), index=dates, columns=names)
    fwd = scores * 0.3 + pd.DataFrame(rng.normal(size=(30, 12)), index=dates, columns=names)
    ours = er.per_date_ic(scores, fwd)
    shared = factor_lab.cross_sectional_ic(scores, fwd, min_names=5)["rank_ic"].dropna()
    pd.testing.assert_series_equal(ours, shared.astype(float).sort_index(), check_names=False)
    assert len(ours) == 30


# --- PORT_OPT decay estimator and the CVaR tail input -------------------------


def test_uniform_decay_weights_reproduce_the_sample_covariance_and_mean():
    from showme.engine.services import optimizer_methods as om

    rng = np.random.default_rng(21)
    returns = pd.DataFrame(rng.normal(0.0005, 0.012, size=(150, 3)), columns=["A", "B", "C"])
    # A half-life this long makes the scenario weights uniform, so the decayed estimator must
    # equal the classic ddof=1 sample estimate (it used to be low by a factor (T-1)/T).
    mu, cov, _ = om._scenario_inputs(returns, np.zeros((3, 3)), 1e12)
    assert np.allclose(mu, returns.mean().to_numpy() * om.TRADING_DAYS, rtol=1e-9)
    assert np.allclose(cov, returns.cov().to_numpy() * om.TRADING_DAYS, rtol=1e-9)


def test_decayed_covariance_is_a_weighted_estimate_with_the_unbiased_correction():
    from showme.engine.services import optimizer_methods as om

    rng = np.random.default_rng(5)
    returns = pd.DataFrame(rng.normal(0.0, 0.01, size=(200, 2)), columns=["A", "B"])
    p = om.decay_scenario_weights(200, 40)
    R = returns.to_numpy()
    mu = p @ R
    expected = (R - mu).T @ np.diag(p) @ (R - mu) / (1.0 - np.sum(p ** 2)) * om.TRADING_DAYS
    _, cov, weights = om._scenario_inputs(returns, np.zeros((2, 2)), 40)
    assert np.allclose(weights, p)
    assert np.allclose(cov, expected, rtol=1e-10)


def test_cvar_alpha_is_a_declared_manifest_input_for_port_opt():
    from showme.manifest import REGISTRY, load_seeds

    load_seeds()
    names = {spec.name for spec in REGISTRY.get("PORT_OPT").inputs}
    assert "cvar_alpha" in names
    spec = next(s for s in REGISTRY.get("PORT_OPT").inputs if s.name == "cvar_alpha")
    assert spec.min == pytest.approx(0.01) and spec.max == pytest.approx(0.25)


def test_port_opt_reads_cvar_alpha_from_the_request_and_reports_its_tail():
    import asyncio

    from showme.engine.core.base_function import FunctionDeps
    from showme.engine.functions.portfolio.port_opt import PortOptFunction

    from test_port_opt_erc_and_rf import SYMBOLS, _FakeYFinance, _VOLS

    fn = PortOptFunction(deps=FunctionDeps(yfinance=_FakeYFinance(_VOLS)))
    result = asyncio.run(fn.execute(symbols=SYMBOLS, mode="cvar", live=True, days=756, cvar_alpha=0.1))
    assert result.data["cvar"]["alpha"] == pytest.approx(0.1)
    assert result.data["cvar"]["tail_scenarios"] >= 1
