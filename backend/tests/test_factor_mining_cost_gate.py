"""Factor mining cost confirmation, the price estimate, and the FACM handler's gate outcomes.

The model and the market data are offline fakes. No test touches the network.
"""

from __future__ import annotations

import asyncio
import json

import numpy as np
import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.services import factor_mining as fm
from showme.engine.services import llm_pricing


def _momentum_panel(n_dates: int = 1300, n_names: int = 12, seed: int = 7) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    dates = pd.bdate_range("2022-01-03", periods=n_dates)
    eps = rng.normal(0.0, 0.01, size=(n_dates, n_names))
    ret = np.zeros_like(eps)
    for t in range(1, n_dates):
        ret[t] = 0.6 * ret[t - 1] + eps[t]
    close = 100.0 * np.exp(np.cumsum(ret, axis=0))
    return pd.DataFrame(close, index=dates, columns=[f"S{i}" for i in range(n_names)])


class _BarsAdapter:
    def __init__(self, frames):
        self._frames = frames
        self.calls = 0

    async def fetch(self, request):
        self.calls += 1
        return self._frames[request.instrument.symbol]


def _bars_for(close: pd.DataFrame) -> dict[str, pd.DataFrame]:
    frames = {}
    for col in close.columns:
        frames[col] = pd.DataFrame(
            {
                "open": close[col] * 0.99,
                "high": close[col] * 1.01,
                "low": close[col] * 0.98,
                "close": close[col],
                "volume": 1_000_000.0,
            },
            index=close.index,
        )
    return frames


def _stub(expressions: list[str], calls: list):
    text = json.dumps({"candidates": [{"expression": e, "rationale": "r"} for e in expressions]})

    async def call(system: str, user: str) -> fm.LlmOutput:
        calls.append((system, user))
        return fm.LlmOutput(text=text, model="stub:model", tokens_in=500, tokens_out=80)

    return call


def _target(provider: str = "anthropic", model: str = "claude-haiku-4-5"):
    from showme.engine.functions.portfolio.factm import LlmTarget

    return LlmTarget(provider=provider, model=model, api_key="test-key-not-real")


def _run(adapter, monkeypatch, *, target, stub=None, **params):
    from showme.engine.functions.portfolio.factm import FactorMiningFunction

    monkeypatch.setattr(FactorMiningFunction, "resolve_target", staticmethod(lambda: (target, None)))
    if stub is not None:
        monkeypatch.setattr(FactorMiningFunction, "make_call", staticmethod(lambda t: stub))
    fn = FactorMiningFunction(deps=FunctionDeps(yfinance=adapter))
    return asyncio.run(fn.execute(**params))


# ---------------------------------------------------------------- pricing


def test_registration_is_still_in_place():
    import showme.engine.functions.portfolio.factm  # noqa: F401

    assert FunctionRegistry.get("FACM") is not None


def test_estimate_uses_the_reference_price_and_is_an_upper_bound():
    est = llm_pricing.estimate_cost("anthropic", "claude-haiku-4-5", input_text="x" * 4000, output_tokens_max=700)
    assert est.price_known is True
    assert est.input_tokens_est == 1000
    expected = (1000 * 1.00 + 700 * 5.00) / 1_000_000.0
    assert est.estimated_usd == pytest.approx(expected, rel=1e-6)
    assert est.price_vintage == llm_pricing.PRICE_VINTAGE


def test_unknown_model_gets_tokens_but_no_invented_price():
    est = llm_pricing.estimate_cost("openai", "some-future-model", input_text="x" * 40, output_tokens_max=700)
    assert est.price_known is False
    assert est.estimated_usd is None and est.price_vintage is None
    assert est.input_tokens_est == 10 and est.output_tokens_max == 700


def test_price_lookup_is_case_insensitive_on_provider_only():
    assert llm_pricing.price_for("OpenAI", "gpt-4o-mini") == (0.15, 0.60)
    assert llm_pricing.price_for("openai", "GPT-4O-MINI") is None


# -------------------------------------------------------- cost confirmation


