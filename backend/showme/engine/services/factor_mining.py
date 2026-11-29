"""LLM-proposed factor expressions, screened on a train window and re-tested out of sample.

The model proposes candidate expressions in the factor_expr grammar as JSON.
Each candidate is parsed first; one that does not parse is listed with its
error and never evaluated. A parsed candidate is evaluated on the bars and its
per-date cross-sectional IC is measured on a train window. The top candidates by
absolute train IC are then reported with their held-out test IC. Every
candidate's test IC is shown so the selection is visible, but selection itself
uses the train window only.

Windows: the sample is split at TRAIN_FRACTION of the dates. Train samples stop
one horizon before the split and test samples start at it, so no forward return
used for training overlaps the test window (an embargo of one horizon).

The LLM is injected as a callable so tests never touch the network. Nothing in
this module invents a number: a candidate without enough dates reports None.
"""

from __future__ import annotations

import json
import logging
import re
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Mapping

import pandas as pd

from showme.engine.services import factor_expr as fx
from showme.engine.services import factor_lab as fl
from showme.engine.services.factor_data import score_block

LOG = logging.getLogger("showme.factor_mining")

# The provider call caps output at 700 tokens (arena_llm.MAX_OUTPUT_TOKENS); at
# roughly 60 tokens per candidate, ten is the largest list that fits reliably.
MAX_CANDIDATES = 10
DEFAULT_CANDIDATES = 6
MAX_TOP_K = 5
DEFAULT_TOP_K = 3
TRAIN_FRACTION = 0.6
MIN_SAMPLES_PER_WINDOW = 4
MAX_RATIONALE_CHARS = 300


@dataclass(frozen=True)
class LlmOutput:
    """What the mining loop needs back from the model."""

    text: str
    model: str
    tokens_in: int = 0
    tokens_out: int = 0


LlmCall = Callable[[str, str], Awaitable[LlmOutput]]


SYSTEM_PROMPT = (
    "You propose candidate equity factors for cross-sectional ranking. Each factor is ONE arithmetic "
    "expression over daily price data for a universe of stocks. Higher values must predict a higher "
    "forward return over the horizon. Use ONLY this grammar.\n"
    "Fields: open, high, low, close, volume, returns (returns = daily close change).\n"
    "Operators: + - * / and parentheses. Numbers are literals.\n"
    "Functions: rank(x), zscore(x) (cross-sectional, per date); delay(x,n), delta(x,n), "
    "ts_mean(x,n), ts_std(x,n), ts_min(x,n), ts_max(x,n), ts_rank(x,n), corr(x,y,n) (trailing, per symbol); "
    "log(x), abs(x), sign(x).\n"
    "The window n must be a whole-number literal from 1 to 252. No other names, no attribute access, "
    "no indexing, no strings, no assignments.\n"
    "Reply with ONLY a JSON object of this exact shape and nothing else: "
    '{"candidates":[{"expression":"<one expression>","rationale":"<one sentence on why it should work>"}]}'
)


def build_prompt(n: int, universe: list[str], horizon: int) -> tuple[str, str]:
    """System and user text for one proposal request. Carries no market data."""
    user = (
        f"Propose exactly {int(n)} distinct candidate factors for a universe of {len(universe)} "
        f"stocks, ranked over a {int(horizon)}-trading-day forward return. Vary the ideas: mix "
        "momentum, reversal, volatility, volume and liquidity, and price-volume correlation."
    )
    return SYSTEM_PROMPT, user


_FENCE = re.compile(r"^```(?:json)?\s*|\s*```$", re.IGNORECASE)


def parse_candidates(text: str, limit: int) -> tuple[list[dict[str, str]], str | None]:
    """Candidates from a model reply: ``([{expression, rationale}, ...], error)``.

    Malformed entries are kept with an empty expression so they show up as
    invalid rather than vanishing. Never raises.
    """
    raw = _FENCE.sub("", (text or "").strip()).strip()
    start, end = raw.find("{"), raw.rfind("}")
    if start < 0 or end <= start:
        return [], "the reply contains no JSON object"
    try:
        obj = json.loads(raw[start : end + 1])
    except json.JSONDecodeError:
        return [], "the reply JSON does not parse"
    if not isinstance(obj, dict) or not isinstance(obj.get("candidates"), list):
        return [], "the reply must contain a candidates list"
    out: list[dict[str, str]] = []
    for item in obj["candidates"][: max(0, int(limit))]:
        if not isinstance(item, dict):
            out.append({"expression": "", "rationale": "", "malformed": "candidate is not an object"})
            continue
        expression = item.get("expression")
        rationale = item.get("rationale")
        if not isinstance(expression, str):
            out.append({"expression": "", "rationale": "", "malformed": "expression is not text"})
            continue
        out.append({
            "expression": expression.strip(),
            "rationale": str(rationale or "").strip()[:MAX_RATIONALE_CHARS],
            "malformed": "",
        })
    if not out:
        return [], "the candidates list is empty"
    return out, None


def split_windows(index: pd.Index, horizon: int) -> tuple[pd.Index, pd.Index] | None:
    """Non-overlapping train and test sample dates with an embargo of one horizon.

    Returns None when either window would hold fewer than MIN_SAMPLES_PER_WINDOW samples.
    """
    horizon = max(1, int(horizon))
    cut = int(len(index) * TRAIN_FRACTION)
    train_pool = index[: max(0, cut - horizon)]
    test_pool = index[cut : max(cut, len(index) - horizon)]
    train = fl.sample_every(train_pool, horizon)
    test = fl.sample_every(test_pool, horizon)
    if len(train) < MIN_SAMPLES_PER_WINDOW or len(test) < MIN_SAMPLES_PER_WINDOW:
        return None
    return train, test


