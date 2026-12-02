"""LLM-proposed factor expressions, screened by purged walk-forward folds and null-baseline gates.

The model proposes candidate expressions in the factor_expr grammar as JSON.
Each candidate is parsed first; one that does not parse is listed with its
error and never evaluated. A parsed candidate is evaluated on the bars and its
per-date cross-sectional IC is measured on an in-sample window (the first
``IN_SAMPLE_FRACTION`` of dates, ranking only) and on purged, embargoed held-out
folds (``purged_kfold.purged_kfold_splits``) over the remaining dates. The in-sample
window stops one horizon before the held-out region, so no training label overlaps it.

In the multi-round loop (``run_rounds``) the last ``HOLDOUT_FRACTION`` of the dates is reserved as an
untouched holdout before any round runs. Rounds, their feedback and the development gates use only the
earlier dates; the holdout is scored once after the loop, and only candidates that pass the same gates there
are accepted. The model never sees holdout numbers.

A candidate is accepted only when it passes every gate on the held-out folds:

* sample_size: enough non-overlapping held-out dates in total.
* null_baseline: the absolute held-out mean IC exceeds the 95th percentile of the
  absolute mean IC obtained when the candidate's signal dates are shuffled
  against the forward returns (the null distribution of "no timing skill").
* fold_consistency: a majority of held-out folds carry the same IC sign as the
  pooled held-out IC.
* train_oos_sign: the training IC and the held-out IC have the same non-zero sign.

Only accepted candidates are listed as candidates; the top ``top_k`` of them by
absolute training IC are carried forward. Rejected candidates are kept in a
separate list that names the gate each one failed. Selection uses training IC
only; the held-out gates decide acceptance, so the held-out numbers are never
used to rank.

The LLM is injected as a callable so tests never touch the network. Nothing in
this module invents a number: a statistic without enough data is None, and a
gate that cannot be evaluated fails and says why.
"""

from __future__ import annotations

import json
import logging
import re
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Mapping

import numpy as np
import pandas as pd

from showme.engine.services import factor_expr as fx
from showme.engine.services import factor_lab as fl
from showme.engine.services.purged_kfold import PurgedFold, assert_no_leakage, purged_kfold_splits

LOG = logging.getLogger("showme.factor_mining")

# The provider call caps output at 700 tokens (arena_llm.MAX_OUTPUT_TOKENS); at
# roughly 60 tokens per candidate, ten is the largest list that fits reliably.
MAX_CANDIDATES = 10
DEFAULT_CANDIDATES = 6
MAX_TOP_K = 5
DEFAULT_TOP_K = 3
DEFAULT_FOLDS = 4
MIN_FOLDS = 2
MAX_FOLDS = 6
MIN_SAMPLES_PER_WINDOW = 4
MAX_RATIONALE_CHARS = 300
IN_SAMPLE_FRACTION = 0.3
NULL_DRAWS = 50
MIN_NULL_DRAWS = 10
NULL_QUANTILE = 0.95
NULL_SEED = 0
# Share of the dates reserved as an untouched holdout. The holdout is built before any round runs,
# is never shown to the model (feedback is built from the development folds only) and is scored once,
# after the loop, by the same four gates. Only holdout-confirmed candidates are accepted.
HOLDOUT_FRACTION = 0.2

GATE_LABELS: dict[str, str] = {
    "parse": "Expression parses in the grammar",
    "evaluation": "Expression evaluates on this universe",
    "sample_size": "Enough held-out dates",
    "null_baseline": "Beats the shuffled-date null",
    "fold_consistency": "Majority of held-out folds agree",
    "train_oos_sign": "Train and held-out IC share a sign",
}
for _gate_name in ("sample_size", "null_baseline", "fold_consistency", "train_oos_sign"):
    GATE_LABELS[f"holdout_{_gate_name}"] = f"Untouched holdout: {GATE_LABELS[_gate_name]}"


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


MAX_ROUNDS = 3
DEFAULT_ROUNDS = 1
# Expressions fed back to the model per round, and the character budget used to price a round.
FEEDBACK_MAX_ROWS = 10
FEEDBACK_BUDGET_CHARS = FEEDBACK_MAX_ROWS * 260


