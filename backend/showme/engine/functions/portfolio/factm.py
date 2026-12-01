"""FACM — Factor Mining: LLM-proposed factor expressions, screened and re-tested out of sample.

Handler for the 'Mine factors' action in FACT. The model is called only when the
user asks, and only with a provider the user has configured in llm settings and
a key in the secret store. Without that the result is ``llm_not_configured`` and
nothing is sent anywhere.

Data: daily bars from the yfinance adapter for the universe (the same source as
FACT). Results are labelled ``modeled``: the expressions are proposed by a model
and their IC is an in-sample and held-out estimate on one universe and date range,
not a tradable backtest.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any, Callable

import pandas as pd

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.functions.portfolio.fact import _DEFAULT_UNIVERSE, _as_list
from showme.engine.functions.quant import arena_llm
from showme.engine.services import factor_data as fd
from showme.engine.services import factor_lab as fl
from showme.engine.services import factor_mining as fm
from showme.engine.services import llm_pricing

LOG = logging.getLogger("showme.functions.factm")

_MIN_NAMES = 5
_MIN_HISTORY_ROWS = 300
# runFunction aborts a request on the client after 50 s and shows a timeout, while the
# server keeps running and the model call is still billed. Market data takes up to about
# 8 s, so a 30 s model read keeps one run inside the client limit; a retry after a timeout
# would otherwise pay for a second proposal.
MODEL_TIMEOUT_SECONDS = 30.0
_SUPPORTED_PROVIDERS = {"anthropic": "Anthropic", "openai": "OpenAI"}
_DEFAULT_DAYS = 365 * 4
_DEFAULT_HORIZON = 21


@dataclass(frozen=True)
class LlmTarget:
    provider: str
    model: str
    api_key: str


def resolve_llm_target() -> tuple[LlmTarget | None, str | None]:
    """The configured provider, model and key, or the reason none is usable. Never raises."""
    from showme import llm_settings, secret_store

    settings = llm_settings.load()
    label = _SUPPORTED_PROVIDERS.get(settings.provider)
    if label is None:
        return None, (
            "Factor mining uses an Anthropic or OpenAI model. The saved provider is "
            f"{settings.provider}, which this feature does not call."
        )
    key, _source = secret_store.resolve_key(settings.provider)
    if not key:
        return None, f"No {label} API key is set. Add one in Preferences to enable factor mining."
    return LlmTarget(provider=settings.provider, model=settings.model, api_key=key), None


def make_llm_call(target: LlmTarget) -> fm.LlmCall:
    """A model caller bound to one target. Keys are passed per call and never logged."""
    from showme.engine.functions.quant import arena_llm

    async def call(system: str, user: str) -> fm.LlmOutput:
        reply = await arena_llm.call_model(
            target.provider,
            target.model,
            system,
            user,
            api_key=target.api_key,
            timeout=MODEL_TIMEOUT_SECONDS,
        )
        return fm.LlmOutput(
            text=reply.text,
            model=f"{target.provider}:{target.model}",
            tokens_in=int(reply.input_tokens),
            tokens_out=int(reply.output_tokens),
        )

    return call


_METHODOLOGY = (
    "A model proposes candidate factors as single expressions in a fixed grammar (fields open, high, "
    "low, close, volume, returns; arithmetic; rank, zscore, delay, delta, ts_mean, ts_std, ts_min, "
    "ts_max, ts_rank, corr, log, abs, sign). The last 20% of dates are reserved as an untouched holdout "
    "before any proposal, with a purge of one horizon before it. Each candidate that parses is evaluated "
    "on the development dates: its per-date cross-sectional Pearson IC against the forward return over the "
    "horizon is measured on an in-sample window (the first 30% of the development dates, used for ranking "
    "only) and on purged, embargoed validation folds over the rest. Validation results of earlier rounds are "
    "the only feedback the model sees. After the rounds, each development-accepted candidate is scored once on "
    "the holdout with the same four gates: enough holdout dates; a holdout mean IC whose size exceeds the 95th "
    "percentile of the same statistic after shuffling the signal's dates (the null baseline); a majority of "
    "holdout folds with the same IC sign; and the same sign for train and holdout IC. Only candidates that pass "
    "every gate on the holdout are accepted; the top ones by absolute train IC are carried forward. Rejected "
    "candidates are listed separately with the gate each one failed. Expressions that fail to parse are listed "
    "with the error and are not evaluated. Results are modeled estimates on one universe and date range, not a "
    "backtest and not a recommendation."
)

_FIELD_DICTIONARY = {
    "candidates": "Accepted candidates: every gate passed on the held-out folds. Rejected ones are in `rejected`.",
    "rejected": "Candidates that failed a gate or did not parse or evaluate, with the failed gate names.",
    "gates": "Each gate with its value and threshold: sample_size, null_baseline, fold_consistency, train_oos_sign.",
    "train": "Pooled IC on the purged training dates: mean, ICIR, t-stat, p-value and the sample count.",
    "test": "Pooled IC on the held-out folds, after the purge and embargo of one horizon.",
    "decay": "Held-out mean IC minus train mean IC. A large negative value means the signal faded out of sample.",
    "null_baseline": "The shuffled-date null: quantile, draws requested and draws used.",
    "selected": "Top accepted candidates by absolute train IC, the only ones carried forward.",
    "holdout": "The untouched holdout window, its purge and folds. The model never sees holdout numbers.",
    "cost_estimate": "Estimated tokens and USD cost of the one model request, before any request is sent.",
    "tokens_in": "Input tokens the provider reported for this one proposal request.",
}


def _payload(
    status: str,
    reason: str | None,
    next_actions: list[str],
    *,
    symbols: list[str] | None = None,
    dropped: list[str] | None = None,
    candidates_requested: int | None = None,
    top_k: int | None = None,
    llm: dict[str, Any] | None = None,
    cost_estimate: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Every must-have key present; nothing estimated. Empty lists mean nothing was measured."""
    return {
        "status": status,
        "reason": reason,
        "as_of": None,
        "data_mode": "unavailable",
        "symbols": list(symbols or []),
        "dropped_symbols": list(dropped or []),
        "horizon_days": None,
        "candidates_requested": candidates_requested,
        "top_k": top_k,
        "llm": llm or {"provider": None, "model": None, "tokens_in": None, "tokens_out": None},
        "cost_estimate": cost_estimate,
        "windows": None,
        "candidates": [],
        "rejected": [],
        "null_baseline": None,
        "selected": [],
        "methodology": _METHODOLOGY,
        "field_dictionary": _FIELD_DICTIONARY,
        "next_actions": next_actions,
    }