def _window_stats(panel: pd.DataFrame, forward: pd.DataFrame, sample: pd.Index, buckets: int) -> dict[str, Any]:
    block = score_block(panel, forward, sample, buckets=buckets)
    return {
        "samples": int(block["ic"]["n"]),
        "ic": block["ic"],
        "rank_ic": block["rank_ic"],
        "names_median": block["names_median"],
    }


def _mean(stats: dict[str, Any] | None) -> float | None:
    if not stats:
        return None
    value = stats["ic"]["mean"]
    return float(value) if value is not None else None


def _row(item: dict[str, str]) -> dict[str, Any]:
    return {
        "expression": item.get("expression", ""),
        "rationale": item.get("rationale", ""),
        "parse_status": "invalid",
        "parse_error": None,
        "fields": [],
        "eval_error": None,
        "train": None,
        "test": None,
        "decay": None,
        "selected": False,
    }


async def run_mining(
    *,
    field_panels: Mapping[str, pd.DataFrame],
    forward: pd.DataFrame,
    index: pd.Index,
    horizon: int,
    n_candidates: int,
    top_k: int,
    llm_call: LlmCall | None,
    universe: list[str],
    buckets: int = 5,
) -> dict[str, Any]:
    """Run one proposal, screening and out-of-sample pass. Pure apart from the awaited model call.

    Result keys: status, reason, candidates, selected, windows, llm (model and
    token counts). ``status`` is one of ``ok``, ``insufficient_history``,
    ``llm_error`` or ``no_valid_candidates``. The model is called only after the
    windows check passes, so a short history costs nothing.
    """
    out: dict[str, Any] = {
        "status": "ok",
        "reason": None,
        "candidates": [],
        "selected": [],
        "windows": None,
        "llm": {"model": None, "tokens_in": None, "tokens_out": None},
    }
    windows = split_windows(index, horizon)
    if windows is None:
        out["status"] = "insufficient_history"
        out["reason"] = (
            f"Not enough dates for a train and a held-out window at a {horizon}-day horizon "
            f"(each needs at least {MIN_SAMPLES_PER_WINDOW} non-overlapping samples)."
        )
        return out
    train_idx, test_idx = windows
    out["windows"] = {
        "train_start": _iso(train_idx[0]),
        "train_end": _iso(train_idx[-1]),
        "test_start": _iso(test_idx[0]),
        "test_end": _iso(test_idx[-1]),
        "train_samples": int(len(train_idx)),
        "test_samples": int(len(test_idx)),
        "embargo_days": int(horizon),
    }

    system, user = build_prompt(n_candidates, universe, horizon)
    try:
        if llm_call is None:
            raise RuntimeError("no LLM caller was provided")
        reply = await llm_call(system, user)
    except Exception as exc:  # noqa: BLE001 - the model failing is a reported state, not a crash
        out["status"] = "llm_error"
        out["reason"] = str(exc) or type(exc).__name__
        return out

    out["llm"] = {
        "model": reply.model,
        "tokens_in": int(reply.tokens_in),
        "tokens_out": int(reply.tokens_out),
    }
    LOG.info("factor mining run: model=%s tokens_in=%d tokens_out=%d", reply.model, reply.tokens_in, reply.tokens_out)

    items, error = parse_candidates(reply.text, n_candidates)
    if error:
        out["status"] = "llm_error"
        out["reason"] = error
        return out

    rows: list[dict[str, Any]] = []
    for item in items:
        row = _row(item)
        if item.get("malformed"):
            row["parse_error"] = item["malformed"]
            rows.append(row)
            continue
        try:
            node = fx.parse(row["expression"])
        except fx.FactorExprError as exc:
            row["parse_error"] = str(exc)
            rows.append(row)
            continue
        row["parse_status"] = "ok"
        row["fields"] = sorted(fx.referenced_fields(node))
        try:
            panel = fx.evaluate(node, field_panels)
        except fx.FactorExprError as exc:
            row["eval_error"] = str(exc)
            rows.append(row)
            continue
        row["train"] = _window_stats(panel, forward, train_idx, buckets)
        row["test"] = _window_stats(panel, forward, test_idx, buckets)
        train_mean, test_mean = _mean(row["train"]), _mean(row["test"])
        if train_mean is not None and test_mean is not None:
            row["decay"] = test_mean - train_mean
        rows.append(row)

    scored = [r for r in rows if _mean(r["train"]) is not None]
    scored.sort(key=lambda r: -abs(_mean(r["train"]) or 0.0))
    chosen = scored[: max(1, min(int(top_k), MAX_TOP_K))]
    for row in chosen:
        row["selected"] = True
    out["candidates"] = rows
    out["selected"] = [r["expression"] for r in chosen]
    if not scored:
        out["status"] = "no_valid_candidates"
        out["reason"] = "No candidate parsed and evaluated to a usable IC on the train window."
    return out


def _iso(value: Any) -> str | None:
    try:
        return pd.Timestamp(value).date().isoformat()
    except (TypeError, ValueError):
        return None


__all__ = [
    "DEFAULT_CANDIDATES",
    "DEFAULT_TOP_K",
    "LlmCall",
    "LlmOutput",
    "MAX_CANDIDATES",
    "MAX_TOP_K",
    "build_prompt",
    "parse_candidates",
    "run_mining",
    "split_windows",
]