def build_prompt(n: int, universe: list[str], horizon: int, feedback: str | None = None) -> tuple[str, str]:
    """System and user text for one proposal request. Carries no market data.

    ``feedback`` is the summary of the previous round (expressions and their gate results), or None
    for the first round. It is statistics about the model's own expressions, never prices.
    """
    user = (
        f"Propose exactly {int(n)} distinct candidate factors for a universe of {len(universe)} "
        f"stocks, ranked over a {int(horizon)}-trading-day forward return. Vary the ideas: mix "
        "momentum, reversal, volatility, volume and liquidity, and price-volume correlation."
    )
    if feedback:
        user = f"{user}\n\n{feedback}"
    return SYSTEM_PROMPT, user


def _fmt_ic(value: float | None) -> str:
    return "n/a" if value is None else f"{value:+.4f}"


def build_feedback(rows: list[dict[str, Any]]) -> str:
    """Compact summary of one round's candidates for the next round's prompt.

    Each line names the expression, its train and held-out mean IC (or why it was not
    scored) and the gates it failed. No prices, no dates, at most ``FEEDBACK_MAX_ROWS`` lines.
    """
    lines: list[str] = []
    for row in rows[:FEEDBACK_MAX_ROWS]:
        expr = str(row.get("expression") or "")[:200]
        if row.get("parse_status") != "ok":
            reason = str(row.get("reason") or row.get("parse_error") or "did not parse").strip()[:120]
            lines.append(f"- {expr}: not scored ({reason})")
            continue
        train_ic = _mean(row.get("train"))
        test_ic = _mean(row.get("test"))
        failed = [GATE_LABELS.get(name, name) for name in row.get("failed_gates") or []]
        verdict = "passed every gate" if not failed else "failed: " + "; ".join(failed)
        lines.append(f"- {expr}: train IC {_fmt_ic(train_ic)}, validation IC {_fmt_ic(test_ic)}, {verdict}")
    header = (
        "Previous round results (the model's own expressions and their development-fold statistics; "
        "no prices; the untouched holdout is never shown):"
    )
    footer = "Propose different ideas that fix the failures above. Do not repeat any expression listed above."
    return "\n".join([header, *lines, footer])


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
    """A single train and held-out split with an embargo of one horizon.

    Kept as a standalone helper for reporting. The mining loop uses
    ``purged_walk_forward`` instead, which scores several folds.
    Returns None when either window would hold fewer than MIN_SAMPLES_PER_WINDOW samples.
    """
    horizon = max(1, int(horizon))
    cut = int(len(index) * 0.6)
    train_pool = index[: max(0, cut - horizon)]
    test_pool = index[cut : max(cut, len(index) - horizon)]
    train = fl.sample_every(train_pool, horizon)
    test = fl.sample_every(test_pool, horizon)
    if len(train) < MIN_SAMPLES_PER_WINDOW or len(test) < MIN_SAMPLES_PER_WINDOW:
        return None
    return train, test


@dataclass(frozen=True)
class WalkForwardFold:
    fold: int
    train: pd.Index
    test: pd.Index
    purged: int
    embargoed: int
    lo: int
    hi: int