def test_without_confirmation_the_run_only_returns_the_estimate(monkeypatch):
    close = _momentum_panel()
    adapter = _BarsAdapter(_bars_for(close))
    calls: list = []
    result = _run(
        adapter, monkeypatch, target=_target(), stub=_stub(["rank(returns)"], calls),
        universe=list(close.columns),
    )
    data = result.data
    assert data["status"] == "cost_confirmation_required"
    assert calls == []  # the model is not called
    assert adapter.calls == 0  # the market data is not fetched either
    assert result.sources == []
    est = data["cost_estimate"]
    assert est["price_known"] is True
    assert est["estimated_usd"] > 0
    assert est["output_tokens_max"] == 700
    assert "No market data or prompt has been sent yet." in data["reason"]


@pytest.mark.parametrize("flag", [True, "true", "1", "yes"])
def test_confirmation_accepts_the_usual_truthy_forms(monkeypatch, flag):
    close = _momentum_panel()
    adapter = _BarsAdapter(_bars_for(close))
    calls: list = []
    result = _run(
        adapter, monkeypatch, target=_target(), stub=_stub(["rank(returns)"], calls),
        universe=list(close.columns), confirm_cost=flag,
    )
    assert result.data["status"] != "cost_confirmation_required"
    assert len(calls) == 1


def test_confirmation_false_is_not_an_opt_in(monkeypatch):
    close = _momentum_panel()
    adapter = _BarsAdapter(_bars_for(close))
    calls: list = []
    result = _run(
        adapter, monkeypatch, target=_target(), stub=_stub(["rank(returns)"], calls),
        universe=list(close.columns), confirm_cost="false",
    )
    assert result.data["status"] == "cost_confirmation_required"
    assert calls == []


def test_unpriced_model_says_so_in_the_estimate(monkeypatch):
    close = _momentum_panel()
    adapter = _BarsAdapter(_bars_for(close))
    result = _run(
        adapter, monkeypatch, target=_target("openai", "future-model"), stub=None,
        universe=list(close.columns),
    )
    data = result.data
    assert data["status"] == "cost_confirmation_required"
    assert data["cost_estimate"]["price_known"] is False
    assert "not priced" in data["reason"]


# ----------------------------------------------------------- gate outcomes


def test_a_run_where_nothing_passes_reports_no_candidate_passed(monkeypatch):
    close = _momentum_panel()
    adapter = _BarsAdapter(_bars_for(close))
    calls: list = []
    result = _run(
        adapter, monkeypatch, target=_target(), stub=_stub(["rank(delay(returns, 200))"], calls),
        universe=list(close.columns), candidates=2, top_k=2, confirm_cost=True,
    )
    data = result.data
    assert data["status"] == "no_candidate_passed"
    assert data["data_mode"] == "modeled"
    assert data["candidates"] == []
    assert data["selected"] == []
    assert len(data["rejected"]) == 1
    assert data["rejected"][0]["failed_gates"]
    assert data["summary"]["accepted"] == 0 and data["summary"]["rejected"] == 1
    assert any("failed a held-out gate" in w for w in result.warnings)
    assert data["cost_estimate"]["price_known"] is True
    assert data["null_baseline"]["quantile"] == 0.95


def test_a_run_with_a_passing_candidate_lists_it_as_accepted(monkeypatch):
    close = _momentum_panel()
    adapter = _BarsAdapter(_bars_for(close))
    calls: list = []
    result = _run(
        adapter, monkeypatch, target=_target(), stub=_stub(["rank(returns)", "rank(delay(returns, 200))"], calls),
        universe=list(close.columns), candidates=2, top_k=1, confirm_cost=True,
    )
    data = result.data
    assert data["status"] == "ok"
    assert [r["expression"] for r in data["candidates"]] == ["rank(returns)"]
    assert [r["expression"] for r in data["rejected"]] == ["rank(delay(returns, 200))"]
    assert data["selected"] == ["rank(returns)"]
    assert data["windows"]["scheme"] == "purged_walk_forward"
