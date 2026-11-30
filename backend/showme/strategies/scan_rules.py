"""Rule-based universe scan: the STRA rule model applied to many symbols.

The scanner route hands this module a list of symbols, the STRA indicator refs
and rules, and gets back one row per symbol that matched. Each symbol's bars
come from the same keyless provider path the backtests use
(``bars_loader.load_ohlcv``), and the values from ``compute.compute`` and
``evaluate._eval_rule``, so a scan and a backtest agree on the numbers.

Honesty rules:
  * A symbol whose bars cannot be loaded is listed under ``failures`` with the
    provider's reason. It is never treated as "no match" and never as data.
  * A missing indicator value at the last bar is ``None``, not zero, and a
    rule with a missing operand does not match.
"""

from __future__ import annotations

import asyncio
import math
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Iterable

import pandas as pd

from showme.strategies.compute import compute
from showme.strategies.evaluate import _PRICE_FIELDS, _eval_rule
from showme.strategies.spec import IndicatorRef, Rule

MAX_SYMBOLS = 40
# A named universe (index roster) may be scanned in full; a hand-typed list keeps MAX_SYMBOLS.
MAX_UNIVERSE_SYMBOLS = 520
MAX_CONCURRENCY = 6
# Symbols loaded per chunk; a budgeted scan stops between chunks.
SCAN_CHUNK_SIZE = 60
# Even the first chunk of a budgeted pass is bounded: it gets the rest of the budget, and
# never less than this grace window, so a slow provider returns the symbols it reached (the
# rest are unreached and resumed next pass) instead of holding the pass past the outer timeout.
FIRST_CHUNK_GRACE_S = 20.0

_KIND_TEXT = {
    "crosses_above": "crosses above",
    "crosses_below": "crosses below",
    "greater_than": ">",
    "less_than": "<",
    "equals_approximately": "~=",
}


def describe_operand(operand: str) -> str:
    if operand.startswith("literal:"):
        return operand.split(":", 1)[1]
    return operand


def describe_rule(rule: Rule) -> str:
    """Plain text of one rule, e.g. ``rsi14 crosses below 30``."""
    text = f"{describe_operand(rule.left)} {_KIND_TEXT.get(rule.kind, rule.kind)} {describe_operand(rule.right)}"
    if rule.kind == "equals_approximately" and rule.tolerance is not None:
        text += f" (tol {rule.tolerance:g})"
    return text


def normalize_symbols(symbols: Iterable[str]) -> list[str]:
    """Upper-cased, de-duplicated, order preserved; empty entries dropped."""
    seen: dict[str, None] = {}
    for raw in symbols:
        sym = str(raw or "").strip().upper()
        if sym and sym not in seen:
            seen[sym] = None
    return list(seen)


def _finite_or_none(value: Any) -> float | None:
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    return out if math.isfinite(out) else None


def evaluate_symbol(
    df: pd.DataFrame,
    indicators: list[IndicatorRef],
    rules: list[Rule],
    logic: str,
) -> dict[str, Any] | None:
    """Evaluate the rule set on the last bar of ``df``.

    Returns ``None`` when the rule set does not match on the last bar, otherwise
    a dict with the matched rule texts, the last value of every alias, and the
    bar time the decision refers to.
    """
    if df is None or len(df) == 0:
        return None
    series = compute(df, indicators)
    if logic not in ("all", "any"):
        raise ValueError(f"unknown logic: {logic}")
    truth: list[pd.Series] = []
    matched_texts: list[str] = []
    for rule in rules:
        hit = _eval_rule(rule, df, series).reindex(df.index).fillna(False).astype(bool)
        truth.append(hit)
    last_flags = [bool(s.iloc[-1]) for s in truth]
    if logic == "all":
        matched = all(last_flags)
    else:
        matched = any(last_flags)
    if not matched:
        return None
    for rule, flag in zip(rules, last_flags, strict=True):
        if flag:
            matched_texts.append(describe_rule(rule))
    values: dict[str, float | None] = {}
    for alias, s in series.items():
        values[alias] = _finite_or_none(s.iloc[-1]) if len(s) else None
    for name in _PRICE_FIELDS:
        if name in df.columns:
            values[name] = _finite_or_none(df[name].iloc[-1])
    bar_time = df.index[-1]
    as_of = bar_time.isoformat() if hasattr(bar_time, "isoformat") else str(bar_time)
    return {
        "matched_rules": matched_texts,
        "values": values,
        "as_of": as_of,
    }


@dataclass
class ScanSummary:
    symbols: list[str]
    matches: list[dict[str, Any]] = field(default_factory=list)
    failures: list[dict[str, str]] = field(default_factory=list)
    unreached: list[str] = field(default_factory=list)
    sources: list[str] = field(default_factory=list)