def purged_walk_forward(
    index: pd.Index, horizon: int, n_folds: int,
) -> tuple[list[WalkForwardFold] | None, str | None]:
    """In-sample window for ranking, then purged, embargoed held-out folds, or the reason they cannot be built.

    The first ``IN_SAMPLE_FRACTION`` of the dates is the training window. Its samples stop one
    horizon before the held-out region, so no training label reaches into it. Only this
    window feeds the training IC used for ranking and the sign gate; it is the same for every
    fold and it never contains a held-out date.

    The remaining dates are split into ``n_folds`` contiguous held-out blocks. Each block's
    label horizon before it and its embargo after it are purged from the neighbouring block
    (``purged_kfold_splits``), and ``assert_no_leakage`` runs before any score is taken.
    """
    horizon = max(1, int(horizon))
    n = len(index)
    if not MIN_FOLDS <= int(n_folds) <= MAX_FOLDS:
        return None, f"n_folds must be from {MIN_FOLDS} to {MAX_FOLDS}"
    cut = int(n * IN_SAMPLE_FRACTION)
    n_oos = n - cut
    if n_oos < int(n_folds) * MIN_SAMPLES_PER_WINDOW * horizon:
        return None, "not enough dates for purged folds at this horizon"
    in_sample = fl.sample_every(index[: max(0, cut - horizon)], horizon)
    if len(in_sample) < MIN_SAMPLES_PER_WINDOW:
        return None, "not enough dates before the held-out region for a training window"
    try:
        splits: list[PurgedFold] = purged_kfold_splits(
            n_oos, int(n_folds), purge_len=horizon, embargo_pct=min(0.2, horizon / n_oos),
        )
    except ValueError as exc:
        return None, str(exc)
    assert_no_leakage(splits, n=n_oos)
    folds: list[WalkForwardFold] = []
    for split in splits:
        lo, hi = cut + split.test_lo, cut + split.test_hi
        test = fl.sample_every(index[lo:hi], horizon)
        if len(test) < MIN_SAMPLES_PER_WINDOW:
            return None, (
                f"fold {split.fold + 1} has fewer than {MIN_SAMPLES_PER_WINDOW} non-overlapping "
                "held-out dates"
            )
        folds.append(WalkForwardFold(
            fold=split.fold + 1, train=in_sample, test=test,
            purged=split.purged, embargoed=split.embargoed, lo=lo, hi=hi,
        ))
    return folds, None


def _pooled(
    panel: pd.DataFrame, forward: pd.DataFrame, samples: list[pd.Index],
) -> dict[str, Any]:
    """Per-date IC pooled over the sample sets of every fold, plus each fold's mean IC."""
    frames: list[pd.DataFrame] = []
    fold_means: list[float | None] = []
    for sample in samples:
        dates = panel.index.intersection(sample)
        ic_df = fl.cross_sectional_ic(panel.loc[dates], forward.loc[forward.index.intersection(dates)])
        frames.append(ic_df)
        fold_means.append(fl.ic_summary(ic_df["ic"])["mean"])
    pooled = pd.concat(frames) if frames else pd.DataFrame(columns=["ic", "rank_ic", "n"])
    # A date can sit in several folds' training sets; each date counts once.
    pooled = pooled[~pooled.index.duplicated(keep="first")]
    names = pooled.loc[pooled["n"] > 0, "n"]
    return {
        "samples": int(fl.ic_summary(pooled["ic"])["n"]),
        "ic": fl.ic_summary(pooled["ic"]),
        "rank_ic": fl.ic_summary(pooled["rank_ic"]),
        "names_median": float(names.median()) if not names.empty else None,
        "fold_ic_means": fold_means,
    }


def _mean(stats: dict[str, Any] | None) -> float | None:
    if not stats:
        return None
    value = stats["ic"]["mean"]
    return float(value) if value is not None else None


def _strength_key(row: dict[str, Any]) -> float:
    """Sort key: strongest training |IC| first, compared at 10 decimals.

    A sign-flipped twin (rank(x) and rank(-x)) has the same |IC| up to the last bits, and
    those bits differ between platforms and Python versions (3.12 sums floats with
    compensation). Rounding makes such ties exact, so the stable sort keeps the proposal
    order everywhere. The order matters: the holdout stage hands out the seeded null
    draws in this order, and the selection takes the first ``top_k``.
    """
    return -round(abs(_mean(row["train"]) or 0.0), 10)


def _sign(value: float | None) -> int:
    if value is None or value == 0:
        return 0
    return 1 if value > 0 else -1