def _as_bool(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value == 1
    return str(value or "").strip().lower() in {"1", "true", "yes", "on"}


def _as_int(value: Any, default: int) -> int | None:
    if value is None or value == "":
        return default
    try:
        return int(value)
    except (TypeError, ValueError):
        return None



def holdout_reuse_warning(result: dict[str, Any]) -> str | None:
    """Warning only when the final gates were not on a holdout that the feedback never sees.

    Since the untouched holdout is reserved before any round and feedback is built from the
    development folds only, the final gates are not optimistic from feedback and no warning is
    raised. The warning remains for a result that does not declare that split.
    """
    holdout = result.get("holdout") or {}
    if holdout.get("feedback_sees_holdout") is False:
        return None
    rounds = result.get("rounds") or []
    if int(result.get("rounds_requested") or 1) <= 1 or len(rounds) <= 1:
        return None
    return (
        "Rounds after the first were shown held-out results from earlier rounds, so the held-out folds "
        "guided the search and the passing candidates are optimistic. Confirm any selected expression "
        "on data that no round has seen."
    )


@FunctionRegistry.register
class FactorMiningFunction(BaseFunction):
    code = "FACM"
    name = "Factor Mining"
    category = "portfolio"
    description = (
        "LLM-proposed factor expressions in a safe grammar, scored by per-date IC on a train window and "
        "re-tested on a held-out window after an embargo. Runs only on request and only with a configured "
        "provider; results are labelled modeled."
    )

    # Seams for tests: the target lookup and the caller factory.
    resolve_target: Callable[[], tuple[LlmTarget | None, str | None]] = staticmethod(resolve_llm_target)
    make_call: Callable[[LlmTarget], fm.LlmCall] = staticmethod(make_llm_call)

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        symbols = _as_list(params.get("universe") or params.get("symbols"), _DEFAULT_UNIVERSE)
        horizon = _as_int(params.get("horizon"), _DEFAULT_HORIZON)
        days = _as_int(params.get("days"), _DEFAULT_DAYS)
        candidates = _as_int(params.get("candidates"), fm.DEFAULT_CANDIDATES)
        top_k = _as_int(params.get("top_k"), fm.DEFAULT_TOP_K)
        rounds = _as_int(params.get("rounds"), fm.DEFAULT_ROUNDS)

        if len(symbols) < _MIN_NAMES:
            return self._result(_payload(
                "input_error",
                f"Factor mining needs at least {_MIN_NAMES} symbols; got {len(symbols)}.",
                ["Add more symbols to the universe, or use the default large-cap set."],
            ), warnings=["Factor mining was not run: too few symbols."])
        if horizon is None or not 5 <= horizon <= 126:
            return self._result(_payload(
                "input_error", "horizon must be a whole number from 5 to 126 trading days.",
                ["Pass horizon as a whole number, e.g. 21."],
            ), warnings=["Factor mining was not run: invalid horizon."])
        if days is None or not 60 <= days <= 3650:
            return self._result(_payload(
                "input_error", "days must be a whole number from 60 to 3650 calendar days.",
                ["Pass days between 60 and 3650, e.g. 1460."],
            ), warnings=["Factor mining was not run: invalid lookback."])
        if candidates is None or not 2 <= candidates <= fm.MAX_CANDIDATES:
            return self._result(_payload(
                "input_error", f"candidates must be a whole number from 2 to {fm.MAX_CANDIDATES}.",
                [f"Pass candidates between 2 and {fm.MAX_CANDIDATES}."],
            ), warnings=["Factor mining was not run: invalid candidate count."])
        if top_k is None or not 1 <= top_k <= fm.MAX_TOP_K:
            return self._result(_payload(
                "input_error", f"top_k must be a whole number from 1 to {fm.MAX_TOP_K}.",
                [f"Pass top_k between 1 and {fm.MAX_TOP_K}."],
            ), warnings=["Factor mining was not run: invalid top_k."])
        if rounds is None or not 1 <= rounds <= fm.MAX_ROUNDS:
            return self._result(_payload(
                "input_error", f"rounds must be a whole number from 1 to {fm.MAX_ROUNDS}.",
                [f"Pass rounds between 1 and {fm.MAX_ROUNDS}."],
            ), warnings=["Factor mining was not run: invalid rounds."])

        target, reason = self.resolve_target()
        if target is None:
            return self._result(
                _payload(
                    "llm_not_configured",
                    reason or "No LLM is configured for factor mining.",
                    ["Open Preferences, choose an Anthropic or OpenAI provider and save its key."],
                    candidates_requested=candidates,
                    top_k=top_k,
                ),
                warnings=["Factor mining was not run: no LLM is configured. No data was sent."],
            )

        # The cost is shown before any request: without an explicit confirm_cost the
        # handler returns the estimate and calls neither the model nor the data provider.
        # Upper bound for the whole loop: every round's prompt, the feedback text carried into rounds
        # after the first, and the output ceiling of every round.
        system, user = fm.build_prompt(candidates, symbols, horizon)
        feedback_budget = "x" * fm.FEEDBACK_BUDGET_CHARS
        estimate = llm_pricing.estimate_cost(
            target.provider,
            target.model,
            input_text=(system + user) * rounds + feedback_budget * (rounds - 1),
            output_tokens_max=arena_llm.MAX_OUTPUT_TOKENS * rounds,
        ).as_dict()
        estimate["rounds"] = rounds
        if not _as_bool(params.get("confirm_cost")):
            if estimate["price_known"]:
                cost_text = f"about ${estimate['estimated_usd']:.4f} (upper bound, {estimate['price_vintage']})"
            else:
                cost_text = "not priced: this model is not in the price table, so only tokens are estimated"
            return self._result(
                _payload(
                    "cost_confirmation_required",
                    (
                        f"Up to {rounds} model request(s) to {target.provider}:{target.model}, "
                        f"estimated {estimate['input_tokens_est']} input tokens and up to "
                        f"{estimate['output_tokens_max']} output tokens in total, cost {cost_text}. "
                        "No market data or prompt has been sent yet. Later rounds send only the previous round's "
                        "expressions and gate results, never prices."
                    ),
                    ["Confirm the estimated cost to run factor mining."],
                    symbols=list(symbols),
                    candidates_requested=candidates,
                    top_k=top_k,
                    llm={"provider": target.provider, "model": f"{target.provider}:{target.model}",
                         "tokens_in": None, "tokens_out": None},
                    cost_estimate=estimate,
                ),
                warnings=["Factor mining is waiting for cost confirmation. Nothing was sent."],
            )

        bars = await fd.fetch_bars(self.deps, symbols, days)
        closes = fd.close_series(bars)
        usable = [s for s in symbols if s in closes and len(closes[s]) >= _MIN_HISTORY_ROWS]
        dropped = [s for s in symbols if s not in usable]
        if len(usable) < _MIN_NAMES:
            return self._result(
                _payload(
                    "provider_unavailable",
                    (
                        f"Only {len(usable)} of {len(symbols)} symbols have {_MIN_HISTORY_ROWS}+ daily closes "
                        f"from yfinance; mining needs {_MIN_NAMES}. No candidate was proposed."
                    ),
                    ["Retry once the market-data provider is reachable, or change the universe."],
                    symbols=usable,
                    dropped=dropped,
                    candidates_requested=candidates,
                    top_k=top_k,
                ),
                warnings=["Price history unavailable for most of the universe: no mining run."],
            )

        prices = pd.DataFrame({s: closes[s] for s in usable}).sort_index()
        prices = prices.dropna(how="all").ffill(limit=3)
        forward = fl.forward_returns(prices, horizon)
        panels = fd.field_panels(bars, usable, prices.index, prices)

        result = await fm.run_rounds(
            field_panels=panels,
            forward=forward,
            index=prices.index,
            horizon=horizon,
            n_candidates=candidates,
            top_k=top_k,
            llm_call=self.make_call(target),
            universe=usable,
            rounds=rounds,
        )

        llm_info = {
            "provider": target.provider,
            "model": result["llm"]["model"] or f"{target.provider}:{target.model}",
            "tokens_in": result["llm"]["tokens_in"],
            "tokens_out": result["llm"]["tokens_out"],
        }
        status = result["status"]
        as_of = _iso(prices.index[-1])
        warnings: list[str] = []
        if dropped:
            warnings.append(f"Symbols without enough price history were dropped: {', '.join(dropped)}.")
        all_rows = [*result["candidates"], *result["rejected"]]
        invalid = [c for c in all_rows if c["parse_status"] != "ok"]
        if invalid:
            warnings.append(f"{len(invalid)} candidate(s) did not parse or evaluate and were not scored.")
        gate_rejected = [c for c in result["rejected"] if c["parse_status"] == "ok" and c["failed_gates"]]
        if gate_rejected:
            warnings.append(f"{len(gate_rejected)} candidate(s) failed a held-out gate and were rejected.")
        holdout_warning = holdout_reuse_warning(result)
        if holdout_warning:
            warnings.append(holdout_warning)

        if status == "ok":
            next_actions = ["Compare the held-out IC with the train IC before relying on any selected expression."]
        elif status == "no_candidate_passed":
            next_actions = ["No candidate passed every gate. Try more candidates or a longer lookback, then run again."]
        elif status == "llm_error":
            next_actions = ["Check the provider key and model in Preferences, then run mining again."]
        else:
            next_actions = ["Use a longer lookback or a larger universe, then run mining again."]

        payload = _payload(
            status,
            result["reason"],
            next_actions,
            symbols=usable,
            dropped=dropped,
            candidates_requested=candidates,
            top_k=top_k,
            llm=llm_info,
            cost_estimate=estimate,
        )
        payload.update({
            "data_mode": "modeled" if status in ("ok", "no_candidate_passed", "no_valid_candidates") else "unavailable",
            "as_of": as_of,
            "horizon_days": horizon,
            "windows": result["windows"],
            "candidates": result["candidates"],
            "rejected": result["rejected"],
            "null_baseline": result["null_baseline"],
            "selected": result["selected"],
            "rounds": result["rounds"],
            "rounds_requested": result["rounds_requested"],
            "duplicates_dropped": result["duplicates_dropped"],
            "holdout": result.get("holdout"),
            "summary": {
                "universe": len(usable),
                "proposed": len(all_rows),
                "parsed": sum(1 for c in all_rows if c["parse_status"] == "ok"),
                "evaluated": sum(1 for c in all_rows if c["train"] is not None),
                "accepted": len(result["candidates"]),
                "rejected": len(result["rejected"]),
                "selected": len(result["selected"]),
                "as_of": as_of,
                "lookback_calendar_days": days,
            },
        })
        sources = ["yfinance"]
        if status != "input_error":
            sources.append(f"llm:{target.provider}")
        return self._result(payload, warnings=warnings, sources=sources)

    def _result(
        self,
        data: dict[str, Any],
        *,
        warnings: list[str] | None = None,
        sources: list[str] | None = None,
    ) -> FunctionResult:
        return FunctionResult(
            code=self.code,
            instrument=None,
            data=data,
            sources=list(sources or []),
            warnings=list(warnings or []),
            metadata={"live": False, "fallback": False, "status": data.get("status")},
        )


def _iso(value: Any) -> str | None:
    try:
        return pd.Timestamp(value).date().isoformat()
    except (TypeError, ValueError):
        return None


__all__ = ["FactorMiningFunction", "LlmTarget", "make_llm_call", "resolve_llm_target"]
