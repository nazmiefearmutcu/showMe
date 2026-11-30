"""Saved agent workflows run against a portfolio.

A workflow is a question template with placeholders (TICKER, WEIGHT, PORTFOLIO
written in braces). A run expands it once per holding of the chosen portfolio
and asks each expanded question through the ASK path. Nothing runs when any
placeholder is left unfilled: the run is refused and every problem is listed.

Each comparison row carries its own provenance: the answer text, the method
that planned it (rule-based, or a named model), the cost in USD (0.0 for a
rule-based plan, null for a row that failed) and the elapsed time. A holding
that could not be answered is an error row, never a zero.

Portfolio weights come from the local book's cost basis (quantity x average
cost). When the book mixes currencies no FX rate is applied, so the weight is
null with the reason in weight_basis.
"""
from __future__ import annotations

import asyncio
import os
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from .studio import fill_template

MAX_HOLDINGS = 25
ROW_TIMEOUT_S = 45.0
RUN_BUDGET_S = 200.0
LOCAL_PORTFOLIO_ID = "local"
LOCAL_PORTFOLIO_NAME = "Local book"

Asker = Callable[[str, bool], Awaitable[dict[str, Any]]]


class WorkflowRefused(ValueError):
    """The run cannot start: a placeholder is unfilled or the portfolio has no positions."""

    def __init__(self, problems: list[str]) -> None:
        super().__init__("; ".join(problems) or "workflow refused")
        self.problems = problems


@dataclass(frozen=True)
class Holding:
    symbol: str
    quantity: float
    cost_basis: float | None
    weight_pct: float | None
    weight_basis: str


def has_llm_key() -> bool:
    """True when an LLM provider key is available: the environment, or a key saved in Preferences (OS vault).

    Without one every run is rule-based (lite). The vault check matters: the LLM router resolves keys
    from the vault too, so an environment-only check would label a model-capable run as rule-based.
    """
    if os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("OPENAI_API_KEY"):
        return True
    try:
        from showme.secret_store import resolve_key

        return bool(resolve_key("anthropic")[0] or resolve_key("openai")[0])
    except Exception:  # noqa: BLE001 - an unreadable vault means no key here, never a failed run
        return False


def holdings_from_positions(positions: list[Any]) -> list[Holding]:
    """Aggregate book positions by symbol and weight them on cost basis.

    ``positions`` are PortfolioPosition-like objects (instrument.symbol,
    quantity, avg_cost, currency).
    """
    by_symbol: dict[str, dict[str, Any]] = {}
    for pos in positions:
        symbol = str(pos.instrument.symbol).upper()
        quantity = float(pos.quantity)
        cost = quantity * float(pos.avg_cost)
        entry = by_symbol.setdefault(symbol, {"quantity": 0.0, "cost": 0.0, "currencies": set()})
        entry["quantity"] += quantity
        entry["cost"] += cost
        entry["currencies"].add(str(pos.currency or "USD").upper())
    currencies = {c for entry in by_symbol.values() for c in entry["currencies"]}
    total = sum(entry["cost"] for entry in by_symbol.values())
    out: list[Holding] = []
    for symbol, entry in by_symbol.items():
        if len(currencies) > 1:
            weight, basis = None, "book mixes currencies; no FX rate applied, weight not computed"
        elif total <= 0:
            weight, basis = None, "book has no positive cost basis"
        else:
            weight, basis = round(entry["cost"] / total * 100, 4), "cost basis"
        out.append(Holding(
            symbol=symbol,
            quantity=entry["quantity"],
            cost_basis=round(entry["cost"], 6),
            weight_pct=weight,
            weight_basis=basis,
        ))
    return sorted(out, key=lambda h: (h.weight_pct is None, -(h.weight_pct or 0), h.symbol))


def load_local_portfolio() -> tuple[list[Holding], dict[str, Any]]:
    """Holdings of the local book (runtime/portfolio.json). Raises RuntimeError when unreadable."""
    from showme.engine.portfolio.state import PortfolioState

    book = PortfolioState()
    if book.degraded:
        raise RuntimeError(f"portfolio book is unreadable: {book.degraded_reason or 'unknown reason'}")
    holdings = holdings_from_positions(list(book.positions))
    meta = {
        "id": LOCAL_PORTFOLIO_ID,
        "name": LOCAL_PORTFOLIO_NAME,
        "positions": len(book.positions),
        "as_of": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "source": "local portfolio book (cost basis)",
    }
    return holdings, meta