def _mean_ic_numpy(signal: np.ndarray, forward: np.ndarray, min_names: int = 5) -> float | None:
    """Mean per-date Pearson IC over rows of (dates x names) arrays; the same statistic as ``_pooled``.

    Vectorised so the null draws stay cheap. Dates with fewer than ``min_names`` joint
    names, or a constant side, carry no IC and are skipped.
    """
    if signal.size == 0:
        return None
    mask = np.isfinite(signal) & np.isfinite(forward)
    cnt = mask.sum(axis=1)
    safe = np.maximum(cnt, 1)
    s0 = np.where(mask, signal, 0.0)
    f0 = np.where(mask, forward, 0.0)
    ds = np.where(mask, signal - (s0.sum(axis=1) / safe)[:, None], 0.0)
    df = np.where(mask, forward - (f0.sum(axis=1) / safe)[:, None], 0.0)
    cov = (ds * df).sum(axis=1)
    vs = (ds * ds).sum(axis=1)
    vf = (df * df).sum(axis=1)
    # A constant side is tested by value equality, as in factor_lab.pearson: the variance of
    # identical floats can be a rounding residue, not zero.
    s_varies = np.where(mask, signal, -np.inf).max(axis=1) > np.where(mask, signal, np.inf).min(axis=1)
    f_varies = np.where(mask, forward, -np.inf).max(axis=1) > np.where(mask, forward, np.inf).min(axis=1)
    valid = (cnt >= min_names) & (vs > 0) & (vf > 0) & s_varies & f_varies
    if not valid.any():
        return None
    ic = cov[valid] / np.sqrt(vs[valid] * vf[valid])
    return float(np.mean(ic))


def _null_threshold(
    panel: pd.DataFrame,
    forward: pd.DataFrame,
    test_dates: list[pd.Index],
    draws: int,
    rng: np.random.Generator,
) -> tuple[float | None, int]:
    """95th percentile of |mean held-out IC| when the signal's dates are shuffled.

    Each draw reassigns every date's signal row to a random date of the sample, which
    destroys the timing link to the forward return and keeps the cross-section. Only
    the held-out dates are scored. Returns (threshold, usable_draws); the threshold is
    None when too few draws produced a value.
    """
    held = panel.index.intersection(pd.Index([d for block in test_dates for d in block]))
    positions = panel.index.get_indexer(held)
    positions = positions[positions >= 0]
    signal_all = panel.to_numpy(dtype=float)
    forward_held = forward.reindex(panel.index).to_numpy(dtype=float)[positions]
    values: list[float] = []
    for _ in range(max(0, int(draws))):
        perm = rng.permutation(signal_all.shape[0])
        mean = _mean_ic_numpy(signal_all[perm][positions], forward_held)
        if mean is not None:
            values.append(abs(mean))
    if len(values) < MIN_NULL_DRAWS:
        return None, len(values)
    return float(np.quantile(values, NULL_QUANTILE)), len(values)


def _gate(name: str, passed: bool, value: Any, threshold: Any) -> dict[str, Any]:
    return {
        "name": name,
        "label": GATE_LABELS[name],
        "passed": bool(passed),
        "value": value,
        "threshold": threshold,
    }


def _evaluate_gates(
    train: dict[str, Any],
    test: dict[str, Any],
    null_threshold: float | None,
    n_folds: int,
    prefix: str = "",
) -> list[dict[str, Any]]:
    oos_mean = _mean(test)
    train_mean = _mean(train)
    min_samples = MIN_SAMPLES_PER_WINDOW * n_folds
    fold_signs = [_sign(m) for m in test["fold_ic_means"]]
    same_sign_folds = sum(1 for s in fold_signs if s != 0 and s == _sign(oos_mean))
    majority = n_folds // 2 + 1
    null_ok = oos_mean is not None and null_threshold is not None and abs(oos_mean) > null_threshold
    sign_ok = _sign(train_mean) != 0 and _sign(train_mean) == _sign(oos_mean)
    return [
        _gate(prefix + "sample_size", test["samples"] >= min_samples, test["samples"], min_samples),
        _gate(
            prefix + "null_baseline",
            null_ok,
            abs(oos_mean) if oos_mean is not None else None,
            null_threshold,
        ),
        _gate(prefix + "fold_consistency", same_sign_folds >= majority, same_sign_folds, majority),
        _gate(prefix + "train_oos_sign", sign_ok, oos_mean, 0.0),
    ]


@dataclass(frozen=True)
class Holdout:
    """The untouched tail of the history: the development dates and the holdout folds scored once at the end."""

    dev_index: pd.Index
    samples: list[pd.Index]
    start: pd.Timestamp
    end: pd.Timestamp
    purge_days: int
    folds: int