async def scan_symbols(
    symbols: list[str],
    *,
    interval: str,
    indicators: list[IndicatorRef],
    rules: list[Rule],
    logic: str,
    loader: Any | None = None,
    budget_s: float | None = None,
    chunk_size: int | None = None,
) -> ScanSummary:
    """Load bars per symbol (bounded concurrency) and evaluate the rule set.

    Symbols are loaded in chunks of ``chunk_size``. When ``budget_s`` is set no
    new chunk starts after the budget is spent, and a chunk still loading when the
    budget runs out is cancelled: those symbols are listed under ``unreached``
    (not evaluated, never "no match") so a background watch can resume from there
    on its next pass instead of losing a whole roster run to one timeout.

    ``loader`` defaults to ``bars_loader.load_ohlcv``; tests pass a fake so no
    network is touched.
    """
    if loader is None:
        from showme.strategies.bars_loader import load_ohlcv as loader

    summary = ScanSummary(symbols=list(symbols))
    gate = asyncio.Semaphore(MAX_CONCURRENCY)
    loop = asyncio.get_running_loop()
    started = loop.time()

    async def one(sym: str) -> tuple[str, Any]:
        async with gate:
            try:
                return sym, await loader(sym, interval, limit=300)
            except Exception as exc:  # noqa: BLE001 - provider failures are named, not raised
                return sym, exc

    loaded: dict[str, Any] = {}
    size = max(1, int(chunk_size if chunk_size is not None else SCAN_CHUNK_SIZE))
    all_tasks: list[asyncio.Future[Any]] = []
    try:
        for offset in range(0, len(symbols), size):
            if budget_s is not None and loaded and loop.time() - started >= budget_s:
                break
            chunk = symbols[offset:offset + size]
            tasks = [asyncio.ensure_future(one(sym)) for sym in chunk]
            all_tasks.extend(tasks)
            if budget_s is None:
                timeout = None
            else:
                remaining = max(0.0, budget_s - (loop.time() - started))
                # Before anything is loaded the window is never shorter than the grace, so a
                # pass always reaches at least part of the roster and the cursor moves.
                timeout = remaining if loaded else max(remaining, FIRST_CHUNK_GRACE_S)
            done, pending = await asyncio.wait(tasks, timeout=timeout)
            for task in pending:
                task.cancel()
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)
            for task in done:
                sym, load = task.result()
                loaded[sym] = load
            if pending:
                break
    finally:
        # An outer cancellation (a watch pass timing out) must not leave chunk loads running.
        for task in all_tasks:
            if not task.done():
                task.cancel()

    summary.unreached = [sym for sym in symbols if sym not in loaded]
    sources: dict[str, None] = {}
    for sym in symbols:
        if sym not in loaded:
            continue
        load = loaded[sym]
        if isinstance(load, Exception):
            summary.failures.append({"symbol": sym, "reason": f"{type(load).__name__}: {load}"})
            continue
        if not getattr(load, "ok", False):
            summary.failures.append({"symbol": sym, "reason": str(getattr(load, "reason", None) or "no bars")})
            continue
        sources[str(load.source)] = None
        evaluated = evaluate_symbol(load.df, indicators, rules, logic)
        if evaluated is None:
            continue
        summary.matches.append({
            "symbol": sym,
            "matched_rules": evaluated["matched_rules"],
            "values": evaluated["values"],
            "as_of": evaluated["as_of"],
            "source": load.source,
            "interval": load.interval,
            "last_fetched_at": load.as_of,
        })
    summary.sources = list(sources)
    return summary


def scan_envelope(
    *,
    universe: str | None,
    interval: str,
    logic: str,
    rules: list[Rule],
    summary: ScanSummary,
) -> dict[str, Any]:
    """The JSON body the route returns. Status is ``partial`` when some symbols
    could not be loaded, so a reader never mistakes missing data for no match."""
    unreached = list(summary.unreached)
    reached = len(summary.symbols) - len(unreached)
    scanned = reached - len(summary.failures)
    if not summary.symbols:
        status = "empty"
    elif reached > 0 and summary.failures and scanned == 0:
        status = "provider_unavailable"
    elif summary.failures or unreached:
        status = "partial"
    else:
        status = "ok"
    return {
        "status": status,
        "universe": universe,
        "interval": interval,
        "logic": logic,
        "rules": [describe_rule(r) for r in rules],
        "requested": len(summary.symbols),
        "reached": reached,
        "scanned": scanned,
        "unreached": unreached,
        "resume_from": unreached[0] if unreached else None,
        "matched": len(summary.matches),
        "matches": summary.matches,
        "failures": summary.failures,
        "sources": summary.sources,
        "as_of": datetime.now(UTC).isoformat(),
        "source_note": (
            "Bars from the keyless provider chain (" + ", ".join(summary.sources) + "). "
            "Values are from the last bar the provider returned for each symbol; a daily bar may still be forming."
            if summary.sources else "No bars were loaded, so no symbol was evaluated."
        ),
    }