def load_portfolio(portfolio_id: str) -> tuple[list[Holding], dict[str, Any]]:
    """Resolve a portfolio id. Only the local book exists; any other id raises KeyError."""
    if portfolio_id != LOCAL_PORTFOLIO_ID:
        raise KeyError(portfolio_id)
    return load_local_portfolio()


def expand_workflow(text: str, holdings: list[Holding], portfolio_name: str) -> list[dict[str, Any]]:
    """One question per holding. Raises WorkflowRefused before anything runs when a placeholder stays unfilled."""
    if not holdings:
        raise WorkflowRefused(["the portfolio has no positions to run against"])
    prepared: list[dict[str, Any]] = []
    problems: list[str] = []
    for holding in holdings:
        weight = None if holding.weight_pct is None else f"{holding.weight_pct:.1f}%"
        query, unfilled = fill_template(text, {
            "TICKER": holding.symbol,
            "WEIGHT": weight,
            "PORTFOLIO": portfolio_name,
        })
        if unfilled:
            names = ", ".join("{" + name + "}" for name in unfilled)
            problems.append(f"{holding.symbol}: {names} has no value")
        prepared.append({
            "symbol": holding.symbol,
            "weight_pct": holding.weight_pct,
            "weight_basis": holding.weight_basis,
            "query": query,
        })
    if problems:
        raise WorkflowRefused(problems)
    return prepared


def method_label(plan_method: str | None, model_used: str | None) -> str:
    if plan_method == "llm" and model_used:
        return f"AI plan · {model_used}"
    return "rule-based plan (no model call)"


def _error_row(item: dict[str, Any], reason: str, elapsed_ms: float | None) -> dict[str, Any]:
    return {
        **item,
        "status": "error",
        "answer": None,
        "method": None,
        "model_used": None,
        "cost_usd": None,
        "elapsed_ms": elapsed_ms,
        "error": reason[:300],
    }


async def run_workflow(
    prepared: list[dict[str, Any]],
    asker: Asker,
    *,
    use_llm: bool,
    budget_s: float = RUN_BUDGET_S,
    clock: Callable[[], float] = time.perf_counter,
) -> dict[str, Any]:
    """Ask every prepared question in order and return one comparison row per holding."""
    deadline = clock() + budget_s
    rows: list[dict[str, Any]] = []
    for item in prepared[:MAX_HOLDINGS]:
        if clock() > deadline:
            rows.append(_error_row(item, "not run: the workflow time budget was used up", None))
            continue
        started = clock()
        try:
            result = await asyncio.wait_for(asker(item["query"], use_llm), timeout=ROW_TIMEOUT_S)
        except asyncio.TimeoutError:
            rows.append(_error_row(item, f"timed out after {ROW_TIMEOUT_S:.0f} s", round((clock() - started) * 1000, 1)))
            continue
        except Exception as exc:  # noqa: BLE001 - one failing holding is an error row, not a crash
            rows.append(_error_row(item, str(exc) or type(exc).__name__, round((clock() - started) * 1000, 1)))
            continue
        cost = result.get("cost_usd")
        rows.append({
            **item,
            "status": "ok",
            "answer": str(result.get("narrative") or "") or None,
            "method": method_label(result.get("plan_method"), result.get("model_used")),
            "model_used": result.get("model_used"),
            "cost_usd": float(cost) if isinstance(cost, (int, float)) and not isinstance(cost, bool) else None,
            "elapsed_ms": round((clock() - started) * 1000, 1),
            "error": None,
        })
    costs = [r["cost_usd"] for r in rows if r["cost_usd"] is not None]
    return {
        "rows": rows,
        "count": len(rows),
        "answered": sum(1 for r in rows if r["status"] == "ok"),
        "truncated": len(prepared) > MAX_HOLDINGS,
        "lite": not use_llm,
        "total_cost_usd": round(sum(costs), 6),
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }


__all__ = [
    "Holding",
    "LOCAL_PORTFOLIO_ID",
    "WorkflowRefused",
    "expand_workflow",
    "has_llm_key",
    "holdings_from_positions",
    "load_portfolio",
    "method_label",
    "run_workflow",
]