def build_holdout(index: pd.Index, horizon: int, n_folds: int) -> tuple[Holdout | None, str | None]:
    """Reserve the last ``HOLDOUT_FRACTION`` of the dates as untouched held-out folds, or say why not.

    A horizon of purge sits between the development dates and the holdout, and the holdout is split
    into ``n_folds`` purged, embargoed blocks with ``assert_no_leakage`` run first. The development
    dates (``dev_index``) are everything before that purge; all rounds and their feedback use only them.
    """
    horizon = max(1, int(horizon))
    n = len(index)
    if not MIN_FOLDS <= int(n_folds) <= MAX_FOLDS:
        return None, f"n_folds must be from {MIN_FOLDS} to {MAX_FOLDS}"
    # The final ``horizon`` dates have no forward return inside the history, so they are reserved but never scored.
    hold_n = max(int(round(n * HOLDOUT_FRACTION)), int(n_folds) * MIN_SAMPLES_PER_WINDOW * horizon + horizon)
    dev_end = n - hold_n - horizon
    if dev_end <= 0:
        return None, "not enough dates for an untouched holdout at this horizon"
    hold = index[n - hold_n: n - horizon]
    try:
        splits: list[PurgedFold] = purged_kfold_splits(
            len(hold), int(n_folds), purge_len=horizon, embargo_pct=min(0.2, horizon / len(hold)),
        )
    except ValueError as exc:
        return None, str(exc)
    assert_no_leakage(splits, n=len(hold))
    samples: list[pd.Index] = []
    for split in splits:
        sample = fl.sample_every(hold[split.test_lo:split.test_hi], horizon)
        if len(sample) < MIN_SAMPLES_PER_WINDOW:
            return None, (
                f"holdout fold {split.fold + 1} has fewer than {MIN_SAMPLES_PER_WINDOW} non-overlapping dates"
            )
        samples.append(sample)
    return Holdout(
        dev_index=index[:dev_end], samples=samples, start=hold[0], end=hold[-1],
        purge_days=horizon, folds=len(samples),
    ), None


def _holdout_stage(
    rows: list[dict[str, Any]],
    *,
    field_panels: Mapping[str, pd.DataFrame],
    forward: pd.DataFrame,
    holdout: Holdout,
    null_draws: int,
    seed: int,
) -> None:
    """Score each development-accepted row on the untouched holdout, once, with the same four gates.

    The row keeps its development gates and gains ``holdout``, ``holdout_gates`` and the holdout
    gate names in ``failed_gates`` when one fails. It runs once, after the last round, so its numbers
    can never reach a proposal.
    """
    rng = np.random.default_rng(seed)
    for row in rows:
        panel = fx.evaluate(fx.parse(row["expression"]), field_panels)
        stats = _pooled(panel, forward, holdout.samples)
        threshold, _used = _null_threshold(panel, forward, holdout.samples, int(null_draws), rng)
        gates = _evaluate_gates(row["train"], stats, threshold, holdout.folds, prefix="holdout_")
        row["holdout"] = stats
        row["holdout_null_threshold"] = threshold
        row["holdout_gates"] = gates
        row["gates"] = [*row["gates"], *gates]
        row["failed_gates"] = [g["name"] for g in gates if not g["passed"]]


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
        "gates": [],
        "failed_gates": [],
        "reason": None,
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
    folds: int = DEFAULT_FOLDS,
    null_draws: int = NULL_DRAWS,
    seed: int = NULL_SEED,
    feedback: str | None = None,
) -> dict[str, Any]:
    """Run one proposal, purged walk-forward scoring and the gates. Pure apart from the awaited model call.

    Result keys: status, reason, candidates (accepted), rejected (each with the
    gates it failed), selected, windows, llm (model and token counts),
    null_baseline. ``status`` is one of ``ok``, ``no_candidate_passed``,
    ``insufficient_history``, ``llm_error`` or ``no_valid_candidates``. The model
    is called only after the folds are built, so a short history costs nothing.
    """
    out: dict[str, Any] = {
        "status": "ok",
        "reason": None,
        "candidates": [],
        "rejected": [],
        "selected": [],
        "windows": None,
        "null_baseline": {"quantile": NULL_QUANTILE, "draws_requested": int(null_draws), "draws_used": None},
        "llm": {"model": None, "tokens_in": None, "tokens_out": None},
    }
    walk, why = purged_walk_forward(index, horizon, folds)
    if walk is None:
        out["status"] = "insufficient_history"
        out["reason"] = (
            f"Not enough dates for {folds} purged folds at a {horizon}-day horizon "
            f"({why}). Each fold needs at least {MIN_SAMPLES_PER_WINDOW} non-overlapping "
            "train and held-out dates."
        )
        return out
    test_all = [f.test for f in walk]
    train_sample = walk[0].train
    out["windows"] = {
        "scheme": "purged_walk_forward",
        "folds": len(walk),
        "purge_days": int(horizon),
        "embargo_days": int(horizon),
        "train_samples": int(len(train_sample)),
        "test_samples": int(sum(len(f.test) for f in walk)),
        "train_start": _iso(min(f.train[0] for f in walk)),
        "train_end": _iso(max(f.train[-1] for f in walk)),
        "test_start": _iso(min(f.test[0] for f in walk)),
        "test_end": _iso(max(f.test[-1] for f in walk)),
        "folds_detail": [
            {
                "fold": f.fold,
                "train_samples": int(len(f.train)),
                "test_samples": int(len(f.test)),
                "test_start": _iso(f.test[0]),
                "test_end": _iso(f.test[-1]),
                "purged_days": int(f.purged),
                "embargoed_days": int(f.embargoed),
            }
            for f in walk
        ],
    }

    system, user = build_prompt(n_candidates, universe, horizon, feedback)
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

    rng = np.random.default_rng(seed)
    accepted: list[dict[str, Any]] = []
    rejected: list[dict[str, Any]] = []
    scored: list[dict[str, Any]] = []
    null_used: list[int] = []
    for item in items:
        row = _row(item)
        if item.get("malformed"):
            row["parse_error"] = item["malformed"]
            row["failed_gates"] = ["parse"]
            row["reason"] = item["malformed"]
            rejected.append(row)
            continue
        try:
            node = fx.parse(row["expression"])
        except fx.FactorExprError as exc:
            row["parse_error"] = str(exc)
            row["failed_gates"] = ["parse"]
            row["reason"] = str(exc)
            rejected.append(row)
            continue
        row["parse_status"] = "ok"
        row["fields"] = sorted(fx.referenced_fields(node))
        try:
            panel = fx.evaluate(node, field_panels)
        except fx.FactorExprError as exc:
            row["eval_error"] = str(exc)
            row["failed_gates"] = ["evaluation"]
            row["reason"] = str(exc)
            rejected.append(row)
            continue
        row["train"] = _pooled(panel, forward, [train_sample])
        row["test"] = _pooled(panel, forward, test_all)
        train_mean, test_mean = _mean(row["train"]), _mean(row["test"])
        if train_mean is not None and test_mean is not None:
            row["decay"] = test_mean - train_mean
        threshold, used = _null_threshold(panel, forward, test_all, int(null_draws), rng)
        null_used.append(used)
        row["null_threshold"] = threshold
        row["gates"] = _evaluate_gates(row["train"], row["test"], threshold, len(walk))
        row["failed_gates"] = [g["name"] for g in row["gates"] if not g["passed"]]
        scored.append(row)
        if row["failed_gates"]:
            row["reason"] = "Failed: " + ", ".join(GATE_LABELS[name] for name in row["failed_gates"])
            rejected.append(row)
        else:
            accepted.append(row)

    if null_used:
        out["null_baseline"]["draws_used"] = int(min(null_used))
    if not scored:
        out["candidates"] = []
        out["rejected"] = rejected
        out["status"] = "no_valid_candidates"
        out["reason"] = "No candidate parsed and evaluated to a usable IC on the purged folds."
        return out

    accepted.sort(key=_strength_key)
    chosen = accepted[: max(1, min(int(top_k), MAX_TOP_K))] if accepted else []
    for row in chosen:
        row["selected"] = True
    out["candidates"] = accepted
    out["rejected"] = rejected
    out["selected"] = [r["expression"] for r in chosen]
    if not accepted:
        out["status"] = "no_candidate_passed"
        out["reason"] = (
            "No candidate passed every gate on the held-out folds. Each rejected candidate is listed "
            "with the gate it failed."
        )
    return out


def _iso(value: Any) -> str | None:
    try:
        return pd.Timestamp(value).date().isoformat()
    except (TypeError, ValueError):
        return None


__all__ = [
    "DEFAULT_CANDIDATES",
    "DEFAULT_FOLDS",
    "DEFAULT_TOP_K",
    "GATE_LABELS",
    "LlmCall",
    "LlmOutput",
    "MAX_CANDIDATES",
    "MAX_TOP_K",
    "WalkForwardFold",
    "build_prompt",
    "parse_candidates",
    "purged_walk_forward",
    "run_mining",
    "split_windows",
]


async def run_rounds(
    *,
    field_panels: Mapping[str, pd.DataFrame],
    forward: pd.DataFrame,
    index: pd.Index,
    horizon: int,
    n_candidates: int,
    top_k: int,
    llm_call: LlmCall | None,
    universe: list[str],
    rounds: int = DEFAULT_ROUNDS,
    folds: int = DEFAULT_FOLDS,
    null_draws: int = NULL_DRAWS,
    seed: int = NULL_SEED,
) -> dict[str, Any]:
    """Autonomous mining loop: up to ``rounds`` proposal rounds, each shown the previous round's results.

    The last ``HOLDOUT_FRACTION`` of the dates is reserved before any round runs (``build_holdout``).
    Each round proposes ``n_candidates`` expressions and scores them with ``run_mining`` on the
    development dates only; its development expressions and gate outcomes are fed back into the next
    prompt. The holdout is never part of that feedback. After the loop, every development-accepted
    candidate is scored once on the untouched holdout with the same four gates, and only those that
    pass it are accepted. The loop stops early once the development-accepted candidates reach ``top_k``,
    or when a round fails with a model or history error. An expression already seen in an earlier round
    is dropped as a duplicate.

    The result has the ``run_mining`` shape plus ``rounds`` (one log entry per round, with its tokens),
    ``rounds_requested``, ``duplicates_dropped``, ``llm`` totals summed over the rounds that ran and
    ``holdout`` (the untouched window and whether feedback could see it: never). Only accepted
    candidates are carried forward as ``selected``.
    """
    total_rounds = max(1, min(int(rounds), MAX_ROUNDS))
    keep_n = max(1, min(int(top_k), MAX_TOP_K))
    holdout, holdout_why = build_holdout(index, horizon, folds)
    if holdout is None:
        return {
            "status": "insufficient_history",
            "reason": (
                f"Not enough dates for an untouched holdout of {folds} purged folds at a {horizon}-day "
                f"horizon ({holdout_why}). The holdout is never shown to the model, so no round is sent."
            ),
            "candidates": [],
            "rejected": [],
            "selected": [],
            "windows": None,
            "null_baseline": {"quantile": NULL_QUANTILE, "draws_requested": int(null_draws), "draws_used": None},
            "llm": {"model": None, "tokens_in": None, "tokens_out": None},
            "rounds": [],
            "rounds_requested": total_rounds,
            "duplicates_dropped": 0,
            "holdout": None,
        }
    accepted_all: list[dict[str, Any]] = []
    rejected_all: list[dict[str, Any]] = []
    seen: set[str] = set()
    log: list[dict[str, Any]] = []
    feedback: str | None = None
    first: dict[str, Any] | None = None
    last: dict[str, Any] | None = None
    tokens_in = 0
    tokens_out = 0
    any_in = False
    any_out = False
    model: str | None = None
    duplicates = 0
    # The development stage sees only the development dates: its null draws shuffle signal rows
    # across the whole panel, so holdout rows must not be in the panel at all. The prefix is unchanged
    # (the factor grammar is backward-looking), so development values are identical to the full panel.
    dev_panels = {name: panel.reindex(holdout.dev_index) for name, panel in field_panels.items()}
    for number in range(1, total_rounds + 1):
        res = await run_mining(
            field_panels=dev_panels, forward=forward, index=holdout.dev_index, horizon=horizon,
            n_candidates=n_candidates, top_k=top_k, llm_call=llm_call, universe=universe,
            folds=folds, null_draws=null_draws, seed=seed, feedback=feedback,
        )
        if first is None:
            first = res
        last = res
        llm = res.get("llm") or {}
        round_in = llm.get("tokens_in")
        round_out = llm.get("tokens_out")
        if round_in is not None:
            tokens_in += int(round_in)
            any_in = True
        if round_out is not None:
            tokens_out += int(round_out)
            any_out = True
        model = model or llm.get("model")
        log.append({
            "round": number,
            "status": res["status"],
            "reason": res["reason"],
            "model": llm.get("model"),
            "tokens_in": round_in,
            "tokens_out": round_out,
            "proposed": len(res["candidates"]) + len(res["rejected"]),
            "accepted": len(res["candidates"]),
        })
        if res["status"] in ("insufficient_history", "llm_error"):
            break
        accepted_ids = {id(row) for row in res["candidates"]}
        for row in [*res["candidates"], *res["rejected"]]:
            key = str(row.get("expression") or "")
            if key in seen:
                duplicates += 1
                continue
            seen.add(key)
            row["round"] = number
            (accepted_all if id(row) in accepted_ids else rejected_all).append(row)
        if len(accepted_all) >= keep_n:
            break
        if number < total_rounds:
            feedback = build_feedback(res["candidates"] + res["rejected"])

    if first is None or last is None:  # the loop body always runs at least once
        raise RuntimeError("run_rounds: no round ran")
    out: dict[str, Any] = dict(last)
    checked_on_holdout = len(accepted_all)
    # A model error in a later round does not discard candidates that earlier rounds accepted: those were
    # already scored on the development folds and are still checked on the holdout below.
    if last["status"] == "insufficient_history" or (last["status"] == "llm_error" and not accepted_all):
        out["candidates"], out["rejected"], out["selected"] = [], [], []
    else:
        if accepted_all:
            _holdout_stage(
                accepted_all, field_panels=field_panels, forward=forward, holdout=holdout,
                null_draws=null_draws, seed=seed,
            )
            confirmed = [row for row in accepted_all if not row["failed_gates"]]
            for row in accepted_all:
                if row["failed_gates"]:
                    row["reason"] = "Failed the untouched holdout: " + ", ".join(
                        GATE_LABELS[name] for name in row["failed_gates"]
                    )
                    rejected_all.append(row)
            accepted_all = confirmed
        accepted_all.sort(key=_strength_key)
        chosen = accepted_all[:keep_n]
        chosen_ids = {id(row) for row in chosen}
        for row in accepted_all:
            row["selected"] = id(row) in chosen_ids
        out["candidates"] = accepted_all
        out["rejected"] = rejected_all
        out["selected"] = [r["expression"] for r in chosen]
        if accepted_all:
            out["status"], out["reason"] = "ok", None
            if last["status"] == "llm_error":
                out["reason"] = (
                    "A later round stopped with a model error, so the candidates listed are from the rounds "
                    f"that completed: {last.get('reason') or 'model error'}"
                )
        elif last["status"] == "no_valid_candidates" and not rejected_all:
            out["status"], out["reason"] = "no_valid_candidates", last["reason"]
        else:
            out["status"] = "no_candidate_passed"
            out["reason"] = (
                "No candidate passed every gate on the held-out folds in any round. Each rejected candidate "
                "is listed with the gate it failed."
            )
    out["windows"] = first.get("windows")
    out["null_baseline"] = first.get("null_baseline")
    out["llm"] = {
        "model": model,
        "tokens_in": tokens_in if any_in else None,
        "tokens_out": tokens_out if any_out else None,
    }
    out["rounds"] = log
    out["rounds_requested"] = total_rounds
    out["duplicates_dropped"] = duplicates
    out["holdout"] = {
        "scheme": "untouched_holdout",
        "fraction": HOLDOUT_FRACTION,
        "folds": holdout.folds,
        "purge_days": holdout.purge_days,
        "embargo_days": holdout.purge_days,
        "start": _iso(holdout.start),
        "end": _iso(holdout.end),
        "samples": int(sum(len(sample) for sample in holdout.samples)),
        "development_end": _iso(holdout.dev_index[-1]) if len(holdout.dev_index) else None,
        "checked": int(checked_on_holdout),
        "untouched_by_feedback": True,
        "feedback_sees_holdout": False,
    }
    return out
